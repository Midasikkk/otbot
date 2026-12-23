'use strict';

/**
 * Ночная самопроверка отъебота (index.js: scheduleSelfCheck, 4:40).
 * Лайк: ставит и сразу снимает 👍 на своём же сообщении в тестовой группе (alarm.json: test_chats) — тем же путём,
 * что и на «отмечаемся». Сообщение одно на все ночи, его номер хранится в selfcheck.json.
 * Будильник: кладёт сообщение в служебную тему ntfy «<тема>-check» и читает его обратно. Телефон её не слушает — тишина.
 * Итог { at, problems } читает PcBot (night.py) и пишет в Telegram, только если что-то сломалось.
 */

const path = require('path');
const fs = require('fs');

const FILE = process.env.SELFCHECK_FILE || path.join(__dirname, 'selfcheck.json');
const TEXT = '🌙 Служебное сообщение: по ночам бот проверяет на нём, что реакции ставятся';

const read = () => {
  try {
    return JSON.parse(fs.readFileSync(FILE, 'utf8'));
  } catch {
    return {};
  }
};

// Номер тестовой рабочей группы или null
function testGroup(cfg) {
  const names = (cfg && cfg.testChats) || [];
  const hit = Object.entries((cfg && cfg.groups) || {}).find(([, name]) => names.includes(String(name).toLowerCase().trim()));
  return hit ? hit[0] : null;
}

// d.send(jid, content) → { key }; d.like(jid, key) → { error? } или null, если сервер промолчал
async function checkLike(d, cfg, was) {
  const jid = testGroup(cfg);
  if (!jid) return { key: null, problem: null }; // тестовой группы нет — проверять негде, рабочие не трогаем
  let key = was && was.remoteJid === jid ? was : null;
  try {
    if (!key) key = (await d.send(jid, { text: TEXT })).key;
    const ack = await d.like(jid, key);
    if (!ack || ack.error) return { key, problem: `сервер WhatsApp не принял лайк${ack ? ` (ошибка ${ack.error})` : ''}` };
    await d.send(jid, { react: { text: '', key } });
    return { key, problem: null };
  } catch (err) {
    return { key, problem: `лайк не ставится: ${(err && err.message) || err}` };
  }
}

// d.publish и d.get — publish и ntfyRequest из alarm.js, d.sleep — пауза
async function checkAlarm(d, cfg) {
  if (!cfg || !cfg.topic) return [];
  const topic = `${cfg.topic}-check`;
  const out = [];
  for (const [server, what] of [[cfg.server, 'сервер будильника'], [cfg.backupServer, 'запасной сервер будильника']]) {
    if (!server) continue;
    const mark = `проверка ${Date.now()}`;
    if (!(await d.publish({ ...cfg, server, topic }, 'Ночная проверка', mark, 1, { tags: [] }))) {
      out.push(`${what} не принимает сигнал`);
      continue;
    }
    let back = false;
    for (let i = 0; i < 5 && !back; i++) {
      await d.sleep(3000); // ntfy отдаёт сообщение не сразу, а через 1–3 с после приёма
      const got = await d.get('GET', `${server}/${encodeURIComponent(topic)}/json?poll=1&since=5m`);
      back = got.ok && got.body.includes(mark);
    }
    if (!back) out.push(`${what} не отдаёт сигнал`);
  }
  return out;
}

async function run(d, cfg) {
  const like = await checkLike(d, cfg, read().key);
  const problems = [...(like.problem ? [like.problem] : []), ...(await checkAlarm(d, cfg))];
  fs.writeFileSync(`${FILE}.tmp`, JSON.stringify({ at: Date.now(), key: like.key, problems }));
  fs.renameSync(`${FILE}.tmp`, FILE);
  return problems;
}

module.exports = { run, testGroup, TEXT };
