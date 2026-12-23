'use strict';

/**
 * «Будильник»: когда в выбранном чате появляется нужная фраза (например «выезжаем на сц»),
 * бот шлёт на телефон срочное уведомление через ntfy (https://ntfy.sh).
 *
 * Настройки — alarm.json рядом с ботом:
 *   topic       — секретное имя темы; то же самое вписывается в приложении ntfy на телефоне
 *   smart       — умный детектор вызова по смыслу (trigger.js, по умолчанию включён)
 *   phrases     — дополнительные точные фразы-триггеры (регистр, ё/е и лишние пробелы не важны)
 *   include_text — true: на телефон уходит и текст сообщения (по умолчанию только тип вызова и чат)
 *   groups      — рабочие группы: { "номер группы@g.us": "постоянное имя" }. Группа узнаётся только по
 *                 номеру: переименуют — бот следит за ней дальше, другая группа с таким же названием
 *                 не подходит. По постоянному имени работают alternate_chats, checkin_once_chats,
 *                 test_chats и журнал вызовов.
 *   test_chats  — тестовые группы: вызовы и отметки ловятся, но в календарь не пишутся
 *   chats       — имена или номера чатов (подстрока); ["*"] = любые чаты; пусто = нигде.
 *                 Если заданы groups — только для личных чатов
 *   reaction_delay_ms — через сколько мс ставить 👍 на сообщение-триггер (0 = сразу)
 *   include_own — true: срабатывать и на ваши собственные сообщения (для проверки)
 *   waves       — сколько волн звонка (по умолчанию 3)
 *   ring_s      — сколько секунд звенит одна волна, потом бот сам снимает уведомление (60)
 *   pause_s     — пауза между волнами, секунд (180)
 *   server      — адрес ntfy (по умолчанию https://ntfy.sh, можно свой сервер)
 *   remote_stop — true, если на телефоне настроена тема <topic>-stop (подписка с «настойчивым»
 *                 звонком и звуком «Нет»): тогда бот сам глушит звонок по окончании волны,
 *                 по «Встал» и по кнопке в Telegram. Без неё звук глушит только нажатие
 *                 на уведомление (так устроен ntfy), и бот уведомление не убирает.
 *   alternate_chats — чаты, где будильник будит «через раз»: вызов будит, следующий пропускается,
 *                 следующий снова будит (очередь в alarm_turns.json, правится кнопками в Telegram)
 *   same_call_min — сообщения о вызове в одном чате в пределах стольких минут — один и тот же
 *                 вызов («граница пройдена», потом «выезжаем»): очередь сдвигается один раз (по умолчанию 120)
 *   checkin_off_chats — чаты, где «отмечаемся» не ловим совсем; вызовы и будильник там работают
 *   checkin_once_chats — чаты, где лайк ставится только на первое «отмечаемся»: следующие
 *                 («@все активнее отмечаемся») в течение checkin_once_min минут (по умолчанию 120) пропускаются
 *   quiet_after_ack_min — после «Встал» / «Выключить» столько минут (по умолчанию 120) новые
 *                 сообщения о вызове в том же чате не звонят, а только приходят в Telegram
 *   backup_server — запасной сервер ntfy (например https://ntfy.example.org): если основной не принял
 *                 волну, она уходит туда (на телефоне нужна такая же подписка на этом сервере)
 *   wake_before_min — если во вызове есть время («быть на СЦ в 9.00»), будить за столько минут
 *                 до него (по умолчанию 120); если времени нет или его мало — будить сразу
 * Сигнал идёт волнами: уведомление звенит ring_s секунд и снимается, через pause_s — следующая.
 * Нажатие на уведомление глушит только текущую волну (защита от «смахнул во сне»).
 * Остановить всё: кнопка «✅ Встал» в уведомлении ntfy или «🔕 Выключить будильник» в Telegram.
 * После последней волны без подтверждения — сообщение в Telegram.
 * Пока владелец на работе (смена открыта в «📊 Работа»), вызовы не звонят и лайк на них не ставится — только Telegram.
 * Включение — через control.json (кнопка в Telegram: Настройки отъебота).
 */

const fs = require('fs');
const trigger = require('./trigger');
const notify = require('./notify');
const path = require('path');
const https = require('https');
const http = require('http');
const { URL } = require('url');

const ALARM_FILE = path.join(__dirname, 'alarm.json');
const profile = require('./profile');
const fscache = require('./fscache');
const DATA = profile.DATA_DIR; // у второго аккаунта (гостя) — своя папка profiles/<имя>
const CONTROL_FILE = path.join(DATA, 'control.json');
const STATE_FILE = path.join(DATA, 'alarm_state.json'); // PcBot по нему знает, что идёт сигнал
const SCHEDULE_FILE = path.join(DATA, 'alarm_schedule.json'); // отложенные будильники
const TURNS_FILE = path.join(DATA, 'alarm_turns.json'); // очередь «через раз» по чатам
const JOURNAL_FILE = path.join(DATA, 'alarm_journal.json'); // журнал вызовов (последние 50)
const META_FILE = path.join(DATA, 'alarm_meta.json'); // когда был тест будильника, напоминание
const MISSED_FILE = path.join(DATA, 'alarm_missed.txt'); // «Это вызов» по кнопке — для доработки детектора
const QUIET_FILE = path.join(DATA, 'alarm_quiet.json'); // чат → до какого времени не звонить (после «Встал»)
const CHECKIN_FILE = process.env.CHECKIN_FILE || path.join(DATA, 'checkin_window.json'); // время первого «отмечаемся» по чатам

let cache = { mtime: 0, cfg: null };

function norm(s) {
  return String(s || '').toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ').trim();
}

function loadConfig() {
  try {
    const text = fscache.readText(ALARM_FILE); // из памяти: лайк и будильник не ждут диск
    if (text === null) return null;
    if (text !== cache.mtime) {
      const raw = JSON.parse(text);
      cache = {
        mtime: text,
        cfg: {
          topic: String(raw.topic || '').trim(),
          server: String(raw.server || 'https://ntfy.sh').replace(/\/+$/, ''),
          phrases: (raw.phrases || []).map(norm).filter(Boolean),
          smart: raw.smart !== false, // умный детектор вызова (trigger.js)
          includeText: raw.include_text === true, // слать на телефон и текст сообщения (по умолчанию только тип и чат)
          chats: (raw.chats || []).map(norm).filter(Boolean),
          groups: raw.groups && Object.keys(raw.groups).length ? raw.groups : null, // номер группы → постоянное имя
          testChats: (raw.test_chats || []).map(norm).filter(Boolean),
          alternateChats: (raw.alternate_chats || []).map(norm).filter(Boolean),
          checkinOffChats: (raw.checkin_off_chats || []).map(norm).filter(Boolean),
          checkinOnceChats: (raw.checkin_once_chats || []).map(norm).filter(Boolean),
          watchChats: (raw.watch_chats || []).map(norm).filter(Boolean), // любое сообщение → короткое уведомление в Telegram
          healthcheckUrl: String(raw.healthcheck_url || '').trim(), // внешний сторож (healthchecks.io), пусто — выкл
          boostMin: Number.isFinite(Number(raw.boost_min)) ? Number(raw.boost_min) : 15, // режим ускорения после сигнала, мин (0 — только прогрев)
          boostPause: Array.isArray(raw.boost_pause) ? raw.boost_pause : [], // программы на паузу в режиме ускорения
          checkinOnceMin: Math.max(0, Math.min(720, raw.checkin_once_min === undefined ? 120 : Number(raw.checkin_once_min) || 0)),
          quietAfterAckMin: Math.max(0, Math.min(720, raw.quiet_after_ack_min === undefined ? 120 : Number(raw.quiet_after_ack_min) || 0)),
          sameCallMin: Math.max(0, Math.min(720, raw.same_call_min === undefined ? 120 : Number(raw.same_call_min) || 0)),
          waves: Math.max(1, Math.min(10, Number(raw.waves) || 3)),
          ringS: Math.max(10, Math.min(600, Number(raw.ring_s) || 60)),
          pauseS: Math.max(10, Math.min(3600, Number(raw.pause_s) || 180)),
          wakeBeforeMin: Math.max(0, Math.min(600, raw.wake_before_min === undefined ? 120 : Number(raw.wake_before_min) || 0)),
          includeOwn: raw.include_own === true,
          remoteStop: raw.remote_stop === true,
          backupServer: String(raw.backup_server || '').trim().replace(/\/+$/, ''), // запасной ntfy, если основной не отвечает
          reactionDelayMs: Math.max(0, Math.min(60000, Number(raw.reaction_delay_ms) || 0)),
        },
      };
    }
    // второй аккаунт (гость) звонит в свою тему ntfy (profile.json: ntfy_topic); нет темы — будильника нет
    if (profile.GUEST) return { ...cache.cfg, topic: String(fscache.readJson(path.join(profile.DATA_DIR, 'profile.json'), {}).ntfy_topic || '').trim() };
    return cache.cfg;
  } catch {
    return null; // файла нет или он повреждён — будильник выключен
  }
}

// control.json пишет и PcBot: если попали на недописанный файл — берём последнее удачное чтение
let lastControl = {};
function readControl() {
  try {
    lastControl = JSON.parse(fscache.readText(CONTROL_FILE)) || {};
  } catch {
    /* файл меняется прямо сейчас */
  }
  return lastControl;
}

// Файлы состояния — в памяти, на диск фоном (fscache.js): раньше бот стоял, пока диск занят,
// а расписание будильников читается каждые 2 с. Разбираем каждый раз заново: список потом меняют на месте.
function writeJson(file, data) {
  fscache.writeText(file, JSON.stringify(data, null, 1));
}
// При запуске: всё состояние — с диска в память, чтобы первое же сообщение не ждало диск.
function warmUp() {
  for (const f of [ALARM_FILE, CONTROL_FILE, STATE_FILE, SCHEDULE_FILE, TURNS_FILE, JOURNAL_FILE, META_FILE, QUIET_FILE, CHECKIN_FILE, WORK_CALLS_FILE, WORK_STATS_FILE]) fscache.readText(f);
}
function readJson(file, def) {
  try {
    const v = JSON.parse(fscache.readText(file));
    return v && typeof v === 'object' ? v : def;
  } catch {
    return def;
  }
}

// Быстрая проверка без обращения к WhatsApp: похоже ли сообщение на вызов на работу.
// Умный детектор (trigger.js, включён по умолчанию) + точные фразы из alarm.json как запасной вариант.
// Возвращает название сработавшего правила или null.
function matchPhrase(text) {
  const cfg = loadConfig();
  if (!cfg || !cfg.topic || !(cfg.groups || cfg.chats.length)) return null;
  if (cfg.smart) {
    const rule = trigger.match(text);
    if (rule) return rule;
  }
  const t = norm(text);
  return cfg.phrases.find((p) => t.includes(p)) || null;
}

function chatAllowed(chatName, phone, jid = '') {
  const cfg = loadConfig();
  if (!cfg) return false;
  if (cfg.chats.includes('*')) return true; // '*' = любые чаты
  if (cfg.groups && jid.endsWith('@g.us')) return !!cfg.groups[jid]; // группа — только по номеру
  const searchable = norm(`${chatName} ${phone}`);
  return cfg.chats.some((c) => searchable.includes(c));
}

// Одна отправка в ntfy (JSON, чтобы русский текст не ломался в заголовках). true = принято.
// extra — дополнительные поля ntfy: sequence_id (чтобы потом снять уведомление), actions (кнопки).
function publish(cfg, title, message, priority = 5, extra = {}) {
  return new Promise((resolve) => {
    try {
      const url = new URL(cfg.server + '/');
      const body = JSON.stringify({
        topic: cfg.topic,
        title,
        message,
        priority,
        tags: ['alarm_clock', 'rotating_light'],
        ...extra,
      });
      const lib = url.protocol === 'http:' ? http : https;
      const req = lib.request(
        {
          hostname: url.hostname,
          port: url.port || undefined,
          path: url.pathname,
          method: 'POST',
          headers: { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) },
          timeout: 8000,
        },
        (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode >= 200 && res.statusCode < 300));
        }
      );
      req.on('timeout', () => req.destroy());
      req.on('error', () => resolve(false));
      req.write(body);
      req.end();
    } catch {
      resolve(false);
    }
  });
}

// Простой HTTP-запрос к ntfy. Возвращает { ok, body } и никогда не бросает ошибку.
function ntfyRequest(method, urlStr, timeoutMs = 8000) {
  return new Promise((resolve) => {
    try {
      const url = new URL(urlStr);
      const lib = url.protocol === 'http:' ? http : https;
      const req = lib.request(
        { hostname: url.hostname, port: url.port || undefined, path: url.pathname + url.search, method, timeout: timeoutMs },
        (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (d) => (body += d));
          res.on('end', () => resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, body }));
        }
      );
      req.on('timeout', () => req.destroy());
      req.on('error', () => resolve({ ok: false, body: '' }));
      req.end();
    } catch {
      resolve({ ok: false, body: '' });
    }
  });
}

// Снять уведомление с телефона: звон прекращается (ntfy: PUT /<тема>/<sequence_id>/clear).
function clearNotice(cfg, seq) {
  return ntfyRequest('PUT', `${cfg.server}/${encodeURIComponent(cfg.topic)}/${encodeURIComponent(seq)}/clear`);
}

// Заглушить звонок на телефоне. В ntfy «настойчивый» звонок (один общий плеер, поток будильника)
// останавливает только открытие уведомления/смахивание; снятие уведомления сервером звук НЕ
// глушит. Но каждое новое «настойчивое» сообщение перезапускает плеер, а если у его подписки
// звук «Нет» — плеер сбрасывается и молчит. Поэтому шлём сообщение в тему <topic>-stop,
// настроенную на телефоне именно так, и потом убираем и его, и уведомление волны.
async function silencePhone(cfg, seq) {
  if (cfg.backupServer) silencePhone({ ...cfg, server: cfg.backupServer, backupServer: '' }, null); // и запасной — в фоне
  const stopSeq = `stop-${Date.now()}`;
  const ok = await publish({ ...cfg, topic: `${cfg.topic}-stop` }, '🔕 Будильник выключен', 'Звонок остановлен', 5, {
    sequence_id: stopSeq,
    tags: ['no_bell'],
  });
  await sleep(1500);
  await clearNotice({ ...cfg, topic: `${cfg.topic}-stop` }, stopSeq);
  if (seq) await clearNotice(cfg, seq);
  return ok;
}

// Служебная тема для кнопки «✅ Встал»: телефон отправляет туда сообщение, бот его ищет.
const ackTopic = (cfg) => `${cfg.topic}-ack`;

// Слежение за «✅ Встал»: одно долгое подключение к ntfy (поток JSON) на всё время сигнала.
// Частые опросы нельзя: у ntfy.sh лимит 60 запросов с пополнением 1 раз в 5 с, и после
// пары минут опросов сервер отказывал в отправке следующей волны.
// Слежение за «Встал» на основном и запасном сервере. body() — текст нажатой кнопки («встал» / «snooze»).
function watchPhoneAck(cfg, startedAt) {
  const ws = [cfg.server, cfg.backupServer].filter(Boolean).map((server) => watchAckOn({ ...cfg, server }, startedAt));
  return {
    acked: () => ws.some((w) => w.acked()),
    body: () => (ws.find((w) => w.acked()) || { body: () => '' }).body(),
    close: () => ws.forEach((w) => w.close()),
  };
}

function watchAckOn(cfg, startedAt) {
  const since = Math.floor(startedAt / 1000);
  let acked = false;
  let ackBody = '';
  let closed = false;
  let req = null;
  let buf = '';
  const connect = () => {
    if (closed || acked) return;
    try {
      const url = new URL(`${cfg.server}/${encodeURIComponent(ackTopic(cfg))}/json?since=${since}`);
      const lib = url.protocol === 'http:' ? http : https;
      req = lib.get({ hostname: url.hostname, port: url.port || undefined, path: url.pathname + url.search }, (res) => {
        res.setEncoding('utf8');
        res.on('data', (d) => {
          buf += d;
          let i;
          while ((i = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, i);
            buf = buf.slice(i + 1);
            try {
              const m = JSON.parse(line);
              if (m.event === 'message' && m.time >= since && !acked) {
                acked = true;
                ackBody = String(m.message || '');
              }
            } catch {
              /* служебная строка */
            }
          }
        });
        res.on('end', retry);
        res.on('error', retry);
      });
      req.on('error', retry);
      // ntfy шлёт keepalive раз в ~45 с; если тишина дольше — переподключаемся
      req.setTimeout(90000, () => req.destroy());
    } catch {
      retry();
    }
  };
  let retryTimer = null;
  function retry() {
    if (closed || acked || retryTimer) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      connect();
    }, 10000); // не чаще раза в 10 с — бережём лимит запросов
  }
  connect();
  return {
    acked: () => acked,
    body: () => ackBody,
    close() {
      closed = true;
      if (retryTimer) clearTimeout(retryTimer);
      if (req) req.destroy();
    },
  };
}

let ringing = false;
let lastSeq = null;
let ringNote = ''; // «⚠ вызов, похоже, отменили» — дописывается в следующие волны
let ringingCall = null; // { callId, chatName } текущего звонка // уведомление последнего звонка (для «Встал» после его окончания)

// «Встал» вне звонка: телефон был без интернета, получил старые волны позже и звенит, а бот уже
// закончил. Слушаем тему «Встал» постоянно и в этом случае глушим телефон.
let ackForever = null;
function startAckWatcher(log) {
  const cfg = loadConfig();
  if (!cfg || !cfg.topic || ackForever) return;
  let w = watchPhoneAck(cfg, Date.now() + 1000);
  ackForever = setInterval(async () => {
    if (!w.acked()) return;
    w.close();
    w = watchPhoneAck(cfg, Date.now() + 1000);
    if (ringing) return; // во время звонка «Встал» обрабатывает сам звонок
    log('✅ «Встал» нажат уже после звонка (телефон был без интернета?) — глушу телефон');
    await silencePhone(cfg, null);
    if (lastSeq) {
      publish(cfg, '✅ Будильник выключен', 'Ты нажал «Встал»', 2, { sequence_id: lastSeq, tags: ['white_check_mark'] });
    }
  }, 1000);
  if (ackForever.unref) ackForever.unref();
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CHECK_EVERY_MS = 500; // как часто проверять кнопки остановки (только память и локальный файл)
const PUBLISH_TRIES = 3; // попыток отправить волну на телефон

// Состояние сигнала: PcBot по нему знает, что звонит, а бот после перезапуска продолжает звонок.
function writeState(active, info = {}) {
  try {
    writeJson(STATE_FILE, { ringing: active, ts: Date.now(), ...info });
  } catch {
    /* не критично */
  }
}

// Сигнал волнами. Возвращает, чем закончился: 'phone' | 'telegram' | 'timeout' | null (уже звонит).
// opts.callId — id сообщения о вызове; opts.resume = { startedAt, wave } — продолжить звонок после перезапуска
async function ring(chatName, phrase, log, text, tg = null, opts = {}) {
  const cfg = loadConfig();
  if (!cfg) return null;
  if (ringing) return null; // уже звоним по предыдущему сообщению
  ringing = true;
  const resume = opts.resume || null;
  const startedAt = resume ? resume.startedAt : Date.now();
  let sentAny = !!resume; // была ли хоть одна волна (тогда в конце заменяем уведомление тихим)
  const seq = `alarm-${startedAt}`; // одно уведомление на весь звонок: каждая волна заменяет предыдущую
  const ack = watchPhoneAck(cfg, startedAt);
  let tgId = null;
  if (tg) Promise.resolve(tg.id).then((id) => { if (typeof id === 'number') tgId = id; });
  let wave = 1;
  let stateAt = 0;
  ringNote = opts.note || '';
  ringingCall = { callId: opts.callId || null, chatName };
  const saveState = () => {
    stateAt = Date.now();
    writeState(true, { startedAt, wave, chatName, phrase, text, callId: opts.callId || null, tgId, tgText: tg ? tg.text : null });
  };

  // Чем остановлен сигнал: кнопка в Telegram (PcBot ставит alarm_stop) или «✅ Встал» на телефоне.
  const stopReason = async () => {
    const ctl = readControl();
    const cmds = ctl.alarm_cmds || {};
    if (opts.callId && cmds[`notcall:${opts.callId}`]) return 'notcall';
    if (opts.snooze && opts.callId && cmds[`snooze:${opts.callId}`] && freshCmd(cmds[`snooze:${opts.callId}`])) return 'snooze';
    if (ack.acked() && opts.snooze && ack.body() === 'snooze') return 'snooze';
    if (Number(ctl.alarm_stop || 0) >= startedAt) return 'telegram';
    if (ack.acked()) return 'phone';
    return null;
  };
  // Ждать ms, раз в CHECK_EVERY_MS проверяя кнопки. Возвращает причину остановки или null.
  const waitOrStop = async (ms) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const why = await stopReason();
      if (why) return why;
      if (Date.now() - stateAt > 30000) saveState(); // «пульс» звонка для PcBot и для продолжения после сбоя
      await sleep(Math.min(CHECK_EVERY_MS, Math.max(0, end - Date.now())));
    }
    return stopReason();
  };
  const finish = (why) => {
    const ackSec = Math.round((Date.now() - startedAt) / 1000);
    if (opts.test) {
      meta({ lastTestAt: Date.now() });
      if (why === 'phone') {
        log(`🔔 Тест будильника: «Встал» нажат через ${ackSec} с`);
        notify.send(`🔔 Тест будильника: звонок дошёл, «Встал» нажат через ${ackSec} с — всё работает ✅`);
      }
      return why;
    }
    if (opts.callId) {
      const res = { phone: `встал через ${ackSec} с`, telegram: 'выключен в Telegram', notcall: 'не вызов', snooze: 'отложен на 10 мин' }[why];
      if (res) journal(opts.callId, { result: res });
    }
    if (why === 'snooze') {
      const it = opts.snooze;
      log(`😴 Будильник отложен на 10 мин`);
      schedule({ ...it, wakeAt: Date.now() + 10 * 60 * 1000, target: Math.max(it.target, Date.now() + 15 * 60 * 1000), snoozed: true, tgId: null, tgText: null }, log);
      closeTg(tg, '😴 Отложен на 10 мин');
      return why;
    }
    // встал — следующие сообщения этого вызова не звонят (если это не «Это не вызов»)
    if (why === 'phone' || why === 'telegram') {
      setQuiet(chatName, Date.now() + cfg.quietAfterAckMin * 60 * 1000);
    }
    if (why === 'phone') {
      log('✅ Будильник остановлен: вы нажали «Встал» на телефоне');
      const at = hhmm(Date.now());
      closeTg(tg, `✅ Будильник отработал: ты встал (нажал «Встал» в ${at})`);
      notify.send(`✅ Будильник успешно отработал — ты встал (${at})\nВызов: ${phrase}, «${chatName}»`);
    } else if (why === 'telegram') {
      log('🔕 Будильник остановлен: вы нажали кнопку в Telegram');
    } else if (why === 'notcall') {
      log('🚫 Будильник остановлен: «Это не вызов»');
    }
    return why;
  };

  try {
    const why0 = await stopReason();
    if (why0) return finish(why0);
    const waves = opts.test ? 1 : cfg.waves;
    const ringMs = opts.test ? 20000 : cfg.ringS * 1000;
    for (let w = resume ? Math.min(Math.max(1, resume.wave), waves) : 1; w <= waves; w++) {
      wave = w;
      sentAny = true;
      saveState();
      const snippet = cfg.includeText && text ? `\n${String(text).slice(0, 160)}` : '';
      const note = ringNote ? `\n⚠ ${ringNote}` : '';
      const title = opts.test ? '🔔 Тест будильника' : `Пора! ${chatName}`;
      const body = opts.test ? 'Проверка: звонок заглушится сам через 20 с. Можно нажать «Встал»' : `Вызов: ${phrase} (чат «${chatName}»)${snippet}${note}\nВолна ${w} из ${waves}`;
      // уведомление не убираем никогда: звук ntfy глушит только нажатие на уведомление или смахивание,
      // и пока оно есть, звонок всегда можно остановить (даже если бот уже не слушает «Встал»)
      const actionsFor = (server) => [
        { action: 'http', label: '✅ Встал', url: `${server}/${ackTopic(cfg)}`, method: 'POST', body: 'встал', clear: false },
        ...(opts.snooze ? [{ action: 'http', label: '😴 10 мин', url: `${server}/${ackTopic(cfg)}`, method: 'POST', body: 'snooze', clear: false }] : []),
      ];
      let ok = false;
      let via = '';
      for (let t = 1; t <= PUBLISH_TRIES && !ok; t++) {
        if (t > 1) await sleep(5000); // ntfy мог отказать по лимиту — даём ему пополниться
        ok = await publish(cfg, title, body, 5, { sequence_id: seq, actions: actionsFor(cfg.server) });
      }
      if (!ok && cfg.backupServer) {
        ok = await publish({ ...cfg, server: cfg.backupServer }, title, body, 5, { sequence_id: seq, actions: actionsFor(cfg.backupServer) });
        if (ok) via = ' через ЗАПАСНОЙ сервер';
      }
      log(`⏰ Будильник: волна ${w}/${waves} ${ok ? `отправлена на телефон${via}` : `НЕ отправлена за ${PUBLISH_TRIES} попытки (нет связи с ntfy)`}`);
      if (!ok) notify.send(`🚨 Будильник: волна ${w} не дошла до телефона (ntfy не отвечает)!\nВызов: ${phrase}, «${chatName}» — проверь чат сам`);

      const why = await waitOrStop(ringMs);
      if (cfg.remoteStop) await silencePhone(cfg, null); // глушим звонок этой волны; уведомление остаётся
      if (why) return finish(why);
      if (w < waves) {
        log(`⏰ Будильник: волна ${w} ${cfg.remoteStop ? `заглушена через ${cfg.ringS} с` : `— прошло ${cfg.ringS} с (звук глушит только нажатие на уведомление)`}, следующая через ${Math.round(cfg.pauseS / 60 * 10) / 10} мин`);
        const whyPause = await waitOrStop(cfg.pauseS * 1000);
        if (whyPause) return finish(whyPause);
      }
    }
    if (opts.test) {
      meta({ lastTestAt: Date.now() });
      log('🔔 Тест будильника: звонок 20 с, заглушён ботом');
      notify.send('🔔 Тест будильника: звонок шёл 20 с, потом бот его заглушил.\nЗвук на телефоне остановился сам?', 8000, {
        inline_keyboard: [[
          { text: '✅ Да, остановился', callback_data: 'alarm:testok' },
          { text: '❌ Нет, звенел дальше', callback_data: 'alarm:testbad' },
        ]],
      });
      return 'timeout';
    }
    if (opts.callId) journal(opts.callId, { result: '«Встал» не нажат' });
    log(`⚠ Будильник: отзвонил ${cfg.waves} волны, подтверждения «Встал» нет`);
    closeTg(tg, `⚠ Будильник отзвонил ${cfg.waves} волны, «Встал» не нажат`);
    notify.send(`⚠ Будильник отзвонил ${cfg.waves} волны, но ты не нажал «Встал»\nВызов: ${phrase}, «${chatName}»`);
    return 'timeout';
  } finally {
    ack.close();
    ringing = false;
    ringingCall = null;
    writeState(false);
    if (sentAny) lastSeq = seq;
    // уведомление волны заменяем тихим (то же sequence_id): если телефон был без интернета и получит
    // старые волны позже, внизу останется уведомление, нажатием на которое звук глушится
    if (sentAny && !opts.test) await publish(cfg, '⏰ Будильник окончен', `Вызов: ${phrase} (чат «${chatName}»)\nЕсли звенит — нажми на это уведомление или «Встал»`, 2, {
      sequence_id: seq,
      tags: ['alarm_clock'],
      actions: [{ action: 'http', label: '✅ Встал', url: `${cfg.server}/${ackTopic(cfg)}`, method: 'POST', body: 'встал', clear: false }],
    });
  }
}

// ---------- «уже встал»: не звонить повторно по тому же вызову ----------
function loadQuiet() {
  return readJson(QUIET_FILE, {});
}
function setQuiet(chatName, untilMs) {
  const q = loadQuiet();
  const key = norm(chatName);
  if (untilMs > Date.now()) q[key] = untilMs;
  else delete q[key];
  writeJson(QUIET_FILE, q);
}
// Владелец сейчас на работе? Смены ведёт PcBot (work_stats.json): приход и уход шлёт телефон, или нажата кнопка
// «Вышел из дома». Уход мог не дойти, поэтому верим смене не дольше 12 ч и только пока телефон не вернулся домой:
// проспать вызов хуже, чем лишний раз услышать звонок.
const WORK_STATS_FILE = process.env.WORK_STATS_FILE || path.join(__dirname, '..', 'work_stats.json');
const AT_WORK_MAX_MS = 12 * 60 * 60 * 1000;
function atWork() {
  if (profile.GUEST) return false;
  const st = fscache.readJson(WORK_STATS_FILE, {}) || {};
  const t = (st.trips || []).slice(-1)[0];
  const since = t && !t.work && (t.in || t.home);
  return !!since && Date.now() - since < AT_WORK_MAX_MS && !(((st.phone || {}).back || 0) > since);
}

// Кнопки под вызовом, на который не звоним
function silentKeyboard(id) {
  return {
    inline_keyboard: [
      [{ text: '⏰ Всё равно разбудить', callback_data: `alarm:ringnow:${id}`.slice(0, 64) }],
      [{ text: '❌ Это не вызов', callback_data: `alarm:notcall:${id}`.slice(0, 64) }],
    ],
  };
}

function quietUntil(chatName) {
  const until = Number(loadQuiet()[norm(chatName)]) || 0;
  return until > Date.now() ? until : 0;
}

// ---------- отложенный будильник: «быть на СЦ в 9.00» → будить в 7:00 ----------

const MAX_AHEAD_MS = 20 * 60 * 60 * 1000; // время дальше 20 ч от сообщения не верим
const hhmm = (ms) => new Date(ms).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });

// Ближайший момент из времени во вызове, считая от baseMs (время сообщения). null — времени нет.
// «в 9.00» в 04:14 → сегодня 9:00; в 22:00 → завтра 9:00.
function callTarget(text, baseMs) {
  const times = trigger.extractTimes(text);
  let best = null;
  for (const { h, m, day, relMin } of times) {
    let ms;
    if (relMin) {
      ms = baseMs + relMin * 60 * 1000; // «через час»
    } else {
      const d = new Date(baseMs);
      d.setHours(h, m, 0, 0);
      if (day !== undefined) {
        // «завтра в 9», написанное после полуночи (до 5 утра), — это про наступающее утро
        const add = day === 1 && new Date(baseMs).getHours() < 5 ? 0 : day;
        d.setDate(d.getDate() + add);
        if (d.getTime() <= baseMs - 5 * 60 * 1000) d.setDate(d.getDate() + 1);
      } else if (d.getTime() <= baseMs - 5 * 60 * 1000) {
        d.setDate(d.getDate() + 1);
      }
      ms = d.getTime();
      if (ms - baseMs > (day !== undefined ? 2 * MAX_AHEAD_MS + 8 * 3600e3 : MAX_AHEAD_MS)) continue;
    }
    if (best === null || ms < best) best = ms;
  }
  return best;
}

function wakeBeforeMs() {
  const cfg = loadConfig();
  return (cfg ? cfg.wakeBeforeMin : 120) * 60 * 1000;
}

function loadSchedule() {
  const list = readJson(SCHEDULE_FILE, []);
  return Array.isArray(list) ? list : [];
}

// ---------- запасной будильник на сервере ntfy ----------
// Вместе с будильником на wakeAt на сервер ntfy кладётся отложенное сообщение на wakeAt + 2 мин
// (ntfy доставит его сам, даже если ПК выключен). Будильник сработал, убран или перенесён —
// запасной снимается или переставляется. Одно сообщение: без бота «настойчивый» звонок ntfy
// звенит, пока не нажмёшь на уведомление.
const BACKUP_AFTER_MS = 2 * 60 * 1000;
let backupLog = () => {};
const backupSeq = (id) => `bk-${String(id).replace(/[^\w-]/g, '').slice(0, 50)}`;

async function placeBackup(cfg, it, at) {
  const body = `Вызов: ${it.phrase} (чат «${it.chatName}»)\nЗапасной будильник: бот не ответил вовремя — ПК выключен или без интернета`;
  let ok = false;
  for (let t = 1; t <= 2 && !ok; t++) {
    if (t > 1) await sleep(10000);
    ok = await publish(cfg, `Пора! ${it.chatName}`, body, 5, { sequence_id: backupSeq(it.id), delay: String(Math.floor(at / 1000)) });
  }
  backupLog(ok ? `· запасной будильник на ${hhmm(at)} ждёт на сервере ntfy` : `⚠ запасной будильник на ${hhmm(at)} НЕ поставлен (ntfy не ответил)`);
  return ok;
}

async function cancelBackup(cfg, it) {
  const url = `${cfg.server}/${encodeURIComponent(cfg.topic)}/${encodeURIComponent(backupSeq(it.id))}`;
  let r = await ntfyRequest('DELETE', url);
  if (!r.ok) {
    await sleep(10000);
    r = await ntfyRequest('DELETE', url);
  }
  backupLog(r.ok ? `· запасной будильник ${hhmm(it.backupAt)} снят` : `⚠ запасной будильник ${hhmm(it.backupAt)} снять НЕ удалось — может прозвонить`);
  return r.ok;
}

// привести запасные будильники на сервере к новому списку; помечает в list поле backupAt
function syncBackups(prevList, list, cfg = loadConfig()) {
  if (!cfg || !cfg.server || !cfg.topic) return [];
  const jobs = [];
  const ids = new Set(list.map((x) => x.id));
  for (const p of prevList) if (p.backupAt && !ids.has(p.id)) jobs.push(cancelBackup(cfg, p));
  for (const it of list) {
    const at = it.wakeAt + BACKUP_AFTER_MS;
    if (it.backupAt === at) continue;
    it.backupAt = at;
    jobs.push(placeBackup(cfg, it, at));
  }
  return jobs;
}

function saveSchedule(list) {
  try {
    syncBackups(loadSchedule(), list);
  } catch {}
  writeJson(SCHEDULE_FILE, list);
}

// Поставить будильник на wakeAt. Тот же вызов (id) или будильник в пределах 10 минут не дублируем.
// Возвращает true, если поставлен новый.
function schedule(item, log) {
  let list = loadSchedule();
  const cfg = loadConfig();
  // новое время в том же чате в пределах окна вызова («не в 9, а в 8», правка сообщения) —
  // заменяет прежний будильник, а не добавляет второй
  const winMs = ((cfg && cfg.sameCallMin) || 120) * 60 * 1000;
  const prev = list.find((x) => x.id === item.id || (norm(x.chatName) === norm(item.chatName) && Math.abs((item.createdAt || Date.now()) - (x.createdAt || 0)) < winMs));
  if (prev) {
    if (Math.abs(prev.wakeAt - item.wakeAt) < 60 * 1000 && prev.target === item.target) {
      log(`📅 Будильник на ${hhmm(item.wakeAt)} уже стоит — второй не ставлю`);
      return false;
    }
    list = list.filter((x) => x !== prev);
    saveSchedule(list);
    log(`🔁 Будильник перенесён: ${hhmm(prev.wakeAt)} → ${hhmm(item.wakeAt)} (новое время вызова ${hhmm(item.target)})`);
    closeTg({ id: prev.tgId, text: prev.tgText }, `🔁 Перенесён на ${hhmm(item.wakeAt)} — пришло новое время`);
    if (prev.id !== item.id) journal(prev.id, { result: `перенесён на ${hhmm(item.wakeAt)}` });
    item = { ...item, movedFrom: prev.wakeAt };
  } else if (list.some((x) => Math.abs(x.wakeAt - item.wakeAt) < 10 * 60 * 1000)) {
    log(`📅 Будильник на ${hhmm(item.wakeAt)} уже стоит — второй не ставлю`);
    return false;
  }
  list.push(item);
  saveSchedule(list);
  log(`📅 Будильник поставлен на ${hhmm(item.wakeAt)} (вызов к ${hhmm(item.target)}, «${item.chatName}»)`);
  const kb = {
    inline_keyboard: [[
      { text: '❌ Отменить', callback_data: `alarm:cancel:${item.id}`.slice(0, 64) },
      { text: '🚫 Это не вызов', callback_data: `alarm:notcall:${item.id}`.slice(0, 64) },
    ]],
  };
  const before = Math.round((item.target - item.wakeAt) / 60000);
  const moved = item.snoozed ? '😴 Отложено на 10 мин\n' : item.movedFrom ? `🔁 Перенесён с ${hhmm(item.movedFrom)}: пришло новое время\n` : '';
  const tgText = `${moved}📅 Будильник поставлен на ${hhmm(item.wakeAt)} — за ${before % 60 ? `${before} мин` : `${before / 60} ч`} до вызова\nВызов: быть на СЦ к ${hhmm(item.target)} (написано в ${hhmm(item.createdAt || Date.now())}), «${item.chatName}»\n«${String(item.text).replace(/\s+/g, ' ').slice(0, 160)}»`;
  notify.send(tgText, 8000, kb).then((id) => {
    // id сообщения запоминаем, чтобы потом убрать кнопку «Отменить»
    if (typeof id !== 'number') return;
    const now = loadSchedule();
    const it = now.find((x) => x.id === item.id);
    if (it) {
      it.tgId = id;
      it.tgText = tgText;
      saveSchedule(now);
    }
  });
  return true;
}

// Сообщение в Telegram с кнопкой: заменить кнопку итогом. tg = { id: Promise<id>, text }
function closeTg(tg, result) {
  if (!tg) return;
  Promise.resolve(tg.id).then((id) => notify.edit(id, `${tg.text}\n\n${result}`));
}

// Сработать сейчас: сообщение в Telegram с кнопкой «Выключить» и звонок волнами.
function fire(item, log, why) {
  log(`⏰ Отложенный будильник (${why}): вызов к ${hhmm(item.target)}, «${item.chatName}»`);
  closeTg({ id: item.tgId, text: item.tgText }, `⏰ Сработал в ${hhmm(Date.now())}`);
  const quiet = quietUntil(item.chatName);
  const working = atWork();
  if (quiet || working) {
    // ты на работе или по этому чату уже встал (нажал «Встал» недавно) — не звоним
    const why = working ? 'ты на работе' : 'ты уже встал';
    log(`· Отложенный будильник: ${why} — не звоню${quiet ? ` (тишина до ${hhmm(quiet)})` : ''}`);
    quietCalls.set(item.id, { id: item.id, chatName: item.chatName, phrase: item.phrase, text: item.text, msgMs: item.createdAt || Date.now(), where: `«${item.chatName}»`, who: '', preview: String(item.text).slice(0, 160), lateMin: 0 });
    notify.send(`⏰ Будильник на ${hhmm(item.wakeAt)} — ${why}, не звоню\nВызов к ${hhmm(item.target)}, «${item.chatName}»`, 8000, {
      inline_keyboard: [[{ text: '⏰ Всё равно разбудить', callback_data: `alarm:ringnow:${item.id}`.slice(0, 64) }]],
    });
    journal(item.id, { result: `тишина: ${why}` });
    return;
  }
  const warn = item.cancelNote ? `\n⚠ ${item.cancelNote}` : '';
  const text = `⏰ Пора вставать! Быть к ${hhmm(item.target)} (${item.phrase}), «${item.chatName}»\n«${String(item.text).replace(/\s+/g, ' ').slice(0, 160)}»${warn}`;
  const kb = callKeyboard(item.id);
  kb.inline_keyboard.push([{ text: '😴 Отложить на 10 мин', callback_data: `alarm:snooze:${item.id}`.slice(0, 64) }]);
  ring(item.chatName, item.phrase, log, item.text, { id: notify.send(text, 8000, kb), text }, { callId: item.id, snooze: item, note: item.cancelNote });
}

// Кнопки под сообщением о звонке: выключить и «это не вызов» (очередь «через раз» откатится)
function callKeyboard(id) {
  return {
    inline_keyboard: [
      ...notify.ALARM_KEYBOARD.inline_keyboard,
      [{ text: '❌ Это не вызов', callback_data: `alarm:notcall:${id}`.slice(0, 64) }],
    ],
  };
}

// Продолжить звонок, прерванный перезапуском бота (сбой, перезагрузка ПК). Состояние свежее 5 мин.
function resumeRing(log) {
  const st = readJson(STATE_FILE, null);
  if (!st || !st.ringing || !st.startedAt || Date.now() - Number(st.ts || 0) > 5 * 60 * 1000) return false;
  log(`♻ Будильник прерван перезапуском бота — продолжаю с волны ${st.wave}`);
  notify.send(`♻ Бот перезапустился посреди будильника — продолжаю звонить (волна ${st.wave})\nВызов: ${st.phrase}, «${st.chatName}»`);
  const tg = st.tgId ? { id: st.tgId, text: st.tgText || '' } : null;
  ring(st.chatName, st.phrase, log, st.text, tg, { callId: st.callId, resume: { startedAt: st.startedAt, wave: st.wave } });
  return true;
}

// Раз в 2 с: кнопки из Telegram (PcBot пишет control.json: alarm_cmds) и наступившие будильники.
// Если бот был выключен в момент будильника, но время вызова ещё не прошло — будит сразу.
let schedulerTimer = null;
function startScheduler(log) {
  if (schedulerTimer) return;
  backupLog = log;
  saveSchedule(loadSchedule()); // будильникам без запасного (поставлены до запуска) — поставить его
  const tick = () => {
    const cmds = readControl().alarm_cmds || {};
    processTurnCmds(cmds, log);
    processNotCall(cmds, log);
    processLikeCmds(cmds);
    weeklyTestReminder();
    const list = loadSchedule();
    if (!list.length) return;
    const now = Date.now();
    const keep = [];
    for (const item of list) {
      const cmd = cmds[item.id];
      if (cmd === 'cancel' || cmds[`notcall:${item.id}`]) {
        log(`❌ Будильник на ${hhmm(item.wakeAt)} отменён кнопкой в Telegram`);
        closeTg({ id: item.tgId, text: item.tgText }, '🗑 Будильник убран'); // убрать кнопки у 📅-сообщения
        journal(item.id, { result: 'будильник убран' });
      } else if (now >= item.target) {
        log(`⚠ Будильник на ${hhmm(item.wakeAt)} не сработал вовремя: бот был выключен, время вызова прошло`);
        closeTg({ id: item.tgId, text: item.tgText }, '⚠ Не сработал — бот был выключен');
        notify.send(`⚠ Будильник на ${hhmm(item.wakeAt)} НЕ сработал — бот был выключен. Вызов был к ${hhmm(item.target)}, «${item.chatName}»`);
      } else if (now >= item.wakeAt && ringing) {
        keep.push(item); // сейчас звонит другой вызов — сработаем, как только он закончится
      } else if (now >= item.wakeAt) {
        fire(item, log, now - item.wakeAt > 60000 ? 'с опозданием: бот был выключен' : 'по времени');
      } else {
        keep.push(item);
      }
    }
    if (keep.length !== list.length) saveSchedule(keep);
  };
  schedulerTimer = setInterval(tick, 2000);
  if (schedulerTimer.unref) schedulerTimer.unref();
  resumeRing(log);
  startAckWatcher(log);
  tick();
}

// ---------- что делать с вызовом: будить сейчас, поставить будильник или только сообщить ----------
// call: { id, chatName, phrase, text, msgMs, where, who, preview, editNote, lateMin, turnNote }
function wakeForCall(call, log) {
  const note = (call.turnNote ? `\n${call.turnNote}` : '');
  const target = callTarget(call.text, call.msgMs);
  const wakeAt = target ? target - wakeBeforeMs() : 0;
  if (target && target > Date.now() && wakeAt - Date.now() > 60 * 1000) {
    // есть время («быть на СЦ в 9.00») и до побудки больше минуты — будильник на время минус 2 ч
    schedule({ id: call.id, wakeAt, target, chatName: call.chatName, phrase: call.phrase, text: call.text, createdAt: Date.now(), ...(call.movedFrom ? { movedFrom: call.movedFrom } : {}) }, log);
    journalCall(call, `будильник на ${hhmm(wakeAt)} (вызов к ${hhmm(target)})`);
    return 'scheduled';
  }
  if (target && target <= Date.now()) {
    log(`· Вызов к ${new Date(target).toLocaleTimeString('ru-RU')} уже в прошлом — не бужу`);
    journalCall(call, 'время вызова уже прошло');
    notify.send(`📭 Пропущенный вызов: время уже прошло (${call.phrase})\n${call.where}\nОт: ${call.who}\n«${call.preview}»${note}`);
    return 'past';
  }
  if (!target && call.lateMin > 60) {
    // старый вызов без времени: будить поздно, только сообщаем
    journalCall(call, `пришёл с опозданием ${call.lateMin} мин`);
    notify.send(`📭 Пропущенный вызов ${call.lateMin} мин назад (${call.phrase}) — бот был без связи\n${call.where}\nОт: ${call.who}\n«${call.preview}»${note}`);
    return 'late';
  }
  if (!call.force && atWork()) {
    log('· Ты на работе — не бужу');
    notify.send(`🎯 Вызов на СЦ (${call.phrase})${call.editNote || ''} — ты на работе, не бужу\n${call.where}\nОт: ${call.who}\n«${call.preview}»${note}`, 8000, silentKeyboard(call.id));
    journalCall(call, 'не звонил: ты на работе');
    rememberQuiet(call);
    return 'work';
  }
  const quiet = quietUntil(call.chatName);
  if (quiet) {
    // уже встал по этому вызову — не звоним, только сообщаем
    log(`· Ты уже встал — не бужу повторно (тишина в «${call.chatName}» до ${hhmm(quiet)})`);
    notify.send(`🎯 Ещё сообщение о вызове (${call.phrase}) — ты уже встал, не бужу\n${call.where}\nОт: ${call.who}\n«${call.preview}»${note}`, 8000, {
      inline_keyboard: [[{ text: '⏰ Всё равно разбудить', callback_data: `alarm:ringnow:${call.id}`.slice(0, 64) }]],
    });
    journalCall(call, 'не звонил: ты уже встал');
    rememberQuiet(call);
    return 'quiet';
  }
  const tgText = `🎯 Обнаружен вызов на СЦ (${call.phrase})${call.editNote || ''}\n${call.where}\nОт: ${call.who}\n«${call.preview}»${note}`;
  const tg = { id: notify.send(tgText, 8000, callKeyboard(call.id)), text: notify.noTrailingDots(tgText) };
  journalCall(call, 'звонок');
  ring(call.chatName, call.phrase, log, call.text, tg, { callId: call.id }); // без await: волны идут в фоне
  return 'ring';
}

// ---------- «через раз»: вызов будит, следующий пропускается, следующий снова будит ----------

function loadTurns() {
  return readJson(TURNS_FILE, {});
}

function saveTurns(t) {
  writeJson(TURNS_FILE, t);
}

// Ключ чата с режимом «через раз» или null (обычный чат — будит всегда).
function alternateKey(chatName) {
  const cfg = loadConfig();
  if (!cfg) return null;
  const n = norm(chatName);
  return cfg.alternateChats.find((c) => n.includes(c)) || null;
}

const turnWord = (next) => (next === 'skip' ? 'пропуск ⏭' : 'будит ⏰');

// Решение по вызову в чате «через раз». callAtMs — время сообщения (у опоздавших — когда написано).
// Повтор того же вызова (в пределах same_call_min) очередь не двигает и получает то же решение.
function decideTurn(id, chatName, callAtMs) {
  const key = alternateKey(chatName);
  if (!key) return { decision: 'wake', alternate: false };
  const cfg = loadConfig();
  const turns = loadTurns();
  const st = turns[key] || { next: 'wake' };
  const last = st.last;
  if (last && !last.closed && Math.abs(callAtMs - last.at) < cfg.sameCallMin * 60 * 1000) {
    last.at = Math.max(last.at, callAtMs); // вызов продолжается — окно считаем от последнего сообщения
    last.ids = [...new Set([...(last.ids || []), id])].slice(-20);
    turns[key] = st;
    saveTurns(turns);
    return { decision: last.decision, alternate: true, same: true, key, next: st.next };
  }
  // очередь (чья смена) сдвигается всегда; разовое исключение («выхожу за другого» /
  // «меня заменят») меняет только решение по этому вызову, порядок не сбивает
  const parity = st.next === 'skip' ? 'skip' : 'wake';
  const override = st.override === 'wake' || st.override === 'skip' ? st.override : null;
  const decision = override || parity;
  // снимок до вызова — для кнопки «Это не вызов» (откат очереди)
  st.prev = { next: st.next || 'wake', override: st.override || null, last: st.last || null };
  st.next = parity === 'wake' ? 'skip' : 'wake';
  st.override = null;
  st.last = { at: callAtMs, decision, id, override: !!override };
  st.history = [...(st.history || []), { at: callAtMs, decision, parity }].slice(-20);
  turns[key] = st;
  saveTurns(turns);
  return { decision, alternate: true, same: false, key, next: st.next, override: !!override, parity };
}

function turnNoteFor(key, stIn = null) {
  if (!key) return '';
  const st = stIn || loadTurns()[key] || { next: 'wake' };
  const ov = st.override === 'wake' ? ' — но будет РАЗБУЖЕН (выходишь за другого)' : st.override === 'skip' ? ' — но будет ПРОПУЩЕН (тебя заменят)' : '';
  return `🔁 «${key}»: следующая смена ${st.next === 'skip' ? 'не твоя' : 'твоя'}${ov}`;
}

// Пропуск по очереди: Telegram с вопросом «правильно?». «Нет, буди!» — разбудит сейчас.
function skipCall(call, key, log) {
  const turns = loadTurns();
  const st = turns[key] || { next: 'wake' };
  st.pending = { ...(st.pending || {}) };
  st.pending[call.id] = { ...call, at: Date.now() };
  // храним только последние 10 вопросов
  const ids = Object.keys(st.pending);
  for (const old of ids.slice(0, Math.max(0, ids.length - 10))) delete st.pending[old];
  turns[key] = st;
  saveTurns(turns);
  const why = st.last && st.last.id === call.id && st.last.override ? 'тебя заменяют (исключение из меню)' : 'по очереди «через раз» не твой';
  log(`⏭ Вызов пропущен: ${why} («${key}»)`);
  journalCall(call, `пропуск: ${why}`, false);
  const kb = {
    inline_keyboard: [[
      { text: '✅ Да, верно', callback_data: `alarm:turnok:${call.id}`.slice(0, 64) },
      { text: '⏰ Нет, буди!', callback_data: `alarm:turnbad:${call.id}`.slice(0, 64) },
    ], [
      { text: '🚫 Это вообще не вызов', callback_data: `alarm:notcall:${call.id}`.slice(0, 64) },
    ]],
  };
  notify.send(
    `⏭ Вызов пропущен — ${why} (${call.phrase})\n${call.where}\nОт: ${call.who}\n«${call.preview}»\n` +
      `${turnNoteFor(key)}\n\nПравильно, что пропущен?`,
    8000,
    kb
  );
}

// Кнопки из Telegram (PcBot пишет control.json → alarm_cmds):
//   <id>: 'turnok' | 'turnbad' — ответ на «правильно, что пропущен?»
//   'next:<n>': 'wake|<ts>' | 'skip|<ts>' — вручную задать, что сделает следующий вызов в n-м чате «через раз»
function processTurnCmds(cmds, log) {
  const cfg = loadConfig();
  if (!cfg || !cfg.alternateChats.length) return;
  const turns = loadTurns();
  let changed = false;
  cfg.alternateChats.forEach((key, n) => {
    const st = turns[key] || { next: 'wake' };
    for (const [id, call] of Object.entries(st.pending || {})) {
      const cmd = cmds[id];
      if (cmd !== 'turnok' && cmd !== 'turnbad') continue;
      delete st.pending[id];
      changed = true;
      if (cmd === 'turnok') {
        log(`✅ Пропуск вызова подтверждён в Telegram («${key}»)`);
        continue;
      }
      const byOverride = st.last && st.last.id === call.id && st.last.override;
      if (byOverride) {
        // пропуск по разовому исключению — очередь была верной, её не трогаем
        log(`⏰ Пропуск по исключению отменён («${key}»): бужу сейчас, очередь не меняю`);
      } else {
        // пропуск по очереди был ошибкой: этот вызов — «твой», значит следующий пропускается
        st.next = 'skip';
        log(`⏰ Пропуск оказался неверным («${key}»): бужу сейчас, следующий вызов — пропуск`);
      }
      if (st.last && st.last.id === call.id) st.last.decision = 'wake';
      const lateMin = Math.floor((Date.now() - call.msgMs) / 60000);
      turns[key] = st;
      saveTurns(turns);
      wakeForCall({ ...call, lateMin: lateMin >= 15 ? lateMin : 0, turnNote: turnNoteFor(key) }, log);
      if (likeHandler) likeHandler(id); // смена оказалась твоей — ставим лайк на вызов
    }
    const set = cmds[`next:${n}`];
    if (set) {
      const [val, ts] = String(set).split('|');
      if (Number(ts) > (st.setAt || 0) && (val === 'wake' || val === 'skip')) {
        st.next = val;
        st.setAt = Number(ts);
        st.last = null; // ручная правка: следующий вызов — новый
        changed = true;
        log(`🔁 Очередь «${key}» изменена в Telegram: следующий вызов — ${turnWord(val)}`);
      }
    }
    // 'resetwin:<n>': 'x|<ts>' — сбросить окно «тот же вызов»: следующее сообщение — новый вызов
    const rw = cmds[`resetwin:${n}`];
    if (rw) {
      const ts = Number(String(rw).split('|')[1]);
      if (ts > (st.resetAt || 0)) {
        st.resetAt = ts;
        if (st.last) st.last.closed = true; // окно закрыто; сам последний вызов оставляем для статуса
        changed = true;
        log(`🔄 «${key}»: окно повтора сброшено — следующее сообщение о вызове будет новым вызовом`);
      }
    }
    // 'override:<n>': 'wake|<ts>' | 'skip|<ts>' | 'none|<ts>' — разовое исключение на следующий вызов
    const ov = cmds[`override:${n}`];
    if (ov) {
      const [val, ts] = String(ov).split('|');
      if (Number(ts) > (st.overrideAt || 0) && ['wake', 'skip', 'none'].includes(val)) {
        st.override = val === 'none' ? null : val;
        st.overrideAt = Number(ts);
        changed = true;
        log(`🔁 «${key}»: ${val === 'wake' ? 'следующий вызов разбудит (выхожу за другого)' : val === 'skip' ? 'следующий вызов пропущу (меня заменят)' : 'исключение снято'}`);
      }
    }
    turns[key] = st;
  });
  if (changed) saveTurns(turns);
}

// Сообщение с текущей очередью и кнопками «следующий будит / пропуск» (после простоя бота).
function sendTurnStatus(prefix = '') {
  const cfg = loadConfig();
  if (!cfg || !cfg.alternateChats.length) return;
  const turns = loadTurns();
  const lines = [];
  const rows = [];
  cfg.alternateChats.forEach((key, n) => {
    const st = turns[key] || { next: 'wake' };
    const lastTxt = st.last ? ` (последний вызов ${new Date(st.last.at).toLocaleString('ru-RU')} — ${st.last.decision === 'wake' ? 'будил' : 'пропущен'})` : '';
    lines.push(`${turnNoteFor(key)}${lastTxt}`);
    rows.push([
      { text: '✅ Следующая смена моя', callback_data: `alarm:next:${n}:wake` },
      { text: '⏭ Не моя', callback_data: `alarm:next:${n}:skip` },
    ]);
  });
  notify.send(`${prefix}${lines.join('\n')}\nЕсли очередь сбилась — поправь кнопкой`, 8000, { inline_keyboard: rows });
}

// «Это не вызов» (control.json → alarm_cmds 'notcall:<id>'): отменить отложенный будильник
// (это делает планировщик), снять «тишину» и откатить очередь «через раз», если вызов её сдвинул.
// Повторная обработка ничего не меняет: откат идёт, только пока last — этот самый вызов.
const quietCalls = new Map(); // id → вызов, на который не звонили: «тишина» или ты на работе (кнопка «Всё равно разбудить»)
function rememberQuiet(call) {
  quietCalls.set(call.id, { ...call, at: Date.now() });
  if (quietCalls.size > 20) quietCalls.delete(quietCalls.keys().next().value);
}
const handledCmds = new Set();
// значение команды — время нажатия (мс); старше 10 мин не выполняем (после перезапуска бота)
const freshCmd = (v) => Date.now() - Number(v) < 10 * 60 * 1000;
function processNotCall(cmds, log) {
  for (const k of Object.keys(cmds)) {
    if (handledCmds.has(k) || !freshCmd(cmds[k])) continue;
    if (k.startsWith('test:')) {
      handledCmds.add(k);
      ringTest(log);
      continue;
    }
    if (k.startsWith('force:')) {
      handledCmds.add(k);
      if (forceHandler) forceHandler(k.slice(6));
      continue;
    }
    if (k.startsWith('ringnow:')) {
      handledCmds.add(k);
      const call = quietCalls.get(k.slice(8));
      if (call) {
        quietCalls.delete(call.id);
        setQuiet(call.chatName, 0);
        log('⏰ «Всё равно разбудить» — бужу');
        wakeForCall({ ...call, lateMin: 0, force: true }, log);
      }
      continue;
    }
    if (!k.startsWith('notcall:')) continue;
    handledCmds.add(k);
    const id = k.slice(8);
    removeWorkCall(id);
    const turns = loadTurns();
    let changed = false;
    for (const [key, st] of Object.entries(turns)) {
      if (st.pending && st.pending[id]) {
        delete st.pending[id];
        changed = true;
      }
      const last = st.last;
      if (last && (last.id === id || (last.ids || []).includes(id)) && st.prev) {
        st.next = st.prev.next;
        st.override = st.prev.override;
        st.last = st.prev.last;
        st.prev = null;
        if (Array.isArray(st.history)) st.history.pop();
        changed = true;
        log(`🚫 «Это не вызов» — очередь «${key}» возвращена: ${turnNoteFor(key, st)}`);
        notify.send(`🚫 Не вызов — очередь возвращена\n${turnNoteFor(key, st)}`);
      }
    }
    if (changed) saveTurns(turns);
    // «тишина» после такого звонка не нужна: настоящий вызов должен разбудить
    const q = loadQuiet();
    if (Object.keys(q).length) {
      writeJson(QUIET_FILE, {});
    }
    journal(id, { result: 'не вызов' });
    log(`🚫 Сообщение ${id} отмечено как «не вызов»`);
  }
}

// «👍 Поставить лайк» из Telegram (alarm_cmds 'like:<id>'): лайк ставит index.js (у него связь с WhatsApp)
let likeHandler = null;
function setLikeHandler(fn) {
  likeHandler = fn;
}
let boostOffHandler = null;
function setBoostOffHandler(fn) {
  boostOffHandler = fn;
}
// «⬆ Обновить» (alarm_cmds 'update:<версия>'): обновление Baileys делает updater.js
let updateHandler = null;
function setUpdateHandler(fn) {
  updateHandler = fn;
}
function isRinging() {
  return ringing;
}
function processLikeCmds(cmds) {
  for (const k of Object.keys(cmds)) {
    if (k.startsWith('update:') && !handledCmds.has(k) && freshCmd(cmds[k])) {
      handledCmds.add(k);
      if (updateHandler) updateHandler(k.slice(7));
      continue;
    }
    if (k.startsWith('boostoff:') && !handledCmds.has(k) && freshCmd(cmds[k])) {
      handledCmds.add(k);
      if (boostOffHandler) boostOffHandler();
      continue;
    }
    if (!likeHandler) continue;
    if (!k.startsWith('like:') || handledCmds.has(k) || !freshCmd(cmds[k])) continue;
    handledCmds.add(k);
    likeHandler(k.slice(5));
  }
}

// Сообщение с вызовом исправили («в 9» → «в 8»): пересчитать отложенный будильник этого вызова.
// true — вызов уже был обработан (будильник пересчитан или менять нечего).
function callEdited(call, log) {
  const list = loadSchedule();
  const it = list.find((x) => x.id === call.id);
  if (!it) return false;
  const target = callTarget(call.text, call.msgMs);
  if (!target || target === it.target) return true;
  saveSchedule(list.filter((x) => x !== it));
  closeTg({ id: it.tgId, text: it.tgText }, '✏️ Сообщение исправили — будильник пересчитан');
  log(`✏️ Вызов исправлен: было к ${hhmm(it.target)}, стало к ${hhmm(target)}`);
  wakeForCall({ ...call, movedFrom: it.wakeAt }, log);
  return true;
}

// ---------- журнал вызовов (PcBot показывает последние 10) ----------
function journal(id, fields) {
  if (!id) return;
  const list = readJson(JOURNAL_FILE, []);
  const arr = Array.isArray(list) ? list : [];
  const e = arr.find((x) => x.id === id);
  if (e) Object.assign(e, fields);
  else arr.push({ id, at: Date.now(), ...fields });
  writeJson(JOURNAL_FILE, arr.slice(-50));
}
function journalCall(call, decision, work = true) {
  journal(call.id, { at: call.msgMs || Date.now(), chat: call.chatName, phrase: call.phrase, preview: String(call.preview || call.text || '').slice(0, 100), decision });
  if (work) recordWorkCall(call); // пропуск по очереди — смена не твоя, в статистику не пишем («Нет, буди!» запишет)
}

// ---------- статистика работы (PcBot → «📊 Работа»): все вызовы на СЦ, навсегда ----------
// Сообщения про один и тот же вызов (в том же чате за same_call_min) — одна запись.
// Сколько фур/газелей приехало и сколько отработано, владелец отмечает сам в PcBot.
const WORK_CALLS_FILE = process.env.WORK_CALLS_FILE || path.join(DATA, 'work_calls.json');
function recordWorkCall(call, nowMs = Date.now()) {
  if (profile.GUEST || !call || !call.id) return;
  const list = fscache.readJson(WORK_CALLS_FILE, []);
  const arr = Array.isArray(list) ? list : [];
  if (arr.some((x) => x.id === call.id)) return;
  const at = call.msgMs || nowMs;
  const n = norm(call.chatName);
  const cfg = loadConfig();
  if (cfg && cfg.testChats.includes(n)) return; // тестовая группа — не смена
  const winMs = ((cfg && cfg.sameCallMin) || 120) * 60 * 1000;
  if (arr.some((x) => !x.removed && norm(x.chat) === n && Math.abs(at - x.at) < winMs)) return; // тот же вызов
  arr.push({ id: call.id, at, chat: call.chatName, preview: String(call.preview || call.text || '').slice(0, 120) });
  fscache.writeText(WORK_CALLS_FILE, JSON.stringify(arr));
}
// «Это не вызов» — убрать из статистики
function removeWorkCall(id) {
  const arr = fscache.readJson(WORK_CALLS_FILE, []);
  const e = Array.isArray(arr) && arr.find((x) => x.id === id);
  if (!e || e.removed) return;
  e.removed = true;
  fscache.writeText(WORK_CALLS_FILE, JSON.stringify(arr));
}

function meta(fields) {
  const m = readJson(META_FILE, {});
  writeJson(META_FILE, { ...m, ...fields });
}

// ---------- вызов, похоже, отменили: «Отбой», «выезд отменяется» или сообщение с вызовом удалено ----------
// Сами ничего не выключаем (ложная «отмена» не должна оставить тебя спать): сообщаем в Telegram
// с кнопкой, а в будильник дописываем предупреждение.
function cancelSuspected(chatName, reason, log, callId = null) {
  const cfg = loadConfig();
  const n = norm(chatName);
  const winMs = ((cfg && cfg.sameCallMin) || 120) * 60 * 1000;
  const note = `${hhmm(Date.now())}: ${reason}`;
  const list = loadSchedule();
  const items = list.filter((x) => (callId && x.id === callId) || norm(x.chatName) === n);
  const rows = [];
  if (items.length) {
    for (const it of items) {
      it.cancelNote = note;
      rows.push([{ text: `🗑 Убрать будильник ${hhmm(it.wakeAt)}`, callback_data: `alarm:cancel:${it.id}`.slice(0, 64) }]);
    }
    saveSchedule(list);
  }
  const ringingHere = ringingCall && (norm(ringingCall.chatName) === n || (callId && ringingCall.callId === callId));
  if (ringingHere) {
    ringNote = note;
    rows.push([{ text: '🔕 Выключить будильник', callback_data: 'alarm:stop' }]);
  }
  const recent = (readJson(JOURNAL_FILE, []) || []).some((x) => (callId && x.id === callId) || (norm(x.chat || '') === n && Date.now() - x.at < winMs));
  if (!items.length && !ringingHere && !recent) return false;
  log(`🚫 Похоже, вызов отменили («${chatName}»): ${reason}`);
  for (const it of items) journal(it.id, { note });
  const what = ringingHere ? 'Будильник сейчас звонит' : items.length ? `Будильник на ${items.map((x) => hhmm(x.wakeAt)).join(', ')} пока стоит` : 'Будильника нет';
  notify.send(`🚫 Похоже, вызов отменили — «${chatName}»\n${reason}\n${what}: сам я его не трогаю, реши кнопкой`, 8000, rows.length ? { inline_keyboard: rows } : null);
  return true;
}

// ---------- тест будильника (кнопка в PcBot) и напоминание раз в неделю ----------
function ringTest(log) {
  if (ringing) {
    notify.send('🔔 Тест не запущен: сейчас звонит настоящий будильник');
    return;
  }
  log('🔔 Тест будильника по кнопке из Telegram');
  ring('тест', 'тест', log, '', null, { test: true });
}
function weeklyTestReminder(now = new Date()) {
  if (profile.GUEST) return; // гостю бот сам пишет только про отметки и настоящие вызовы
  if (!(loadConfig() || {}).topic) return; // будильник не настроен
  if (now.getDay() !== 0 || now.getHours() < 12) return; // воскресенье, после полудня
  const m = readJson(META_FILE, {});
  const week = 6 * 24 * 3600e3;
  if (Date.now() - (m.lastTestAt || 0) < week || Date.now() - (m.lastRemindAt || 0) < week) return;
  meta({ lastRemindAt: Date.now() });
  notify.send('🔔 Неделю не проверял будильник. Проверь, что телефон звонит (громкость, «Не беспокоить», ntfy):', 8000, {
    inline_keyboard: [[{ text: '🔔 Тест будильника', callback_data: 'alarm:test' }]],
  });
}

// ---------- «Похоже на вызов?»: кнопка «Это вызов — разбуди» ----------
let forceHandler = null;
function setForceCallHandler(fn) {
  forceHandler = fn;
}
function maybeCall(id, chatName, preview, log) {
  if (profile.GUEST) return;
  log(`🤔 Похоже на вызов, но детектор не сработал («${chatName}»): "${preview}"`);
  notify.send(`🤔 Похоже на вызов? «${chatName}»\n«${preview}»\nДетектор не сработал. Если это вызов — нажми:`, 8000, {
    inline_keyboard: [[{ text: '⏰ Это вызов — разбуди', callback_data: `alarm:force:${id}`.slice(0, 64) }]],
  }, true);
}
function rememberMissed(chatName, text) {
  fs.appendFile(MISSED_FILE, `[${new Date().toLocaleString('ru-RU')}] «${chatName}»\n${text}\n${'-'.repeat(40)}\n`, () => {});
}

// Задержка перед лайком на сообщение-триггер будильника, мс (alarm.json: reaction_delay_ms)
function reactionDelayMs() {
  const cfg = loadConfig();
  return cfg ? cfg.reactionDelayMs : 0;
}

// Список чатов из alarm.json для остальных функций бота; пустой = ограничения нет ("*" тоже снимает его).
function chatList() {
  const cfg = loadConfig();
  if (!cfg || cfg.chats.includes('*')) return [];
  return cfg.groups ? [...new Set([...Object.values(cfg.groups).map(norm), ...cfg.chats])] : cfg.chats;
}

// Постоянное имя привязанной группы (alarm.json: groups) или '' — группа не привязана.
function groupName(jid) {
  const cfg = loadConfig();
  return (cfg && cfg.groups && cfg.groups[jid]) || '';
}

function includeOwn() {
  const cfg = loadConfig();
  return !!(cfg && cfg.includeOwn);
}

// Включён ли умный детектор «отмечаемся» (alarm.json есть и smart не выключен).
function smartCheckin() {
  const cfg = loadConfig();
  return !!(cfg && cfg.smart);
}

// Просьба «отмечаемся / отметимся…» (умный детектор, учитывает опечатки и отмены).
function checkinMatch(text) {
  const cfg = loadConfig();
  if (!cfg || !cfg.smart) return false;
  return !!trigger.matchCheckin(text);
}

// Ловля «отмечаемся» в этом чате выключена (checkin_off_chats).
function checkinOff(chatName) {
  const cfg = loadConfig();
  const n = norm(chatName);
  return !!cfg && (cfg.checkinOffChats || []).some((c) => n.includes(c));
}

// Окно «только первое отмечаемся» (checkin_once_chats). Возвращает null, если лайк ставить можно,
// иначе время (мс) первого «отмечаемся», с которого идёт окно. У каждой группы окно своё: рабочая и
// тестовая называются одинаково, и отметка в одной не должна глушить другую.
// strong — в сообщении есть число людей. Первое «отмечаемся» без числа такую отметку не глушит.
function checkinKey(chatName, jid) {
  const cfg = loadConfig();
  const n = norm(chatName);
  const key = cfg && cfg.checkinOnceMin > 0 && cfg.checkinOnceChats.find((c) => n.includes(c));
  return key ? `${key}#${jid || ''}` : null;
}
const WEAK = '#без числа';
function checkinBlockedSince(chatName, jid = '', strong = false, nowMs = Date.now()) {
  const key = checkinKey(chatName, jid);
  if (!key) return null;
  const data = fscache.readJson(CHECKIN_FILE, {});
  const at = Math.max(Number(data[key]) || 0, strong ? 0 : Number(data[key + WEAK]) || 0);
  return at && nowMs - at >= 0 && nowMs - at < loadConfig().checkinOnceMin * 60 * 1000 ? at : null;
}

// Запомнить первое «отмечаемся».
function markCheckin(chatName, jid = '', strong = true, nowMs = Date.now()) {
  const key = checkinKey(chatName, jid);
  if (!key) return;
  const old = Object.entries(fscache.readJson(CHECKIN_FILE, {})).filter(([, at]) => nowMs - at < 24 * 60 * 60 * 1000);
  const data = { ...Object.fromEntries(old), [strong ? key : key + WEAK]: nowMs };
  fscache.writeText(CHECKIN_FILE, JSON.stringify(data, null, 1)); // в памяти сразу, на диск фоном
}

// Лайк не дошёл или сообщение удалили — следующее «отмечаемся» снова первое.
function unmarkCheckin(chatName, jid = '') {
  const key = checkinKey(chatName, jid);
  if (!key) return;
  const data = { ...fscache.readJson(CHECKIN_FILE, {}) };
  delete data[key];
  delete data[key + WEAK];
  fscache.writeText(CHECKIN_FILE, JSON.stringify(data, null, 1));
}

module.exports = {
  ntfyRequest, // для ночной самопроверки (selfcheck.js)
  warmUp, checkinOff, atWork, recordWorkCall, removeWorkCall, _syncBackups: syncBackups, setBoostOffHandler, setUpdateHandler, isRinging, callEdited, cancelSuspected, maybeCall, rememberMissed, setForceCallHandler, ringTest, weeklyTestReminder, journal, readJson, startAckWatcher, setLikeHandler, quietUntil, setQuiet, callKeyboard, resumeRing, processNotCall, checkinBlockedSince, markCheckin, unmarkCheckin, smartCheckin, checkinMatch, chatList, groupName, reactionDelayMs, includeOwn, matchPhrase, chatAllowed, ring, publish, loadConfig, clearNotice, silencePhone, watchPhoneAck, ackTopic, callTarget, wakeBeforeMs, schedule, startScheduler, loadSchedule, wakeForCall, decideTurn, skipCall, turnNoteFor, sendTurnStatus, loadTurns, alternateKey };
