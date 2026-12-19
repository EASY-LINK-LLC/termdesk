using System;
using System.Runtime.InteropServices;
using TermDesk.RdpPrototype;

internal static class RdpControlVersionsTest
{
    private static readonly string[] Expected = {
        "A0C63C30-F08D-4AB4-907C-34905D770C7D",
        "8B918B82-7985-4C24-89DF-C33AD2BBFBCD",
        "A3BC03A0-041D-42E3-AD22-882B7865C9C5"
    };

    private static void Check(int selected, params int[] failures)
    {
        int calls = 0, version;
        string result = RdpControlVersions.TryCreate<string>(delegate(string id) {
            if (id != Expected[calls]) throw new Exception("Incorrect RDP class or order");
            int index = calls++;
            if (index < failures.Length) throw new COMException("fixture", failures[index]);
            return id;
        }, out version);
        if (version != selected || calls != (selected == 0 ? 3 : failures.Length + 1) ||
            result != (selected == 0 ? null : Expected[calls - 1]))
            throw new Exception("Unexpected RDP control selection");
    }

    public static void Main()
    {
        const int missing = unchecked((int)0x80040154);
        const int unavailable = unchecked((int)0x80040111);
        Check(10);
        Check(9, unavailable); // Server 2019: registered, but CoCreateInstance fails.
        Check(9, missing);
        Check(8, unavailable, missing);
        Check(0, missing, unavailable, unavailable);
        foreach (int code in new[] { unchecked((int)0x80070005), unchecked((int)0x80004005) })
        {
            int attempts = 0, version;
            try
            {
                RdpControlVersions.TryCreate<object>(delegate(string id) {
                    attempts++;
                    throw new COMException("fixture", code);
                }, out version);
                throw new Exception("Unexpected fallback on unrelated COM failure");
            }
            catch (COMException error)
            {
                if (attempts != 1 || error.ErrorCode != code) throw;
            }
        }
        Console.WriteLine("PASS RDP 10/9/8 order, missing, unavailable, exhausted and unrelated failures");
    }
}
