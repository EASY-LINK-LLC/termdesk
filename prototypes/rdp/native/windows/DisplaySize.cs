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
        internal readonly int Width, Height;
        private DisplaySize(int width, int height) { Width = width; Height = height; }
        internal static DisplaySize FromViewport(int width, int height)
        {
            if (width <= 0 || height <= 0) throw new ArgumentOutOfRangeException();
            const int minimum = 200;
            const long budget = 16777216;
            double scale = Math.Min(1.0, Math.Min((double)Maximum / width, (double)Maximum / height));
            scale = Math.Min(scale, Math.Sqrt((double)budget / ((long)width * height)));
            int resultWidth = Math.Max(minimum, (int)Math.Floor(width * scale));
            int resultHeight = Math.Max(minimum, (int)Math.Floor(height * scale));
            // A very thin viewport may need the minimum dimension; retain the budget.
            if ((long)resultWidth * resultHeight > budget) resultWidth = (int)(budget / resultHeight);
            return new DisplaySize(resultWidth, resultHeight);
        }
    }

    internal sealed class DisplayResize
    {
        private DisplaySize attempted, desired;
        private bool pending;
        private long due;
        internal void Reset(DisplaySize size) { attempted = desired = size; pending = false; }
        internal void Cancel() { pending = false; }
        internal void Observe(DisplaySize size, long now)
        {
            if (size.Width == attempted.Width && size.Height == attempted.Height) { pending = false; return; }
            if (pending && size.Width == desired.Width && size.Height == desired.Height) return;
            desired = size; due = now + 250; pending = true;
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
