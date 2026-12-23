// Оформление трея отъебота: тёмное меню в стиле Discord и иконка «лайк».
// Файл только в ASCII: компилируется из tray.ps1 через Add-Type, весь русский текст - в PowerShell.
using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Drawing.Text;
using System.Runtime.InteropServices;
using System.Windows.Forms;

// ---------------------------------------------------------------- иконка ---

public static class ThumbIcon
{
    // Эмодзи-лайк рисуется из контура глифа Segoe UI Emoji: Windows даёт его только
    // чёрно-белым, поэтому внутренность контура закрашиваем жёлтым сами.
    // active=true - жёлтый лайк, false - серый. badge - цветная точка состояния в углу.
    public static Bitmap Render(int px, bool active, bool badge)
    {
        const int S = 220;
        Color fill = active ? Color.FromArgb(255, 204, 51) : Color.FromArgb(142, 146, 151);
        Color line = active ? Color.FromArgb(166, 98, 0) : Color.FromArgb(78, 80, 88);

        int[] pix = new int[S * S];
        using (Bitmap src = new Bitmap(S, S, PixelFormat.Format32bppArgb))
        {
            using (Graphics g = Graphics.FromImage(src))
            {
                g.Clear(Color.White);
                g.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;
                using (Font f = new Font("Segoe UI Emoji", 130f, FontStyle.Regular, GraphicsUnit.Pixel))
                    g.DrawString(char.ConvertFromUtf32(0x1F44D), f, Brushes.Black, 8, 0);
            }
            BitmapData bd = src.LockBits(new Rectangle(0, 0, S, S), ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
            Marshal.Copy(bd.Scan0, pix, 0, S * S);
            src.UnlockBits(bd);
        }

        byte[] a = new byte[S * S];
        int minx = S, miny = S, maxx = -1, maxy = -1;
        for (int y = 0; y < S; y++)
            for (int x = 0; x < S; x++)
            {
                int v = 255 - ((pix[y * S + x] >> 16) & 255);
                a[y * S + x] = (byte)v;
                if (v >= 60)
                {
                    if (x < minx) minx = x;
                    if (x > maxx) maxx = x;
                    if (y < miny) miny = y;
                    if (y > maxy) maxy = y;
                }
            }
        if (maxx < 0) return new Bitmap(px, px, PixelFormat.Format32bppArgb);

        // внешняя область: заливка от краёв по светлым пикселям
        bool[] ext = new bool[S * S];
        int[] stack = new int[S * S];
        int sp = 0;
        for (int i = 0; i < S; i++)
        {
            int[] edge = new int[] { i, (S - 1) * S + i, i * S, i * S + S - 1 };
            foreach (int e in edge)
                if (!ext[e] && a[e] < 128) { ext[e] = true; stack[sp++] = e; }
        }
        while (sp > 0)
        {
            int p = stack[--sp];
            int px0 = p % S, py0 = p / S;
            if (px0 > 0 && !ext[p - 1] && a[p - 1] < 128) { ext[p - 1] = true; stack[sp++] = p - 1; }
            if (px0 < S - 1 && !ext[p + 1] && a[p + 1] < 128) { ext[p + 1] = true; stack[sp++] = p + 1; }
            if (py0 > 0 && !ext[p - S] && a[p - S] < 128) { ext[p - S] = true; stack[sp++] = p - S; }
            if (py0 < S - 1 && !ext[p + S] && a[p + S] < 128) { ext[p + S] = true; stack[sp++] = p + S; }
        }

        int[] outp = new int[S * S];
        for (int i = 0; i < S * S; i++)
        {
            int A = a[i];
            if (ext[i])
                outp[i] = A < 12 ? 0 : ((A << 24) | (line.R << 16) | (line.G << 8) | line.B);
            else
            {
                int r = (line.R * A + fill.R * (255 - A)) / 255;
                int gg = (line.G * A + fill.G * (255 - A)) / 255;
                int b = (line.B * A + fill.B * (255 - A)) / 255;
                outp[i] = (255 << 24) | (r << 16) | (gg << 8) | b;
            }
        }

        Bitmap full = new Bitmap(S, S, PixelFormat.Format32bppArgb);
        BitmapData bd2 = full.LockBits(new Rectangle(0, 0, S, S), ImageLockMode.WriteOnly, PixelFormat.Format32bppArgb);
        Marshal.Copy(outp, 0, bd2.Scan0, S * S);
        full.UnlockBits(bd2);

        Bitmap dst = new Bitmap(px, px, PixelFormat.Format32bppArgb);
        using (Graphics g = Graphics.FromImage(dst))
        {
            g.InterpolationMode = InterpolationMode.HighQualityBicubic;
            g.SmoothingMode = SmoothingMode.HighQuality;
            g.PixelOffsetMode = PixelOffsetMode.HighQuality;
            Rectangle bb = new Rectangle(minx, miny, maxx - minx + 1, maxy - miny + 1);
            int pad = Math.Max(1, (int)(px * 0.04));
            int inner = px - 2 * pad;
            float scale = Math.Min((float)inner / bb.Width, (float)inner / bb.Height);
            int w = (int)(bb.Width * scale), h = (int)(bb.Height * scale);
            g.DrawImage(full, new Rectangle((px - w) / 2, (px - h) / 2, w, h), bb, GraphicsUnit.Pixel);

            if (badge)
            {
                int d = (int)(px * 0.40);
                int bx = px - d - 1, by = px - d - 1;
                Color dot = active ? Color.FromArgb(35, 165, 90) : Color.FromArgb(242, 63, 67);
                using (Brush ring = new SolidBrush(Color.FromArgb(17, 18, 20)))
                    g.FillEllipse(ring, bx - 1, by - 1, d + 2, d + 2);
                using (Brush b = new SolidBrush(dot))
                    g.FillEllipse(b, bx + 1, by + 1, d - 2, d - 2);
            }
        }
        full.Dispose();
        return dst;
    }

    // Иконка трея из bitmap. Дескриптор не освобождаем: Icon.FromHandle делит его с клоном,
    // а иконок всего две (включено/остановлено) и живут они до выхода из трея.
    public static Icon ToIcon(Bitmap bmp)
    {
        return Icon.FromHandle(bmp.GetHicon());
    }
}

// ------------------------------------------------------------------ меню ---
// Теги пунктов (Item.Tag): header, state-on, state-off, toggle-on, toggle-off, danger.

public class DiscordColors : ProfessionalColorTable
{
    static readonly Color Bg = Color.FromArgb(17, 18, 20);
    public override Color ToolStripDropDownBackground { get { return Bg; } }
    public override Color ImageMarginGradientBegin { get { return Bg; } }
    public override Color ImageMarginGradientMiddle { get { return Bg; } }
    public override Color ImageMarginGradientEnd { get { return Bg; } }
    public override Color MenuBorder { get { return Color.FromArgb(43, 45, 49); } }
    public override Color MenuItemBorder { get { return Bg; } }
}

public class DiscordRenderer : ToolStripProfessionalRenderer
{
    public static readonly Color Bg = Color.FromArgb(17, 18, 20);
    static readonly Color Hover = Color.FromArgb(71, 82, 196);     // blurple
    static readonly Color Danger = Color.FromArgb(218, 55, 60);
    static readonly Color Text = Color.FromArgb(219, 222, 225);
    static readonly Color Green = Color.FromArgb(35, 165, 90);
    static readonly Color Red = Color.FromArgb(242, 63, 67);

    public Bitmap HeaderIcon;

    public DiscordRenderer() : base(new DiscordColors()) { RoundedEdges = false; }

    static string TagOf(ToolStripItem item) { return item.Tag as string ?? ""; }

    static bool IsStatic(string tag)
    {
        return tag == "header" || tag == "state-on" || tag == "state-off";
    }

    protected override void OnRenderToolStripBackground(ToolStripRenderEventArgs e)
    {
        using (Brush b = new SolidBrush(Bg)) e.Graphics.FillRectangle(b, e.AffectedBounds);
    }

    protected override void OnRenderToolStripBorder(ToolStripRenderEventArgs e)
    {
        using (Pen p = new Pen(Color.FromArgb(43, 45, 49)))
            e.Graphics.DrawRectangle(p, 0, 0, e.ToolStrip.Width - 1, e.ToolStrip.Height - 1);
    }

    protected override void OnRenderImageMargin(ToolStripRenderEventArgs e) { }

    protected override void OnRenderMenuItemBackground(ToolStripItemRenderEventArgs e)
    {
        ToolStripItem item = e.Item;
        string tag = TagOf(item);
        if (!item.Selected || IsStatic(tag)) return;
        Rectangle r = new Rectangle(5, 1, item.Width - 10, item.Height - 2);
        e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
        using (GraphicsPath path = Round(r, 5))
        using (Brush b = new SolidBrush(tag == "danger" ? Danger : Hover))
            e.Graphics.FillPath(b, path);
    }

    protected override void OnRenderItemText(ToolStripItemTextRenderEventArgs e)
    {
        ToolStripItem item = e.Item;
        string tag = TagOf(item);
        Color c = Text;
        if (tag == "header") c = Color.White;
        else if (tag == "state-on") c = Green;
        else if (tag == "state-off") c = Red;
        else if (tag == "danger") c = item.Selected ? Color.White : Red;
        else if (item.Selected) c = Color.White;
        // раскладку рисуем сами: стандартная для ToolStrip не даёт места под значки
        Graphics g = e.Graphics;
        g.SmoothingMode = SmoothingMode.AntiAlias;
        int left = 16;
        TextFormatFlags flags = TextFormatFlags.VerticalCenter | TextFormatFlags.SingleLine |
                                TextFormatFlags.NoPrefix | TextFormatFlags.EndEllipsis;
        if (tag == "header")
        {
            left = 46;
            if (HeaderIcon != null)
            {
                g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                g.DrawImage(HeaderIcon, 12, (item.Height - 26) / 2, 26, 26);
            }
            flags |= TextFormatFlags.Left;
        }
        else if (tag == "state-on" || tag == "state-off")
        {
            left = 30;
            using (Brush b = new SolidBrush(tag == "state-on" ? Green : Red))
                g.FillEllipse(b, 16, (item.Height - 8) / 2, 8, 8);
            flags |= TextFormatFlags.Left;
        }
        else if (tag == "toggle-on" || tag == "toggle-off")
        {
            // два индикатора по краям кнопки: зелёный - ловля идёт, красный - остановлена
            left = 36;
            int d = 12, y = (item.Height - d) / 2;
            using (Brush b = new SolidBrush(tag == "toggle-on" ? Green : Red))
            {
                g.FillEllipse(b, 16, y, d, d);
                g.FillEllipse(b, item.Width - 16 - d, y, d, d);
            }
            flags |= TextFormatFlags.HorizontalCenter;
        }
        else
        {
            flags |= TextFormatFlags.Left;
        }
        Rectangle rect = new Rectangle(left, 0, item.Width - left - (tag.StartsWith("toggle") ? 36 : 12), item.Height);
        TextRenderer.DrawText(g, item.Text, item.Font, rect, c, flags);
    }

    protected override void OnRenderSeparator(ToolStripSeparatorRenderEventArgs e)
    {
        int y = e.Item.Height / 2;
        using (Pen p = new Pen(Color.FromArgb(63, 65, 71)))
            e.Graphics.DrawLine(p, 10, y, e.Item.Width - 10, y);
    }

    static GraphicsPath Round(Rectangle r, int rad)
    {
        int d = rad * 2;
        GraphicsPath p = new GraphicsPath();
        p.AddArc(r.X, r.Y, d, d, 180, 90);
        p.AddArc(r.Right - d, r.Y, d, d, 270, 90);
        p.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90);
        p.AddArc(r.X, r.Bottom - d, d, d, 90, 90);
        p.CloseFigure();
        return p;
    }
}

public static class Dwm
{
    [DllImport("dwmapi.dll")]
    static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int val, int size);

    // Windows 11: скруглённые углы окна меню (DWMWCP_ROUND). На старых системах вызов тихо ничего не делает.
    public static void RoundCorners(IntPtr hwnd)
    {
        try { int v = 2; DwmSetWindowAttribute(hwnd, 33, ref v, 4); } catch { }
    }
}
