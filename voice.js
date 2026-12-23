// Голосовые WhatsApp (Opus в гибридном режиме) плеер Telegram играет с заиканием и громкими щелчками.
// Перекодируем через ffmpeg: декодер libopus читает их чисто, на выходе — обычный Opus, который
// Telegram играет нормально. Нет ffmpeg или ошибка — null: отправляем исходный файл, как раньше.
const fs = require('fs');
const proc = require('./proc');

const CANDIDATES = [process.env.FFMPEG].filter(Boolean);
const size = (p) => fs.promises.stat(p).then((s) => s.size, () => 0);
async function ffmpegPath() {
  for (const p of CANDIDATES) if (await size(p)) return p;
  return null;
}

// → путь к перекодированному файлу (удалить после отправки) или null
async function fixVoice(file, timeoutMs = 30000) {
  const ff = await ffmpegPath();
  if (!ff) return null;
  const out = file.replace(/(\.\w+)?$/, '.tg.ogg');
  const args = ['-hide_banner', '-v', 'error', '-y', '-c:a', 'libopus', '-i', file, '-c:a', 'libopus', '-b:a', '32k', '-ar', '48000', '-ac', '1', '-application', 'voip', out];
  const { code } = await proc.run(ff, args, { timeout: timeoutMs });
  if (code === 0 && (await size(out)) > 0) return out;
  fs.unlink(out, () => {});
  return null;
}

module.exports = { fixVoice, ffmpegPath };
