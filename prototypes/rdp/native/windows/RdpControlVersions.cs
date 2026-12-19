using System;
using System.Runtime.InteropServices;

namespace TermDesk.RdpPrototype
{
    // MSRDP's desktop (NotSafeForScripting) classes. A CLSID registry entry
    // does not guarantee that the installed DLL can create that class.
    internal static class RdpControlVersions
    {
        private const int ClassNotAvailable = unchecked((int)0x80040111);
        private const int ClassNotRegistered = unchecked((int)0x80040154);
        private static readonly string[] Classes = {
            "A0C63C30-F08D-4AB4-907C-34905D770C7D", // MsRdpClient10
            "8B918B82-7985-4C24-89DF-C33AD2BBFBCD", // MsRdpClient9
            "A3BC03A0-041D-42E3-AD22-882B7865C9C5"  // MsRdpClient8
        };

        internal static T TryCreate<T>(Func<string, T> activate, out int version) where T : class
        {
            for (int i = 0; i < Classes.Length; i++)
            {
                try
                {
                    T control = activate(Classes[i]);
                    version = 10 - i;
                    return control;
                }
                catch (COMException error)
                {
                    if (error.ErrorCode != ClassNotAvailable && error.ErrorCode != ClassNotRegistered) throw;
                }
            }
            version = 0;
            return null;
        }
    }
}
