using System;
using TermDesk.RdpPrototype;
using Result = TermDesk.RdpPrototype.TextPaste.Result;

internal static class TextPasteTest
{
    private static void Expect(Result expected, Result actual)
    {
        if (expected != actual) throw new Exception("Expected " + expected + ", got " + actual);
    }

    private static int Main()
    {
        int attempts = 0;
        Func<bool> delayed = delegate { return ++attempts == 3; };
        Func<bool> unexpected = delegate { throw new Exception("Unexpected clipboard access"); };
        TextPaste text = new TextPaste(12, true, 0);
        Expect(Result.Waiting, text.Advance(0, true, false, 12, unexpected));
        Expect(Result.Waiting, text.Advance(40, true, true, 12, delayed));
        Expect(Result.Waiting, text.Advance(80, true, true, 12, unexpected));
        Expect(Result.Waiting, text.Advance(160, true, true, 12, delayed));
        Expect(Result.Waiting, text.Advance(280, true, true, 12, delayed));
        Expect(Result.Waiting, text.Advance(440, true, true, 12, unexpected));
        Expect(Result.Paste, text.Advance(480, true, true, 12, unexpected));
        Expect(Result.Cancelled, text.Advance(520, true, true, 12, unexpected));
        TextPaste menu = new TextPaste(20, false, 0);
        Expect(Result.Published, menu.Advance(0, true, true, 20, () => true));
        Expect(Result.Cancelled, menu.Advance(300, true, true, 20, unexpected));
        for (int i=0; i<3; i++)
        {
            TextPaste interrupted = new TextPaste(22, true, 0);
            Expect(Result.Waiting, interrupted.Advance(0, true, true, 22, () => true));
            Expect(i == 2 ? Result.Changed : Result.Cancelled,
                interrupted.Advance(210, i != 0, i != 1, i == 2 ? 23u : 22u, unexpected));
            Expect(Result.Cancelled, interrupted.Advance(250, true, true, 22, unexpected));
        }
        TextPaste blocked = new TextPaste(32, true, 0);
        Expect(Result.Waiting, blocked.Advance(0, true, true, 32, () => false));
        Expect(Result.NotReady, blocked.Advance(1200, true, true, 32, unexpected));
        Console.WriteLine("PASS Windows text paste timing, delayed authorization, retries, single delivery, menu, changes, focus, lock and timeout");
        return 0;
    }
}
