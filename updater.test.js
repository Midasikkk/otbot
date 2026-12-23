'use strict';
// Обновление Baileys: тесты до и после, отчёт в Telegram. Запуск: node updater.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const STATE = (process.env.UPDATE_STATE_FILE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'upd-')), 'state.json'));
const SANDBOX = path.join(__dirname, '_upd');
const sent = [];
const ran = [];
let broken = [];
require('./notify').send = async (text) => void sent.push(text);
require('./proc').run = async (_file, args) => {
  ran.push(args[0]);
  return broken.includes(args[0]) ? { code: 1, all: 'FAIL лайк не ушёл' } : { code: 0, all: '' };
};
const later = [];
const realTimeout = setTimeout;
global.setTimeout = (fn, ms, ...a) => (ms === 30000 ? (later.push(fn), { unref() {} }) : realTimeout(fn, ms, ...a));
const updater = require('./updater');
const fscache = require('./fscache');
const state = () => JSON.parse(fscache.readText(STATE));
const own = fs.readdirSync(__dirname).filter((f) => f.endsWith('.test.js')).sort();

(async () => {
  // обычное подключение, без обновления — тишина
  updater.onConnected();
  assert.deepStrictEqual([sent.length, later.length], [0, 0]);

  // обновились, связь есть → сообщение сразу, тесты чуть позже, итог отдельным сообщением
  fscache.writeText(STATE, JSON.stringify({ applying: '9.9.9', prev: '9.9.8', notified: '9.9.9' }));
  updater.onConnected();
  assert.match(sent[0], /9\.9\.9 прошло: связь с WhatsApp есть \(было 9\.9\.8\)/);
  assert.deepStrictEqual([later.length, state().applying, state().testing], [1, null, '9.9.9']);
  await later.pop()();
  assert.deepStrictEqual(ran, own); // все тесты из папки, ни одного мимо
  assert.strictEqual(sent[1], `🧪 baileys 9.9.9 после обновления\n✅ тесты: прошли все ${own.length}`);
  assert.deepStrictEqual([state().testing, state().notified], [null, '9.9.9']);

  // в песочнице только код: ни настоящей темы будильника, ни данных, ни ключей
  const cfg = JSON.parse(fs.readFileSync(path.join(SANDBOX, 'alarm.json'), 'utf8'));
  assert.deepStrictEqual([cfg.topic, cfg.healthcheck_url], ['x-upd', '']);
  assert.deepStrictEqual(fs.readdirSync(SANDBOX).filter((f) => !f.endsWith('.js')).sort(), ['alarm.json', 'control.json', 'package.json']);

  // переподключился — второй раз не гоняем; прогон оборвал перезапуск — доделываем
  updater.onConnected();
  assert.strictEqual(later.length, 0);
  broken = ['checkin.test.js'];
  fscache.writeText(STATE, JSON.stringify({ testing: '9.9.9' }));
  updater.onConnected();
  await later.pop()();
  assert.match(sent[2], new RegExp(`❌ тесты: прошло ${own.length - 1} из ${own.length}\\n❌ checkin\\.test\\.js\\nFAIL лайк не ушёл`));
  assert.strictEqual(sent.length, 3);

  fs.rmSync(SANDBOX, { recursive: true, force: true });
  console.log('updater.test.js: всё прошло');
  process.exit(0);
})().catch((e) => {
  console.error('FAIL', e);
  process.exit(1);
});
