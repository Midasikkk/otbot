'use strict';
// Ночная самопроверка: один лайк на своём сообщении в тестовой группе, рабочие группы не трогает.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
process.env.SELFCHECK_FILE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sc-')), 'selfcheck.json');
const selfcheck = require('./selfcheck');
const trigger = require('./trigger');

const cfg = { topic: 't', server: 'https://a', backupServer: 'https://b', groups: { '1@g.us': 'Сорт', '2@g.us': 'Test' }, testChats: ['test'] };
function fake(over = {}) {
  const log = [];
  let last = '';
  let polls = 0;
  return {
    log,
    send: async (jid, c) => (log.push(c.react ? `снял ${jid}` : `написал ${jid}`), { key: { remoteJid: jid, id: 'K', fromMe: true } }),
    like: async (jid, key) => (log.push(`лайк ${jid} ${key.id}`), { ms: 200 }),
    publish: async (c, title, msg, prio) => (assert.strictEqual(prio, 1), assert.strictEqual(c.topic, 't-check'), (last = msg), true),
    get: async () => ({ ok: true, body: polls++ ? `{"message":"${last}"}\n` : '' }), // первый раз сервер ещё не успел
    sleep: async () => {},
    ...over,
  };
}

(async () => {
  // служебный текст сам не должен ловиться как «отмечаемся» или вызов
  assert.ok(!trigger.matchCheckin(selfcheck.TEXT) && !trigger.looksLikeCheckin(selfcheck.TEXT));
  assert.ok(!trigger.match(selfcheck.TEXT) && !trigger.looksLikeCall(selfcheck.TEXT));

  let d = fake();
  assert.deepStrictEqual(await selfcheck.run(d, cfg), []);
  assert.deepStrictEqual(d.log, ['написал 2@g.us', 'лайк 2@g.us K', 'снял 2@g.us']);
  d = fake();
  await selfcheck.run(d, cfg); // вторая ночь — то же сообщение
  assert.deepStrictEqual(d.log, ['лайк 2@g.us K', 'снял 2@g.us']);

  assert.deepStrictEqual(await selfcheck.run(fake({ like: async () => null }), cfg), ['сервер WhatsApp не принял лайк']);
  assert.deepStrictEqual(await selfcheck.run(fake({ like: async () => ({ error: '479' }) }), cfg), ['сервер WhatsApp не принял лайк (ошибка 479)']);
  assert.deepStrictEqual(await selfcheck.run(fake({ like: async () => { throw new Error('нет связи'); } }), cfg), ['лайк не ставится: нет связи']);
  assert.deepStrictEqual(await selfcheck.run(fake({ publish: async () => false }), cfg),
    ['сервер будильника не принимает сигнал', 'запасной сервер будильника не принимает сигнал']);
  assert.deepStrictEqual(await selfcheck.run(fake({ get: async () => ({ ok: true, body: '' }) }), { ...cfg, backupServer: '' }), ['сервер будильника не отдаёт сигнал']);
  const saved = JSON.parse(fs.readFileSync(process.env.SELFCHECK_FILE, 'utf8'));
  assert.ok(Date.now() - saved.at < 5000 && saved.key.id === 'K' && saved.problems.length === 1);

  // нет тестовой группы — в рабочие не пишем
  d = fake();
  assert.deepStrictEqual(await selfcheck.run(d, { ...cfg, testChats: [] }), []);
  assert.deepStrictEqual(d.log, []);
  assert.deepStrictEqual(await selfcheck.run(fake(), null), []);
  console.log('selfcheck: ok');
})().catch((e) => { console.error(e); process.exit(1); });
