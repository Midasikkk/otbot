'use strict';
// Запасной будильник на сервере ntfy: ставится отложенным сообщением, снимается DELETE.
// Проверка на локальном поддельном ntfy, настоящий сервер не трогаем.
const http = require('http');
const alarm = require('./alarm');

let failed = 0;
const check = (name, ok) => {
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${name}`);
  if (!ok) failed++;
};

(async () => {
  const reqs = [];
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      reqs.push({ method: req.method, url: req.url, body: body ? JSON.parse(body) : null });
      res.end('{}');
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const cfg = { server: `http://127.0.0.1:${srv.address().port}`, topic: 'wake-test' };
  const wakeAt = Date.now() + 3600000;

  // новый будильник → отложенное сообщение на wakeAt + 2 мин
  const item = { id: 'ABC:1', wakeAt, target: wakeAt + 7200000, chatName: 'Группа Б', phrase: 'выезжаем на сц' };
  await Promise.all(alarm._syncBackups([], [item], cfg));
  const put = reqs[0];
  check('поставлен запасной: POST', put && put.method === 'POST');
  check('отложен на wakeAt + 2 мин', put && put.body.delay === String(Math.floor((wakeAt + 120000) / 1000)));
  check('свой sequence_id, приоритет 5', put && put.body.sequence_id === 'bk-ABC1' && put.body.priority === 5 && put.body.topic === 'wake-test');
  check('в будильнике помечено backupAt', item.backupAt === wakeAt + 120000);

  // тот же список ещё раз — ничего не шлёт
  reqs.length = 0;
  await Promise.all(alarm._syncBackups([item], [{ ...item }], cfg));
  check('без изменений — без запросов', reqs.length === 0);

  // перенос (то же id, другое время) — переставляется тем же sequence_id
  const moved = { ...item, wakeAt: wakeAt + 600000, backupAt: undefined };
  await Promise.all(alarm._syncBackups([item], [moved], cfg));
  check('перенос — новый POST с тем же sequence_id', reqs.length === 1 && reqs[0].method === 'POST' && reqs[0].body.sequence_id === 'bk-ABC1' && reqs[0].body.delay === String(Math.floor((wakeAt + 720000) / 1000)));

  // будильник ушёл из списка (сработал / отменён) — DELETE
  reqs.length = 0;
  await Promise.all(alarm._syncBackups([moved], [], cfg));
  check('убран — DELETE /тема/bk-…', reqs.length === 1 && reqs[0].method === 'DELETE' && reqs[0].url === '/wake-test/bk-ABC1');

  srv.close();
  console.log(failed ? `Провалено проверок: ${failed}` : 'Все проверки пройдены');
  process.exit(failed ? 1 : 0);
})();
