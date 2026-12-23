'use strict';

/**
 * Автоочистка журналов: удаляет записи старше заданного срока.
 * Понимает оба формата времени в начале строки:
 *   [09.12.2026, 19:46:06]  — activity.log (бот)
 *   [2026-12-09 19:46:06]   — tray.log (трей)
 * Строки без времени (продолжение записи) живут вместе с предыдущей записью.
 */

const fs = require('fs');

function parseTs(line) {
  let m = /^\[(\d{2})\.(\d{2})\.(\d{4}), (\d{1,2}):(\d{2}):(\d{2})\]/.exec(line);
  if (m) return new Date(+m[3], +m[2] - 1, +m[1], +m[4], +m[5], +m[6]).getTime();
  m = /^\[(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})\]/.exec(line);
  if (m) return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime();
  return null;
}

// Оставляет только строки не старше maxAgeMs. Возвращает число удалённых строк.
function trimText(text, maxAgeMs, now = Date.now()) {
  const cutoff = now - maxAgeMs;
  let keep = false;
  let removed = 0;
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    const ts = parseTs(line);
    if (ts !== null) keep = ts >= cutoff;
    if (keep) out.push(line);
    else if (line) removed++;
  }
  while (out.length && !out[0]) out.shift();
  return { text: out.join('\n'), removed };
}

async function trimFile(file, maxAgeMs, now = Date.now()) {
  let text;
  try {
    text = await fs.promises.readFile(file, 'utf8');
  } catch {
    return 0; // файла нет
  }
  const res = trimText(text, maxAgeMs, now);
  if (!res.removed) return 0;
  try {
    const tmp = file + '.tmp';
    await fs.promises.writeFile(tmp, res.text, 'utf8');
    await fs.promises.rename(tmp, file);
  } catch {
    return 0; // файл занят — попробуем в следующий раз
  }
  return res.removed;
}

module.exports = { parseTs, trimText, trimFile };
