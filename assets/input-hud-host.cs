// Suira input telemetry host (ASCII-only).
// Supports two on-demand modes:
//   -Mode hud       : emits CLICK x y and KEY label while Mini Screen Studio is recording.
//   -Mode expander  : emits CHAR <c>, BS, or RESET for global Snippet Text Expander triggers.
// Exits immediately on stdin EOF.

using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Threading;

public static class InputHudHost
{
    [StructLayout(LayoutKind.Sequential)]
    private struct POINT { public int X; public int Y; }

    [DllImport("user32.dll")] private static extern short GetAsyncKeyState(int vKey);
    [DllImport("user32.dll")] private static extern bool GetPhysicalCursorPos(out POINT pt);
    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();

    private static volatile bool stopped = false;

    private static bool IsDown(int vk)
    {
        return (GetAsyncKeyState(vk) & 0x8000) != 0;
    }

    private static string VkToHudName(int vk)
    {
        if (vk >= 0x41 && vk <= 0x5A) return ((char)vk).ToString();
        if (vk >= 0x30 && vk <= 0x39) return ((char)vk).ToString();
        if (vk >= 0x70 && vk <= 0x7B) return "F" + (vk - 0x6F).ToString();
        switch (vk)
        {
            case 0x08: return "Backspace";
            case 0x09: return "Tab";
            case 0x0D: return "Enter";
            case 0x1B: return "Esc";
            case 0x20: return "Space";
            case 0x25: return "Left";
            case 0x26: return "Up";
            case 0x27: return "Right";
            case 0x28: return "Down";
            case 0x2E: return "Del";
            case 0xBA: return ";";
            case 0xBB: return "=";
            case 0xBC: return ",";
            case 0xBD: return "-";
            case 0xBE: return ".";
            case 0xBF: return "/";
            default: return null;
        }
    }

    private static char VkToExpanderChar(int vk, bool shift)
    {
        if (vk >= 0x41 && vk <= 0x5A) return shift ? (char)vk : (char)(vk + 32);
        if (vk >= 0x30 && vk <= 0x39 && !shift) return (char)vk;
        if (vk == 0xBA) return shift ? ':' : ';';
        if (vk == 0xBD) return shift ? '_' : '-';
        if (vk == 0xBE && !shift) return '.';
        if (vk == 0xBF && !shift) return '/';
        if (vk == 0x32 && shift) return '@';
        if (vk == 0x33 && shift) return '#';
        return '\0';
    }

    public static int Main(string[] args)
    {
        string mode = "hud";
        int pollMs = 20;
        bool skipKeys = false;
        bool skipClicks = false;
        for (int i = 0; i < args.Length; i++)
        {
            if (args[i] == "-Mode" && i + 1 < args.Length) { mode = args[++i].ToLowerInvariant(); }
            else if (args[i] == "-PollMs" && i + 1 < args.Length) { int.TryParse(args[++i], out pollMs); }
            else if (args[i] == "-SkipKeys") { skipKeys = true; }
            else if (args[i] == "-SkipClicks") { skipClicks = true; }
        }
        if (pollMs < 10) pollMs = 10;
        if (pollMs > 250) pollMs = 250;

        Thread stdinThread = new Thread(delegate()
        {
            try { while (Console.In.ReadLine() != null) { } } catch { }
            stopped = true;
        });
        stdinThread.IsBackground = true;
        stdinThread.Start();

        bool[] prev = new bool[256];
        for (int vk = 1; vk < 255; vk++) prev[vk] = IsDown(vk);
        long lastExpanderHwnd = 0;

        Console.WriteLine("READY");
        Console.Out.Flush();

        while (!stopped)
        {
            bool ctrl = IsDown(0x11);
            bool alt = IsDown(0x12);
            bool shift = IsDown(0x10);
            bool win = IsDown(0x5B) || IsDown(0x5C);

            if (mode == "hud")
            {
                if (!skipClicks)
                {
                    bool lmb = IsDown(0x01);
                    if (lmb && !prev[0x01])
                    {
                        POINT pt;
                        if (GetPhysicalCursorPos(out pt))
                        {
                            Console.WriteLine("CLICK " + pt.X + " " + pt.Y);
                            Console.Out.Flush();
                        }
                    }
                    prev[0x01] = lmb;
                }

                if (!skipKeys)
                {
                    for (int vk = 0x08; vk <= 0xBF; vk++)
                    {
                        if (vk == 0x10 || vk == 0x11 || vk == 0x12 || vk == 0x5B || vk == 0x5C) continue;
                        string name = VkToHudName(vk);
                        if (name == null) continue;
                        bool down = IsDown(vk);
                        if (down && !prev[vk])
                        {
                            List<string> parts = new List<string>();
                            if (ctrl) parts.Add("Ctrl");
                            if (alt) parts.Add("Alt");
                            if ((shift && name.Length > 1) || (shift && (ctrl || alt))) parts.Add("Shift");
                            parts.Add(name);
                            Console.WriteLine("KEY " + string.Join(" + ", parts.ToArray()));
                            Console.Out.Flush();
                        }
                        prev[vk] = down;
                    }
                }
            }
            else if (mode == "expander")
            {
                long curHwnd = GetForegroundWindow().ToInt64();
                if (lastExpanderHwnd != 0 && curHwnd != lastExpanderHwnd)
                {
                    Console.WriteLine("RESET");
                    Console.Out.Flush();
                }
                lastExpanderHwnd = curHwnd;

                int[] resetVks = new int[] { 0x09, 0x0D, 0x1B, 0x20, 0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, 0x2D, 0x2E, 0x01, 0x02 };
                for (int i = 0; i < resetVks.Length; i++)
                {
                    int rv = resetVks[i];
                    bool d = IsDown(rv);
                    if (d && !prev[rv]) { Console.WriteLine("RESET"); Console.Out.Flush(); }
                    prev[rv] = d;
                }
                bool bs = IsDown(0x08);
                if (bs && !prev[0x08])
                {
                    Console.WriteLine((ctrl || alt || win) ? "RESET" : "BS");
                    Console.Out.Flush();
                }
                prev[0x08] = bs;

                for (int vk = 0x30; vk <= 0xBF; vk++)
                {
                    if (vk == 0x5B || vk == 0x5C) continue;
                    bool d = IsDown(vk);
                    bool wasDown = prev[vk];
                    prev[vk] = d;
                    if (d && !wasDown)
                    {
                        if (ctrl || alt || win)
                        {
                            Console.WriteLine("RESET");
                            Console.Out.Flush();
                            continue;
                        }
                        char ch = VkToExpanderChar(vk, shift);
                        if (ch != '\0')
                        {
                            Console.WriteLine("CHAR " + curHwnd.ToString() + " " + ch);
                            Console.Out.Flush();
                        }
                        else
                        {
                            Console.WriteLine("RESET");
                            Console.Out.Flush();
                        }
                    }
                }
            }
            Thread.Sleep(pollMs);
        }
        return 0;
    }
}
