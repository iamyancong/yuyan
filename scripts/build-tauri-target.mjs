#!/usr/bin/env node
/**
 * scripts/build-tauri-target.mjs
 *
 * 统一的 Tauri 单目标打包、架构核验、内嵌服务/MCP 冒烟与更新产物归档脚本。
 * 用于支持单台 Apple Silicon Runner 串行构建 macOS arm64 + x86_64 双架构
 * （及 Windows x86_64 统一构建），避免工作流内重复维护多份平台 Shell 逻辑，
 * 并在串行切换架构时保证资源目录、DMG 挂载点与打包产物零残留、零串味。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { matchesMacBinaryArch } from './copy-node.js';
import { verifyUpdateSignature } from './verify-update-signature.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

/** 受支持的 Tauri 发版目标规范表。 */
export const TARGET_SPECS = Object.freeze({
  'windows-x86_64': Object.freeze({
    updateTarget: 'windows-x86_64',
    platform: 'win32',
    nodeArch: 'x64',
    rustTarget: '',
    expectedArch: 'x86_64',
    bundleDir: 'src-tauri/target/release/bundle',
  }),
  'darwin-aarch64': Object.freeze({
    updateTarget: 'darwin-aarch64',
    platform: 'darwin',
    nodeArch: 'arm64',
    rustTarget: 'aarch64-apple-darwin',
    expectedArch: 'arm64',
    bundleDir: 'src-tauri/target/aarch64-apple-darwin/release/bundle',
  }),
  'darwin-x86_64': Object.freeze({
    updateTarget: 'darwin-x86_64',
    platform: 'darwin',
    nodeArch: 'x64',
    rustTarget: 'x86_64-apple-darwin',
    expectedArch: 'x86_64',
    bundleDir: 'src-tauri/target/x86_64-apple-darwin/release/bundle',
  }),
});

/**
 * 解析命令行参数。
 * @param {string[]} [argv=process.argv.slice(2)]
 * @returns {{ target: string; version: string; outputDir: string; keepBundle: boolean }}
 */
export function parseBuildTargetArgs(argv = process.argv.slice(2)) {
  const args = {
    target: '',
    version: '',
    outputDir: 'update-artifact',
    keepBundle: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--target' && argv[i + 1]) {
      args.target = argv[++i].trim();
    } else if (token.startsWith('--target=')) {
      args.target = token.slice(token.indexOf('=') + 1).trim();
    } else if (token === '--version' && argv[i + 1]) {
      args.version = argv[++i].trim();
    } else if (token.startsWith('--version=')) {
      args.version = token.slice(token.indexOf('=') + 1).trim();
    } else if (token === '--output-dir' && argv[i + 1]) {
      args.outputDir = argv[++i].trim();
    } else if (token.startsWith('--output-dir=')) {
      args.outputDir = token.slice(token.indexOf('=') + 1).trim();
    } else if (token === '--keep-bundle') {
      args.keepBundle = true;
    }
  }

  if (!TARGET_SPECS[args.target]) {
    throw new Error(
      `不支持的构建目标: "${args.target}"（可选: ${Object.keys(TARGET_SPECS).join(', ')}）`,
    );
  }
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(args.version)) {
    throw new Error(`构建版本号无效: "${args.version}"（需符合 SemVer 格式）`);
  }
  return args;
}

/**
 * 从中心服务 URL 解析 Tauri 编译期注入的 scheme / host / port，不打印敏感主机名。
 * @param {string} rawUrl 中心服务地址
 * @returns {{ scheme: string; host: string; port: string }}
 */
export function parseCentralUrlParts(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) {
    throw new Error('缺少环境变量 CENTRAL_URL，无法注入更新服务端点');
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('环境变量 CENTRAL_URL 不是合法的 URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`CENTRAL_URL 协议不受支持: ${parsed.protocol}`);
  }
  const scheme = parsed.protocol.slice(0, -1);
  const host = parsed.hostname;
  const port = parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
  if (!host) {
    throw new Error('CENTRAL_URL 缺少有效主机名');
  }
  return { scheme, host, port };
}

/**
 * 从 `hdiutil info` 输出中筛选与本应用产品名匹配的残留 DMG 挂载点，
 * 防止串行构建第二个 macOS 架构时因前一次 Finder/Spotlight 滞留挂载触发 hdiutil 冲突。
 * @param {string} hdiutilOutput `hdiutil info` 原始输出
 * @param {string} productName 应用产品名（默认“雨燕”）
 * @returns {string[]} 需要卸载的 `/Volumes/...` 路径列表（去重）
 */
export function findStaleDmgMountPoints(hdiutilOutput, productName = '雨燕') {
  const escaped = String(productName || '雨燕').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const volumePattern = new RegExp(`^/Volumes/${escaped}(?: \\d+)?$`);
  const matches = new Set();

  for (const rawLine of String(hdiutilOutput || '').split(/\r?\n/)) {
    const idx = rawLine.indexOf('/Volumes/');
    if (idx === -1) continue;
    const mountPoint = rawLine.slice(idx).trim();
    if (volumePattern.test(mountPoint)) {
      matches.add(mountPoint);
    }
  }
  return [...matches];
}

/**
 * 读取 tauri.conf.json 中的产品名称（用于 DMG 挂载清理）。
 * @param {string} [rootDir=ROOT_DIR]
 * @returns {string}
 */
function readProductName(rootDir = ROOT_DIR) {
  try {
    const confPath = path.join(rootDir, 'src-tauri', 'tauri.conf.json');
    const conf = JSON.parse(fs.readFileSync(confPath, 'utf8'));
    if (typeof conf?.productName === 'string' && conf.productName.trim()) {
      return conf.productName.trim();
    }
  } catch {
    // 读取失败时回退默认名称
  }
  return '雨燕';
}

/**
 * 在 macOS 上清理本应用可能残留的 DMG 临时挂载卷。
 * @param {string} productName
 */
function cleanupStaleDmgVolumes(productName) {
  if (process.platform !== 'darwin') return;
  let output = '';
  try {
    output = execFileSync('hdiutil', ['info'], { encoding: 'utf8' });
  } catch {
    return;
  }
  const mounts = findStaleDmgMountPoints(output, productName);
  for (const mountPoint of mounts) {
    console.log(`🧹 发现残留 DMG 挂载点，尝试卸载: ${mountPoint}`);
    try {
      execFileSync('hdiutil', ['detach', '-force', mountPoint], { stdio: 'inherit' });
    } catch (error) {
      console.warn(`⚠️ 卸载残留卷 ${mountPoint} 失败（继续构建）: ${error.message}`);
    }
  }
}

/**
 * 在目录顶层查找唯一匹配谓词的文件；0 个或多于 1 个时立即抛错，防止误打包旧产物。
 * @param {string} dir 目录路径
 * @param {(entryName: string) => boolean} predicate 文件名判断函数
 * @param {string} description 错误描述
 * @returns {string} 唯一匹配文件的绝对路径
 */
export function findSingleTopLevelFile(dir, predicate, description) {
  if (!fs.existsSync(dir)) {
    throw new Error(`产物目录不存在 (${description}): ${dir}`);
  }
  const entries = fs.readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && predicate(entry.name))
    .map((entry) => path.join(dir, entry.name))
    .sort();
  if (entries.length !== 1) {
    throw new Error(
      `预期在 ${dir} 中找到唯一 ${description}，实际找到 ${entries.length} 个${entries.length ? `: ${entries.join(', ')}` : ''}`,
    );
  }
  return entries[0];
}

/**
 * 定位 macOS `.app` 目录并校验架构以及内嵌文件完整性。
 * @param {string} bundleDirAbs 绝对 bundle 目录
 * @param {string} expectedArch 期望架构（arm64 | x86_64）
 * @returns {{ appDir: string; appBinary: string; nodeBinary: string; serverEntry: string; mcpEntry: string }}
 */
export function locateMacAppArtifacts(bundleDirAbs, expectedArch) {
  const macosDir = path.join(bundleDirAbs, 'macos');
  if (!fs.existsSync(macosDir)) {
    throw new Error(`macOS 产物目录不存在: ${macosDir}`);
  }
  const appEntries = fs.readdirSync(macosDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.endsWith('.app'))
    .map((entry) => path.join(macosDir, entry.name))
    .sort();
  if (appEntries.length !== 1) {
    throw new Error(`预期在 ${macosDir} 找到唯一 .app 目录，实际找到 ${appEntries.length} 个`);
  }

  const appDir = appEntries[0];
  const appBinary = path.join(appDir, 'Contents', 'MacOS', 'yuyan-app');
  const nodeBinary = path.join(appDir, 'Contents', 'Resources', 'resources', 'bin', 'node');
  const serverEntry = path.join(appDir, 'Contents', 'Resources', '_up_', 'server', 'index.mjs');
  const mcpEntry = path.join(appDir, 'Contents', 'Resources', '_up_', 'mcp', 'dist', 'index.js');

  for (const [label, filePath] of [
    ['主程序二进制', appBinary],
    ['内嵌 Node 二进制', nodeBinary],
    ['内嵌后端服务入口', serverEntry],
    ['内嵌 MCP Sidecar 入口', mcpEntry],
  ]) {
    if (!fs.existsSync(filePath)) {
      throw new Error(`macOS ${expectedArch} 安装包缺少${label}: ${filePath}`);
    }
  }

  return { appDir, appBinary, nodeBinary, serverEntry, mcpEntry };
}

/**
 * 校验 macOS 安装包主程序与内嵌 Node 二进制架构是否严格匹配目标架构。
 * @param {{ appBinary: string; nodeBinary: string }} binaries
 * @param {string} expectedArch arm64 | x86_64
 */
function verifyMacBundleArch({ appBinary, nodeBinary }, expectedArch) {
  for (const [label, binPath] of [
    ['App 二进制', appBinary],
    ['内嵌 Node 二进制', nodeBinary],
  ]) {
    const fileOutput = execFileSync('file', [binPath], { encoding: 'utf8' }).trim();
    console.log(`🔎 [${expectedArch}] ${label}: ${fileOutput}`);
    if (!matchesMacBinaryArch(fileOutput, expectedArch)) {
      throw new Error(`${label}架构不匹配：期望纯 ${expectedArch}，实际为 ${fileOutput}`);
    }
  }
}

/**
 * 将构建产物标准化归档至 `update-artifact/<update_target>/` 并执行原生 Ed25519 验签。
 * @param {{
 *   spec: typeof TARGET_SPECS[keyof typeof TARGET_SPECS];
 *   version: string;
 *   bundleDirAbs: string;
 *   outputDirAbs: string;
 *   tauriConfigPath?: string;
 *   publicKeyText?: string;
 * }} options
 * @returns {Promise<{ targetDir: string; bundlePath: string; updaterPath: string; signaturePath: string; verification: { algorithm: string; keyIdHex: string } }>}
 */
export async function stageAndVerifyArtifacts({
  spec,
  version,
  bundleDirAbs,
  outputDirAbs,
  tauriConfigPath,
  publicKeyText,
}) {
  const targetDir = path.join(outputDirAbs, spec.updateTarget);
  fs.rmSync(targetDir, { recursive: true, force: true });
  fs.mkdirSync(targetDir, { recursive: true });

  let sourceBundle;
  let sourceUpdater;
  let bundleName;
  let updaterName;

  if (spec.platform === 'win32') {
    sourceBundle = findSingleTopLevelFile(
      path.join(bundleDirAbs, 'nsis'),
      (name) => name.endsWith('.exe') && !name.endsWith('.sig'),
      'Windows NSIS .exe 安装包',
    );
    sourceUpdater = sourceBundle;
    bundleName = `yuyan_${version}_windows-x86_64-installer.exe`;
    updaterName = `yuyan_${version}_windows-x86_64-setup.exe`;
  } else {
    sourceBundle = findSingleTopLevelFile(
      path.join(bundleDirAbs, 'dmg'),
      (name) => name.endsWith('.dmg') && !name.startsWith('rw.'),
      `macOS ${spec.updateTarget} .dmg 安装包`,
    );
    sourceUpdater = findSingleTopLevelFile(
      path.join(bundleDirAbs, 'macos'),
      (name) => name.endsWith('.app.tar.gz'),
      `macOS ${spec.updateTarget} .app.tar.gz 更新包`,
    );
    bundleName = `yuyan_${version}_${spec.updateTarget}.dmg`;
    updaterName = `yuyan_${version}_${spec.updateTarget}.app.tar.gz`;
  }

  const sourceSig = `${sourceUpdater}.sig`;
  if (!fs.existsSync(sourceSig)) {
    throw new Error(`缺少 Tauri Updater 签名文件: ${sourceSig}`);
  }

  const bundlePath = path.join(targetDir, bundleName);
  const updaterPath = path.join(targetDir, updaterName);
  const signaturePath = path.join(targetDir, `${updaterName}.sig`);

  fs.copyFileSync(sourceBundle, bundlePath);
  fs.copyFileSync(sourceUpdater, updaterPath);
  fs.copyFileSync(sourceSig, signaturePath);

  const verification = await verifyUpdateSignature({
    artifactPath: updaterPath,
    signaturePath,
    tauriConfigPath,
    publicKeyText,
  });

  console.log(
    `✅ [${spec.updateTarget}] 归档并验签完成: ${bundleName}, ${updaterName} (alg=${verification.algorithm}, keyId=${verification.keyIdHex})`,
  );

  return { targetDir, bundlePath, updaterPath, signaturePath, verification };
}

/**
 * 组装 Tauri CLI 构建命令参数。
 * @param {{ tauriCliEntry: string; overrideConfigPath: string; rustTarget: string }} options
 * @returns {string[]}
 */
export function buildTauriCliArgs({ tauriCliEntry, overrideConfigPath, rustTarget }) {
  const args = [tauriCliEntry, 'build', '--config', overrideConfigPath];
  if (rustTarget) {
    args.push('--target', rustTarget);
  }
  args.push('--verbose');
  return args;
}

/**
 * 执行完整的单目标构建、验证与产物归档流程。
 */
async function main() {
  const { target, version, outputDir, keepBundle } = parseBuildTargetArgs();
  const spec = TARGET_SPECS[target];

  if (process.platform !== spec.platform) {
    throw new Error(`目标 ${target} 需要在 ${spec.platform} 平台执行，当前为 ${process.platform}`);
  }

  const { scheme, host, port } = parseCentralUrlParts(process.env.CENTRAL_URL);
  const bundleDirAbs = path.resolve(ROOT_DIR, spec.bundleDir);
  const outputDirAbs = path.resolve(ROOT_DIR, outputDir);
  const productName = readProductName(ROOT_DIR);
  const tauriCliEntry = (process.env.TAURI_CLI_ENTRY || '').trim()
    || path.join(os.homedir(), '.yuyan-tauri-cli', 'node_modules', '@tauri-apps', 'cli', 'tauri.js');

  if (!fs.existsSync(tauriCliEntry)) {
    throw new Error(`未找到锁定的 @tauri-apps/cli 入口: ${tauriCliEntry}`);
  }

  console.log(`\n========== [${spec.updateTarget}] 开始构建 v${version} ==========`);
  console.log(`🔒 Building ${spec.updateTarget} with secured central service (${scheme}, port ${port})`);

  // 1. 准备对应目标架构的内嵌 Node.js 二进制
  execFileSync(
    process.execPath,
    [path.join(ROOT_DIR, 'scripts', 'copy-node.js'), '--node-only', '--target-arch', spec.nodeArch],
    { cwd: ROOT_DIR, stdio: 'inherit' },
  );

  // 2. 清理旧 bundle 与可能滞留的 DMG 挂载点，防止串行构建间互相污染
  fs.rmSync(bundleDirAbs, { recursive: true, force: true });
  cleanupStaleDmgVolumes(productName);

  // 3. 写入临时覆写配置（跳过重复前端编译）并调用锁定版 Tauri CLI 构建
  const overridePath = path.join(ROOT_DIR, '.tauri-ci-override.json');
  fs.writeFileSync(overridePath, '{"build":{"beforeBuildCommand":""}}\n', 'utf8');
  try {
    const cliArgs = buildTauriCliArgs({
      tauriCliEntry,
      overrideConfigPath: '.tauri-ci-override.json',
      rustTarget: spec.rustTarget,
    });
    execFileSync(process.execPath, cliArgs, {
      cwd: ROOT_DIR,
      stdio: 'inherit',
      env: {
        ...process.env,
        UPDATE_SERVER_SCHEME: scheme,
        UPDATE_SERVER_HOST: host,
        UPDATE_SERVER_PORT: port,
      },
    });
  } finally {
    fs.rmSync(overridePath, { force: true });
    cleanupStaleDmgVolumes(productName);
  }

  // 4. 校验安装包架构并执行内嵌 Gateway 与零依赖 MCP Sidecar 冒烟测试
  if (spec.platform === 'darwin') {
    const artifacts = locateMacAppArtifacts(bundleDirAbs, spec.expectedArch);
    verifyMacBundleArch(artifacts, spec.expectedArch);
    execFileSync(
      process.execPath,
      [path.join(ROOT_DIR, 'scripts', 'verify-packaged-server.mjs'), artifacts.nodeBinary, artifacts.serverEntry],
      { cwd: ROOT_DIR, stdio: 'inherit' },
    );
    execFileSync(
      process.execPath,
      [path.join(ROOT_DIR, 'scripts', 'verify-packaged-mcp.mjs'), artifacts.nodeBinary, artifacts.mcpEntry],
      { cwd: ROOT_DIR, stdio: 'inherit' },
    );
  } else {
    const winNode = path.join(ROOT_DIR, 'src-tauri', 'resources', 'bin', 'node.exe');
    const winServer = path.join(ROOT_DIR, 'server', 'index.mjs');
    const winMcp = path.join(ROOT_DIR, 'mcp', 'dist', 'index.js');
    for (const filePath of [winNode, winServer, winMcp]) {
      if (!fs.existsSync(filePath)) {
        throw new Error(`Windows 冒烟校验缺少必要文件: ${filePath}`);
      }
    }
    execFileSync(
      process.execPath,
      [path.join(ROOT_DIR, 'scripts', 'verify-packaged-server.mjs'), winNode, winServer],
      { cwd: ROOT_DIR, stdio: 'inherit' },
    );
    execFileSync(
      process.execPath,
      [path.join(ROOT_DIR, 'scripts', 'verify-packaged-mcp.mjs'), winNode, winMcp],
      { cwd: ROOT_DIR, stdio: 'inherit' },
    );
  }

  // 5. 归档标准化发版产物并执行 Ed25519 + BLAKE2b-512 验签
  await stageAndVerifyArtifacts({
    spec,
    version,
    bundleDirAbs,
    outputDirAbs,
    tauriConfigPath: path.join(ROOT_DIR, 'src-tauri', 'tauri.conf.json'),
  });

  // 6. 释放中间 bundle 目录，为串行构建下一架构预留充足的 DMG 打包磁盘空间（不影响 Rust deps 缓存）
  if (!keepBundle) {
    fs.rmSync(bundleDirAbs, { recursive: true, force: true });
  }

  console.log(`========== [${spec.updateTarget}] 构建与校验全部通过 ==========\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`❌ [build-tauri-target] ${error instanceof Error ? error.message : error}`);
    process.exit(1);
  });
}
