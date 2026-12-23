// Патч Baileys: WhatsApp с февраля 2026 отклоняет платформу WEB (reason 405).
// Меняем её на MACOS в сгенерированном коде библиотеки.
// Запускается автоматически после npm install (см. package.json → postinstall).

const fs = require('fs');
const path = require('path');

const file = path.join(__dirname, 'node_modules', 'baileys', 'lib', 'Utils', 'validate-connection.js');

if (!fs.existsSync(file)) {
  console.log('[patch-baileys] файл не найден, пропускаю');
  process.exit(0);
}

const src = fs.readFileSync(file, 'utf8');

if (src.includes('Platform.MACOS')) {
  console.log('[patch-baileys] уже пропатчено');
  process.exit(0);
}

const before = `            ? proto.ClientPayload.UserAgent.Platform.ANDROID
            : proto.ClientPayload.UserAgent.Platform.WEB,`;

const after = `            ? proto.ClientPayload.UserAgent.Platform.ANDROID
            : proto.ClientPayload.UserAgent.Platform.MACOS,`;

if (!src.includes(before)) {
  console.log('[patch-baileys] шаблон не найден — версия библиотеки изменилась, патч не применён');
  process.exit(0);
}

fs.writeFileSync(file, src.replace(before, after), 'utf8');
console.log('[patch-baileys] платформа WEB заменена на MACOS');
