'use strict';
// Надёжность «отмечаемся» → 👍: сбои сети, зависшая отправка, тишина сервера, дубли, окна.  node checkin.test.js
const os = require('os');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const tmp = (n) => path.join(os.tmpdir(), `otbot-ci-${process.pid}-${n}`);
for (const [k, n] of [['LOG_FILE', 'log'], ['LIKE_REQ_FILE', 'likes.json'], ['GROUPS_FILE', 'groups.json'], ['CHECKIN_FILE', 'win.json'], ['MSG_CACHE_FILE', 'msg.json']]) process.env[k] = tmp(n);
const notify = require('./notify');
const told = [];
notify.send = async (t, _ms, kb) => (told.push({ t, kb }), 1);
notify.sendRetry = async (t) => (told.push({ t }), true);
notify.edit = async () => true;
const alarm = require('./alarm');
const pushes = [];
alarm.publish = async (_c, _title, t) => (pushes.push(t), true);
let woke = 0;
alarm.wakeForCall = () => woke++;
alarm.maybeCall = alarm.cancelSuspected = alarm.skipCall = () => {};
alarm.decideTurn = () => ({ decision: 'wake' });
alarm.reactionDelayMs = () => 15000; // лайк на вызов — через 15 с, отметка ждать не должна
const cfg = { ...alarm.loadConfig(), chats: ['рабочая'], checkinOnceChats: ['рабочая'], checkinOnceMin: 120, topic: 'x', smart: true };
const raw = JSON.parse(fs.readFileSync(path.join(__dirname, 'alarm.json'), 'utf8'));
const fscache = require('./fscache');
const readText = fscache.readText; // настройки — свои, настоящие файлы не трогаем
fscache.readText = (f) => (f.endsWith('alarm.json') ? JSON.stringify({ ...raw, topic: 'x', groups: { '1@g.us': 'Рабочая' }, chats: [], checkin_once_chats: ['рабочая'], checkin_off_chats: ['Выключенная'], checkin_once_min: 120, smart: true })
  : f.endsWith('control.json') ? '{"enabled":true,"delay_ms":1}' : readText(f));
const bot = require('./index');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let bad = 0;
const check = (name, ok) => { if (!ok) bad++; console.log(`${ok ? 'OK  ' : 'FAIL'} ${name}`); };

const now = () => Math.floor(Date.now() / 1000);
let n = 0;
function msg(jid, text, extra = {}) {
  return { key: { id: 'M' + ++n, remoteJid: jid, participant: '777@lid', fromMe: false, ...extra }, pushName: 'Т', messageTimestamp: now(), message: { conversation: text } };
}
// поддельное соединение; react(номер лайка) решает, что произойдёт
function makeSock(react) {
  const s = {
    user: { id: '1@s.whatsapp.net', name: 'я' }, likes: [], killed: 0, pings: 0,
    groupMetadata: async (jid) => ({ id: jid, subject: 'Рабочая', participants: [] }),
    generateMessageTag: () => 't', sendNode: async () => void s.pings++,
    ws: { socket: { terminate: () => { s.killed++; if (s.onKill) s.onKill(); } } },
    signalRepository: { lidMapping: { getPNForLID: async () => null, getLIDForPN: async () => null } },
    sendMessage: (jid, c) => {
      const i = s.likes.push({ at: Date.now(), hr: process.hrtime.bigint(), id: c.react.key.id });
      return react ? react(i, s) : ok(s, i);
    },
  };
  return s;
}
const ok = (s, i) => { const id = `A${++n}`; setTimeout(() => bot._ack({ attrs: { id } }), 20); return Promise.resolve({ key: { id } }); };
const silent = () => Promise.resolve({ key: { id: `S${++n}` } });
const refuse = () => { const id = `R${++n}`; setTimeout(() => bot._ack({ attrs: { id, error: '421' } }), 20); return Promise.resolve({ key: { id } }); };
const use = (s) => { bot._setSock(s); bot._setConnected(true); bot._frame(); return s; };
let g = 0;
// name — название в WhatsApp; bind — под каким именем группа привязана (null — чужая)
const group = (name = 'Рабочая', bind = 'Рабочая') => { const jid = `12036300000000${100 + g++}@g.us`; if (bind) alarm.loadConfig().groups[jid] = bind; bot._rememberGroupMeta({ id: jid, subject: name, participants: [] }); return jid; };

async function main() {
  // --- скорость ---
  let s = use(makeSock());
  const spent = [];
  for (let i = 0; i < 300; i++) {
    const m = msg(group(), 'Отмечаемся 12 человек');
    const t0 = process.hrtime.bigint();
    const p = bot.handleMessage(m);
    while (s.likes.length <= i) await null;
    spent.push(Number(s.likes[i].hr - t0) / 1e6);
    await p;
  }
  spent.sort((a, b) => a - b);
  console.log(`     от получения до отправки: половина ≤ ${spent[150].toFixed(2)} мс, 99% ≤ ${spent[297].toFixed(2)} мс, худший ${spent[299].toFixed(2)} мс`);
  check('300 отметок — 300 лайков, 99% быстрее 25 мс', s.likes.length === 300 && spent[297] < 25);

  // --- библиотека копит события (так после переподключения) ---
  const { makeEventBuffer } = await import(pathToFileURL(path.join(require.resolve('baileys'), '..', 'Utils', 'event-buffer.js')).href);
  s = use(makeSock());
  s.ev = makeEventBuffer({ debug() {}, warn() {}, trace() {}, info() {}, error() {} });
  s.ev.on('messages.upsert', ({ messages }) => messages.forEach((m) => bot.handleMessage(m)));
  bot._tapMessages(s);
  s.ev.buffer();
  s.ev.emit('messages.upsert', { type: 'append', messages: [msg(group(), 'Отмечаемся 12 человек')] });
  await sleep(20);
  check('лайк ушёл, хотя библиотека ещё держит событие', s.ev.isBuffering() && s.likes.length === 1);
  s.ev.flush();
  await sleep(50);
  check('после выдачи события второго лайка нет', s.likes.length === 1);

  // --- отметка и вызов в одном сообщении ---
  s = use(makeSock());
  await bot.handleMessage(msg(group(), 'Выезжаем на СЦ в 9.00, отмечаемся 12 человек'));
  check('«выезжаем на СЦ, отмечаемся» — лайк сразу, а не через 15 с', s.likes.length === 1);

  // --- окна ---
  s = use(makeSock());
  const work = group(), test = group();
  await bot.handleMessage(msg(test, 'Отмечаемся 12 человек'));
  await bot.handleMessage(msg(work, 'Отмечаемся 12 человек'));
  check('отметка в тестовой группе с тем же названием не глушит рабочую', s.likes.length === 2);
  await bot.handleMessage(msg(work, '@все активнее отмечаемся'));
  check('дозыв — без второго лайка', s.likes.length === 2);
  const weak = group();
  await bot.handleMessage(msg(weak, 'Скоро отмечаемся'));
  await bot.handleMessage(msg(weak, 'Отмечаемся 12 человек'));
  check('«отмечаемся» без числа не глушит настоящую отметку с числом', s.likes.length === 4);
  await bot.handleMessage(msg(weak, 'отмечаемся', {}));
  check('после настоящей — дозыв пропущен', s.likes.length === 4);
  const del = group(), first = msg(del, 'Отмечаемся 12 человек');
  await bot.handleMessage(first);
  await bot._onRevoke({ key: { remoteJid: del, participant: '777@lid' }, message: { protocolMessage: { type: 0, key: { id: first.key.id } } } });
  await bot.handleMessage(msg(del, 'Отмечаемся 22 сотрудника'));
  check('отметку удалили и написали заново — новая с лайком', s.likes.length === 6);
  const own = group();
  await bot.handleMessage(msg(own, 'отмечаемся 12 человек', { fromMe: true }));
  await bot.handleMessage(msg(own, 'Отмечаемся 12 человек'));
  check('своя проверочная отметка не глушит чужую', s.likes.length === 8);

  // --- группу переименовали / незнакомая группа ---
  const ren = group();
  bot._rememberGroupMeta({ id: ren, subject: 'Смена 2027', participants: [] });
  await bot.handleMessage(msg(ren, 'Отмечаемся 12 человек'));
  check('рабочую группу переименовали — лайк есть', s.likes.length === 9);
  told.length = 0;
  await bot.handleMessage(msg(group('Новая бригада', null), 'Отмечаемся 12 человек'));
  check('чужая группа — без лайка, но с кнопкой в Telegram', s.likes.length === 9 && told.some((x) => x.t.includes('не привязана') && x.kb));
  const off = group('Группа Б', 'Выключенная'), before = told.length;
  for (const x of ['Отмечаемся 12 человек', 'отмечаемся', '15 человеков, прибытие в ночь']) await bot.handleMessage(msg(off, x));
  check('отметки в группе выключены — ни лайка, ни подсказок', s.likes.length === 9 && told.length === before);
  woke = 0;
  alarm.reactionDelayMs = () => 3600000; // лайк на вызов тут не нужен: он попал бы в следующие проверки
  await bot.handleMessage(msg(ren, 'Всем быть на СЦ в 9:00'));
  check('вызов в переименованной группе — будильник есть', woke === 1);
  const twin = group('Рабочая', null);
  await bot.handleMessage(msg(twin, 'Отмечаемся 12 человек'));
  await bot.handleMessage(msg(twin, 'Всем быть на СЦ в 9:00'));
  check('другая группа с тем же названием — ни лайка, ни будильника', s.likes.length === 9 && woke === 1);

  // --- не расшифровалось в рабочем чате ---
  told.length = 0;
  const enc = group();
  let threw = false;
  try { bot._onLibLog(JSON.stringify({ msg: 'failed to decrypt message', key: { remoteJid: enc, id: 'ENC1', participant: '777@lid' } })); } catch { threw = true; }
  check('нерасшифрованное в рабочем чате не роняет приём', !threw);
  const encDone = sleep(6300).then(() => check('через 6 с — кнопка «Поставить лайк»', told.some((x) => x.t.includes('не дал его прочитать') && x.kb)));

  // --- сбои отправки (своё соединение на каждый случай, по очереди) ---
  s = use(makeSock((i, me) => (i < 3 ? Promise.reject(new Error('Connection Closed')) : ok(me, i))));
  let t0 = Date.now();
  await bot.handleMessage(msg(group(), 'Отмечаемся 12 человек'));
  check(`два сбоя подряд — лайк с 3-й попытки (${Date.now() - t0} мс)`, s.likes.length === 3 && Date.now() - t0 < 1000);
  check('быстро справились сами — тревоги нет', pushes.length === 0);

  bot._setSock(null); bot._setConnected(false);
  const s2 = makeSock();
  setTimeout(() => use(s2), 700);
  t0 = Date.now();
  await bot.handleMessage(msg(work.replace('@', '7@'), 'x')).catch(() => {});
  const gap = group();
  await bot.handleMessage(msg(gap, 'Отмечаемся 12 человек'));
  check(`связи нет — лайк сразу после подключения (+${s2.likes.length ? s2.likes[0].at - t0 - 700 : '?'} мс)`, s2.likes.length === 1 && s2.likes[0].at - t0 - 700 < 200);

  bot._setSock(null); bot._setConnected(false);
  const back = makeSock();
  told.length = pushes.length = 0;
  setTimeout(() => use(back), 6500);
  const clock = Date.now, from = clock(); // часы чуть отстают от таймеров — раньше тревога тогда пропадала
  Date.now = () => from + Math.floor((clock() - from) * 0.99);
  await bot.handleMessage(msg(group(), 'Отмечаемся 12 человек'));
  Date.now = clock;
  check('связи нет дольше 5 с — тревога, а лайк ставится, когда она вернулась', pushes.length === 1 && told.some((x) => x.t.includes('не уходит')) && back.likes.length === 1);

  const s3 = makeSock();
  s = use(makeSock(() => new Promise(() => {}))); // отправка зависла навсегда
  s.onKill = () => setTimeout(() => use(s3), 100);
  t0 = Date.now();
  await bot.handleMessage(msg(group(), 'Отмечаемся 12 человек'));
  check(`отправка зависла — соединение сменили, лайк ушёл (${Date.now() - t0} мс)`, s.killed === 1 && s3.likes.length === 1 && Date.now() - t0 < 6500);

  s = use(makeSock((i, me) => (i === 1 ? (setTimeout(bot._frame, 100), silent()) : ok(me, i))));
  await bot.handleMessage(msg(group(), 'Отмечаемся 12 человек'));
  await sleep(3600);
  check(`сервер промолчал — лайк отправлен ещё раз, связь не рвали (лайков ${s.likes.length}, обрывов ${s.killed}, +${s.likes[1] ? s.likes[1].at - s.likes[0].at : '?'} мс)`, s.likes.length === 2 && s.killed === 0);

  s = use(makeSock((i, me) => (i === 1 ? refuse() : ok(me, i))));
  await bot.handleMessage(msg(group(), 'Отмечаемся 12 человек'));
  await sleep(200);
  check('сервер отклонил — отправлен заново', s.likes.length === 2);

  s = use(makeSock((i) => refuse()));
  told.length = pushes.length = 0;
  const lost = group();
  await bot.handleMessage(msg(lost, 'Отмечаемся 12 человек'));
  await sleep(600);
  check('отклоняет всегда — тревога в Telegram с кнопкой и на телефон', s.likes.length === 5 && told.some((x) => x.t.includes('поставь вручную') && x.kb) && pushes.length === 1);
  s = use(makeSock());
  await bot.handleMessage(msg(lost, '@все отмечаемся'));
  check('после неудачи следующий дозыв лайкается', s.likes.length === 1);

  // --- подвисание ПК на 5 с во время отправки: не повод рвать связь ---
  s = use(makeSock((i, me) => new Promise((r) => setTimeout(() => r(ok(me, i)), 50))));
  const frozen = bot.handleMessage(msg(group(), 'Отмечаемся 12 человек'));
  await sleep(10);
  for (const end = Date.now() + 5000; Date.now() < end; );
  await frozen;
  await sleep(300);
  check('ПК подвис на 5 с — связь не рвём, лайк один', s.killed === 0 && s.likes.length === 1);

  // --- сторож связи ---
  s = use(makeSock());
  bot._linkTick();
  for (let i = 0; i < 9; i++) bot._linkTick();
  check('9 с тишины — ещё не спрашиваем', s.pings === 0);
  bot._linkTick();
  await sleep(5);
  check('10 с тишины — спросили сервер', s.pings === 1 && s.killed === 0);
  await sleep(5); bot._frame();
  for (let i = 0; i < 8; i++) bot._linkTick();
  check('сервер ответил — связь не трогаем', s.killed === 0);
  for (let i = 0; i < 9; i++) bot._linkTick();
  check('сервер молчит — соединение оборвано за 15 с', s.killed === 1);
  s = use(makeSock());
  bot._linkTick();
  const realNow = Date.now;
  Date.now = () => realNow() + 60000;
  bot._linkTick();
  Date.now = realNow;
  await sleep(5);
  check('ПК проснулся — связь проверяем сразу', s.pings === 1);
  await encDone;
  for (const f of fs.readdirSync(os.tmpdir())) if (f.startsWith(`otbot-ci-${process.pid}-`)) fs.unlinkSync(path.join(os.tmpdir(), f));
  console.log(bad ? `Ошибок: ${bad}` : 'Все проверки пройдены');
  process.exit(bad ? 1 : 0);
}
main().catch((e) => { console.log('FAIL', e); process.exit(1); });
