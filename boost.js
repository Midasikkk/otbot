'use strict';
// Режим ускорения перед «отмечаемся» (сигнал — любое сообщение в группе-напоминалке):
// (высокий приоритет процесса бот ставит себе всегда, при запуске — raisePriority в index.js)
//   • пауза программ, которые качают (Steam, торренты и т. п. из alarm.json: boost_pause) —
//     канал свободен, пинг меньше. Steam не трогаем, если из него запущена игра;
//   • остановка служб загрузки обновлений Windows (BITS, оптимизация доставки).
// Всё возвращается назад после отметки или по таймеру; приостановленные PID записаны в файл,
// и если бот упадёт, при следующем запуске они будут возобновлены.
const fs = require('fs');
const path = require('path');
const fscache = require('./fscache');
const proc = require('./proc'); // запуск PowerShell не останавливает бота

const STATE_FILE = path.join(__dirname, 'boost_state.json');
const WIN_SERVICES = ['BITS', 'DoSvc'];
// игра из Steam — процесс, запущенный из папки steamapps\common (моды вроде Millennium игрой не считаются)
const STEAM_GAME_PATH = /\\steamapps\\common\\/i;

// NtSuspendProcess / NtResumeProcess через PowerShell (в Node нет встроенного способа)
const PS_SUSPEND = `
$sig = '[DllImport("ntdll.dll")] public static extern int NtSuspendProcess(IntPtr h); [DllImport("ntdll.dll")] public static extern int NtResumeProcess(IntPtr h);'
$nt = Add-Type -MemberDefinition $sig -Name Nt -Namespace B -PassThru
foreach ($id in $env:BOOST_PIDS.Split(',')) {
  try { $p = [System.Diagnostics.Process]::GetProcessById([int]$id); if ($env:BOOST_OP -eq 'suspend') { [void]$nt::NtSuspendProcess($p.Handle) } else { [void]$nt::NtResumeProcess($p.Handle) }; Write-Output "ok $id" } catch { Write-Output "fail $id" }
}`;

function ps(script, env = {}) {
  return proc.run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { env: { ...process.env, ...env }, timeout: 30000 }).then((r) => r.out);
}

// [{ pid, name, exe }] всех процессов
async function processes() {
  const out = await ps('Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId)|$($_.Name)|$($_.ExecutablePath)" }');
  return out.split(/\r?\n/).map((l) => l.split('|')).filter((x) => x.length === 3).map(([pid, name, exe]) => ({ pid: +pid, name, exe }));
}

let state = { until: 0, pids: [], services: [] };
let timer = null;
let log = () => {};

function save() {
  fscache.writeText(STATE_FILE, JSON.stringify(state));
}

function active() {
  return state.until > Date.now();
}

// start(минуты, список имён процессов для паузы) → { paused: [...имена], services: [...], extended: bool }
async function start(minutes, pauseNames, logFn) {
  if (logFn) log = logFn;
  const until = Date.now() + minutes * 60 * 1000;
  const extended = active();
  state.until = Math.max(state.until, until);
  clearTimeout(timer);
  timer = setTimeout(() => stop('время вышло'), state.until - Date.now());
  timer.unref && timer.unref();
  if (extended) {
    save();
    return { extended: true, paused: [], services: [] };
  }
  // 1. пауза качающих программ
  const want = (pauseNames || []).map((n) => String(n).toLowerCase().replace(/\.exe$/, '')).filter(Boolean);
  let paused = [];
  if (want.length) {
    const all = await processes();
    const gameRunning = all.some((p) => STEAM_GAME_PATH.test(p.exe || ''));
    const targets = all.filter((p) => {
      const n = p.name.toLowerCase().replace(/\.exe$/, '');
      if (!want.includes(n)) return false;
      if (n.startsWith('steam') && gameRunning) return false; // играешь — Steam и так не качает, а пауза может уронить игру
      return p.pid !== process.pid;
    });
    if (targets.length) {
      const out = await ps(PS_SUSPEND, { BOOST_PIDS: targets.map((t) => t.pid).join(','), BOOST_OP: 'suspend' });
      const ok = new Set(out.split(/\r?\n/).filter((l) => l.startsWith('ok ')).map((l) => +l.slice(3)));
      state.pids = targets.filter((t) => ok.has(t.pid)).map((t) => t.pid);
      paused = [...new Set(targets.filter((t) => ok.has(t.pid)).map((t) => t.name))];
    }
    if (gameRunning && want.some((n) => n.startsWith('steam'))) paused.push('(Steam не трогаю — запущена игра)');
  }
  // 2. службы загрузки обновлений Windows
  const svcOut = await ps(
    `foreach ($n in '${WIN_SERVICES.join("','")}') { $s = Get-Service $n -ErrorAction SilentlyContinue; if ($s -and $s.Status -eq 'Running') { try { Stop-Service $n -Force -ErrorAction Stop; Write-Output $n } catch {} } }`
  );
  state.services = svcOut.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
  save();
  return { extended: false, paused, services: state.services };
}

// Вернуть всё как было. Службы обновлений не запускаем — Windows запустит их сама, когда нужно.
async function stop(why) {
  clearTimeout(timer);
  const had = state.until > 0;
  const pids = state.pids;
  state.until = 0;
  state.pids = [];
  state.services = [];
  if (pids.length) await ps(PS_SUSPEND, { BOOST_PIDS: pids.join(','), BOOST_OP: 'resume' });
  save();
  if (had) log(`⚡ Режим ускорения выключен (${why})${pids.length ? ` — загрузки возобновлены (${pids.length} процессов)` : ''}`);
  return had;
}

// При запуске бота: если прошлый раз упал посреди ускорения — возобновить приостановленное
async function recover(logFn) {
  if (logFn) log = logFn;
  try {
    const s = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (s && Array.isArray(s.pids) && s.pids.length) {
      await ps(PS_SUSPEND, { BOOST_PIDS: s.pids.join(','), BOOST_OP: 'resume' });
      log(`⚡ Возобновил процессы, приостановленные до перезапуска бота (${s.pids.length})`);
    }
  } catch {
    /* файла нет */
  }
  state = { until: 0, pids: [], services: [] };
  save();
}

module.exports = { start, stop, active, recover, until: () => state.until };
