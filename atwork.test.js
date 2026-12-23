'use strict';
// На работе будильник молчит и лайк на вызов не ставится; дома всё как раньше. node atwork.test.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'otbot-atwork-'));
for (const [k, f] of [['LOG_FILE', 'log.txt'], ['LIKE_REQ_FILE', 'likes.json'], ['GROUPS_FILE', 'groups.json'], ['CHECKIN_FILE', 'checkin.json'],
  ['MSG_CACHE_FILE', 'cache.json'], ['MSG_MEDIA_DIR', 'media'], ['WORK_CALLS_FILE', 'calls.json'], ['WORK_STATS_FILE', 'stats.json']]) process.env[k] = path.join(dir, f);
require('./profile').DATA_DIR = dir; // состояние будильника — тоже своё
const notify = require('./notify');
const told = [];
notify.send = async (t, _ms, kb) => (told.push({ t, kb: JSON.stringify(kb || '') }), 1);
notify.sendRetry = async () => true;
notify.edit = async () => true;
const fscache = require('./fscache');
const raw = JSON.parse(fscache.readText(path.join(__dirname, 'alarm.json')));
const { readText, readJson } = fscache;
// сеть не нужна: сервер будильника — закрытый порт на этом компьютере
fscache.readText = (f) => (f.endsWith('alarm.json') ? JSON.stringify({ ...raw, topic: 'x', server: 'http://127.0.0.1:9', backup_server: '', groups: { '1@g.us': 'Рабочая' }, chats: [], alternate_chats: [], reaction_delay_ms: 0, smart: true }) : readText(f));
let stats = {};
fscache.readJson = (f, d) => (f === process.env.WORK_STATS_FILE ? stats : readJson(f, d));
const alarm = require('./alarm');
const results = [];
const real = alarm.wakeForCall;
alarm.wakeForCall = (c, l) => (results.push(real(c, l)), results[results.length - 1]);
const bot = require('./index');

let bad = 0;
const check = (name, ok) => { if (!ok) bad++; console.log(`${ok ? 'OK  ' : 'FAIL'} ${name}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const H = 3600000, ago = (h) => Date.now() - h * H;
const shift = (trip, phone) => { stats = { trips: trip ? [].concat(trip) : [], phone }; };
let n = 0;
const likes = [];
const jid = '120363000000000001@g.us';
const say = async (text) => {
  const id = `M${++n}`;
  results.length = told.length = likes.length = 0;
  await bot.handleMessage({ key: { id, remoteJid: jid, participant: '777@lid', fromMe: false }, pushName: 'Тест', messageTimestamp: Math.floor(Date.now() / 1000), message: { conversation: text } });
  await sleep(60);
  return id;
};

(async () => {
  for (const [name, trips, phone, want] of [
    ['смен нет', null, null, false],
    ['пришёл час назад', { in: ago(1), work: null }, {}, true],
    ['ушёл', { in: ago(5), work: ago(1) }, {}, false],
    ['нажал «вышел из дома»', { home: ago(1), work: null }, {}, true],
    ['уход не дошёл, прошло 13 ч — снова будим', { in: ago(13), work: null }, {}, false],
    ['уход не дошёл, но телефон уже дома', { in: ago(6), work: null }, { back: ago(1) }, false],
    ['был дома перед этой сменой', { in: ago(1), work: null }, { back: ago(3) }, true],
    ['старую смену не закрыли, а новая закончилась', [{ in: ago(9), work: null }, { in: ago(5), work: ago(1) }], {}, false],
  ]) {
    shift(trips, phone);
    check(`${name} → ${want ? 'на работе' : 'не на работе'}`, alarm.atWork() === want);
  }

  bot._setSock({
    user: { id: '1@s.whatsapp.net', name: 'я' }, groupMetadata: async () => ({ id: jid, subject: 'Рабочая', participants: [] }),
    sendMessage: async (_j, c) => (likes.push(c.react.key.id), { key: { id: 'A' + ++n } }),
    signalRepository: { lidMapping: { getPNForLID: async () => null, getLIDForPN: async () => null } },
  });
  alarm.loadConfig().groups[jid] = 'Рабочая';

  shift({ in: ago(2), work: null }, {});
  const id = await say('Выезжаем');
  check('на работе вызов не звонит', results.join() === 'work');
  check('…лайк не ставится', likes.length === 0);
  check('…в Telegram сообщение с кнопками', told.some((x) => x.t.includes('ты на работе') && x.kb.includes(`ringnow:${id}`) && x.kb.includes(`notcall:${id}`)));
  await sleep(300);
  check('…в календарь вызов попал', JSON.parse(fs.readFileSync(process.env.WORK_CALLS_FILE, 'utf8')).some((x) => x.id === id));
  await say('Отмечаемся 12 человек');
  check('«отмечаемся» на работе ловится как раньше', likes.length === 1);

  // вызов на вечер: будильник ставится, а если к его времени ты ещё на работе — молчит
  const item = { id: 'S1', wakeAt: Date.now() - 1000, target: Date.now() + 2 * H, chatName: 'Рабочая', phrase: 'быть на СЦ', text: 'быть на СЦ', createdAt: ago(3) };
  fs.writeFileSync(path.join(dir, 'alarm_schedule.json'), JSON.stringify([item]));
  told.length = 0;
  alarm.startScheduler(() => {});
  check('отложенный будильник на работе не звонит', told.some((x) => x.t.includes('ты на работе')) && !told.some((x) => x.t.includes('Пора вставать')) && !alarm.isRinging());

  told.length = 0;
  alarm.processNotCall({ [`ringnow:${id}`]: String(Date.now()) }, () => {});
  check('«Всё равно разбудить» звонит и на работе', alarm.isRinging() && told.some((x) => x.t.includes('Обнаружен вызов')));

  shift({ in: ago(9), work: ago(1) }, {});
  await say('Выезжаем');
  check('после работы — звонок и лайк как раньше', results.join() === 'ring' && likes.length === 1);

  console.log(bad ? `\nОшибок: ${bad}` : '\nВсе проверки пройдены');
  fs.rmSync(dir, { recursive: true, force: true });
  process.exit(bad ? 1 : 0);
})().catch((e) => { console.log('FAIL', e); process.exit(1); });
