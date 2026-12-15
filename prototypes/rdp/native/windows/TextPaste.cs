using System;

namespace TermDesk.RdpPrototype
{
    // One explicit text gesture, owned by the ActiveX UI thread. Keep only
    // the Windows change number, never the clipboard contents.
    internal sealed class TextPaste
    {
        internal enum Result { Waiting, Published, Paste, Cancelled, Changed, NotReady }
        private readonly uint sequence;
        private readonly long expires;
        private readonly bool keyboard;
        private long pasteAt = -1, retryAt;
        private bool finished;

        internal TextPaste(uint sequence, bool keyboard, long now)
        {
            this.sequence = sequence;
            this.keyboard = keyboard;
            expires = now + 1200;
        }

        internal Result Advance(long now, bool focused, bool authorized, uint current, Func<bool> publish)
        {
            if (finished || !focused) return Finish(Result.Cancelled);
            if (sequence == 0 || current != sequence) return Finish(Result.Changed);
            if (now >= expires) return Finish(Result.NotReady);
            if (pasteAt >= 0)
            {
                if (!authorized) return Finish(Result.Cancelled);
                return now < pasteAt ? Result.Waiting : Finish(Result.Paste);
            }
            if (!authorized || now < retryAt) return Result.Waiting;
            retryAt = now + 100;
            if (!publish()) return Result.Waiting;
            if (!keyboard) return Finish(Result.Published);
            // The local COM return is not a remote application acknowledgement.
            // Let the virtual channel progress before sending a single chord.
            pasteAt = now + 180;
            return Result.Waiting;
        }

        private Result Finish(Result value) { finished = true; return value; }
    }
}
