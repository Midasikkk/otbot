'use strict';

// Запуск программ (PowerShell, ffmpeg, npm, tasklist, гость) — в отдельном потоке. Windows создаёт процесс
// прямо в том потоке, который попросил, даже если execFile «асинхронный»: под нагрузкой это секунды, и всё
// это время бот стоял бы. Теперь стоит вспомогательный поток, а лайки ставятся как обычно.

const { Worker, isMainThread, parentPort } = require('worker_threads');
const { spawn } = require('child_process');

if (isMainThread) {
  const jobs = new Map(); // id → { pid, done } — чем ответить тому, кто запускал
  let worker = null;
  let lastId = 0;

  function finish(id, res) {
    const job = jobs.get(id);
    jobs.delete(id);
    if (job) job.done(res);
    if (worker && ![...jobs.values()].some((j) => j.hold)) worker.unref();
  }

  function getWorker() {
    if (worker) return worker;
    const w = (worker = new Worker(__filename));
    w.on('message', ({ id, pid, res }) => (res ? finish(id, res) : jobs.has(id) && jobs.get(id).pid(pid)));
    w.on('error', () => {}); // следом придёт exit
    w.on('exit', () => {
      worker = null; // следующий запуск создаст новый поток
      for (const id of [...jobs.keys()]) finish(id, { code: null, out: '', all: 'поток запуска программ остановился' });
    });
    return w;
  }

  // → { pid: Promise, done: Promise<{ code, out — stdout, all — весь вывод }> }; не бросает, code null — не запустилась.
  // detached — программа живёт сама по себе: бот её не ждёт при выходе.
  const start = (file, args, opts = {}) => {
    const job = { hold: !opts.detached };
    const res = { pid: new Promise((r) => (job.pid = r)), done: new Promise((r) => (job.done = r)) };
    const id = ++lastId;
    jobs.set(id, job);
    const w = getWorker();
    if (job.hold) w.ref();
    else if (jobs.size === 1) w.unref();
    w.postMessage({ id, file, args, opts });
    return res;
  };

  module.exports = { start, run: (file, args, opts) => start(file, args, opts).done };
} else {
  parentPort.on('message', ({ id, file, args, opts }) => {
    let out = '';
    let all = '';
    const done = (code, why = '') => parentPort.postMessage({ id, res: { code, out, all: all + why } });
    try {
      const p = spawn(file, args, { windowsHide: true, ...opts });
      parentPort.postMessage({ id, pid: p.pid });
      if (p.stdout) p.stdout.setEncoding('utf8').on('data', (d) => ((out += d), (all += d)));
      if (p.stderr) p.stderr.setEncoding('utf8').on('data', (d) => (all += d));
      p.on('error', (e) => done(null, String(e.message)));
      p.on('close', (code) => done(code));
    } catch (e) {
      done(null, String(e.message));
    }
  });
}
