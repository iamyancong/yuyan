import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  TARGET_SPECS,
  buildTauriCliArgs,
  findSingleTopLevelFile,
  findStaleDmgMountPoints,
  locateMacAppArtifacts,
  parseBuildTargetArgs,
  parseCentralUrlParts,
  stageAndVerifyArtifacts,
} from './build-tauri-target.mjs';
import { generateUpdateManifest } from './generate-update-manifest.js';

/** 生成用于单测的临时 Minisign 公私钥与 ED 预哈希签名工具。 */
function createTempMinisignFixture() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const spki = publicKey.export({ format: 'der', type: 'spki' });
  const rawPubKey = spki.subarray(-32);
  const keyId = crypto.randomBytes(8);

  const pubPayload = Buffer.concat([Buffer.from('Ed', 'ascii'), keyId, rawPubKey]).toString('base64');
  const pubPlain = `untrusted comment: minisign public key: ${keyId.toString('hex').toUpperCase()}\n${pubPayload}\n`;
  const pubBase64 = Buffer.from(pubPlain, 'utf8').toString('base64');

  const signFile = (filePath) => {
    const content = fs.readFileSync(filePath);
    const digest = crypto.createHash('blake2b512').update(content).digest();
    const signature = crypto.sign(null, digest, privateKey);
    const sigPayload = Buffer.concat([Buffer.from('ED', 'ascii'), keyId, signature]).toString('base64');
    const trustedComment = `timestamp:1700000000\tfile:${path.basename(filePath)}`;
    const globalSig = crypto
      .sign(null, Buffer.concat([signature, Buffer.from(trustedComment, 'utf8')]), privateKey)
      .toString('base64');
    const sigPlain = [
      'untrusted comment: signature from yuyan test key',
      sigPayload,
      `trusted comment: ${trustedComment}`,
      globalSig,
    ].join('\n');
    return Buffer.from(sigPlain, 'utf8').toString('base64');
  };

  return { pubBase64, signFile };
}

test('parseBuildTargetArgs 正确解析参数并拦截非法目标或版本号', () => {
  const parsed = parseBuildTargetArgs([
    '--target', 'darwin-x86_64',
    '--version=1.3.35',
    '--output-dir', 'custom-out',
    '--keep-bundle',
  ]);
  assert.deepEqual(parsed, {
    target: 'darwin-x86_64',
    version: '1.3.35',
    outputDir: 'custom-out',
    keepBundle: true,
  });

  assert.throws(() => parseBuildTargetArgs(['--target', 'linux-x64', '--version', '1.0.0']), /不支持的构建目标/);
  assert.throws(() => parseBuildTargetArgs(['--target', 'darwin-aarch64', '--version', 'v1.0']), /构建版本号无效/);
});

test('parseCentralUrlParts 兼容默认端口与自定义端口并拦截非法协议', () => {
  assert.deepEqual(parseCentralUrlParts('https://ops.example.com/api'), {
    scheme: 'https',
    host: 'ops.example.com',
    port: '443',
  });
  assert.deepEqual(parseCentralUrlParts('http://10.0.0.8:8088'), {
    scheme: 'http',
    host: '10.0.0.8',
    port: '8088',
  });
  assert.deepEqual(parseCentralUrlParts('http://internal.example.com'), {
    scheme: 'http',
    host: 'internal.example.com',
    port: '80',
  });

  assert.throws(() => parseCentralUrlParts(''), /缺少环境变量 CENTRAL_URL/);
  assert.throws(() => parseCentralUrlParts('ftp://ops.example.com'), /协议不受支持/);
  assert.throws(() => parseCentralUrlParts('not-a-url'), /不是合法的 URL/);
});

test('findStaleDmgMountPoints 仅识别与产品名匹配的残留 DMG 挂载点', () => {
  const sample = [
    '================================================',
    'image-path      : /tmp/rw.1234.yuyan.dmg',
    '/dev/disk4\tGUID_partition_scheme',
    '/dev/disk4s1\tApple_HFS\t/Volumes/雨燕',
    '/dev/disk5s1\tApple_HFS\t/Volumes/雨燕 1',
    '/dev/disk5s1\tApple_HFS\t/Volumes/雨燕 1',
    '/dev/disk6s1\tApple_APFS\t/Volumes/雨燕备份',
    '/dev/disk1s1\tApple_APFS\t/Volumes/Macintosh HD',
  ].join('\n');

  assert.deepEqual(findStaleDmgMountPoints(sample, '雨燕'), [
    '/Volumes/雨燕',
    '/Volumes/雨燕 1',
  ]);
});

test('buildTauriCliArgs 按目标架构组装正确的 CLI 参数', () => {
  assert.deepEqual(
    buildTauriCliArgs({
      tauriCliEntry: '/cli/tauri.js',
      overrideConfigPath: '.tauri-ci-override.json',
      rustTarget: '',
    }),
    ['/cli/tauri.js', 'build', '--config', '.tauri-ci-override.json', '--verbose'],
  );

  assert.deepEqual(
    buildTauriCliArgs({
      tauriCliEntry: '/cli/tauri.js',
      overrideConfigPath: '.tauri-ci-override.json',
      rustTarget: 'x86_64-apple-darwin',
    }),
    ['/cli/tauri.js', 'build', '--config', '.tauri-ci-override.json', '--target', 'x86_64-apple-darwin', '--verbose'],
  );
});

test('locateMacAppArtifacts 与 findSingleTopLevelFile 严格核验唯一产物与内嵌路径', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yuyan-build-target-locate-'));
  try {
    const bundleDir = path.join(tmpDir, 'bundle');
    const appDir = path.join(bundleDir, 'macos', '雨燕.app');
    const files = [
      path.join(appDir, 'Contents', 'MacOS', 'yuyan-app'),
      path.join(appDir, 'Contents', 'Resources', 'resources', 'bin', 'node'),
      path.join(appDir, 'Contents', 'Resources', '_up_', 'server', 'index.mjs'),
      path.join(appDir, 'Contents', 'Resources', '_up_', 'mcp', 'dist', 'index.js'),
    ];
    for (const file of files) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'stub');
    }

    const located = locateMacAppArtifacts(bundleDir, 'arm64');
    assert.equal(located.appDir, appDir);
    assert.equal(located.nodeBinary, files[1]);

    // 缺少 MCP 入口时立即失败
    fs.unlinkSync(files[3]);
    assert.throws(() => locateMacAppArtifacts(bundleDir, 'arm64'), /缺少内嵌 MCP Sidecar 入口/);

    // 目录内存在多个匹配文件时立即失败
    const dmgDir = path.join(bundleDir, 'dmg');
    fs.mkdirSync(dmgDir, { recursive: true });
    fs.writeFileSync(path.join(dmgDir, 'a.dmg'), 'a');
    fs.writeFileSync(path.join(dmgDir, 'b.dmg'), 'b');
    assert.throws(
      () => findSingleTopLevelFile(dmgDir, (name) => name.endsWith('.dmg'), 'DMG'),
      /实际找到 2 个/,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('stageAndVerifyArtifacts 支持 macOS 双架构串行归档并与 Windows 产物共同生成 10 资产清单', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yuyan-build-target-stage-'));
  try {
    const { pubBase64, signFile } = createTempMinisignFixture();
    const version = '1.3.35';
    const macOutputDir = path.join(tmpDir, 'dist-release');

    // 1. 模拟单台 macOS Runner 依次构建并归档 darwin-aarch64 与 darwin-x86_64
    for (const targetName of ['darwin-aarch64', 'darwin-x86_64']) {
      const bundleDir = path.join(tmpDir, `bundle-${targetName}`);
      const dmgDir = path.join(bundleDir, 'dmg');
      const macosDir = path.join(bundleDir, 'macos');
      fs.mkdirSync(dmgDir, { recursive: true });
      fs.mkdirSync(macosDir, { recursive: true });

      // 写入 rw.* 临时 DMG 以验证会被自动忽略
      fs.writeFileSync(path.join(dmgDir, 'rw.9999.yuyan.dmg'), 'temp-rw-dmg');
      fs.writeFileSync(path.join(dmgDir, `雨燕_${version}_${targetName}.dmg`), `dmg-${targetName}`);

      const tarPath = path.join(macosDir, '雨燕.app.tar.gz');
      fs.writeFileSync(tarPath, `tar-${targetName}`);
      fs.writeFileSync(`${tarPath}.sig`, signFile(tarPath), 'utf8');

      const staged = await stageAndVerifyArtifacts({
        spec: TARGET_SPECS[targetName],
        version,
        bundleDirAbs: bundleDir,
        outputDirAbs: macOutputDir,
        publicKeyText: pubBase64,
      });
      assert.equal(staged.verification.algorithm, 'ED');
      assert.equal(fs.existsSync(staged.bundlePath), true);
      assert.equal(fs.existsSync(staged.updaterPath), true);
      assert.equal(fs.existsSync(staged.signaturePath), true);
    }

    // 2. 模拟 Windows 产物归档到同一发布目录
    const winBundleDir = path.join(tmpDir, 'bundle-win');
    const nsisDir = path.join(winBundleDir, 'nsis');
    fs.mkdirSync(nsisDir, { recursive: true });
    const exePath = path.join(nsisDir, `雨燕_${version}_x64-setup.exe`);
    fs.writeFileSync(exePath, 'win-installer-bytes');
    fs.writeFileSync(`${exePath}.sig`, signFile(exePath), 'utf8');

    const winStaged = await stageAndVerifyArtifacts({
      spec: TARGET_SPECS['windows-x86_64'],
      version,
      bundleDirAbs: winBundleDir,
      outputDirAbs: macOutputDir,
      publicKeyText: pubBase64,
    });
    assert.equal(path.basename(winStaged.bundlePath), `yuyan_${version}_windows-x86_64-installer.exe`);
    assert.equal(path.basename(winStaged.updaterPath), `yuyan_${version}_windows-x86_64-setup.exe`);

    // 3. 验证三平台产物可被 generateUpdateManifest 完整消费并凑齐全部 10 个 Release 资产
    const manifest = generateUpdateManifest({
      version,
      tag: `v${version}`,
      repository: 'iamyancong/yuyan',
      distDirectory: macOutputDir,
    });
    assert.deepEqual(Object.keys(manifest.platforms).sort(), [
      'darwin-aarch64',
      'darwin-x86_64',
      'windows-x86_64',
    ]);

    const allFiles = [];
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else allFiles.push(entry.name);
      }
    };
    walk(macOutputDir);
    assert.equal(allFiles.length, 10);

    // 4. 篡改产物签名应被立即阻断
    fs.writeFileSync(`${exePath}.sig`, Buffer.from('untrusted comment: bad\nAAAA\ntrusted comment: bad\nBBBB').toString('base64'));
    await assert.rejects(
      () => stageAndVerifyArtifacts({
        spec: TARGET_SPECS['windows-x86_64'],
        version,
        bundleDirAbs: winBundleDir,
        outputDirAbs: path.join(tmpDir, 'bad-out'),
        publicKeyText: pubBase64,
      }),
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('release-tauri.yml 采用单台 macOS Runner 串行构建双架构，避免并发抢占 15 分钟超时', (t) => {
  const workflowUrl = new URL('../.github/workflows/release-tauri.yml', import.meta.url);
  if (!fs.existsSync(workflowUrl)) {
    t.skip('release-tauri.yml 仅在 GitHub Actions 客户端主线存在，当前分支跳过此测试');
    return;
  }

  const workflow = fs.readFileSync(workflowUrl, 'utf8');
  const buildSection = workflow.match(/\n  build:\n([\s\S]*?)(?=\n  release:)/)?.[1];
  const releaseSection = workflow.match(/\n  release:\n([\s\S]*)$/)?.[1];
  assert.ok(buildSection && releaseSection, '缺少 build 或 release job 定义');

  // 确认 matrix.include 仅包含 2 个 runner（1 台 Windows + 1 台 macOS），绝不并发申请 2 台 macOS Runner
  const matrixSection = buildSection.match(/\n      matrix:\n([\s\S]*?)(?=\n    runs-on:)/)?.[1];
  assert.ok(matrixSection, 'build 缺少 strategy.matrix 配置');
  const labelMatches = matrixSection.match(/^\s+- label:/gm) || [];
  assert.equal(labelMatches.length, 2, `预期仅调度 2 台构建机（Win + Mac），实际为 ${labelMatches.length}`);
  assert.ok(matrixSection.includes('windows-latest'));
  assert.ok(matrixSection.includes('${{ needs.prepare.outputs.macos_runner }}'));
  assert.ok(matrixSection.includes('aarch64-apple-darwin, x86_64-apple-darwin'));

  // 确认 prepare 解析并校验 macos_runner（默认 macos-15，支持 macos-26 回退）
  assert.ok(workflow.includes('macos_runner:'));
  assert.ok(workflow.includes('macos-15'));
  assert.ok(workflow.includes('macos-26'));

  // 确认 build 串行调用统一的 scripts/build-tauri-target.mjs 覆盖全部三个目标
  assert.ok(buildSection.includes('--target windows-x86_64'));
  assert.ok(buildSection.includes('--target darwin-aarch64'));
  assert.ok(buildSection.includes('--target darwin-x86_64'));
  assert.ok(buildSection.includes('node scripts/build-tauri-target.mjs'));

  // 确认 release 下载合并后的 yuyan-macos 与 yuyan-windows-x86_64，并保留 10 个资产校验
  assert.ok(releaseSection.includes('name: yuyan-windows-x86_64'));
  assert.ok(releaseSection.includes('name: yuyan-macos'));
  assert.ok(!releaseSection.includes('name: yuyan-macos-aarch64'));
  assert.ok(!releaseSection.includes('name: yuyan-macos-x86_64'));
  assert.ok(releaseSection.includes('test "$ASSET_COUNT" -eq 10'));
});
