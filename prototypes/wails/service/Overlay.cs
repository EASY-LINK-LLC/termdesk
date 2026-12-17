using System;
using System.Collections;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Windows.Forms;

namespace TermDesk.RdpPrototype
{
    // The window underneath is the original Vue WebView. Exclude the painted
    // controls from the owned ActiveX window, including its hit-test area.
    internal static class Overlay
    {
        internal static void Apply(Form host, Rectangle bounds, Dictionary<string, object> message)
        {
            object raw;
            if (!message.TryGetValue("overlays", out raw)) { host.Region = null; return; }
            IList items = raw as IList;
            if (items == null || items.Count > 64) throw new InvalidDataException();
            if (items.Count == 0) { host.Region = null; return; }
            Region region = new Region(new Rectangle(Point.Empty, bounds.Size));
            try
            {
                foreach (object item in items)
                {
                    Rectangle overlay = Wire.Rect(new Dictionary<string, object> { { "rect", item } });
                    region.Exclude(overlay);
                }
                host.Region = region;
            }
            catch { region.Dispose(); throw; }
        }
    }
}
