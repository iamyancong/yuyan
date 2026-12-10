/**
 * 源环境（SIT）纯净构建产物精确提取器。
 * @description 依据源目标在远端状态仓记录的 current.txt 清单，精准打包并中转下载源环境当前线上产物，
 * 自动剔除受保护子目录（如嵌套微应用）、保留目录与非法穿越路径，确保绝不夹带未受控脏文件。
 */

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pipeline } from 'node:stream/promises';
import path from 'node:path';
import { DEPLOY_DATA_DIR } from '../config/constants.mjs';
import {
  detectDeployRoot,
  resolveEffectiveDeploySudo,
  resolveProtectedSubDirs,
} from './deploy-service.mjs';
import { isReservedDeployEntry } from './deploy-cleanup-policy.mjs';
import { createTransferMetrics } from './deploy-transfer-metrics.mjs';
import { execSsh, getSftp, shellQuote, withSsh } from './ssh-service.mjs';
import { getTestHooks } from './test-hooks.mjs';

const execFileAsync = promisify(execFile);

/**
 * 解析并安全过滤 current.txt 产物清单中的相对文件路径。
 * @param {string} manifestText - 远端 current.txt 原始文本
 * @param {string[]} [protectedSubDirs=[]] - 源目标受保护顶层子目录（如嵌套微应用目录）
 * @returns {string[]} 已去重、已安全校验的相对文件路径列表
 */
export function parseAndFilterManifestFiles(manifestText, protectedSubDirs = []) {
  const protectedSet = new Set((protectedSubDirs || []).map((item) => String(item || '').trim()).filter(Boolean));
  const seen = new Set();
  const cleanFiles = [];
  const lines = String(manifestText || '').split(/\r?\n/);

  for (const rawLine of lines) {
    let rel = rawLine.trim().replace(/\\/g, '/');
    if (!rel) continue;
    while (rel.startsWith('./')) rel = rel.slice(2);
    if (!rel || rel.startsWith('/')) continue;
    if (/[\0\r\n]/.test(rel)) continue;

    const segments = rel.split('/').filter((seg) => seg.length > 0);
    if (!segments.length) continue;
    if (segments.some((seg) => seg === '.' || seg === '..')) continue;

    const topName = segments[0];
    if (isReservedDeployEntry(topName) || topName.startsWith('.yuyan')) continue;
    if (protectedSet.has(topName)) continue;

    const normalized = segments.join('/');
    if (!seen.has(normalized)) {
      seen.add(normalized);
      cleanFiles.push(normalized);
    }
  }
  return cleanFiles;
}

/**
 * 校验 tar 归档条目列表安全性（阻断绝对路径与目录穿越）。
 * @param {string[]} entries - tar -tzf 输出行
 */
export function assertSafeTarEntries(entries = []) {
  for (const rawEntry of entries) {
    const entry = String(rawEntry || '').trim().replace(/\\/g, '/');
    if (!entry) continue;
    if (entry.startsWith('/')) {
      throw new Error(`同步产物压缩包包含非法绝对路径条目：${entry}`);
    }
    const stripped = entry.replace(/^\.\//, '');
    const segments = stripped.split('/').filter(Boolean);
    if (segments.some((seg) => seg === '..')) {
      throw new Error(`同步产物压缩包包含非法目录穿越条目：${entry}`);
    }
  }
}

/**
 * 通过 SFTP 写入文本到远端临时文件。
 * @param {Object} conn - SSH 连接
 * @param {string} remotePath - 远端文件路径
 * @param {string} content - 文本内容
 */
async function writeRemoteTempText(conn, remotePath, content) {
  const sftp = await getSftp(conn);
  await new Promise((resolve, reject) => {
    const stream = sftp.createWriteStream(remotePath, { mode: 0o644 });
    stream.once('error', reject);
    stream.once('close', resolve);
    stream.end(Buffer.from(content, 'utf8'));
  });
}

/**
 * 通过 SFTP 下载远端压缩包至本地路径。
 * @param {Object} conn - SSH 连接
 * @param {string} remotePath - 远端文件路径
 * @param {string} localPath - 本地文件路径
 */
async function downloadRemoteFile(conn, remotePath, localPath) {
  const sftp = await getSftp(conn);
  const readStream = sftp.createReadStream(remotePath);
  const writeStream = createWriteStream(localPath);
  await pipeline(readStream, writeStream);
}

/**
 * 从源环境（如 SIT）按 current.txt 精确打包、下载并安全解压当前线上静态产物。
 * @param {Object} params - 提取参数
 * @param {Object} params.sourceTarget - 源部署目标
 * @param {Object} params.sourceServer - 源服务器
 * @param {Object|null} params.sourceNginxInstance - 源 Nginx 实例
 * @param {AbortSignal} [params.signal] - 中止信号
 * @param {(level: string, message: string, stage?: string) => void} [params.log] - 日志回调
 * @returns {Promise<{ artifactPath: string, fileCount: number, archiveBytes: number, realRoot: string, transferPhases: Array<Object>, transferStartedAt: number, cleanup: () => Promise<void> }>}
 */
export async function extractRemoteArtifactFromSource({
  sourceTarget,
  sourceServer,
  sourceNginxInstance = null,
  signal = null,
  log = () => {},
}) {
  const testHooks = getTestHooks();
  if (typeof testHooks?.extractRemoteArtifact === 'function') {
    return testHooks.extractRemoteArtifact({ sourceTarget, sourceServer, sourceNginxInstance, signal, log });
  }

  if (signal?.aborted) {
    throw new Error('同步任务已取消');
  }

  const transferStartedAt = Date.now();
  const transferMetrics = createTransferMetrics({ log, stage: 'extract-artifact' });
  const sourceUseSudo = resolveEffectiveDeploySudo(sourceServer, sourceNginxInstance);
  const protectedSubDirs = await resolveProtectedSubDirs(sourceTarget);
  const runId = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const runDir = path.join(DEPLOY_DATA_DIR, 'cache', 'promotions', runId);
  const localArchivePath = path.join(runDir, 'source-artifact.tar.gz');
  const localArtifactDir = path.join(runDir, 'artifact');
  const cleanup = async () => {
    await fs.rm(runDir, { recursive: true, force: true }).catch(() => {});
  };

  await fs.mkdir(localArtifactDir, { recursive: true });
  const effectiveWithSsh = testHooks?.withSsh || withSsh;

  try {
    let fileCount = 0;
    let realRoot = sourceTarget.deployRoot;

    await effectiveWithSsh(sourceServer, async (conn) => {
      log('info', `正在读取源环境 ${sourceServer.name}:${sourceTarget.deployRoot} 的线上产物清单（current.txt）`, 'extract-artifact');
      const probe = await detectDeployRoot(conn, sourceTarget.deployRoot, sourceUseSudo, {
        ensureDir: false,
        nginxInstance: sourceNginxInstance,
        pinnedStateRoot: sourceTarget.stateRoot || '',
      });
      if (probe.exists === false) {
        const error = new Error(`源环境部署目录不存在：${sourceTarget.deployRoot}`);
        error.code = 'SOURCE_ROOT_MISSING';
        error.status = 400;
        throw error;
      }
      realRoot = probe.realRoot || sourceTarget.deployRoot;
      const manifestText = String(probe.manifestText || '').trim();
      if (!manifestText) {
        const error = new Error(
          '源环境缺少发布产物清单（current.txt），无法确认纯净产物范围；请先重新发布一次源环境，或将该应用切换为「同 Commit 重新构建」模式'
        );
        error.code = 'SOURCE_MANIFEST_MISSING';
        error.status = 400;
        throw error;
      }

      const cleanFiles = parseAndFilterManifestFiles(manifestText, protectedSubDirs);
      if (!cleanFiles.length) {
        const error = new Error('源环境产物清单过滤受保护目录后为空，无法执行产物同步');
        error.code = 'SOURCE_MANIFEST_EMPTY';
        error.status = 400;
        throw error;
      }
      log('info', `源环境清单校验通过，共 ${cleanFiles.length} 个受控产物文件（已自动排除受保护子目录）`, 'extract-artifact');

      const remoteListPath = `/tmp/yuyan-promote-list-${runId}.txt`;
      const remoteVerifiedListPath = `/tmp/yuyan-promote-verified-${runId}.txt`;
      const remoteArchivePath = `/tmp/yuyan-promote-artifact-${runId}.tar.gz`;
      const sudoPrefix = sourceUseSudo ? 'sudo -n ' : '';

      try {
        await writeRemoteTempText(conn, remoteListPath, `${cleanFiles.join('\n')}\n`);

        // 核对清单内文件在源目录存在且非符号链接，随后按精确列表打包
        const packScript = [
          'set -e',
          `root=${shellQuote(realRoot)}`,
          `raw_list=${shellQuote(remoteListPath)}`,
          `verified_list=${shellQuote(remoteVerifiedListPath)}`,
          `archive=${shellQuote(remoteArchivePath)}`,
          ': > "$verified_list"',
          'present=0',
          'missing=0',
          'while IFS= read -r rel || [ -n "$rel" ]; do',
          '  [ -z "$rel" ] && continue',
          '  if [ -f "$root/$rel" ] && [ ! -L "$root/$rel" ]; then',
          '    printf "%s\\n" "$rel" >> "$verified_list"',
          '    present=$((present + 1))',
          '  else',
          '    missing=$((missing + 1))',
          '  fi',
          'done < "$raw_list"',
          'if [ "$present" -eq 0 ]; then',
          '  echo "YUYAN_EXTRACT_EMPTY" >&2',
          '  exit 2',
          'fi',
          `${sudoPrefix}tar -czf "$archive" -C "$root" -T "$verified_list"`,
          `${sudoPrefix}chmod 644 "$archive"`,
          'echo "PRESENT=$present MISSING=$missing"',
        ].join('\n');

        const endPackPhase = transferMetrics.startPhase('extractPack', '提取打包');
        let present = cleanFiles.length;
        let missing = 0;
        try {
          const packRes = await execSsh(conn, `sh -c ${shellQuote(packScript)}`, {
            label: '打包源环境线上产物',
            signal: signal || undefined,
          });
          const match = String(packRes.stdout || '').match(/PRESENT=(\d+)\s+MISSING=(\d+)/);
          present = match ? Number(match[1]) : cleanFiles.length;
          missing = match ? Number(match[2]) : 0;
          fileCount = present;
          endPackPhase({ files: present });
        } finally {
          endPackPhase();
        }
        if (missing > 0) {
          log('warn', `源环境有 ${missing} 个清单文件在磁盘已缺失，已跳过并打包其余 ${present} 个有效文件`, 'extract-artifact');
        }
        log('info', `源环境产物打包完成（${present} 个文件），正在中转传输至雨燕服务`, 'extract-artifact');

        const endDownloadPhase = transferMetrics.startPhase('extractDownload', '中转下载');
        try {
          await downloadRemoteFile(conn, remoteArchivePath, localArchivePath);
          const downloadedStat = await fs.stat(localArchivePath).catch(() => null);
          endDownloadPhase({ bytes: downloadedStat?.size });
        } finally {
          endDownloadPhase();
        }
      } finally {
        await execSsh(
          conn,
          `${sudoPrefix}rm -f ${shellQuote(remoteListPath)} ${shellQuote(remoteVerifiedListPath)} ${shellQuote(remoteArchivePath)}`,
          { allowFailure: true, label: '清理源服务器临时打包文件' }
        ).catch(() => {});
      }
    });

    if (signal?.aborted) {
      throw new Error('同步任务已取消');
    }

    const archiveStat = await fs.stat(localArchivePath);
    const endUnpackPhase = transferMetrics.startPhase('extractUnpack', '本地解压');
    let entries = [];
    try {
      const listOut = await execFileAsync('tar', ['-tzf', localArchivePath], { maxBuffer: 16 * 1024 * 1024 });
      entries = String(listOut.stdout || '').split(/\r?\n/).filter(Boolean);
      if (!entries.length) {
        throw new Error('中转产物压缩包为空，已中止同步');
      }
      assertSafeTarEntries(entries);

      await execFileAsync('tar', ['-xzf', localArchivePath, '-C', localArtifactDir], { maxBuffer: 16 * 1024 * 1024 });
      endUnpackPhase({ files: entries.length });
    } finally {
      endUnpackPhase();
    }
    log(
      'success',
      `源环境产物中转就绪（${fileCount || entries.length} 个文件，压缩体积 ${(archiveStat.size / 1024).toFixed(1)} KB）`,
      'extract-artifact'
    );

    return {
      artifactPath: localArtifactDir,
      fileCount: fileCount || entries.length,
      archiveBytes: archiveStat.size,
      realRoot,
      transferPhases: transferMetrics.phases(),
      transferStartedAt,
      cleanup,
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
