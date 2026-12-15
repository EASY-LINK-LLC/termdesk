using System;
using System.Threading;
using System.Collections.Generic;
using TermDesk.RdpPrototype;

internal static class ClipboardSyncTest
{
    private static void Check(bool value) { if (!value) throw new Exception("Clipboard test failed"); }

    // 0.2.10 forced a second manual sync while the automatic listener was
    // handling a new CF_HDROP. Simulate a control refusing that second sync.
    private static void AutomaticFiles(string name, bool plugin)
    {
        bool manual = false;
        int transitions = 0, offers = 0, remote = 0;
        using (var sync = new ClipboardSync(m => { manual = m; transitions++; return true; }, name))
        {
            Check(sync.Update(true) && sync.Ready && !manual);
            var file = new FilePaste("fixture", plugin, 33, 0);
            Action offer = delegate { Check(sync.Ready && !manual && remote == 33); offers++; };
            int due = plugin ? 600 : 2000;
            Check(file.Advance(sync.Ready, 33, 0, false, offer) == null && !file.Offered);
            // The old 600 ms dispatch lost a drop when the remote folder only
            // became ready later. No synthetic paste should be sent then.
            if (!plugin) Check(file.Advance(true, 33, 600, true, offer) == null && offers == 0);
            if (!manual) remote = 33;
            Check(file.Advance(sync.Ready, 33, due - 1, true, offer) == null && !file.Offered);
            if (!plugin) Check(file.Advance(true, 33, due, false, offer) == null && !file.Offered);
            Check(file.Advance(sync.Ready, 33, due + 40, true, offer) == null && file.Offered);
            Check(file.Advance(sync.Ready, 33, due + 80, true, offer) == null && offers == 1);
            Check(transitions == 2 && file.Plugin == plugin);
            Check(file.Check(true, 33, 2400, true) == null);
            Check(file.Check(false, 33, 2400, true) == "clipboard-inactive");
            Check(file.Check(true, 34, 2400, true) == "clipboard-local-changed");
            Check(file.Check(true, 33, 2400, false) == (plugin ? null : "clipboard-focus-required"));
            Check(file.Check(true, 33, 5000, true) == "clipboard-timeout");
            var changed = new FilePaste("changed", plugin, 33, 0);
            Check(changed.Advance(true, 34, due, true, offer) == "clipboard-local-changed");
            Check(changed.Advance(false, 33, due, true, offer) == "clipboard-inactive");
            Check(changed.Advance(true, 33, 5000, true, offer) == "clipboard-timeout");
            if (!plugin) Check(changed.Advance(true, 33, 5000, false, offer) == "clipboard-focus-required");
            Check(!changed.Offered && offers == 1);
        }
    }

    private static void ReturnToDesktop(string name, string refusal, bool shortcut)
    {
        bool manual = false;
        var formats = new ClipboardReturn();
        int announcements = 0, pastes = 0;
        using (var sync = new ClipboardSync(m => { manual = m; return true; }, name))
        {
            Check(sync.Update(true));
            formats.Observe(7);
            Check(sync.Update(false) && manual);
            var key = new ResumePaste(8, 0);
            Action paste = delegate { Check(sync.Ready && !manual); pastes++; };
            if (shortcut) Check(key.Advance(1, true, sync.Ready, 8, paste) == null && pastes == 0);
            Check(sync.Update(true, delegate
            {
                Check(manual && !sync.Ready);
                string stage = formats.Resume(8, 10, () => true, () => { announcements++; return refusal; });
                Check(stage == (refusal ?? "published"));
                return true;
            }));
            Check(!manual && sync.Ready && announcements == 1);
            Check(sync.Update(true, () => { throw new Exception("Re-entered manual mode"); }));
            Check(formats.Resume(8, 20, () => true, () => { announcements++; return null; }) == null);
            Check(formats.Resume(9, 30, () => false, () => { announcements++; return null; }) == null);
            Check(announcements == 1 && !formats.Waiting(9, 30));
            if (shortcut)
            {
                foreach (long now in new long[] { 309, 310, 400 })
                {
                    Check(key.Advance(now, true, sync.Ready && !formats.Waiting(8, now), 8, paste) == null);
                    Check(pastes == (now < 310 ? 0 : 1));
                }
            }
            else Check(pastes == 0);
        }
    }

    private static void Cancellation(string name)
    {
        int sent = 0;
        Action paste = () => sent++;
        foreach (string reason in new[] { "blur", "new-copy", "timeout" })
        {
            var op = new ResumePaste(5, 0);
            Check(op.Advance(1, true, false, 5, paste) == null);
            Check(op.Advance(reason == "timeout" ? 5000 : 500, reason != "blur", true, reason == "new-copy" ? 6u : 5u, paste) != null);
            Check(op.Finished);
            op.Advance(5500, true, true, 5, paste);
            Check(sent == 0);
        }
        using (var sync = new ClipboardSync(m => true, name))
        {
            Check(sync.Update(true, () => false) && !sync.Ready && !sync.Active);
            Check(sync.Update(true) && sync.Ready);
        }
    }

    private static int Main()
    {
        string name = "TermDeskTest" + Guid.NewGuid().ToString("N");
        foreach (string refusal in new[] { null, "clipboard-manual-unavailable", "clipboard-controller-unavailable", "clipboard-query-failed", "clipboard-sync-failed" })
            foreach (bool shortcut in new[] { false, true }) ReturnToDesktop(name, refusal, shortcut);
        Cancellation(name);
        AutomaticFiles(name, true);
        AutomaticFiles(name, false);
        List<bool> modes = new List<bool>();
        using (var a = new ClipboardSync(m => { modes.Add(m); return true; }, name))
        {
            Check(a.Supported && !a.Active && a.Update(false));
            Check(a.Update(true) && a.Active && a.Update(true));
            bool competing = false;
            Thread thread = new Thread(delegate()
            {
                using (var b = new ClipboardSync(m => true, name))
                    competing = b.Update(true) && b.Active;
            });
            thread.Start(); thread.Join();
            Check(!competing);
            Check(a.Update(false) && !a.Active && a.Update(false));
            Check(modes.Count == 3 && modes[0] && !modes[1] && modes[2]);
            using (var b = new ClipboardSync(m => true, name))
                Check(b.Update(true) && b.Active && b.Update(false));
        }
        using (var unavailable = new ClipboardSync(m => false, name))
            Check(!unavailable.Supported && unavailable.Update(true) && !unavailable.Active);
        using (var blocked = new ClipboardSync(manual => manual, name))
            Check(blocked.Update(true) && !blocked.Supported && !blocked.Active);
        int calls = 0;
        using (var failedPause = new ClipboardSync(m => ++calls != 3, name))
            Check(failedPause.Update(true) && !failedPause.Update(false));
        Console.WriteLine("PASS automatic drop/plugin, manual refusal, first paste, context menu, cancellation and exclusive access");
        return 0;
    }
}
