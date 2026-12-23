'use strict';

/**
 * «Чёрный ящик»: когда бот пропустил отметку или вызов либо отреагировал медленно, разбираем
 * журнал (activity.log) вокруг этого сообщения и пишем в Telegram, что пошло не так:
 * бот был выключен или перезапускался, не было связи с WhatsApp, ПК подвис, сообщение
 * не расшифровалось, или WhatsApp сам долго его доставлял.
 */

const fs = require('fs');

const TAIL_BYTES = 400 * 1024;

// «[15.12.2026, 14:27:59] текст» → { ts, text }
function parseLine(line) {
  const m = /^\[(\d{2})\.(\d{2})\.(\d{4}), (\d{2}):(\d{2}):(\d{2})\] (.*)$/.exec(line);
  if (!m) return null;
  const ts = new Date(+m[3], +m[2] - 1, +m[1], +m[4], +m[5], +m[6]).getTime();
  return { ts, text: m[7] };
}

async function readTail(file) {
  try {
    const buf = await fs.promises.readFile(file);
    return buf.subarray(-TAIL_BYTES).toString('utf8').split(/\r?\n/).map(parseLine).filter(Boolean);
  } catch {
    return [];
  }
}

const hms = (ms) => new Date(ms).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const sec = (ms) => (ms < 10000 ? (ms / 1000).toFixed(1) : String(Math.round(ms / 1000))) + ' с';
const overlaps = (a1, a2, b1, b2) => a1 <= b2 + 1000 && b1 - 1000 <= a2;

/**
 * msgMs — когда сообщение написано (время WhatsApp), recvMs — когда бот его получил
 * (null — не получил вовремя), startedAt — когда запущен этот процесс бота.
 * Возвращает { causes: [строки], main: строка }.
 */
function analyze({ msgMs, recvMs, startedAt, lines }) {
  const end = recvMs || Date.now();
  const from = msgMs - 5 * 60 * 1000;
  const near = lines.filter((l) => l.ts >= from && l.ts <= end + 30000);
  const causes = []; // { text, hit } — hit: совпало по времени с сообщением

  if (startedAt && startedAt > msgMs) {
    causes.push({ text: `бот не работал: сообщение написано в ${hms(msgMs)}, бот запустился только в ${hms(startedAt)}`, hit: true });
  }
  for (const l of near) {
    let m;
    if (l.text.startsWith('▶ Запуск') && !(startedAt && Math.abs(l.ts - startedAt) < 5000)) {
      causes.push({ text: `бот перезапускался в ${hms(l.ts)}`, hit: overlaps(l.ts - 20000, l.ts, msgMs, end) });
    } else if ((m = /Связь восстановлена за ([\d.]+) с \(разрыв: код (\S+)\)/.exec(l.text))) {
      const down = parseFloat(m[1]) * 1000;
      causes.push({ text: `не было связи с WhatsApp ${sec(down)} (${hms(l.ts - down)}–${hms(l.ts)}, код ${m[2]})`, hit: overlaps(l.ts - down, l.ts, msgMs, end) });
    } else if (/Нет связи с WhatsApp/.test(l.text)) {
      causes.push({ text: `${hms(l.ts)}: ${l.text.replace(/^🟠\s*/, '')}`, hit: overlaps(l.ts, l.ts, msgMs, end) });
    } else if ((m = /Бот подвис на (\d+) мс(.*?)—/.exec(l.text))) {
      const lag = +m[1];
      causes.push({ text: `ПК подвис на ${sec(lag)} в ${hms(l.ts)}${m[2].trim() ? ' ' + m[2].trim() : ''}`, hit: overlaps(l.ts - lag, l.ts, msgMs, end) });
    } else if (/расшифр/i.test(l.text) && /⚠|не удалось|не расшифр/i.test(l.text)) {
      causes.push({ text: `${hms(l.ts)}: ${l.text.replace(/^⚠\s*/, '')}`, hit: overlaps(l.ts, l.ts, msgMs, end + 60000) });
    } else if (/КРАШ/.test(l.text)) {
      causes.push({ text: `бот упал в ${hms(l.ts)}`, hit: true });
    }
  }
  const delivery = recvMs ? recvMs - msgMs : null;
  const hits = causes.filter((c) => c.hit);
  let main;
  if (hits.length) main = hits[0].text;
  else if (delivery !== null && delivery > 5000) main = `WhatsApp доставил сообщение боту только через ${sec(delivery)}, а бот всё это время был на связи — задержка на стороне WhatsApp`;
  else main = 'по журналу явной причины не видно';
  // сначала совпавшие по времени, остальные — фоном, не больше 6 строк
  const list = [...hits.slice(1), ...causes.filter((c) => !c.hit)].slice(0, 6).map((c) => `${c.hit ? '•' : '·'} ${c.text}`);
  return { main, causes: list, delivery };
}

const TITLES = {
  'missed-checkin': 'пропущена отметка',
  'slow-checkin': 'медленный лайк на отметку',
  'missed-call': 'пропущен вызов',
  'late-call': 'вызов пришёл с опозданием',
};

async function reportText({ kind, chatName, preview, msgMs, recvMs, startedAt, logFile, extra }) {
  const a = analyze({ msgMs, recvMs, startedAt, lines: await readTail(logFile) });
  const got = recvMs ? `, бот получил в ${hms(recvMs)} (через ${sec(Math.max(0, recvMs - msgMs))})` : '';
  return (
    `🧯 Разбор: ${TITLES[kind] || kind} в «${chatName}»\n` +
    (preview ? `«${preview}»\n` : '') +
    `Написано в ${hms(msgMs)}${got}${extra ? '\n' + extra : ''}\n` +
    `Похоже, причина: ${a.main}` +
    (a.causes.length ? `\nЧто было вокруг:\n${a.causes.join('\n')}` : '')
  );
}

module.exports = { analyze, reportText, parseLine };
