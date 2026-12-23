'use strict';

/**
 * Сторож (healthchecks.io, alarm.json: healthcheck_url): отметка раз в минуту. Пропали отметки —
 * ПК выключен, нет интернета или бот упал — сторож сам шлёт уведомление на телефон.
 * Не тратит лимит ntfy: это запросы к сторожу, а не сообщения ntfy.
 */

const https = require('https');

let urlFn = () => '';
let log = () => {};
let failed = false;

function ping() {
  const url = urlFn();
  if (!/^https:\/\//i.test(url || '')) return;
  try {
    const req = https.get(url, { timeout: 15000 }, (res) => {
      res.resume();
      const bad = res.statusCode !== 200;
      if (bad && !failed) log(`· сторож не принял отметку (HTTP ${res.statusCode})`);
      failed = bad;
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => {});
  } catch {}
}

function init(getUrl, logFn) {
  urlFn = getUrl;
  log = logFn;
  setInterval(ping, 60 * 1000).unref();
  setTimeout(ping, 5 * 1000).unref();
}

module.exports = { init };
