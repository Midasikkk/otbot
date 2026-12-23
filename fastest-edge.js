'use strict';

/**
 * Выбор самого быстрого сервера WhatsApp.
 * DNS для web.whatsapp.com отдаёт разные серверы: до одних пинг ~70 мс, до других ~210 мс.
 * Меряем время TCP-подключения к каждому адресу и подключаем бота к самому быстрому.
 */

const dns = require('dns');
const net = require('net');
const https = require('https');

const HOST = 'web.whatsapp.com';
// меняем сервер, только если новый быстрее хотя бы на столько: разница в 10 мс — это шум замера
const SWITCH_GAIN_MS = 20;
let best = null; // { address, family, ms }
let ranked = []; // все живые серверы, от быстрого к медленному
// все адреса, которые DNS когда-либо отдавал: быстрый сервер мог выпасть из ответа DNS
const known = new Map(); // address → family

function tcpMs(address, family, timeoutMs = 2000) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const sock = net.connect({ host: address, port: 443, family });
    const done = (ms) => {
      sock.destroy();
      resolve(ms);
    };
    sock.setTimeout(timeoutMs, () => done(Infinity));
    sock.once('connect', () => done(Date.now() - t0));
    sock.once('error', () => done(Infinity));
  });
}

async function candidates() {
  const add = (address, family) => known.set(address, family);
  const tries = [
    dns.promises.lookup(HOST, { all: true }).then((list) => list.forEach((a) => add(a.address, a.family))),
    dns.promises.resolve4(HOST).then((list) => list.forEach((a) => add(a, 4))),
    dns.promises.resolve6(HOST).then((list) => list.forEach((a) => add(a, 6))),
  ];
  await Promise.allSettled(tries);
  return [...known].map(([address, family]) => ({ address, family }));
}

// Перемерить серверы. Возвращает выбранный или null (тогда работает обычный DNS).
async function refresh() {
  try {
    const list = await candidates();
    const measured = await Promise.all(
      list.map(async (c) => {
        const a = await tcpMs(c.address, c.family);
        const b = await tcpMs(c.address, c.family);
        return { ...c, ms: Math.min(a, b) };
      })
    );
    const ok = measured.filter((m) => Number.isFinite(m.ms)).sort((x, y) => x.ms - y.ms);
    if (!ok.length) return best; // сети нет — оставляем прежний выбор
    const cur = best && ok.find((m) => m.address === best.address);
    best = cur && cur.ms - ok[0].ms < SWITCH_GAIN_MS ? cur : ok[0];
    ranked = ok;
  } catch {
    /* оставляем прежний выбор */
  }
  return best;
}

// Подключиться не вышло: следующая попытка — к другому серверу (кончились — обычный DNS).
function failed() {
  ranked = ranked.filter((m) => !best || m.address !== best.address);
  best = ranked[0] || null;
}

function lookup(host, opts, cb) {
  if (typeof opts === 'function') {
    cb = opts;
    opts = {};
  }
  if (host !== HOST || !best) return dns.lookup(host, opts, cb);
  if (opts && opts.all) return cb(null, [{ address: best.address, family: best.family }]);
  return cb(null, best.address, best.family);
}

const agent = new https.Agent({ lookup });

module.exports = { agent, refresh, failed, lookup, current: () => best, HOST };
