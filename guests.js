'use strict';

/**
 * Основной отъебот запускает и поднимает отъеботы второго аккаунта (гостей, profiles/<имя>/).
 * Гость нужен, если у профиля есть Telegram-владелец (tg_user_id) и есть сессия WhatsApp
 * или номер для привязки (pair_phone). Свой замок bot.lock у гостя не даёт запустить второй экземпляр.
 */

const fs = require('fs');
const path = require('path');
const profile = require('./profile');
const proc = require('./proc');

const CHECK_EVERY_MS = 20 * 1000;
const PULSE_FRESH_MS = 90 * 1000; // гость пишет heartbeat.json раз в 30 с

async function hasSession(dir) {
  const c = await profile.readJsonAsync(path.join(dir, 'auth', 'creds.json'));
  return !!(c && c.registered && c.account); // account появляется, когда привязка завершилась
}

async function shouldRun(g) {
  return !!(g.profile.tg_user_id && (g.profile.pair_phone || (await hasSession(g.dir))));
}

// Гость, которого запустил не этот процесс. Ничего не ждём стоя: запуск tasklist останавливал весь основной бот на ~0,2 с каждые 20 с, а когда
// диск перегружен и Windows долго создаёт процессы — на десятки секунд.
// Свежий «пульс» гостя с тем же PID — он жив; tasklist нужен, только если пульса нет.
async function alive(dir) {
  let pid = 0;
  try {
    pid = Number((await fs.promises.readFile(path.join(dir, 'bot.lock'), 'utf8')).trim());
    if (!pid) return false;
    process.kill(pid, 0);
  } catch (err) {
    if (!(err && err.code === 'EPERM')) return false;
  }
  const hb = await profile.readJsonAsync(path.join(dir, 'heartbeat.json'));
  if (hb && hb.pid === pid && Math.abs(Date.now() - hb.ts) < PULSE_FRESH_MS) return true;
  const r = await proc.run('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { timeout: 5000 });
  return r.code !== 0 || /"node\.exe"/i.test(r.out); // не смогли проверить — осторожнее считать, что гость жив
}

const running = new Set(); // гости, которых запустили мы: о завершении Windows сообщает сама, спрашивать не нужно
function launch(name) {
  const child = proc.start(process.execPath, [path.join(__dirname, 'index.js')], {
    cwd: __dirname,
    env: { ...process.env, OTBOT_PROFILE: name },
    detached: true,
    stdio: 'ignore',
  });
  running.add(name);
  child.done.then(() => running.delete(name));
  return Promise.race([child.pid, child.done.then(() => 0)]);
}

let checking = false; // прошлая проверка ещё ждёт tasklist — вторая запустила бы гостя дважды
async function check(log) {
  if (checking) return;
  checking = true;
  try {
    for (const g of await profile.listGuests()) {
      if (running.has(g.name) || !(await shouldRun(g)) || (await alive(g.dir))) continue;
      const pid = await launch(g.name);
      log(`👥 Запущен отъебот второго аккаунта «${g.name}» (PID ${pid})`);
    }
  } finally {
    checking = false;
  }
}

function start(log) {
  setTimeout(() => check(log), 5000).unref();
  setInterval(() => check(log), CHECK_EVERY_MS).unref();
}

module.exports = { start, _shouldRun: shouldRun, _hasSession: hasSession, _alive: alive, _check: check, _running: running };
