'use strict';

// Фоновые операции с диском идут в пуле потоков Node (по умолчанию 4). Если диск завис, 4 зависшие
// записи заняли бы весь пул, и встали бы даже DNS-запросы при переподключении. 16 — с запасом.
process.env.UV_THREADPOOL_SIZE = process.env.UV_THREADPOOL_SIZE || '16';

/**
 * Вотчер WhatsApp на Baileys (без браузера).
 * Ищет в сообщениях слово-триггер и ставит на такое сообщение реакцию.
 *
 * Запуск:  npm start      — боевой режим
 *          npm run dry    — только показывать в консоли, ничего не ставить
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const qrcode = require('qrcode-terminal');
const profile = require('./profile'); // второй аккаунт (гость): OTBOT_PROFILE=<имя>, данные в profiles/<имя>
const GUEST = profile.GUEST; // гость — только ловля «отмечаемся», без будильника, удалённых и прочего
const notify = require('./notify');
const fscache = require('./fscache'); // настройки в памяти: лайк не ждёт диск
const { makeWriteBehindKeys } = require('./keystore'); // ключи WhatsApp пишутся на диск фоном
const stt = require('./stt');
const voice = require('./voice');
const alarm = require('./alarm');
const selfcheck = require('./selfcheck');
const edge = require('./fastest-edge');
const logbook = require('./logbook');
const pino = require('pino');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  Browsers,
  DisconnectReason,
  normalizeMessageContent,
  downloadMediaMessage,
  BufferJSON,
  isJidStatusBroadcast,
  isJidNewsletter,
} = require('baileys');

// ----------------------------- НАСТРОЙКИ -----------------------------
// Слово/фраза, при котором ставим реакцию (регистр не важен).
const TRIGGER = (process.env.TRIGGER || 'отмечаемся').toLowerCase();

// Какую реакцию ставить. Можно: 👍 ❤️ 😂 🔥 ✅ 🙌 и т.д.
const REACTION = process.env.REACTION || '👍';

// true = ничего не отправлять, только писать в консоль (для проверки).
const DRY_RUN = process.argv.includes('--dry') || process.env.DRY_RUN === '1';

// Ограничить работу конкретными чатами (по части названия, через запятую).
// Пусто = все чаты. Для групп — название группы, для личных — номер.
const ONLY_CHATS = (process.env.ONLY_CHATS || '')
  .split(',')
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);

// Случайная задержка перед реакцией, мс (чтобы не выглядело как робот).
// По умолчанию без задержки (0). DELAY_MS=500 — ровно 500 мс,
// DELAY_MIN_MS / DELAY_MAX_MS — свой диапазон.
const DELAY_FIXED = process.env.DELAY_MS !== undefined ? Number(process.env.DELAY_MS) : null;
const DELAY_MIN = Number(process.env.DELAY_MIN_MS || 0);
const DELAY_MAX = Math.max(DELAY_MIN, Number(process.env.DELAY_MAX_MS || 0));

// Управление из PcBot (Telegram-меню «Настройки отъебота») через файл control.json:
//   enabled  — false = ловля остановлена, сообщения с триггером пропускаем
//   delay_ms — задержка перед реакцией, мс (нет поля = как в настройках выше)
const CONTROL_FILE = path.join(profile.DATA_DIR, 'control.json');
let controlCache = { text: undefined, value: null };

function readControl() {
  const text = fscache.readText(CONTROL_FILE); // из памяти; изменения файла подхватываются фоном за ~1 с
  if (text === controlCache.text && controlCache.value) return controlCache.value;
  try {
    const value = parseControl(JSON.parse(text));
    controlCache = { text, value };
    return value;
  } catch {
    controlCache = { text: undefined, value: null };
    return { enabled: true, delayMs: null, alarm: true };
  }
}

function parseControl(c) {
  const d = Number(c.delay_ms);
  const hasDelay = c.delay_ms !== undefined && c.delay_ms !== null && Number.isFinite(d);
  return {
    enabled: c.enabled !== false,
    delayMs: hasDelay ? Math.min(Math.max(d, 0), 60000) : null,
    alarm: c.alarm !== false, // false = будильник на телефон выключен
    deleted_own: c.deleted_own === true, // true = удалённые свои сообщения тоже присылать (для теста)
    debug_upsert: c.debug_upsert === true, // true = писать в журнал всё, что приходит от WhatsApp
  };
}

function reactionDelay() {
  const ctl = readControl();
  if (ctl.delayMs !== null) return ctl.delayMs;
  if (DELAY_FIXED !== null && !Number.isNaN(DELAY_FIXED)) return Math.max(0, DELAY_FIXED);
  return DELAY_MIN + Math.floor(Math.random() * (DELAY_MAX - DELAY_MIN + 1));
}

// Реагировать и на свои собственные сообщения.
// 1 = да (по умолчанию), 0 = только на чужие.
const REACT_TO_MINE = (process.env.REACT_TO_MINE ?? '1') !== '0';
// ---------------------------------------------------------------------

const DIR = profile.DATA_DIR; // данные этого аккаунта (у основного — рядом с кодом)
const AUTH_DIR = path.join(DIR, 'auth');
const LOG_FILE = process.env.LOG_FILE ? path.resolve(process.env.LOG_FILE) : path.join(DIR, 'activity.log');
// QR-код дублируется в файл: бот при автозапуске работает без консоли.
const QR_FILE = path.join(DIR, 'qr.txt');
// Замок от второго экземпляра: два бота на одной сессии конфликтуют.
const LOCK_FILE = path.join(DIR, 'bot.lock');
// Имена из вашей телефонной книги. WhatsApp присылает их один раз при синхронизации,
// поэтому сохраняем на диск, чтобы не терять после перезапуска.
const CONTACTS_FILE = path.join(DIR, 'contacts.json');
let qrNoticeShown = false;

function otherInstancePid() {
  let pid = 0;
  try {
    pid = Number(fs.readFileSync(LOCK_FILE, 'utf8').trim());
    if (!pid || pid === process.pid) return 0;
    process.kill(pid, 0); // жив?
    return isNodeProcess(pid) ? pid : 0; // PID мог достаться чужому процессу после перезагрузки
  } catch (err) {
    // EPERM = процесс существует, но принадлежит другой сессии
    // (например, бот запущен задачей при старте Windows) — второй не нужен.
    return err && err.code === 'EPERM' && isNodeProcess(pid) ? pid : 0;
  }
}

// Замок остаётся на диске после перезагрузки, а PID переиспользуется другими программами.
// Считаем бота живым, только если по этому PID работает именно node.
function isNodeProcess(pid) {
  try {
    const out = require('child_process').execFileSync(
      'tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'],
      { encoding: 'utf8', windowsHide: true, timeout: 5000 }
    );
    return /"node\.exe"/i.test(out);
  } catch {
    return true; // не смогли проверить — осторожнее считать, что бот жив
  }
}

function takeLock() {
  try {
    fs.writeFileSync(LOCK_FILE, String(process.pid), 'utf8');
  } catch {
    /* без замка тоже работаем */
  }
}

function releaseLock() {
  try {
    if (fs.readFileSync(LOCK_FILE, 'utf8').trim() === String(process.pid)) {
      fs.unlinkSync(LOCK_FILE);
    }
  } catch {
    /* файла уже нет */
  }
}

// «Пульс»: раз в 30 секунд пишем время в файл. По нему при следующем запуске видно,
// сколько бот не работал и закрыли его штатно или он оборвался (выключение ПК, сбой).
const HEARTBEAT_FILE = path.join(DIR, 'heartbeat.json');
const HEARTBEAT_EVERY_MS = 30000;
const DOWNTIME_ALERT_MS = 120000; // меньше — это обычный перезапуск, не тревожим
let stopReason = '';
let beating = false; // пульс пишется прямо сейчас
let waConnected = false; // есть ли связь с WhatsApp (для статуса в PcBot)

// Обычный пульс — фоном (зависший диск не стопорит бота); при остановке (stopReason задан) — сразу,
// потому что следом выход из процесса.
function writeHeartbeat() {
  const data = JSON.stringify({ ts: Date.now(), pid: process.pid, stopReason, connected: waConnected });
  if (!stopReason) {
    if (beating) return; // диск завис на прошлой записи — не копим новые: они займут все фоновые потоки
    beating = true;
    return void fs.writeFile(HEARTBEAT_FILE, data, 'utf8', () => (beating = false));
  }
  try {
    fs.writeFileSync(HEARTBEAT_FILE, data, 'utf8');
  } catch {
    /* не критично */
  }
}

function readHeartbeat() {
  try {
    return JSON.parse(fs.readFileSync(HEARTBEAT_FILE, 'utf8'));
  } catch {
    return null;
  }
}

function fmtDuration(ms) {
  const min = Math.round(ms / 60000);
  if (min < 60) return `${min} мин`;
  const h = Math.floor(min / 60);
  return `${h} ч ${min % 60} мин`;
}

// Служебные сообщения библиотеки шифрования (libsignal) печатаются в консоль целыми
// дампами ключей и раздували console.log. Пользы от них нет — отбрасываем.
const SIGNAL_NOISE = /^(Closing session|Closing open session|Opening session|Removing old closed session|Session already|Decrypted message with closed session|Migrating session|Closing stale open session)/;
for (const k of ['log', 'info', 'warn', 'error']) {
  const orig = console[k].bind(console);
  console[k] = (...args) => {
    if (typeof args[0] === 'string' && SIGNAL_NOISE.test(args[0])) return;
    orig(...args);
  };
}

// Ошибки библиотеки WhatsApp: важные переводим в понятную строку журнала, остальное — в консоль.
function onLibLog(raw) {
  let r;
  try {
    r = JSON.parse(raw);
  } catch {
    process.stdout.write(raw);
    return;
  }
  if (r.msg === 'stream errored out') return; // видно по строке о переподключении
  if (r.msg === 'failed to decrypt message') {
    track((st) => st.decryptFails++);
    const work = markUndecrypted(r.key);
    if (work) {
      log(`⚠ Не удалось расшифровать сообщение в «${groupNames.get(normalizeJid(r.key.remoteJid))}» — WhatsApp пришлёт его повторно, возможна задержка`);
    }
    return;
  }
  process.stdout.write(raw);
}
const logger = pino({ level: process.env.DEBUG ? 'debug' : 'error' }, {
  write: (raw) => {
    try {
      onLibLog(raw);
    } catch (e) {
      log(`· журнал библиотеки: ${(e && e.message) || e}`); // исключение отсюда сорвало бы приём сообщения
    }
  },
});

// ---------- здоровье бота: сводка в журнал раз в 6 часов и в Telegram раз в сутки ----------
const LOG_KEEP_MS = 48 * 60 * 60 * 1000; // записи старше 48 часов удаляются
const TRAY_LOG = path.join(__dirname, 'tray.log');
const SUMMARY_EVERY_MS = 6 * 60 * 60 * 1000;
const DAILY_REPORT_HOUR = 9; // утренняя сводка в Telegram, час по часам ПК
const LAG_ALERT_MS = 500; // подвисание дольше — пишем в журнал сразу
const BOOT_PERIOD_S = 600; // первые 10 минут после включения ПК подвисания ожидаемы

const newStats = () => ({
  since: Date.now(),
  onlineMs: 0, // сколько времени была связь с WhatsApp
  drops: 0,
  longestDropMs: 0,
  decryptFails: 0,
  maxLagMs: 0,
  triggers: 0, // поставлено лайков на «отмечаемся»
  failed: 0, // лайков, которые поставить не удалось
  slowestMs: 0, // самая долгая реакция от получения до отправки
});
const stats6h = newStats(); // для сводки в журнале
const statsDay = newStats(); // для утренней сводки в Telegram
function track(fn) {
  fn(stats6h);
  fn(statsDay);
}

let onlineSince = 0; // когда появилась связь (0 = сейчас нет)
function healthOnline(on) {
  const now = Date.now();
  if (on && !onlineSince) onlineSince = now;
  if (!on && onlineSince) {
    track((st) => (st.onlineMs += now - Math.max(onlineSince, st.since)));
    onlineSince = 0;
  }
}

function summaryText(st, sep) {
  const span = Date.now() - st.since;
  const pct = span > 0 ? Math.min(100, (st.onlineMs / span) * 100).toFixed(1) : '100';
  const e = edge.current();
  const mem = Math.round(process.memoryUsage().rss / 1048576);
  return [
    `связь ${pct}% времени, разрывов ${st.drops}` + (st.drops ? ` (самый долгий ${(st.longestDropMs / 1000).toFixed(1)} с)` : ''),
    `«отмечаемся»: лайков ${st.triggers}` + (st.triggers ? ` (самый долгий ${st.slowestMs} мс)` : '') + (st.failed ? `, НЕ поставлено ${st.failed}` : ''),
    `не расшифровано ${st.decryptFails}, макс. подвисание ${st.maxLagMs} мс`,
    `сервер ${e ? `${e.address} ${e.ms} мс` : 'по DNS'}, память ${mem} МБ`,
  ].join(sep);
}

// Подвести итог периода: подсчёт связи обнуляется вместе со статистикой.
function closePeriod(st) {
  healthOnline(false);
  const span = Date.now() - st.since;
  const text = summaryText(st, '\n');
  Object.assign(st, newStats());
  if (waConnected) healthOnline(true);
  return { span, text };
}

function logSummary() {
  const { span, text } = closePeriod(stats6h);
  log(`🩺 Сводка за ${fmtDuration(span)}: ${text.split('\n').join(', ')}`);
}

function sendDailyReport() {
  if (GUEST) return;
  const { span, text } = closePeriod(statsDay);
  log('🩺 Утренняя сводка отправлена в Telegram');
  notify.send(`🩺 отъебот за ${fmtDuration(span)}:\n${text}`);
}

function scheduleDailyReport() {
  const next = new Date();
  next.setHours(DAILY_REPORT_HOUR, 0, 0, 0);
  if (next <= new Date()) next.setDate(next.getDate() + 1);
  setTimeout(() => {
    sendDailyReport();
    scheduleDailyReport();
  }, next - Date.now()).unref();
}

// Подвисание процесса: таймер раз в секунду должен срабатывать вовремя.
// Если опоздал — всё это время бот не мог обработать сообщение.
function watchEventLoop() {
  let expected = Date.now() + 1000;
  setInterval(() => {
    const lag = Date.now() - expected;
    expected = Date.now() + 1000;
    track((st) => (st.maxLagMs = Math.max(st.maxLagMs, lag)));
    if (lag > LAG_ALERT_MS) {
      const boot = os.uptime() < BOOT_PERIOD_S ? ' — идёт загрузка ПК' : ' (нагрузка на ПК или сон)';
      log(`⚠ Бот подвис на ${lag} мс${boot} — в это время реакция не ставилась бы`);
    }
  }, 1000).unref();
}

async function trimLogs() {
  logPaused = true; // пока файл переписывается, новые строки ждут в очереди — иначе они пропали бы
  while (logInFlight) await sleep(20);
  const n = (await logbook.trimFile(LOG_FILE, LOG_KEEP_MS)) + (await logbook.trimFile(TRAY_LOG, LOG_KEEP_MS));
  logPaused = false;
  flushLog();
  if (n) log(`🧹 Журналы очищены от записей старше 48 ч: удалено строк ${n}`);
}

// Повышенный приоритет процесса: бот не будет «засыпать», когда компьютер загружен.
// High — «высокий» (боту нужно мало процессора, другим программам это почти не мешает);
// можно задать BOT_PRIORITY=AboveNormal или BOT_PRIORITY=0 (не менять).
function raisePriority() {
  if (process.platform !== 'win32') return;
  const raw = process.env.BOT_PRIORITY || 'High';
  if (raw === '0' || raw.toLowerCase() === 'off') return;
  const { PRIORITY_HIGH, PRIORITY_ABOVE_NORMAL } = os.constants.priority;
  try {
    os.setPriority(/^above/i.test(raw) ? PRIORITY_ABOVE_NORMAL : PRIORITY_HIGH);
  } catch {
    /* приоритет — не критично */
  }
}

// Журнал пишется фоном: если диск завис, бот не ждёт его (раньше каждая строка блокировала бота).
let logQueue = '';
let logInFlight = '';
let logPaused = false;
function log(msg) {
  const line = `[${new Date().toLocaleString('ru-RU')}] ${msg}`;
  if (process.stdout.isTTY) console.log(line); // при автозапуске вывод идёт в console.log — не дублируем
  logQueue += line + '\n';
  if (!logInFlight) flushLog();
}
// Вывод библиотек (console.log / console.err.log) — это тоже файлы, и обычная запись в них держит бота, пока диск занят.
function backgroundConsole() {
  for (const [fd, stream] of [[1, process.stdout], [2, process.stderr]]) {
    if (stream.isTTY) continue;
    let queue = '';
    let busy = false;
    const flush = () => {
      if (busy || !queue) return;
      const text = queue;
      queue = '';
      busy = true;
      fs.write(fd, text, () => {
        busy = false;
        flush();
      });
    };
    stream.write = (chunk) => {
      queue += chunk;
      flush();
      return true;
    };
  }
}
function flushLog() {
  if (!logQueue || logPaused) return;
  logInFlight = logQueue;
  logQueue = '';
  fs.appendFile(LOG_FILE, logInFlight, () => {
    logInFlight = '';
    flushLog();
  });
}
process.on('exit', () => {
  try {
    if (logInFlight || logQueue) fs.appendFileSync(LOG_FILE, logInFlight + logQueue); // при выходе — сразу
  } catch {}
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// уже обработанные сообщения — защита от дублей
const seen = new Set();

// имена, как они записаны в вашей телефонной книге: jid → имя (хранятся в contacts.json)
const savedNames = new Map();
// имена из профилей собеседников (pushName): jid → имя; запасной вариант
const contactNames = new Map();
// названия групп: jid → название (хранятся в groups.json, чтобы после перезапуска не ходить в сеть)
const groupNames = new Map();
// данные групп (участники) для отправки реакции без запроса к серверу: jid → metadata
const groupMeta = new Map();
const GROUPS_FILE = process.env.GROUPS_FILE || path.join(DIR, 'groups.json'); // тесты подменяют, чтобы не портить настоящий

function loadGroupNames() {
  try {
    const data = JSON.parse(fs.readFileSync(GROUPS_FILE, 'utf8'));
    for (const [jid, name] of Object.entries(data)) if (name) groupNames.set(jid, String(name));
  } catch {
    /* файла ещё нет */
  }
}

// Рабочий ли это чат: группа — по номеру (alarm.json: groups), личный чат — по имени или телефону (chats).
// ONLY_CHATS (переменная окружения) главнее и работает по названию.
const workChats = () => (ONLY_CHATS.length ? ONLY_CHATS : alarm.chatList());
function workChat(jid, name) {
  if (!workChats().length) return true;
  const phone = phoneFromJid(jid);
  return ONLY_CHATS.length ? ONLY_CHATS.some((x) => `${name || ''} ${phone}`.toLowerCase().includes(x)) : alarm.chatAllowed(name || '', phone, jid);
}

let groupsSaveTimer = null;
function saveGroupNamesSoon() {
  if (groupsSaveTimer) return;
  groupsSaveTimer = setTimeout(() => {
    groupsSaveTimer = null;
    const tmp = GROUPS_FILE + '.tmp'; // фоном; кэш названий — не критично
    fs.promises.writeFile(tmp, JSON.stringify(Object.fromEntries(groupNames), null, 1), 'utf8').then(() => fs.promises.rename(tmp, GROUPS_FILE)).catch(() => {});
  }, 2000);
}

function rememberGroupMeta(meta) {
  if (!meta || !meta.id) return;
  const jid = normalizeJid(meta.id);
  groupMeta.set(jid, meta);
  const name = String(meta.subject || '').trim();
  const old = groupNames.get(jid);
  if (name && old !== name) {
    groupNames.set(jid, name);
    saveGroupNamesSoon();
    const bound = alarm.groupName(jid);
    if (old && bound) {
      log(`ℹ Рабочую группу «${old}» переименовали в «${name}» — слежу за ней по-прежнему, как за «${bound}»`);
      if (!GUEST) notify.send(`ℹ Рабочую группу «${old}» переименовали в «${name}».\nСлежу за ней по-прежнему, в сообщениях бота она останется «${bound}»`, 8000, null, true);
    }
  }
}

// Список устройств участников. По умолчанию библиотека хранит его 5 минут, и лайк раз в сутки
// всегда ждал запроса к серверу. Храним 2 часа (прогрев ниже обновляет каждые 30 минут,
// о новых устройствах WhatsApp сообщает сам) и не теряем при переподключении.
const NodeCache = require('@cacheable/node-cache');
const userDevicesCache = new (NodeCache.default || NodeCache)({ stdTTL: 2 * 60 * 60, useClones: false });
const PREWARM_EVERY_MS = 30 * 60 * 1000;

// Прогрев рабочих групп: заранее узнаём устройства участников и создаём с ними шифрованные сессии.
// Тогда при «отмечаемся» реакция уходит сразу, без двух запросов к серверу перед отправкой.
// Перемерить серверы WhatsApp; в журнал — только при смене сервера.
// Новый сервер используется со следующего переподключения.
let edgeShown = '';
async function pickEdge() {
  const b = await edge.refresh();
  const shown = b ? b.address : 'dns';
  if (shown !== edgeShown) log(`Сервер WhatsApp: ${b ? `${b.address} (${b.ms} мс)` : 'обычный DNS (замер не удался)'}`);
  edgeShown = shown;
}

async function prewarmGroups(quiet = false) {
  const s = sock;
  if (!s || !waConnected) return;
  const t0 = Date.now();
  try {
    const metas = [...groupMeta.values()].filter((m) => workChat(normalizeJid(m.id), m.subject));
    const users = [...new Set(metas.flatMap((m) => (m.participants || []).map((p) => p.id)))];
    if (!users.length) return;
    const devices = await s.getUSyncDevices(users, false, false);
    await s.assertSessions(devices.map((d) => d.jid));
    if (!quiet) log(`Прогрев: ${metas.length} групп (${metas.map((m) => `${m.subject}${m.isCommunity ? ' [сообщество]' : m.isCommunityAnnounce ? ' [объявления сообщества]' : ''}`).join(', ')}), ${users.length} участников, ${devices.length} устройств — за ${Date.now() - t0} мс`);
    return { groups: metas.length, devices: devices.length, ms: Date.now() - t0 };
  } catch (err) {
    log(`Прогрев не удался: ${(err && err.message) || err}`);
  }
  return null;
}

// состав группы изменился — перечитываем её данные в фоне
function refreshGroupMeta(jid) {
  if (!sock || !jid) return;
  sock
    .groupMetadata(jid)
    .then((meta) => {
      rememberGroupMeta(meta);
      // в рабочую группу добавили людей — заранее готовим шифрование для них, а не в момент лайка
      if (!workChat(normalizeJid(jid), meta && meta.subject)) return;
      clearTimeout(membersWarm);
      membersWarm = setTimeout(() => prewarmGroups(true), 2000);
      membersWarm.unref();
    })
    .catch(() => groupMeta.delete(normalizeJid(jid)));
}
let membersWarm = null;

let sock = null;
let contactsSyncTried = false;
let namesLoaded = null; // был ли файл с именами при запуске
let offlineTimer = null;
let offlineAlerted = false;
let starting = false;
let stopped = false;
let waVersion = null; // версия WhatsApp Web: один запрос за запуск процесса
let reconnectFails = 0; // подряд неудачных подключений — для паузы перед следующим
let everConnected = false; // было ли уже подключение за этот запуск
let droppedAt = 0; // когда пропала связь (0 = связь есть)
let dropCode;
let openedOnce = false; // дошло ли текущее подключение до «связь есть»

// ---------- сторож связи ----------
// Связь иногда умирает молча: соединение вроде открыто, а сообщения не идут. Библиотека замечает это
// через 35–65 с и ещё до 30 с ждёт вежливого закрытия. Поэтому сами: тишина дольше IDLE_S — спрашиваем
// сервер, не ответил за PROBE_S — рвём соединение сразу и подключаемся заново.
// Считаем тиками таймера, а не по часам: подвисание ПК — это один тик, а не «сервер молчит».
const IDLE_S = 10;
const IDLE_HOT_S = 4; // скоро отметка (режим ускорения)
const PROBE_S = 5;
let lastFrameAt = 0; // когда от сервера пришло хоть что-то
let idleTicks = 0;
let probe = null; // { sock, ticks }
function linkTick() {
  const s = sock;
  const slept = Date.now() - linkTick.at > 10000; // ПК спал или подвисал — проверить связь сразу
  linkTick.at = Date.now();
  if (!s || !waConnected) return void (idleTicks = 0, probe = null);
  if (lastFrameAt > linkTick.seen) {
    linkTick.seen = lastFrameAt;
    idleTicks = 0;
    probe = null;
    return;
  }
  if (probe && probe.sock === s) {
    if (++probe.ticks >= PROBE_S) dropLink(s, `сервер молчит ${idleTicks + probe.ticks} с`);
    return;
  }
  if (++idleTicks < (boost.active() ? IDLE_HOT_S : IDLE_S) && !slept) return;
  probe = { sock: s, ticks: 0 };
  Promise.resolve()
    .then(() => s.sendNode({ tag: 'iq', attrs: { id: s.generateMessageTag(), to: 's.whatsapp.net', type: 'get', xmlns: 'w:p' }, content: [{ tag: 'ping', attrs: {} }] }))
    .catch(() => {});
}
linkTick.seen = 0;
linkTick.at = Date.now();

// Оборвать мёртвое соединение немедленно: дальше сработает обычное переподключение.
function dropLink(s, why) {
  if (!s || s !== sock || !waConnected) return;
  log(`⚡ Переподключаюсь: ${why}`);
  waConnected = false;
  liveSock = null;
  idleTicks = 0;
  probe = null;
  const raw = s.ws && s.ws.socket;
  if (raw && typeof raw.terminate === 'function') raw.terminate();
  else if (typeof s.end === 'function') s.end(new Error(why));
}

function reconnectDelayMs() {
  const steps = [50, 500, 1000, 2000, 5000]; // первый разрыв — почти всегда плановый со стороны WhatsApp: сразу обратно
  return steps[Math.min(reconnectFails, steps.length - 1)];
}

function getText(msg) {
  // разворачиваем обёртки (исчезающие сообщения, «просмотр один раз» и т.п.),
  // иначе текст внутри них не виден
  const m = normalizeMessageContent(msg.message);
  if (!m) return '';
  return (
    m.conversation ||
    (m.extendedTextMessage && m.extendedTextMessage.text) ||
    (m.imageMessage && m.imageMessage.caption) ||
    (m.videoMessage && m.videoMessage.caption) ||
    (m.documentMessage && m.documentMessage.caption) ||
    ''
  );
}

// «12345:12@s.whatsapp.net» → «12345@s.whatsapp.net»
function normalizeJid(jid) {
  if (!jid) return '';
  const [user, server] = String(jid).split('@');
  const bare = user.split(':')[0];
  return server ? `${bare}@${server}` : bare;
}

// «12345» → «12345@s.whatsapp.net», jid оставляем как есть
function toJid(id) {
  if (!id) return '';
  const s = String(id);
  return s.includes('@') ? normalizeJid(s) : `${s}@s.whatsapp.net`;
}

function phoneFromJid(jid) {
  const key = normalizeJid(jid);
  if (!key.endsWith('@s.whatsapp.net')) return '';
  const bare = key.split('@')[0];
  return /^\d{6,}$/.test(bare) ? `+${bare}` : '';
}

function loadSavedNames() {
  try {
    const data = JSON.parse(fs.readFileSync(CONTACTS_FILE, 'utf8'));
    for (const [jid, name] of Object.entries(data)) if (name) savedNames.set(jid, String(name));
    return true;
  } catch {
    return false; // файла ещё нет
  }
}

let saveTimer = null;
function saveSavedNamesSoon() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    const tmp = CONTACTS_FILE + '.tmp'; // фоном; кэш имён — не критично
    fs.promises.writeFile(tmp, JSON.stringify(Object.fromEntries(savedNames), null, 1), 'utf8').then(() => fs.promises.rename(tmp, CONTACTS_FILE)).catch(() => {});
  }, 2000);
}

// Событие контакта: `name` — имя из вашей телефонной книги,
// `notify`/`verifiedName` — имя из профиля самого человека.
function rememberContact(contact) {
  if (!contact) return;
  const ids = [contact.id, contact.lid, contact.phoneNumber].map(toJid).filter(Boolean);

  const saved = (contact.name || '').trim();
  if (saved) {
    let changed = false;
    for (const jid of ids) {
      if (savedNames.get(jid) !== saved) {
        savedNames.set(jid, saved);
        changed = true;
      }
    }
    if (changed) saveSavedNamesSoon();
  }

  const profile = (contact.notify || contact.verifiedName || contact.username || '').trim();
  if (profile) for (const jid of ids) contactNames.set(jid, profile);
}

// Запоминаем имя отправителя из каждого входящего сообщения:
// WhatsApp присылает его в pushName, отдельного списка контактов в этой версии нет.
function learnName(msg) {
  const k = (msg && msg.key) || {};
  if (k.fromMe) return;
  const name = ((msg && msg.pushName) || '').trim();
  if (!name) return;
  const ids = k.participant ? [k.participant, k.participantAlt] : [k.remoteJid, k.remoteJidAlt];
  for (const id of ids) {
    const jid = normalizeJid(id);
    if (jid && !contactNames.has(jid)) contactNames.set(jid, name);
  }
}

function rememberChat(chat) {
  if (!chat || !chat.id) return;
  const jid = normalizeJid(chat.id);
  const name = String(chat.name || '').trim();
  if (jid.endsWith('@g.us') && name && groupNames.get(jid) !== name) {
    groupNames.set(jid, name);
    saveGroupNamesSoon();
  }
}

// Все варианты идентификатора: сам jid + соответствующий номер/LID
async function jidVariants(jid) {
  const key = normalizeJid(jid);
  const out = [key];
  const mapping = sock && sock.signalRepository && sock.signalRepository.lidMapping;
  if (mapping) {
    try {
      if (key.endsWith('@lid')) {
        const pn = await mapping.getPNForLID(key);
        if (pn) out.push(normalizeJid(pn));
      } else if (key.endsWith('@s.whatsapp.net')) {
        const lid = await mapping.getLIDForPN(key);
        if (lid) out.push(normalizeJid(lid));
      }
    } catch {
      /* сопоставления нет — не страшно */
    }
  }
  return out;
}

// Имя из вашей телефонной книги; '' — если контакта нет в книге
async function lookupSavedName(jid) {
  if (!jid) return '';
  for (const v of await jidVariants(jid)) {
    if (savedNames.has(v)) return savedNames.get(v);
  }
  return '';
}

// Имя из профиля собеседника (запасной вариант); '' — если не знаем
async function lookupProfileName(jid) {
  if (!jid) return '';
  for (const v of await jidVariants(jid)) {
    if (contactNames.has(v)) return contactNames.get(v);
  }
  return '';
}

async function getGroupName(jid) {
  const key = normalizeJid(jid);
  if (groupNames.has(key)) return groupNames.get(key);
  try {
    const meta = await sock.groupMetadata(key);
    rememberGroupMeta({ ...meta, id: key });
    return groupNames.get(key) || key;
  } catch {
    return key;
  }
}

// Имя отправителя (для групп)
async function getSenderName(msg) {
  const k = msg.key || {};

  if (k.fromMe) {
    const me = sock && sock.user;
    return (me && (me.name || me.verifiedName)) || msg.pushName || 'я';
  }

  const ids = [k.participant, k.participantAlt, k.remoteJid, k.remoteJidAlt].filter(Boolean);

  // 1) имя из вашей телефонной книги
  for (const id of ids) {
    const name = await lookupSavedName(id);
    if (name) return name;
  }

  // 2) контакта в книге нет — имя, которое человек указал у себя в профиле
  for (const id of ids) {
    const name = await lookupProfileName(id);
    if (name) return name;
  }
  const pushName = (msg.pushName || '').trim();
  if (pushName) {
    if (ids[0]) contactNames.set(normalizeJid(ids[0]), pushName);
    return pushName;
  }

  for (const id of ids) {
    const phone = phoneFromJid(id);
    if (phone) return phone;
  }

  return 'неизвестный';
}

// Название чата: для группы — её название, для личного — имя контакта или номер
async function getChatLabel(jid, msg) {
  const isGroup = jid.endsWith('@g.us');
  // привязанная группа — под постоянным именем: от него зависят «через раз» и журнал вызовов
  if (isGroup) return { isGroup, chatName: alarm.groupName(jid) || (await getGroupName(jid)) };

  const pushName = msg && !msg.key.fromMe ? (msg.pushName || '').trim() : '';
  const name =
    (await lookupSavedName(jid)) ||
    (msg && (await lookupSavedName(msg.key.remoteJidAlt))) ||
    (await lookupProfileName(jid)) ||
    pushName;

  let phone = phoneFromJid(jid) || phoneFromJid(msg && msg.key.remoteJidAlt);
  if (!phone && jid.endsWith('@lid') && sock && sock.signalRepository && sock.signalRepository.lidMapping) {
    try {
      const pn = await sock.signalRepository.lidMapping.getPNForLID(jid);
      phone = phoneFromJid(pn);
    } catch {
      /* сопоставления нет */
    }
  }

  return { isGroup, chatName: name || phone || 'неизвестный контакт' };
}

const alarmSeen = new Set();
const hinted = new Set(); // сообщения, по которым уже была подсказка «Похоже на отмечаемся?»
const trigger = require('./trigger');
const boost = require('./boost');

// «Похоже на вызов?» → кнопка «Это вызов — разбуди»: обрабатываем сообщение как вызов
const maybeCalls = new Map(); // id → { msg, at }
alarm.setForceCallHandler((id) => {
  const m = maybeCalls.get(id);
  if (!m) {
    notify.send('⚠ Не нашёл это сообщение (бот перезапускался?) — загляни в чат сам');
    return;
  }
  maybeCalls.delete(id);
  log('⏰ «Это вызов» по кнопке из Telegram — обрабатываю как вызов');
  handleMessage(m.msg, { force: true });
});

// Кэш сообщений за 48 ч (на диске, переживает перезапуск): если сообщение удалят у всех,
// бот пришлёт в Telegram, что там было. Фото, видео и голосовые скачиваются в msg_media.
// Свои сообщения кэшируются, только если в control.json "deleted_own": true (для теста).
const MSG_CACHE_FILE = process.env.MSG_CACHE_FILE || path.join(DIR, 'msg_cache.json'); // тесты подменяют
const MSG_MEDIA_DIR = process.env.MSG_MEDIA_DIR || path.join(DIR, 'msg_media');
const MSG_CACHE_KEEP_MS = 72 * 60 * 60 * 1000; // WhatsApp даёт «удалить у всех» ~2 суток — храним с запасом
const REVOKED_KEEP_MS = 7 * 24 * 60 * 60 * 1000; // удалённое, которое не удалось доставить в Telegram, — пробуем неделю
const MSG_CACHE_MAX = 10000;
const MEDIA_MAX_BYTES = 50 * 1024 * 1024; // больше Telegram-бот всё равно не отправит
// id → { jid, participant, participantAlt, pushName, fromMe, text, at, file?, media?, raw?, reply?, edits?, revoked?, awaiting? }
//   revoked — сообщение удалили, но в Telegram оно ещё не дошло (повтор раз в 2 мин, переживает перезапуск)
//   awaiting — удалили нерасшифрованное: ждём, пока телефон перешлёт его (см. pendingDecrypt)
const msgCache = new Map();
try {
  for (const [id, e] of Object.entries(JSON.parse(fs.readFileSync(MSG_CACHE_FILE, 'utf8')))) msgCache.set(id, e);
} catch {}
let msgSaveTimer = null;
const undecrypted = new Set(); // id сообщений, которые не расшифровались (заполняет onLibLog)
const botStartedAt = Date.now();
const revokedSeen = new Set();

// Кэш на диск через 30 с после изменения, фоном (бот не ждёт диск). При штатной остановке — сразу;
// при жёстком сбое ПК теряется максимум 30 с сообщений.
const MSG_SAVE_DELAY_MS = 30 * 1000;
let msgSaving = false;
function markCacheDirty() {
  if (msgSaveTimer) return;
  msgSaveTimer = setTimeout(saveMsgCacheNow, MSG_SAVE_DELAY_MS);
  msgSaveTimer.unref();
}
function saveMsgCacheNow(sync = false) {
  if (msgSaveTimer) clearTimeout(msgSaveTimer);
  msgSaveTimer = null;
  const now = Date.now();
  for (const [id, e] of msgCache) {
    if (e.revoked ? now - e.revoked.at > REVOKED_KEEP_MS : now - e.at > MSG_CACHE_KEEP_MS) dropCached(id, true);
  }
  const data = JSON.stringify(Object.fromEntries(msgCache));
  if (sync === true) {
    try {
      fs.writeFileSync(MSG_CACHE_FILE + '.tmp', data);
      fs.renameSync(MSG_CACHE_FILE + '.tmp', MSG_CACHE_FILE);
    } catch {}
    return;
  }
  if (msgSaving) return markCacheDirty(); // прошлая запись ещё идёт — повторим позже
  msgSaving = true;
  fs.promises
    .writeFile(MSG_CACHE_FILE + '.tmp', data)
    .then(() => fs.promises.rename(MSG_CACHE_FILE + '.tmp', MSG_CACHE_FILE))
    .catch(() => {})
    .finally(() => (msgSaving = false));
}
setInterval(saveMsgCacheNow, 10 * 60 * 1000).unref(); // устаревшее — вон, даже если новых сообщений нет

function dropCached(id, noSave) {
  const e = msgCache.get(id);
  msgCache.delete(id);
  if (!noSave) markCacheDirty();
  if (e && e.file) fs.unlink(e.file, () => {});
}

// файлы, которых нет в кэше (остались после сбоя), старше срока хранения — удалить
setTimeout(() => {
  const known = new Set([...msgCache.values()].map((e) => e.file).filter(Boolean));
  fs.readdir(MSG_MEDIA_DIR, (err, names) => {
    if (err) return;
    for (const n of names) {
      const f = path.join(MSG_MEDIA_DIR, n);
      if (known.has(f)) continue;
      fs.stat(f, (e, st) => !e && Date.now() - st.mtimeMs > MSG_CACHE_KEEP_MS && fs.unlink(f, () => {}));
    }
  });
}, 60000).unref();

// служебное, а не сообщение человека: такое не кэшируем
const SERVICE_KEYS = new Set(['messageContextInfo', 'senderKeyDistributionMessage', 'pollUpdateMessage', 'keepInChatMessage', 'pinInChatMessage', 'encReactionMessage', 'reactionMessage', 'protocolMessage', 'encEventResponseMessage', 'eventResponseMessage', 'callLogMesssage', 'callLogMessage',
  // зашифрованные «довески»: правки, комментарии — библиотека сама расшифровывает их и присылает правку обновлением
  'secretEncryptedMessage', 'encCommentMessage']);

// что за сообщение, если не текст: «[фото]», «[голосовое]»…
function msgKind(msg) {
  const m = normalizeMessageContent(msg.message) || {};
  if (m.imageMessage) return 'фото';
  if (m.ptvMessage) return 'видеосообщение';
  if (m.videoMessage) return m.videoMessage.gifPlayback ? 'GIF' : 'видео';
  if (m.audioMessage) return m.audioMessage.ptt ? 'голосовое' : 'аудио';
  if (m.stickerMessage) return m.stickerMessage.isAnimated ? 'стикер, анимированный' : 'стикер';
  if (m.stickerPackMessage) return 'набор стикеров';
  if (m.documentMessage) return `файл ${m.documentMessage.fileName || ''}`.trim();
  if (m.contactMessage || m.contactsArrayMessage) return 'контакт';
  if (m.liveLocationMessage) return 'трансляция геопозиции';
  if (m.locationMessage) return 'геолокация';
  if (m.pollCreationMessage || m.pollCreationMessageV2 || m.pollCreationMessageV3 || m.pollCreationMessageV5) return 'опрос';
  if (m.eventMessage) return 'событие';
  if (m.conversation || m.extendedTextMessage) return '';
  // незнакомый тип — всё равно сохраняем, с его названием
  const other = Object.keys(m).find((k) => !SERVICE_KEYS.has(k) && m[k]);
  return other ? `сообщение «${other.replace(/Message$/, '')}»` : '';
}

// содержимое нетекстовых сообщений, которого нет в getText: контакт, место, опрос, событие
function detailsOf(msg) {
  const m = normalizeMessageContent(msg.message) || {};
  const vcard = (c) => {
    const tel = ((c && c.vcard) || '').match(/TEL[^:\n]*:([+\d][\d\s()+-]{4,})/);
    return [c && c.displayName, tel && tel[1].trim()].filter(Boolean).join(' ');
  };
  if (m.contactMessage) return vcard(m.contactMessage);
  if (m.contactsArrayMessage) return (m.contactsArrayMessage.contacts || []).map(vcard).filter(Boolean).join('; ');
  const loc = m.locationMessage || m.liveLocationMessage;
  if (loc) {
    const where = [loc.name, loc.address, loc.caption].filter(Boolean).join(', ');
    return `${where ? where + ' ' : ''}https://maps.google.com/?q=${loc.degreesLatitude},${loc.degreesLongitude}`;
  }
  const poll = m.pollCreationMessage || m.pollCreationMessageV2 || m.pollCreationMessageV3 || m.pollCreationMessageV5;
  if (poll) return `${poll.name || ''}${(poll.options || []).length ? ': ' + poll.options.map((o) => o.optionName).join(' / ') : ''}`;
  if (m.eventMessage) return [m.eventMessage.name, m.eventMessage.description].filter(Boolean).join(' — ');
  if (m.stickerMessage && m.stickerMessage.accessibilityLabel) return m.stickerMessage.accessibilityLabel;
  return '';
}

// какие вложения скачиваем и как потом отправлять в Telegram
function mediaSpec(msg) {
  const m = normalizeMessageContent(msg.message) || {};
  const v = m.imageMessage || m.videoMessage || m.ptvMessage || m.audioMessage || m.stickerMessage || m.documentMessage;
  if (!v) return null;
  const size = Number(v.fileLength && v.fileLength.toString ? v.fileLength.toString() : v.fileLength) || 0;
  if (size > MEDIA_MAX_BYTES) return { tooBig: Math.round(size / 1048576) };
  if (m.imageMessage) return { size, ext: 'jpg', method: 'sendPhoto', field: 'photo' };
  if (m.videoMessage) return m.videoMessage.gifPlayback ? { size, ext: 'mp4', method: 'sendAnimation', field: 'animation' } : { size, ext: 'mp4', method: 'sendVideo', field: 'video' };
  if (m.ptvMessage) return { size, ext: 'mp4', method: 'sendVideo', field: 'video' };
  // стикер Telegram показывает как стикер; подписи у стикера нет — текст уходит отдельным сообщением
  if (m.stickerMessage) return { size, ext: 'webp', method: 'sendSticker', field: 'sticker', noCaption: true };
  if (m.documentMessage) {
    const name = String(m.documentMessage.fileName || m.documentMessage.title || 'файл').replace(/[\\/:*?"<>|\r\n]/g, '_').slice(0, 120);
    const ext = (name.match(/\.([\w]{1,8})$/) || [, 'bin'])[1];
    return { size, ext, name, method: 'sendDocument', field: 'document' };
  }
  return m.audioMessage.ptt ? { size, ext: 'ogg', method: 'sendVoice', field: 'voice' } : { size, ext: (m.audioMessage.mimetype || '').includes('mpeg') ? 'mp3' : 'ogg', method: 'sendAudio', field: 'audio' };
}

// Скачать вложение сразу. Ключи файла (raw) лежат в кэше, пока файл не скачан: даже если сообщение
// удалят раньше, файл ещё можно скачать с серверов WhatsApp по этим ключам.
// Во время буста (скоро отметка) большие файлы (>2 МБ) ждут его окончания, чтобы не грузить канал.
const downloading = new Map(); // id → Promise<string|null> (null = не скачалось, текст ошибки в e.mediaErr)
function saveMedia(id) {
  if (downloading.has(id)) return downloading.get(id);
  const p = (async () => {
    const e = msgCache.get(id);
    if (!e || !e.raw) return null;
    try {
      const msg = JSON.parse(e.raw, BufferJSON.reviver);
      const buf = await downloadMediaMessage(msg, 'buffer', {}, { reuploadRequest: sock && sock.updateMediaMessage, logger: pino({ level: 'silent' }) });
      await fs.promises.mkdir(MSG_MEDIA_DIR, { recursive: true });
      const file = path.join(MSG_MEDIA_DIR, `${id.replace(/[^\w-]/g, '_')}.${e.media.ext}`);
      await fs.promises.writeFile(file, buf); // фоном: бот не ждёт диск
      e.file = file;
      delete e.raw;
      delete e.mediaErr;
      markCacheDirty();
      return file;
    } catch (err) {
      e.mediaErr = (err && err.message) || String(err);
      log(`· вложение не скачалось (${e.mediaErr})`);
      markCacheDirty();
      return null;
    } finally {
      downloading.delete(id);
    }
  })();
  downloading.set(id, p);
  return p;
}

// повторы скачивания: через 1, 5 и 30 минут (сеть, переподключение, сервер WhatsApp)
const MEDIA_RETRY_MS = [60000, 5 * 60000, 30 * 60000];
function scheduleMedia(id, size) {
  let waited = 0;
  let tries = 0;
  const attempt = () => {
    if (!msgCache.has(id)) return;
    if (size > 2 * 1024 * 1024 && boost.active() && waited < 20 * 60000) {
      waited += 30000;
      return setTimeout(attempt, 30000).unref();
    }
    saveMedia(id).then((f) => {
      if (!f && msgCache.has(id) && tries < MEDIA_RETRY_MS.length) setTimeout(attempt, MEDIA_RETRY_MS[tries++]).unref();
    });
  };
  attempt();
}

// сообщение — ответ (смахнули чужое вправо): что процитировали и чьё оно → { text, participant }
function quotedOf(msg) {
  const m = normalizeMessageContent(msg.message) || {};
  const holder = Object.values(m).find((v) => v && typeof v === 'object' && v.contextInfo && v.contextInfo.quotedMessage);
  if (!holder) return null;
  const ctx = holder.contextInfo;
  const q = { message: ctx.quotedMessage };
  const qText = getText(q) || detailsOf(q), qKind = msgKind(q);
  const body = qKind ? `[${qKind}]${qText ? ' ' + qText : ''}` : qText;
  return body ? { text: body, participant: ctx.participant || '' } : null;
}

// строка «↩ в ответ Имя: «текст»» для удалённого сообщения
async function replyLine(c) {
  const r = c.reply;
  if (!r) return '';
  let who = '';
  if (r.participant) {
    const me = sock && sock.user;
    const mine = me ? [me.id, me.lid].filter(Boolean).map(normalizeJid) : [];
    const fromMe = mine.includes(normalizeJid(r.participant));
    who = await getSenderName({ key: { remoteJid: c.jid, participant: r.participant, fromMe } });
  }
  const t = r.text.length > 300 ? r.text.slice(0, 300) + '…' : r.text;
  return `\n↩ в ответ ${who ? who + ': ' : ''}«${t}»`;
}

function cacheMessage(msg, text, edited) {
  if (GUEST) return; // у гостя удалённые не ловим: его сообщения не сохраняем вовсе
  const k = msg.key || {};
  if (!k.id || (k.fromMe && readControl().deleted_own !== true)) return;
  const jid = normalizeJid(k.remoteJid);
  if (!jid || jid === 'status@broadcast') return;
  const kind = msgKind(msg);
  const extra = !text ? detailsOf(msg) : '';
  const words = text || extra;
  const body = kind ? `[${kind}]${words ? ' ' + words : ''}` : words;
  if (!body) return;
  const prev = msgCache.get(k.id);
  if (prev && !prev.awaiting) {
    // правка: исходный текст не теряем — покажем, каким сообщение было до правок
    if (edited && body !== prev.text) {
      prev.edits = [...(prev.edits || []), prev.text].slice(-5);
      prev.text = body;
      markCacheDirty();
    }
    return;
  }
  const at = (msgTimeSec(msg) || 0) * 1000 || Date.now();
  if (!prev && Date.now() - at > MSG_CACHE_KEEP_MS) return; // старше срока хранения — удалить его уже нельзя
  const e = { jid, participant: k.participant || '', participantAlt: k.participantAlt || '', pushName: msg.pushName || '', fromMe: !!k.fromMe, text: body, at };
  if (prev) e.revoked = prev.revoked; // удалённое нерасшифрованное наконец пришло (телефон переслал)
  msgCache.set(k.id, e);
  if (msgCache.size > MSG_CACHE_MAX) dropCached(msgCache.keys().next().value);
  const reply = quotedOf(msg);
  if (reply) e.reply = reply;
  const spec = mediaSpec(msg);
  if (spec && spec.tooBig) e.mediaErr = `файл ${spec.tooBig} МБ — больше 50 МБ, Telegram такие не принимает`;
  else if (spec) {
    e.media = spec;
    e.raw = JSON.stringify({ key: msg.key, message: msg.message }, BufferJSON.replacer);
    scheduleMedia(k.id, spec.size);
  }
  markCacheDirty();
  if (e.revoked) {
    log('🔁 Удалённое нерасшифрованное сообщение получено повторно — отправляю');
    deliverRevoked(k.id);
  }
}

// длинный текст — несколькими сообщениями (у Telegram лимит ~4000 знаков)
async function sendLong(text) {
  for (let i = 0; i < text.length; i += 3500) {
    if (!(await notify.send(text.slice(i, i + 3500), 15000))) return false;
  }
  return true;
}

const fmtHM = (ms) => new Date(ms).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });

// Отправить в Telegram удалённое сообщение из кэша. Запись убирается из кэша, только когда
// Telegram принял текст; иначе остаётся с отметкой revoked и повторяется раз в 2 минуты (и после перезапуска).
const delivering = new Set();
async function deliverRevoked(id) {
  const c = msgCache.get(id);
  if (!c || !c.revoked || c.awaiting || delivering.has(id)) return;
  delivering.add(id);
  try {
    const r = c.revoked;
    // вложение ещё качается или не успело — докачать по сохранённым ключам
    if (c.media && !c.file && c.raw) await (downloading.get(id) || saveMedia(id));
    if (c.file && !(await fs.promises.access(c.file).then(() => true, () => false))) {
      c.mediaErr = 'файл вложения пропал с диска';
      delete c.file;
    }
    const who = r.isGroup || c.fromMe ? await getSenderName({ key: { remoteJid: c.jid, participant: c.participant, participantAlt: c.participantAlt, fromMe: c.fromMe }, pushName: c.pushName }) : r.chatName;
    const ago = Math.round((r.at - c.at) / 60000);
    const when = ago < 1 ? 'только что' : ago < 60 ? `${ago} мин назад` : ago < 48 * 60 ? `${Math.round(ago / 60)} ч назад` : `${Math.round(ago / 1440)} дн назад`;
    const where = r.isGroup ? `«${r.chatName}» · ${who}` : c.fromMe ? `${who} → ${r.chatName}` : who;
    const byOther = r.isGroup && r.deleter && r.deleter !== who ? `\nудалил: ${r.deleter}` : '';
    const edits = c.edits && c.edits.length ? `\n✏ до правки: «${c.edits.join('» → «')}»` : '';
    const late = Date.now() - r.at > 3 * 60000 ? `\n⏳ удалили в ${fmtHM(r.at)}, Telegram был недоступен — доставляю сейчас` : '';
    const lost = !c.file && c.mediaErr ? `\n⚠ вложение не сохранилось: ${c.mediaErr}` : '';
    // голосовое — расшифровка в той же подписи (stt.js; один раз, результат хранится в кэше)
    if (c.file && c.media && c.media.method === 'sendVoice' && c.transcript === undefined && stt.enabled()) {
      const t = await stt.transcribe(c.file);
      if (t.error) log(`· голосовое не расшифровалось: ${t.error}`);
      c.transcript = t.error ? null : t.text;
      markCacheDirty();
    }
    const said = c.transcript ? `\n📝 ${c.transcript}` : c.transcript === null ? '\n📝 не расшифровалось' : '';
    const text = `🗑 Удалили сообщение\n${where} · написано ${when}${byOther}${await replyLine(c)}${edits}\n«${c.text}»${said}${lost}${late}`;
    let ok = false;
    let keepFile = false;
    if (c.file) {
      const m = c.media;
      if (m.noCaption) {
        // стикер: сначала текст, потом сам стикер
        ok = await sendLong(text);
        if (ok && !(await notify.sendFile(m.method, m.field, c.file, '', 60000, m.name)) && !(await notify.sendFile('sendDocument', 'document', c.file, '', 60000, m.name))) {
          await notify.send(`⚠ стикер не отправился в Telegram, он в ${c.file}`);
          keepFile = true;
        }
      } else {
        // голосовое — перекодировать, иначе Telegram играет его с заиканием (voice.js)
        const fixed = m.method === 'sendVoice' ? await voice.fixVoice(c.file) : null;
        const sent = (await notify.sendFile(m.method, m.field, fixed || c.file, text, 120000, m.name)) ||
          // Telegram не принял в этом виде (формат, размер фото) — пробуем как документ
          (m.method !== 'sendDocument' && (await notify.sendFile('sendDocument', 'document', c.file, text, 120000, m.name)));
        if (fixed) fs.unlink(fixed, () => {});
        if (sent) {
          ok = true;
          if (text.length > 1000) await sendLong(text); // подпись к файлу короткая — полный текст отдельно
        } else {
          ok = await sendLong(`${text}\n⚠ вложение не отправилось в Telegram, оно в ${c.file}`);
          keepFile = true;
        }
      }
    } else ok = await sendLong(text);
    if (!ok) {
      if (!r.failLogged) log(`⚠ Удалённое сообщение («${r.chatName}») не ушло в Telegram — повторю через 2 мин`);
      r.failLogged = true;
      markCacheDirty();
      return;
    }
    log(`🗑 Удалили сообщение в «${r.chatName}» от ${who}${c.file ? ' (с вложением)' : lost ? ' (вложение не сохранилось)' : ''}${c.edits ? ` (правок: ${c.edits.length})` : ''}${late ? ' — доставлено с опозданием' : ''}`);
    if (keepFile) delete c.file;
    dropCached(id);
  } catch (err) {
    log(`· удалённое не отправлено: ${(err && err.message) || err}`);
  } finally {
    delivering.delete(id);
  }
}
// не доставленные в Telegram удалённые — повтор раз в 2 минуты
setInterval(() => {
  for (const [id, e] of msgCache) if (e.revoked && !e.awaiting) deliverRevoked(id);
}, 2 * 60 * 1000).unref();

// Сообщение не расшифровалось (или пришло пустой заглушкой, например отправленное, пока бот был выключен):
// запомнить для «удалили, но не сохранилось» и попросить телефон переслать его (см. pendingDecrypt).
// У основного аккаунта — в любом чате: иначе удалённое нерасшифрованное сообщение не сохранить.
// Возвращает true, если чат рабочий.
function markUndecrypted(key) {
  const id = key && key.id;
  if (!id) return false;
  undecrypted.add(id);
  if (undecrypted.size > 500) undecrypted.delete(undecrypted.values().next().value);
  const jid = normalizeJid(key.remoteJid || '');
  const name = groupNames.get(jid) || '';
  const work = !!name && workChats().length > 0 && workChat(jid, name);
  if (work && !pendingDecrypt.has(id) && !key.fromMe) {
    setTimeout(() => {
      if (!pendingDecrypt.has(id)) return; // уже пришло повторно
      log(`🔐 Сообщение в «${name}» не расшифровалось за 6 с — предлагаю лайк кнопкой`);
      notify.send(`🔐 В «${name}» пришло сообщение, но WhatsApp не дал его прочитать (жду повтора).\nЕсли это «отмечаемся» — нажми:`, 8000, offerLike(key.remoteJid, { key }, name, '(не расшифровано)'), !boost.active());
    }, 6000).unref();
  }
  if ((work || !GUEST) && !pendingDecrypt.has(id) && jid !== 'status@broadcast') pendingDecrypt.set(id, { at: Date.now(), name: name || jid, key, tries: 0 });
  return work;
}

// Удалённое сообщение (WhatsApp «удалить у всех»): прислать в Telegram, что там было;
// если это был вызов — ещё и предупредить про отмену
async function onRevoke(msg) {
  if (GUEST) return;
  const p = msg.message && msg.message.protocolMessage;
  if (!p || p.type !== 0 || !p.key || !p.key.id) return; // 0 = REVOKE
  const id = p.key.id;
  if (revokedSeen.has(id)) return; // WhatsApp иногда присылает одно удаление дважды
  revokedSeen.add(id);
  if (revokedSeen.size > 500) revokedSeen.delete(revokedSeen.values().next().value);
  const jid = normalizeJid(msg.key.remoteJid);
  if (jid === 'status@broadcast') return; // автор убрал статус — он уже сохранён (saveStatus)
  const { isGroup, chatName } = await getChatLabel(jid, msg);
  // кто удалил (в группе это может быть админ, а не автор)
  const deleter = msg.key.fromMe || isGroup ? await getSenderName(msg) : chatName;
  const revoked = { at: Date.now(), chatName, isGroup, deleter };
  const liked = likedCheckins.get(id);
  if (liked) {
    // отметку удалили (обычно чтобы написать заново) — новую лайкаем сразу
    likedCheckins.delete(id);
    alarm.unmarkCheckin(liked.chatName, liked.jid);
    log(`· «отмечаемся» в «${liked.chatName}» удалили — следующее лайкну снова`);
  }
  const c = msgCache.get(id);
  if (c) {
    if (!c.revoked) c.revoked = revoked;
    markCacheDirty();
    await deliverRevoked(id);
  } else if (!(msg.key.fromMe && readControl().deleted_own !== true)) {
    const start = new Date(botStartedAt).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
    const failText = `🗑 Удалили сообщение ${isGroup ? `в «${chatName}»` : `от ${chatName}`} — не удалось сохранить`;
    let why;
    if (undecrypted.has(id) || pendingDecrypt.has(id)) {
      // не расшифровалось: ждём, пока телефон перешлёт его, — тогда пришлём содержимое
      msgCache.set(id, { jid, at: Date.now(), text: '', awaiting: true, revoked });
      markCacheDirty();
      setTimeout(() => {
        const e = msgCache.get(id);
        if (!e || !e.awaiting) return;
        dropCached(id);
        notify.sendRetry(failText, 3, 10000);
      }, 10 * 60 * 1000).unref();
      if (!pendingDecrypt.has(id)) pendingDecrypt.set(id, { at: Date.now() - RESEND_AT_S[0] * 1000, name: chatName, key: { remoteJid: msg.key.remoteJid, id, participant: p.key.participant || msg.key.participant, fromMe: !!p.key.fromMe }, tries: 0 });
      why = 'сообщение пришло, но не расшифровалось — прошу телефон переслать его; если получится, пришлю содержимое';
    } else {
      why = `бот его не получал: оно было отправлено, пока бот был выключен (работает с ${start}), больше 72 ч назад, или WhatsApp не прислал его на связанные устройства (например, «просмотр один раз»)`;
    }
    log(`🗑 Удалили сообщение в «${chatName}» (удалил ${deleter}), но его нет в кэше: ${why}`);
    // не расшифровалось — сначала ждём пересылки с телефона: напишем, только если не выйдет
    if (!msgCache.has(id)) await notify.sendRetry(failText, 3, 10000);
  }
  if (!alarmSeen.has(id)) return;
  alarm.cancelSuspected(chatName, 'сообщение с вызовом УДАЛИЛИ', log, id);
}

// Нерасшифрованные сообщения в рабочих чатах. Сначала WhatsApp сам присылает их повторно (retry).
// Если за 20 с не пришло — просим твой телефон переслать сообщение боту (placeholder resend),
// ещё раз через минуту и через 3 минуты. Пересланное приходит обычным новым сообщением:
// если это вызов — будильник сработает как обычно.
const RESEND_AT_S = [20, 60, 180];
const pendingDecrypt = new Map(); // id → { at, name, key, tries }
setInterval(() => {
  const now = Date.now();
  for (const [id, p] of pendingDecrypt) {
    if (p.tries >= RESEND_AT_S.length) {
      pendingDecrypt.delete(id);
      log(`⚠ Сообщение в «${p.name}» так и не удалось получить (телефон не ответил на ${RESEND_AT_S.length} запроса)`);
      continue;
    }
    if (now - p.at < RESEND_AT_S[p.tries] * 1000) continue;
    p.tries++;
    if (!sock || !waConnected || typeof sock.requestPlaceholderResend !== 'function') continue;
    const k = p.key;
    log(`🔁 Сообщение в «${p.name}» не расшифровалось — прошу телефон переслать его (попытка ${p.tries}/${RESEND_AT_S.length})`);
    sock
      .requestPlaceholderResend({ remoteJid: k.remoteJid, fromMe: !!k.fromMe, id: k.id, participant: k.participant }, { key: k, messageTimestamp: Math.floor(p.at / 1000) })
      .catch((e) => log(`· запрос пересылки не ушёл: ${e && e.message}`));
  }
}, 5000).unref();

// ---------- лайк по кнопке «👍 Поставить лайк» в Telegram ----------
// Сообщения, на которые бот лайк не поставил (повторное «отмечаемся», ловля выключена, сбой,
// чужая смена): храним ключ сообщения, чтобы поставить лайк позже по кнопке. Сутки, не больше 30.
const LIKE_REQ_FILE = process.env.LIKE_REQ_FILE || path.join(DIR, 'like_requests.json'); // тесты подменяют
const LIKE_REQ_KEEP_MS = 24 * 60 * 60 * 1000;
function loadLikeRequests() {
  try {
    const all = JSON.parse(fscache.readText(LIKE_REQ_FILE));
    return Object.fromEntries(Object.entries(all || {}).filter(([, r]) => Date.now() - r.at < LIKE_REQ_KEEP_MS));
  } catch {
    return {};
  }
}
function saveLikeRequests(all) {
  fscache.writeText(LIKE_REQ_FILE, JSON.stringify(Object.fromEntries(Object.entries(all).slice(-30)), null, 1));
}
// Запомнить сообщение и вернуть клавиатуру с кнопкой (для notify.send)
function offerLike(rawJid, msg, chatName, preview) {
  const all = loadLikeRequests();
  const k = msg.key;
  all[k.id] = { jid: rawJid, key: { remoteJid: k.remoteJid, id: k.id, participant: k.participant, fromMe: !!k.fromMe }, chatName, preview, at: Date.now() };
  saveLikeRequests(all);
  return { inline_keyboard: [[{ text: '👍 Поставить лайк', callback_data: `alarm:like:${k.id}`.slice(0, 64) }]] };
}
const likeInFlight = new Set();
async function likeByRequest(id) {
  const req = loadLikeRequests()[id];
  if (!req || likeInFlight.has(id) || DRY_RUN) return;
  likeInFlight.add(id);
  try {
    const res = await sendReaction(req.jid, req.key, () => {});
    const ack = await confirmReaction(req.jid, req.key, res);
    const all = loadLikeRequests();
    delete all[id];
    saveLikeRequests(all);
    seen.add(id);
    const ok = ack && !ack.error;
    log(`${ok ? '✅' : '⚠'} Лайк по кнопке из Telegram в «${req.chatName}»${ok ? '' : ' — сервер не подтвердил'}: "${req.preview}"`);
    notify.send(`${ok ? '👍 Лайк поставлен' : '⚠ Лайк отправлен, но сервер не подтвердил — проверь'} («${req.chatName}»)\n«${req.preview}»`);
  } catch (err) {
    log(`❌ Лайк по кнопке не поставлен: ${(err && err.message) || err}`);
    notify.send(`❌ Лайк по кнопке не поставлен («${req.chatName}»): ${(err && err.message) || err}`, 8000, {
      inline_keyboard: [[{ text: '👍 Ещё раз', callback_data: `alarm:like:${id}`.slice(0, 64) }]],
    });
  } finally {
    likeInFlight.delete(id);
  }
}
alarm.setLikeHandler(likeByRequest);

// Лайк на сообщение с фразой будильника (зависит только от будильника, не от ловли «отмечаемся»).
// Та же надёжная отправка, что у «отмечаемся»: повторы и проверка подтверждения сервера. В фоне.
async function reactToAlarmTrigger(rawJid, msg, chatName, preview) {
  if (DRY_RUN) return;
  if (seen.has(msg.key.id)) return;
  seen.add(msg.key.id);
  const delay = alarm.reactionDelayMs();
  try {
    if (delay > 0) await sleep(delay);
    const res = await sendReaction(rawJid, msg.key, () => {});
    const ack = await confirmReaction(rawJid, msg.key, res);
    if (ack && !ack.error) {
      log(`✅ Будильник: ${REACTION} на сообщение-триггер (ждал ${delay} мс, сервер подтвердил через ${ack.ms} мс)`);
      return;
    }
    log(`⚠ Будильник: лайк на вызов отправлен, но сервер ${ack ? `отклонил (ошибка ${ack.error})` : 'не подтвердил'}`);
    notify.send(`⚠ Лайк на вызов в «${chatName}» сервер не подтвердил — проверь\n«${preview}»`, 8000, offerLike(rawJid, msg, chatName, preview));
  } catch (err) {
    log(`❌ Лайк на вызов НЕ поставлен: ${(err && err.message) || err}`);
    notify.send(`❌ Лайк на вызов в «${chatName}» НЕ поставлен: ${(err && err.message) || err}\n«${preview}»`, 8000, offerLike(rawJid, msg, chatName, preview));
  }
}

// Через сколько секунд после написания сообщение дошло до бота (null — время неизвестно).
// Время сообщения WhatsApp даёт с точностью до секунды.
function msgTimeSec(msg) {
  const t = msg.messageTimestamp;
  const sec = t && typeof t.toNumber === 'function' ? t.toNumber() : Number(t);
  return Number.isFinite(sec) && sec > 0 ? sec : null;
}
function msgLagSec(msg, receivedAt) {
  const sec = msgTimeSec(msg);
  return sec === null ? null : Math.max(0, Math.round((receivedAt - sec * 1000) / 1000));
}
// « · написано 12:00:05, дошло до бота через 17 с»
function lagText(msg, receivedAt) {
  const sec = msgTimeSec(msg);
  if (sec === null) return '';
  return ` · написано ${new Date(sec * 1000).toLocaleTimeString('ru-RU')}, дошло до бота через ${msgLagSec(msg, receivedAt)} с`;
}

// Хронология лайка: когда автор отправил (время WhatsApp, точность — секунда), когда сообщение
// дошло до бота, когда ушёл лайк и когда его принял сервер.
const clockMs = (ms) => {
  const d = new Date(ms);
  return `${d.toLocaleTimeString('ru-RU')}.${String(d.getMilliseconds()).padStart(3, '0')}`;
};
function timelineText(msg, receivedAt, res, ack) {
  const sec = msgTimeSec(msg);
  const likeAt = res.sentAt + res.sentMs;
  const parts = [];
  if (sec !== null) parts.push(`отправлено ${new Date(sec * 1000).toLocaleTimeString('ru-RU')}`);
  parts.push(`получено ${clockMs(receivedAt)}`, `лайк ушёл ${clockMs(likeAt)}`);
  if (ack && !ack.error) parts.push(`сервер принял ${clockMs(res.sentAt + ack.ms)}`);
  // время отправки у WhatsApp без долей секунды: «от отправки» точно до ±1 с
  const fromSend = sec !== null ? ` (от отправки до лайка ≈ ${Math.max(0, (likeAt - sec * 1000) / 1000).toFixed(1)} с)` : '';
  return `${parts.join(' → ')}${fromSend}`;
}

// ---------- надёжная отправка лайка ----------
const SEND_TRIES = 10; // попыток отправить лайк
const LIKE_DEADLINE_MS = 10 * 60 * 1000; // и не дольше этого (связь может пропасть надолго)
const WARN_MS = 5000; // лайк не ушёл за это время — предупредить, чтобы поставил вручную
const SEND_WAIT_MS = 4000; // отправка обычно занимает 10–40 мс; дольше — соединение мёртвое
const ACK_WAIT_MS = 2500; // сколько ждать подтверждения от сервера WhatsApp
const RESENDS = 4; // сколько раз отправить заново, если сервер не подтвердил
// Сообщение с числом людей после «отмечаемся» («12 человек», «нужно 15 человек»): короткое,
// есть число и слово про людей. Лайк на него — только в пределах HEADCOUNT_MIN минут после «отмечаемся».
const HEADCOUNT_MIN = 10;
const HEADCOUNT_RE = /\d+\s*(сотрудник|человек|чел(?![а-яё])|людей|работник)/i;
const lastCheckin = new Map(); // jid чата → { at, headcountDone }
function isHeadcount(text) {
  const t = String(text || '').trim();
  return t.length <= 40 && HEADCOUNT_RE.test(t);
}

const SLOW_DELIVERY_S = 5; // сообщение шло до бота дольше — отмечаем в Telegram

// Подтверждения сервера WhatsApp на наши отправки: id → { at, error }
const serverAcks = new Map();
function rememberAck(node) {
  const a = node && node.attrs;
  if (!a || !a.id) return;
  serverAcks.set(a.id, { at: Date.now(), error: a.error });
  if (serverAcks.size > 1000) serverAcks.delete(serverAcks.keys().next().value);
}

// Ждать условие не дольше ms. Подвисание ПК засчитываем не дольше 4 шагов: это не «сервер молчит».
async function waitFor(cond, ms, step = 25) {
  for (let left = ms; left > 0; ) {
    const v = cond();
    if (v) return v;
    const t0 = Date.now();
    await sleep(step);
    left -= Math.max(step, Math.min(Date.now() - t0, step * 4));
  }
  return cond();
}

async function withTimeout(promise, ms, text) {
  let done = false;
  const guard = waitFor(() => done, ms, 100).then((ok) => {
    if (!ok) throw Object.assign(new Error(text), { stuck: true });
  });
  try {
    return await Promise.race([promise, guard]);
  } finally {
    done = true;
  }
}

// Можно ли отправлять: соединение готово, либо из него уже приходят сообщения (значит, вход выполнен).
let liveSock = null;
const canSend = () => sock && (waConnected || sock === liveSock);

// Отправить лайк; при сбое — дождаться связи и повторить. Не ушёл за WARN_MS — один раз вызывается onAlarm.
async function sendReaction(rawJid, key, onAlarm) {
  const start = Date.now();
  const left = () => LIKE_DEADLINE_MS - (Date.now() - start);
  let lastErr = new Error('нет связи с WhatsApp');
  let warned = false;
  const warn = (late = Date.now() - start >= WARN_MS) => {
    if (warned || !late) return;
    warned = true;
    onAlarm(lastErr);
  };
  for (let i = 1; i <= SEND_TRIES && left() > 0; i++) {
    if (!canSend() && !(await waitFor(canSend, WARN_MS))) {
      warn(true); // срок уже выждан: по часам могло пройти 4,99 с, и тревоги не было бы до конца обрыва
      if (!(await waitFor(canSend, left()))) break;
    }
    const s = sock;
    try {
      const t0 = Date.now();
      const sent = await withTimeout(s.sendMessage(rawJid, { react: { text: REACTION, key } }), SEND_WAIT_MS, `отправка зависла на ${SEND_WAIT_MS / 1000} с`);
      return { sentAt: t0, sentMs: Date.now() - t0, attempts: i, ackId: sent && sent.key && sent.key.id };
    } catch (err) {
      lastErr = err;
      log(`Не удалось отправить лайк (попытка ${i}/${SEND_TRIES}): ${(err && err.message) || err}`);
      if (err && err.stuck) dropLink(s, 'лайк не уходит'); // в этом соединении отправка так и будет висеть
      warn();
      if (i < SEND_TRIES) await sleep(Math.min(100 * 2 ** (i - 1), 3000));
    }
  }
  throw lastErr;
}

// Дождаться, пока сервер подтвердит лайк (обычно 0,15–0,6 с). Тишина или отказ — лайк мог не дойти:
// отправляем ещё раз (второй такой же лайк на то же сообщение ничего не портит).
// null — подтверждения так и не было; иначе { ms, error, resent }
async function confirmReaction(rawJid, key, res, onAlarm = () => {}) {
  if (!res.ackId) return null;
  const sends = [res];
  for (let resent = 0; ; resent++) {
    const last = sends[sends.length - 1];
    const good = () => sends.map((x) => serverAcks.get(x.ackId)).find((a) => a && !a.error);
    await waitFor(() => good() || serverAcks.get(last.ackId), ACK_WAIT_MS);
    const ok = good();
    if (ok) return { ms: Math.max(0, ok.at - res.sentAt), resent };
    const bad = serverAcks.get(last.ackId);
    if (resent >= RESENDS) return bad ? { ms: bad.at - last.sentAt, error: bad.error, resent } : null;
    log(`⚠ Сервер ${bad ? `отклонил лайк (ошибка ${bad.error})` : `не подтвердил лайк за ${ACK_WAIT_MS / 1000} с`} — отправляю ещё раз (${resent + 1}/${RESENDS})`);
    if (bad) {
      // чаще всего устарел состав группы — следующая отправка спросит его у сервера заново
      groupMeta.delete(normalizeJid(rawJid));
      userDevicesCache.flushAll();
    } else if (resent > 0 || lastFrameAt < last.sentAt) dropLink(sock, 'сервер не подтверждает лайк');
    try {
      sends.push(await sendReaction(rawJid, key, onAlarm));
    } catch {
      return null;
    }
  }
}

const watchedSeen = new Set();
async function notifyWatched(jid, msg, text, opts) {
  const cfg = alarm.loadConfig();
  if (!cfg || !cfg.watchChats || !cfg.watchChats.length || watchedSeen.has(msg.key.id)) return;
  const chatName = await getGroupName(jid);
  if (!chatName || !cfg.watchChats.some((c) => chatName.toLowerCase().includes(c))) return;
  watchedSeen.add(msg.key.id);
  if (watchedSeen.size > 500) watchedSeen.clear();
  const who = msg.key.fromMe ? 'ты' : await getSenderName(msg).catch(() => '');
  const body = text ? `«${text.replace(/\s+/g, ' ').slice(0, 200)}»` : '(фото, голосовое или стикер)';
  const late = opts.lateMin ? `\n⚠ с опозданием ${opts.lateMin} мин` : '';
  log(`👀 Сообщение в «${chatName}»${who ? ` от ${who}` : ''} → уведомление в Telegram`);
  const b = opts.lateMin > 30 ? null : await boostForCheckin(cfg); // старое сообщение — отметка уже прошла
  notify.send(`👀 ${chatName}${who ? ` · ${who}` : ''}\n${body}${late}${b ? `\n${b.text}` : ''}`, 8000, b && b.kb);
}

// Скоро «отмечаемся»: прогреть бота и освободить ПК (boost.js). Повторный сигнал продлевает режим.
let boostRewarm = null;
async function boostForCheckin(cfg) {
  const minutes = cfg.boostMin > 0 ? cfg.boostMin : 0;
  // свежий состав рабочих групп (могли добавить людей), потом устройства и сессии со всеми
  await Promise.all(
    [...groupMeta.values()]
      .filter((m) => workChat(normalizeJid(m.id), m.subject))
      .map((m) => sock.groupMetadata(m.id).then(rememberGroupMeta).catch(() => {}))
  );
  const w = await prewarmGroups(true);
  const warm = w ? `🔥 прогрев: ${w.devices} устройств за ${w.ms} мс` : '⚠ прогрев не удался';
  log(`⚡ Сигнал скорой отметки: ${warm.replace(/^\S+\s/, "")}`);
  if (!minutes) return { text: warm };
  const r = await boost.start(minutes, cfg.boostPause, log);
  const until = new Date(boost.until()).toTimeString().slice(0, 5);
  if (!boostRewarm) {
    // пока режим включён — прогреваем каждые 2 минуты (отметка обычно через 1–5 мин после сигнала)
    boostRewarm = setInterval(() => {
      if (!boost.active()) {
        clearInterval(boostRewarm);
        boostRewarm = null;
        return;
      }
      prewarmGroups(true);
    }, 2 * 60 * 1000);
    boostRewarm.unref();
  }
  if (r.extended) return { text: `${warm}\n⚡ ускорение продлено до ${until}` };
  const parts = [];
  if (r.paused.length) parts.push(`пауза: ${r.paused.join(', ')}`);
  if (r.services.length) parts.push(`остановлены обновления Windows (${r.services.join(', ')})`);
  const what = parts.length ? parts.join('; ') : 'качающих программ нет';
  log(`⚡ Режим ускорения до ${until}: ${what}`);
  return {
    text: `${warm}\n⚡ ускорение до ${until} (или до отметки): ${what}`,
    kb: { inline_keyboard: [[{ text: '▶ Выключить ускорение', callback_data: `alarm:boostoff:${Date.now()}` }]] },
  };
}
alarm.setBoostOffHandler(() => boost.stop('кнопка в Telegram'));

const watchdog = require('./watchdog');

// ---------- «чёрный ящик»: разбор пропусков и медленных лайков (blackbox.js) ----------
const blackbox = require('./blackbox');
const blackboxDone = new Set();
async function blackboxReport(kind, chatName, preview, msg, recvMs, extra) {
  if (GUEST) return;
  const id = msg && msg.key && msg.key.id;
  const msgSec = msgTimeSec(msg);
  if (!msgSec || (id && blackboxDone.has(kind + id))) return;
  if (id) blackboxDone.add(kind + id);
  try {
    const text = await blackbox.reportText({ kind, chatName, preview, msgMs: msgSec * 1000, recvMs, startedAt: botStartedAt, logFile: LOG_FILE, extra });
    log(`🧯 ${text.split('\n')[0].replace(/^🧯\s*/, '')} → разбор отправлен в Telegram`);
    if (text.includes('\nЧто было вокруг:')) log(`🧯 ${text.slice(text.indexOf('\nЧто было вокруг:') + 1).split('\n').join('; ')}`);
    notify.send(text.split('\nЧто было вокруг:')[0]);
  } catch (e) {
    log(`· чёрный ящик: ${(e && e.message) || e}`);
  }
}

// ---------- обновление Baileys по кнопке из Telegram (updater.js) ----------
const updater = require('./updater');
function restartForUpdate() {
  stopReason = 'обновление библиотеки WhatsApp';
  writeHeartbeat();
  // код 1: трей / start_headless.bat поднимут бота заново
  setTimeout(() => process.exit(1), 1500);
}
alarm.setUpdateHandler((version) => updater.apply(version, () => !alarm.isRinging() && !boost.active(), restartForUpdate));

// будильник: у основного — всегда, у второго аккаунта — когда задана его тема ntfy
function alarmReady() {
  return !GUEST || !!(alarm.loadConfig() || {}).topic;
}

// Статусы (истории) контактов: каждый — в Telegram, без звука, с кнопкой «🗑 Удалить».
// Бот не отмечает статус просмотренным: у автора ты в списке просмотров не появишься.
const statusSeen = new Set();
async function saveStatus(msg) {
  if (GUEST || !msg.message || msg.key.fromMe || readControl().save_statuses === false) return;
  const m = normalizeMessageContent(msg.message) || {};
  if (m.protocolMessage || m.reactionMessage) return; // удаление статуса автором, реакции
  const id = msg.key.id;
  if (statusSeen.has(id)) return;
  const text = getText(msg) || detailsOf(msg);
  const spec = mediaSpec(msg);
  if (!text && !spec) return; // служебное (ключи шифрования и т. п.)
  statusSeen.add(id);
  if (statusSeen.size > 1000) statusSeen.delete(statusSeen.values().next().value);
  // скоро отметка — не грузим канал видео со статусов, ждём (до 20 мин)
  for (let waited = 0; boost.active() && waited < 20 * 60000; waited += 30000) await sleep(30000);
  const who = await getSenderName(msg).catch(() => '') || 'кто-то';
  const head = `📸 Статус · ${who}`;
  const caption = text ? `${head}\n«${text.length > 800 ? text.slice(0, 800) + '…' : text}»` : head;
  const kb = notify.DELETE_KEYBOARD;
  if (spec && !spec.tooBig) {
    let file = null;
    try {
      const buf = await downloadMediaMessage(msg, 'buffer', {}, { reuploadRequest: sock && sock.updateMediaMessage, logger: pino({ level: 'silent' }) });
      await fs.promises.mkdir(MSG_MEDIA_DIR, { recursive: true });
      file = path.join(MSG_MEDIA_DIR, `status_${id.replace(/[^\w-]/g, '_')}.${spec.ext}`);
      await fs.promises.writeFile(file, buf);
      const fixed = spec.method === 'sendVoice' ? await voice.fixVoice(file) : null;
      if (fixed) {
        fs.unlink(file, () => {});
        file = fixed;
      }
      const ok = spec.noCaption
        ? (await notify.send(caption, 8000, kb, true)) && (await notify.sendFile(spec.method, spec.field, file, '', 60000, spec.name, kb, true))
        : (await notify.sendFile(spec.method, spec.field, file, caption, 120000, spec.name, kb, true)) ||
          (await notify.sendFile('sendDocument', 'document', file, caption, 120000, spec.name, kb, true));
      if (ok) return log(`📸 Статус от ${who} → Telegram`);
      log(`· статус от ${who}: Telegram не принял файл`);
    } catch (err) {
      log(`· статус от ${who}: файл не скачался (${(err && err.message) || err})`);
    } finally {
      if (file) fs.unlink(file, () => {});
    }
  }
  const note = spec ? (spec.tooBig ? `\n⚠ файл ${spec.tooBig} МБ — слишком большой` : '\n⚠ файл не сохранился') : '';
  if (await notify.send(caption + note, 8000, kb, true)) log(`📸 Статус от ${who} → Telegram${note ? ' (без файла)' : ''}`);
}

async function handleMessage(msg, opts = {}) {
  const receivedAt = Date.now();
  if (msg && msg.key && msg.key.id && pendingDecrypt.has(msg.key.id) && msg.message) {
    log(`✅ Нерасшифрованное сообщение в «${pendingDecrypt.get(msg.key.id).name}» получено повторно`);
    pendingDecrypt.delete(msg.key.id);
  }
  if (msg && msg.key && msg.message) undecrypted.delete(msg.key.id);
  if (msg && msg.key && msg.key.remoteJid === 'status@broadcast') return saveStatus(msg);
  if (opts.skip) {
    // слишком старое для лайка и будильника, но его ещё могут удалить — запомнить
    if (msg && msg.message && !msg.message.reactionMessage) cacheMessage(msg, getText(msg), opts.edited);
    return;
  }
  if (msg && msg.message && msg.message.reactionMessage) return onReaction(msg);
  try {
    const rawJid = msg.key && msg.key.remoteJid;
    if (!rawJid) return;
    const jid = normalizeJid(rawJid);
    if (jid === 'status@broadcast' || jid === 'broadcast') return;

    const text = getText(msg);
    // лайк — первым делом: будильник, кэш удалённых и уведомления его не задерживают
    const checkin = tryCheckin(msg, opts, receivedAt);
    learnName(msg);
    cacheMessage(msg, text, opts.edited);
    // группы-напоминалки (alarm.json: watch_chats): любое сообщение → короткое уведомление в Telegram,
    // заодно видно, что бот жив
    if (!GUEST && jid.endsWith('@g.us') && !opts.edited && msg.message) await notifyWatched(jid, msg, text, opts);
    if (!text) return void (await checkin);

    // Будильник на телефон (alarm.js): не зависит от ловли «отмечаемся», свои сообщения не считаются
    if (alarmReady() && (!msg.key.fromMe || alarm.includeOwn()) && readControl().alarm !== false) {
      // opts.force — «⏰ Это вызов — разбуди» по кнопке под «Похоже на вызов?»
      const phrase = alarm.matchPhrase(text) || (opts.force ? 'вызов (подтверждён кнопкой)' : null);
      if (phrase && opts.edited && alarmSeen.has(msg.key.id)) {
        // вызов исправили («в 9» → «в 8»): пересчитать его отложенный будильник
        const { chatName } = await getChatLabel(jid, msg);
        const msgMs = (msgTimeSec(msg) || Math.floor(receivedAt / 1000)) * 1000;
        const preview = text.replace(/\s+/g, ' ').slice(0, 160);
        alarm.callEdited({ id: msg.key.id, chatName, phrase, text, msgMs, where: `«${chatName}»`, who: '', preview, editNote: ' (после правки)', lateMin: 0 }, log);
      } else if (!phrase && !msg.key.fromMe && !opts.lateMin && !opts.edited) {
        // не вызов: может, это отмена вызова («Отбой») или вызов, который детектор не узнал
        const cancel = trigger.matchCancel(text);
        const maybe = !cancel && trigger.looksLikeCall(text);
        if (cancel || maybe) {
          const { chatName } = await getChatLabel(jid, msg);
          if (alarm.chatAllowed(chatName, phoneFromJid(jid), jid)) {
            const preview = text.replace(/\s+/g, ' ').slice(0, 160);
            if (cancel) alarm.cancelSuspected(chatName, `написали «${preview}»`, log);
            else {
              maybeCalls.set(msg.key.id, { msg, at: Date.now() });
              if (maybeCalls.size > 30) maybeCalls.delete(maybeCalls.keys().next().value);
              alarm.maybeCall(msg.key.id, chatName, preview, log);
            }
          }
        }
      }
      if (phrase && !alarmSeen.has(msg.key.id)) {
        const { isGroup, chatName } = await getChatLabel(jid, msg);
        if (alarm.chatAllowed(chatName, phoneFromJid(jid), jid)) {
          if (opts.force) alarm.rememberMissed(chatName, text);
          if (alarmSeen.size > 1000) alarmSeen.clear();
          alarmSeen.add(msg.key.id);
          const who = msg.key.fromMe ? 'вы' : isGroup ? await getSenderName(msg) : chatName;
          const where = isGroup ? `группа «${chatName}»` : `чат «${chatName}»`;
          const preview = text.replace(/\s+/g, ' ').slice(0, 160);
          const editNote = opts.edited ? ' (после правки)' : '';
          const late = opts.lateMin ? ` [пришло с опозданием ${opts.lateMin} мин — бот был без связи]` : '';
          log(`🎯 Обнаружен вызов на СЦ («${phrase}»)${editNote}${late}: ${where}, от: ${who}: "${preview}"`);
          if (opts.lateMin) blackboxReport('late-call', chatName, preview, msg, receivedAt, `опоздание ${opts.lateMin} мин`);

          const msgMs = (msgTimeSec(msg) || Math.floor(receivedAt / 1000)) * 1000;
          const call = { id: msg.key.id, chatName, phrase, text, msgMs, where, who, preview, editNote, lateMin: opts.lateMin || 0, force: !!opts.force };
          const working = alarm.atWork(); // телефона под рукой нет — лайк выдал бы бота
          // чаты «через раз» (alarm.json: alternate_chats): вызов будит, следующий пропускается
          const turn = alarm.decideTurn(msg.key.id, chatName, msgMs);
          if (turn.decision === 'skip') {
            if (turn.same) log(`⏭ Это продолжение пропущенного вызова («${turn.key}») — тоже пропускаю`);
            else alarm.skipCall(call, turn.key, log);
          } else {
            if (turn.same) log(`· Это продолжение того же вызова («${turn.key}») — очередь не сдвигается`);
            alarm.wakeForCall({ ...call, turnNote: turn.alternate ? alarm.turnNoteFor(turn.key) : '' }, log);
          }
          // 👍 на само сообщение (задержка — reaction_delay_ms); в чужую смену лайк не ставим
          if (!opts.lateMin && turn.decision !== 'skip' && !working) reactToAlarmTrigger(rawJid, msg, chatName, preview);
          else if (turn.decision === 'skip') {
            log('· Лайк на вызов не ставлю — смена не твоя');
            if (!opts.lateMin) offerLike(rawJid, msg, chatName, preview); // «Нет, буди!» поставит лайк
          } else if (working) log('· Лайк на вызов не ставлю — ты на работе');
        }
      }
    }

    await checkin;
  } catch (err) {
    log(`Ошибка обработки сообщения: ${(err && err.message) || err}`);
  }
}

// ---------- «отмечаемся» → 👍 ----------
const checkinDone = new Set(); // id сообщений, по которым решение уже принято
const likedCheckins = new Map(); // id → { chatName, jid }: удалят такое сообщение — следующее снова первое

// Лайк не прошёл: Telegram (с кнопкой) и сразу уведомление на телефон через ntfy (важность 4: звук один
// раз; 5 — это бесконечный звонок будильника, он только для вызовов).
function likeAlarm(text, kb) {
  notify.send(text, 8000, kb).then((ok) => ok || notify.sendRetry(text, 5, 3000));
  const cfg = alarm.loadConfig();
  if (cfg && cfg.topic) alarm.publish(cfg, 'Отметка не прошла', text, 4);
}

async function tryCheckin(msg, opts, receivedAt) {
  try {
    const rawJid = msg.key.remoteJid;
    const jid = normalizeJid(rawJid);
    // «отмечаемся» могут прислать и опросом или событием
    const text = getText(msg) || detailsOf(msg);
    if (!text) return;
    // «отмечаемся» и его формы («давайте отметимся») — умный детектор trigger.js: он же отсеивает
    // «не отмечаемся», «отмечаемся?», «отмена». Простое вхождение слова TRIGGER — только запасной
    // вариант, когда детектор выключен (alarm.json: smart=false), или если TRIGGER задан вручную.
    if (opts.alarmOnly) {
      // опоздавшее сообщение: лайк ставить поздно. Если это была отметка — разбор, почему пропустили
      if (!msg.key.fromMe && alarm.checkinMatch(text)) {
        const { chatName } = await getChatLabel(jid, msg);
        if (workChats().length && workChat(jid, chatName) && !alarm.checkinOff(chatName)) {
          blackboxReport('missed-checkin', chatName, text.replace(/\s+/g, ' ').slice(0, 80), msg, receivedAt, `пришло с опозданием ${opts.lateMin} мин — лайк ставить уже поздно`);
        }
      }
      return;
    }
    if (msg.key.fromMe && !REACT_TO_MINE) return; // REACT_TO_MINE=0 — свои «отмечаемся» не лайкаем
    const lower = text.toLowerCase();
    const hit = alarm.smartCheckin()
      ? alarm.checkinMatch(text) || (!!process.env.TRIGGER && lower.includes(TRIGGER))
      : lower.includes(TRIGGER);
    // «12 человек» сразу после «отмечаемся» — тоже лайк (см. HEADCOUNT_*)
    const headcount = !hit && isHeadcount(text);
    if (!hit && !headcount) {
      // похоже на «отмечаемся», но детектор не узнал (сильная опечатка) — тихая подсказка с кнопкой лайка
      if (!GUEST && !msg.key.fromMe && trigger.looksLikeCheckin(text) && !hinted.has(msg.key.id)) {
        if (hinted.size > 500) hinted.clear();
        hinted.add(msg.key.id);
        const { chatName } = await getChatLabel(jid, msg);
        if (workChat(jid, chatName) && !alarm.checkinOff(chatName)) {
          const preview = text.replace(/\s+/g, ' ').slice(0, 80);
          log(`🤔 Похоже на «отмечаемся», но детектор не сработал («${chatName}»): "${preview}"`);
          notify.send(`🤔 Похоже на «отмечаемся»? «${chatName}»\n«${preview}»\nЛайк не ставил — если это отметка, нажми:`, 8000, offerLike(rawJid, msg, chatName, preview), true);
        }
      }
      return;
    }

    const id = msg.key.id;
    if (seen.has(id) || checkinDone.has(id)) return;
    if (seen.size > 5000) seen.clear();
    if (checkinDone.size > 5000) checkinDone.clear();
    checkinDone.add(id);

    // название неизвестно — спрашиваем сервер, но не дольше 3 с (рабочую группу узнаем и по id)
    const { isGroup, chatName } = await withTimeout(getChatLabel(jid, msg), 3000, '').catch(() => ({ isGroup: jid.endsWith('@g.us'), chatName: jid }));

    // Ловля «отмечаемся» работает только в тех же чатах, что и будильник (alarm.json: chats),
    // либо в чатах из переменной окружения ONLY_CHATS (она главнее).
    if (!workChat(jid, chatName)) {
      log(`· «отмечаемся» в «${chatName}» — чат не привязан (alarm.json: groups), лайк не ставлю`);
      // вдруг завели новую рабочую группу под другим названием — тихая подсказка с кнопкой
      if (!GUEST && isGroup && !headcount && !msg.key.fromMe) {
        const preview = text.replace(/\s+/g, ' ').slice(0, 80);
        notify.send(`🤔 «Отмечаемся» в «${chatName}» — эта группа не привязана, лайк не ставил\n«${preview}»`, 8000, offerLike(rawJid, msg, chatName, preview), true);
      }
      return;
    }

    if (alarm.checkinOff(chatName)) {
      log(`· «отмечаемся» в «${chatName}» — здесь отметки выключены (alarm.json: checkin_off_chats), лайк не ставлю`);
      return;
    }

    const strong = headcount || trigger.hasHeadcount(text);
    // число людей лайкаем один раз и только вслед за «отмечаемся», лайкнутым не раньше HEADCOUNT_MIN минут назад
    if (headcount) {
      const last = lastCheckin.get(jid);
      if (!last || last.headcountDone || Date.now() - last.at > HEADCOUNT_MIN * 60 * 1000) return;
      last.headcountDone = true;
    }

    const preview = text.replace(/\s+/g, ' ').slice(0, 80);
    const editNote = opts.edited ? ' (после правки)' : '';

    if (!readControl().enabled) {
      log(`⏸ Ловля остановлена — «отмечаемся» в «${chatName}»${editNote} пропущено: "${preview}"`);
      notify.send(`⏸ Отметка в «${chatName}» — ловля выключена, лайк не ставил\n«${preview}»`, 8000, offerLike(rawJid, msg, chatName, preview));
      return;
    }

    // В чатах из checkin_once_chats лайк только на первое «отмечаемся», дозывы («@все активнее
    // отмечаемся») в течение checkin_once_min минут пропускаются
    const firstAt = !headcount && alarm.checkinBlockedSince(chatName, jid, strong);
    if (firstAt) {
      const hhmm = new Date(firstAt).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
      log(`· Повторное «отмечаемся» в «${chatName}»${editNote} — лайк не ставлю (первое было в ${hhmm}): "${preview}"`);
      notify.send(`⏭ Повторная отметка в «${chatName}» — не лайкал (первая в ${hhmm})\n«${preview}»`, 8000, offerLike(rawJid, msg, chatName, preview));
      return;
    }
    seen.add(id); // дальше — только лайк
    // своё сообщение (проверка бота) окно не открывает: чужая настоящая отметка важнее
    if (!msg.key.fromMe) {
      alarm.markCheckin(chatName, jid, strong);
      likedCheckins.set(id, { chatName, jid });
      if (likedCheckins.size > 50) likedCheckins.delete(likedCheckins.keys().next().value);
    }
    if (!headcount) {
      // отметка прошла — через 3 минуты (после «12 человек») вернуть ПК как было
      if (boost.active()) setTimeout(() => boost.stop('отметка прошла'), 3 * 60 * 1000).unref();
      lastCheckin.set(jid, { at: Date.now(), headcountDone: false });
    }

    const where = isGroup ? `Группа «${chatName}»` : 'Личный чат';
    let whoCache = null;
    const who = async () => {
      if (whoCache === null) {
        whoCache = isGroup ? await getSenderName(msg) : chatName;
        if (msg.key.fromMe) whoCache += ' (своё)';
      }
      return whoCache;
    };

    const delay = reactionDelay();
    if (delay > 1) await sleep(delay); // 1 мс — это «без задержки»: таймер Windows растянул бы её до 15 мс

    if (DRY_RUN) {
      log(`[DRY] [${where}] ${await who()}${editNote} → поставил бы ${REACTION} (ждал ${delay} мс) на: "${preview}"`);
      return;
    }

    const stuck = () => likeAlarm(`❌ Лайк в «${chatName}» не уходит — поставь вручную! Бот ещё пробует\n«${preview}»`);
    let res;
    try {
      res = await sendReaction(rawJid, msg.key, stuck);
    } catch (err) {
      track((st) => st.failed++);
      seen.delete(id);
      alarm.unmarkCheckin(chatName, jid); // следующее «отмечаемся» — снова первое
      log(`❌ [${where}] ${await who()}${editNote} → лайк НЕ поставлен: ${(err && err.message) || err} · "${preview}"`);
      likeAlarm(`❌ Лайк в «${chatName}» поставить НЕ удалось!\n${(err && err.message) || err}\n«${preview}»`, offerLike(rawJid, msg, chatName, preview));
      return;
    }

    // полное время от получения сообщения до отправки лайка и из чего оно сложилось
    const totalMs = res.sentAt + res.sentMs - receivedAt;
    const botMs = Math.max(0, res.sentAt - receivedAt - delay);
    track((st) => {
      st.triggers += 1;
      st.slowestMs = Math.max(st.slowestMs, totalMs);
    });
    const tries = res.attempts > 1 ? `, с ${res.attempts}-й попытки` : '';
    const mark = totalMs - delay > 1000 ? '🐢' : '✅';
    log(
      `${mark} [${where}] ${await who()}${editNote} → ${REACTION} за ${(totalMs / 1000).toFixed(2)} с ` +
        `(бот ${botMs} мс, задержка ${delay} мс, отправка ${res.sentMs} мс${tries})${lagText(msg, receivedAt)} · "${preview}"`
    );

    const rank = isGroup && !headcount ? trackRank(msg, chatName, res.sentAt, text) : null;

    // подтверждение сервера и отчёт в Telegram — в фоне, лайк уже ушёл
    (async () => {
      const ack = await confirmReaction(rawJid, msg.key, res, stuck);
      if (rank && ack && !ack.error) rank.ourAckMs = res.sentAt + ack.ms;
      let ackLine;
      if (ack && !ack.error) ackLine = `сервер WhatsApp подтвердил через ${ack.ms} мс${ack.resent ? ` (отправлял ${ack.resent + 1} раза)` : ''}`;
      else if (ack) ackLine = `сервер WhatsApp ОТКЛОНИЛ лайк (ошибка ${ack.error}) — проверь вручную!`;
      else ackLine = `сервер WhatsApp не подтвердил лайк (отправлял ${RESENDS + 1} раз) — проверь вручную!`;
      log(`   ↳ ${ackLine}`);
      if (res.ackId && !(ack && !ack.error)) {
        track((st) => st.failed++);
        alarm.unmarkCheckin(chatName, jid);
        likeAlarm(`❌ Лайк в «${chatName}» сервер не подтвердил — поставь вручную!\n«${preview}»`, offerLike(rawJid, msg, chatName, preview));
      }
      const timeline = timelineText(msg, receivedAt, res, ack);
      if (timeline) log(`   ↳ ${timeline}`);
      const lag = msgLagSec(msg, receivedAt);
      // медленно: бот думал дольше 1,5 с или WhatsApp вёз сообщение дольше 10 с — разбор отдельным сообщением
      if (!headcount && (botMs > 1500 || (lag !== null && lag > 10))) {
        setTimeout(() => blackboxReport('slow-checkin', chatName, preview, msg, receivedAt, `лайк ушёл через ${totalMs} мс после получения (бот ${botMs} мс)`), 5000).unref();
      }
      const okAck = ack && !ack.error;
      const head = `${headcount ? 'Лайк на число людей' : 'Отметился'} за ${totalMs} мс${tries}${editNote}${okAck ? `, сервер +${ack.ms} мс` : ''}`;
      const body =
        `${head}\n${await who()}: «${preview}»` +
        (okAck ? '' : `\n⚠ ${ackLine}`) +
        (lag !== null && lag > SLOW_DELIVERY_S ? `\n🐢 WhatsApp вёз сообщение ${lag} с` : '');
      // место в отметке: сначала «считаю…», через минуту сообщение дописывается
      const id = await notify.send(rank ? `${body}\nМесто: считаю…` : body);
      if (rank) {
        rank.report = (place) => notify.edit(id, `${body}\nМесто: ${place}`);
        if (rank.place) rank.report(rank.place);
      }
    })();
  } catch (err) {
    log(`Ошибка обработки сообщения: ${(err && err.message) || err}`);
  }
}

// Правка сообщения приходит как обновление: проверяем новый текст так же, как обычное сообщение.
function onMessagesUpdate(updates) {
  for (const u of updates || []) {
    const m = u && u.update && u.update.message;
    const edited = m && m.editedMessage && m.editedMessage.message;
    if (!edited || !u.key) continue;
    const msg = { key: u.key, message: edited, messageTimestamp: u.update.messageTimestamp, pushName: '' };
    handleMessage(msg, { edited: true, ...lateOpts(msg) });
  }
}

const LATE_MIN = 15; // старше — сообщение «опоздавшее»: лайк уже не ставим, будильник проверяем
const LATE_MAX_MIN = 12 * 60; // старше 12 ч — не обрабатываем вовсе
// Параметры для опоздавшего сообщения: {} — свежее, { lateMin, alarmOnly } — старое,
// { skip: true } — слишком старое.
function lateOpts(msg) {
  const sec = msgTimeSec(msg);
  if (sec === null) return {};
  const min = Math.floor((Date.now() / 1000 - sec) / 60);
  if (min < LATE_MIN) return {};
  if (min > LATE_MAX_MIN) return { skip: true };
  return { lateMin: min, alarmOnly: true };
}

// ---------- внешний сторож: раз в 5 минут «я жив» на healthchecks.io (alarm.json: healthcheck_url) ----------
// Пингуем, только когда есть связь с WhatsApp: если ПК выключился, завис или бот потерял WhatsApp —
// пинги прекращаются, и сервис сам пишет тебе в Telegram.
function pingHealthcheck() {
  if (GUEST) return; // сторож — только у основного аккаунта
  const cfg = alarm.loadConfig();
  const url = cfg && cfg.healthcheckUrl;
  if (!url || !waConnected) return;
  try {
    const req = require('https').get(url, { timeout: 10000 }, (res) => res.resume());
    req.on('timeout', () => req.destroy());
    req.on('error', () => {});
  } catch {
    /* сеть — следующая попытка через 5 минут */
  }
}
setInterval(pingHealthcheck, 5 * 60 * 1000).unref();

// ---------- ночная самопроверка: лайк в тестовой группе и сервер будильника (selfcheck.js) ----------
// Итог смотрит PcBot в 5 часов и пишет в Telegram, только если что-то сломалось.
function scheduleSelfCheck() {
  const next = new Date();
  next.setHours(4, 40, 0, 0);
  if (next <= new Date()) next.setDate(next.getDate() + 1);
  setTimeout(async () => {
    scheduleSelfCheck();
    try {
      const problems = await selfcheck.run({
        send: (jid, content) => withTimeout(sock.sendMessage(jid, content), 15000, 'отправка зависла'),
        like: async (jid, key) => confirmReaction(jid, key, await sendReaction(jid, key, () => {})),
        publish: alarm.publish,
        get: alarm.ntfyRequest,
        sleep,
      }, alarm.loadConfig());
      log(`🌙 Самопроверка: ${problems.join('; ') || 'лайк и будильник работают'}`);
    } catch (err) {
      log(`🌙 Самопроверка сорвалась: ${(err && err.message) || err}`);
    }
  }, next - Date.now()).unref();
}

// ---------- копия сессии WhatsApp (папка auth) ----------
// Раз в сутки, когда связь есть (значит, сессия рабочая). Храним 3 последние.
// Если при запуске creds.json пропал или испорчен — восстанавливаем из копии, без QR-кода.
const AUTH_BACKUP_DIR = path.join(DIR, 'auth_backup');
const authDays = (names) => names.filter((d) => /^\d{4}-\d\d-\d\d$/.test(d)).sort();
function authCopies() {
  try {
    return authDays(fs.readdirSync(AUTH_BACKUP_DIR));
  } catch {
    return [];
  }
}
async function backupAuth() {
  if (!waConnected) return;
  const day = new Date().toISOString().slice(0, 10);
  if (await fs.promises.access(path.join(AUTH_BACKUP_DIR, day)).then(() => true, () => false)) return;
  try {
    await fs.promises.cp(AUTH_DIR, path.join(AUTH_BACKUP_DIR, day), { recursive: true });
    for (const old of authDays(await fs.promises.readdir(AUTH_BACKUP_DIR)).slice(0, -3)) await fs.promises.rm(path.join(AUTH_BACKUP_DIR, old), { recursive: true, force: true });
    log(`💾 Копия сессии WhatsApp сохранена (${day})`);
  } catch (err) {
    log(`Копия сессии WhatsApp не сохранилась: ${(err && err.message) || err}`);
  }
}
setInterval(backupAuth, 60 * 60 * 1000).unref();

function credsOk() {
  try {
    const c = JSON.parse(fs.readFileSync(path.join(AUTH_DIR, 'creds.json'), 'utf8'));
    return !!(c && c.noiseKey && c.me);
  } catch {
    return false;
  }
}
function restoreAuthIfBroken() {
  if (credsOk()) return;
  const last = authCopies().pop();
  if (!last) return;
  try {
    const broken = `${AUTH_DIR}_broken_${Date.now()}`;
    if (fs.existsSync(AUTH_DIR)) fs.renameSync(AUTH_DIR, broken);
    fs.cpSync(path.join(AUTH_BACKUP_DIR, last), AUTH_DIR, { recursive: true });
    log(`💾 Сессия WhatsApp была повреждена — восстановлена из копии ${last}`);
    if (!GUEST) notify.send(`💾 отъебот: файлы сессии WhatsApp были повреждены — восстановил из копии ${last}, QR сканировать не нужно`);
  } catch (err) {
    log(`Не удалось восстановить сессию из копии: ${(err && err.message) || err}`);
  }
}

// ---------- твоё место среди лайков на «отмечаемся» ----------
// Чужие реакции приходят боту как сообщения reactionMessage со временем отправки (мс, по часам телефона).
// Через 3 минуты после нашего лайка считаем, сколько людей успели раньше.
const likeRank = new Map(); // id сообщения → { chatName, msgMs, ourMs, need, others: Map(кто → мс), report }
// «Отмечаемся 12 человека» → 21; нет числа — 21 (обычный состав)
function checkinNeed(text) {
  const m = String(text || '').replace(/[*_~]/g, '').match(/(\d{1,3})\s*(сотрудник|человек|чел(?![а-яё])|людей|работник)/i);
  return m ? Number(m[1]) : 21;
}
function trackRank(msg, chatName, ourMs, text) {
  const id = msg.key.id;
  const t = { chatName, msgMs: (msgTimeSec(msg) || 0) * 1000, ourMs, ourAckMs: 0, need: checkinNeed(text), others: new Map(), report: null };
  likeRank.set(id, t);
  setTimeout(() => reportRank(id), 60 * 1000).unref();
  return t;
}
function onReaction(msg) {
  const r = msg.message && msg.message.reactionMessage;
  if (!r || !r.key || msg.key.fromMe) return;
  const t = likeRank.get(r.key.id);
  if (!t) return;
  const who = msg.key.participant || msg.key.remoteJid;
  if (!r.text) return void t.others.delete(who); // реакцию сняли
  // два времени: по часам телефона человека и когда лайк пришёл боту (по часам ПК)
  const recv = Date.now();
  const ms = Number(r.senderTimestampMs) || recv;
  if (!t.others.has(who)) t.others.set(who, { phone: ms, recv });
  if (t.others.size + 1 >= t.need) reportRank(r.key.id); // набралось нужное число — место уже известно
}
function reportRank(id) {
  const t = likeRank.get(id);
  likeRank.delete(id);
  if (!t) return;
  const all = [...t.others.values()];
  // по приходу: чужой лайк дошёл до бота раньше, чем сервер подтвердил наш (обе стороны — путь сервер→бот,
  // часы одни — ПК). Подтверждения ещё нет — сравниваем с моментом отправки.
  const byRecv = all.filter((x) => x.recv < (t.ourAckMs || t.ourMs)).length + 1;
  // по часам телефонов: точнее при большой разнице, но телефоны бывают сбиты на доли секунды
  const byPhone = all.filter((x) => x.phone < t.ourMs).length + 1;
  const place = `${byRecv} из ${t.need}${byPhone !== byRecv ? ` (по часам телефонов — ${byPhone})` : ''}`;
  log(`🏁 Место в отметке «${t.chatName}»: ${place} (лайков: ${all.length + 1})`);
  t.place = place;
  if (t.report) t.report(place); // иначе — допишется, как только уйдёт сообщение в Telegram
}

// ---------- второй аккаунт (гость): привязка по коду вместо QR ----------
// PcBot записывает в profile.json номер (pair_phone). Бот просит у WhatsApp 8-значный код и шлёт его
// владельцу аккаунта в Telegram. Через 3 минуты без входа — код сгорел, бот выходит (заново — кнопкой в PcBot).
let pairAsked = false;
async function guestPair(state) {
  if (pairAsked || state.creds.registered) return;
  pairAsked = true;
  const phone = String(profile.readProfile().pair_phone || '').replace(/\D/g, '');
  if (!phone) {
    log('Сессии нет, номера для привязки нет — выхожу');
    stopped = true;
    return void setTimeout(() => process.exit(0), 500);
  }
  try {
    const code = await sock.requestPairingCode(phone);
    const pretty = `${code.slice(0, 4)}-${code.slice(4)}`;
    log(`Код привязки запрошен для +${phone.slice(0, 4)}…`);
    await notify.send(`🔗 Код для привязки WhatsApp: ${pretty}\n\nWhatsApp → Настройки → Связанные устройства → Привязка устройства → «Связать по номеру телефона» и введи код. Он действует 3 минуты`);
  } catch (err) {
    log(`Код привязки не получен: ${(err && err.message) || err}`);
    await notify.send('⚠ Не получилось запросить код привязки — попробуй ещё раз через минуту');
  }
  setTimeout(() => {
    if (everConnected || state.creds.registered) return; // код введён — привязка идёт, не мешаем
    log('Код привязки не введён за 3 минуты — выхожу');
    try { profile.writeProfile({ pair_phone: null }); } catch {}
    notify.send('⌛ Код привязки истёк. Нажми «Привязать WhatsApp» ещё раз').finally(() => process.exit(0));
  }, 3 * 60 * 1000).unref();
}
// код ввели, но привязка не завершилась (нет данных аккаунта) — такая сессия не войдёт, начинаем заново
function dropHalfPairedAuth() {
  try {
    const c = JSON.parse(fs.readFileSync(path.join(AUTH_DIR, 'creds.json'), 'utf8'));
    if (!c.registered || c.account) return;
  } catch {
    return;
  }
  log('Привязка WhatsApp не завершилась — сбрасываю сессию');
  fs.rmSync(AUTH_DIR, { recursive: true, force: true });
  if (profile.readProfile().pair_phone) return; // уже просят новую привязку — просто начинаем с чистого листа
  stopped = true;
  notify.send('⚠ Привязка WhatsApp не завершилась. Нажми «Привязать WhatsApp» и введи новый код').finally(() => process.exit(0));
  throw new Error('нужна новая привязка');
}
function guestPaired() {
  if (!profile.readProfile().pair_phone) return;
  try { profile.writeProfile({ pair_phone: null }); } catch {}
  log('✅ WhatsApp привязан');
  notify.send('✅ WhatsApp привязан, ловля «отмечаемся» работает');
}
function guestLoggedOut() {
  log('Сессия удалена на телефоне — удаляю её у себя и выхожу');
  stopReason = 'сессия WhatsApp удалена';
  stopped = true;
  writeHeartbeat();
  if (keyStore) keyStore.stop(); // фоновая запись ключей не должна вернуть удалённую папку
  try { fs.rmSync(AUTH_DIR, { recursive: true, force: true }); fs.rmSync(path.join(DIR, 'auth_backup'), { recursive: true, force: true }); } catch {}
  notify.send('🔴 WhatsApp отвязан (вышли из устройства на телефоне) — ловля не работает. Чтобы вернуть — «Привязать WhatsApp» в меню').finally(() => process.exit(0));
}

let keyStore = null; // ключи WhatsApp в памяти с фоновой записью (keystore.js)
let auth = null; // сессия в памяти: переподключение не ждёт диск

// Самый короткий путь к лайку: библиотека копит события (после переподключения — пока не догрузит всё
// пропущенное), а «отмечаемся» смотрим в тот же миг, как сообщение расшифровано. Обычный путь
// (messages.upsert) остаётся: дважды лайк не поставится.
function tapMessages(s) {
  const emit = s.ev.emit;
  s.ev.emit = (event, data) => {
    if (event === 'messages.upsert') {
      liveSock = s;
      const at = Date.now();
      for (const m of (data && data.messages) || []) {
        if (m && m.key && m.key.remoteJid && m.message && !m.message.protocolMessage && !m.message.reactionMessage && m.key.remoteJid !== 'status@broadcast') {
          const opts = data.type === 'notify' ? {} : lateOpts(m);
          if (!opts.skip && !opts.alarmOnly) tryCheckin(m, opts, at);
        }
      }
    }
    return emit.call(s.ev, event, data);
  };
}

function loadWaVersion() {
  return (loadWaVersion.job = loadWaVersion.job || Promise.race([
    fetchLatestBaileysVersion(),
    new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 4000)),
  ]).then((res) => res && res.version).catch(() => null)); // null — возьмём версию по умолчанию
}

async function start() {
  if (starting || stopped) return;
  starting = true;

  try {
    // Уже подключались — сессия и ключи в памяти самые свежие. С диска читаем при запуске и если связь
    // не удаётся поднять много раз подряд.
    if (!auth || !everConnected || reconnectFails % 10 === 9) {
      if (keyStore) await keyStore.flush(); // ключи прошлого подключения — на диск, прежде чем читать папку заново
      if (GUEST && !everConnected && !pairAsked) dropHalfPairedAuth(); // только при запуске процесса, не посреди привязки
      restoreAuthIfBroken();
      auth = await useMultiFileAuthState(AUTH_DIR);
      keyStore = makeWriteBehindKeys(auth.state.keys, log);
      keyStore.preload(); // фоном, пока подключаемся
    }
    const { state, saveCreds } = auth;

    if (!waVersion) waVersion = await loadWaVersion();
    const version = waVersion || undefined;

    sock = makeWASocket({
      version,
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(keyStore, logger),
      },
      logger,
      retryRequestDelayMs: 0, // по умолчанию после нерасшифрованного сообщения библиотека 250 мс держит весь чат
      connectTimeoutMs: 10000, // по умолчанию 20 с: недоступный сервер бросаем раньше и берём другой
      browser: Browsers.windows('Chrome'),
      markOnlineOnConnect: false,
      syncFullHistory: false,
      generateHighQualityLinkPreview: false,
      getMessage: async () => undefined, // повтор своих реакций берётся из recentMessageCache библиотеки
      // участники группы из памяти: без этого перед каждой реакцией идёт запрос к серверу
      cachedGroupMetadata: async (jid) => groupMeta.get(normalizeJid(jid)),
      userDevicesCache,
      agent: edge.agent, // подключение к самому быстрому серверу WhatsApp (fastest-edge.js)
      // статусы и каналы не нужны: не тратим время на их расшифровку
      // статусы получает только основной аккаунт (saveStatus); бот шлёт лишь «доставлено», не «просмотрено»
      shouldIgnoreJid: (jid) => (GUEST && isJidStatusBroadcast(jid)) || isJidNewsletter(jid),
    });

    tapMessages(sock);
    openedOnce = false;
    lastFrameAt = Date.now();
    sock.ws.on('message', () => (lastFrameAt = Date.now()));
    sock.ev.on('creds.update', saveCreds);
    // подтверждения сервера на отправленные лайки
    sock.ws.on('CB:ack,class:message', rememberAck);
    // правки сообщений: «отмечаемся» могут дописать уже после отправки
    sock.ev.on('messages.update', onMessagesUpdate);

    // Имена из телефонной книги приходят только при синхронизации. Если кэша ещё нет,
    // просим WhatsApp прислать контакты заново (сбрасываем только эту коллекцию).
    if (namesLoaded === null) namesLoaded = loadSavedNames(); // с диска — один раз, при переподключении они уже в памяти
    const needContactsSync = !namesLoaded && !contactsSyncTried;

    // копим имена контактов и названия групп, чтобы писать их в журнал
    sock.ev.on('contacts.upsert', (contacts) => (contacts || []).forEach(rememberContact));
    sock.ev.on('contacts.update', (contacts) => (contacts || []).forEach(rememberContact));
    sock.ev.on('chats.upsert', (chats) => (chats || []).forEach(rememberChat));
    sock.ev.on('chats.update', (chats) => (chats || []).forEach(rememberChat));
    sock.ev.on('groups.upsert', (groups) => (groups || []).forEach(rememberGroupMeta));
    sock.ev.on('groups.update', (groups) => (groups || []).forEach((g) => refreshGroupMeta(g && g.id)));
    sock.ev.on('group-participants.update', ({ id }) => refreshGroupMeta(id));
    sock.ev.on('messaging-history.set', ({ chats, contacts }) => {
      (contacts || []).forEach(rememberContact);
      (chats || []).forEach(rememberChat);
    });

    sock.ev.on('connection.update', (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr && GUEST) {
        guestPair(state);
      } else if (qr) {
        const hint =
          '=== ОТСКАНИРУЙ QR-КОД ===\n' +
          'WhatsApp на телефоне → Настройки → Связанные устройства → Привязать устройство\n';
        qrcode.generate(qr, { small: true }, (text) => {
          console.log('\n' + hint + text);
          try {
            fs.writeFileSync(QR_FILE, hint + '\n' + text + '\n', 'utf8');
            if (!qrNoticeShown) {
              qrNoticeShown = true;
              log(`Нужен QR-код. Он записан в файл: ${QR_FILE}`);
            }
          } catch {
            /* файл с QR — не критично */
          }
        });
      }

      if (connection === 'open') {
        const firstConnect = !everConnected;
        everConnected = true;
        if (GUEST && firstConnect) guestPaired();
        waConnected = true;
        openedOnce = true;
        if (reconnectFails > 1) pickEdge(); // серверы могли перестать отвечать — перемерить
        reconnectFails = 0;
        healthOnline(true);
        writeHeartbeat();
        updater.onConnected();
        if (offlineTimer) {
          clearTimeout(offlineTimer);
          offlineTimer = null;
        }
        if (offlineAlerted) {
          offlineAlerted = false;
          if (!GUEST) notify.send('🟢 Связь с WhatsApp восстановлена'); // гостю — только про отметки
        }
        const me = sock.user;
        if (me) {
          const myName = me.name || me.verifiedName || 'я';
          for (const id of [me.id, me.lid, me.phoneNumber]) {
            const jid = toJid(id);
            if (jid) contactNames.set(jid, myName);
          }
        }
        if (droppedAt) {
          // обычное переподключение — одной строкой вместо двух
          const downMs = Date.now() - droppedAt;
          track((st) => {
            st.drops += 1;
            st.longestDropMs = Math.max(st.longestDropMs, downMs);
          });
          log(`🔄 Связь восстановлена за ${(downMs / 1000).toFixed(1)} с (разрыв: код ${dropCode})`);
          droppedAt = 0;
        }
        pingHealthcheck();
        if (firstConnect) {
          setTimeout(backupAuth, 10 * 60 * 1000).unref(); // через 10 минут стабильной работы
          log(`Готово. Слежу за словом «${TRIGGER}», реакция: ${REACTION}${DRY_RUN ? ' [DRY RUN]' : ''}${REACT_TO_MINE ? ' (+ свои сообщения)' : ''}`);
          if (ONLY_CHATS.length) log(`Только чаты: ${ONLY_CHATS.join(', ')}`);
        }
        fs.unlink(QR_FILE, () => {}); // файла с QR могло и не быть

        if (needContactsSync && !contactsSyncTried) {
          contactsSyncTried = true;
          (async () => {
            try {
              await state.keys.set({ 'app-state-sync-version': { critical_unblock_low: null } });
              await sock.resyncAppState(['critical_unblock_low'], false);
              log(`Имена из телефонной книги загружены: ${savedNames.size}`);
            } catch (err) {
              log(`Не удалось загрузить имена из телефонной книги: ${(err && err.message) || err}`);
            }
          })();
        }

        // подтягиваем названия всех групп, в которых состоим
        sock
          .groupFetchAllParticipating()
          .then((all) => {
            for (const meta of Object.values(all || {})) rememberGroupMeta(meta);
            return prewarmGroups(!firstConnect); // в журнал — только при запуске
          })
          .catch(() => {
            /* названия групп всё равно придут по запросу при первом сообщении */
          });
      }

      if (connection === 'close') {
        waConnected = false;
        healthOnline(false);
        writeHeartbeat();
        const code =
          lastDisconnect && lastDisconnect.error && lastDisconnect.error.output
            ? lastDisconnect.error.output.statusCode
            : undefined;

        if (code === DisconnectReason.loggedOut && GUEST) return guestLoggedOut();
        if (code === DisconnectReason.loggedOut) {
          log('Сессия удалена на телефоне. Удалите папку auth и запустите заново.');
          stopReason = 'сессия WhatsApp удалена';
          writeHeartbeat();
          notify
            .send('🔴 отъебот остановлен: сессия WhatsApp удалена на телефоне (Связанные устройства → выход).\nКопия тут не поможет — нужен новый вход: удали папку whatsapp\\auth, запусти бота из трея и отсканируй QR-код в WhatsApp → Связанные устройства.')
            .finally(() => process.exit(1));
          return;
        }

        if (!openedOnce) edge.failed(); // к этому серверу не подключиться — следующая попытка к другому
        const wait = code === DisconnectReason.connectionReplaced ? 3000 : reconnectDelayMs(); // 440 — сессию перехватил другой экземпляр
        reconnectFails += 1;
        if (!droppedAt) droppedAt = Date.now();
        dropCode = code;
        // первый разрыв обычно чинится за пару секунд — пишем одной строкой при восстановлении;
        // если не получается подряд несколько раз — пишем каждую попытку
        if (reconnectFails >= 3) log(`Нет связи с WhatsApp (код ${code}), попытка ${reconnectFails}, следующая через ${(wait / 1000).toFixed(1)} с`);
        // если связи нет дольше минуты — сообщаем в Telegram
        if (!offlineTimer) {
          offlineTimer = setTimeout(() => {
            offlineAlerted = true;
            log(`🟠 Нет связи с WhatsApp больше минуты (код ${code})`);
            if (!GUEST) notify.send(`🟠 Нет связи с WhatsApp больше минуты — переподключаюсь`);
          }, 60000);
        }
        starting = false;
        sock = null;
        setTimeout(start, wait);
      }
    });

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      // После обрыва связи WhatsApp присылает пропущенное как 'append'. Свежее (до 15 мин)
      // обрабатываем как обычно; более старое (до 12 ч) — только для будильника: вызов
      // «быть на СЦ в 9.00», пришедший ночью, пока ПК был выключен, всё ещё важен.
      // параллельно: задержка одного сообщения не тормозит остальные
      await Promise.all(
        messages
          .filter((msg) => {
            if (readControl().debug_upsert) log(`· upsert ${type} fromMe=${!!(msg.key && msg.key.fromMe)} id=${msg.key && msg.key.id} ${msg.message ? Object.keys(msg.message).join(',') : 'БЕЗ message'} stub=${msg.messageStubType || ''}`);
            if (!msg.message && msg.messageStubType === 1 && msg.key) markUndecrypted(msg.key); // 1 = CIPHERTEXT
            if (msg.message && msg.message.protocolMessage) {
              // заглушка оказалась служебным сообщением (например, самим удалением) — переспрашивать нечего
              undecrypted.delete(msg.key.id);
              pendingDecrypt.delete(msg.key.id);
            }
            if (msg.message && msg.message.protocolMessage) onRevoke(msg).catch((e) => log(`· onRevoke: ${(e && e.message) || e}`));
            return msg.message && !msg.message.protocolMessage;
          })
          .map((msg) => handleMessage(msg, type === 'notify' ? {} : lateOpts(msg)))
      );
    });

    starting = false;
  } catch (err) {
    starting = false;
    log(`Ошибка запуска: ${(err && err.message) || err}`);
    setTimeout(start, 5000);
  }
}

process.on('unhandledRejection', (e) => log(`unhandledRejection: ${e}`));
process.on('exit', releaseLock);
process.on('exit', () => {
  if (msgSaveTimer || msgSaving) saveMsgCacheNow(true); // несохранённое в кэше удалёнок — на диск
});

// Аварийное падение: сообщаем в Telegram и выходим (трей поднимет бота заново).
process.on('uncaughtException', async (err) => {
  const text = (err && err.stack) || String(err);
  log(`КРАШ: ${text}`);
  stopReason = 'аварийное падение';
  writeHeartbeat();
  if (keyStore) await Promise.race([keyStore.flush(), sleep(3000)]);
  if (!GUEST) await notify.send(`🔴 отъебот упал:
${String(text).slice(0, 600)}`, 5000);
  process.exit(1);
});

// Штатная остановка или сигнал от системы (в том числе при выключении ПК).
let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`Остановка (${signal})...`);
  stopped = true;
  stopReason = `остановлен (${signal})`;
  writeHeartbeat();
  const told = GUEST ? null : notify.send('🟠 отъебот остановлен (выключение или перезапуск ПК?)', 3000, null, true);
  try {
    if (sock) await sock.end(undefined);
  } catch {}
  if (keyStore) await Promise.race([keyStore.flush(), sleep(5000)]); // ключи — на диск
  await told;
  process.exit(0);
}
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) {
  try {
    process.on(sig, () => shutdown(sig));
  } catch {
    /* сигнала нет на этой платформе */
  }
}

if (require.main === module) {
  const otherPid = otherInstancePid();
  if (otherPid) {
    console.error(`Бот уже запущен (PID ${otherPid}), второй экземпляр не нужен.`);
    process.exit(0);
  }
  takeLock();
  raisePriority();
  backgroundConsole();
  alarm.warmUp(); // дальше бот работает с памятью, диск — только фоном
  for (const f of [LIKE_REQ_FILE, stt.CONFIG_FILE]) fscache.readText(f);
  if (!GUEST) boost.recover(log); // упал посреди ускорения — вернуть приостановленные программы
  loadGroupNames();

  // сколько бот не работал и почему — узнаём по «пульсу» прошлого запуска
  const prev = readHeartbeat();
  const gap = prev ? Date.now() - prev.ts : 0;
  writeHeartbeat();
  setInterval(writeHeartbeat, HEARTBEAT_EVERY_MS).unref();
  setInterval(() => {
    prewarmGroups(true);
    pickEdge();
  }, PREWARM_EVERY_MS).unref();

  let libVersion = '?';
  try {
    libVersion = JSON.parse(fs.readFileSync(path.join(__dirname, 'node_modules', 'baileys', 'package.json'), 'utf8')).version;
  } catch {
    /* версия — только для журнала */
  }
  trimLogs();
  setInterval(trimLogs, 60 * 60 * 1000).unref();
  watchEventLoop();
  setInterval(logSummary, SUMMARY_EVERY_MS).unref();
  scheduleDailyReport();
  if (!GUEST && !DRY_RUN) scheduleSelfCheck();
  if (!GUEST) updater.init(log);
  if (!GUEST) updater.onStart(restartForUpdate);
  // гость: основной отъебот (родитель) закрыли — выходим и мы, иначе останемся сиротой на старом коде
  if (GUEST) {
    setInterval(() => {
      try {
        process.kill(process.ppid, 0);
      } catch (e) {
        if (e.code !== 'ESRCH') return; // EPERM — процесс есть, просто чужой
        log('Основной отъебот закрыт — выхожу');
        Promise.race([keyStore ? keyStore.flush() : null, sleep(5000)]).finally(() => process.exit(0));
      }
    }, 5000).unref();
  }
  if (!GUEST) require('./guests').start(log); // запускает и поднимает отъеботы второго аккаунта (profiles/*)
  // сторож healthchecks.io (watchdog.js)
  if (!GUEST) watchdog.init(() => (alarm.loadConfig() || {}).healthcheckUrl, log); // из памяти, а не с диска каждую минуту
  log(`▶ Запуск: PID ${process.pid}, baileys ${libVersion}, Node ${process.version}`);
  if (notify.enabled()) {
    // обычный перезапуск — без сообщения; после простоя — одна строка
    if (!GUEST && prev && gap > DOWNTIME_ALERT_MS) {
      const why = prev.stopReason || 'выключение ПК или сбой';
      // сразу после включения ПК сети может ещё не быть — пробуем несколько раз
      notify.sendRetry(`🟢 отъебот снова работает — не работал ${fmtDuration(gap)} (с ${fmtHM(prev.ts)}, ${why})`).then((ok) => {
        if (!ok) log('Не удалось отправить уведомление о запуске в Telegram.');
      });
    }
    // после простоя: показать очередь «через раз» — через 2 мин, когда WhatsApp догрузит пропущенное
    if (alarmReady() && prev && gap > DOWNTIME_ALERT_MS) {
      setTimeout(() => alarm.sendTurnStatus('Пока бот не работал, вызовы могли пройти мимо. Пропущенное (до 12 ч) WhatsApp догрузил, очередь его учла\n'), 2 * 60 * 1000).unref();
    }
  }
  // сначала выбираем быстрый сервер (до ~2 с), потом подключаемся
  alarm.startScheduler(log); // отложенные будильники (переживают перезапуск)
  loadWaVersion(); // параллельно с замером серверов
  pickEdge().finally(start);
  setInterval(linkTick, 1000).unref();
  // при включении ПК сеть поднимается не сразу — через минуту замеряем серверы ещё раз
  setTimeout(pickEdge, 60 * 1000).unref();
}

// экспорт — для проверки логики без подключения к WhatsApp
module.exports = {
  handleMessage, normalizeJid, phoneFromJid, learnName, readControl, reconnectDelayMs,
  _setSock: (s) => { sock = liveSock = s; },
  _setConnected: (v) => { waConnected = v; },
  _ack: rememberAck,
  _onLibLog: onLibLog,
  _tapMessages: tapMessages,
  _linkTick: linkTick,
  _frame: () => (lastFrameAt = Date.now()),
  _confirmReaction: confirmReaction,
  _rememberGroupMeta: rememberGroupMeta,
  _groupNames: groupNames,
  _onMessagesUpdate: onMessagesUpdate,
  _onRevoke: onRevoke,
  _msgCache: msgCache,
  _deliverRevoked: deliverRevoked,
  _undecrypted: undecrypted,
  _markUndecrypted: markUndecrypted,
  _saveStatus: saveStatus,
  _pendingDecrypt: pendingDecrypt,
  _likeRank: likeRank,
  _restoreAuthIfBroken: restoreAuthIfBroken,
  _backupAuth: backupAuth,
  _reportRank: reportRank,
  _trackRank: trackRank,
  _checkinNeed: checkinNeed,
  _setReconnectFails: (n) => { reconnectFails = n; },
};
