// Built once per package by buildGuard.mjs. Requires only Windows .NET Framework 4.x.
// Never enumerate the installation directory or interpret paths from a local file list.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using Microsoft.Win32;

internal static partial class InstallGuard
{
    const string Exe = "shinian.exe";
    const string Uninstaller = "Uninstall Shinian.exe";
    const string Pending = "ShinianPending";
    const string Identity = "ShinianUninstallerSHA256";
    const string CurrentHashes = "ShinianCurrentHashes";
    const string PreviousBackups = "ShinianPreviousBackups";
    const int MaxRetainedOfficialBackups = 1;
    const long DiskSafetyMarginBytes = 64L * 1024L * 1024L;
    const int SafeMaxPathLength = 248;
    const uint IoReparseTagCloudBase = 0x9000001Au;
    const uint IoReparseTagCloudMask = 0x0000F000u;

    static string root, payload, guid, version, installKey, uninstallKey, manifestId;
    static bool removing;
    static readonly StringComparer IgnoreCase = StringComparer.OrdinalIgnoreCase;
    static readonly List<Entry> Entries = new List<Entry>();

    // Internal hooks for compile-time partial-class unit tests only.
    // Production builds compile only InstallGuard.cs + Transaction.cs with these defaults.
    static Func<RegistryHive, RegistryView, string, string, string> ReadRegistryValue = DefaultReadRegistryValue;
    static Func<string, long> GetAvailableFreeSpace = DefaultGetAvailableFreeSpace;
    static Action<string, string> CopyStagedFile = DefaultCopyStagedFile;

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode, Pack = 4)]
    struct Win32FindData
    {
        public uint dwFileAttributes;
        public long ftCreationTime;
        public long ftLastAccessTime;
        public long ftLastWriteTime;
        public uint nFileSizeHigh;
        public uint nFileSizeLow;
        public uint dwReserved0;
        public uint dwReserved1;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
        public string cFileName;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 14)]
        public string cAlternateFileName;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr FindFirstFile(string lpFileName, out Win32FindData lpFindFileData);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool FindClose(IntPtr hFindFile);

    sealed class Entry
    {
        public string Name, Hash;
        public string Target { get { return Path.Combine(root, Name); } }
        public string Source { get { return Path.Combine(payload, Name); } }
    }

    static void Require(bool ok, string message)
    {
        if (!ok) throw new InvalidOperationException(message);
    }

    static string DefaultReadRegistryValue(RegistryHive hive, RegistryView view, string key, string name)
    {
        using (var baseKey = RegistryKey.OpenBaseKey(hive, view))
        using (var rk = baseKey.OpenSubKey(key))
        {
            object value = rk == null ? null : rk.GetValue(name, null, RegistryValueOptions.DoNotExpandEnvironmentNames);
            Require(value == null || value is string, "安装记录格式不正确，请保留原目录并核对安装信息。");
            return (string)value;
        }
    }

    static long DefaultGetAvailableFreeSpace(string path)
    {
        return new DriveInfo(Path.GetPathRoot(path)).AvailableFreeSpace;
    }

    static void DefaultCopyStagedFile(string source, string target)
    {
        File.Copy(source, target, false);
    }

    static string Digest(Stream stream)
    {
        using (var algorithm = new SHA256Cng())
            return BitConverter.ToString(algorithm.ComputeHash(stream)).Replace("-", "").ToLowerInvariant();
    }

    static bool IsCloudReparsePoint(string path)
    {
        Win32FindData data;
        IntPtr handle = FindFirstFile(path.TrimEnd('\\'), out data);
        if (handle == IntPtr.Zero || handle == new IntPtr(-1)) return false;
        try
        {
            if ((data.dwFileAttributes & (uint)FileAttributes.ReparsePoint) == 0) return false;
            return (data.dwReserved0 & ~IoReparseTagCloudMask) == IoReparseTagCloudBase;
        }
        finally
        {
            FindClose(handle);
        }
    }

    static bool TryParseSemver(string text, out int major, out int minor, out int patch, out string[] pre)
    {
        major = 0;
        minor = 0;
        patch = 0;
        pre = null;
        if (String.IsNullOrEmpty(text)) return false;
        int dash = text.IndexOf('-');
        string core = dash >= 0 ? text.Substring(0, dash) : text;
        string suffix = dash >= 0 ? text.Substring(dash + 1) : null;
        string[] parts = core.Split('.');
        if (parts.Length != 3) return false;
        if (!TryParseCorePart(parts[0], out major) ||
            !TryParseCorePart(parts[1], out minor) ||
            !TryParseCorePart(parts[2], out patch))
            return false;
        if (suffix != null)
        {
            if (suffix.Length == 0) return false;
            string[] ids = suffix.Split('.');
            foreach (string id in ids)
            {
                if (id.Length == 0) return false;
                for (int i = 0; i < id.Length; i++)
                {
                    char ch = id[i];
                    bool ok = (ch >= '0' && ch <= '9') || (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || ch == '-';
                    if (!ok) return false;
                }
            }
            pre = ids;
        }
        return true;
    }

    static bool TryParseCorePart(string text, out int value)
    {
        value = 0;
        if (String.IsNullOrEmpty(text)) return false;
        if (text.Length > 1 && text[0] == '0') return false;
        for (int i = 0; i < text.Length; i++)
            if (text[i] < '0' || text[i] > '9') return false;
        return Int32.TryParse(text, out value) && value >= 0;
    }

    static bool IsAllDigits(string text)
    {
        if (String.IsNullOrEmpty(text)) return false;
        for (int i = 0; i < text.Length; i++)
            if (text[i] < '0' || text[i] > '9') return false;
        return true;
    }

    static bool TryCompareSemver(string left, string right, out int comparison)
    {
        comparison = 0;
        int lMaj, lMin, lPat, rMaj, rMin, rPat;
        string[] lPre, rPre;
        if (!TryParseSemver(left, out lMaj, out lMin, out lPat, out lPre) ||
            !TryParseSemver(right, out rMaj, out rMin, out rPat, out rPre))
            return false;
        if (lMaj != rMaj) { comparison = lMaj.CompareTo(rMaj); return true; }
        if (lMin != rMin) { comparison = lMin.CompareTo(rMin); return true; }
        if (lPat != rPat) { comparison = lPat.CompareTo(rPat); return true; }
        if (lPre == null && rPre == null) { comparison = 0; return true; }
        if (lPre == null) { comparison = 1; return true; }
        if (rPre == null) { comparison = -1; return true; }
        int len = Math.Min(lPre.Length, rPre.Length);
        for (int i = 0; i < len; i++)
        {
            if (lPre[i] == rPre[i]) continue;
            bool lNum = IsAllDigits(lPre[i]);
            bool rNum = IsAllDigits(rPre[i]);
            if (lNum && rNum)
            {
                long lv, rv;
                if (Int64.TryParse(lPre[i], out lv) && Int64.TryParse(rPre[i], out rv))
                {
                    comparison = lv.CompareTo(rv);
                    return true;
                }
            }
            if (lNum != rNum)
            {
                comparison = lNum ? -1 : 1;
                return true;
            }
            comparison = String.CompareOrdinal(lPre[i], rPre[i]);
            return true;
        }
        comparison = lPre.Length.CompareTo(rPre.Length);
        return true;
    }

    static void LoadManifest()
    {
        Entries.Clear();
        using (var input = Assembly.GetExecutingAssembly().GetManifestResourceStream("payload"))
        {
            manifestId = Digest(input);
            input.Position = 0;
            using (var reader = new StreamReader(input, Encoding.UTF8))
            {
                guid = reader.ReadLine();
                version = reader.ReadLine();
                installKey = @"Software\" + guid;
                uninstallKey = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\" + guid;
                string line;
                while ((line = reader.ReadLine()) != null)
                {
                    string[] fields = line.Split('\t');
                    string name = fields[1];
                    string top = name.Split('\\')[0];
                    Require(!Path.IsPathRooted(name) && !name.Contains(":") && !name.Contains("/") &&
                        !name.Split('\\').Any(p => p == "" || p == "." || p == ".." || p.TrimEnd('.', ' ') != p) &&
                        !IgnoreCase.Equals(top, "data") && !IgnoreCase.Equals(top, "app-data") &&
                        !IgnoreCase.Equals(top, ".shinian") && !IgnoreCase.Equals(top, Uninstaller),
                        "安装包的文件列表不符合要求。");
                    var entry = new Entry { Name = name, Hash = fields[0] };
                    if (IgnoreCase.Equals(name, Exe)) Entries.Insert(0, entry);
                    else Entries.Add(entry);
                }
            }
        }
    }

    // Check each component, including the parent of the chosen destination and any
    // existing leaf. A missing file is distinct from an ACL or other I/O failure.
    static bool Exists(string path, bool directory = false, bool allowCloudAncestors = false)
    {
        string current = Path.GetPathRoot(path);
        foreach (string part in path.Substring(current.Length).Split('\\'))
        {
            if (part.Length == 0) continue;
            current = Path.Combine(current, part);
            FileAttributes attrs;
            try { attrs = File.GetAttributes(current); }
            catch (FileNotFoundException) { return false; }
            catch (DirectoryNotFoundException) { return false; }
            if ((attrs & FileAttributes.ReparsePoint) != 0)
            {
                bool allowedCloudAncestor = allowCloudAncestors && !IgnoreCase.Equals(current, path) && IsCloudReparsePoint(current);
                Require(allowedCloudAncestor, "路径含有目录联接或符号链接，已停止操作。\r\n" + current);
            }
            Require(((attrs & FileAttributes.Directory) != 0) == (directory || !IgnoreCase.Equals(current, path)),
                "文件与文件夹重名，请先检查路径。\r\n" + current);
        }
        return true;
    }

    // Check only components inside baseDir (used for %TEMP% payload staging where
    // system TEMP ancestors may reside on a mount point or redirected drive).
    static bool ExistsRelative(string baseDir, string fullPath, bool directory = false)
    {
        FileAttributes baseAttrs;
        try { baseAttrs = File.GetAttributes(baseDir); }
        catch (FileNotFoundException) { return false; }
        catch (DirectoryNotFoundException) { return false; }
        Require((baseAttrs & FileAttributes.ReparsePoint) == 0 && (baseAttrs & FileAttributes.Directory) != 0,
            "临时解包目录含有目录联接或符号链接，已停止操作。\r\n" + baseDir);
        string prefix = baseDir.EndsWith("\\", StringComparison.Ordinal) ? baseDir : baseDir + "\\";
        Require(fullPath.StartsWith(prefix, StringComparison.OrdinalIgnoreCase), "临时文件路径越界。\r\n" + fullPath);
        string current = baseDir;
        foreach (string part in fullPath.Substring(prefix.Length).Split('\\'))
        {
            if (part.Length == 0) continue;
            current = Path.Combine(current, part);
            FileAttributes attrs;
            try { attrs = File.GetAttributes(current); }
            catch (FileNotFoundException) { return false; }
            catch (DirectoryNotFoundException) { return false; }
            Require((attrs & FileAttributes.ReparsePoint) == 0, "临时解包路径含有目录联接或符号链接，已停止操作。\r\n" + current);
            Require(((attrs & FileAttributes.Directory) != 0) == (directory || !IgnoreCase.Equals(current, fullPath)),
                "文件与文件夹重名，请先检查路径。\r\n" + current);
        }
        return true;
    }

    static string CollapseLocalPath(string path, string errorMessage)
    {
        Require(!String.IsNullOrWhiteSpace(path) &&
            path.IndexOf('/') < 0 &&
            !path.StartsWith(@"\\", StringComparison.Ordinal) &&
            path.Length >= 3 &&
            ((path[0] >= 'A' && path[0] <= 'Z') || (path[0] >= 'a' && path[0] <= 'z')) &&
            path[1] == ':' && path[2] == '\\',
            errorMessage);
        var sb = new StringBuilder(path.Length);
        sb.Append(path[0]);
        sb.Append(':');
        sb.Append('\\');
        bool prevSlash = true;
        for (int i = 3; i < path.Length; i++)
        {
            char ch = path[i];
            if (ch == '\\')
            {
                if (!prevSlash) sb.Append('\\');
                prevSlash = true;
            }
            else
            {
                sb.Append(ch);
                prevSlash = false;
            }
        }
        string collapsed = sb.ToString().TrimEnd('\\');
        Require(collapsed.Length > 3, errorMessage);
        Require(collapsed.Length < SafeMaxPathLength,
            "所选安装目录路径过长（当前 " + collapsed.Length + " 字符，系统路径上限要求短于 " + SafeMaxPathLength + " 字符），请选择更短的目录路径。");
        string[] parts = collapsed.Substring(3).Split('\\');
        Require(!parts.Any(p => p.Length == 0 || p == "." || p == ".." || p.TrimEnd('.', ' ') != p), errorMessage);
        string full = Path.GetFullPath(collapsed).TrimEnd('\\');
        Require(full.Length > 3 && IgnoreCase.Equals(full, collapsed), errorMessage);
        return full;
    }

    static string NormalRoot(string path)
    {
        const string invalid = "请选择本机磁盘中的独立程序文件夹，不能使用盘符根目录或数据目录。";
        string full = CollapseLocalPath(path, invalid);
        Require(!new[] { "data", "app-data" }.Contains(Path.GetFileName(full), IgnoreCase) &&
            !full.Split('\\').Contains(".shinian", IgnoreCase),
            invalid);
        Exists(full, true);
        return full;
    }

    static string NormalPayloadRoot(string path)
    {
        const string invalid = "临时解包目录路径无效。";
        string full = CollapseLocalPath(path, invalid);
        FileAttributes attrs;
        try { attrs = File.GetAttributes(full); }
        catch (FileNotFoundException) { throw new InvalidOperationException("临时解包目录不存在。\r\n" + full); }
        catch (DirectoryNotFoundException) { throw new InvalidOperationException("临时解包目录不存在。\r\n" + full); }
        Require((attrs & FileAttributes.Directory) != 0 && (attrs & FileAttributes.ReparsePoint) == 0,
            "临时解包目录含有目录联接或符号链接，已停止操作。\r\n" + full);
        return full;
    }

    static string Hash(string file)
    {
        string result = null;
        RetryTransientIo(() =>
        {
            if (!Exists(file)) return;
            using (var stream = File.Open(file, FileMode.Open, FileAccess.Read, FileShare.Read))
                result = Digest(stream);
        });
        return result;
    }

    static string HashPayloadFile(string baseDir, string file)
    {
        string result = null;
        RetryTransientIo(() =>
        {
            if (!ExistsRelative(baseDir, file)) return;
            using (var stream = File.Open(file, FileMode.Open, FileAccess.Read, FileShare.Read))
                result = Digest(stream);
        });
        return result;
    }

    static string HashSingleFileNoSelfLink(string file)
    {
        string full = CollapseLocalPath(file, "卸载程序路径无效。");
        FileAttributes attrs;
        try { attrs = File.GetAttributes(full); }
        catch (FileNotFoundException) { return null; }
        catch (DirectoryNotFoundException) { return null; }
        Require((attrs & FileAttributes.Directory) == 0 && (attrs & FileAttributes.ReparsePoint) == 0,
            "卸载程序路径含有符号链接或不是常规文件。\r\n" + full);
        using (var stream = File.Open(full, FileMode.Open, FileAccess.Read, FileShare.Read))
            return Digest(stream);
    }

    static string Read(string key, string name)
    {
        return ReadRegistryValue(RegistryHive.CurrentUser, RegistryView.Registry64, key, name);
    }

    static string ConflictingMachineInstall()
    {
        foreach (RegistryView view in new[] { RegistryView.Registry64, RegistryView.Registry32 })
        {
            foreach (string key in new[] { installKey, uninstallKey })
            {
                string loc = ReadRegistryValue(RegistryHive.LocalMachine, view, key, "InstallLocation");
                if (!String.IsNullOrEmpty(loc) && (!removing || !SeparateMachineDirectory(loc))) return loc;
            }
            string cmd = ReadRegistryValue(RegistryHive.LocalMachine, view, uninstallKey, "UninstallString");
            if (String.IsNullOrEmpty(cmd)) continue;
            int end = cmd.IndexOf('"', 1);
            if (!removing || !cmd.StartsWith("\"") || end <= 1) return cmd;
            string file = cmd.Substring(1, end - 1);
            if (!IgnoreCase.Equals(Path.GetFileName(file), Uninstaller) ||
                !SeparateMachineDirectory(Path.GetDirectoryName(file))) return cmd;
        }
        return null;
    }

    static bool SeparateMachineDirectory(string path)
    {
        try
        {
            string machine = NormalRoot(path);
            return !machine.Contains("~") && !root.Contains("~") &&
                !(root + "\\").StartsWith(machine + "\\", StringComparison.OrdinalIgnoreCase) &&
                !(machine + "\\").StartsWith(root + "\\", StringComparison.OrdinalIgnoreCase);
        }
        catch (Exception) { return false; }
    }

    static void Set(string name, string value)
    {
        using (var rk = Registry.CurrentUser.CreateSubKey(installKey))
        {
            if (value == null) rk.DeleteValue(name, false);
            else rk.SetValue(name, value);
            rk.Flush();
        }
    }

    static HashSet<string> ReadOfficialHashes()
    {
        var result = new HashSet<string>(IgnoreCase);
        string raw = Read(installKey, CurrentHashes);
        if (String.IsNullOrEmpty(raw)) return result;
        foreach (string item in raw.Split(new[] { '\n' }, StringSplitOptions.RemoveEmptyEntries))
            result.Add(item);
        return result;
    }

    static void Register(string uninstallerHash)
    {
        string command = "\"" + Path.Combine(root, Uninstaller) + "\" /currentuser";
        using (var key = Registry.CurrentUser.CreateSubKey(uninstallKey))
        {
            key.SetValue("DisplayName", "拾念 SHINIAN " + version);
            key.SetValue("DisplayVersion", version);
            key.SetValue("DisplayIcon", Path.Combine(root, Exe) + ",0");
            key.SetValue("InstallLocation", root);
            key.SetValue("UninstallString", command);
            key.SetValue("QuietUninstallString", command + " /S");
            key.SetValue("NoModify", 1);
            key.SetValue("NoRepair", 1);
            key.SetValue("EstimatedSize", (int)(Entries.Sum(e => new FileInfo(e.Target).Length) / 1024));
            key.Flush();
        }
        Set("InstallLocation", root);
        Set("ShortcutName", "拾念 SHINIAN");
        Set("KeepShortcuts", "true");
        Set(Identity, uninstallerHash);
        // Match receipts by BOTH the file's relative path and its contents.
        // A user copy of another bundled file must never be pruned as an original.
        Set(CurrentHashes, String.Join("\n", Entries.Select(e => e.Hash + "\t" + e.Name)));
    }

    static void RemoveEmptyKey(string keyPath)
    {
        using (var key = Registry.CurrentUser.OpenSubKey(keyPath))
            if (key == null || key.ValueCount != 0 || key.SubKeyCount != 0) return;
        Registry.CurrentUser.DeleteSubKey(keyPath, false);
    }

    static void Unregister()
    {
        // These are the two per-user keys owned by this app ID, never an HKLM key.
        // Only remove values written by Shinian; preserve any third-party subkeys/values.
        using (var key = Registry.CurrentUser.OpenSubKey(uninstallKey, true))
        {
            if (key != null)
            {
                foreach (string name in new[] {
                    "DisplayName", "DisplayVersion", "DisplayIcon", "InstallLocation",
                    "UninstallString", "QuietUninstallString", "NoModify", "NoRepair", "EstimatedSize",
                    "Comments", "HelpLink", "URLInfoAbout", "URLUpdateInfo", "Readme", "Publisher"
                })
                    key.DeleteValue(name, false);
                key.Flush();
            }
        }
        RemoveEmptyKey(uninstallKey);
        foreach (string name in new[] { "InstallLocation", "KeepShortcuts", "ShortcutName", Identity, CurrentHashes, PreviousBackups })
            Set(name, null);
    }

    static void RemoveEmptyInstallKey()
    {
        RemoveEmptyKey(installKey);
    }

    static bool CheckInstallation(string installedHash)
    {
        string location = Read(installKey, "InstallLocation");
        string oldVersion = Read(uninstallKey, "DisplayVersion");
        string command = Read(uninstallKey, "UninstallString");
        string machineLocation = ConflictingMachineInstall();
        if (!String.IsNullOrEmpty(machineLocation))
        {
            Require(false,
                "检测到此前以管理员身份为所有用户安装的旧版拾念，原位置为：\r\n" + machineLocation +
                "\r\n请先备份原目录及外部工作空间并导出恢复密钥，勿直接运行旧卸载器。迁移期间可使用独立目录中的便携版，参阅 Windows 升级指南。");
        }
        if (String.IsNullOrEmpty(location))
        {
            Require(!removing && command == null && oldVersion == null, "安装记录不完整，请核对原安装目录，避免误删或覆盖文件。");
            return false;
        }
        Require(IgnoreCase.Equals(root, NormalRoot(location)),
            "检测到已有安装。请在原目录升级，以保留原工作空间和密钥。原目录为\r\n" + location);
        int versionCmp;
        Require(TryCompareSemver(oldVersion, version, out versionCmp) && versionCmp <= 0,
            "现有版本较新或无法识别，已阻止降级。");
        Require(command != null && command.StartsWith("\"" + Path.Combine(root, Uninstaller) + "\"", StringComparison.OrdinalIgnoreCase),
            "卸载程序或安装记录缺失，无法确认目录归属。");
        string expected = Read(installKey, Identity);
        if (expected == null)
        {
            // 0.1.0 predates receipts. Check its registration and executable; never
            // execute its directory-wide cleanup. If 0.1.0's unsigned uninstaller was
            // quarantined by AV, still allow in-place repair upgrade when exe + asar match.
            string exe = Path.Combine(root, Exe);
            Require(!removing && oldVersion == "0.1.0" && Exists(exe) && Exists(Path.Combine(root, @"resources\app.asar"))
                && FileVersionInfo.GetVersionInfo(exe).ProductName == "Shinian",
                "无法识别旧版拾念，请核对安装位置。");
        }
        else if (installedHash == null)
        {
            Require(!removing, "卸载程序缺失，请用安装包在原目录修复。");
            var receipt = ReadOfficialHashes();
            string registered = Read(uninstallKey, "InstallLocation");
            Require(IsValidSha256(expected) && receipt.Contains(expected + "\t" + Uninstaller) &&
                !String.IsNullOrEmpty(registered) && IgnoreCase.Equals(root, NormalRoot(registered)),
                "卸载程序缺失，安装记录校验失败。请保留原目录。");
            foreach (string name in new[] { Exe, @"resources\app.asar" })
            {
                string actual = Hash(Path.Combine(root, name));
                Require(actual != null && receipt.Contains(actual + "\t" + name),
                    "卸载程序缺失，原版程序文件校验失败。请保留原目录。\r\n" + name);
            }
        }
        else
        {
            Require(expected == installedHash, "卸载程序已被替换，已停止操作。");
        }
        return true;
    }

    static bool InspectShortcut(string instDir, string linkPath, bool creating)
    {
        try
        {
            string normalizedRoot = NormalRoot(instDir);
            string fullLink = CollapseLocalPath(linkPath, "快捷方式路径无效。");
            if (!IgnoreCase.Equals(Path.GetExtension(fullLink), ".lnk")) return false;
            bool exists = Exists(fullLink, false, true);
            if (creating) return !exists && Directory.Exists(Path.GetDirectoryName(fullLink));
            if (!exists) return false;
            dynamic shell = Activator.CreateInstance(Type.GetTypeFromProgID("WScript.Shell"));
            dynamic link = shell.CreateShortcut(fullLink);
            string target = (string)link.TargetPath;
            string arguments = (string)link.Arguments;
            if (!String.IsNullOrEmpty(arguments) || String.IsNullOrEmpty(target)) return false;
            string fullTarget = CollapseLocalPath(target, "快捷方式目标无效。");
            string expectedExe = Path.Combine(normalizedRoot, Exe);
            if (!IgnoreCase.Equals(fullTarget, expectedExe)) return false;
            string hotkey = (string)link.Hotkey;
            string icon = (string)link.IconLocation;
            string cwd = (string)link.WorkingDirectory;
            string description = (string)link.Description;
            return (String.IsNullOrEmpty(hotkey) || IgnoreCase.Equals(hotkey, "None")) &&
                (String.IsNullOrEmpty(icon) || icon == ",0" || IgnoreCase.Equals(icon, expectedExe + ",0")) &&
                (String.IsNullOrEmpty(cwd) || IgnoreCase.Equals(cwd.TrimEnd('\\'), normalizedRoot)) &&
                (String.IsNullOrEmpty(description) ||
                    description == "拾念 SHINIAN — Local-first 开源 AI 个人成长桌面软件（念头 → 实践 → 经验 → 成长日记 → 伙伴复盘）") &&
                (int)link.WindowStyle == 1;
        }
        catch (Exception)
        {
            return false;
        }
    }

    static void CheckAncestorsNotAppDataOrVault()
    {
        for (DirectoryInfo dir = new DirectoryInfo(root); dir != null; dir = dir.Parent)
        {
            Require(!Directory.Exists(Path.Combine(dir.FullName, ".shinian")),
                "检测到工作空间。请选择工作空间之外的程序目录。");
            bool hasConfig = File.Exists(Path.Combine(dir.FullName, "app-config.json"));
            bool hasKeystore = Directory.Exists(Path.Combine(dir.FullName, "keystore"));
            bool isAppDataName = IgnoreCase.Equals(dir.Name, "app-data");
            bool siblingAppMarkers = dir.Parent != null &&
                (File.Exists(Path.Combine(dir.Parent.FullName, Exe)) || Directory.Exists(Path.Combine(dir.Parent.FullName, "data")));
            Require(!((hasConfig && hasKeystore) || (isAppDataName && (hasConfig || hasKeystore || siblingAppMarkers))),
                "检测到拾念本机配置与密钥目录（app-data）。请选择数据目录之外的程序目录。");
        }
    }

    static void Run(string[] args)
    {
        Require(args.Length == 3 && (args[0] == "install" || args[0] == "remove"), "参数错误。");
        root = NormalRoot(args[1]);
        removing = args[0] == "remove";
        if (!removing)
        {
            CheckAncestorsNotAppDataOrVault();
            payload = NormalPayloadRoot(args[2]);
        }
        else
        {
            string runner = CollapseLocalPath(args[2], "卸载程序路径无效。");
            Require(!IgnoreCase.Equals(runner, Path.Combine(root, Uninstaller)),
                "不支持通过 _?= 参数就地同步运行卸载程序，请直接运行 Uninstall Shinian.exe（可带 /S），由卸载程序通过临时副本安全执行。");
        }
        if (Recover()) return;
        string uninstaller = Path.Combine(root, Uninstaller);
        string installed = Hash(uninstaller);
        bool upgrade = CheckInstallation(installed);
        string incoming = removing
            ? HashSingleFileNoSelfLink(args[2])
            : HashPayloadFile(payload, Path.Combine(payload, Uninstaller));
        Require(incoming != null && (!removing || installed == incoming),
            "安装包不完整或卸载版本与当前安装不匹配。请使用当前目录内的卸载程序。");
        Entries.Add(new Entry { Name = Uninstaller, Hash = incoming });
        Apply(upgrade);
    }

    static int Main(string[] args)
    {
        if (args.Length == 3 && (args[0] == "owns-link" || args[0] == "can-create-link"))
        {
            return InspectShortcut(args[1], args[2], args[0] == "can-create-link") ? 0 : 1;
        }
        try
        {
            LoadManifest();
            using (var mutex = new Mutex(false, @"Local\ShinianSetup-" + guid))
            {
                try { Require(mutex.WaitOne(0), "另一个安装或卸载操作还在进行。"); }
                catch (AbandonedMutexException) { /* Recover below while owning the mutex. */ }
                try { Run(args); }
                finally { mutex.ReleaseMutex(); }
            }
            return 0;
        }
        catch (Exception error)
        {
            string message = error.Message;
            if (error is PathTooLongException)
                message = "所选安装目录路径过长，请选择更短的目录路径。\r\n" + message;
            else if (IsDiskFull(error))
                message = "磁盘剩余空间不足，操作已中止并清理临时文件。请清理空间后重试。\r\n" + message;
            else if (error is IOException || error is UnauthorizedAccessException)
                message = "请完全退出拾念，检查文件占用、磁盘空间和目录写入权限后重试。\r\n" + message;
            try { File.WriteAllText(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "reason.txt"),
                message, new UnicodeEncoding(false, false)); }
            catch (Exception) { /* NSIS also has a generic failure message. */ }
            return 1;
        }
    }
}
