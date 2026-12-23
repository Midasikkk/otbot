'use strict';
// Проверка логики отъебота без подключения к WhatsApp: node index.test.js
const os = require('os');
const fs = require('fs');
const path = require('path');

// журнал — во временный файл, а не в activity.log
process.env.LOG_FILE = path.join(os.tmpdir(), `otbot-test-${process.pid}.log`);
// окно «только первое отмечаемся» — тоже во временный файл, не трогаем живой checkin_window.json
process.env.LIKE_REQ_FILE = require('path').join(require('os').tmpdir(), `otbot-test-likes-${process.pid}.json`);
process.env.GROUPS_FILE = require('path').join(require('os').tmpdir(), `otbot-test-groups-${process.pid}.json`);
process.env.CHECKIN_FILE = path.join(os.tmpdir(), `otbot-test-checkin-${process.pid}.json`);
process.env.MSG_CACHE_FILE = path.join(os.tmpdir(), `otbot-test-msgcache-${process.pid}.json`);
// тест не должен слать настоящие сообщения в Telegram
const notify = require('./notify');
notify.send = async () => true;
notify.sendRetry = async () => true;
const bot = require('./index');
const alarm = require('./alarm');

let bad = 0;
function check(name, ok) {
  if (!ok) bad++;
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${name}`);
}

async function main() {
  const chats = alarm.chatList();
  const chatName = chats.length ? chats[0] : 'тестовая группа';
  const { groups } = alarm.loadConfig() || {};
  if (groups) groups['123-456@g.us'] = chatName; // рабочие группы узнаются по номеру — привязываем учебную
  const events = [];
  const fakeSock = {
    user: { id: '1@s.whatsapp.net', name: 'я' },
    groupMetadata: async () => ({ subject: chatName }),
    sendMessage: async (jid, content) => {
      events.push(['react', content.react && content.react.text]);
    },
    signalRepository: {
      lidMapping: {
        getPNForLID: async () => {
          events.push(['lookup']);
          await new Promise((r) => setTimeout(r, 30));
          return null;
        },
        getLIDForPN: async () => {
          events.push(['lookup']);
          await new Promise((r) => setTimeout(r, 30));
          return null;
        },
      },
    },
  };
  bot._setSock(fakeSock);

  const ctl = bot.readControl();
  if (!ctl.enabled || (ctl.delayMs || 0) > 0) {
    console.log('SKIP реакция: ловля выключена или задана задержка в control.json');
  } else {
    await bot.handleMessage({
      key: { id: 'TEST1', remoteJid: '123-456@g.us', participant: '777@lid', fromMe: false },
      pushName: 'Тест',
      message: { conversation: 'Отмечаемся' },
    });
    const reactAt = events.findIndex((e) => e[0] === 'react');
    const firstLookup = events.findIndex((e) => e[0] === 'lookup');
    check('реакция поставлена', reactAt >= 0);
    check('реакция раньше поиска имени отправителя', reactAt >= 0 && (firstLookup === -1 || reactAt < firstLookup));

    events.length = 0;
    await bot.handleMessage({
      key: { id: 'TEST1', remoteJid: '123-456@g.us', participant: '777@lid', fromMe: false },
      message: { conversation: 'Отмечаемся' },
    });
    check('повтор того же сообщения не реагирует', !events.some((e) => e[0] === 'react'));

    events.length = 0;
    await bot.handleMessage({
      key: { id: 'TEST2', remoteJid: '123-456@g.us', participant: '777@lid', fromMe: false },
      message: { conversation: 'просто сообщение' },
    });
    check('обычное сообщение не реагирует', !events.some((e) => e[0] === 'react'));

    events.length = 0;
    await bot.handleMessage({
      key: { id: 'TEST3', remoteJid: '123-456@g.us', participant: '777@lid', fromMe: false },
      message: { conversation: '12 человек' },
    });
    check('«12 человек» после «отмечаемся» — лайк', events.some((e) => e[0] === 'react'));

    events.length = 0;
    await bot.handleMessage({
      key: { id: 'TEST4', remoteJid: '123-456@g.us', participant: '777@lid', fromMe: false },
      message: { conversation: '22 сотрудника' },
    });
    check('второе число людей — без лайка', !events.some((e) => e[0] === 'react'));

    events.length = 0;
    await bot.handleMessage({
      key: { id: 'TEST5', remoteJid: '999-1@g.us', participant: '777@lid', fromMe: false },
      message: { conversation: '15 человек' },
    });
    check('число людей без «отмечаемся» в чате — без лайка', !events.some((e) => e[0] === 'react'));

    if (alarm.loadConfig().checkinOnceChats.some((c) => chatName.includes(c))) {
      events.length = 0;
      await bot.handleMessage({
        key: { id: 'TEST6', remoteJid: '123-456@g.us', participant: '777@lid', fromMe: false },
        message: { conversation: '@все активнее отмечаемся' },
      });
      check('повторное «отмечаемся» в окне 2 ч — без лайка', !events.some((e) => e[0] === 'react'));
    }
  }

  // удалённое сообщение → текст в Telegram
  const sent = [];
  const origSend = notify.send;
  notify.send = async (t) => (sent.push(t), true);
  notify.sendRetry = async (t) => (sent.push(t), true);
  await bot.handleMessage({
    key: { id: 'DEL1', remoteJid: '123-456@g.us', participant: '777@lid', fromMe: false },
    pushName: 'Тест',
    message: { conversation: 'секретный текст' },
  });
  await bot.handleMessage({
    key: { id: 'DEL2', remoteJid: '555@s.whatsapp.net', fromMe: false },
    message: { imageMessage: { caption: 'смотри' } },
  });
  const revoke = (id, jid) => bot._onRevoke({ key: { remoteJid: jid, participant: '777@lid' }, message: { protocolMessage: { type: 0, key: { id } } } });
  await revoke('DEL1', '123-456@g.us');
  await revoke('DEL2', '555@s.whatsapp.net');
  await revoke('UNKNOWN', '123-456@g.us');
  // сохранённое вложение уходит файлом
  const files = [];
  const origFile = notify.sendFile;
  notify.sendFile = async (method, field, f, cap) => (files.push([method, field, f, cap]), true);
  const tmpMedia = path.join(os.tmpdir(), `otbot-test-media-${process.pid}.ogg`);
  fs.writeFileSync(tmpMedia, 'x');
  bot._msgCache.set('DEL3', { jid: '555@s.whatsapp.net', participant: '', pushName: '', fromMe: false, text: '[голосовое]', at: Date.now(), file: tmpMedia, media: { method: 'sendVoice', field: 'voice' } });
  await revoke('DEL3', '555@s.whatsapp.net');
  notify.sendFile = origFile;
  check('удалённое голосовое ушло файлом', files.length === 1 && files[0][0] === 'sendVoice' && files[0][3].includes('[голосовое]'));
  check('файл после отправки удалён', await new Promise((r) => setTimeout(() => r(!fs.existsSync(tmpMedia)), 200)));
  // голосовое с расшифровкой — текст в той же подписи; сбой расшифровки — короткая пометка
  const stt = require('./stt');
  const sttOrig = { enabled: stt.enabled, transcribe: stt.transcribe };
  stt.enabled = () => true;
  for (const [id, res, want] of [['VC1', { text: 'привет, я опоздаю' }, '📝 привет, я опоздаю'], ['VC2', { error: 'сервис ответил 401' }, '📝 не расшифровалось']]) {
    stt.transcribe = async () => res;
    const vf = path.join(os.tmpdir(), `otbot-test-${id}-${process.pid}.ogg`);
    fs.writeFileSync(vf, 'x');
    const vfiles = [];
    notify.sendFile = async (method, field, f, cap) => (vfiles.push([method, cap]), true);
    bot._msgCache.set(id, { jid: '555@s.whatsapp.net', participant: '', pushName: '', fromMe: false, text: '[голосовое]', at: Date.now(), file: vf, media: { method: 'sendVoice', field: 'voice' } });
    await revoke(id, '555@s.whatsapp.net');
    check(`голосовое: «${want}» в подписи к файлу`, vfiles.length === 1 && vfiles[0][0] === 'sendVoice' && vfiles[0][1].includes(want));
  }
  Object.assign(stt, sttOrig);
  // голосовое уходит перекодированным (voice.js), перекодированный файл потом удаляется
  const voiceMod = require('./voice');
  const fixOrig = voiceMod.fixVoice;
  const vf3 = path.join(os.tmpdir(), `otbot-test-VC3-${process.pid}.ogg`);
  const vf3fixed = vf3 + '.tg.ogg';
  fs.writeFileSync(vf3, 'x');
  fs.writeFileSync(vf3fixed, 'y');
  voiceMod.fixVoice = async () => vf3fixed;
  const vfiles3 = [];
  notify.sendFile = async (method, field, f) => (vfiles3.push(f), true);
  bot._msgCache.set('VC3', { jid: '555@s.whatsapp.net', participant: '', pushName: '', fromMe: false, text: '[голосовое]', at: Date.now(), file: vf3, media: { method: 'sendVoice', field: 'voice' } });
  await revoke('VC3', '555@s.whatsapp.net');
  voiceMod.fixVoice = fixOrig;
  check('голосовое отправлено перекодированным, временный файл удалён', vfiles3[0] === vf3fixed && (await new Promise((r) => setTimeout(() => r(!fs.existsSync(vf3fixed)), 200))));
  notify.sendFile = origFile;
  // своё сообщение кэшируется только при "deleted_own": true
  await bot.handleMessage({ key: { id: 'DEL4', remoteJid: '555@s.whatsapp.net', fromMe: true }, message: { conversation: 'моё' } });
  check('своё сообщение — по настройке deleted_own', bot._msgCache.has('DEL4') === (bot.readControl().deleted_own === true));
  bot._msgCache.delete('DEL4');
  check('удалённый текст пришёл в Telegram', sent.some((t) => t.includes('🗑') && t.includes('секретный текст')));
  check('удалённое фото подписано [фото]', sent.some((t) => t.includes('[фото] смотри')));
  check('неизвестное удалённое — коротко «не удалось сохранить»', sent.some((t) => t.includes('не удалось сохранить') && !t.includes('\n')));
  // удалённый ответ (смахнули чужое сообщение) — с цитатой
  await bot.handleMessage({
    key: { id: 'DEL6', remoteJid: '123-456@g.us', participant: '777@lid', fromMe: false },
    pushName: 'Тест',
    message: { extendedTextMessage: { text: 'согласен', contextInfo: { stanzaId: 'Q1', participant: '888@lid', quotedMessage: { conversation: 'завтра в 9?' } } } },
  });
  await bot.handleMessage({
    key: { id: 'DEL7', remoteJid: '123-456@g.us', participant: '777@lid', fromMe: false },
    message: { extendedTextMessage: { text: 'вот', contextInfo: { participant: '888@lid', quotedMessage: { imageMessage: { caption: 'схема' } } } } },
  });
  await revoke('DEL6', '123-456@g.us');
  await revoke('DEL7', '123-456@g.us');
  check('удалённый ответ — с цитатой', sent.some((t) => t.includes('↩ в ответ') && t.includes('«завтра в 9?»') && t.includes('«согласен»')));
  check('ответ на фото — цитата [фото]', sent.some((t) => t.includes('↩ в ответ') && t.includes('«[фото] схема»')));
  check('обычное удалённое — без цитаты', sent.some((t) => t.includes('секретный текст') && !t.includes('↩')));
  const before = sent.length;
  await revoke('UNKNOWN', '123-456@g.us');
  check('повтор того же удаления — без второго уведомления', sent.length === before);
  // вложение не скачивается (битые ключи) — текст с причиной
  bot._msgCache.set('DEL5', { jid: '555@s.whatsapp.net', participant: '', pushName: '', fromMe: false, text: '[голосовое]', at: Date.now(), media: { ext: 'ogg', method: 'sendVoice', field: 'voice' }, raw: JSON.stringify({ key: { id: 'DEL5', remoteJid: '555@s.whatsapp.net' }, message: { audioMessage: { ptt: true } } }) });
  await revoke('DEL5', '555@s.whatsapp.net');
  check('несохранённое вложение — с причиной', sent.some((t) => t.includes('[голосовое]') && t.includes('вложение не сохранилось')));

  // ---- полнота сохранения удалёнок ----
  const G = '123-456@g.us';
  const m = (id, message, extra = {}) => bot.handleMessage({ key: { id, remoteJid: G, participant: '777@lid', fromMe: false }, pushName: 'Тест', message, ...extra });
  const last = () => sent[sent.length - 1] || '';
  // стикер: скачивается и уходит стикером, текст — отдельным сообщением перед ним
  await m('ST1', { stickerMessage: { mimetype: 'image/webp', fileLength: 1000 } });
  const st = bot._msgCache.get('ST1');
  check('стикер кэшируется как стикер', st && st.text === '[стикер]' && st.media && st.media.method === 'sendSticker');
  const stFile = path.join(os.tmpdir(), `otbot-test-st-${process.pid}.webp`);
  fs.writeFileSync(stFile, 'x');
  Object.assign(st, { file: stFile });
  delete st.raw;
  const calls = [];
  notify.sendFile = async (method, field, f, cap) => (calls.push([method, cap]), true);
  await revoke('ST1', G);
  check('удалённый стикер: текст + стикер', last().includes('[стикер]') && calls.length === 1 && calls[0][0] === 'sendSticker' && calls[0][1] === '');
  // Telegram не принял файл в родном виде — уходит документом
  calls.length = 0;
  notify.sendFile = async (method, field, f, cap) => (calls.push([method, cap]), method === 'sendDocument');
  const phFile = path.join(os.tmpdir(), `otbot-test-ph-${process.pid}.jpg`);
  fs.writeFileSync(phFile, 'x');
  bot._msgCache.set('PH1', { jid: G, participant: '777@lid', fromMe: false, text: '[фото]', at: Date.now(), file: phFile, media: { method: 'sendPhoto', field: 'photo' } });
  await revoke('PH1', G);
  check('файл не принят как фото — повтор документом', calls.map((c) => c[0]).join() === 'sendPhoto,sendDocument' && !bot._msgCache.has('PH1'));
  notify.sendFile = origFile;
  // документ, контакт, место, опрос, событие, незнакомый тип
  await m('DOC1', { documentMessage: { fileName: 'отчёт.pdf', fileLength: 10 } });
  check('документ — с именем файла', bot._msgCache.get('DOC1').text === '[файл отчёт.pdf]' && bot._msgCache.get('DOC1').media.name === 'отчёт.pdf');
  await m('CT1', { contactMessage: { displayName: 'Вася', vcard: 'BEGIN:VCARD\nTEL;type=CELL;waid=77001234567:+7 700 123 45 67\nEND:VCARD' } });
  check('контакт — имя и номер', bot._msgCache.get('CT1').text === '[контакт] Вася +7 700 123 45 67');
  await m('LC1', { locationMessage: { degreesLatitude: 43.2, degreesLongitude: 76.9, name: 'Склад' } });
  check('место — со ссылкой', /\[геолокация\] Склад https:\/\/maps\.google\.com\/\?q=43\.2,76\.9/.test(bot._msgCache.get('LC1').text));
  await m('PL1', { pollCreationMessageV3: { name: 'Кто завтра?', options: [{ optionName: 'я' }, { optionName: 'не я' }] } });
  check('опрос — вопрос и варианты', bot._msgCache.get('PL1').text === '[опрос] Кто завтра?: я / не я');
  await m('UN1', { someNewMessage: { x: 1 } });
  check('незнакомый тип — всё равно сохранён', (bot._msgCache.get('UN1') || {}).text === '[сообщение «someNew»]');
  await m('PV1', { ptvMessage: { fileLength: 10 } });
  check('кружок — видео', bot._msgCache.get('PV1').text === '[видеосообщение]' && bot._msgCache.get('PV1').media.method === 'sendVideo');
  // правка: исходный текст сохраняется
  await m('ED1', { conversation: 'буду в 8' });
  await bot.handleMessage({ key: { id: 'ED1', remoteJid: G, participant: '777@lid', fromMe: false }, message: { conversation: 'буду в 9' } }, { edited: true });
  await revoke('ED1', G);
  check('удалённое после правки — с исходным текстом', last().includes('✏ до правки: «буду в 8»') && last().includes('«буду в 9»'));
  // старое догруженное сообщение (не для лайка/будильника) тоже кэшируется, с настоящим временем
  await bot.handleMessage({ key: { id: 'OLD1', remoteJid: G, participant: '777@lid', fromMe: false }, messageTimestamp: Math.floor(Date.now() / 1000) - 13 * 3600, message: { conversation: 'старое' } }, { skip: true });
  await revoke('OLD1', G);
  check('старое сообщение сохранено, время — настоящее', last().includes('«старое»') && last().includes('13 ч назад'));
  // Telegram недоступен — удалённое не теряется, доставляется повтором
  notify.send = async () => false;
  await m('NET1', { conversation: 'не потеряй меня' });
  await revoke('NET1', G);
  check('Telegram недоступен — запись остаётся', bot._msgCache.has('NET1') && bot._msgCache.get('NET1').revoked);
  notify.send = async (t) => (sent.push(t), true);
  await bot._deliverRevoked('NET1');
  check('повтор доставил удалённое', last().includes('не потеряй меня') && !bot._msgCache.has('NET1'));
  // длинный текст — частями, без обрезки
  const long = 'а'.repeat(5000) + 'КОНЕЦ';
  await m('LG1', { conversation: long });
  const n0 = sent.length;
  await revoke('LG1', G);
  check('длинное удалённое — целиком, частями', sent.length - n0 === 2 && sent.slice(n0).join('').includes('КОНЕЦ'));
  // удалили нерасшифрованное — когда телефон перешлёт, содержимое придёт
  bot._undecrypted.add('UD1');
  const u0 = sent.length;
  await revoke('UD1', G);
  check('нерасшифрованное удалённое — ждём пересылки молча', sent.length === u0 && bot._msgCache.get('UD1').awaiting);
  await m('UD1', { conversation: 'пересланное телефоном' });
  await new Promise((r) => setTimeout(r, 100));
  check('пересланное после удаления — пришло', last().includes('«пересланное телефоном»') && !bot._msgCache.has('UD1'));
  // пустая заглушка (отправлено, пока бот был выключен) → удаление тоже ждёт пересылки
  bot._markUndecrypted({ remoteJid: G, id: 'UD2', fromMe: true });
  const u1 = sent.length;
  await revoke('UD2', G);
  check('заглушка без содержимого — ждём пересылки молча', sent.length === u1 && bot._msgCache.get('UD2').awaiting);
  bot._pendingDecrypt.delete('UD2');
  // статусы: текстовый — без звука и с кнопкой «Удалить»; повтор не дублируется; удаление статуса молчит
  const stCalls = [];
  notify.send = async (t, ms, kb, silent) => (stCalls.push({ t, kb, silent }), true);
  const stMsg = { key: { remoteJid: 'status@broadcast', participant: '555@s.whatsapp.net', id: 'ST1' }, pushName: 'Петя', message: { extendedTextMessage: { text: 'мой статус' } } };
  await bot._saveStatus(stMsg);
  await bot._saveStatus(stMsg);
  check('статус сохранён без звука с кнопкой удалить', stCalls.length === 1 && stCalls[0].t.includes('📸 Статус') && stCalls[0].t.includes('мой статус') && stCalls[0].silent === true && stCalls[0].kb === notify.DELETE_KEYBOARD);
  await bot._saveStatus({ key: { remoteJid: 'status@broadcast', participant: '555@s.whatsapp.net', id: 'ST2', fromMe: true }, message: { conversation: 'мой' } });
  await bot._saveStatus({ key: { remoteJid: 'status@broadcast', participant: '555@s.whatsapp.net', id: 'ST3' }, message: { senderKeyDistributionMessage: {} } });
  await revoke('ST1', 'status@broadcast');
  check('свой статус, служебное и удаление статуса — без сообщений', stCalls.length === 1);
  notify.send = origSend;

  // кэш control.json: повторное чтение без изменений файла — тот же объект
  const a = bot.readControl();
  const b = bot.readControl();
  check('control.json кэшируется', a === b);

  bot._setReconnectFails(0);
  const d0 = bot.reconnectDelayMs();
  bot._setReconnectFails(10);
  const d10 = bot.reconnectDelayMs();
  check('первое переподключение быстрое (≤0,5 с)', d0 <= 500);
  check('при повторных сбоях пауза растёт, но не больше 5 с', d10 > d0 && d10 <= 5000);

  try {
    fs.unlinkSync(process.env.LOG_FILE);
  } catch {}
  try {
    fs.unlinkSync(process.env.MSG_CACHE_FILE);
  } catch {}
  console.log(bad ? `Ошибок: ${bad}` : 'Все проверки пройдены');
  process.exit(bad ? 1 : 0);
}

main();
