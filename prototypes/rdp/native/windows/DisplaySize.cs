using System;

namespace TermDesk.RdpPrototype
{
    // The actual child-HWND viewport is in physical pixels, after Electron's
    // DIP conversion. Used for the initial desktop and subsequent display updates.
    internal struct DisplaySize
    {
        internal readonly int Width, Height;
        private DisplaySize(int width, int height) { Width = width; Height = height; }
        internal static DisplaySize FromViewport(int width, int height)
        {
            if (width <= 0 || height <= 0) throw new ArgumentOutOfRangeException();
            const int minimum = 200, maximum = 8192;
            const long budget = 16777216;
            double scale = Math.Min(1.0, Math.Min((double)maximum / width, (double)maximum / height));
            scale = Math.Min(scale, Math.Sqrt((double)budget / ((long)width * height)));
            int resultWidth = Math.Max(minimum, (int)Math.Floor(width * scale));
            int resultHeight = Math.Max(minimum, (int)Math.Floor(height * scale));
            // A very thin viewport may need the minimum dimension; retain the budget.
            if ((long)resultWidth * resultHeight > budget) resultWidth = (int)(budget / resultHeight);
            return new DisplaySize(resultWidth, resultHeight);
        }
    }
    // Only recover the whole desktop after a real exposure or window restore.
    // Floating controls update their own rectangles outside this timer.
    internal sealed class DisplayRepaint
    {
        private bool visible, foreground;
        private long retryAt = -1;

        internal bool Observe(bool show, bool inForeground, bool recover, long now)
        {
            bool exposed = show && (!visible || (inForeground && !foreground) || recover);
            visible = show;
            foreground = inForeground;
            if (!show) { retryAt = -1; return false; }
            if (exposed) { retryAt = now + 80; return true; }
            if (retryAt < 0 || now < retryAt) return false;
            retryAt = -1;
            return true;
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
