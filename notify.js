'use strict';

/**
 * Отправка уведомлений в Telegram тем же ботом, что и PcBot.
 * Настройки берутся из общего ../config.json:
 *   token                 — токен бота
 *   notify_chat_id        — куда слать (необязательно)
 *   allowed_user_ids[0]   — используется, если notify_chat_id не задан
 * Без токена или получателя уведомления просто выключены, бот работает как раньше.
 */

const fs = require('fs');
const path = require('path');
const https = require('https');

const FILE = process.env.NOTIFY_CONFIG_FILE || path.join(__dirname, '..', 'config.json'); // тесты подменяют
const profile = require('./profile');

// Получатель. Гость (второй аккаунт) пишет ТОЛЬКО своему владельцу из profile.json, без запасных
// вариантов: уведомления гостя никогда не уходят владельцу ПК, и наоборот.
function loadConfig() {
  try {
    const c = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    const chatId = profile.GUEST
      ? profile.readProfile().tg_user_id
      : c.notify_chat_id || (Array.isArray(c.allowed_user_ids) ? c.allowed_user_ids[0] : null);
    if (c && c.token && chatId) return { token: String(c.token).trim(), chatId: String(chatId) };
  } catch {
    /* файла нет или он повреждён */
  }
  return null;
}

const cfg = loadConfig();

// Гость: всё, что отъебот прислал ему в Telegram, пишем в общий chat_log.jsonl PcBot (смотреть: chat_view.py),
// как bot.py пишет свои ответы. Владельцу ПК журнал не ведём (bot.py тоже пропускает владельцев).
const CHAT_LOG = process.env.CHAT_LOG_FILE || path.join(path.dirname(FILE), 'chat_log.jsonl');
function logOut(kind, text) {
  if (!profile.GUEST || !cfg) return;
  const d = new Date();
  const p2 = (n) => String(n).padStart(2, '0');
  const t = `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
  const rec = { t, chat: Number(cfg.chatId) || cfg.chatId, dir: 'out', name: '', role: '', kind, text: String(text || '').slice(0, 4000), media: [] };
  fs.appendFile(CHAT_LOG, JSON.stringify(rec) + '\n', () => {}); // фоном: журнал не главное
}

function enabled() {
  return !!cfg;
}

// Без точки в конце строк (как в PcBot); «...» и «…» не трогаем.
function noTrailingDots(text) {
  return String(text).replace(/(?<![.\d])\.[ \t]*$/gm, '');
}

// Одна попытка. Никогда не бросает ошибку: false — не доставлено, иначе id сообщения
// (или true, если id не удалось прочитать).
// silent — без звука уведомления в Telegram (подсказки «Похоже на вызов?»)
function send(text, timeoutMs = 8000, markup = null, silent = false) {
  return logged('сообщение бота', noTrailingDots(text).slice(0, 3500), call('sendMessage', { text: noTrailingDots(text).slice(0, 3500), ...(markup ? { reply_markup: markup } : {}), ...(silent ? { disable_notification: true } : {}) }, timeoutMs));
}

// Заменить текст уже отправленного сообщения и убрать кнопки под ним.
function edit(messageId, text, timeoutMs = 8000) {
  if (typeof messageId !== 'number') return Promise.resolve(false);
  return logged('бот изменил сообщение', noTrailingDots(text).slice(0, 3500), call('editMessageText', { message_id: messageId, text: noTrailingDots(text).slice(0, 3500), reply_markup: { inline_keyboard: [] } }, timeoutMs));
}

// После успешной отправки — строка в журнал переписки гостя.
async function logged(kind, text, promise) {
  const r = await promise;
  if (r) logOut(kind, text);
  return r;
}

function call(method, fields, timeoutMs) {
  return new Promise((resolve) => {
    if (!cfg) return resolve(false);
    const body = JSON.stringify({ chat_id: cfg.chatId, ...fields });
    const req = https.request(
      {
        hostname: 'api.telegram.org',
        path: `/bot${cfg.token}/${method}`,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
        timeout: timeoutMs,
      },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (d) => (data += d));
        res.on('end', () => {
          if (res.statusCode !== 200) return resolve(false);
          try {
            const id = JSON.parse(data).result.message_id;
            resolve(typeof id === 'number' ? id : true);
          } catch {
            resolve(true);
          }
        });
      }
    );
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
    req.on('error', () => resolve(false));
    req.end(body);
  });
}

// Отправить файл (фото/видео/голосовое…): method — sendPhoto, sendVideo, sendVoice, sendAudio,
// sendAnimation или sendDocument; field — имя поля файла (photo, video, voice…). Не бросает ошибку.
async function sendFile(method, field, filePath, caption = '', timeoutMs = 120000, fileName = '', markup = null, silent = false) {
  const what = { sendPhoto: 'фото', sendVideo: 'видео', sendVoice: 'голосовое', sendAudio: 'аудио', sendAnimation: 'гифка', sendDocument: 'файл' }[method] || 'файл';
  const data = cfg && (await fs.promises.readFile(filePath).catch(() => null)); // до 50 МБ — фоном
  return logged(what + ' от бота', noTrailingDots(caption) || `[${what}]`, new Promise((resolve) => {
    if (!data) return resolve(false);
    const boundary = '----otbot' + Date.now().toString(16);
    const part = (name, value) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
    const head = Buffer.from(
      part('chat_id', cfg.chatId) +
        (caption ? part('caption', noTrailingDots(caption).slice(0, 1000)) : '') +
        (markup ? part('reply_markup', JSON.stringify(markup)) : '') +
        (silent ? part('disable_notification', 'true') : '') +
        `--${boundary}\r\nContent-Disposition: form-data; name="${field}"; filename="${String(fileName || path.basename(filePath)).replace(/["\r\n]/g, '_')}"\r\nContent-Type: application/octet-stream\r\n\r\n`
    );
    const body = Buffer.concat([head, data, Buffer.from(`\r\n--${boundary}--\r\n`)]);
    const req = https.request(
      {
        hostname: 'api.telegram.org',
        path: `/bot${cfg.token}/${method}`,
        method: 'POST',
        headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}`, 'Content-Length': body.length },
        timeout: timeoutMs,
      },
      (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode === 200));
      }
    );
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
    req.on('error', () => resolve(false));
    req.end(body);
  }));
}

// Несколько попыток с паузой: сразу после включения ПК сеть может появиться не сразу.
async function sendRetry(text, tries = 6, pauseMs = 10000) {
  for (let i = 0; i < tries; i++) {
    if (await send(text)) return true;
    if (i < tries - 1) await new Promise((r) => setTimeout(r, pauseMs));
  }
  return false;
}

// Кнопка под сообщением «Обнаружен вызов на СЦ»: нажатие обрабатывает PcBot (bot.py, alarm_callback)
// кнопка «🗑» под сообщением: PcBot удаляет его из чата (callback delmsg, см. img_gen.DELETE_DATA)
const DELETE_KEYBOARD = { inline_keyboard: [[{ text: '🗑 Удалить', callback_data: 'delmsg' }]] };
const ALARM_KEYBOARD = { inline_keyboard: [[{ text: '🔕 Выключить будильник', callback_data: 'alarm:stop' }]] };

module.exports = { enabled, send, edit, sendFile, sendRetry, noTrailingDots, ALARM_KEYBOARD, DELETE_KEYBOARD, _chatId: () => cfg && cfg.chatId };
