'use strict';
// Проверка автоочистки журналов: node logbook.test.js
const { parseTs, trimText } = require('./logbook');

let bad = 0;
function check(name, ok) {
  if (!ok) bad++;
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${name}`);
}

const now = new Date(2026, 11, 9, 20, 0, 0).getTime();
const H = 3600 * 1000;

check('формат бота', parseTs('[09.12.2026, 19:46:06] x') === new Date(2026, 11, 9, 19, 46, 6).getTime());
check('формат трея', parseTs('[2026-12-09 19:46:06] x') === new Date(2026, 11, 9, 19, 46, 6).getTime());
check('строка без времени', parseTs('  продолжение') === null);

const text = [
  '[06.12.2026, 10:00:00] очень старое',
  '  хвост старой записи',
  '[07.12.2026, 19:59:59] чуть старше 48 ч',
  '[07.12.2026, 20:00:01] свежее',
  '  хвост свежей записи',
  '[2026-12-09 19:00:00] трей',
  '',
].join('\n');
const res = trimText(text, 48 * H, now);
check('удалено 3 строки', res.removed === 3);
check('свежее осталось с хвостом', res.text.startsWith('[07.12.2026, 20:00:01] свежее\n  хвост свежей записи\n'));
check('перевод строки в конце сохранён', res.text.endsWith('трей\n'));
check('всё старое — пустой текст', trimText('[01.01.2026, 00:00:00] a\n', 48 * H, now).text === '');

console.log(bad ? `Ошибок: ${bad}` : 'Все проверки пройдены');
process.exit(bad ? 1 : 0);
