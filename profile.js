'use strict';

/**
 * Профиль отъебота. Без переменной OTBOT_PROFILE — основной (владелец): данные рядом с кодом.
 * С OTBOT_PROFILE=<имя> — гость (второй аккаунт WhatsApp): все данные в profiles/<имя>/,
 * работает только ловля «отмечаемся», в Telegram пишет только своему владельцу (profile.json: tg_user_id).
 * profile.json гостя: { name, tg_user_id, enabled, pair_phone, pair_request }
 */

const fs = require('fs');
const path = require('path');

const NAME = String(process.env.OTBOT_PROFILE || '').trim().toLowerCase();
if (NAME && !/^[a-z0-9_-]{1,32}$/.test(NAME)) throw new Error(`плохое имя профиля: ${NAME}`);

const CODE_DIR = __dirname;
const PROFILES_DIR = path.join(CODE_DIR, 'profiles');
const GUEST = !!NAME;
const DATA_DIR = GUEST ? path.join(PROFILES_DIR, NAME) : CODE_DIR;
const PROFILE_FILE = path.join(DATA_DIR, 'profile.json');

if (GUEST) fs.mkdirSync(DATA_DIR, { recursive: true });

function readProfile(dir = DATA_DIR) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'profile.json'), 'utf8').replace(/^﻿/, ''));
  } catch {
    return {};
  }
}

function writeProfile(changes) {
  const p = { ...readProfile(), ...changes };
  fs.writeFileSync(PROFILE_FILE + '.tmp', JSON.stringify(p, null, 1), 'utf8');
  fs.renameSync(PROFILE_FILE + '.tmp', PROFILE_FILE);
  return p;
}

// все гостевые профили: [{ name, dir, profile }]
async function listGuests() {
  const list = await fs.promises.readdir(PROFILES_DIR, { withFileTypes: true }).catch(() => []);
  return Promise.all(
    list
      .filter((d) => d.isDirectory() && /^[a-z0-9_-]{1,32}$/.test(d.name))
      .map(async ({ name }) => {
        const dir = path.join(PROFILES_DIR, name);
        return { name, dir, profile: (await readJsonAsync(path.join(dir, 'profile.json'))) || {} };
      })
  );
}
// файл JSON без ожидания диска; null — нет или битый
async function readJsonAsync(file) {
  try {
    return JSON.parse((await fs.promises.readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

module.exports = { NAME, GUEST, CODE_DIR, DATA_DIR, PROFILES_DIR, readProfile, writeProfile, listGuests, readJsonAsync };
