import assert from 'node:assert/strict';
import test from 'node:test';
import {
  matchesMacBinaryArch,
  parseCopyNodeArgs,
  parseSha256FromShasums,
  resolveLockedPackageVersion,
  resolvePinnedServerDependencies,
} from './copy-node.js';
import { serverProductionDependencies } from './server-production-dependencies.js';

test('parseCopyNodeArgs 支持 --node-only / --server-only / --target-arch 及环境变量', () => {
  const args = parseCopyNodeArgs(['--node-only', '--target-arch', 'x64'], {});
  assert.equal(args.nodeOnly, true);
  assert.equal(args.serverOnly, false);
  assert.equal(args.targetArch, 'x64');

  const envArgs = parseCopyNodeArgs([], { YUYAN_NODE_TARGET_ARCH: 'arm64' });
  assert.equal(envArgs.targetArch, 'arm64');

  assert.throws(
    () => parseCopyNodeArgs(['--node-only', '--server-only'], {}),
    /不能同时指定/,
  );
});

test('resolveLockedPackageVersion 从 pnpm-lock.yaml 精准提取版本号并剥离 peer 后缀', () => {
  const sampleLock = `
importers:

  .:
    dependencies:
      '@modelcontextprotocol/sdk':
        specifier: 1.29.0
        version: 1.29.0(zod@3.25.76)
      axios:
        specifier: ^1.11.0
        version: 1.18.1
      express:
        specifier: ^5.1.0
        version: 5.2.1
`;
  assert.equal(resolveLockedPackageVersion(sampleLock, '@modelcontextprotocol/sdk'), '1.29.0');
  assert.equal(resolveLockedPackageVersion(sampleLock, 'axios'), '1.18.1');
  assert.equal(resolveLockedPackageVersion(sampleLock, 'express'), '5.2.1');
  assert.equal(resolveLockedPackageVersion(sampleLock, 'non-existent'), null);
});

test('resolvePinnedServerDependencies 使用仓库真实 pnpm-lock.yaml 锁定全部服务端依赖精确版本', () => {
  const pinned = resolvePinnedServerDependencies(serverProductionDependencies);
  for (const [pkg, version] of Object.entries(pinned)) {
    assert.match(version, /^\d+\.\d+\.\d+/, `${pkg} 应解析为精确版本号，实际为 ${version}`);
  }
});

test('parseSha256FromShasums 解析官方校验和并在缺失时抛错', () => {
  const fakeHash = 'a'.repeat(64);
  const text = `${fakeHash}  node-v22.17.1-darwin-x64.tar.gz\n${'b'.repeat(64)}  node-v22.17.1-darwin-arm64.tar.gz\n`;
  assert.equal(parseSha256FromShasums(text, 'node-v22.17.1-darwin-x64.tar.gz'), fakeHash);
  assert.throws(
    () => parseSha256FromShasums(text, 'node-v22.17.1-linux-x64.tar.gz'),
    /未找到/,
  );
});

test('matchesMacBinaryArch 严格区分单架构与通用二进制，防止双架构串味', () => {
  const arm64Output = '/tmp/node: Mach-O 64-bit executable arm64';
  const x64Output = '/tmp/node: Mach-O 64-bit executable x86_64';
  const universalOutput = '/tmp/node: Mach-O universal binary with 2 architectures: [x86_64:Mach-O 64-bit executable x86_64] [arm64:Mach-O 64-bit executable arm64]';

  assert.equal(matchesMacBinaryArch(arm64Output, 'arm64'), true);
  assert.equal(matchesMacBinaryArch(arm64Output, 'x64'), false);
  assert.equal(matchesMacBinaryArch(x64Output, 'x64'), true);
  assert.equal(matchesMacBinaryArch(x64Output, 'x86_64'), true);
  assert.equal(matchesMacBinaryArch(x64Output, 'arm64'), false);
  assert.equal(matchesMacBinaryArch(universalOutput, 'arm64'), false);
  assert.equal(matchesMacBinaryArch(universalOutput, 'x64'), false);
});
