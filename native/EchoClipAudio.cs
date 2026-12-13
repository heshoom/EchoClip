// EchoClip audio helper.
//
// Electron can record everything the PC plays, but not one app on its own.
// Windows can (the "process loopback" API, Windows 10 version 2004 and later),
// so this small program does that part and EchoClip runs it in the background.
//
//   EchoClipAudio list
//       Prints the apps that have audio open, as a JSON array:
//       [{ "exe": "Spotify.exe", "name": "Spotify", "path": "C:\\...", "playing": true }]
//
//   EchoClipAudio capture <sampleRate> <exeName>
//       Records every running copy of <exeName> (and the processes it starts)
//       until its standard input is closed. Copies that start later are picked
//       up as they appear.
//
//   EchoClipAudio capture-exclude <sampleRate> <processId>
//       Records everything the PC plays except that process and the processes
//       it started. EchoClip uses this so its own playback is not recorded.
//
//       Standard output is a stream of packets:
//           uint32 processId, uint32 byteCount, then byteCount bytes of
//           16-bit little-endian stereo PCM at <sampleRate>.
//       Standard error gets one JSON line whenever the state changes:
//           {"state":"waiting"}  {"state":"capturing"}  {"state":"error","message":"..."}
//
// Written in C# 5 on purpose: it builds with the compiler that ships inside
// Windows (.NET Framework), so nothing has to be installed. See
// scripts/build-helper.js.

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

[assembly: AssemblyTitle("EchoClip audio helper")]
[assembly: AssemblyDescription("Records the audio of a single app for EchoClip.")]
[assembly: AssemblyProduct("EchoClip")]
[assembly: AssemblyVersion("1.0.0.0")]
[assembly: AssemblyFileVersion("1.0.0.0")]

namespace EchoClip
{
    // ------------------------------------------------------------ Windows audio (COM)

    [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
    class MMDeviceEnumerator { }

    [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IMMDeviceEnumerator
    {
        void EnumAudioEndpoints(int dataFlow, int stateMask, out IMMDeviceCollection devices);
    }

    [ComImport, Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IMMDeviceCollection
    {
        void GetCount(out uint count);
        void Item(uint index, out IMMDevice device);
    }

    [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IMMDevice
    {
        void Activate(ref Guid iid, int clsCtx, IntPtr activationParams, [MarshalAs(UnmanagedType.IUnknown)] out object instance);
    }

    [ComImport, Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IAudioSessionManager2
    {
        void Unused_GetAudioSessionControl();
        void Unused_GetSimpleAudioVolume();
        void GetSessionEnumerator(out IAudioSessionEnumerator sessions);
    }

    [ComImport, Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IAudioSessionEnumerator
    {
        void GetCount(out int count);
        void GetSession(int index, [MarshalAs(UnmanagedType.IUnknown)] out object session);
    }

    [ComImport, Guid("BFB7FF88-7239-4FC9-8FA2-07C950BE9C6D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IAudioSessionControl2
    {
        void GetState(out int state);
        void Unused_GetDisplayName();
        void Unused_SetDisplayName();
        void Unused_GetIconPath();
        void Unused_SetIconPath();
        void Unused_GetGroupingParam();
        void Unused_SetGroupingParam();
        void Unused_RegisterAudioSessionNotification();
        void Unused_UnregisterAudioSessionNotification();
        void Unused_GetSessionIdentifier();
        void Unused_GetSessionInstanceIdentifier();
        [PreserveSig] int GetProcessId(out uint processId);
        [PreserveSig] int IsSystemSoundsSession();
    }

    [ComImport, Guid("1CB9AD4C-DBFA-4C32-B178-C2F568A703B2"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IAudioClient
    {
        void Initialize(int shareMode, uint streamFlags, long bufferDuration, long periodicity, IntPtr format, IntPtr sessionGuid);
        void GetBufferSize(out uint frames);
        void Unused_GetStreamLatency();
        void Unused_GetCurrentPadding();
        void Unused_IsFormatSupported();
        void Unused_GetMixFormat();
        void Unused_GetDevicePeriod();
        void Start();
        void Stop();
        void Unused_Reset();
        void SetEventHandle(IntPtr handle);
        void GetService(ref Guid iid, [MarshalAs(UnmanagedType.IUnknown)] out object service);
    }

    [ComImport, Guid("C8ADBD64-E71E-48A0-A4DE-185C395CD317"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IAudioCaptureClient
    {
        void GetBuffer(out IntPtr data, out uint frames, out uint flags, out ulong devicePosition, out ulong qpcPosition);
        void ReleaseBuffer(uint frames);
        void GetNextPacketSize(out uint frames);
    }

    [ComImport, Guid("72A22D78-CDE4-431D-B8CC-843A71199B6D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IActivateAudioInterfaceAsyncOperation
    {
        void GetActivateResult(out int result, [MarshalAs(UnmanagedType.IUnknown)] out object activated);
    }

    [ComImport, Guid("41D949AB-9862-444A-80F6-C261334DA5EB"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IActivateAudioInterfaceCompletionHandler
    {
        void ActivateCompleted(IActivateAudioInterfaceAsyncOperation operation);
    }

    /// <summary>Marks an object as safe to call from any thread, which the activation callback requires.</summary>
    [ComImport, Guid("94EA2B94-E9CC-49E0-C0FF-EE64CA8F5B90"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IAgileObject { }

    [StructLayout(LayoutKind.Sequential)]
    struct ActivationParams
    {
        public int ActivationType;      // 1 = process loopback
        public uint TargetProcessId;
        public int ProcessLoopbackMode; // 0 = this process and everything it starts
    }

    [StructLayout(LayoutKind.Sequential)]
    struct BlobPropVariant
    {
        public ushort Type;             // 65 = VT_BLOB
        public ushort Reserved1;
        public ushort Reserved2;
        public ushort Reserved3;
        public uint Size;
        public IntPtr Data;
    }

    [StructLayout(LayoutKind.Sequential, Pack = 1)]
    struct WaveFormat
    {
        public ushort FormatTag;        // 1 = PCM
        public ushort Channels;
        public uint SamplesPerSec;
        public uint AvgBytesPerSec;
        public ushort BlockAlign;
        public ushort BitsPerSample;
        public ushort ExtraSize;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct ProcessEntry
    {
        public uint Size;
        public uint Usage;
        public uint ProcessId;
        public IntPtr DefaultHeapId;
        public uint ModuleId;
        public uint Threads;
        public uint ParentProcessId;
        public int BasePriority;
        public uint Flags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
        public string ExeFile;
    }

    static class Native
    {
        public const string ProcessLoopbackDevice = "VAD\\Process_Loopback";

        [DllImport("Mmdevapi.dll", ExactSpelling = true, PreserveSig = false)]
        public static extern void ActivateAudioInterfaceAsync(
            [MarshalAs(UnmanagedType.LPWStr)] string deviceInterfacePath,
            ref Guid iid,
            IntPtr activationParams,
            IActivateAudioInterfaceCompletionHandler completionHandler,
            out IActivateAudioInterfaceAsyncOperation operation);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint processId);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
        public static extern bool Process32FirstW(IntPtr snapshot, ref ProcessEntry entry);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
        public static extern bool Process32NextW(IntPtr snapshot, ref ProcessEntry entry);

        [DllImport("kernel32.dll")]
        public static extern IntPtr OpenProcess(uint access, bool inherit, uint processId);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
        public static extern bool QueryFullProcessImageNameW(IntPtr process, uint flags, StringBuilder name, ref uint size);

        [DllImport("kernel32.dll")]
        public static extern bool CloseHandle(IntPtr handle);
    }

    // ------------------------------------------------------------ recording one process

    sealed class ActivationHandler : IActivateAudioInterfaceCompletionHandler, IAgileObject
    {
        public readonly ManualResetEvent Done = new ManualResetEvent(false);
        public IAudioClient Client;
        public Exception Error;

        public void ActivateCompleted(IActivateAudioInterfaceAsyncOperation operation)
        {
            try
            {
                int result;
                object activated;
                operation.GetActivateResult(out result, out activated);
                Marshal.ThrowExceptionForHR(result);
                Client = (IAudioClient)activated;
            }
            catch (Exception e)
            {
                Error = e;
            }
            Done.Set();
        }
    }

    /// <summary>Records one process, and everything it starts, on its own thread.</summary>
    sealed class Capture
    {
        const uint Loopback = 0x00020000;
        const uint EventCallback = 0x00040000;
        const uint AutoConvertPcm = 0x80000000;
        const uint DefaultQualityResampler = 0x08000000;
        const uint SilentBuffer = 0x2;
        const int HeaderBytes = 8;
        const int BytesPerFrame = 4;

        public readonly uint ProcessId;
        public volatile bool Started;
        public volatile bool Ended;
        public volatile string Error;

        readonly int sampleRate;
        readonly int loopbackMode; // 0 = include this process tree, 1 = exclude it
        readonly Stream output;
        readonly Thread thread;
        volatile bool stopRequested;

        public Capture(uint processId, int sampleRate, Stream output, int loopbackMode)
        {
            ProcessId = processId;
            this.sampleRate = sampleRate;
            this.loopbackMode = loopbackMode;
            this.output = output;
            thread = new Thread(Run);
            thread.IsBackground = true;
            thread.Priority = ThreadPriority.AboveNormal;
            thread.Start();
        }

        public void Stop()
        {
            stopRequested = true;
        }

        IAudioClient Activate()
        {
            ActivationParams parameters = new ActivationParams();
            parameters.ActivationType = 1;
            parameters.TargetProcessId = ProcessId;
            parameters.ProcessLoopbackMode = loopbackMode;

            IntPtr parametersPtr = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(ActivationParams)));
            IntPtr variantPtr = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(BlobPropVariant)));
            try
            {
                Marshal.StructureToPtr(parameters, parametersPtr, false);
                BlobPropVariant variant = new BlobPropVariant();
                variant.Type = 65;
                variant.Size = (uint)Marshal.SizeOf(typeof(ActivationParams));
                variant.Data = parametersPtr;
                Marshal.StructureToPtr(variant, variantPtr, false);

                ActivationHandler handler = new ActivationHandler();
                Guid iid = typeof(IAudioClient).GUID;
                IActivateAudioInterfaceAsyncOperation operation;
                Native.ActivateAudioInterfaceAsync(Native.ProcessLoopbackDevice, ref iid, variantPtr, handler, out operation);
                if (!handler.Done.WaitOne(10000)) throw new TimeoutException("Windows did not answer the request to record this app.");
                if (handler.Error != null) throw handler.Error;
                return handler.Client;
            }
            finally
            {
                Marshal.FreeHGlobal(variantPtr);
                Marshal.FreeHGlobal(parametersPtr);
            }
        }

        void Run()
        {
            IntPtr formatPtr = IntPtr.Zero;
            try
            {
                IAudioClient client = Activate();

                // A per-app stream has no format of its own: Windows converts to whatever is asked for.
                WaveFormat format = new WaveFormat();
                format.FormatTag = 1;
                format.Channels = 2;
                format.SamplesPerSec = (uint)sampleRate;
                format.BitsPerSample = 16;
                format.BlockAlign = BytesPerFrame;
                format.AvgBytesPerSec = (uint)(sampleRate * BytesPerFrame);
                formatPtr = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(WaveFormat)));
                Marshal.StructureToPtr(format, formatPtr, false);

                client.Initialize(0, Loopback | EventCallback | AutoConvertPcm | DefaultQualityResampler, 0, 0, formatPtr, IntPtr.Zero);

                uint bufferFrames;
                client.GetBufferSize(out bufferFrames);
                byte[] packet = new byte[HeaderBytes + Math.Max((int)bufferFrames, sampleRate) * BytesPerFrame];
                BitConverter.GetBytes(ProcessId).CopyTo(packet, 0);

                Guid captureIid = typeof(IAudioCaptureClient).GUID;
                object service;
                client.GetService(ref captureIid, out service);
                IAudioCaptureClient capture = (IAudioCaptureClient)service;

                using (AutoResetEvent ready = new AutoResetEvent(false))
                {
                    client.SetEventHandle(ready.SafeWaitHandle.DangerousGetHandle());
                    client.Start();
                    Started = true;

                    while (!stopRequested)
                    {
                        ready.WaitOne(200);
                        for (;;)
                        {
                            uint frames;
                            capture.GetNextPacketSize(out frames);
                            if (frames == 0) break;

                            IntPtr data;
                            uint flags;
                            ulong devicePosition, qpcPosition;
                            capture.GetBuffer(out data, out frames, out flags, out devicePosition, out qpcPosition);
                            int bytes = Math.Min((int)frames * BytesPerFrame, packet.Length - HeaderBytes);
                            if ((flags & SilentBuffer) != 0) Array.Clear(packet, HeaderBytes, bytes);
                            else Marshal.Copy(data, packet, HeaderBytes, bytes);
                            capture.ReleaseBuffer(frames);

                            BitConverter.GetBytes((uint)bytes).CopyTo(packet, 4);
                            lock (output)
                            {
                                output.Write(packet, 0, HeaderBytes + bytes);
                            }
                        }
                    }
                    client.Stop();
                }
            }
            catch (IOException)
            {
                // EchoClip has gone away and nobody is reading any more.
                Environment.Exit(0);
            }
            catch (Exception e)
            {
                Error = e.Message + " (0x" + Marshal.GetHRForException(e).ToString("X8") + ")";
            }
            finally
            {
                if (formatPtr != IntPtr.Zero) Marshal.FreeHGlobal(formatPtr);
                Ended = true;
            }
        }
    }

    // ------------------------------------------------------------ program

    static class Program
    {
        const int PollMilliseconds = 1500;
        const int RetryMilliseconds = 15000;
        const int MaxCaptures = 8;

        [MTAThread]
        static int Main(string[] args)
        {
            try
            {
                if (args.Length == 1 && args[0] == "list") return List();
                int rate;
                uint pid;
                if (args.Length == 3 && args[0] == "capture" && int.TryParse(args[1], out rate) && rate >= 8000 && rate <= 192000)
                {
                    return CaptureApp(rate, args[2]);
                }
                if (args.Length == 3 && args[0] == "capture-exclude" && int.TryParse(args[1], out rate) && rate >= 8000 && rate <= 192000 && uint.TryParse(args[2], out pid) && pid > 0)
                {
                    return CaptureExclude(rate, pid);
                }
                Console.Error.WriteLine("Usage: EchoClipAudio list | capture <sampleRate> <exeName> | capture-exclude <sampleRate> <processId>");
                return 2;
            }
            catch (Exception e)
            {
                Console.Error.WriteLine("{\"state\":\"error\",\"message\":" + Json(e.Message) + "}");
                return 1;
            }
        }

        static string Json(string text)
        {
            StringBuilder json = new StringBuilder("\"");
            foreach (char c in text ?? "")
            {
                if (c == '"' || c == '\\') json.Append('\\').Append(c);
                else if (c < ' ' || c > '~') json.Append("\\u").Append(((int)c).ToString("x4"));
                else json.Append(c);
            }
            return json.Append('"').ToString();
        }

        // ---- list

        static string ImagePath(uint processId)
        {
            IntPtr process = Native.OpenProcess(0x1000 /* query limited information */, false, processId);
            if (process == IntPtr.Zero) return null;
            try
            {
                StringBuilder path = new StringBuilder(1024);
                uint size = (uint)path.Capacity;
                return Native.QueryFullProcessImageNameW(process, 0, path, ref size) ? path.ToString() : null;
            }
            finally
            {
                Native.CloseHandle(process);
            }
        }

        static string FriendlyName(string path)
        {
            try
            {
                string description = FileVersionInfo.GetVersionInfo(path).FileDescription;
                if (!string.IsNullOrWhiteSpace(description)) return description.Trim();
            }
            catch (Exception) { }
            return Path.GetFileNameWithoutExtension(path);
        }

        static int List()
        {
            // exe name -> [path, "true"/"false" for playing]
            Dictionary<string, string[]> apps = new Dictionary<string, string[]>(StringComparer.OrdinalIgnoreCase);

            IMMDeviceEnumerator enumerator = (IMMDeviceEnumerator)new MMDeviceEnumerator();
            IMMDeviceCollection devices;
            enumerator.EnumAudioEndpoints(0 /* playback devices */, 1 /* that are active */, out devices);
            uint deviceCount;
            devices.GetCount(out deviceCount);

            for (uint d = 0; d < deviceCount; d++)
            {
                try
                {
                    IMMDevice device;
                    devices.Item(d, out device);
                    Guid iid = typeof(IAudioSessionManager2).GUID;
                    object activated;
                    device.Activate(ref iid, 23 /* CLSCTX_ALL */, IntPtr.Zero, out activated);
                    IAudioSessionEnumerator sessions;
                    ((IAudioSessionManager2)activated).GetSessionEnumerator(out sessions);
                    int sessionCount;
                    sessions.GetCount(out sessionCount);

                    for (int s = 0; s < sessionCount; s++)
                    {
                        object session;
                        sessions.GetSession(s, out session);
                        IAudioSessionControl2 control = session as IAudioSessionControl2;
                        if (control == null) continue;
                        if (control.IsSystemSoundsSession() == 0) continue;

                        int state;
                        control.GetState(out state);
                        if (state == 2 /* expired */) continue;

                        uint processId;
                        if (control.GetProcessId(out processId) < 0 || processId == 0) continue;
                        string path = ImagePath(processId);
                        if (path == null) continue;

                        string exe = Path.GetFileName(path);
                        bool playing = state == 1;
                        string[] known;
                        if (apps.TryGetValue(exe, out known))
                        {
                            if (playing) known[1] = "true";
                        }
                        else
                        {
                            apps[exe] = new string[] { path, playing ? "true" : "false" };
                        }
                    }
                }
                catch (Exception)
                {
                    // One misbehaving device shouldn't hide the apps on the others.
                }
            }

            StringBuilder json = new StringBuilder("[");
            foreach (KeyValuePair<string, string[]> app in apps)
            {
                if (json.Length > 1) json.Append(',');
                json.Append("{\"exe\":").Append(Json(app.Key))
                    .Append(",\"name\":").Append(Json(FriendlyName(app.Value[0])))
                    .Append(",\"path\":").Append(Json(app.Value[0]))
                    .Append(",\"playing\":").Append(app.Value[1]).Append('}');
            }
            json.Append(']');
            byte[] bytes = Encoding.ASCII.GetBytes(json.ToString());
            using (Stream stdout = Console.OpenStandardOutput())
            {
                stdout.Write(bytes, 0, bytes.Length);
            }
            return 0;
        }

        // ---- capture

        /// <summary>
        /// Every running process called <paramref name="exe"/> that wasn't started by another
        /// process of the same name. Recording one of these covers the whole app, because
        /// Windows includes the processes it started (a browser's tabs, a game's launcher).
        /// </summary>
        static List<uint> FindRoots(string exe)
        {
            Dictionary<uint, uint> parents = new Dictionary<uint, uint>();
            IntPtr snapshot = Native.CreateToolhelp32Snapshot(2 /* processes */, 0);
            if (snapshot != new IntPtr(-1))
            {
                try
                {
                    ProcessEntry entry = new ProcessEntry();
                    entry.Size = (uint)Marshal.SizeOf(typeof(ProcessEntry));
                    for (bool more = Native.Process32FirstW(snapshot, ref entry); more; more = Native.Process32NextW(snapshot, ref entry))
                    {
                        if (string.Equals(entry.ExeFile, exe, StringComparison.OrdinalIgnoreCase))
                        {
                            parents[entry.ProcessId] = entry.ParentProcessId;
                        }
                    }
                }
                finally
                {
                    Native.CloseHandle(snapshot);
                }
            }

            List<uint> roots = new List<uint>();
            foreach (KeyValuePair<uint, uint> process in parents)
            {
                if (!parents.ContainsKey(process.Value)) roots.Add(process.Key);
            }
            return roots;
        }

        static int CaptureApp(int rate, string exe)
        {
            // EchoClip holds the other end of standard input. When it closes, for
            // whatever reason, there is nobody left to record for.
            Thread watchdog = new Thread(delegate ()
            {
                try
                {
                    Stream stdin = Console.OpenStandardInput();
                    byte[] scratch = new byte[16];
                    while (stdin.Read(scratch, 0, scratch.Length) > 0) { }
                }
                catch (Exception) { }
                Environment.Exit(0);
            });
            watchdog.IsBackground = true;
            watchdog.Start();

            Stream output = Console.OpenStandardOutput();
            Dictionary<uint, Capture> captures = new Dictionary<uint, Capture>();
            Dictionary<uint, DateTime> failures = new Dictionary<uint, DateTime>();
            string lastError = null;
            string lastReport = null;

            for (;;)
            {
                List<uint> roots = FindRoots(exe);

                foreach (uint id in new List<uint>(captures.Keys))
                {
                    Capture capture = captures[id];
                    if (capture.Ended)
                    {
                        if (capture.Error != null)
                        {
                            lastError = capture.Error;
                            failures[id] = DateTime.UtcNow;
                        }
                        captures.Remove(id);
                    }
                    else if (!roots.Contains(id))
                    {
                        capture.Stop();
                        captures.Remove(id);
                    }
                }

                foreach (uint id in new List<uint>(failures.Keys))
                {
                    bool gone = !roots.Contains(id);
                    bool retry = (DateTime.UtcNow - failures[id]).TotalMilliseconds > RetryMilliseconds;
                    if (gone || retry) failures.Remove(id);
                }

                foreach (uint id in roots)
                {
                    if (captures.Count >= MaxCaptures) break;
                    if (!captures.ContainsKey(id) && !failures.ContainsKey(id)) captures[id] = new Capture(id, rate, output, 0);
                }

                bool recording = false;
                foreach (Capture capture in captures.Values) recording |= capture.Started && !capture.Ended;

                string report;
                if (recording) report = "{\"state\":\"capturing\"}";
                else if (failures.Count > 0) report = "{\"state\":\"error\",\"message\":" + Json(lastError) + "}";
                else if (captures.Count > 0) report = lastReport; // still starting up
                else report = "{\"state\":\"waiting\"}";

                if (report != null && report != lastReport)
                {
                    lastReport = report;
                    Console.Error.WriteLine(report);
                }

                // React quickly while something is starting, otherwise poll at a relaxed pace.
                Thread.Sleep(captures.Count > 0 && !recording ? 100 : PollMilliseconds);
            }
        }

        /// <summary>
        /// Records the whole PC except one process tree. Used so EchoClip can
        /// hear system audio without recording its own playback.
        /// </summary>
        static int CaptureExclude(int rate, uint processId)
        {
            Thread watchdog = new Thread(delegate ()
            {
                try
                {
                    Stream stdin = Console.OpenStandardInput();
                    byte[] scratch = new byte[16];
                    while (stdin.Read(scratch, 0, scratch.Length) > 0) { }
                }
                catch (Exception) { }
                Environment.Exit(0);
            });
            watchdog.IsBackground = true;
            watchdog.Start();

            Stream output = Console.OpenStandardOutput();
            Capture capture = new Capture(processId, rate, output, 1 /* exclude */);
            string lastReport = null;

            while (!capture.Ended)
            {
                string report;
                if (capture.Error != null) report = "{\"state\":\"error\",\"message\":" + Json(capture.Error) + "}";
                else if (capture.Started) report = "{\"state\":\"capturing\"}";
                else report = "{\"state\":\"waiting\"}";

                if (report != lastReport)
                {
                    lastReport = report;
                    Console.Error.WriteLine(report);
                }
                Thread.Sleep(capture.Started ? PollMilliseconds : 100);
            }

            if (capture.Error != null)
            {
                Console.Error.WriteLine("{\"state\":\"error\",\"message\":" + Json(capture.Error) + "}");
                return 1;
            }
            return 0;
        }
    }
}
