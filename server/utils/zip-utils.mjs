/**
 * 纯 Node 零依赖跨平台 ZIP 归档工具
 * @description 替代外部 `zip` 系统命令，确保 Windows / macOS / Linux Alpine 均可稳定生成标准 UTF-8 ZIP 归档。
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';

/** 预计算标准 IEEE 802.3 CRC-32 查找表。 */
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

/**
 * 计算 Buffer 的标准 CRC-32 校验值。
 * @param {Buffer} buffer - 输入字节
 * @returns {number} 无符号 32 位 CRC-32
 */
export function crc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** 将 JS Date 转为 MS-DOS 时间/日期编码。 */
function toDosDateTime(date = new Date()) {
  const year = Math.max(1980, date.getFullYear());
  const dosDate = ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  const dosTime = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2);
  return { dosDate, dosTime };
}

/**
 * 递归收集目录下全部文件与空目录条目（对软链自动解析目标；跳过越界或悬空软链）。
 * @param {string} rootDir - 根目录绝对路径
 * @param {string} currentDir - 当前扫描目录
 * @param {string} zipPrefix - ZIP 内顶层目录前缀（如 `my-app`）
 * @param {Array<{ name: string, isDir: boolean, content: Buffer, mode: number, mtime: Date }>} entries - 收集结果
 * @param {AbortSignal} [signal] - 可选取消信号
 */
async function collectZipEntries(rootDir, currentDir, zipPrefix, entries, signal) {
  if (signal?.aborted) {
    throw new Error('压缩打包已取消');
  }
  const realRoot = await fs.realpath(rootDir);
  const dirents = await fs.readdir(currentDir, { withFileTypes: true });
  dirents.sort((a, b) => a.name.localeCompare(b.name));

  if (dirents.length === 0 && zipPrefix) {
    entries.push({
      name: zipPrefix.endsWith('/') ? zipPrefix : `${zipPrefix}/`,
      isDir: true,
      content: Buffer.alloc(0),
      mode: 0o755,
      mtime: new Date(),
    });
    return;
  }

  for (const dirent of dirents) {
    if (signal?.aborted) {
      throw new Error('压缩打包已取消');
    }
    const absPath = path.join(currentDir, dirent.name);
    const entryName = zipPrefix ? `${zipPrefix}/${dirent.name}` : dirent.name;

    let stat;
    try {
      const realTarget = await fs.realpath(absPath);
      const rel = path.relative(realRoot, realTarget);
      if (rel.startsWith('..') || path.isAbsolute(rel)) {
        // 忽略指向目录外部的符号链接，防止打包敏感宿主文件
        continue;
      }
      stat = await fs.stat(realTarget);
    } catch {
      // 跳过悬空软链
      continue;
    }

    if (stat.isDirectory()) {
      await collectZipEntries(rootDir, absPath, entryName, entries, signal);
    } else if (stat.isFile()) {
      const content = await fs.readFile(absPath);
      const mode = (stat.mode & 0o111) !== 0 ? 0o755 : 0o644;
      entries.push({
        name: entryName,
        isDir: false,
        content,
        mode,
        mtime: stat.mtime,
      });
    }
  }
}

/**
 * 将内存条目序列化为标准 ZIP 二进制缓冲（兼容 macOS Finder / Windows Explorer / Linux unzip）。
 * @param {Array<{ name: string, isDir?: boolean, content?: Buffer, mode?: number, mtime?: Date }>} entries - 文件条目列表
 * @returns {Buffer} ZIP 文件内容
 */
export function buildZipBuffer(entries) {
  const localParts = [];
  const centralParts = [];
  let localOffset = 0;

  for (const entry of entries) {
    const normalizedName = String(entry.name || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (!normalizedName) continue;
    const isDir = Boolean(entry.isDir || normalizedName.endsWith('/'));
    const entryName = isDir && !normalizedName.endsWith('/') ? `${normalizedName}/` : normalizedName;
    const nameBuf = Buffer.from(entryName, 'utf8');
    const rawContent = isDir ? Buffer.alloc(0) : Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content || '', 'utf8');

    const { dosDate, dosTime } = toDosDateTime(entry.mtime);
    const uncompressedSize = rawContent.length;
    const checksum = isDir ? 0 : crc32(rawContent);

    // 小于 64 字节或目录直接 STORE(0)，常规文件使用 DEFLATE(8)
    let method = 0;
    let payload = rawContent;
    if (!isDir && uncompressedSize >= 64) {
      const deflated = zlib.deflateRawSync(rawContent, { level: 6 });
      if (deflated.length < uncompressedSize) {
        method = 8;
        payload = deflated;
      }
    }
    const compressedSize = payload.length;
    const flags = 0x0800; // UTF-8 filename flag (Bit 11)

    // Local File Header (30 bytes + filename)
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4); // version needed 2.0
    localHeader.writeUInt16LE(flags, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(compressedSize, 18);
    localHeader.writeUInt32LE(uncompressedSize, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra len

    localParts.push(localHeader, nameBuf, payload);

    // Central Directory Header (46 bytes + filename)
    const unixPerm = isDir ? 0o40755 : 0o100000 | (entry.mode || 0o644);
    const externalAttr = ((unixPerm << 16) | (isDir ? 0x10 : 0)) >>> 0;
    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE((3 << 8) | 20, 4); // version made by: Unix (3) + 2.0
    centralHeader.writeUInt16LE(20, 6); // version needed
    centralHeader.writeUInt16LE(flags, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(compressedSize, 20);
    centralHeader.writeUInt32LE(uncompressedSize, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // extra len
    centralHeader.writeUInt16LE(0, 32); // comment len
    centralHeader.writeUInt16LE(0, 34); // disk number start
    centralHeader.writeUInt16LE(0, 36); // internal attrs
    centralHeader.writeUInt32LE(externalAttr, 38);
    centralHeader.writeUInt32LE(localOffset, 42);

    centralParts.push(centralHeader, nameBuf);
    localOffset += 30 + nameBuf.length + compressedSize;
  }

  const centralDirBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirBuf.length, 12);
  eocd.writeUInt32LE(localOffset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDirBuf, eocd]);
}

/**
 * 将本地目录打包为标准 ZIP 文件落盘（零外部 zip CLI 依赖）。
 * @param {string} sourceDir - 待打包源目录绝对路径
 * @param {string} outputZipPath - 目标 ZIP 文件路径
 * @param {{ rootFolderName?: string, signal?: AbortSignal }} [options] - 打包选项
 * @returns {Promise<{ fileCount: number, byteSize: number }>} 打包统计
 */
export async function createZipArchiveFromDir(sourceDir, outputZipPath, options = {}) {
  const rootFolderName = options.rootFolderName ?? path.basename(sourceDir);
  const entries = [];
  await collectZipEntries(sourceDir, sourceDir, rootFolderName, entries, options.signal);
  const zipBuf = buildZipBuffer(entries);
  await fs.mkdir(path.dirname(outputZipPath), { recursive: true });
  await fs.writeFile(outputZipPath, zipBuf);
  return {
    fileCount: entries.filter((item) => !item.isDir).length,
    byteSize: zipBuf.length,
  };
}
