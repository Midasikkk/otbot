'use strict';

/**
 * Детектор «вызова на работу» для будильника.
 *
 * Вместо одной точной фразы работают правила по смыслу, устойчивые к опечаткам:
 *   выезд         — «выезжаем/выдвигаемся на СЦ», «Выезжаем» (короткое сообщение), «@все выдвигаемся»
 *   быть_ко_времени — «быть на СЦ в 9.00», «в 8.30 быть на СЦ без опозданий», «к 7:30 нужно быть здесь»
 *   граница       — «ТС прошёл границы», «границы пройдены»
 *   прибыл_ждут   — «ТС прибыл, ожидаем вас к 9:00» (просто «ТС прибыл/прибудет» — не вызов)
 *   посёлок       — «проехал Берёзовку», «Березовка пройдена» (название — в TOWN, опечатки не мешают)
 *   все_и_время   — «@все в 20.00 всех ждём»
 *   на_сц         — короткое «На СЦ»
 *   поторопитесь  — короткое «Поторопитесь»
 * Обращение к одному («выезжай», «поторопись») и рассказ о ком-то («Иван выезжает») — не вызов.
 * Вопросы («во сколько быть на СЦ?»), отрицания («не выезжаем», «отмена») и болтовня не срабатывают.
 *
 * match(text) возвращает название сработавшего правила или null.
 */

const INVISIBLE = new RegExp('[\\u200b-\\u200f\\u2028-\\u202f\\u2060-\\u206f\\ufeff]', 'g');
const LATIN_TO_CYR = { a: 'а', c: 'с', e: 'е', o: 'о', p: 'р', x: 'х', y: 'у', k: 'к', m: 'м', h: 'н', t: 'т', b: 'в' };

const DEPART = ['выезжаем', 'выезжайте', 'выдвигаемся', 'выдвигайтесь', 'выдвинулись', 'выехали', 'выезжаете'];
// то же слово, но об одном человеке: на «выезжаем» похоже, как опечатка
const SINGLE = ['выезжай', 'выезжаю', 'выезжаешь', 'выезжает', 'выезжал', 'выезжала', 'выехал', 'выехала', 'выдвигайся', 'выдвигаюсь',
  'выдвигаешься', 'выдвигается', 'выдвинулся', 'выдвинулась', 'поторопись', 'торопись', 'торопишься', 'торопится'];
const BE = ['быть', 'быт', 'будьте', 'будте', 'сбор'];
const PASSED = ['прошел', 'прошла', 'прошли', 'пройдены', 'пройдена', 'пройден', 'пройдено', 'проходит', 'проходят', 'проехал', 'проехали'];
const WAIT = ['ждем', 'жду', 'ждут', 'быть', 'будьте', 'ожидаем', 'ожидают'];
const ARRIVED = ['прибыл', 'прибыла', 'прибыли', 'приехал', 'приехала', 'приехали'];
const HERE = ['здесь', 'сдесь', 'тут'];
const HERE_AT = ['месте', 'работе']; // «на месте», «на работе»
const TRUCK = ['тс', 'фура', 'фуру', 'фуры', 'машина', 'камаз'];
const HURRY = ['поторопитесь', 'торопитесь'];
// Посёлок на пути машины: проехала его — пора выезжать. Впишите свой: строчными буквами, «е» вместо «ё»
const TOWN = 'березовка';
// «проехал Берёзовку»: прошедшее или настоящее время движения мимо посёлка
const PASSED_TOWN = [...PASSED, 'проехала', 'миновал', 'миновали', 'минула', 'проезжает', 'проезжают', 'проезжаем', 'выехал', 'выехали', 'выехала'];
// будущее и обещания («как пройдет границу сообщу») — вызова ещё нет
const FUTURE = ['пройдет', 'пройдут', 'пройдем', 'пройдете', 'проедет', 'проедут', 'пройдёт', 'пройдёт'];
const LATER = ['сообщу', 'сообщим', 'напишу', 'напишем', 'отпишу', 'отпишусь', 'отпишемся', 'предупрежу', 'предупредим', 'будет', 'будут', 'если', 'как'];
const QUESTION = ['когда', 'кто', 'почему', 'зачем', 'где', 'сколько', 'сказали', 'скажите', 'ли', 'разве', 'можно', 'подскажите'];
const CANCEL = ['отмена', 'отбой', 'отменяется', 'отменили', 'отменяем', 'отменяю'];

function lev(a, b) {
  const m = a.length;
  const n = b.length;
  if (!m) return n;
  if (!n) return m;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[n];
}

// допустимое число опечаток зависит от длины слова: короткие слова только точно
function near(tok, word) {
  if (tok === word) return true;
  const allowed = word.length >= 8 ? 2 : word.length >= 5 ? 1 : 0;
  // длины отличаются сильнее — опечаток заведомо больше, расстояние не считаем
  if (!allowed || tok[0] !== word[0] || Math.abs(tok.length - word.length) > allowed) return false;
  return lev(tok, word) <= allowed;
}

const inList = (tok, list) => list.some((w) => near(tok, w));
// слово ближе к форме для одного человека, чем к любой из list
const isSingle = (tok, list) => Math.min(...SINGLE.map((w) => lev(tok, w))) < Math.min(...list.map((w) => lev(tok, w)));

function normalize(text) {
  let t = String(text || '').replace(INVISIBLE, '').toLowerCase().split('ё').join('е');
  // «с.ц», «с ц» → «сц»
  t = t.replace(/(^|[^а-я])с\.?\s?ц\.?(?![а-я])/g, '$1сц');
  return t;
}

function tokenize(t) {
  return t
    .split(/[^a-zа-я0-9@]+/)
    .filter(Boolean)
    .map((tok) => tok.replace(/[a-z]/g, (ch) => LATIN_TO_CYR[ch] || ch)); // латиница, похожая на кириллицу
}

// «берёзовка», «берёзовку», «березовкы»: склонения и опечатки
const isTown = (tok) => tok[0] === TOWN[0] && Math.abs(tok.length - TOWN.length) <= 2 && lev(tok, TOWN) <= 2;

function hasTime(t) {
  return extractTimes(t).length > 0;
}

function match(text) {
  const t = normalize(text);
  if (!t.trim()) return null;
  if (t.includes('?')) return null; // вопрос

  const all = /@\s?(все|всем|all|everyone)(?![а-яa-z])/.test(t);
  const toks = tokenize(t).filter((x) => x !== '@');
  const words = toks.filter((x) => !x.startsWith('@'));
  if (!words.length) return null;

  if (words.some((w) => QUESTION.includes(w))) return null;
  if (words.some((w) => inList(w, CANCEL))) return null;

  const idx = (list) => words.findIndex((w) => inList(w, list) && !isSingle(w, list));
  // «не выезжаем», «не нужно быть»; а «не забываем быть на СЦ» — это не отрицание
  const negated = (i) => {
    const p1 = words[i - 1];
    const p2 = words[i - 2];
    if (['не', 'нет', 'ненужно', 'ненадо'].includes(p1)) return true;
    return ['не', 'нет'].includes(p2) && ['нужно', 'надо', 'будем', 'можем', 'сможем', 'будет', 'стоит'].includes(p1);
  };

  const iDepart = idx(DEPART);
  const iBe = idx(BE);
  const depart = iDepart >= 0 && !negated(iDepart);
  const single = words.some((w) => inList(w, DEPART) && isSingle(w, DEPART)); // «Выезжай на СЦ» — одному, не всем
  const be = iBe >= 0 && !negated(iBe);
  const sc = words.some((w) => w === 'сц' || w.startsWith('склад') || near(w, 'склад'));
  // «к 7:30 нужно быть здесь»: место названо рядом с «быть», и речь о людях, а не «ТС должен быть здесь к 5:00»
  const here = be && words.some((w, i) => Math.abs(i - iBe) <= 3 && (HERE.includes(w) || (HERE_AT.includes(w) && words[i - 1] === 'на'))) &&
    !words.slice(Math.max(0, iBe - 3), iBe).some((w) => TRUCK.includes(w) || ['должен', 'должна', 'должно', 'может'].includes(w));
  const timeOk = hasTime(t);
  const border = words.some((w) => w.startsWith('границ') || near(w, 'границу'));
  const future = words.some((w) => FUTURE.includes(w)) || words.some((w) => LATER.includes(w));
  const passed = !future && words.some((w) => inList(w, PASSED) && !FUTURE.includes(w));
  const short = words.length <= 4;

  const iTown = words.findIndex(isTown);
  const iTownPass = words.findIndex((w) => inList(w, PASSED_TOWN) && !FUTURE.includes(w));
  if (iTown >= 0 && iTownPass >= 0 && !future && !negated(iTownPass) && !words.slice(Math.max(0, iTownPass - 3), iTownPass).includes('не')) {
    return 'посёлок пройден';
  }

  // «ТС прибыл ожидаем вас к 9:00»: фура уже на месте и ждут нас
  const iArr = words.findIndex((w) => ARRIVED.includes(w));
  if (iArr >= 0 && !negated(iArr) && words.some((w) => inList(w, WAIT)) && (words.includes('вас') || timeOk || all)) {
    return 'ТС прибыл, ждут';
  }

  // «ТС выехал, будет утром в 9.00»: фура в пути и названо время прибытия — к нему быть на СЦ
  const ts = words.some((w) => TRUCK.includes(w));
  const iGone = words.findIndex((w) => ['выехал', 'выехала', 'выехали', 'едет', 'отправился', 'отправилась'].includes(w));
  if (ts && iGone >= 0 && !negated(iGone) && timeOk) return 'ТС выехал, будет ко времени';

  // «выезжаем, как пройдёт границу — сообщу» — обещание на будущее, не вызов
  if (depart && (sc || (border && !future) || all || short)) return 'выезд';
  if (be && timeOk && (sc || all || here)) return 'быть на СЦ ко времени';
  // короткое «на СЦ к 7», «СЦ в 9.00»
  if (sc && timeOk && words.length <= 5 && !future && !single) return 'быть на СЦ ко времени';
  if (border && passed) return 'граница пройдена';
  if (border && sc && !future) return 'граница и СЦ';
  if (all && timeOk && words.some((w) => inList(w, WAIT))) return '@все и время';
  if (sc && short && words.includes('на') && words.length <= 3 && !single) return 'на СЦ';
  // «Не торопитесь» — наоборот, отбой спешки
  const iHurry = idx(HURRY);
  if (short && iHurry >= 0 && !negated(iHurry)) return 'поторопитесь';
  return null;
}

// ---------- «отмечаемся»: просьба отметиться (лайк на сообщение) ----------

const CHECKIN = ['отмечаемся', 'отметимся']; // «Отмечаемся 21…», «Давайте отметимся» и их опечатки
// прошедшее время («Иван отметился», «все отметились») — это не просьба
const CHECKIN_PAST = ['отметился', 'отметились', 'отметилась', 'отметил', 'отметили'];
const CHECKIN_CANCEL = ['убираем', 'убрать', 'снимаем', 'снять', 'отмена', 'отбой', 'отменяется'];

// «Зачем тогда отмечаемся» — вопрос и без «?»; «кто» сюда не входит: «Кто завтра выходит отмечаемся» — просьба
const CHECKIN_ASK = ['зачем', 'почему', 'когда', 'где', 'сколько', 'разве', 'подскажите'];

function nearCheckin(tok, word) {
  if (tok === word) return true;
  // без проверки первой буквы: «атмечаемся» — тоже опечатка
  const allowed = word.length >= 8 ? 2 : 1;
  return Math.abs(tok.length - word.length) <= allowed && lev(tok, word) <= allowed;
}

// Число людей в тексте («12 человек», «15 чел») — верный признак настоящей отметки
const HEADCOUNT = /\d+\s*(сотрудник|человек|чел(?![а-я])|людей|работник)/;
const hasHeadcount = (text) => HEADCOUNT.test(normalize(text).replace(/[*_~]/g, ''));

// Приводим написание: «о т м е ч а е м с я», «отмечаемсяяя», «отмечаемся21», otmechaemsya
function tidyCheckin(text) {
  return normalize(String(text || '').normalize('NFKC'))
    .replace(/(^|[^a-z])ot?me(?:ch|4|c)ay?em(?:sya|sia|sa|cya|cia)(?![a-z])/g, '$1отмечаемся')
    .replace(/(^|[^а-я])((?:[а-я][ ]){6,}[а-я])(?![а-я])/g, (_, a, w) => a + w.split(' ').join(''))
    .replace(/([а-я])\1{2,}/g, '$1')
    .replace(/([а-я])(\d)/g, '$1 $2')
    .replace(/(\d)([а-я])/g, '$1 $2');
}

// Каждую фразу смотрим отдельно: вопрос или «снимаем» в соседней фразе отметку не отменяют
// («Отмечаемся 12 человек. Кто не сможет?»).
function matchCheckin(text) {
  const t = tidyCheckin(text);
  const strong = hasHeadcount(t);
  const all = tokenize(t).filter((x) => !x.startsWith('@'));
  if (all.length <= 5 && all.some((w) => CHECKIN_CANCEL.includes(w))) return null; // «Отмена. Отмечаемся завтра»
  for (const part of t.split(/(?<=[!?\n])|(?<=\.)(?=\s|$)/)) {
    const hit = matchCheckinPhrase(part, strong);
    if (hit) return hit;
  }
  return null;
}

// strong — в сообщении названо число людей: тогда вопрос и слово отмены ПОСЛЕ «отмечаемся» не мешают
function matchCheckinPhrase(t, strong) {
  if (!t.trim() || (t.includes('?') && !strong)) return null;
  let words = tokenize(t).filter((x) => !x.startsWith('@'));
  if (!words.length) return null;
  if (strong) {
    const at = words.findIndex((w) => !CHECKIN_PAST.includes(w) && CHECKIN.some((c) => nearCheckin(w, c)));
    if (at >= 0) words = words.slice(0, at + 1);
    if (at > 0 && t.includes('?') && words.some((w) => QUESTION.includes(w))) return null; // «когда отмечаемся, 21 человек?»
  }
  // кусок разорванного слова («отмеча» из «отмеча емся») похож на «отмена» — это не отмена
  const gluedPart = (j) => [words[j - 1] + words[j], words[j] + (words[j + 1] || '')].some((g) => g.length >= 8 && g.length <= 12 && CHECKIN.some((c) => nearCheckin(g, c)));
  if (words.some((w, j) => inList(w, CHECKIN_CANCEL) && !gluedPart(j))) return null;
  const i = words.findIndex(
    (w) =>
      !CHECKIN_PAST.includes(w) &&
      !/(лся|лись|лась|ться|тесь)$/.test(w) && // прошедшее время и «отметиться», «отметьтесь»
      CHECKIN.some((c) => nearCheckin(w, c))
  );
  if (i >= 0) {
    if (i > 0 && ['не', 'нет'].includes(words[i - 1])) return null;
    // вопрос ищем в своей части фразы: «напишу, когда выезжать, отмечаемся» — просьба
    const clause = tokenize(t.split(/[,;:]/).find((c) => tokenize(c).includes(words[i])) || '');
    if (!strong && (clause.includes('ли') || clause.slice(0, clause.indexOf(words[i])).some((w) => CHECKIN_ASK.includes(w)))) return null;
    return 'отмечаемся';
  }
  // слово разорвано пробелом: «от ечаемся», «отмеча емся», «отмеч аемся» — склеиваем соседние куски
  for (let j = 0; j + 1 < words.length; j++) {
    for (const glued of [words[j] + words[j + 1], words[j] + words[j + 1] + (words[j + 2] || '')]) {
      if (glued.length < 8 || glued.length > 12) continue;
      if (CHECKIN.some((c) => nearCheckin(glued, c))) {
        if (j > 0 && ['не', 'нет'].includes(words[j - 1])) return null;
        return 'отмечаемся';
      }
    }
  }
  return null;
}

// «похоже на отмечаемся»: детектор не сработал, но есть кусок слова («атмечаимся», «отмеч…»)
// или число людей и прибытие («15 человеков, прибытие в ночь») — для подсказки с кнопкой «Поставить лайк»
function looksLikeCheckin(text) {
  const t = tidyCheckin(text);
  if (!t.trim() || t.length > 200 || matchCheckin(text)) return false;
  const words = tokenize(t).filter((x) => !x.startsWith('@'));
  if (t.includes('?')) {
    // «Отмечаемся, кто завтра выходит?» — слово есть, но спрашивают: решает человек
    const i = words.findIndex((w) => !CHECKIN_PAST.includes(w) && !/(лся|лись|лась|ться|тесь)$/.test(w) && CHECKIN.some((c) => nearCheckin(w, c)));
    return i >= 0 && !words.slice(0, i).some((w) => QUESTION.includes(w) || ['не', 'нет'].includes(w));
  }
  if (words.some((w) => inList(w, CHECKIN_CANCEL) || CHECKIN_PAST.includes(w))) return false;
  const piece = words.some((w) => w.length >= 5 && /^[оа]т/.test(w) && CHECKIN.some((c) => lev(w, c) <= 3));
  const people = /\d+\s*(сотрудник|человек|чел(?![а-я])|людей)/.test(t);
  const arrival = words.some((w) => w.startsWith('прибыти') || w.startsWith('фур'));
  return piece || (people && arrival);
}

// ---------- время из вызова: «быть на СЦ в 9.00» → [{ h: 9, m: 0 }] ----------
// Сначала берём время с предлогом («в 9.00», «к 8:30», «до 10 утра», «в 9»), иначе любое «9.00».
// Даты вида «11.12.2026» не считаются временем. «не в 9, а в 8» → только 8.
// «завтра/послезавтра» → day: 1/2; «через 30 минут / через час / через 2 часа» → { relMin }.
// Голый час без минут («в 9», «к 7») — только если дальше конец фразы или слово про время/сбор,
// чтобы «к 3 воротам», «в 2 группы» не стали временем.
const HOUR_NEXT = ['быть', 'будьте', 'быт', 'на', 'всем', 'все', 'без', 'утром', 'утра', 'вечером', 'вечера', 'ночью', 'ночи',
  'дня', 'завтра', 'сегодня', 'ждем', 'ждут', 'жду', 'сбор', 'часов', 'часа', 'час', 'ч', 'выезд', 'выезжаем', 'нужно', 'надо', 'и', 'а', 'или'];
function extractTimes(text) {
  const t = normalize(text);
  const withPrep = [];
  const plain = [];
  const day = /(^|[^а-я])послезавтра([^а-я]|$)/.test(t) ? 2 : /(^|[^а-я])завтра([^а-я]|$)/.test(t) ? 1 : undefined;
  const add = (list, h, min, at) => {
    // «не в 9» — время отменено
    if (/(^|[^а-я])не\s*$/.test(t.slice(Math.max(0, at - 4), at))) return;
    list.push(day === undefined ? { h, m: min } : { h, m: min, day });
  };
  const adjust = (h, word) => ((word === 'вечера' || word === 'дня') && h < 12 ? h + 12 : word === 'ночи' && h === 12 ? 0 : h);
  const re = /(^|[^0-9.])(в|к|до|на)?\s*([01]?[0-9]|2[0-3])[.:]([0-5][0-9])(?![0-9]|\.[0-9])/g;
  let m;
  while ((m = re.exec(t))) add(m[2] ? withPrep : plain, +m[3], +m[4], m.index + m[1].length);
  // голый час с предлогом: «в 9», «к 7 утра», «до 10 часов», «в 8 вечера»
  const re2 = /(^|[^а-я0-9])(в|к|до)\s*([01]?[0-9]|2[0-3])(?![0-9.:])\s*([а-я]+)?/g;
  while ((m = re2.exec(t))) {
    const word = (m[4] || '').replace(/\.$/, '');
    if (word && !HOUR_NEXT.includes(word)) continue;
    add(withPrep, adjust(+m[3], word), 0, m.index + m[1].length);
  }
  // относительное время: «через 30 минут», «через час», «через 2 часа», «через полчаса»
  const re3 = /через\s*(пол\s*часа|полчаса|час(?![а-я])|(\d{1,3})\s*(мин|минут[а-я]*|ч|час[а-я]*))/g;
  while ((m = re3.exec(t))) {
    let rel;
    if (/пол/.test(m[1])) rel = 30;
    else if (!m[2]) rel = 60;
    else rel = /^ч|^час/.test(m[3]) ? +m[2] * 60 : +m[2];
    if (rel > 0 && rel <= 24 * 60) withPrep.push({ relMin: rel });
  }
  return withPrep.length ? withPrep : plain;
}

// ---------- отмена вызова: «Отбой», «выезд отменяется», «не выезжаем» ----------
// Только короткие сообщения без вопроса; само решение (выключать ли) — за человеком.
function matchCancel(text) {
  const t = normalize(text);
  if (!t.trim() || t.includes('?') || t.length > 150) return null;
  const words = tokenize(t).filter((x) => !x.startsWith('@'));
  if (words.some((w) => inList(w, CANCEL) || /^отмен/.test(w))) return 'отмена';
  for (let i = 1; i < words.length; i++) {
    if (['не', 'нет'].includes(words[i - 1]) && (inList(words[i], DEPART) || ['едем', 'выезжать', 'ехать', 'нужно', 'надо'].includes(words[i]))) {
      if (words[i] === 'нужно' || words[i] === 'надо') {
        if (!words.slice(i + 1, i + 3).some((w) => ['ехать', 'выезжать', 'быть', 'приезжать'].includes(w))) continue;
      }
      return 'не выезжаем';
    }
  }
  return null;
}

// ---------- «похоже на вызов»: рабочие слова есть, а правило не сработало ----------
// Для тихой подсказки в Telegram с кнопкой «Это вызов — разбуди».
const HINT = ['сц', 'склад', 'тс', 'фура', 'фуру', 'фуры', 'граница', 'границу', 'границы', 'выезд', 'сбор', 'прибыл', 'прибыла', 'прибыли', 'подъезжает', 'подъезжаем'];
function looksLikeCall(text) {
  const t = normalize(text);
  if (!t.trim() || t.includes('?') || t.length > 200) return false;
  if (match(text) || matchCheckin(text) || matchCancel(text)) return false;
  const words = tokenize(t).filter((x) => !x.startsWith('@'));
  const hint = words.some((w) => HINT.includes(w) || inList(w, DEPART) || isTown(w) || w.startsWith('границ'));
  const urgent = /@\s?(все|всем)/.test(t) || extractTimes(text).length > 0 ||
    words.some((w) => inList(w, BE) || inList(w, PASSED_TOWN) || inList(w, HURRY) || inList(w, WAIT) || ARRIVED.includes(w));
  return (hint && urgent) || words.some(isTown); // любое упоминание посёлка — уже повод проверить

}

module.exports = { hasHeadcount, match, matchCheckin, matchCancel, looksLikeCall, looksLikeCheckin, normalize, extractTimes };
