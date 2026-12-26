using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text;
using System.Threading;

internal static partial class InstallGuard
{
    const int HResultSharingViolation = unchecked((int)0x80070020);
    const int HResultLockViolation = unchecked((int)0x80070021);
    const int HResultDiskFull = unchecked((int)0x80070070);
    const int HResultHandleDiskFull = unchecked((int)0x80070027);
    static readonly int[] TransientBackoffMs = new[] { 100, 200, 300, 400, 500, 500 };

    sealed class Change
    {
        public int Index;
        public string Original;
        public Entry File { get { return Entries[Index]; } }
        public string Backup { get { return Path.Combine(work, Index + ".bak"); } }
        public string Staged { get { return Path.Combine(work, Index + ".new"); } }
    }

    sealed class BackupRecord
    {
        public string Id;
        public bool AllOfficial;
        public string IndexHash;
        public List<KeyValuePair<int, string>> OfficialItems;
    }

    static string work;

    static bool IsDiskFull(Exception error)
    {
        var io = error as IOException;
        if (io == null) return false;
        int hr = System.Runtime.InteropServices.Marshal.GetHRForException(io);
        return hr == HResultDiskFull || hr == HResultHandleDiskFull;
    }

    static bool IsTransientLock(Exception error)
    {
        if (error is UnauthorizedAccessException) return true;
        var io = error as IOException;
        if (io == null) return false;
        int hr = System.Runtime.InteropServices.Marshal.GetHRForException(io);
        return hr == HResultSharingViolation || hr == HResultLockViolation;
    }

    static void RetryTransientIo(Action action)
    {
        for (int attempt = 0; ; attempt++)
        {
            try
            {
                action();
                return;
            }
            catch (Exception error)
            {
                if (attempt >= TransientBackoffMs.Length || !IsTransientLock(error)) throw;
                Thread.Sleep(TransientBackoffMs[attempt]);
            }
        }
    }

    static void ClearReadOnlyIfPresent(string path)
    {
        FileAttributes attrs = File.GetAttributes(path);
        if ((attrs & FileAttributes.ReadOnly) != 0)
            File.SetAttributes(path, attrs & ~FileAttributes.ReadOnly);
    }

    static void EnsureUnlocked(string path)
    {
        Require(Exists(path), "目标文件在检查期间消失。\r\n" + path);
        RetryTransientIo(() =>
        {
            // The writability probe must not permanently change the original file.
            FileAttributes original = File.GetAttributes(path);
            bool readOnly = (original & FileAttributes.ReadOnly) != 0;
            if (readOnly) File.SetAttributes(path, original & ~FileAttributes.ReadOnly);
            try
            {
                using (File.Open(path, FileMode.Open, FileAccess.ReadWrite, FileShare.None)) { }
            }
            finally
            {
                if (readOnly) File.SetAttributes(path, original);
            }
        });
    }

    static void MakeDirectory(string path)
    {
        if (!Exists(path, true)) Directory.CreateDirectory(path);
        Require(Exists(path, true), "无法创建目录。\r\n" + path);
    }

    static void Move(string source, string target, string expected)
    {
        RetryTransientIo(() =>
        {
            Require(Hash(source) == expected && !Exists(target), "操作期间文件发生变化，已停止替换。\r\n" + target);
            File.Move(source, target);
        });
    }

    static void RemoveKnownFile(string path, string expected)
    {
        RetryTransientIo(() =>
        {
            string actual = Hash(path);
            if (actual == null) return;
            Require(actual == expected, "文件已被修改，已保留原件。\r\n" + path);
            ClearReadOnlyIfPresent(path);
            File.Delete(path);
        });
    }

    // Only used for *.new files created inside this run's dedicated work folder.
    // Truncated files from disk-full failures will not match the full SHA-256 and
    // must still be cleaned up unconditionally after reparse-point verification.
    static void RemoveStagingFile(string path)
    {
        if (!Exists(path)) return;
        ClearReadOnlyIfPresent(path);
        RetryTransientIo(() => File.Delete(path));
    }

    const string IndexHeader = "Backup\tSHA256\tKind\tOriginal";

    // Legacy packages wrote directly to files.tsv. Accept interrupted output only
    // when the bytes are an exact prefix of the map for this journal.
    static bool ConsumePrefix(byte[] data, ref int offset, byte[] expected)
    {
        int length = Math.Min(data.Length - offset, expected.Length);
        for (int i = 0; i < length; i++)
            if (data[offset + i] != expected[i]) return false;
        offset += length;
        return true;
    }

    static bool IsOurIndex(byte[] data, List<Change> changes)
    {
        if (!changes.Any(c => c.Original != null)) return false;
        int offset = 0;
        if (data.Length > 0 && data[0] == 0xef)
        {
            if (!ConsumePrefix(data, ref offset, Encoding.UTF8.GetPreamble())) return false;
        }
        else if (data.Length > 0 && data.Length < IndexHeader.Length) return false;
        string newline = data.Contains((byte)'\r') ? "\r\n" : "\n";
        if (!ConsumePrefix(data, ref offset, Encoding.UTF8.GetBytes(IndexHeader + newline))) return false;
        foreach (Change c in changes.Where(c => c.Original != null))
        {
            if (offset == data.Length) return true;
            string prefix = c.Index + ".bak\t" + c.Original + "\t";
            string suffix = "\t" + c.File.Name + newline;
            if (!ConsumePrefix(data, ref offset, Encoding.UTF8.GetBytes(prefix + "official" + suffix)) &&
                !ConsumePrefix(data, ref offset, Encoding.UTF8.GetBytes(prefix + "modified-or-legacy" + suffix))) return false;
        }
        return offset == data.Length;
    }

    static void RemoveIndexFile(string folder, List<Change> changes)
    {
        foreach (string name in new[] { "files.tsv.tmp", "files.tsv" })
        {
            string file = Path.Combine(folder, name);
            if (!Exists(file) || new FileInfo(file).Length > 1024L * (changes.Count + 1)) continue;
            byte[] bytes = null;
            RetryTransientIo(() => { bytes = File.ReadAllBytes(file); });
            if (IsOurIndex(bytes, changes))
                using (var stream = new MemoryStream(bytes)) RemoveKnownFile(file, Digest(stream));
        }
    }

    static void WriteIndex(List<Change> retained, HashSet<string> previousOfficialHashes)
    {
        string index = Path.Combine(work, "files.tsv");
        string temp = index + ".tmp";
        Require(!Exists(index) && !Exists(temp), "文件对应表已存在，已停止操作。");
        using (var stream = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None))
        using (var writer = new StreamWriter(stream, Encoding.UTF8))
        {
            writer.WriteLine(IndexHeader);
            foreach (Change c in retained)
            {
                string kind = previousOfficialHashes.Contains(c.Original + "\t" + c.File.Name) ? "official" : "modified-or-legacy";
                writer.WriteLine("{0}.bak\t{1}\t{2}\t{3}", c.Index, c.Original, kind, c.File.Name);
            }
            writer.Flush();
            stream.Flush(true);
        }
        RetryTransientIo(() => File.Move(temp, index));
    }

    static void RemoveEmpty(string path)
    {
        try { if (Exists(path, true)) Directory.Delete(path, false); }
        catch (IOException) { /* Keep nonempty folders, including any user additions. */ }
        catch (UnauthorizedAccessException) { }
    }

    static bool CleanupStagingFiles(IEnumerable<string> stagedPaths)
    {
        bool allCleaned = true;
        foreach (string path in stagedPaths)
        {
            try { RemoveStagingFile(path); }
            catch (Exception) { allCleaned = false; }
        }
        return allCleaned;
    }

    // The journal references only indexes into this build's embedded file list.
    // No mutable inventory on disk can instruct rollback to move a different path.
    static string Journal(string phase, string id, List<Change> changes)
    {
        return String.Join("|", root, manifestId, id, removing ? "remove" : "install", phase,
            Entries.Last().Hash, String.Join(";", changes.Select(c => c.Index + "," + c.Original)));
    }

    static List<BackupRecord> ReadBackupRecords()
    {
        var list = new List<BackupRecord>();
        string raw = Read(installKey, PreviousBackups);
        if (String.IsNullOrEmpty(raw)) return list;
        foreach (string line in raw.Split(new[] { '\n' }, StringSplitOptions.RemoveEmptyEntries))
        {
            string[] parts = line.Split('|');
            Guid parsed;
            if (parts.Length != 4 || !Guid.TryParseExact(parts[0], "N", out parsed) ||
                !IsValidSha256(parts[3])) continue;
            var items = new List<KeyValuePair<int, string>>();
            foreach (string pair in parts[2].Split(new[] { ';' }, StringSplitOptions.RemoveEmptyEntries))
            {
                string[] kv = pair.Split(',');
                int idx;
                if (kv.Length == 2 && Int32.TryParse(kv[0], out idx) && idx >= 0 && IsValidSha256(kv[1]))
                    items.Add(new KeyValuePair<int, string>(idx, kv[1]));
            }
            if (items.Count > 0)
            {
                list.Add(new BackupRecord
                {
                    Id = parts[0],
                    IndexHash = parts[3],
                    AllOfficial = parts[1] == "1",
                    OfficialItems = items
                });
            }
        }
        return list;
    }

    static void WriteBackupRecords(List<BackupRecord> records)
    {
        if (records.Count == 0)
        {
            Set(PreviousBackups, null);
            return;
        }
        string serialized = String.Join("\n", records.Select(r =>
            r.Id + "|" + (r.AllOfficial ? "1" : "0") + "|" +
            String.Join(";", r.OfficialItems.Select(i => i.Key + "," + i.Value)) + "|" + r.IndexHash));
        Set(PreviousBackups, serialized);
    }

    static void RecordOfficialBackupIfNeeded(string id, List<Change> changes, HashSet<string> previousOfficialHashes)
    {
        var retained = changes.Where(c => c.Original != null).ToList();
        if (retained.Count == 0 || previousOfficialHashes.Count == 0) return;
        var records = ReadBackupRecords();
        if (records.Any(r => IgnoreCase.Equals(r.Id, id))) return;
        var officialItems = retained
            .Where(c => previousOfficialHashes.Contains(c.Original + "\t" + c.File.Name))
            .Select(c => new KeyValuePair<int, string>(c.Index, c.Original))
            .ToList();
        if (officialItems.Count == 0) return;
        records.Add(new BackupRecord
        {
            Id = id,
            IndexHash = Hash(Path.Combine(work, "files.tsv")),
            AllOfficial = officialItems.Count == retained.Count,
            OfficialItems = officialItems
        });
        WriteBackupRecords(records);
    }

    static void PrunePreviousBackups(string currentId)
    {
        try
        {
            var records = ReadBackupRecords();
            if (records.Count <= MaxRetainedOfficialBackups) return;
            var kept = new List<BackupRecord>();
            int toPrune = records.Count - MaxRetainedOfficialBackups;
            for (int i = 0; i < records.Count; i++)
            {
                BackupRecord rec = records[i];
                if (i >= toPrune || IgnoreCase.Equals(rec.Id, currentId))
                {
                    kept.Add(rec);
                    continue;
                }
                string oldWork = Path.Combine(root, "Shinian-previous-" + rec.Id);
                bool canRemoveIndex = rec.AllOfficial;
                try
                {
                    if (Exists(oldWork, true))
                    {
                        // Treat an edited or missing map as a user-managed backup.
                        string indexPath = Path.Combine(oldWork, "files.tsv");
                        if (Hash(indexPath) != rec.IndexHash) continue;
                        foreach (KeyValuePair<int, string> item in rec.OfficialItems)
                        {
                            string bakPath = Path.Combine(oldWork, item.Key + ".bak");
                            try
                            {
                                string actual = Hash(bakPath);
                                if (actual == null) continue;
                                if (IgnoreCase.Equals(actual, item.Value))
                                {
                                    RemoveKnownFile(bakPath, item.Value);
                                }
                                else
                                {
                                    // User modified the backup file; keep it and its files.tsv.
                                    canRemoveIndex = false;
                                }
                            }
                            catch (Exception)
                            {
                                canRemoveIndex = false;
                            }
                        }
                        if (canRemoveIndex)
                        {
                            try { RemoveKnownFile(indexPath, rec.IndexHash); } catch (Exception) { }
                        }
                        RemoveEmpty(oldWork);
                    }
                }
                catch (Exception)
                {
                    // Never fail a completed upgrade due to best-effort backup pruning.
                }
            }
            WriteBackupRecords(kept);
        }
        catch (Exception)
        {
            // Pruning is best-effort after commit; ignore transient errors.
        }
    }

    static void Rollback(List<Change> changes)
    {
        string conflict = null;
        var untouched = new List<Change>();
        // Restore the executable last so it cannot start against mixed resources.
        foreach (Change c in changes.AsEnumerable().Reverse())
        {
            if (Exists(c.Backup))
            {
                Require(c.Original != null && Hash(c.Backup) == c.Original, "原文件备份校验失败，请保留目录。\r\n" + work);
                if (!removing) RemoveKnownFile(c.File.Target, c.File.Hash);
                Move(c.Backup, c.File.Target, c.Original);
            }
            else if (c.Original == null)
            {
                if (!Exists(c.Staged)) RemoveKnownFile(c.File.Target, c.File.Hash);
            }
            else
            {
                untouched.Add(c);
            }
        }
        // First restore all moved originals. Only now inspect later files which
        // may have been edited or exclusively locked before we ever touched them.
        foreach (Change c in untouched)
        {
            Require(Exists(c.File.Target), "原文件和备份均缺失，请保留目录。\r\n" + work);
            try
            {
                string actual = Hash(c.File.Target);
                Require(removing || actual != c.File.Hash || actual == c.Original || Exists(c.Staged),
                    "原文件备份缺失，请保留目录。\r\n" + work);
                if (actual != c.Original) conflict = c.File.Target;
            }
            catch (Exception error)
            {
                if (!IsTransientLock(error)) throw;
                conflict = c.File.Target;
            }
        }
        if (!removing)
        {
            // A busy staging file must never strand the original executable in a backup.
            foreach (Change c in changes) RemoveKnownFile(c.Staged, c.File.Hash);
            RemoveIndexFile(work, changes);
        }
        Set(Pending, null);
        RemoveEmptyInstallKey();
        RemoveEmpty(work);
        Require(conflict == null, "已恢复移走的文件。以下文件已变化或存在文件占用，已保留原位。请核对后重试。\r\n" + conflict);
    }

    static void VerifyInstalled()
    {
        foreach (Entry entry in Entries)
            Require(Hash(entry.Target) == entry.Hash, "安装后校验失败，请保留目录并重试。\r\n" + entry.Target);
    }

    static void Complete(string id, List<Change> changes)
    {
        if (removing)
        {
            foreach (Change c in changes) RemoveKnownFile(c.Backup, c.Original);
            var directories = new HashSet<string>(IgnoreCase);
            foreach (Change c in changes)
                for (string dir = Path.GetDirectoryName(c.File.Target); !IgnoreCase.Equals(dir, root); dir = Path.GetDirectoryName(dir))
                    directories.Add(dir);
            foreach (string dir in directories.OrderByDescending(d => d.Length)) RemoveEmpty(dir);
            RemoveEmpty(work);
            Unregister();
            Set(Pending, null);
            RemoveEmptyInstallKey();
        }
        else
        {
            HashSet<string> previousOfficialHashes = ReadOfficialHashes();
            RecordOfficialBackupIfNeeded(id, changes, previousOfficialHashes);
            Register(Entries.Last().Hash);
            Set(Pending, null);
            RemoveEmpty(work);
            PrunePreviousBackups(id);
        }
    }

    static bool IsValidSha256(string text)
    {
        if (String.IsNullOrEmpty(text) || text.Length != 64) return false;
        for (int i = 0; i < text.Length; i++)
        {
            char ch = text[i];
            bool hex = (ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'f');
            if (!hex) return false;
        }
        return true;
    }

    static bool Recover()
    {
        string saved = Read(installKey, Pending);
        if (saved == null) return false;
        string[] fields = saved.Split('|');
        Guid id;
        Require(fields.Length == 7 && IgnoreCase.Equals(fields[0], root) &&
            Guid.TryParseExact(fields[2], "N", out id) && IsValidSha256(fields[1]) && IsValidSha256(fields[5]) &&
            (fields[3] == "install" || (fields[3] == "remove" && fields[4] != "staging")) &&
            (fields[4] == "staging" || fields[4] == "moving" || fields[4] == "complete"),
            "上一次操作尚未结束。请使用上一次的安装包在原目录重试。");

        // Cross-version safe recovery for interrupted staging: no installed file was moved yet.
        if (fields[3] == "install" && fields[4] == "staging")
        {
            work = Path.Combine(root, "Shinian-previous-" + fields[2]);
            var stagedFiles = new List<string>();
            if (fields[6].Length > 0)
            {
                int previous = -1;
                foreach (string part in fields[6].Split(';'))
                {
                    string[] pair = part.Split(',');
                    int idx = -1;
                    Require(pair.Length == 2 && Int32.TryParse(pair[0], out idx) && idx > previous && idx.ToString() == pair[0] &&
                        (pair[1].Length == 0 || IsValidSha256(pair[1])),
                        "恢复记录无效。");
                    previous = idx;
                    stagedFiles.Add(Path.Combine(work, idx + ".new"));
                }
            }
            if (Exists(work, true))
            {
                Require(CleanupStagingFiles(stagedFiles), "上次中断留下的暂存文件正被占用，请关闭相关程序后重试。\r\n" + work);
                RemoveEmpty(work);
            }
            Set(Pending, null);
            RemoveEmptyInstallKey();
            return false;
        }

        // Cross-version safe recovery for removal tail residue after uninstaller and registration are gone.
        if (fields[3] == "remove" && fields[4] == "complete" && fields[1] != manifestId)
        {
            work = Path.Combine(root, "Shinian-previous-" + fields[2]);
            bool regCleared = String.IsNullOrEmpty(Read(installKey, "InstallLocation")) &&
                String.IsNullOrEmpty(Read(uninstallKey, "UninstallString"));
            bool uninstallerGone = !Exists(Path.Combine(root, Uninstaller));
            if (regCleared && uninstallerGone)
            {
                if (Exists(work, true)) RemoveEmpty(work);
                if (!Exists(work, true))
                {
                    Set(Pending, null);
                    RemoveEmptyInstallKey();
                    return false;
                }
            }
        }

        Require(fields[1] == manifestId, "上一次操作尚未结束。请使用上一次的安装包在原目录重试。");
        bool requestedRemoval = removing;
        removing = fields[3] == "remove";
        work = Path.Combine(root, "Shinian-previous-" + fields[2]);
        Exists(work, true);
        Entries.Add(new Entry { Name = Uninstaller, Hash = fields[5] });
        var changes = new List<Change>();
        if (fields[6].Length > 0)
        {
            int previous = -1;
            foreach (string part in fields[6].Split(';'))
            {
                string[] pair = part.Split(',');
                int index = -1;
                Require(pair.Length == 2 && Int32.TryParse(pair[0], out index) &&
                    index > previous && index < Entries.Count && index.ToString() == pair[0],
                    "恢复记录与安装程序不匹配。");
                previous = index;
                string old = pair[1].Length == 0 ? null : pair[1];
                Require(old == null || IsValidSha256(old), "恢复记录与安装程序不匹配。");
                Require(!removing || old == Entries[index].Hash, "恢复记录与安装程序不匹配。");
                changes.Add(new Change { Index = index, Original = old });
            }
        }
        bool committed = fields[4] == "complete";
        if (committed)
        {
            if (!removing) VerifyInstalled();
            Complete(fields[2], changes);
        }
        else Rollback(changes);
        Entries.RemoveAt(Entries.Count - 1);
        bool finished = committed && requestedRemoval == removing;
        removing = requestedRemoval;
        return finished;
    }

    static void Apply(bool upgrade)
    {
        if (!removing)
        {
            int maxRel = Math.Max(Entries.Max(e => e.Name.Length), 64);
            int maxRootLen = SafeMaxPathLength - 1 - maxRel;
            Require(root.Length + 1 + maxRel <= SafeMaxPathLength,
                "所选安装目录路径过长（当前 " + root.Length + " 字符，建议不超过 " + maxRootLen + " 字符），请选择更短的目录路径。");
        }

        var changes = new List<Change>();
        for (int index = 0; index < Entries.Count; index++)
        {
            Entry entry = Entries[index];
            string old = Hash(entry.Target);
            if (removing && old != entry.Hash) continue; // Missing or edited by the user.
            Require(upgrade || old == null, "目标目录有同名文件，请选择空目录或先将同名文件移走。\r\n" + entry.Target);
            if (old != null && (index == 0 || removing || old != entry.Hash))
            {
                EnsureUnlocked(entry.Target);
            }
            if (!removing && old == entry.Hash) continue;
            changes.Add(new Change { Index = index, Original = old });
        }

        if (!removing && changes.Count > 0)
        {
            long requiredBytes = 0;
            foreach (Change c in changes)
            {
                Require(ExistsRelative(payload, c.File.Source), "安装包校验失败，请重新获取安装包。\r\n" + c.File.Name);
                requiredBytes += new FileInfo(c.File.Source).Length;
            }
            long neededWithMargin = requiredBytes + DiskSafetyMarginBytes;
            long freeBytes = GetAvailableFreeSpace(root);
            Require(freeBytes >= neededWithMargin,
                "目标磁盘剩余空间不足（至少需要 " + ((neededWithMargin + 1048575L) / 1048576L) +
                " MB，当前可用 " + (freeBytes / 1048576L) + " MB），请清理磁盘空间后重试。");
        }

        string id = Guid.NewGuid().ToString("N");
        work = Path.Combine(root, "Shinian-previous-" + id);
        Require(!Exists(work, true), "暂存目录冲突。");
        if (!removing)
        {
            foreach (string dir in new[] { "data", "app-data" }) Exists(Path.Combine(root, dir), true);
            foreach (string dir in new[] { "data", "app-data" }) MakeDirectory(Path.Combine(root, dir));
        }

        // Stage on the destination volume. Record staging journal first so power loss
        // during large copies can be cleaned safely on retry.
        MakeDirectory(work);
        if (!removing) Set(Pending, Journal("staging", id, changes));
        try
        {
            if (!removing)
            {
                foreach (Change c in changes)
                {
                    Require(HashPayloadFile(payload, c.File.Source) == c.File.Hash && !Exists(c.Staged),
                        "安装包校验失败，请重新获取安装包。\r\n" + c.File.Name);
                    RetryTransientIo(() => CopyStagedFile(c.File.Source, c.Staged));
                    Require(Hash(c.Staged) == c.File.Hash, "安装包校验失败。\r\n" + c.File.Name);
                    MakeDirectory(Path.GetDirectoryName(c.File.Target));
                }
                // Re-verify target files are still unlocked and unchanged right before moving
                // to minimize the TOCTOU window after staging hundreds of megabytes.
                if (changes.Count > 0 && !changes.Any(c => c.Index == 0))
                {
                    EnsureUnlocked(Entries[0].Target);
                    Require(Hash(Entries[0].Target) == Entries[0].Hash, "操作期间主程序发生变化，已停止替换。");
                }
                foreach (Change c in changes)
                {
                    if (c.Original != null)
                    {
                        EnsureUnlocked(c.File.Target);
                        Require(Hash(c.File.Target) == c.Original, "操作期间文件发生变化，已停止替换。\r\n" + c.File.Target);
                    }
                }
            }
            Set(Pending, Journal("moving", id, changes));
        }
        catch (Exception error)
        {
            bool cleaned = CleanupStagingFiles(changes.Select(c => c.Staged));
            RemoveEmpty(work);
            if (!removing && cleaned && !Exists(work, true))
            {
                Set(Pending, null);
                RemoveEmptyInstallKey();
            }
            if (IsDiskFull(error))
            {
                throw new InvalidOperationException("目标磁盘剩余空间不足，已清理本次暂存文件，原程序与个人数据未受影响。请清理磁盘空间后重试。", error);
            }
            throw;
        }

        try
        {
            HashSet<string> previousOfficialHashes = removing ? null : ReadOfficialHashes();
            foreach (Change c in changes)
                if (c.Original != null) Move(c.File.Target, c.Backup, c.Original);
            if (!removing)
            {
                foreach (Change c in changes.AsEnumerable().Reverse()) Move(c.Staged, c.File.Target, c.File.Hash);
                VerifyInstalled();
                var retained = changes.Where(c => c.Original != null).ToList();
                if (retained.Count > 0) WriteIndex(retained, previousOfficialHashes);
            }
            Set(Pending, Journal("complete", id, changes));
        }
        catch
        {
            Rollback(changes);
            throw;
        }
        Complete(id, changes);
    }
}
