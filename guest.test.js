'use strict';
// Второй аккаунт (гость): данные отдельно, уведомления только своему владельцу,
// удалённые сообщения не ловятся, будильника нет, ловля «отмечаемся» работает.  node guest.test.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const OWNER = 111, FRIEND = 222;

if (process.argv[2] === '--child') {
  child(process.argv[3]).then((r) => {
    process.stdout.write('\n@@' + JSON.stringify(r));
    process.exit(0);
  });
} else main();

async function child(mode) {
  const notify = require('./notify');
  const sent = [];
  notify.send = async (text) => (sent.push(text), true);
  notify.sendFile = async (m, f, file, text) => (sent.push(text), true);
  notify.sendRetry = async (text) => (sent.push(text), true);
  const r = { chatId: notify._chatId() || null };
  if (mode !== 'guest') return r;

  const alarm = require('./alarm');
  let woke = 0;
  alarm.wakeForCall = () => woke++;
  alarm.matchPhrase = () => 'вызов (тест)';
  const bot = require('./index');
  const chatName = alarm.chatList()[0] || 'тестовая группа';
  const { groups } = alarm.loadConfig() || {};
  if (groups) groups['123-456@g.us'] = chatName; // рабочие группы узнаются по номеру — привязываем учебную
  const reacts = [];
  bot._setSock({
    user: { id: '1@s.whatsapp.net', name: 'я' },
    groupMetadata: async () => ({ subject: chatName }),
    sendMessage: async (jid, c) => (reacts.push(c.react && c.react.text), { key: { id: 'R' } }),
    signalRepository: { lidMapping: { getPNForLID: async () => null, getLIDForPN: async () => null } },
  });
  const msg = (id, text) => ({ key: { id, remoteJid: '123-456@g.us', participant: '777@lid', fromMe: false }, pushName: 'Тест', messageTimestamp: Math.floor(Date.now() / 1000), message: { conversation: text } });

  await bot.handleMessage(msg('G1', 'быть на СЦ в 9:00'));
  await bot._onRevoke({ key: { remoteJid: '123-456@g.us', participant: '777@lid' }, message: { protocolMessage: { type: 0, key: { id: 'G1' } } } });
  r.sentAfterRevoke = sent.length;
  r.woke = woke;
  await bot.handleMessage(msg('G2', 'Отмечаемся'));
  await new Promise((res) => setTimeout(res, 300));
  r.reacts = reacts;
  r.sent = sent;
  return r;
}

function run(mode, env) {
  const out = execFileSync(process.execPath, [__filename, '--child', mode], { cwd: __dirname, env: { ...process.env, ...env }, encoding: 'utf8', timeout: 30000 });
  return JSON.parse(out.slice(out.lastIndexOf('@@') + 2));
}

async function main() {
  let bad = 0;
  const check = (name, ok) => {
    if (!ok) bad++;
    console.log(`${ok ? 'OK  ' : 'FAIL'} ${name}`);
  };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'otbot-guest-'));
  const cfg = path.join(tmp, 'config.json');
  fs.writeFileSync(cfg, JSON.stringify({ token: 'TEST', allowed_user_ids: [OWNER] }));
  const name = `zztest${process.pid}`;
  const dir = path.join(__dirname, 'profiles', name);
  const mainCache = path.join(__dirname, 'msg_cache.json');
  const mainCacheBefore = fs.existsSync(mainCache) ? fs.statSync(mainCache).mtimeMs : 0;
  try {
    const env = { NOTIFY_CONFIG_FILE: cfg, OTBOT_PROFILE: '', LOG_FILE: '', MSG_CACHE_FILE: '', CHECKIN_FILE: '', GROUPS_FILE: '', LIKE_REQ_FILE: '' };
    check('основной отъебот пишет владельцу', run('main', env).chatId === String(OWNER));

    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'profile.json'), JSON.stringify({ name }));
    check('гость без tg_user_id молчит (не пишет владельцу)', run('main', { ...env, OTBOT_PROFILE: name }).chatId === null);

    fs.writeFileSync(path.join(dir, 'profile.json'), JSON.stringify({ name, tg_user_id: FRIEND }));
    const g = run('guest', { ...env, OTBOT_PROFILE: name });
    check('гость пишет только другу', g.chatId === String(FRIEND));
    check('гость: удалённые не пересылает', g.sentAfterRevoke === 0);
    check('гость: сообщения не кэширует', !fs.existsSync(path.join(dir, 'msg_cache.json')));
    check('гость: будильника нет', g.woke === 0);
    check('гость: 👍 на «отмечаемся» ставит', g.reacts.length === 1 && g.reacts[0] === '👍');
    check('гость: окно отметок — в своей папке', fs.existsSync(path.join(dir, 'checkin_window.json')));
    check('гость: журнал — в своей папке', fs.existsSync(path.join(dir, 'activity.log')));
    check('основной кэш сообщений не тронут', (fs.existsSync(mainCache) ? fs.statSync(mainCache).mtimeMs : 0) === mainCacheBefore);
    fs.writeFileSync(path.join(dir, 'profile.json'), JSON.stringify({ name, tg_user_id: FRIEND, ntfy_topic: 'otb-test-topic' }));
    fs.rmSync(path.join(dir, 'checkin_window.json'), { force: true });
    const g2 = run('guest', { ...env, OTBOT_PROFILE: name });
    check('гость с темой ntfy: будильник срабатывает', g2.woke === 1);
    check('гость с темой ntfy: удалённые всё так же не пересылает', g2.sentAfterRevoke === 0 || g2.sent.slice(0, g2.sentAfterRevoke).every((t) => !/Удалили/.test(t)));
    const guests = require('./guests');
    check('супервизор: без сессии и номера гостя не запускает', !(await guests._shouldRun({ dir, profile: { tg_user_id: FRIEND } })));
    check('супервизор: с номером для привязки — запускает', await guests._shouldRun({ dir, profile: { tg_user_id: FRIEND, pair_phone: '77001234567' } }));
    const proc = require('./proc');
    let asked = 0;
    const origRun = proc.run;
    proc.run = (...a) => (asked++, origRun(...a));
    // жив ли гость: свежий пульс — без запуска процессов, иначе tasklist, но бот его не ждёт
    const guest = (pid, hb) => {
      fs.writeFileSync(path.join(dir, 'bot.lock'), String(pid));
      fs.writeFileSync(path.join(dir, 'heartbeat.json'), JSON.stringify(hb));
      let ticked = false;
      setImmediate(() => (ticked = true));
      return guests._alive(dir).then((yes) => ({ yes, ticked }));
    };
    const me = process.pid;
    let a = await guest(me, { pid: me, ts: Date.now() });
    check('супервизор: свежий пульс — гость жив, процессы не запускает', a.yes && asked === 0);
    a = await guest(me, { pid: me, ts: Date.now() - 10 * 60000 });
    check('супервизор: пульс старый — спрашивает Windows и не останавливает бота', a.yes && a.ticked && asked === 1);
    proc.run = origRun;
    a = await guest(4, { pid: me, ts: Date.now() });
    check('супервизор: PID достался другой программе — гостя нет', !a.yes);
    a = await guest(999999996, { pid: 999999996, ts: Date.now() });
    check('супервизор: процесса нет — гостя нет, даже если пульс свежий', !a.yes);
    // запуск: гость поднимается один раз, а после его завершения — снова
    const started = [];
    const origStart = proc.start;
    proc.start = (_f, _a, o) => { let end; const done = new Promise((r) => (end = r)); started.push({ name: o.env.OTBOT_PROFILE, end }); return { pid: Promise.resolve(1), done }; };
    fs.writeFileSync(path.join(dir, 'profile.json'), JSON.stringify({ name, tg_user_id: FRIEND, pair_phone: '7' }));
    fs.rmSync(path.join(dir, 'bot.lock'), { force: true });
    const mine = () => started.filter((s) => s.name === name);
    await Promise.all([guests._check(() => {}), guests._check(() => {})]);
    await guests._check(() => {});
    check('супервизор: гость запущен один раз', mine().length === 1);
    mine()[0].end({ code: 1 });
    await new Promise((r) => setTimeout(r, 0));
    await guests._check(() => {});
    check('супервизор: гость завершился — запущен снова', mine().length === 2);
    proc.start = origStart;
    // настоящий запуск идёт в отдельном потоке: ответ приходит, вывод и код на месте
    const r = await proc.run(process.execPath, ['-e', 'console.log("вывод");console.error("ошибка");process.exit(3)']);
    check('запуск программ: код и вывод', r.code === 3 && r.out.trim() === 'вывод' && /ошибка/.test(r.all));
    const none = await proc.run('нет-такой-программы.exe', []);
    check('запуск программ: нет программы — code null, без исключения', none.code === null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log(bad ? `\n${bad} проверок не прошло` : '\nВсе проверки прошли');
  process.exit(bad ? 1 : 0);
}
