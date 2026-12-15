using System;
using TermDesk.RdpPrototype;
internal static class DisplaySizeTest
{
    private static void Equal(int width, int height)
    {
        DisplaySize size = DisplaySize.FromViewport(width, height);
        if (size.Width != width || size.Height != height) throw new Exception("Viewport dimensions changed");
    }
    private static int Main()
    {
        DisplayRepaint paint = new DisplayRepaint();
        if (paint.Observe(false, false, true, 0)) throw new Exception("Repainted a hidden desktop");
        if (!paint.Observe(true, true, false, 10) || !paint.Observe(true, true, false, 260) ||
            paint.Observe(true, true, false, 510)) throw new Exception("Expected one initial paint and one follow-up");
        if (paint.Observe(true, false, false, 600) || !paint.Observe(true, true, false, 610))
            throw new Exception("Switching back to the foreground did not repaint");
        if (!paint.Observe(true, true, false, 860)) throw new Exception("Missing foreground follow-up");
        for (int i = 0; i < 10; i++)
            if (paint.Observe(true, true, false, 900 + 25 * i)) throw new Exception("Same-window focus scheduled a full repaint");
        if (!paint.Observe(true, true, true, 1200) || paint.Observe(false, false, false, 1210) ||
            paint.Observe(false, false, false, 1500) || !paint.Observe(true, false, false, 1510))
            throw new Exception("Minimize/restore did not cancel and resume painting");
        Console.WriteLine("PASS native repaint: foreground, toolbar changes, idle, minimize/restore");
        // Identical logical viewport at 100%, 125%, 150% and 200% Windows DPI.
        Equal(1440, 864); Equal(1800, 1080); Equal(2160, 1296); Equal(2880, 1728);
        Equal(3840, 2160);
        DisplaySize huge = DisplaySize.FromViewport(15360, 8640);
        if (huge.Width > 8192 || huge.Height > 8192 || (long)huge.Width * huge.Height > 16777216 || Math.Abs((double)huge.Width / huge.Height - 16.0 / 9.0) > 0.001) throw new Exception("Oversize desktop budget/aspect failed");
        DisplaySize tiny = DisplaySize.FromViewport(1, 1);
        if (tiny.Width != 200 || tiny.Height != 200) throw new Exception("Minimum dimensions failed");
        bool rejected = false;
        try { DisplaySize.FromViewport(0, 800); } catch (ArgumentOutOfRangeException) { rejected = true; }
        if (!rejected) throw new Exception("Zero viewport accepted");
        DisplayResize resize = new DisplayResize();
        resize.Reset(DisplaySize.FromViewport(1440, 864));
        DisplaySize update;
        resize.Observe(DisplaySize.FromViewport(1800, 1080), 0);
        if (resize.TryTake(249, out update)) throw new Exception("Resize was not debounced");
        resize.Observe(DisplaySize.FromViewport(2160, 1296), 100);
        if (resize.TryTake(349, out update) || !resize.TryTake(350, out update) || update.Width != 2160) throw new Exception("Latest resize did not win");
        resize.Observe(DisplaySize.FromViewport(2160, 1296), 500);
        if (resize.TryTake(1000, out update)) throw new Exception("Duplicate/failed attempt repeated");
        resize.Observe(DisplaySize.FromViewport(3840, 2160), 1000);
        resize.Cancel();
        if (resize.TryTake(2000, out update)) throw new Exception("Hidden/minimized update survived");
        resize.Observe(DisplaySize.FromViewport(3840, 2160), 2000);
        if (!resize.TryTake(2250, out update) || update.Width != 3840) throw new Exception("Maximize/restore update lost");
        resize.Observe(DisplaySize.FromViewport(1800, 1080), 3000);
        resize.Observe(DisplaySize.FromViewport(3840, 2160), 3100);
        if (resize.TryTake(4000, out update)) throw new Exception("Return to current size did not cancel pending update");
        Console.WriteLine("PASS dynamic display scheduling: debounce, latest bounds, duplicate suppression, hide/cancel, maximize/restore");
        Console.WriteLine("PASS native display sizing: four DPI scales, 4K, aspect/budget, minimum and invalid viewport");
        return 0;
    }
}
