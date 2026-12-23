'use strict';

// Ключи шифрования WhatsApp (папка auth): в памяти, на диск — фоном.
// Baileys при расшифровке каждого сообщения сначала дожидается записи обновлённых ключей на диск
// и только потом отдаёт сообщение боту. Если диск завис под нагрузкой, ждал бы и лайк.
// Здесь запись возвращается сразу, а файлы пишутся следом (обычно через миллисекунды).
// Чтение — из памяти. При запуске preload() поднимает туда все ключи людей и групп: иначе первое
// сообщение каждого человека ждало бы диск перед самым лайком.

// всё, что нужно, чтобы расшифровать сообщение и отправить лайк; секретов сообщений тысячи, и для этого они не нужны
const PRELOAD = ['session', 'sender-key', 'sender-key-memory', 'identity-key', 'lid-mapping', 'device-list', 'tctoken', 'pre-key', 'app-state-sync-key', 'app-state-sync-version'];

function makeWriteBehindKeys(store, log = () => {}) {
  const mem = new Map(); // "тип\0id" → значение (null — нет / удалено)
  let dirty = {}; // тип → { id: значение }
  let flushing = null;
  let failures = 0;
  const k = (type, id) => `${type}\0${id}`;
  const full = new Set(); // типы, поднятые с диска целиком: нет в памяти — значит, нет вообще
  const MAX = 50000; // секреты сообщений копятся с каждым сообщением: старые вытесняем (они есть на диске)
  function remember(key, v) {
    mem.delete(key);
    mem.set(key, v);
    if (mem.size > MAX) {
      for (const old of mem.keys()) {
        const [type, id] = old.split('\0');
        if (!full.has(type) && !(dirty[type] && id in dirty[type])) mem.delete(old);
        if (mem.size <= MAX * 0.9) break;
      }
    }
  }

  async function get(type, ids) {
    const out = {};
    const miss = [];
    for (const id of ids) {
      const key = k(type, id);
      if (mem.has(key)) {
        const v = mem.get(key);
        if (v !== null && v !== undefined) out[id] = v;
      } else if (!full.has(type)) miss.push(id);
    }
    if (miss.length) {
      const got = await store.get(type, miss);
      for (const id of miss) {
        const key = k(type, id);
        if (!mem.has(key)) remember(key, got[id] ?? null); // пока читали, могли записать новее
        const v = mem.get(key);
        if (v !== null && v !== undefined) out[id] = v;
      }
    }
    return out;
  }

  async function preload(types = PRELOAD) {
    await Promise.all(types.map(async (type) => {
      try {
        const ids = [];
        for await (const id of store.listIds(type)) ids.push(id);
        await get(type, ids);
        full.add(type);
      } catch (e) {
        log(`· ключи «${type}» не подняты в память заранее: ${(e && e.message) || e}`); // будут читаться по одному, как раньше
      }
    }));
  }

  let stopped = false;
  function set(data) {
    if (stopped) return Promise.resolve(); // сессию удалили — на диск больше ничего
    for (const type in data) {
      for (const id in data[type]) {
        const v = data[type][id] ?? null;
        remember(k(type, id), v);
        (dirty[type] = dirty[type] || {})[id] = v;
      }
    }
    if (!flushing) flushing = flushLoop();
    return Promise.resolve();
  }

  async function flushLoop() {
    try {
      while (Object.keys(dirty).length) {
        const batch = dirty;
        dirty = {};
        try {
          await store.set(batch);
          failures = 0;
        } catch (e) {
          // не записалось — вернуть в очередь (если не перезаписали новым) и повторить чуть позже
          for (const type in batch) for (const id in batch[type]) if (!(dirty[type] && id in dirty[type])) (dirty[type] = dirty[type] || {})[id] = batch[type][id];
          if (++failures === 1 || failures % 20 === 0) log(`⚠ Ключи WhatsApp не записались на диск (${failures}): ${(e && e.message) || e}`);
          await new Promise((r) => setTimeout(r, 1000));
        }
      }
    } finally {
      flushing = null;
    }
  }

  // Дождаться, пока всё записанное в память окажется на диске (перед переподключением и выходом).
  async function flush() {
    while (flushing || Object.keys(dirty).length) await (flushing || (flushing = flushLoop()));
  }

  function stop() {
    stopped = true;
    dirty = {};
  }

  return { ...store, get, set, preload, flush, stop, pending: () => Object.keys(dirty).length > 0 || !!flushing };
}

module.exports = { makeWriteBehindKeys };
