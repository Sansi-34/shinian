/**
 * 停机备份、恢复暂存和升级快照共用的文件复制。
 * 源文件的摘要只说明读到了什么。写入完成后还要从目标读回，比对长度与内容。
 */
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';

const CHUNK_SIZE = 1024 * 1024;

type Digest = { readonly bytes: number; readonly sha256: string };

function writeAll(fd: number, buffer: Buffer, length: number): void {
  let offset = 0;
  while (offset < length) {
    const count = fs.writeSync(fd, buffer, offset, length - offset);
    if (!Number.isInteger(count) || count <= 0 || count > length - offset) {
      throw new Error('未能完整写入文件，请检查磁盘空间和设备状态。');
    }
    offset += count;
  }
}

function readAndHash(fd: number, buffer: Buffer, size: bigint, destination?: number): Digest {
  const hash = createHash('sha256');
  let bytes = 0;
  for (;;) {
    const read = fs.readSync(fd, buffer, 0, buffer.length, null);
    if (read === 0) break;
    if (BigInt(bytes + read) > size) throw new Error('读取期间文件长度增加，已停止操作。');
    hash.update(buffer.subarray(0, read));
    if (destination !== undefined) writeAll(destination, buffer, read);
    bytes += read;
  }
  return { bytes, sha256: hash.digest('hex') };
}

/** 检查路径及打开的文件仍指向同一个普通文件，拒绝复制期间缩短、增长或被替换的来源。 */
function checkFile(fd: number, name: string, original: fs.BigIntStats, bytes: bigint): void {
  const opened = fs.fstatSync(fd, { bigint: true });
  const current = fs.lstatSync(name, { bigint: true });
  for (const stat of [opened, current]) {
    if (!stat.isFile() || stat.isSymbolicLink() || stat.dev !== original.dev || stat.ino !== original.ino ||
        stat.size !== original.size || stat.size !== bytes || stat.mtimeNs !== original.mtimeNs) {
      throw new Error('文件在复制或校验期间发生变化，已停止操作。');
    }
  }
}

function processSource(source: string, buffer: Buffer, destination?: number): Digest {
  const stat = fs.lstatSync(source, { bigint: true });
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('只能复制和校验普通文件。');
  const fd = fs.openSync(source, 'r');
  try {
    checkFile(fd, source, stat, stat.size);
    const digest = readAndHash(fd, buffer, stat.size, destination);
    checkFile(fd, source, stat, BigInt(digest.bytes));
    return digest;
  } finally {
    fs.closeSync(fd);
  }
}

export function sha256File(file: string): string {
  return processSource(file, Buffer.allocUnsafe(CHUNK_SIZE)).sha256;
}

/** 目标必须是调用者独占的暂存文件。失败时由调用者按备份或迁移协议处理未完成的目录。 */
export function copyRegularFileWithSha256(source: string, destination: string): Digest {
  const buffer = Buffer.allocUnsafe(CHUNK_SIZE);
  const fd = fs.openSync(destination, 'wx', 0o600);
  let expected: Digest;
  try {
    expected = processSource(source, buffer, fd);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  const actual = processSource(destination, buffer);
  if (actual.bytes !== expected.bytes || actual.sha256 !== expected.sha256) {
    throw new Error('文件写入后回读校验不一致，已停止操作。');
  }
  return actual;
}

/**
 * 检测单个文件复制结束后到整批发布或换入前的变动。该检查是停机、排他锁之外的补充。
 * 文件夹只记录自身状态，调用者在遍历附件时逐层登记目录和文件。
 */
export class BackupSources {
  private readonly stamps = new Map<string, string | null>();

  private stamp(file: string): string | null {
    const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (!stat) return null;
    if (stat.isSymbolicLink() || (!stat.isFile() && !stat.isDirectory())) {
      throw new Error('备份来源包含链接或特殊文件。');
    }
    return [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
  }

  watch(file: string): void {
    if (!this.stamps.has(file)) this.stamps.set(file, this.stamp(file));
  }

  assertUnchanged(): void {
    for (const [file, before] of this.stamps) {
      if (this.stamp(file) !== before) {
        throw new Error('备份期间工作空间文件已变化，请确认所有写入已停止后重试。');
      }
    }
  }
}

/** 在本次操作独占的新目录内发布清单，临时文件和最终文件均按预期字节核验。 */
export function writeVerifiedManifest(file: string, value: unknown): string {
  const temp = `${file}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
  const bytes = Buffer.from(JSON.stringify(value, null, 2) + '\n', 'utf8');
  const digest = createHash('sha256').update(bytes).digest('hex');
  const fd = fs.openSync(temp, 'wx', 0o600);
  let published = false;
  try {
    try {
      writeAll(fd, bytes, bytes.length);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (sha256File(temp) !== digest) throw new Error('临时清单回读校验不一致。');
    fs.renameSync(temp, file);
    published = true;
    if (sha256File(file) !== digest) throw new Error('备份清单回读校验不一致。');
    return digest;
  } catch (err) {
    try { fs.unlinkSync(published ? file : temp); } catch { /* 保留原始故障 */ }
    throw err;
  }
}
