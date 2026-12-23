'use strict';
// Вызовы на СЦ → work_calls.json для статистики работы в PcBot. node work.test.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const FILE = path.join(os.tmpdir(), `otbot-work-${process.pid}.json`);
process.env.WORK_CALLS_FILE = FILE;
const alarm = require('./alarm');

let bad = 0;
const check = (name, ok) => {
  if (!ok) bad++;
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${name}`);
};
const read = () => JSON.parse(fs.readFileSync(FILE, 'utf8'));
(async () => {
  const t = Date.now();
  (alarm.loadConfig() || {}).testChats = ['test'];
  alarm.recordWorkCall({ id: 'T', msgMs: t, chatName: 'test', preview: 'Выезжаем' }); // тестовая группа — не смена
  alarm.recordWorkCall({ id: 'A', msgMs: t, chatName: 'Группа А', preview: 'Выезжаем' });
  alarm.recordWorkCall({ id: 'B', msgMs: t + 60000, chatName: 'Группа А', preview: 'выезжаем' });
  alarm.recordWorkCall({ id: 'A', msgMs: t, chatName: 'Группа А', preview: 'Выезжаем' });
  alarm.recordWorkCall({ id: 'C', msgMs: t + 60000, chatName: 'Группа Б', preview: 'ТС выехал' });
  alarm.recordWorkCall({ id: 'D', msgMs: t + 4 * 3600000, chatName: 'Группа А', preview: 'новый' });
  await new Promise((r) => setTimeout(r, 300));
  check('повторы одного вызова — одна запись, другие чаты и время — отдельно', read().map((x) => x.id).join() === 'A,C,D');
  alarm.removeWorkCall('C');
  await new Promise((r) => setTimeout(r, 300));
  check('«не вызов» помечает запись', read().find((x) => x.id === 'C').removed === true);
  fs.rmSync(FILE, { force: true });
  console.log(bad ? `\nОшибок: ${bad}` : '\nВсе проверки пройдены');
  process.exit(bad ? 1 : 0);
})();
