# Трей-приложение для WhatsApp-бота «отъебот».
# Запускается батником с рабочего стола. Окна не показывает — только иконку в трее.

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$ErrorActionPreference = 'Stop'

$dir         = Split-Path -Parent $MyInvocation.MyCommand.Path
$botScript   = Join-Path $dir 'index.js'
$outLog      = Join-Path $dir 'console.log'
$errLog      = Join-Path $dir 'console.err.log'
$activityLog = Join-Path $dir 'activity.log'
$trayLog     = Join-Path $dir 'tray.log'
$iconPath    = Join-Path $dir 'icon.ico'

function Write-TrayLog($msg) {
  try {
    $line = '[{0}] {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $msg
    Add-Content -Path $trayLog -Value $line -Encoding UTF8
  } catch { }
}

# ---------- один экземпляр трея ----------
$mutex = New-Object System.Threading.Mutex($false, 'Local\WaLikeBotTray')
if (-not $mutex.WaitOne(0)) {
  [System.Windows.Forms.MessageBox]::Show('Бот уже запущен в трее (иконка рядом с часами).', 'WhatsApp-бот') | Out-Null
  exit
}

# ---------- где node ----------
function Find-Node {
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  $candidates = @(
    (Join-Path $env:ProgramFiles 'nodejs\node.exe'),
    (Join-Path ${env:ProgramFiles(x86)} 'nodejs\node.exe'),
    (Join-Path $env:LOCALAPPDATA 'Programs\nodejs\node.exe')
  )
  foreach ($p in $candidates) { if ($p -and (Test-Path $p)) { return $p } }
  return $null
}

$node = Find-Node
if (-not $node) {
  [System.Windows.Forms.MessageBox]::Show('Не найден node.exe. Установите Node.js.', 'WhatsApp-бот') | Out-Null
  exit
}

# ---------- управление процессом ----------
$script:botProc  = $null
$script:stopping = $false

function Stop-Tree([int]$procId) {
  Get-CimInstance Win32_Process -Filter "ParentProcessId=$procId" -ErrorAction SilentlyContinue |
    ForEach-Object { Stop-Tree ([int]$_.ProcessId) }
  Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue
}

function Start-Bot {
  try {
    $script:botProc = Start-Process -FilePath $node `
      -ArgumentList ('"{0}"' -f $botScript) `
      -WorkingDirectory $dir -WindowStyle Hidden `
      -RedirectStandardOutput $outLog -RedirectStandardError $errLog `
      -PassThru
    Write-TrayLog "бот запущен, PID $($script:botProc.Id)"
  } catch {
    Write-TrayLog "ошибка запуска: $_"
  }
}

function Stop-Bot {
  if ($script:botProc -and -not $script:botProc.HasExited) {
    try {
      Stop-Tree ([int]$script:botProc.Id)
      Write-TrayLog 'бот остановлен'
    } catch {
      Write-TrayLog "ошибка остановки: $_"
    }
  }
  $script:botProc = $null
}

# Сообщение в Telegram (настройки из общего ..\config.json; нет файла — тихо пропускаем)
$script:lastTgSent = [datetime]::MinValue
function Send-Telegram($text) {
  # не чаще раза в 10 минут: при цикле падений не засыпаем чат
  if (((Get-Date) - $script:lastTgSent).TotalMinutes -lt 10) { return }
  $script:lastTgSent = Get-Date
  try {
    $cfgFile = Join-Path (Split-Path -Parent $dir) 'config.json'
    if (-not (Test-Path $cfgFile)) { return }
    $cfg = Get-Content $cfgFile -Raw -Encoding UTF8 | ConvertFrom-Json
    $chat = if ($cfg.notify_chat_id) { $cfg.notify_chat_id } else { @($cfg.allowed_user_ids)[0] }
    if (-not $cfg.token -or -not $chat) { return }
    $cfg | Add-Member -NotePropertyName chatId -NotePropertyValue $chat -Force
    $body = @{ chat_id = [string]$cfg.chatId; text = $text } | ConvertTo-Json -Compress
    Invoke-RestMethod -Uri ("https://api.telegram.org/bot{0}/sendMessage" -f $cfg.token) -Method Post `
      -ContentType 'application/json; charset=utf-8' -Body ([System.Text.Encoding]::UTF8.GetBytes($body)) `
      -TimeoutSec 8 | Out-Null
  } catch {
    Write-TrayLog "не удалось отправить в Telegram: $($_.Exception.Message)"
  }
}

function Open-File($filePath) {
  if (-not (Test-Path $filePath)) { New-Item -ItemType File -Path $filePath -Force | Out-Null }
  Start-Process notepad.exe -ArgumentList ('"{0}"' -f $filePath)
}

# ---------- если бот уже запущен (например, задачей при старте Windows) ----------
# Бот может стартовать раньше трея (задача планировщика при загрузке Windows, до входа в систему).
# Тогда трей к нему «подключается»: показывает значок и управляет ловлей через control.json,
# но сам бота не запускает и при выходе не останавливает.
$lockFile = Join-Path $dir 'bot.lock'
function Get-AttachedPid {
  try {
    $p = [int]((Get-Content $lockFile -Raw -ErrorAction Stop).Trim())
    $proc = Get-Process -Id $p -ErrorAction Stop
    if ($proc.ProcessName -eq 'node') { return $p }
  } catch { }
  return 0
}
$script:attachedPid = Get-AttachedPid
if ($script:attachedPid) {
  Write-TrayLog "бот уже работает (PID $($script:attachedPid), запущен до трея) — подключаюсь"
}

# ---------- состояние ловли (общий файл control.json с PcBot / Telegram) ----------
$controlFile = Join-Path $dir 'control.json'

function Read-Catching {
  # true = ловля идёт. Нет файла или поля enabled — считаем, что идёт.
  try {
    if (-not (Test-Path $controlFile)) { return $true }
    $c = Get-Content $controlFile -Raw -Encoding UTF8 | ConvertFrom-Json
    return ($c.enabled -ne $false)
  } catch { return $true }
}

function Write-Catching([bool]$enabled) {
  # меняем только enabled, остальное (delay_ms) сохраняем; пишем без BOM и атомарно
  $obj = [ordered]@{}
  try {
    if (Test-Path $controlFile) {
      $c = Get-Content $controlFile -Raw -Encoding UTF8 | ConvertFrom-Json
      $c.PSObject.Properties | ForEach-Object { $obj[$_.Name] = $_.Value }
    }
  } catch { }
  $obj['enabled'] = $enabled
  $tmp = $controlFile + '.tmp'
  [System.IO.File]::WriteAllText($tmp, ($obj | ConvertTo-Json -Compress), (New-Object System.Text.UTF8Encoding($false)))
  if (Test-Path $controlFile) { [System.IO.File]::Replace($tmp, $controlFile, $null) }
  else { [System.IO.File]::Move($tmp, $controlFile) }
}

# ---------- оформление (TrayUi.cs: иконка-лайк и тёмное меню) ----------
$script:uiOk = $false
try {
  Add-Type -TypeDefinition (Get-Content (Join-Path $dir 'TrayUi.cs') -Raw -Encoding UTF8) `
    -ReferencedAssemblies System.Windows.Forms, System.Drawing
  $script:uiOk = $true
} catch {
  Write-TrayLog "не удалось собрать оформление трея, использую обычное: $($_.Exception.Message)"
}

$script:catching = Read-Catching

# ---------- иконка в трее ----------
if ($script:uiOk) {
  $iconOn  = [ThumbIcon]::ToIcon([ThumbIcon]::Render(32, $true,  $true))   # жёлтый лайк + зелёная точка
  $iconOff = [ThumbIcon]::ToIcon([ThumbIcon]::Render(32, $false, $true))   # серый лайк + красная точка
} else {
  $iconOn = if (Test-Path $iconPath) { New-Object System.Drawing.Icon $iconPath } else { [System.Drawing.SystemIcons]::Application }
  $iconOff = $iconOn
}

$ni = New-Object System.Windows.Forms.NotifyIcon
$ni.Icon = if ($script:catching) { $iconOn } else { $iconOff }
$ni.Text = if ($script:catching) { 'Отъебот: ловля идёт' } else { 'Отъебот: ловля остановлена' }
$ni.Visible = $true

# Windows 11 по умолчанию прячет новые значки в скрытую область (стрелка ^).
# Помечаем значок как «показывать всегда» (Параметры → Панель задач → Другие значки в трее).
function Set-TrayIconPromoted {
  try {
    $root = 'HKCU:\Control Panel\NotifyIconSettings'
    if (-not (Test-Path $root)) { return }
    Get-ChildItem $root | ForEach-Object {
      $p = Get-ItemProperty -Path $_.PSPath -ErrorAction SilentlyContinue
      if ($p.ExecutablePath -and $p.ExecutablePath -like '*\powershell.exe' -and $p.IsPromoted -ne 1) {
        Set-ItemProperty -Path $_.PSPath -Name IsPromoted -Value 1 -Type DWord
        Write-TrayLog 'значок в трее закреплён (всегда виден)'
      }
    }
  } catch {
    Write-TrayLog "не удалось закрепить значок: $_"
  }
}
Start-Sleep -Milliseconds 1000   # записи об иконке появляются в реестре не сразу
# Значок остаётся в скрытой области (^): автозакрепление отключено по просьбе владельца.
# Set-TrayIconPromoted

# ---------- меню ----------
$menu = New-Object System.Windows.Forms.ContextMenuStrip
$menu.ShowImageMargin = $false
$menu.Font = New-Object System.Drawing.Font('Segoe UI', 10)
$menu.MinimumSize = New-Object System.Drawing.Size(262, 0)
$menu.Padding = New-Object System.Windows.Forms.Padding(4, 6, 4, 6)
if ($script:uiOk) {
  $renderer = New-Object DiscordRenderer
  $renderer.HeaderIcon = [ThumbIcon]::Render(52, $true, $false)
  $menu.Renderer = $renderer
  $menu.Add_Opened({ [Dwm]::RoundCorners($menu.Handle) })   # скруглённые углы (Windows 11)
}

function Add-MenuItem([string]$text, [string]$tag, [int]$height) {
  $item = New-Object System.Windows.Forms.ToolStripMenuItem $text
  $item.Tag = $tag
  $item.AutoSize = $false
  $item.Size = New-Object System.Drawing.Size(250, $height)
  $menu.Items.Add($item) | Out-Null
  return $item
}
function Add-MenuSeparator {
  $menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator)) | Out-Null
}

$miHeader = Add-MenuItem 'отъебот' 'header' 46
$miHeader.Font = New-Object System.Drawing.Font('Segoe UI Semibold', 11)
$miState = Add-MenuItem 'Ловля идёт' 'state-on' 26
$miState.Font = New-Object System.Drawing.Font('Segoe UI', 9)
Add-MenuSeparator

$miToggle = Add-MenuItem 'Переключение ловли' 'toggle-on' 40
$miToggle.TextAlign = [System.Drawing.ContentAlignment]::MiddleCenter
Add-MenuSeparator

$miActivity = Add-MenuItem 'Журнал реакций' '' 34
$miActivity.Add_Click({ Open-File $activityLog })
$miFolder = Add-MenuItem 'Папка бота' '' 34
$miFolder.Add_Click({ Start-Process explorer.exe -ArgumentList ('"{0}"' -f $dir) })
Add-MenuSeparator
$miExit = Add-MenuItem 'Выход' 'danger' 34

# Приводит иконку, подсказку и меню в соответствие с состоянием ловли.
function Update-TrayState {
  $on = $script:catching
  $ni.Icon = if ($on) { $iconOn } else { $iconOff }
  $ni.Text = if ($on) { 'Отъебот: ловля идёт' } else { 'Отъебот: ловля остановлена' }
  $miState.Text = if ($on) { 'Ловля идёт' } else { 'Ловля остановлена' }
  $miState.Tag = if ($on) { 'state-on' } else { 'state-off' }
  $miToggle.Tag = if ($on) { 'toggle-on' } else { 'toggle-off' }
  if (-not $script:uiOk) {
    # без собственной отрисовки цветных точек нет — показываем состояние в тексте
    $miToggle.Text = if ($on) { 'Переключение ловли (идёт)' } else { 'Переключение ловли (остановлена)' }
  }
  $menu.Invalidate()
}
Update-TrayState

$miToggle.Add_Click({
  $script:catching = -not $script:catching
  try { Write-Catching $script:catching } catch { Write-TrayLog "не удалось записать control.json: $($_.Exception.Message)" }
  Update-TrayState
  Write-TrayLog ('ловля из трея: ' + $(if ($script:catching) { 'включена' } else { 'остановлена' }))
})

$miExit.Add_Click({
  $script:stopping = $true
  $timer.Stop()
  $watcher.EnableRaisingEvents = $false
  Stop-Bot
  $ni.Visible = $false
  $ni.Dispose()
  Write-TrayLog 'выход'
  [System.Windows.Forms.Application]::Exit()
})

$ni.ContextMenuStrip = $menu
$ni.Add_DoubleClick({ Open-File $activityLog })

# ---------- синхронизация с Telegram ----------
# PcBot меняет ловлю через control.json. Файл не опрашиваем: подписываемся на его изменение
# (FileSystemWatcher), пока файл не трогают, трей не делает ничего.
function Sync-Catching {
  try {
    $now = Read-Catching
    if ($now -ne $script:catching) {
      $script:catching = $now
      Update-TrayState
      Write-TrayLog ('ловля изменена снаружи (Telegram): ' + $(if ($now) { 'включена' } else { 'остановлена' }))
    }
  } catch { }
}

# Невидимый элемент нужен, чтобы события файла приходили в поток интерфейса, где живёт значок.
$syncHost = New-Object System.Windows.Forms.Control
[void]$syncHost.Handle
$watcher = New-Object System.IO.FileSystemWatcher $dir, 'control.json'
$watcher.NotifyFilter = [System.IO.NotifyFilters]'LastWrite, FileName, Size'
$watcher.SynchronizingObject = $syncHost
$watcher.Add_Changed({ Sync-Catching })
$watcher.Add_Created({ Sync-Catching })
$watcher.Add_Renamed({ Sync-Catching })   # запись через control.json.tmp + замена
$watcher.Add_Deleted({ Sync-Catching })
$watcher.EnableRaisingEvents = $true

# ---------- автоперезапуск при падении ----------
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 5000
$timer.Add_Tick({
  if ($script:stopping) { return }
  if ($script:attachedPid) {
    # бот запущен не нами — следим, жив ли он; если пропал, дальше работаем как обычно
    if (Get-Process -Id $script:attachedPid -ErrorAction SilentlyContinue) { return }
    Write-TrayLog "подключённый бот (PID $($script:attachedPid)) пропал — запускаю свой"
    $script:attachedPid = 0
    Start-Bot
    return
  }
  if (-not $script:botProc -or $script:botProc.HasExited) {
    $code = if ($script:botProc) { $script:botProc.ExitCode } else { $null }
    $codeText = if ("$code" -ne '') { "$code" } else { 'неизвестен' }
    Write-TrayLog "бот не работает (код выхода: $codeText), перезапуск"
    # код 0 — штатная остановка; всё остальное — падение, о нём сообщаем в Telegram
    if ($script:botProc -and "$code" -ne '0') {
      if ("$code" -eq '') {
        # кода нет: процесс закрыли снаружи (Диспетчер задач, Stop-Process) или он исчез без следа
        Send-Telegram '🟠 отъебот был закрыт принудительно (код завершения неизвестен). Трей перезапускает его.'
      } else {
        # код есть и он не 0: бот сам завершился с ошибкой
        Send-Telegram ("🔴 отъебот завершился с ошибкой (код {0}). Трей перезапускает его." -f $code)
      }
    }
    Start-Bot
  }
})
$timer.Start()

# ---------- поехали ----------
Write-TrayLog 'трей запущен'
if (-not $script:attachedPid) {
  Start-Bot
  $ni.ShowBalloonTip(4000, 'WhatsApp-бот', 'Запущен. Следит за словом «отмечаемся».', [System.Windows.Forms.ToolTipIcon]::Info)
}

[System.Windows.Forms.Application]::Run()

$timer.Stop()
$watcher.Dispose()
$ni.Visible = $false
$ni.Dispose()
$mutex.ReleaseMutex()
