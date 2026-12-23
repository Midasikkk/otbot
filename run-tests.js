'use strict';
// Все *.test.js разом: npm test. Нет настроек — берутся учебные из примера.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const at = (f) => path.join(__dirname, f);
if (!fs.existsSync(at('alarm.json'))) fs.copyFileSync(at('alarm.example.json'), at('alarm.json'));
if (!fs.existsSync(at('control.json'))) fs.writeFileSync(at('control.json'), '{"enabled": true}\n');
const run = (f) => new Promise((done) => {
  let out = '';
  const p = spawn(process.execPath, [f], { cwd: __dirname });
  p.stdout.on('data', (d) => (out += d));
  p.stderr.on('data', (d) => (out += d));
  p.on('close', (code) => {
    console.log(`${code ? 'FAIL' : 'OK  '} ${f}`);
    if (code) console.log(out.split('\n').slice(-30).join('\n'));
    done(!code);
  });
});
Promise.all(fs.readdirSync(__dirname).filter((f) => f.endsWith('.test.js')).map(run)).then((ok) => process.exit(ok.every(Boolean) ? 0 : 1));
