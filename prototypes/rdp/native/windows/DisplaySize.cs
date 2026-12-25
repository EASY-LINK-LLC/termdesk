using System;

namespace TermDesk.RdpPrototype
{
    // The owned desktop uses screen coordinates, including negative origins.
    // Keep the embedded ActiveX at full size even while its owner is shrinking.
    internal struct DesktopSurface
    {
        internal int X, Y, Width, Height;
        internal bool Visible { get { return Width > 0 && Height > 0; } }

        internal static DesktopSurface Place(bool selected, bool locked, bool parentVisible, bool covered,
            int originX, int originY, int clientWidth, int clientHeight, int x, int y, int width, int height)
        {
            if (!selected || locked || !parentVisible || x < 0 || y < 0 || x >= clientWidth || y >= clientHeight)
                return new DesktopSurface();
            return new DesktopSurface {
                X = originX + x, Y = originY + y,
                Width = covered ? 1 : Math.Min(width, clientWidth - x),
                Height = covered ? 1 : Math.Min(height, clientHeight - y)
            };
        }
    }

    // The actual child-HWND viewport is in physical pixels, after Electron's
    // DIP conversion. Used for the initial desktop and subsequent display updates.
    internal struct DisplaySize
    {
        internal const int Maximum = 8192;
        internal readonly int Width, Height, DesktopScale;
        internal uint DeviceScale { get { return DesktopScale >= 180 ? 180u : DesktopScale >= 140 ? 140u : 100u; } }
        internal uint PhysicalWidth { get { return Millimeters(Width); } }
        internal uint PhysicalHeight { get { return Millimeters(Height); } }
        private uint Millimeters(int pixels) { return (uint)Math.Max(10, Math.Round(pixels * 25.4 * 100 / (96 * DesktopScale))); }
        private DisplaySize(int width, int height, int scale) { Width = width; Height = height; DesktopScale = scale; }
        internal static DisplaySize FromViewport(int width, int height, int percent = 100)
        {
            if (width <= 0 || height <= 0 || percent < 100 || percent > 500) throw new ArgumentOutOfRangeException();
            const int minimum = 200;
            const long budget = 16777216;
            double scale = Math.Min(1.0, Math.Min((double)Maximum / width, (double)Maximum / height));
            scale = Math.Min(scale, Math.Sqrt((double)budget / ((long)width * height)));
            int resultWidth = Math.Max(minimum, (int)Math.Floor(width * scale));
            int resultHeight = Math.Max(minimum, (int)Math.Floor(height * scale));
            // A very thin viewport may need the minimum dimension; retain the budget.
            if ((long)resultWidth * resultHeight > budget) resultWidth = (int)(budget / resultHeight);
            // MS-RDPEDISP requires an even width. Never expand beyond the viewport.
            return new DisplaySize(resultWidth & ~1, resultHeight, Math.Max(100, (int)Math.Round(percent * scale)));
        }

        // Both extended settings expect VT_UI4. Older controls can reject the pair.
        internal bool SetInitialScale(Func<string, object, bool> put)
        {
            if (DesktopScale == 100) return true;
            if (!put("DeviceScaleFactor", DeviceScale)) return false;
            if (put("DesktopScaleFactor", (uint)DesktopScale)) return true;
            put("DeviceScaleFactor", 100u);
            return false;
        }

        // If the server rejects a small resize, let the owner clip/pad a
        // few edge pixels instead of filtering every row of the desktop.
        internal static DesktopSurface Fit(int remoteWidth, int remoteHeight, int width, int height)
        {
            if (remoteWidth <= 0 || remoteHeight <= 0 ||
                Math.Abs(remoteWidth - width) > 4 || Math.Abs(remoteHeight - height) > 4)
                return new DesktopSurface { Width = width, Height = height };
            return new DesktopSurface {
                X = (width - remoteWidth) / 2, Y = (height - remoteHeight) / 2,
                Width = remoteWidth, Height = remoteHeight
            };
        }

        internal bool SameLayout(DisplaySize other)
        {
            return Width == other.Width && Height == other.Height && DesktopScale == other.DesktopScale;
        }
    }

    internal sealed class DisplayResize
    {
        private DisplaySize attempted, desired;
        private bool pending, retried;
        private long due;
        internal void Reset(DisplaySize size) { attempted = desired = size; pending = retried = false; }
        internal void Cancel() { pending = false; }
        internal void Observe(DisplaySize size, long now)
        {
            if (pending && size.SameLayout(desired)) return;
            if (size.SameLayout(attempted)) { pending = false; return; }
            retried = false;
            desired = size; due = now + 250; pending = true;
        }
        // The display channel may not be ready just after login.
        internal void RetryOnce(long now)
        {
            if (pending || retried) return;
            desired = attempted; retried = pending = true; due = now + 1000;
        }
        internal bool TryTake(long now, out DisplaySize size)
        {
            size = desired;
            if (!pending || now < due) return false;
            pending = false; attempted = desired;
            return true;
        }
    }

}
