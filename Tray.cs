// Трей отъебота — лёгкая замена tray.ps1 (≈20 МБ памяти вместо ≈230 у PowerShell).
// Логика та же, оформление то же (TrayUi.cs). Сборка: build_tray.bat → otbot-tray.exe.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Text;
using System.Threading;
using System.Runtime.InteropServices;
using System.Web.Script.Serialization;
using System.Windows.Forms;

public static class OtbotTray
{
    static string dir, botScript, activityLog, trayLog, controlFile, lockFile, node;
    static Process botProc;
    static bool stopping, catching, uiOk;
    static int attachedPid;
    static DateTime lastTgSent = DateTime.MinValue;
    static NotifyIcon ni;
    static ContextMenuStrip menu;
    static ToolStripMenuItem miState, miToggle;
    static Icon iconOn, iconOff;
    static System.Windows.Forms.Timer timer;
    static FileSystemWatcher watcher;
    static readonly JavaScriptSerializer Json = new JavaScriptSerializer();

    static void Log(string msg)
    {
        try { File.AppendAllText(trayLog, "[" + DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + "] " + msg + "\r\n", new UTF8Encoding(false)); }
        catch { }
    }

    static string FindNode()
    {
        var c = new List<string>();
        foreach (var p in (Environment.GetEnvironmentVariable("PATH") ?? "").Split(';'))
            if (p.Trim() != "") c.Add(Path.Combine(p.Trim(), "node.exe"));
        c.Add(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), @"nodejs\node.exe"));
        c.Add(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), @"Programs\nodejs\node.exe"));
        foreach (var p in c) { try { if (File.Exists(p)) return p; } catch { } }
        return null;
    }

    // ---------- процесс бота ----------
    static void StartBot()
    {
        try
        {
            // через cmd: вывод в console.log / console.err.log, код выхода cmd = код выхода node
            var psi = new ProcessStartInfo("cmd.exe",
                "/d /c \"\"" + node + "\" \"" + botScript + "\" >console.log 2>console.err.log\"")
            { WorkingDirectory = dir, UseShellExecute = false, CreateNoWindow = true };
            botProc = Process.Start(psi);
            Log("бот запущен, PID " + botProc.Id);
        }
        catch (Exception e) { Log("ошибка запуска: " + e.Message); }
    }

    static void StopBot()
    {
        try
        {
            if (botProc != null && !botProc.HasExited)
            {
                var k = Process.Start(new ProcessStartInfo("taskkill.exe", "/T /F /PID " + botProc.Id) { UseShellExecute = false, CreateNoWindow = true });
                k.WaitForExit(10000);
                Log("бот остановлен");
            }
        }
        catch (Exception e) { Log("ошибка остановки: " + e.Message); }
        botProc = null;
    }

    static int GetAttachedPid()
    {
        try
        {
            int p = int.Parse(File.ReadAllText(lockFile).Trim());
            if (Process.GetProcessById(p).ProcessName.Equals("node", StringComparison.OrdinalIgnoreCase)) return p;
        }
        catch { }
        return 0;
    }

    // ---------- память отъеботов не выгружается на диск ----------
    // Если Windows при нехватке ОЗУ выгрузит часть бота в файл подкачки, а диск в этот момент
    // завис под нагрузкой, бот ждал бы диск. Жёсткий минимум рабочего набора держит его в ОЗУ.
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr OpenProcess(int access, bool inherit, int pid);
    [DllImport("kernel32.dll")]
    static extern bool CloseHandle(IntPtr h);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetProcessWorkingSetSizeEx(IntPtr h, UIntPtr min, UIntPtr max, int flags);
    const int PROCESS_SET_QUOTA = 0x0100, PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
    const int QUOTA_LIMITS_HARDWS_MIN_ENABLE = 0x1, QUOTA_LIMITS_HARDWS_MAX_DISABLE = 0x8;
    const long PIN_BYTES = 256L * 1024 * 1024; // бот занимает ~100–140 МБ — с запасом
    static readonly HashSet<int> pinned = new HashSet<int>();

    static void PinPid(int pid)
    {
        if (pid == 0 || pinned.Contains(pid)) return;
        pinned.Add(pid);
        IntPtr h = OpenProcess(PROCESS_SET_QUOTA | PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
        if (h == IntPtr.Zero) { Log("не удалось закрепить память PID " + pid + " (нет доступа)"); return; }
        bool ok = SetProcessWorkingSetSizeEx(h, new UIntPtr((ulong)PIN_BYTES), new UIntPtr((ulong)(PIN_BYTES * 4)),
                                             QUOTA_LIMITS_HARDWS_MIN_ENABLE | QUOTA_LIMITS_HARDWS_MAX_DISABLE);
        int err = Marshal.GetLastWin32Error();
        CloseHandle(h);
        Log(ok ? "память PID " + pid + " закреплена в ОЗУ" : "не удалось закрепить память PID " + pid + " (ошибка " + err + ")");
    }

    // основной отъебот (bot.lock) и гости (profiles\*\bot.lock). Глубже не искать: в auth гостя десятки тысяч файлов,
    // а проверка идёт каждые 5 секунд. Уже закреплённый PID тоже не проверяем: имя процесса Windows ищет перебором всех.
    static void PinBots()
    {
        var locks = new List<string> { lockFile };
        try { foreach (var d in Directory.GetDirectories(Path.Combine(dir, "profiles"))) locks.Add(Path.Combine(d, "bot.lock")); } catch { }
        foreach (var f in locks)
        {
            try
            {
                if (!File.Exists(f)) continue;
                int p = int.Parse(File.ReadAllText(f).Trim());
                if (pinned.Contains(p)) continue;
                if (Process.GetProcessById(p).ProcessName.Equals("node", StringComparison.OrdinalIgnoreCase)) PinPid(p);
            }
            catch { }
        }
    }

    static bool Alive(int pid)
    {
        try { return !Process.GetProcessById(pid).HasExited; } catch { return false; }
    }

    // ---------- Telegram (настройки из ..\config.json) ----------
    static void SendTelegram(string text)
    {
        if ((DateTime.Now - lastTgSent).TotalMinutes < 10) return; // при цикле падений не засыпаем чат
        lastTgSent = DateTime.Now;
        ThreadPool.QueueUserWorkItem(_ =>
        {
            try
            {
                string cfgFile = Path.Combine(Path.GetDirectoryName(dir), "config.json");
                if (!File.Exists(cfgFile)) return;
                var cfg = Json.Deserialize<Dictionary<string, object>>(File.ReadAllText(cfgFile, Encoding.UTF8));
                object token, chat = null, ids;
                if (!cfg.TryGetValue("token", out token) || token == null) return;
                if (!cfg.TryGetValue("notify_chat_id", out chat) || chat == null)
                    if (cfg.TryGetValue("allowed_user_ids", out ids) && ids is System.Collections.ArrayList && ((System.Collections.ArrayList)ids).Count > 0)
                        chat = ((System.Collections.ArrayList)ids)[0];
                if (chat == null) return;
                ServicePointManager.SecurityProtocol = SecurityProtocolType.Tls12;
                byte[] body = Encoding.UTF8.GetBytes(Json.Serialize(new Dictionary<string, object> { { "chat_id", chat.ToString() }, { "text", text } }));
                var req = (HttpWebRequest)WebRequest.Create("https://api.telegram.org/bot" + token.ToString().Trim() + "/sendMessage");
                req.Method = "POST"; req.ContentType = "application/json; charset=utf-8"; req.Timeout = 8000;
                using (var s = req.GetRequestStream()) s.Write(body, 0, body.Length);
                req.GetResponse().Close();
            }
            catch (Exception e) { Log("не удалось отправить в Telegram: " + e.Message); }
        });
    }

    static void OpenFile(string f)
    {
        try { if (!File.Exists(f)) File.WriteAllText(f, ""); Process.Start("notepad.exe", "\"" + f + "\""); } catch { }
    }

    // ---------- ловля (control.json, общий с PcBot) ----------
    static Dictionary<string, object> ReadControl()
    {
        try
        {
            if (File.Exists(controlFile))
                return Json.Deserialize<Dictionary<string, object>>(File.ReadAllText(controlFile, Encoding.UTF8).TrimStart('\uFEFF')) ?? new Dictionary<string, object>();
        }
        catch { }
        return null;
    }

    static bool ReadCatching()
    {
        var c = ReadControl();
        object v;
        return c == null || !c.TryGetValue("enabled", out v) || !(v is bool) || (bool)v;
    }

    static void WriteCatching(bool enabled)
    {
        var c = ReadControl() ?? new Dictionary<string, object>(); // остальные поля (delay_ms…) сохраняем
        c["enabled"] = enabled;
        string tmp = controlFile + ".tmp";
        File.WriteAllText(tmp, Json.Serialize(c), new UTF8Encoding(false));
        if (File.Exists(controlFile)) File.Replace(tmp, controlFile, null); else File.Move(tmp, controlFile);
    }

    static void UpdateTrayState()
    {
        bool on = catching;
        ni.Icon = on ? iconOn : iconOff;
        ni.Text = on ? "Отъебот: ловля идёт" : "Отъебот: ловля остановлена";
        miState.Text = on ? "Ловля идёт" : "Ловля остановлена";
        miState.Tag = on ? "state-on" : "state-off";
        miToggle.Tag = on ? "toggle-on" : "toggle-off";
        if (!uiOk) miToggle.Text = on ? "Переключение ловли (идёт)" : "Переключение ловли (остановлена)";
        menu.Invalidate();
    }

    static void SyncCatching()
    {
        bool now = ReadCatching();
        if (now == catching) return;
        catching = now;
        UpdateTrayState();
        Log("ловля изменена снаружи (Telegram): " + (now ? "включена" : "остановлена"));
    }

    static ToolStripMenuItem AddItem(string text, string tag, int height)
    {
        var item = new ToolStripMenuItem(text) { Tag = tag, AutoSize = false, Size = new Size(250, height) };
        menu.Items.Add(item);
        return item;
    }

    [STAThread]
    public static void Main()
    {
        dir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\');
        botScript = Path.Combine(dir, "index.js");
        activityLog = Path.Combine(dir, "activity.log");
        trayLog = Path.Combine(dir, "tray.log");
        controlFile = Path.Combine(dir, "control.json");
        lockFile = Path.Combine(dir, "bot.lock");

        bool first;
        var mutex = new Mutex(false, @"Local\WaLikeBotTray", out first); // тот же, что у tray.ps1: два трея не запустятся
        if (!mutex.WaitOne(0))
        {
            MessageBox.Show("Бот уже запущен в трее (иконка рядом с часами).", "WhatsApp-бот");
            return;
        }
        node = FindNode();
        if (node == null) { MessageBox.Show("Не найден node.exe. Установите Node.js.", "WhatsApp-бот"); return; }

        // бот уже работает (задача при старте Windows, до входа) — подключаемся, сами не запускаем
        attachedPid = GetAttachedPid();
        if (attachedPid != 0) Log("бот уже работает (PID " + attachedPid + ", запущен до трея) — подключаюсь");

        catching = ReadCatching();
        try
        {
            iconOn = ThumbIcon.ToIcon(ThumbIcon.Render(32, true, true));   // жёлтый лайк + зелёная точка
            iconOff = ThumbIcon.ToIcon(ThumbIcon.Render(32, false, true)); // серый лайк + красная точка
            uiOk = true;
        }
        catch (Exception e)
        {
            Log("не удалось нарисовать иконку: " + e.Message);
            iconOn = iconOff = SystemIcons.Application;
        }

        ni = new NotifyIcon { Visible = true };

        menu = new ContextMenuStrip
        {
            ShowImageMargin = false,
            Font = new Font("Segoe UI", 10),
            MinimumSize = new Size(262, 0),
            Padding = new Padding(4, 6, 4, 6)
        };
        if (uiOk)
        {
            menu.Renderer = new DiscordRenderer { HeaderIcon = ThumbIcon.Render(52, true, false) };
            menu.Opened += (s, e) => Dwm.RoundCorners(menu.Handle); // скруглённые углы (Windows 11)
        }
        var miHeader = AddItem("отъебот", "header", 46);
        miHeader.Font = new Font("Segoe UI Semibold", 11);
        miState = AddItem("Ловля идёт", "state-on", 26);
        miState.Font = new Font("Segoe UI", 9);
        menu.Items.Add(new ToolStripSeparator());
        miToggle = AddItem("Переключение ловли", "toggle-on", 40);
        miToggle.TextAlign = ContentAlignment.MiddleCenter;
        menu.Items.Add(new ToolStripSeparator());
        AddItem("Журнал реакций", "", 34).Click += (s, e) => OpenFile(activityLog);
        AddItem("Папка бота", "", 34).Click += (s, e) => Process.Start("explorer.exe", "\"" + dir + "\"");
        menu.Items.Add(new ToolStripSeparator());
        var miExit = AddItem("Выход", "danger", 34);
        UpdateTrayState();

        miToggle.Click += (s, e) =>
        {
            catching = !catching;
            try { WriteCatching(catching); } catch (Exception ex) { Log("не удалось записать control.json: " + ex.Message); }
            UpdateTrayState();
            Log("ловля из трея: " + (catching ? "включена" : "остановлена"));
        };
        miExit.Click += (s, e) =>
        {
            stopping = true;
            timer.Stop();
            watcher.EnableRaisingEvents = false;
            StopBot();
            ni.Visible = false;
            Log("выход");
            Application.Exit();
        };
        ni.ContextMenuStrip = menu;
        ni.DoubleClick += (s, e) => OpenFile(activityLog);

        // PcBot меняет ловлю через control.json: подписка на изменения файла, без опроса
        var syncHost = new Control();
        var unused = syncHost.Handle;
        watcher = new FileSystemWatcher(dir, "control.json")
        {
            NotifyFilter = NotifyFilters.LastWrite | NotifyFilters.FileName | NotifyFilters.Size,
            SynchronizingObject = syncHost
        };
        watcher.Changed += (s, e) => SyncCatching();
        watcher.Created += (s, e) => SyncCatching();
        watcher.Renamed += (s, e) => SyncCatching(); // запись через control.json.tmp + замена
        watcher.Deleted += (s, e) => SyncCatching();
        watcher.EnableRaisingEvents = true;

        // автоперезапуск при падении
        timer = new System.Windows.Forms.Timer { Interval = 5000 };
        timer.Tick += (s, e) =>
        {
            if (stopping) return;
            PinBots();
            if (attachedPid != 0)
            {
                if (Alive(attachedPid)) return;
                Log("подключённый бот (PID " + attachedPid + ") пропал — запускаю свой");
                attachedPid = 0;
                StartBot();
                return;
            }
            if (botProc == null || botProc.HasExited)
            {
                string code = "неизвестен";
                try { if (botProc != null && botProc.ExitCode != -1) code = botProc.ExitCode.ToString(); } catch { } // -1 — убили снаружи
                Log("бот не работает (код выхода: " + code + "), перезапуск");
                // код 0 — штатная остановка; остальное — падение или закрытие снаружи
                if (botProc != null && code != "0")
                    SendTelegram(code == "неизвестен"
                        ? "🟠 отъебот был закрыт принудительно (код завершения неизвестен). Трей перезапускает его."
                        : "🔴 отъебот завершился с ошибкой (код " + code + "). Трей перезапускает его.");
                StartBot();
            }
        };
        timer.Start();

        Log("трей запущен (exe)");
        if (attachedPid == 0)
        {
            StartBot();
            ni.ShowBalloonTip(4000, "WhatsApp-бот", "Запущен. Следит за словом «отмечаемся».", ToolTipIcon.Info);
        }
        Application.Run();
        timer.Stop();
        watcher.Dispose();
        ni.Visible = false;
        ni.Dispose();
        mutex.ReleaseMutex();
    }
}
