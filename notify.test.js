'use strict';
// Проверка текста уведомлений отъебота (без сети): node notify.test.js
const notify = require('./notify');

let bad = 0;
function check(name, ok) {
  if (!ok) bad++;
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${name}`);
}

const f = notify.noTrailingDots;
check('есть noTrailingDots', typeof f === 'function');
if (typeof f === 'function') {
  check('точка в конце строки убрана', f('связь восстановлена.') === 'связь восстановлена');
  check('каждая строка', f('упал.\nПерезапуск.') === 'упал\nПерезапуск');
  check('многоточие не трогаем', f('Жду...') === 'Жду...' && f('Делаю…') === 'Делаю…');
  check('точка внутри строки остаётся', f('index.js упал') === 'index.js упал');
}

if (bad) {
  console.log(`\nПровалено: ${bad}`);
  process.exit(1);
}
console.log('\nВсе проверки прошли');
