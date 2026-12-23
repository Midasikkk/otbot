'use strict';
// Бот ничего не ждёт стоя: после запуска ни одно действие не читает и не пишет диск «синхронно» и не запускает
// программы в главном потоке — при зависшем диске такое место останавливало лайки. node nostall.test.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

let live = false;
const hits = [];
const where = () => (/([\w-]+\.js:\d+)/.exec((new Error().stack || '').split('\n').slice(3).find((l) => l.includes(__dirname) && !l.includes('node_modules')) || '') || [])[1] || 'библиотека';
for (const [mod, re] of [[fs, /Sync$/], [cp, /^(spawn|exec|execFile|fork)(Sync)?$/]]) {
  for (const k of Object.keys(mod)) {
    if (!re.test(k) || typeof mod[k] !== 'function') continue;
    const orig = mod[k];
    mod[k] = function (...a) {
      if (live) hits.push(`${k} ← ${where()}`);
      return orig.apply(mod, a);
    };
  }
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'otbot-stall-'));
for (const k of ['LOG_FILE', 'LIKE_REQ_FILE', 'GROUPS_FILE', 'CHECKIN_FILE', 'MSG_CACHE_FILE', 'WORK_CALLS_FILE', 'STT_CONFIG_FILE', 'UPDATE_STATE_FILE', 'MSG_MEDIA_DIR']) process.env[k] = path.join(dir, k);
const fscache = require('./fscache');
const readText = fscache.readText;
const cfg = JSON.stringify({ topic: 'x', server: 'http://127.0.0.1:9', groups: { '1@g.us': 'Рабочая' }, checkin_once_chats: ['Рабочая'], alternate_chats: ['Рабочая'] });
fscache.readText = (f) => (f.endsWith('alarm.json') ? cfg : f.endsWith('control.json') ? '{"enabled":true,"delay_ms":1}' : readText(f));
const writeText = fscache.writeText; // состояние будильника — в памяти теста, файлы рядом с кодом не трогаем
const own = new Map();
fscache.writeText = (f, t) => (f.startsWith(__dirname) ? own.set(f, t) : writeText(f, t));
const read1 = fscache.readText;
fscache.readText = (f) => (own.has(f) ? own.get(f) : read1(f));
const proc = require('./proc');
const ran = [];
proc.run = async (f) => (ran.push(f), { code: 0, out: '', all: '' });
const notify = require('./notify');
notify.send = async () => 1;
notify.sendRetry = async () => true;
notify.edit = async () => true;
const alarm = require('./alarm');
const bot = require('./index');
const [guests, boost, voice, stt, blackbox, logbook, updater] = ['guests', 'boost', 'voice', 'stt', 'blackbox', 'logbook', 'updater'].map((m) => require('./' + m));

let bad = 0;
const check = (name, ok) => {
  const was = live;
  live = false; // печать самого теста не считается
  if (!ok) bad++;
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${name}`);
  live = was;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let n = 0;
const say = (text) => bot.handleMessage({ key: { id: 'S' + ++n, remoteJid: '1@g.us', participant: '777@lid', fromMe: false }, pushName: 'Т', messageTimestamp: Math.floor(Date.now() / 1000), message: { conversation: text } });

(async () => {
  const likes = [];
  bot._setSock({ sendMessage: async (_j, c) => (likes.push(c.react.key.id), { key: { id: 'R' + likes.length } }), ws: { isOpen: true } });
  bot._setConnected(true);
  alarm.warmUp();
  for (const f of [process.env.LIKE_REQ_FILE, process.env.STT_CONFIG_FILE, process.env.UPDATE_STATE_FILE]) fscache.readText(f);
  await sleep(50);
  live = true;

  await say('Отмечаемся');
  check('лайк поставлен', likes.length === 1);
  await say('@все отмечаемся активнее'); // повторное: предложить лайк кнопкой (like_requests.json)
  await say('Завтра быть на СЦ в 9.00'); // вызов: расписание, журнал, очередь, календарь
  await sleep(30);
  check('вызов обработан', [...own.keys()].some((f) => /alarm_(schedule|journal|turns)/.test(f)));
  await say('Отбой');
  alarm.startScheduler(() => {}); // проверка расписания каждые 2 с
  await sleep(2100);
  await guests._check(() => {});
  await boost.start(1, ['steam'], () => {});
  await boost.stop('тест');
  check('ускорение запускает PowerShell через отдельный поток', ran.includes('powershell.exe'));
  await voice.fixVoice(path.join(dir, 'нет.ogg'));
  await stt.transcribe(path.join(dir, 'нет.ogg'));
  await blackbox.reportText({ kind: 'slow-checkin', chatName: 'Рабочая', preview: 'x', msgMs: Date.now(), recvMs: Date.now(), startedAt: 0, logFile: process.env.LOG_FILE });
  await logbook.trimFile(process.env.LOG_FILE, 1000);
  await updater.installedVersion();
  live = false;
  check(`ни одной операции «стоя»${hits.length ? ': ' + [...new Set(hits)].join('; ') : ''}`, hits.length === 0);

  fs.rmSync(dir, { recursive: true, force: true });
  console.log(bad ? `\nОшибок: ${bad}` : '\nВсе проверки пройдены');
  process.exit(bad ? 1 : 0);
})();
