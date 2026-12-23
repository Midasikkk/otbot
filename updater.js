'use strict';

/**
 * Сторож обновлений Baileys (библиотека WhatsApp).
 * Раз в сутки смотрит новую версию в npm. Если вышла — ставит её в песочницу whatsapp/_upd
 * (копия бота), прогоняет там тесты и проверяет патч платформы (patch-baileys.js), затем
 * присылает в Telegram итог и кнопку «⬆ Обновить».
 * По кнопке: ставит новую версию в сам бот и перезапускает его. Если после перезапуска
 * за 3 минуты нет связи с WhatsApp — откатывает на прежнюю версию и снова перезапускает.
 * Связь есть — ещё раз прогоняет тесты, уже на установленной версии, и присылает итог.
 */

const fs = require('fs');
const path = require('path');
const https = require('https');
const fscache = require('./fscache');
const notify = require('./notify');
const proc = require('./proc'); // npm и тесты запускаются, не останавливая бота

const DIR = __dirname;
const SANDBOX = path.join(DIR, '_upd');
const STATE_FILE = process.env.UPDATE_STATE_FILE || path.join(DIR, 'update_state.json');
// npm запускаем через node напрямую: путь к node с пробелом ломает npm.cmd через shell
const NPM_CLI = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
const CHECK_EVERY_MS = 24 * 60 * 60 * 1000;
const CONNECT_WAIT_MS = 3 * 60 * 1000;
const TEST_AFTER_MS = 30 * 1000; // после подключения сначала прогрев групп, потом тесты

let log = () => {};
let busy = false;

function readState() {
  try {
    return JSON.parse(fscache.readText(STATE_FILE)) || {};
  } catch {
    return {};
  }
}
function writeState(s) {
  fscache.writeText(STATE_FILE, JSON.stringify(s));
}

async function installedVersion(dir = DIR) {
  try {
    return JSON.parse(await fs.promises.readFile(path.join(dir, 'node_modules', 'baileys', 'package.json'), 'utf8')).version;
  } catch {
    return null;
  }
}

// «7.2.10» > «7.2.3»
function newer(a, b) {
  const pa = String(a).split(/[.-]/).map((x) => parseInt(x, 10) || 0);
  const pb = String(b).split(/[.-]/).map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
  }
  return false;
}

function latestVersion() {
  return new Promise((resolve) => {
    const req = https.get('https://registry.npmjs.org/baileys/latest', { timeout: 15000 }, (res) => {
      let d = '';
      res.on('data', (c) => (d += c));
      res.on('end', () => {
        try {
          resolve(JSON.parse(d).version || null);
        } catch {
          resolve(null);
        }
      });
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(null));
  });
}

// запустить команду, вернуть { ok, out } (хвост вывода — для отчёта)
function run(cmd, args, cwd, timeoutMs = 10 * 60 * 1000) {
  return proc.run(cmd, args, { cwd, timeout: timeoutMs, env: { ...process.env, NODE_ENV: '' } }).then((r) => ({ ok: r.code === 0, out: r.all.slice(-600) }));
}

async function patched(dir) {
  try {
    return (await fs.promises.readFile(path.join(dir, 'node_modules', 'baileys', 'lib', 'Utils', 'validate-connection.js'), 'utf8')).includes('Platform.MACOS');
  } catch {
    return false;
  }
}

// песочница: только код бота. Настоящих данных и ключей в ней нет, тема ntfy учебная — тест не позвонит на телефон
async function fillSandbox() {
  const fsp = fs.promises; // в песочнице тысячи файлов: удаляем и копируем фоном
  await fsp.rm(SANDBOX, { recursive: true, force: true });
  await fsp.mkdir(SANDBOX, { recursive: true });
  for (const f of await fsp.readdir(DIR)) {
    if (/\.js$|^(package|control)\.json$/.test(f)) await fsp.copyFile(path.join(DIR, f), path.join(SANDBOX, f));
  }
  const cfg = JSON.parse((await fsp.readFile(path.join(DIR, 'alarm.json'), 'utf8')).replace(/^\uFEFF/, ''));
  await fsp.writeFile(path.join(SANDBOX, 'alarm.json'), JSON.stringify({ ...cfg, topic: 'x-upd', healthcheck_url: '' }, null, 2));
}

// все *.test.js песочницы по очереди: разом они отняли бы процессор у работающего бота
async function runTests() {
  const tests = (await fs.promises.readdir(SANDBOX)).filter((f) => f.endsWith('.test.js')).sort();
  const bad = [];
  for (const t of tests) {
    const r = await run(process.execPath, [t], SANDBOX, 3 * 60 * 1000);
    if (!r.ok) bad.push(`❌ ${t}\n${r.out.slice(-300)}`);
  }
  const ok = tests.length > 0 && !bad.length;
  const head = ok ? `✅ тесты: прошли все ${tests.length}` : `❌ тесты: прошло ${tests.length - bad.length} из ${tests.length}`;
  return { ok, report: [head, ...bad].join('\n').slice(0, 3000) };
}

// новая версия Baileys в песочнице, там же тесты
async function trySandbox(version) {
  const fsp = fs.promises;
  await fillSandbox();
  const pkg = JSON.parse(await fsp.readFile(path.join(SANDBOX, 'package.json'), 'utf8'));
  pkg.dependencies.baileys = version;
  await fsp.writeFile(path.join(SANDBOX, 'package.json'), JSON.stringify(pkg, null, 2));

  const inst = await run(process.execPath, [NPM_CLI, 'install', '--no-audit', '--no-fund'], SANDBOX);
  if (!inst.ok) return { ok: false, report: `установка не прошла:\n${inst.out}` };
  const lines = [];
  let ok = true;
  if (!(await patched(SANDBOX))) {
    ok = false;
    lines.push('❌ патч платформы (WEB → MACOS) не применился — без него WhatsApp не пустит (ошибка 405)');
  } else lines.push('✅ патч платформы применился');
  const tests = await runTests();
  return { ok: ok && tests.ok, report: [...lines, tests.report].join('\n') };
}

async function check(force = false) {
  if (busy) return;
  const st = readState();
  if (!force && st.checkedAt && Date.now() - st.checkedAt < CHECK_EVERY_MS - 60000) return;
  busy = true;
  try {
    const cur = await installedVersion();
    const latest = await latestVersion();
    st.checkedAt = Date.now();
    writeState(st);
    if (!cur || !latest || !newer(latest, cur) || st.notified === latest || st.rolledBack === latest) return;
    log(`⬆ Вышла baileys ${latest} (стоит ${cur}) — проверяю в песочнице`);
    const r = await trySandbox(latest);
    log(`⬆ baileys ${latest} в песочнице: ${r.ok ? 'всё прошло' : 'есть ошибки'}`);
    const s2 = readState();
    s2.notified = latest;
    writeState(s2);
    await notify.send(
      `⬆ Вышла новая версия библиотеки WhatsApp: baileys ${latest} (у тебя ${cur})\n` +
        `Проверка в песочнице:\n${r.report}\n\n` +
        (r.ok ? 'Можно обновлять. Если после обновления бот не подключится за 3 мин — сам вернёт старую версию.' : '⚠ Обновлять не советую: проверки не прошли.'),
      8000,
      { inline_keyboard: [[{ text: r.ok ? `⬆ Обновить до ${latest}` : `⚠ Всё равно обновить до ${latest}`, callback_data: `alarm:update:${latest}` }]] }
    );
  } catch (e) {
    log(`· проверка обновлений: ${(e && e.message) || e}`);
  } finally {
    busy = false;
  }
}

// установить версию в сам бот. `npm install <пакет>` не запускает postinstall, поэтому
// патч платформы (patch-baileys.js) запускаем сами — без него WhatsApp не пустит (405)
async function install(version, dir = DIR) {
  const r = await run(process.execPath, [NPM_CLI, 'install', `baileys@${version}`, '--save-exact', '--no-audit', '--no-fund'], dir);
  const p = await run(process.execPath, [path.join(dir, 'patch-baileys.js')], dir, 60000);
  return { ok: r.ok && p.ok && (await patched(dir)) && (await installedVersion(dir)) === version, out: `${r.out}\n${p.out}` };
}

// кнопка «Обновить». canRestart() — можно ли сейчас перезапускаться (не звонит будильник, нет буста)
async function apply(version, canRestart, restart) {
  if (busy) return notify.send('⏳ Обновление уже идёт');
  busy = true;
  try {
    const cur = await installedVersion();
    if (cur === version) return notify.send(`✅ baileys ${version} уже стоит`);
    if (!canRestart()) return notify.send('⏸ Сейчас не обновляю: звонит будильник или идёт ускорение перед отметкой. Нажми кнопку позже');
    log(`⬆ Обновляю baileys ${cur} → ${version}`);
    const r = await install(version);
    if (!r.ok) {
      log(`⬆ Обновление не встало — возвращаю ${cur}`);
      const back = await install(cur);
      if (!back.ok) {
        log(`🔴 Откат на baileys ${cur} не удался`);
        return notify.send(`🔴 Обновление до ${version} не встало, и откат на ${cur} тоже! Бот работает, пока его не перезапустят — напиши мне, не перезапускай ПК\n${back.out.slice(-300)}`);
      }
      return notify.send(`❌ Обновление до ${version} не установилось, оставил ${cur}\n${r.out.slice(-300)}`);
    }
    writeState({ ...readState(), applying: version, prev: cur, at: Date.now() });
    await notify.send(`⬆ baileys ${version} установлена, перезапускаю бота…`);
    restart();
  } finally {
    busy = false;
  }
}

// после запуска: если только что обновлялись — ждём связь, иначе откат
let connectTimer = null;
function onStart(restart) {
  const st = readState();
  if (!st.applying) return;
  connectTimer = setTimeout(async () => {
    const s = readState();
    log(`⬆ После обновления до ${s.applying} нет связи 3 мин — откатываю на ${s.prev}`);
    const r = await install(s.prev);
    writeState({ ...s, applying: null, rolledBack: s.applying });
    await notify.send(
      r.ok
        ? `↩ После обновления до baileys ${s.applying} бот не подключился за 3 мин — вернул ${s.prev}, перезапускаю`
        : `🔴 Откат на baileys ${s.prev} не удался — бот может не работать!\n${r.out.slice(-300)}`
    );
    restart();
  }, CONNECT_WAIT_MS);
}

function onConnected() {
  const st = readState();
  if (st.applying) {
    clearTimeout(connectTimer);
    log(`✅ baileys ${st.applying} работает — связь с WhatsApp есть`);
    notify.send(`✅ Обновление до baileys ${st.applying} прошло: связь с WhatsApp есть (было ${st.prev}). Прогоняю тесты, итог пришлю через пару минут`);
    writeState({ ...st, applying: null, testing: st.applying });
  }
  if (st.applying || st.testing) setTimeout(testInstalled, TEST_AFTER_MS).unref(); // testing остался — прошлый прогон оборвал перезапуск
}

// тесты на той библиотеке, с которой бот работает: своей в песочнице нет, и Node берёт её из папки бота
async function testInstalled() {
  const version = readState().testing;
  if (busy || !version) return;
  busy = true;
  let report;
  try {
    await fillSandbox();
    report = (await runTests()).report;
  } catch (e) {
    report = `⚠ тесты не запустились: ${(e && e.message) || e}`;
  } finally {
    busy = false;
  }
  log(`⬆ baileys ${version} после обновления: ${report.split('\n')[0]}`);
  writeState({ ...readState(), testing: null });
  await notify.send(`🧪 baileys ${version} после обновления\n${report}`);
}

function init(logFn) {
  log = logFn;
  setTimeout(() => check(), 3 * 60 * 1000).unref();
  setInterval(() => check(), 60 * 60 * 1000).unref();
}

module.exports = { init, check, apply, onStart, onConnected, newer, installedVersion, _trySandbox: trySandbox, _install: install, _testInstalled: testInstalled };
