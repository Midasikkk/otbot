'use strict';
// Лайк не должен ждать диск: ключи WhatsApp и настройки — в памяти, запись фоном. node disk.test.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const { makeWriteBehindKeys } = require('./keystore');
const fscache = require('./fscache');

let bad = 0;
const check = (name, ok) => {
  if (!ok) bad++;
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${name}`);
};
const within = (p, ms) => Promise.race([p.then(() => true), new Promise((r) => setTimeout(() => r(false), ms))]);

(async () => {
  // «зависший диск»: запись не завершается, пока не отпустим
  const disk = { sender: { a: 'old' } };
  let release;
  const hang = new Promise((r) => (release = r));
  let writes = 0;
  const store = {
    get: async (type, ids) => Object.fromEntries(ids.filter((id) => disk[type] && id in disk[type]).map((id) => [id, disk[type][id]])),
    set: async (data) => {
      writes++;
      await hang;
      for (const t in data) for (const id in data[t]) (disk[t] = disk[t] || {})[id] = data[t][id];
    },
  };
  const keys = makeWriteBehindKeys(store);
  check('чтение с диска один раз', (await keys.get('sender', ['a', 'b'])).a === 'old');
  check('запись ключа не ждёт зависший диск', await within(keys.set({ sender: { a: 'new' } }), 50));
  check('новый ключ сразу читается из памяти', (await within(keys.get('sender', ['a']), 50)) && (await keys.get('sender', ['a'])).a === 'new');
  keys.set({ sender: { a: 'newer', c: null } });
  check('на диске пока старое (пишется фоном)', disk.sender.a === 'old' && writes === 1);
  release();
  await keys.flush();
  check('после «отвисания» на диске самое новое', disk.sender.a === 'newer' && disk.sender.c === null);
  check('удалённый ключ не читается', !('c' in (await keys.get('sender', ['c']))));

  // при запуске ключи поднимаются в память: дальше ни известный, ни незнакомый человек диск не ждёт
  let reads = 0;
  const files = { session: { x: 1, y: 2 }, 'pre-key': { 7: 'k' } };
  const k3 = makeWriteBehindKeys({
    get: async (type, ids) => (reads++, Object.fromEntries(ids.filter((id) => files[type] && files[type][id]).map((id) => [id, files[type][id]]))),
    set: async () => {},
    listIds: async function* (type) {
      if (type === 'pre-key') throw new Error('папка не читается');
      yield* Object.keys(files[type] || {});
    },
  });
  await k3.preload(['session', 'pre-key']);
  reads = 0;
  check('ключ поднят заранее', (await k3.get('session', ['x'])).x === 1 && reads === 0);
  check('ключа нет — на диск не идём', !('z' in (await k3.get('session', ['z']))) && reads === 0);
  check('новый ключ виден и после подъёма', (await k3.set({ session: { z: 3 } }), (await k3.get('session', ['z'])).z === 3));
  check('не поднялось — читается по одному, как раньше', (await k3.get('pre-key', ['7']))[7] === 'k' && reads === 1);
  const many = {};
  for (let i = 0; i < 50001; i++) many['m' + i] = 1;
  await k3.set({ 'message-secret': many });
  await k3.flush();
  k3.set({ 'message-secret': { last: 1 } });
  check('память переполнилась — поднятые ключи не вытеснены', (await k3.get('session', ['x', 'y'])).y === 2);

  // сбой записи — повтор
  let fail = 1;
  const disk2 = {};
  const k2 = makeWriteBehindKeys({ get: async () => ({}), set: async (d) => { if (fail-- > 0) throw new Error('занят'); Object.assign(disk2, d.s); } }, () => {});
  k2.set({ s: { x: 1 } });
  await k2.flush();
  check('не записалось — повторяет', disk2.x === 1);

  // настройки: читаются из памяти, изменения подхватываются фоном, удаление файла тоже
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'otbot-disk-'));
  const f = path.join(dir, 'control.json');
  fs.writeFileSync(f, '{"enabled":true}');
  const a = fscache.readJson(f, {});
  check('настройки: тот же объект без изменений', a === fscache.readJson(f, {}) && a.enabled === true);
  await new Promise((r) => setTimeout(r, 30));
  fs.writeFileSync(f, '{"enabled":false}');
  await fscache._refresh();
  check('настройки: изменение файла подхвачено', fscache.readJson(f, {}).enabled === false);
  fs.unlinkSync(f);
  await fscache._refresh();
  check('настройки: удалённый файл забыт', fscache.readText(f) === null);
  const w = path.join(dir, 'win.json');
  fscache.writeText(w, '{"x":1}');
  check('запись: сразу видна в памяти', fscache.readJson(w, {}).x === 1);
  await new Promise((r) => setTimeout(r, 200));
  check('запись: дошла до диска', fs.readFileSync(w, 'utf8') === '{"x":1}');
  // записать не вышло (файл занят) — запишется, когда освободится
  const late = path.join(dir, 'late', 'x.json');
  fscache.writeText(late, '{"a":3}');
  await new Promise((r) => setTimeout(r, 50));
  fs.mkdirSync(path.dirname(late));
  await new Promise((r) => setTimeout(r, 700));
  check('сбой записи файла — повтор', fs.existsSync(late) && fs.readFileSync(late, 'utf8') === '{"a":3}');

  // процесс завершается сразу после записи — последнее всё равно на диске
  const q = path.join(dir, 'exit.json');
  require('child_process').execFileSync(process.execPath, ['-e', `const c=require('./fscache');c.writeText(${JSON.stringify(q)},'{"a":1}');c.writeText(${JSON.stringify(q)},'{"a":2}');process.exit(0)`], { cwd: __dirname });
  check('выход сразу после записи — ничего не потеряно', fs.readFileSync(q, 'utf8') === '{"a":2}');
  fs.rmSync(dir, { recursive: true, force: true });

  console.log(bad ? `\nОшибок: ${bad}` : '\nВсе проверки пройдены');
  process.exit(bad ? 1 : 0);
})();
