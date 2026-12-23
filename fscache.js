'use strict';

// Небольшие файлы настроек (control.json, alarm.json, profile.json, окно отметок) — в памяти.
// С диска читаем один раз, дальше изменения ловим фоном раз в секунду асинхронно. Так путь
// «сообщение → 👍» не трогает диск: если диск завис под нагрузкой, лайк всё равно уходит.

const fs = require('fs');
const fsp = fs.promises;

const files = new Map(); // путь → { text, mtime, writing }
let refreshing = false;

function readText(file) {
  let e = files.get(file);
  if (!e) {
    e = { text: null, mtime: -1, writing: 0 };
    try {
      e.mtime = fs.statSync(file).mtimeMs;
      e.text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    } catch {
      /* файла нет — null */
    }
    files.set(file, e);
  }
  return e.text;
}

// Тот же текст → тот же объект (разбор только при изменении файла).
const parsed = new Map(); // путь → { text, value }
function readJson(file, def) {
  const text = readText(file);
  const p = parsed.get(file);
  if (p && p.text === text) return p.value;
  let value = def;
  try {
    const v = JSON.parse(text);
    if (v && typeof v === 'object') value = v;
  } catch {
    /* нет или битый — по умолчанию */
  }
  parsed.set(file, { text, value });
  return value;
}

// Запись: в памяти сразу, на диск фоном через временный файл (читающий не увидит половину).
// Файл пишется по одному разу за раз: две записи во временный файл одновременно портили его.
// Поменяли, пока пишется, — следом запишется последняя версия.
function writeText(file, text) {
  const e = files.get(file) || { text: null, mtime: -1, writing: 0 };
  files.set(file, e);
  e.text = text;
  if (!e.writing) save(file, e);
}

async function save(file, e) {
  const tmp = `${file}.tmp`;
  e.writing = 1;
  for (let done = null; done !== e.text; ) {
    done = e.text;
    try {
      await fsp.writeFile(tmp, done, 'utf8');
      await fsp.rename(tmp, file);
      e.mtime = (await fsp.stat(file)).mtimeMs;
    } catch {
      done = null; // файл занят или диск завис: в памяти всё верно, повторяем, пока не запишется
      await new Promise((r) => setTimeout(r, 500).unref());
    }
  }
  e.writing = 0;
}

async function refresh() {
  if (refreshing) return;
  refreshing = true;
  try {
    for (const [file, e] of files) {
      if (e.writing) continue;
      const was = e.text;
      try {
        const st = await fsp.stat(file);
        if (st.mtimeMs !== e.mtime && !e.writing) {
          const text = (await fsp.readFile(file, 'utf8')).replace(/^\uFEFF/, '');
          if (!e.writing && e.text === was) Object.assign(e, { text, mtime: st.mtimeMs }); // пока читали, бот мог записать новее
        }
      } catch (err) {
        // файл удалили (например, PcBot сбросил КД отметки) — его больше нет и в памяти;
        // иначе (пишется прямо сейчас, диск занят) — оставляем последнее удачное
        if (err && err.code === 'ENOENT' && !e.writing && e.text === was) Object.assign(e, { text: null, mtime: -1 });
      }
    }
  } finally {
    refreshing = false;
  }
}
setInterval(refresh, 1000).unref();

// Бот завершается, а запись ещё идёт фоном — дописать сразу, чтобы не потерять последнее.
process.on('exit', () => {
  for (const [file, e] of files) {
    if (!e.writing || e.text === null) continue;
    try {
      fs.writeFileSync(`${file}.exit.tmp`, e.text, 'utf8');
      fs.renameSync(`${file}.exit.tmp`, file);
    } catch {
      /* диск занят */
    }
  }
});

module.exports = { readText, readJson, writeText, _refresh: refresh };
