'use strict';
// Проверка «чёрного ящика»: node blackbox.test.js
const bb = require('./blackbox');

let bad = 0;
function check(name, ok) {
  if (!ok) bad++;
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${name}`);
}

const L = (s) => bb.parseLine(s);
const t = (hhmmss) => new Date(2026, 11, 15, ...hhmmss.split(':').map(Number)).getTime();

check('строка журнала разбирается', L('[15.12.2026, 14:27:59] ⚠ Бот подвис на 7460 мс (нагрузка на ПК или сон) — в это время').ts === t('14:27:59'));

// ПК подвис ровно когда пришло сообщение
let a = bb.analyze({
  msgMs: t('14:27:55'),
  recvMs: t('14:28:00'),
  startedAt: t('10:00:00'),
  lines: [L('[15.12.2026, 14:27:59] ⚠ Бот подвис на 7460 мс (нагрузка на ПК или сон) — в это время реакция не ставилась бы')],
});
check('подвисание названо причиной', a.main.includes('ПК подвис на 7.5 с'));

// разрыв связи накрывает сообщение
a = bb.analyze({
  msgMs: t('14:47:20'),
  recvMs: t('14:47:25'),
  startedAt: t('10:00:00'),
  lines: [L('[15.12.2026, 14:47:24] 🔄 Связь восстановлена за 6.0 с (разрыв: код 428)')],
});
check('разрыв связи назван причиной', a.main.includes('не было связи') && a.main.includes('428'));

// бот запущен после сообщения
a = bb.analyze({ msgMs: t('08:00:00'), recvMs: t('08:30:05'), startedAt: t('08:30:00'), lines: [] });
check('бот был выключен', a.main.includes('бот не работал'));

// всё было хорошо, но WhatsApp вёз 40 с
a = bb.analyze({ msgMs: t('12:00:00'), recvMs: t('12:00:40'), startedAt: t('10:00:00'), lines: [L('[15.12.2026, 11:58:00] ⚠ Бот подвис на 900 мс (нагрузка на ПК или сон) — x')] });
check('задержка WhatsApp, а старое подвисание — фоном', a.main.includes('на стороне WhatsApp') && a.causes.some((c) => c.startsWith('·')));

console.log(bad ? `Ошибок: ${bad}` : 'Все проверки пройдены');
process.exit(bad ? 1 : 0);
