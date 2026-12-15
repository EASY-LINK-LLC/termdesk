using System;
using System.Threading;

namespace TermDesk.RdpPrototype
{
    // All transitions run on the control's STA. Different windows and tabs
    // have separate helper processes but share one Windows session clipboard.
    internal sealed class ClipboardSync : IDisposable
    {
        private readonly Mutex owner;
        private readonly Func<bool, bool> setManual;
        private bool held, changing;
        internal bool Active { get; private set; }
        internal bool Supported { get; private set; }
        internal bool Ready { get { return Active && held && !changing; } }

        internal ClipboardSync(Func<bool, bool> setManual, string name = @"Local\TermDesk.RdpClipboard.v1")
        {
            this.setManual = setManual;
            try { owner = new Mutex(false, name); }
            catch (UnauthorizedAccessException) { return; }
            Supported = setManual(true);
        }

        // An unconfirmed pause is unsafe. Never release the lease to another
        // control until the caller has terminated the failed helper.
        internal bool Update(bool allowed, Func<bool> beforeAutomatic = null)
        {
            // COM can pump messages while changing mode. A nested revocation
            // during enable must not let the outer call activate a stale grant.
            if (changing) return allowed;
            if (!Supported || Active == allowed) return true;
            changing = true;
            try
            {
                if (allowed)
                {
                    try { held = owner.WaitOne(0); }
                    catch (AbandonedMutexException) { held = true; }
                    if (!held) return true;
                    // Recover changes made while paused before enabling the native
                    // listener. A callback can withdraw a grant, never replace it.
                    if (beforeAutomatic != null && !beforeAutomatic())
                    {
                        owner.ReleaseMutex(); held = false;
                        return true;
                    }
                    if (setManual(false)) { Active = true; return true; }
                    Supported = false;
                }
                if (!setManual(true)) return false;
                Active = false;
                if (held) { owner.ReleaseMutex(); held = false; }
                return true;
            }
            finally { changing = false; }
        }

        public void Dispose()
        {
            if (held) owner.ReleaseMutex();
            if (owner != null) owner.Dispose();
        }
    }

    // A clipboard change observed while paused can be offered once, before
    // returning to automatic mode. Never switch a live listener off to ask
    // whether it could also send the same clipboard manually.
    internal sealed class ClipboardReturn
    {
        private uint observed, settling;
        private long readyAt;
        internal void Observe(uint sequence) { observed = sequence; }

        internal string Resume(uint sequence, long now, Func<bool> localFormat, Func<string> publish)
        {
            if (sequence == 0 || sequence == observed || !localFormat()) return null;
            observed = settling = sequence;
            readyAt = now + 300;
            // Manual sync is a best effort while paused. Failure is diagnostic,
            // not a veto of automatic redirection or of the user's Ctrl+V.
            try { return publish() ?? "published"; }
            catch { return "clipboard-sync-failed"; }
        }

        internal bool Waiting(uint current, long now) { return settling == current && now < readyAt; }
    }

    // If Ctrl+V preceded the foreground grant or the first format announcement,
    // preserve just that keystroke. Never read or rewrite its payload.
    internal sealed class ResumePaste
    {
        internal readonly uint Sequence;
        private readonly long expires;
        internal bool Finished { get; private set; }
        internal ResumePaste(uint sequence, long now) { Sequence = sequence; expires = now + 5000; }
        internal string Advance(long now, bool focused, bool ready, uint current, Action paste)
        {
            if (Finished) return null;
            if (!focused) { Finished = true; return "clipboard-cancelled"; }
            if (current == 0 || current != Sequence) { Finished = true; return "clipboard-local-changed"; }
            if (now >= expires) { Finished = true; return "clipboard-timeout"; }
            if (!ready) return null;
            Finished = true;
            try { paste(); return null; }
            catch { return "clipboard-paste-failed"; }
        }
    }

    // The helper has just put CF_HDROP on the clipboard with the automatic
    // listener running. Leave it running while it processes the notification.
    internal sealed class FilePaste
    {
        internal readonly string Request;
        internal readonly bool Plugin;
        internal readonly uint Sequence;
        private readonly long readyAt, expires;
        internal bool Offered { get; private set; }
        internal FilePaste(string request, bool plugin, uint sequence, long now)
        {
            Request = request; Plugin = plugin; Sequence = sequence;
            // ActiveX exposes no acknowledgement that Explorer has the new
            // formats. The Windows drop repro succeeded manually at two seconds.
            readyAt = now + (plugin ? 600 : 2000); expires = now + 5000;
        }
        internal string Check(bool allowed, uint current, long now, bool targetReady)
        {
            if (!allowed) return "clipboard-inactive";
            if (Sequence == 0 || current != Sequence) return "clipboard-local-changed";
            if (!Plugin && !targetReady && (Offered || now >= expires)) return "clipboard-focus-required";
            if (now >= expires) return "clipboard-timeout";
            return null;
        }
        internal string Advance(bool allowed, uint current, long now, bool targetReady, Action offer)
        {
            string error = Check(allowed, current, now, targetReady);
            if (error != null || Offered || now < readyAt || (!Plugin && !targetReady)) return error;
            Offered = true;
            offer();
            return null;
        }
    }
}
