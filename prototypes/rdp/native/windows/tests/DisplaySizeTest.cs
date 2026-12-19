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
        for (int i = 0; i < 100; i++)
        {
            int origin = -1920 + i * 35;
            DesktopSurface view = DesktopSurface.Place(true, false, true, false, origin, -80, 1200, 800, 10, 48, 1180, 742);
            if (!view.Visible || view.X != origin + 10 || view.Y != -32 || view.Width != 1180 || view.Height != 742)
                throw new Exception("Wrong physical placement across monitors");
        }
        DesktopSurface clipped = DesktopSurface.Place(true, false, true, false, 300, 400, 900, 640, 10, 48, 1180, 742);
        if (clipped.Width != 890 || clipped.Height != 592) throw new Exception("Desktop exceeded its owner");
        DesktopSurface starting = DesktopSurface.Place(true, false, true, true, 30, 40, 900, 640, 10, 48, 880, 582);
        if (starting.Width != 1 || starting.Height != 1) throw new Exception("Startup desktop was exposed");
        if (DesktopSurface.Place(false, false, true, false, 0, 0, 900, 640, 10, 48, 880, 582).Visible ||
            DesktopSurface.Place(true, true, true, false, 0, 0, 900, 640, 10, 48, 880, 582).Visible ||
            DesktopSurface.Place(true, false, false, false, 0, 0, 900, 640, 10, 48, 880, 582).Visible ||
            DesktopSurface.Place(true, false, true, false, 0, 0, 900, 0, 10, 48, 880, 582).Visible)
            throw new Exception("Inactive, locked or minimized workspace exposed desktop");
        Console.WriteLine("PASS owned desktop placement: 100 moves, negative origin, clipping, startup, lock, minimize");
        // Identical logical viewport at 100%, 125%, 150% and 200% Windows DPI.
        Equal(1440, 864); Equal(1800, 1080); Equal(2160, 1296); Equal(2880, 1728);
        Equal(3840, 2160);
        DisplaySize normal = DisplaySize.FromViewport(1399, 764);
        DisplaySize nested = DisplaySize.FromViewport(2798, 1528, 200);
        if (nested.DesktopScale != 200 || nested.DeviceScale != 180 || nested.Width != 2798 || nested.Height != 1528 ||
            nested.PhysicalWidth != normal.PhysicalWidth || nested.PhysicalHeight != normal.PhysicalHeight ||
            !nested.LogicalSize().SameLayout(normal)) throw new Exception("Nested 200% viewport mismatch");
        if (DisplaySize.FromViewport(1800, 1080, 125).DeviceScale != 100 ||
            DisplaySize.FromViewport(2160, 1296, 150).DeviceScale != 140 ||
            DisplaySize.FromViewport(8192, 8192, 200).DesktopScale != 100)
            throw new Exception("Device scale or pixel budget mismatch");
        string calls = "";
        if (!normal.SetInitialScale(delegate { throw new Exception("Unexpected 100% override"); }) ||
            !nested.SetInitialScale(delegate(string key, object value) {
                calls += key + "=" + (uint)value + " ";
                return true;
            }) || calls != "DeviceScaleFactor=180 DesktopScaleFactor=200 ")
            throw new Exception("Wrong ActiveX scale types or values");
        calls = "";
        if (nested.SetInitialScale(delegate(string key, object value) {
                calls += key + "=" + (uint)value + " ";
                return key != "DesktopScaleFactor";
            }) || calls != "DeviceScaleFactor=180 DesktopScaleFactor=200 DeviceScaleFactor=100 ")
            throw new Exception("Partial DPI setup did not fall back");
        if (nested.SetInitialScale(delegate { return false; })) throw new Exception("Unsupported scaling accepted");
        Console.WriteLine("PASS nested RDP 200%, DPI negotiation, pixel cap and logical fallback");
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
        resize.Observe(DisplaySize.FromViewport(1440, 864, 150), 0);
        if (!resize.TryTake(250, out update) || update.DesktopScale != 150) throw new Exception("Scale-only layout ignored");
        resize.Reset(DisplaySize.FromViewport(1440, 864));
        for (int i = 0; i < 100; i++)
        {
            resize.Observe(DisplaySize.FromViewport(1440, 864), i * 250);
            if (resize.TryTake(i * 250, out update)) throw new Exception("Unchanged viewport scheduled an update");
        }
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
