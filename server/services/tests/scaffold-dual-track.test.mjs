import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import {
  DEFAULT_SCAFFOLD_TEMPLATE_ID,
  listPublicScaffoldTemplates,
  resolveScaffoldTemplate,
} from '../scaffold-catalog-service.mjs';
import { buildPublicGithubMirrorUrl, withTemplateRepoLock } from '../template-service.mjs';
import { generateKeelMicroApp, loadKeelCreateCore } from '../keel-scaffold-driver.mjs';
import { resolveScaffoldProxyTarget } from '../../controllers/scaffold-controller.mjs';
import { crc32, createZipArchiveFromDir } from '../../utils/zip-utils.mjs';

/** 构造测试用最小 Keel v4 `.tgz` 模板归档。 */
function buildTestKeelV4TarGz(commitSha = 'e'.repeat(40)) {
  const chunks = [];
  const pad512 = (buf) => (buf.length % 512 === 0 ? buf : Buffer.concat([buf, Buffer.alloc(512 - (buf.length % 512), 0)]));
  const makeHeader = ({ name, size, mode = 0o644 }) => {
    const header = Buffer.alloc(512, 0);
    Buffer.from(name, 'utf8').copy(header, 0, 0, 100);
    Buffer.from(`${mode.toString(8).padStart(7, '0')}\0`, 'utf8').copy(header, 100);
    Buffer.from('0000000\0', 'utf8').copy(header, 108);
    Buffer.from('0000000\0', 'utf8').copy(header, 116);
    Buffer.from(`${size.toString(8).padStart(11, '0')}\0`, 'utf8').copy(header, 124);
    Buffer.from('00000000000\0', 'utf8').copy(header, 136);
    header.fill(0x20, 148, 156);
    header[156] = '0'.charCodeAt(0);
    Buffer.from('ustar\0', 'utf8').copy(header, 257);
    Buffer.from('00', 'utf8').copy(header, 263);
    let sum = 0;
    for (let i = 0; i < 512; i += 1) sum += header[i];
    Buffer.from(`${sum.toString(8).padStart(6, '0')}\0 `, 'utf8').copy(header, 148);
    return header;
  };

  const script = `
import fs from 'node:fs/promises';
import path from 'node:path';
const args = process.argv.slice(2);
const get = flag => (args.indexOf(flag) >= 0 ? args[args.indexOf(flag) + 1] : '');
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const dest = path.join(get('--target-dir'), get('--name'));
await fs.cp(root, dest, { recursive: true });
await fs.rm(path.join(dest, 'scripts/create-microapp.mjs'), { force: true });
await fs.rm(path.join(dest, '.keel-tarball-meta.json'), { force: true });
`;

  const entries = [
    {
      path: 'package/template-manifest.json',
      content: JSON.stringify({
        schemaVersion: 1,
        uiGeneration: 'v4',
        commit: commitSha,
        branch: 'v4',
        renameMap: { _keel_gitignore: '.gitignore' },
      }),
    },
    {
      path: 'package/template/package.json',
      content: JSON.stringify({
        name: 'vue3-template',
        version: '4.0.0',
        packageManager: 'pnpm@12.28.0',
        scripts: { dev: 'pnpm -C packages dev', 'pack:template': 'node scripts/pack-template-package.mjs' },
        devDependencies: { '@keel-ui/mcp': '^4.0.4' },
      }),
    },
    {
      path: 'package/template/packages/package.json',
      content: JSON.stringify({
        name: 'microapp',
        version: '1.0.0',
        dependencies: { '@keel-ui/components': '^4.0.2', 'antdv-next': '^1.9.0', '@antdv-next/icons': '^1.1.2' },
      }),
    },
    {
      path: 'package/template/pnpm-lock.yaml',
      content: "lockfileVersion: '9.0'\nimporters:\n  packages:\n    dependencies:\n      antdv-next:\n        specifier: ^1.9.0\n        version: 1.9.0\npackages:\n  antdv-next@1.9.0: {}\n",
    },
    { path: 'package/template/_keel_gitignore', content: 'node_modules\ndist\n' },
    { path: 'package/template/.agents/skills/.keel-skills-manifest.json', content: JSON.stringify({ version: '4.1.0', skills: ['page-list-module'] }) },
    { path: 'package/template/scripts/create-microapp.mjs', content: script, mode: 0o755 },
  ];

  for (const item of entries) {
    const data = Buffer.from(item.content, 'utf8');
    chunks.push(makeHeader({ name: item.path, size: data.length, mode: item.mode ?? 0o644 }));
    if (data.length > 0) chunks.push(pad512(data));
  }
  chunks.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(chunks));
}

test('双轨模板注册表：默认保持 YSS UI v1，支持按需选择 Keel UI v4 并向后兼容 framework=vue3', () => {
  assert.equal(DEFAULT_SCAFFOLD_TEMPLATE_ID, 'yss-vue3-v1');
  const templates = listPublicScaffoldTemplates();
  assert.equal(templates.length, 2);
  assert.equal(templates[0].id, 'yss-vue3-v1');
  assert.equal(templates[0].isDefault, true);
  assert.equal(templates[1].id, 'keel-vue3-v4');
  assert.equal(templates[1].isDefault, false);
  assert.equal(templates[1].supportsCleanStarter, true);

  assert.equal(resolveScaffoldTemplate({}).id, 'yss-vue3-v1');
  assert.equal(resolveScaffoldTemplate({ framework: 'vue3' }).id, 'yss-vue3-v1');
  assert.equal(resolveScaffoldTemplate({ templateId: 'keel-vue3-v4' }).driver, 'keel-create-core');
  assert.deepEqual(resolveScaffoldTemplate({ templateId: 'keel-vue3-v4' }).gitlabTopics, ['yuyan-ops', 'keel-v4']);
  assert.throws(() => resolveScaffoldTemplate({ templateId: 'unknown-stack' }), /不支持的微应用模板类型/);
});

test('resolveScaffoldProxyTarget 忠实保留 localhost:3000，绝不篡改为雨燕服务器地址', () => {
  assert.equal(resolveScaffoldProxyTarget('http://localhost:3000'), 'http://localhost:3000');
  assert.equal(resolveScaffoldProxyTarget('http://127.0.0.1:8080'), 'http://127.0.0.1:8080');
  assert.equal(resolveScaffoldProxyTarget(''), 'http://127.0.0.1:3000');
});

test('buildPublicGithubMirrorUrl 仅代理公开无凭据 GitHub 仓库，严禁泄露私有凭据或内网地址', () => {
  assert.equal(
    buildPublicGithubMirrorUrl('https://github.com/keel-ui/vue3-template.git', 'https://gh-proxy.org'),
    'https://gh-proxy.org/https://github.com/keel-ui/vue3-template.git'
  );
  assert.equal(
    buildPublicGithubMirrorUrl('https://oauth2:secret@github.com/keel-ui/vue3-template.git', 'https://gh-proxy.org'),
    ''
  );
  assert.equal(
    buildPublicGithubMirrorUrl('http://192.168.167.142:8081/group/tpl.git', 'https://gh-proxy.org'),
    ''
  );
});

test('withTemplateRepoLock 保障同一模板目录并发创建串行互斥不撕裂', async () => {
  const repoDir = path.join(os.tmpdir(), `yuyan-lock-test-${Date.now()}`);
  const timeline = [];
  const task = (id, holdMs) =>
    withTemplateRepoLock(repoDir, async () => {
      timeline.push(`start-${id}`);
      await new Promise((r) => setTimeout(r, holdMs));
      timeline.push(`end-${id}`);
      return id;
    });

  const results = await Promise.all([task(1, 80), task(2, 30)]);
  assert.deepEqual(results, [1, 2]);
  // 第二个任务必须在第一个任务结束后才能进入
  assert.equal(timeline[1], 'end-1');
  assert.equal(timeline[2], 'start-2');
});

test('纯 Node createZipArchiveFromDir 跨平台生成有效 ZIP（含中文路径、CRC32、且过滤越界软链）', async (t) => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'yuyan-zip-test-'));
  t.after(() => fs.rm(tmpRoot, { recursive: true, force: true }));

  const projectDir = path.join(tmpRoot, 'demo-app');
  await fs.mkdir(path.join(projectDir, 'src'), { recursive: true });
  await fs.writeFile(path.join(projectDir, 'package.json'), '{"name":"demo-app"}\n', 'utf8');
  await fs.writeFile(path.join(projectDir, 'src', '说明.md'), '雨燕纯 Node ZIP 打包测试'.repeat(30), 'utf8');

  // 创建指向目录外部的敏感软链，应被安全忽略
  const outsideSecret = path.join(tmpRoot, 'outside-secret.txt');
  await fs.writeFile(outsideSecret, 'TOP_SECRET', 'utf8');
  await fs.symlink(outsideSecret, path.join(projectDir, 'leak.txt')).catch(() => {});

  const zipPath = path.join(tmpRoot, 'demo-app.zip');
  const stats = await createZipArchiveFromDir(projectDir, zipPath, { rootFolderName: 'demo-app' });
  assert.equal(stats.fileCount, 2);
  assert.ok(stats.byteSize > 100);

  const raw = await fs.readFile(zipPath);
  // ZIP Local File Header magic = PK\x03\x04, EOCD magic = PK\x05\x06
  assert.equal(raw.readUInt32LE(0), 0x04034b50);
  assert.ok(raw.includes(Buffer.from('demo-app/package.json', 'utf8')));
  assert.ok(raw.includes(Buffer.from('demo-app/src/说明.md', 'utf8')));
  assert.equal(raw.includes(Buffer.from('leak.txt', 'utf8')), false);
  assert.equal(raw.includes(Buffer.from('TOP_SECRET', 'utf8')), false);
  assert.equal(crc32(Buffer.from('123456789', 'ascii')), 0xcbf43926);
});

test('keel-scaffold-driver 通过内置同构内核端到端离线生成 Keel UI v4 微应用', async (t) => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'yuyan-keel-driver-'));
  const tgzPath = path.join(tmpRoot, 'keel-v4-offline.tgz');
  const workRoot = path.join(tmpRoot, 'work');
  t.after(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true });
    await fs.rm(path.join(os.tmpdir(), 'keel-frontend-template-yuyan-v4-cache-tarball'), {
      recursive: true,
      force: true,
    });
  });

  const core = await loadKeelCreateCore();
  assert.equal(typeof core.generate, 'function');
  assert.equal(typeof core.resolveOptions, 'function');

  const commit = 'f'.repeat(40);
  await fs.writeFile(tgzPath, buildTestKeelV4TarGz(commit));
  await fs.mkdir(workRoot, { recursive: true });

  const logs = [];
  const template = {
    ...resolveScaffoldTemplate({ templateId: 'keel-vue3-v4' }),
    tarballSource: tgzPath,
  };

  const result = await generateKeelMicroApp({
    template,
    appName: 'asset-center',
    appNameZh: '资产中心',
    description: 'Keel v4 资产管理微应用',
    port: 8089,
    activeRule: '/assetCenter',
    apiBase: '/api/assetCenter',
    proxyTarget: 'http://127.0.0.1:3000',
    clean: false,
    workRoot,
    emit: {
      stage: () => {},
      log: (level, message) => logs.push({ level, message }),
    },
  });

  assert.equal(result.provisionSource, 'tarball');
  assert.equal(result.templateCommit, commit);
  assert.equal(result.fullActiveRule, '/subApp/assetCenter');

  const rootPkg = JSON.parse(await fs.readFile(path.join(result.projectDir, 'package.json'), 'utf8'));
  assert.equal(rootPkg.name, 'asset-center-workspace');
  assert.equal(rootPkg.scripts['pack:template'], undefined);
  assert.equal(await fs.readFile(path.join(result.projectDir, '.gitignore'), 'utf8'), 'node_modules\ndist\n');
  assert.ok(logs.some((item) => item.message.includes('Keel UI v4 微应用生成完成')));
});
