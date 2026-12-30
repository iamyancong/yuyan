import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, execSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { serverProductionDependencies } from './server-production-dependencies.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const TARGET_DIR = path.resolve(ROOT_DIR, 'src-tauri/resources/bin');
const SERVER_DIR = path.resolve(ROOT_DIR, 'server');
const LOCKFILE_PATH = path.resolve(ROOT_DIR, 'pnpm-lock.yaml');

/**
 * 解析命令行参数。
 * @param {string[]} [argv=process.argv.slice(2)]
 * @param {NodeJS.ProcessEnv} [env=process.env]
 */
export function parseCopyNodeArgs(argv = process.argv.slice(2), env = process.env) {
  const args = {
    isDev: false,
    nodeOnly: false,
    serverOnly: false,
    targetArch: (env.YUYAN_NODE_TARGET_ARCH || '').trim() || process.arch,
    nodeVersion: (env.YUYAN_NODE_VERSION || '').trim() || process.version,
    distBaseUrl: (env.YUYAN_NODE_DIST_URL || 'https://nodejs.org/dist').replace(/\/+$/, ''),
    cacheDir: (env.YUYAN_NODE_CACHE_DIR || path.join(os.homedir(), '.cache', 'yuyan-node-dist')).trim(),
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dev') {
      args.isDev = true;
    } else if (arg === '--node-only') {
      args.nodeOnly = true;
    } else if (arg === '--server-only') {
      args.serverOnly = true;
    } else if (arg === '--target-arch' && argv[i + 1]) {
      args.targetArch = argv[++i].trim();
    } else if (arg.startsWith('--target-arch=')) {
      args.targetArch = arg.slice(arg.indexOf('=') + 1).trim();
    }
  }

  if (args.nodeOnly && args.serverOnly) {
    throw new Error('--node-only 与 --server-only 不能同时指定');
  }
  return args;
}

/**
 * 从 pnpm-lock.yaml 根 importer 中解析指定依赖的精确锁定版本（去除 peer 依赖括号后缀）。
 * @param {string} lockfileContent pnpm-lock.yaml 文本
 * @param {string} packageName 包名
 * @returns {string | null}
 */
export function resolveLockedPackageVersion(lockfileContent, packageName) {
  if (!lockfileContent || !packageName) return null;
  const escaped = packageName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(
    `^[ \\t]{6}['"]?${escaped}['"]?:\\r?\\n[ \\t]{8}specifier:[^\\n]*\\r?\\n[ \\t]{8}version:[ \\t]*['"]?([^\\s'"(#]+)`,
    'm',
  );
  const match = lockfileContent.match(pattern);
  return match ? match[1].trim() : null;
}

/**
 * 基于 pnpm-lock.yaml 锁定内嵌服务生产依赖版本，保证离线/跨环境可复现安装。
 * @param {Record<string, string>} baseDeps 基础依赖声明
 * @param {string} [lockfilePath=LOCKFILE_PATH]
 * @returns {Record<string, string>}
 */
export function resolvePinnedServerDependencies(baseDeps = serverProductionDependencies, lockfilePath = LOCKFILE_PATH) {
  let lockfileContent = '';
  if (lockfilePath && fs.existsSync(lockfilePath)) {
    lockfileContent = fs.readFileSync(lockfilePath, 'utf8');
  }
  const pinned = {};
  for (const [pkg, fallbackRange] of Object.entries(baseDeps)) {
    pinned[pkg] = resolveLockedPackageVersion(lockfileContent, pkg) || fallbackRange;
  }
  return pinned;
}

/**
 * 从官方 SHASUMS256.txt 中提取目标归档文件的 SHA-256 哈希。
 * @param {string} shasumsText SHASUMS256.txt 文本
 * @param {string} filename 目标文件名（例如 node-v22.17.1-darwin-x64.tar.gz）
 * @returns {string} 64 位小写 hex 哈希
 */
export function parseSha256FromShasums(shasumsText, filename) {
  const lines = String(shasumsText || '').split(/\r?\n/);
  for (const line of lines) {
    const match = line.trim().match(/^([a-fA-F0-9]{64})\s+\*?(.+)$/);
    if (match && match[2].trim() === filename) {
      return match[1].toLowerCase();
    }
  }
  throw new Error(`SHASUMS256.txt 中未找到 ${filename} 的校验和`);
}

/**
 * 解析 Node 主版本号。
 * @param {string} version Node 版本字符串
 * @returns {number} 主版本号
 */
export const parseNodeMajorVersion = (version) => {
  const major = String(version || '').trim().replace(/^v/, '').split('.')[0];
  return Number.parseInt(major, 10);
};

/**
 * 带重试的 HTTP 下载，返回 Buffer。
 * @param {string} url 下载地址
 * @param {number} [retries=3] 最大尝试次数
 */
async function fetchBufferWithRetry(url, retries = 3) {
  let lastError;
  for (let attempt = 1; attempt <= retries; attempt += 1) {
    try {
      const response = await fetch(url, {
        headers: { 'User-Agent': 'yuyan-app-builder' },
        signal: AbortSignal.timeout(60_000),
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} ${response.statusText}`);
      }
      return Buffer.from(await response.arrayBuffer());
    } catch (error) {
      lastError = error;
      if (attempt < retries) {
        const waitMs = attempt * 2000;
        console.warn(`⚠️ 下载 ${url} 第 ${attempt} 次失败 (${error.message})，${waitMs}ms 后重试...`);
        await new Promise((resolve) => setTimeout(resolve, waitMs));
      }
    }
  }
  throw new Error(`下载失败 (${url}): ${lastError?.message || lastError}`);
}

/**
 * 校验 `file` 命令输出是否严格匹配目标 macOS 架构（禁止误命中通用/跨架构二进制）。
 * @param {string} fileOutput `file <binary>` 命令输出文本
 * @param {string} targetArch Node arch（arm64 | x64）或 expectedArch（arm64 | x86_64）
 * @returns {boolean}
 */
export function matchesMacBinaryArch(fileOutput, targetArch) {
  const output = String(fileOutput || '');
  const normalized = targetArch === 'x64' ? 'x86_64' : targetArch;
  if (normalized === 'arm64') {
    return output.includes('arm64') && !output.includes('x86_64');
  }
  if (normalized === 'x86_64') {
    return output.includes('x86_64') && !output.includes('arm64');
  }
  return output.includes(normalized);
}

/**
 * 在 macOS 上使用 `file` 命令核对二进制架构。
 * @param {string} binaryPath 二进制路径
 * @param {string} targetArch Node arch（arm64 | x64）
 */
function assertMacBinaryArch(binaryPath, targetArch) {
  if (process.platform !== 'darwin') return;
  const expectedToken = targetArch === 'x64' ? 'x86_64' : targetArch;
  const output = execFileSync('file', [binaryPath], { encoding: 'utf8' }).trim();
  if (!matchesMacBinaryArch(output, targetArch)) {
    throw new Error(`macOS Node 二进制架构不匹配：期望纯 ${expectedToken}，实际输出为 ${output}`);
  }
  console.log(`✅ macOS Node 架构核验通过: ${output}`);
}

/**
 * 检查目标路径现有二进制是否与期望 macOS 架构一致（单机串行构建双架构时防止复用到旧架构副本）。
 * @param {string} binaryPath 目标二进制路径
 * @param {string} targetArch Node arch（arm64 | x64）
 * @returns {boolean}
 */
function isExistingMacBinaryMatching(binaryPath, targetArch) {
  if (process.platform !== 'darwin') return true;
  try {
    const output = execFileSync('file', [binaryPath], { encoding: 'utf8' }).trim();
    return matchesMacBinaryArch(output, targetArch);
  } catch {
    return false;
  }
}

/**
 * 校验当前构建使用的 Node 运行时满足桌面端本地服务要求。
 * @param {string} nodePath Node 可执行文件路径
 */
const assertNodeRuntime = (nodePath) => {
  const version = execFileSync(nodePath, ['--version'], { encoding: 'utf8' }).trim();
  const major = parseNodeMajorVersion(version);
  if (!Number.isFinite(major) || major < 22) {
    throw new Error(`构建 Node 版本过低：${version}。雨燕本地服务使用 node:sqlite，要求 Node 22 或更高版本。`);
  }

  execFileSync(
    nodePath,
    [
      '--input-type=module',
      '-e',
      "import('node:sqlite').then(() => {}).catch((error) => { console.error(error?.message || error); process.exit(1); })",
    ],
    { stdio: 'pipe' },
  );

  console.log(`✅ Node 运行时检查通过: ${version}，node:sqlite 可用`);
};

/**
 * 准备跨架构 macOS Node 二进制（例如在 Apple Silicon Runner 上构建 darwin-x64），
 * 强制校验官方 SHASUMS256.txt 摘要并复用本地缓存。
 * @param {{ nodeVersion: string; targetArch: string; distBaseUrl: string; cacheDir: string }} options
 * @returns {Promise<string>} 可供复制的 Node 二进制路径
 */
async function resolveCrossArchDarwinNode({ nodeVersion, targetArch, distBaseUrl, cacheDir }) {
  const normalizedVersion = nodeVersion.startsWith('v') ? nodeVersion : `v${nodeVersion}`;
  const archiveName = `node-${normalizedVersion}-darwin-${targetArch}.tar.gz`;
  const cachedDir = path.join(cacheDir, `${normalizedVersion}-darwin-${targetArch}`);
  const cachedNode = path.join(cachedDir, 'node');

  if (fs.existsSync(cachedNode)) {
    console.log(`⚡ 命中跨架构 Node 二进制缓存: ${cachedNode}`);
    assertMacBinaryArch(cachedNode, targetArch);
    return cachedNode;
  }

  console.log(`🌐 正在从官方源获取跨架构 Node (${normalizedVersion} darwin-${targetArch})...`);
  const shasumsUrl = `${distBaseUrl}/${normalizedVersion}/SHASUMS256.txt`;
  const archiveUrl = `${distBaseUrl}/${normalizedVersion}/${archiveName}`;

  const [shasumsBuf, archiveBuf] = await Promise.all([
    fetchBufferWithRetry(shasumsUrl),
    fetchBufferWithRetry(archiveUrl),
  ]);

  const expectedSha256 = parseSha256FromShasums(shasumsBuf.toString('utf8'), archiveName);
  const actualSha256 = crypto.createHash('sha256').update(archiveBuf).digest('hex');
  if (actualSha256 !== expectedSha256) {
    throw new Error(
      `${archiveName} SHA-256 校验失败：期望 ${expectedSha256}，实际 ${actualSha256}`,
    );
  }
  console.log(`🔒 ${archiveName} SHA-256 校验通过 (${actualSha256.slice(0, 12)}...)`);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yuyan-node-dl-'));
  try {
    const archivePath = path.join(tmpDir, archiveName);
    const extractedEntry = `node-${normalizedVersion}-darwin-${targetArch}/bin/node`;
    fs.writeFileSync(archivePath, archiveBuf);
    execFileSync('tar', ['-xzf', archivePath, '-C', tmpDir, extractedEntry], { stdio: 'inherit' });
    const extractedNode = path.join(tmpDir, extractedEntry);
    if (!fs.existsSync(extractedNode)) {
      throw new Error(`解压后未找到 Node 二进制: ${extractedNode}`);
    }
    assertMacBinaryArch(extractedNode, targetArch);
    fs.mkdirSync(cachedDir, { recursive: true });
    const tmpCached = `${cachedNode}.tmp-${process.pid}`;
    fs.copyFileSync(extractedNode, tmpCached);
    fs.chmodSync(tmpCached, 0o755);
    fs.renameSync(tmpCached, cachedNode);
    return cachedNode;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * 清理其他平台遗留的 Node 二进制以及 CI 占位文件，避免污染正式安装包。
 */
const cleanupStaleBinaries = (targetNode) => {
  for (const name of ['node', 'node.exe', 'placeholder.txt']) {
    const candidate = path.join(TARGET_DIR, name);
    if (candidate !== targetNode && fs.existsSync(candidate)) {
      fs.unlinkSync(candidate);
      console.log(`🧹 已清理旧平台/占位资源: ${candidate}`);
    }
  }
};

/** 准备桌面端内嵌的 Node.js 二进制文件。 */
async function prepareNodeBinary(options) {
  if (!fs.existsSync(TARGET_DIR)) {
    fs.mkdirSync(TARGET_DIR, { recursive: true });
    console.log(`📁 创建目标目录: ${TARGET_DIR}`);
  }

  let sourceNode = process.execPath;
  const binaryName = process.platform === 'win32' ? 'node.exe' : 'node';
  const targetNode = path.join(TARGET_DIR, binaryName);

  if (options.targetArch !== process.arch) {
    if (process.platform !== 'darwin') {
      throw new Error(`当前平台 (${process.platform}) 暂不支持跨架构准备 Node (${process.arch} -> ${options.targetArch})`);
    }
    sourceNode = await resolveCrossArchDarwinNode(options);
  }

  console.log(`🚀 准备将 Node.js (${options.targetArch}) 写入 Tauri 资源目录...`);
  console.log(`📂 源 Node.js 路径: ${sourceNode}`);
  console.log(`📂 目标路径: ${targetNode}`);

  assertMacBinaryArch(sourceNode, options.targetArch);
  assertNodeRuntime(sourceNode);
  cleanupStaleBinaries(targetNode);

  let needCopy = true;
  if (fs.existsSync(targetNode)) {
    const sourceStats = fs.statSync(sourceNode);
    const targetStats = fs.statSync(targetNode);
    if (
      sourceStats.size === targetStats.size
      && options.targetArch === process.arch
      && isExistingMacBinaryMatching(targetNode, options.targetArch)
    ) {
      console.log(`ℹ️  目标 Node.js 二进制文件已存在且架构与大小一致，跳过拷贝以防止文件锁定。`);
      needCopy = false;
    }
  }

  if (needCopy) {
    fs.copyFileSync(sourceNode, targetNode);
    console.log(`✅ Node.js 二进制文件复制成功！`);
  }

  if (process.platform !== 'win32') {
    fs.chmodSync(targetNode, 0o755);
    console.log(`🔑 已为二进制文件设置执行权限 (0755)`);

    if (process.platform === 'darwin') {
      execSync(`codesign --force --deep --sign - "${targetNode}"`, { stdio: 'inherit' });
      console.log(`✍️  已成功为 macOS 二进制文件进行 ad-hoc 重新签名`);
    }
  }
}

/** 准备 server/ 目录的锁定纯 JS 生产依赖。 */
function prepareServerProductionDeps() {
  const serverPkgPath = path.join(SERVER_DIR, 'package.json');
  const pinnedDependencies = resolvePinnedServerDependencies(serverProductionDependencies, LOCKFILE_PATH);
  const serverPkgContent = {
    name: 'yuyan-server',
    version: '1.0.0',
    private: true,
    type: 'module',
    dependencies: pinnedDependencies,
  };

  console.log(`\n📦 正在为后端服务准备锁定版纯 JS 生产依赖...`);
  fs.writeFileSync(serverPkgPath, `${JSON.stringify(serverPkgContent, null, 2)}\n`, 'utf8');
  console.log(`✅ 已生成 ${serverPkgPath}`);

  // 使用 --omit=optional --ignore-scripts 避免 ssh2 可选原生插件触发平台相关编译，确保产物跨架构可复用
  console.log(`⏳ 正在 server 目录下执行 npm install --omit=dev --omit=optional --ignore-scripts...`);
  execSync(
    'npm install --omit=dev --omit=optional --ignore-scripts --no-audit --no-fund --fetch-retries=5 --fetch-retry-mintimeout=2000 --fetch-retry-maxtimeout=20000',
    {
      cwd: SERVER_DIR,
      stdio: 'inherit',
    },
  );
  console.log(`✅ 后端生产依赖准备完成！`);
}

/** CLI 主流程。 */
async function main() {
  const options = parseCopyNodeArgs();
  if (options.isDev) {
    if (!fs.existsSync(TARGET_DIR)) {
      fs.mkdirSync(TARGET_DIR, { recursive: true });
    }
    console.log(`ℹ️  当前为开发模式，跳过本地 Node.js 二进制文件拷贝。`);
    return;
  }

  if (!options.serverOnly) {
    await prepareNodeBinary(options);
  }
  if (!options.nodeOnly) {
    prepareServerProductionDeps();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`❌ 复制 Node.js 二进制文件或准备后端依赖失败:`, error);
    process.exit(1);
  });
}
