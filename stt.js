// Расшифровка голосовых в текст через облачный Whisper (по умолчанию Groq; подходит и OpenAI).
// Настройки — whatsapp/stt.json (в git не попадает):
//   { "api_key": "gsk_…" }                                   — Groq, whisper-large-v3-turbo
//   { "api_key": "sk-…", "url": "https://api.openai.com/v1/audio/transcriptions", "model": "whisper-1" }
// Нет файла или ключа — расшифровки нет, всё остальное работает как раньше.
const fs = require('fs');
const path = require('path');
const https = require('https');
const fscache = require('./fscache');

const CONFIG_FILE = process.env.STT_CONFIG_FILE || path.join(__dirname, 'stt.json');
const DEFAULT_URL = 'https://api.groq.com/openai/v1/audio/transcriptions';
const DEFAULT_MODEL = 'whisper-large-v3-turbo';

function loadConfig() {
  try {
    const c = JSON.parse(fscache.readText(CONFIG_FILE));
    return c && String(c.api_key || '').trim() ? c : null;
  } catch {
    return null;
  }
}

const enabled = () => !!loadConfig();

// → { text } или { error }; не бросает
async function transcribe(filePath, timeoutMs = 60000) {
  const data = await fs.promises.readFile(filePath).catch(() => null);
  return new Promise((resolve) => {
    const cfg = loadConfig();
    if (!cfg) return resolve({ error: 'нет ключа (whatsapp/stt.json)' });
    if (!data) return resolve({ error: 'файл не прочитался' });
    const url = new URL(cfg.url || DEFAULT_URL);
    const boundary = '----otbotstt' + Date.now().toString(16);
    const part = (name, value) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
    const head = Buffer.from(
      part('model', cfg.model || DEFAULT_MODEL) +
        part('language', cfg.language || 'ru') +
        part('response_format', 'json') +
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="voice${path.extname(filePath) || '.ogg'}"\r\nContent-Type: application/octet-stream\r\n\r\n`
    );
    const body = Buffer.concat([head, data, Buffer.from(`\r\n--${boundary}--\r\n`)]);
    const req = https.request(
      {
        hostname: url.hostname,
        path: url.pathname + url.search,
        method: 'POST',
        headers: { Authorization: `Bearer ${String(cfg.api_key).trim()}`, 'Content-Type': `multipart/form-data; boundary=${boundary}`, 'Content-Length': body.length },
        timeout: timeoutMs,
      },
      (res) => {
        let out = '';
        res.setEncoding('utf8');
        res.on('data', (d) => (out += d));
        res.on('end', () => {
          if (res.statusCode !== 200) return resolve({ error: `сервис ответил ${res.statusCode}` });
          try {
            resolve({ text: String(JSON.parse(out).text || '').trim() });
          } catch {
            resolve({ error: 'непонятный ответ сервиса' });
          }
        });
      }
    );
    req.on('timeout', () => {
      req.destroy();
      resolve({ error: 'сервис не ответил вовремя' });
    });
    req.on('error', (e) => resolve({ error: `нет связи с сервисом (${e.code || e.message})` }));
    req.end(body);
  });
}

module.exports = { enabled, transcribe, CONFIG_FILE };
