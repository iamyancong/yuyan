import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  assertSafeTarEntries,
  parseAndFilterManifestFiles,
} from '../deploy-artifact-extractor.mjs';
import {
  DEPLOY_ACTION_LABELS,
  isLightweightDeployAction,
} from '../deploy-task-scheduler.mjs';

/** 在独立子进程中运行集成脚本（隔离 SQLite 与测试钩子）。 */
function runPromotionScript(root, source) {
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', source], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      DEPLOY_DATA_DIR: root,
      DEPLOY_DB_PATH: path.join(root, 'deploy.sqlite'),
      DEPLOY_SECRET_KEY: 'test-secret-key-promotion',
      YUYAN_ALLOW_TEST_HOOKS: '1',
    },
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const line = result.stdout.trim().split('\n').filter(Boolean).at(-1);
  return line ? JSON.parse(line) : null;
}

test('deploy-artifact-extractor: current.txt 安全过滤与 tar 路径穿越拦截', () => {
  const manifest = [
    'index.html',
    './assets/app.123.js',
    'assets/app.123.js',
    'micro-order/index.html',
    '.yuyan-backups/old.js',
    '.yuyan-state/meta.json',
    '../etc/passwd',
    '/etc/shadow',
    'static/logo.svg',
  ].join('\n');

  const files = parseAndFilterManifestFiles(manifest, ['micro-order']);
  assert.deepEqual(files, ['index.html', 'assets/app.123.js', 'static/logo.svg']);

  assert.doesNotThrow(() => assertSafeTarEntries(['./index.html', 'assets/main.js']));
  assert.throws(() => assertSafeTarEntries(['/etc/passwd']), /绝对路径/);
  assert.throws(() => assertSafeTarEntries(['assets/../../evil.sh']), /目录穿越/);
});

test('deploy-task-scheduler: promoteSync 走快速通道、promoteRebuild 走标准构建队列', () => {
  assert.equal(isLightweightDeployAction('promoteSync'), true);
  assert.equal(isLightweightDeployAction('promoteRebuild'), false);
  assert.equal(DEPLOY_ACTION_LABELS.promoteSync, '产物同步');
  assert.equal(DEPLOY_ACTION_LABELS.promoteRebuild, '编排重建');
});

test('deploy-promotion-service: 缺失 current.txt 拦截、首次自动托管目标产物同步、版本漂移 409 与回滚支持', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yuyan-promotion-svc-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const res = runPromotionScript(root, `
    import fs from 'node:fs/promises';
    import path from 'node:path';
    const store = await import('./server/services/deploy-store.mjs');
    const pStore = await import('./server/services/deploy-pipeline-store.mjs');
    const promotion = await import('./server/services/deploy-promotion-service.mjs');
    const extractor = await import('./server/services/deploy-artifact-extractor.mjs');
    const { __setTestHooks, __resetTestHooks } = await import('./server/services/test-hooks.mjs');
    const { runRequestContext } = await import('./server/services/request-context.mjs');

    const ctx = { accountId: 'a1', userId: 'u1', deviceId: 'd1', teamId: 'team-p', role: 'admin', client: 'desktop' };

    // 构造支持虚拟 SSH 命令与 SFTP 写入的 Mock 连接（模拟真实目录探测与上传）
    const uploadedPaths = [];
    const makeMockConn = (hasManifest = false) => ({
      exec(cmd, cb) {
        const handlers = {};
        const stdoutHandlers = [];
        const stderrHandlers = [];
        const stream = {
          on(ev, fn) {
            if (ev === 'close') handlers.close = fn;
            if (ev === 'data') stdoutHandlers.push(fn);
            return stream;
          },
          stderr: {
            on(ev, fn) {
              if (ev === 'data') stderrHandlers.push(fn);
              return stream.stderr;
            },
          },
        };
        cb(null, stream);
        queueMicrotask(() => {
          let stdout = '';
          let code = 0;
          if (cmd.includes('===REAL_ROOT===')) {
            stdout = [
              '===REAL_ROOT===',
              '/www/uat/portal/micro-bill',
              '===ENTRIES===',
              'index.html\\0',
              '===END_ENTRIES===',
              '===MANIFEST===',
              ...(hasManifest ? ['index.html'] : []),
            ].join('\\n');
          } else if (cmd.includes('__YUYAN_LOCK_ACQUIRED__')) {
            stdout = '__YUYAN_LOCK_ACQUIRED__';
          } else if (cmd.includes('__YUYAN_ACCESS__')) {
            stdout = '__YUYAN_ACCESS__=writable';
          } else if (cmd.includes('__YUYAN_EXTERNAL_PROBE__')) {
            stdout = 'WRITABLE=0';
          } else if (cmd.includes('min_keep') || cmd.includes('SURVIVING')) {
            // 跳过 mock 备份裁剪，避免空输出被解读为远端无存活备份而清空 backupRecordId
            code = 1;
          } else if (cmd.includes('realpath') || cmd.includes('readlink')) {
            stdout = '/www/uat/portal/micro-bill\\n';
          }
          if (stdout) stdoutHandlers.forEach((fn) => fn(Buffer.from(stdout)));
          if (handlers.close) handlers.close(code);
        });
      },
      sftp(cb) {
        cb(null, {
          mkdir(_p, _opts, done) { (typeof _opts === 'function' ? _opts : done)(null); },
          stat(_p, done) { done(null, { isDirectory: () => true }); },
          fastPut(_local, remote, done) { uploadedPaths.push(remote); done(null); },
          createWriteStream(remote) {
            uploadedPaths.push(remote);
            const evs = {};
            return {
              once(k, fn) { evs[k] = fn; return this; },
              on(k, fn) { evs[k] = fn; return this; },
              write() { return true; },
              end() { queueMicrotask(() => evs.close?.()); },
            };
          },
        });
      },
    });

    const out = await runRequestContext(ctx, async () => {
      const sSit = await store.createServer({ name: 'SIT', host: '10.0.2.1', port: 22, username: 'root', authType: 'password', secret: 'p' });
      const sUat = await store.createServer({ name: 'UAT', host: '10.0.2.2', port: 22, username: 'root', authType: 'password', secret: 'p' });
      const iSit = await store.createNginxInstance(sSit.id, { name: 'sit-ngx', instanceType: 'external', defaultDeployRoot: '/www/sit', defaultNginxConfPath: '/etc/nginx/sit.conf' });
      const iUat = await store.createNginxInstance(sUat.id, { name: 'uat-ngx', instanceType: 'external', defaultDeployRoot: '/www/uat', defaultNginxConfPath: '/etc/nginx/uat.conf' });

      const tSitMain = await store.createTarget({
        projectId: 20, projectName: 'portal', projectPath: 'fe/portal', repositoryUrl: 'https://git.local/fe/portal.git',
        defaultBranch: 'dev', envName: 'SIT', applicationKind: 'main', serverId: sSit.id, nginxInstanceId: iSit.id,
        deployRoot: '/www/sit/portal', nginxConfPath: '/etc/nginx/sit.conf', installCommand: 'pnpm i', buildCommand: 'pnpm build', artifactDir: 'dist',
      });
      const tUatMain = await store.createTarget({
        projectId: 20, projectName: 'portal', projectPath: 'fe/portal', repositoryUrl: 'https://git.local/fe/portal.git',
        defaultBranch: 'uat', envName: 'UAT', applicationKind: 'main', serverId: sUat.id, nginxInstanceId: iUat.id,
        deployRoot: '/www/uat/portal', nginxConfPath: '/etc/nginx/uat.conf', installCommand: 'pnpm i', buildCommand: 'pnpm build', artifactDir: 'dist',
      });
      const tSitBill = await store.createTarget({
        projectId: 21, projectName: 'micro-bill', projectPath: 'fe/micro-bill', repositoryUrl: 'https://git.local/fe/micro-bill.git',
        defaultBranch: 'dev', envName: 'SIT', applicationKind: 'micro', serverId: sSit.id, nginxInstanceId: iSit.id,
        deployRoot: '/www/sit/portal/micro-bill', nginxConfPath: '', installCommand: 'pnpm i', buildCommand: 'pnpm build', artifactDir: 'dist',
      });

      const sitRec1 = await store.createRecord({
        targetId: tSitBill.id, projectId: 21, projectName: 'micro-bill', envName: 'SIT', branch: 'dev',
        commitSha: 'aaaa1111bbbb2222', commitMessage: 'feat: 账单页上线', commitAuthor: 'dev-a', status: 'success',
      });

      const pipeline = await pStore.createPipeline({
        name: 'SIT→UAT',
        stages: [
          { envLabel: 'SIT', serverId: sSit.id, anchorTargetId: tSitMain.id },
          { envLabel: 'UAT', serverId: sUat.id, anchorTargetId: tUatMain.id, syncMode: 'artifactSync' },
        ],
      });

      // 1. 测试缺失 current.txt 时安全拒绝
      __setTestHooks({
        withSsh: async (_server, task) => task(makeMockConn(false)),
      });
      let missingManifestError = null;
      try {
        await extractor.extractRemoteArtifactFromSource({
          sourceTarget: tSitBill,
          sourceServer: sSit,
          sourceNginxInstance: iSit,
        });
      } catch (e) {
        missingManifestError = { code: e.code, message: e.message };
      }

      // 2. 预检：识别首次将自动派生托管目标
      const preview = await promotion.previewPromotion(pipeline.id, {
        sourceTargetId: tSitBill.id,
        toStageId: pipeline.stages[1].id,
        skipCleanupProbe: true,
      });

      // 3. 测试版本漂移 409 拦截
      let driftError = null;
      try {
        await promotion.preparePromotionExecution(pipeline.id, {
          sourceTargetId: tSitBill.id,
          toStageId: pipeline.stages[1].id,
          expectedSourceRecordId: sitRec1.id + 999,
        });
      } catch (e) {
        driftError = { status: e.status, code: e.code, message: e.message };
      }

      // 4. 构造本地临时纯净产物并执行首次 artifactSync 晋级
      const tempDist = path.join(process.env.DEPLOY_DATA_DIR, 'mock-sit-dist');
      await fs.mkdir(path.join(tempDist, 'assets'), { recursive: true });
      await fs.writeFile(path.join(tempDist, 'index.html'), '<html>v1</html>', 'utf8');
      await fs.writeFile(path.join(tempDist, 'assets', 'app.js'), 'console.log(1);', 'utf8');

      __setTestHooks({
        withSsh: async (_server, task) => task(makeMockConn(true)),
        extractRemoteArtifact: async () => ({
          artifactPath: tempDist,
          fileCount: 2,
          archiveBytes: 256,
          realRoot: tSitBill.deployRoot,
          cleanup: async () => {},
        }),
      });

      const prepared1 = await promotion.preparePromotionExecution(pipeline.id, {
        sourceTargetId: tSitBill.id,
        toStageId: pipeline.stages[1].id,
        expectedSourceRecordId: sitRec1.id,
        operator: 'tester',
      });
      const rec1 = await promotion.executePreparedPromotion(prepared1, { operator: 'tester' });

      // 5. 模拟 SIT 发新版并执行第二次同步，验证 UAT 记录自动挂接 backupRecordId 且 canRollback === true
      const sitRec2 = await store.createRecord({
        targetId: tSitBill.id, projectId: 21, projectName: 'micro-bill', envName: 'SIT', branch: 'dev',
        commitSha: 'cccc3333dddd4444', commitMessage: 'feat: 账单页 v2', commitAuthor: 'dev-a', status: 'success',
      });
      const prepared2 = await promotion.preparePromotionExecution(pipeline.id, {
        sourceTargetId: tSitBill.id,
        toStageId: pipeline.stages[1].id,
        expectedSourceRecordId: sitRec2.id,
        operator: 'tester',
      });
      const rec2 = await promotion.executePreparedPromotion(prepared2, { operator: 'tester' });

      __resetTestHooks();
      return {
        missingManifestError,
        preview,
        driftError,
        prepared1Created: prepared1.createdManagedTarget,
        prepared1Action: prepared1.action,
        prepared2Created: prepared2.createdManagedTarget,
        rec1,
        rec2,
        uploadedCount: uploadedPaths.length,
      };
    });

    console.log(JSON.stringify(out));
  `);

  assert.equal(res.missingManifestError.code, 'SOURCE_MANIFEST_MISSING');
  assert.match(res.missingManifestError.message, /current\.txt/);

  assert.equal(res.preview.willAutoCreateTarget, true);
  assert.equal(res.preview.derivedDeployRoot, '/www/uat/portal/micro-bill');
  assert.equal(res.preview.effectiveSyncMode, 'artifactSync');
  assert.equal(res.preview.canExecute, true);

  assert.equal(res.driftError.status, 409);
  assert.equal(res.driftError.code, 'SOURCE_VERSION_CHANGED');

  assert.equal(res.prepared1Created, true, '首次同步应自动派生托管目标');
  assert.equal(res.prepared1Action, 'promoteSync');
  assert.equal(res.prepared2Created, false, '二次同步应复用既有托管目标');

  assert.equal(res.rec1.status, 'success');
  assert.equal(res.rec1.action, 'promote');
  assert.equal(res.rec1.promotionMode, 'artifactSync');
  assert.equal(res.rec1.commitSha, 'aaaa1111bbbb2222');

  assert.equal(res.rec2.status, 'success');
  assert.equal(res.rec2.action, 'promote');
  assert.equal(res.rec2.commitSha, 'cccc3333dddd4444');
  assert.equal(res.rec2.backupRecordId, res.rec1.id, '二次同步应绑定上一版记录用于回滚');
  assert.equal(res.rec2.isCurrentVersion, true);
  assert.equal(res.rec2.canRollback, true, '编排同步产物应 100% 原生支持回滚');
  assert.ok(res.uploadedCount >= 4, '应真实触发上传管线');
});

test('deploy-promotion-service: rebuildCommit 模式精确锁定历史 Commit SHA 构建（即使分支已前移）', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yuyan-promotion-rebuild-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  // 搭建本地真实 Git 仓库：提交 c1 (v1) 与 c2 (v2)，测试锁定 c1 重新构建
  const bareRepo = path.join(root, 'remote.git');
  const workRepo = path.join(root, 'work');
  const runGit = (args, cwd) => {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr || r.stdout);
    return r.stdout.trim();
  };
  await fs.mkdir(bareRepo, { recursive: true });
  await fs.mkdir(workRepo, { recursive: true });
  runGit(['init', '--bare'], bareRepo);
  runGit(['init', '-b', 'dev'], workRepo);
  runGit(['config', 'user.email', 'test@yuyan.local'], workRepo);
  runGit(['config', 'user.name', 'YuyanTest'], workRepo);
  await fs.writeFile(path.join(workRepo, 'version.txt'), 'v1-exact', 'utf8');
  runGit(['add', '.'], workRepo);
  runGit(['commit', '-m', 'feat: v1'], workRepo);
  const sha1 = runGit(['rev-parse', 'HEAD'], workRepo);

  await fs.writeFile(path.join(workRepo, 'version.txt'), 'v2-newer', 'utf8');
  runGit(['add', '.'], workRepo);
  runGit(['commit', '-m', 'feat: v2'], workRepo);
  const sha2 = runGit(['rev-parse', 'HEAD'], workRepo);
  runGit(['remote', 'add', 'origin', bareRepo], workRepo);
  runGit(['push', 'origin', 'dev'], workRepo);

  const res = runPromotionScript(root, `
    import fs from 'node:fs/promises';
    const store = await import('./server/services/deploy-store.mjs');
    const pStore = await import('./server/services/deploy-pipeline-store.mjs');
    const promotion = await import('./server/services/deploy-promotion-service.mjs');
    const { __setTestHooks, __resetTestHooks } = await import('./server/services/test-hooks.mjs');
    const { runRequestContext } = await import('./server/services/request-context.mjs');

    const ctx = { accountId: 'a1', userId: 'u1', deviceId: 'd1', teamId: 'team-rb', role: 'admin', client: 'desktop' };
    let builtContent = '';

    const mockConn = {
      exec(cmd, cb) {
        const handlers = {};
        const stdoutHandlers = [];
        const stream = {
          on(ev, fn) { if (ev === 'close') handlers.close = fn; if (ev === 'data') stdoutHandlers.push(fn); return stream; },
          stderr: { on() { return stream.stderr; } },
        };
        cb(null, stream);
        queueMicrotask(() => {
          let stdout = '';
          if (cmd.includes('===REAL_ROOT===')) {
            stdout = '===REAL_ROOT===\\n/www/uat/portal\\n===ENTRIES===\\n\\n===END_ENTRIES===\\n===MANIFEST===\\n';
          } else if (cmd.includes('__YUYAN_LOCK_ACQUIRED__')) {
            stdout = '__YUYAN_LOCK_ACQUIRED__';
          } else if (cmd.includes('__YUYAN_ACCESS__')) {
            stdout = '__YUYAN_ACCESS__=writable';
          } else if (cmd.includes('__YUYAN_EXTERNAL_PROBE__')) {
            stdout = 'WRITABLE=0';
          }
          if (stdout) stdoutHandlers.forEach((fn) => fn(Buffer.from(stdout)));
          handlers.close?.(0);
        });
      },
      sftp(cb) {
        cb(null, {
          mkdir(_p, _o, done) { (typeof _o === 'function' ? _o : done)(null); },
          stat(_p, done) { done(null, { isDirectory: () => true }); },
          async fastPut(local, remote, done) {
            if (remote.endsWith('index.html')) {
              builtContent = await fs.readFile(local, 'utf8');
            }
            done(null);
          },
          createWriteStream() {
            const evs = {};
            return { once(k, fn) { evs[k] = fn; return this; }, on(k, fn) { evs[k] = fn; return this; }, write() { return true; }, end() { queueMicrotask(() => evs.close?.()); } };
          },
        });
      },
    };

    const out = await runRequestContext(ctx, async () => {
      const sSit = await store.createServer({ name: 'SIT', host: '10.0.3.1', port: 22, username: 'root', authType: 'password', secret: 'p' });
      const sUat = await store.createServer({ name: 'UAT', host: '10.0.3.2', port: 22, username: 'root', authType: 'password', secret: 'p' });
      const iSit = await store.createNginxInstance(sSit.id, { name: 'sit-ngx', instanceType: 'external', defaultDeployRoot: '/www/sit', defaultNginxConfPath: '/etc/nginx/sit.conf' });
      const iUat = await store.createNginxInstance(sUat.id, { name: 'uat-ngx', instanceType: 'external', defaultDeployRoot: '/www/uat', defaultNginxConfPath: '/etc/nginx/uat.conf' });

      const buildCmd = 'mkdir -p dist/assets && cp version.txt dist/index.html && echo ok > dist/assets/app.js';
      const tSitMain = await store.createTarget({
        projectId: 30, projectName: 'portal-rb', projectPath: 'fe/portal-rb', repositoryUrl: ${JSON.stringify(bareRepo)},
        defaultBranch: 'dev', envName: 'SIT', applicationKind: 'main', serverId: sSit.id, nginxInstanceId: iSit.id,
        deployRoot: '/www/sit/portal', nginxConfPath: '/etc/nginx/sit.conf', installCommand: 'true', buildCommand: buildCmd, artifactDir: 'dist',
      });
      const tUatMain = await store.createTarget({
        projectId: 30, projectName: 'portal-rb', projectPath: 'fe/portal-rb', repositoryUrl: ${JSON.stringify(bareRepo)},
        defaultBranch: 'dev', envName: 'UAT', applicationKind: 'main', serverId: sUat.id, nginxInstanceId: iUat.id,
        deployRoot: '/www/uat/portal', nginxConfPath: '/etc/nginx/uat.conf', installCommand: 'true', buildCommand: buildCmd, artifactDir: 'dist',
      });

      // SIT 线上停留在较旧的 sha1（而远端分支 HEAD 已经前移到 sha2）
      const sitRec = await store.createRecord({
        targetId: tSitMain.id, projectId: 30, projectName: 'portal-rb', envName: 'SIT', branch: 'dev',
        commitSha: ${JSON.stringify(sha1)}, commitMessage: 'feat: v1', status: 'success',
      });

      const pipeline = await pStore.createPipeline({
        name: '重建链路',
        stages: [
          { envLabel: 'SIT', serverId: sSit.id, anchorTargetId: tSitMain.id },
          { envLabel: 'UAT', serverId: sUat.id, anchorTargetId: tUatMain.id, syncMode: 'rebuildCommit' },
        ],
      });

      __setTestHooks({ withSsh: async (_server, task) => task(mockConn) });
      const prepared = await promotion.preparePromotionExecution(pipeline.id, {
        sourceTargetId: tSitMain.id,
        toStageId: pipeline.stages[1].id,
        expectedSourceRecordId: sitRec.id,
        operator: 'tester',
      });
      const rec = await promotion.executePreparedPromotion(prepared, { operator: 'tester' });
      __resetTestHooks();

      return { action: prepared.action, rec, builtContent };
    });

    console.log(JSON.stringify(out));
  `);

  assert.equal(res.action, 'promoteRebuild');
  assert.equal(res.rec.status, 'success');
  assert.equal(res.rec.action, 'promote');
  assert.equal(res.rec.promotionMode, 'rebuildCommit');
  assert.equal(res.rec.commitSha, sha1, '必须精确构建 SIT 对应的旧 Commit 而非分支最新 HEAD');
  assert.notEqual(res.rec.commitSha, sha2);
  assert.equal(res.builtContent, 'v1-exact', '构建产物内容必须是 sha1 对应的版本');
});

test('deploy-promotion-service: 批量同步预检、单项失败隔离不阻断其余项与一键重试失败项', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yuyan-promotion-batch-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const res = runPromotionScript(root, `
    import fs from 'node:fs/promises';
    import path from 'node:path';
    const store = await import('./server/services/deploy-store.mjs');
    const pStore = await import('./server/services/deploy-pipeline-store.mjs');
    const promotion = await import('./server/services/deploy-promotion-service.mjs');
    const { __setTestHooks, __resetTestHooks } = await import('./server/services/test-hooks.mjs');
    const { runRequestContext } = await import('./server/services/request-context.mjs');

    const ctx = { accountId: 'a1', userId: 'u1', deviceId: 'd1', teamId: 'team-batch', role: 'admin', client: 'desktop' };
    const makeMockConn = (rootPath) => ({
      exec(cmd, cb) {
        const handlers = {};
        const stdoutHandlers = [];
        const stream = {
          on(ev, fn) { if (ev === 'close') handlers.close = fn; if (ev === 'data') stdoutHandlers.push(fn); return stream; },
          stderr: { on() { return stream.stderr; } },
        };
        cb(null, stream);
        queueMicrotask(() => {
          let stdout = '';
          let code = 0;
          if (cmd.includes('===REAL_ROOT===')) {
            stdout = '===REAL_ROOT===\\n' + rootPath + '\\n===ENTRIES===\\n\\n===END_ENTRIES===\\n===MANIFEST===\\n';
          } else if (cmd.includes('__YUYAN_LOCK_ACQUIRED__')) {
            stdout = '__YUYAN_LOCK_ACQUIRED__';
          } else if (cmd.includes('__YUYAN_ACCESS__')) {
            stdout = '__YUYAN_ACCESS__=writable';
          } else if (cmd.includes('__YUYAN_EXTERNAL_PROBE__')) {
            stdout = 'WRITABLE=0';
          } else if (cmd.includes('min_keep') || cmd.includes('SURVIVING')) {
            code = 1;
          }
          if (stdout) stdoutHandlers.forEach((fn) => fn(Buffer.from(stdout)));
          handlers.close?.(code);
        });
      },
      sftp(cb) {
        cb(null, {
          mkdir(_p, _o, done) { (typeof _o === 'function' ? _o : done)(null); },
          stat(_p, done) { done(null, { isDirectory: () => true }); },
          fastPut(_l, _r, done) { done(null); },
          createWriteStream() {
            const evs = {};
            return { once(k, fn) { evs[k] = fn; return this; }, on(k, fn) { evs[k] = fn; return this; }, write() { return true; }, end() { queueMicrotask(() => evs.close?.()); } };
          },
        });
      },
    });

    const out = await runRequestContext(ctx, async () => {
      const sSit = await store.createServer({ name: 'SIT', host: '10.0.4.1', port: 22, username: 'root', authType: 'password', secret: 'p' });
      const sUat = await store.createServer({ name: 'UAT', host: '10.0.4.2', port: 22, username: 'root', authType: 'password', secret: 'p' });
      const iSit = await store.createNginxInstance(sSit.id, { name: 'sit-ngx', instanceType: 'external', defaultDeployRoot: '/www/sit', defaultNginxConfPath: '/etc/nginx/sit.conf' });
      const iUat = await store.createNginxInstance(sUat.id, { name: 'uat-ngx', instanceType: 'external', defaultDeployRoot: '/www/uat', defaultNginxConfPath: '/etc/nginx/uat.conf' });

      const tSitMain = await store.createTarget({
        projectId: 40, projectName: 'portal', projectPath: 'fe/portal', repositoryUrl: 'https://git.local/fe/portal.git',
        defaultBranch: 'dev', envName: 'SIT', applicationKind: 'main', serverId: sSit.id, nginxInstanceId: iSit.id,
        deployRoot: '/www/sit/portal', nginxConfPath: '/etc/nginx/sit.conf', installCommand: 'pnpm i', buildCommand: 'pnpm build', artifactDir: 'dist',
      });
      const tUatMain = await store.createTarget({
        projectId: 40, projectName: 'portal', projectPath: 'fe/portal', repositoryUrl: 'https://git.local/fe/portal.git',
        defaultBranch: 'uat', envName: 'UAT', applicationKind: 'main', serverId: sUat.id, nginxInstanceId: iUat.id,
        deployRoot: '/www/uat/portal', nginxConfPath: '/etc/nginx/uat.conf', installCommand: 'pnpm i', buildCommand: 'pnpm build', artifactDir: 'dist',
      });
      const tOk = await store.createTarget({
        projectId: 41, projectName: 'micro-ok', projectPath: 'fe/micro-ok', repositoryUrl: 'https://git.local/fe/micro-ok.git',
        defaultBranch: 'dev', envName: 'SIT', applicationKind: 'micro', serverId: sSit.id, nginxInstanceId: iSit.id,
        deployRoot: '/www/sit/portal/micro-ok', nginxConfPath: '', installCommand: 'pnpm i', buildCommand: 'pnpm build', artifactDir: 'dist',
      });
      const tFlaky = await store.createTarget({
        projectId: 42, projectName: 'micro-flaky', projectPath: 'fe/micro-flaky', repositoryUrl: 'https://git.local/fe/micro-flaky.git',
        defaultBranch: 'dev', envName: 'SIT', applicationKind: 'micro', serverId: sSit.id, nginxInstanceId: iSit.id,
        deployRoot: '/www/sit/portal/micro-flaky', nginxConfPath: '', installCommand: 'pnpm i', buildCommand: 'pnpm build', artifactDir: 'dist',
      });

      await store.createRecord({ targetId: tOk.id, projectId: 41, projectName: 'micro-ok', envName: 'SIT', branch: 'dev', commitSha: 'ok111111', status: 'success' });
      await store.createRecord({ targetId: tFlaky.id, projectId: 42, projectName: 'micro-flaky', envName: 'SIT', branch: 'dev', commitSha: 'fl222222', status: 'success' });

      const pipeline = await pStore.createPipeline({
        name: '批量链路',
        stages: [
          { envLabel: 'SIT', serverId: sSit.id, anchorTargetId: tSitMain.id },
          { envLabel: 'UAT', serverId: sUat.id, anchorTargetId: tUatMain.id, syncMode: 'artifactSync' },
        ],
      });

      const batchPreview = await promotion.previewBatchPromotion(pipeline.id, {
        toStageId: pipeline.stages[1].id,
        sourceTargetIds: [tOk.id, tFlaky.id],
        skipCleanupProbe: true,
      });

      const tempDist = path.join(process.env.DEPLOY_DATA_DIR, 'mock-batch-dist');
      await fs.mkdir(path.join(tempDist, 'assets'), { recursive: true });
      await fs.writeFile(path.join(tempDist, 'index.html'), '<html>ok</html>', 'utf8');
      await fs.writeFile(path.join(tempDist, 'assets', 'app.js'), 'ok', 'utf8');

      let failFlakyOnce = true;
      __setTestHooks({
        withSsh: async (_s, task) => task(makeMockConn('/www/uat/portal/micro-ok')),
        extractRemoteArtifact: async ({ sourceTarget }) => {
          if (sourceTarget.projectName === 'micro-flaky' && failFlakyOnce) {
            failFlakyOnce = false;
            throw new Error('模拟临时提取网络中断');
          }
          return { artifactPath: tempDist, fileCount: 2, archiveBytes: 128, realRoot: sourceTarget.deployRoot, cleanup: async () => {} };
        },
      });

      const pendingPromises = [];
      const mockSchedule = async ({ runner }) => {
        const controller = new AbortController();
        const p = runner(controller.signal, { stage() {}, log() {}, result() {} });
        pendingPromises.push(p.catch(() => {}));
        return { task: { persistentId: 1, queued: false, currentStage: 'validate' }, promise: p };
      };

      const batch1 = await promotion.startBatchPromotion(
        pipeline.id,
        { toStageId: pipeline.stages[1].id, operator: 'tester', items: [{ sourceTargetId: tOk.id }, { sourceTargetId: tFlaky.id }] },
        { scheduleTargetTask: mockSchedule }
      );
      await Promise.all(pendingPromises);
      await new Promise((r) => setTimeout(r, 40));
      const finished1 = await promotion.getEnrichedPromotionBatch(batch1.id);

      // 一键重试失败项：应仅重试 micro-flaky 且成功
      pendingPromises.length = 0;
      const retryBatch = await promotion.retryBatchPromotionFailed(batch1.id, { operator: 'tester' }, { scheduleTargetTask: mockSchedule });
      await Promise.all(pendingPromises);
      await new Promise((r) => setTimeout(r, 40));
      const finishedRetry = await promotion.getEnrichedPromotionBatch(retryBatch.id);

      __resetTestHooks();
      return { batchPreview, finished1, finishedRetry };
    });

    console.log(JSON.stringify(out));
  `);

  assert.equal(res.batchPreview.items.length, 2);
  assert.equal(res.batchPreview.items.every((i) => i.ok), true);

  assert.equal(res.finished1.status, 'partial_failed', '一项成功一项失败应标记为 partial_failed');
  assert.equal(res.finished1.items.find((i) => i.projectName === 'micro-ok').status, 'success', '单项失败不得阻断其余项成功');
  assert.equal(res.finished1.items.find((i) => i.projectName === 'micro-flaky').status, 'failed');

  assert.equal(res.finishedRetry.items.length, 1, '重试批次只包含失败项');
  assert.equal(res.finishedRetry.items[0].projectName, 'micro-flaky');
  assert.equal(res.finishedRetry.status, 'completed');
  assert.equal(res.finishedRetry.items[0].status, 'success');
});

test('deploy-promotion-service: 源版本与上下游目标均未配置分支时拒绝晋级，不隐式回退 dev', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yuyan-promotion-missing-branch-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const res = runPromotionScript(root, `
    const store = await import('./server/services/deploy-store.mjs');
    const pStore = await import('./server/services/deploy-pipeline-store.mjs');
    const promotion = await import('./server/services/deploy-promotion-service.mjs');
    const { runRequestContext } = await import('./server/services/request-context.mjs');

    const ctx = { accountId: 'a1', userId: 'u1', deviceId: 'd1', teamId: 'team-nobranch', role: 'admin', client: 'desktop' };
    const out = await runRequestContext(ctx, async () => {
      const sSit = await store.createServer({ name: 'SIT', host: '10.0.9.1', port: 22, username: 'root', authType: 'password', secret: 'p' });
      const sUat = await store.createServer({ name: 'UAT', host: '10.0.9.2', port: 22, username: 'root', authType: 'password', secret: 'p' });
      const iSit = await store.createNginxInstance(sSit.id, { name: 'sit-ngx', instanceType: 'external', defaultDeployRoot: '/www/sit', defaultNginxConfPath: '/etc/nginx/sit.conf' });
      const iUat = await store.createNginxInstance(sUat.id, { name: 'uat-ngx', instanceType: 'external', defaultDeployRoot: '/www/uat', defaultNginxConfPath: '/etc/nginx/uat.conf' });

      const tSitMain = await store.createTarget({
        projectId: 50, projectName: 'portal', projectPath: 'fe/portal', repositoryUrl: 'https://git.local/fe/portal.git',
        defaultBranch: 'main', envName: 'SIT', applicationKind: 'main', serverId: sSit.id, nginxInstanceId: iSit.id,
        deployRoot: '/www/sit/portal', nginxConfPath: '/etc/nginx/sit.conf', installCommand: 'pnpm i', buildCommand: 'pnpm build', artifactDir: 'dist',
      });
      const tUatMain = await store.createTarget({
        projectId: 50, projectName: 'portal', projectPath: 'fe/portal', repositoryUrl: 'https://git.local/fe/portal.git',
        defaultBranch: 'main', envName: 'UAT', applicationKind: 'main', serverId: sUat.id, nginxInstanceId: iUat.id,
        deployRoot: '/www/uat/portal', nginxConfPath: '/etc/nginx/uat.conf', installCommand: 'pnpm i', buildCommand: 'pnpm build', artifactDir: 'dist',
      });
      const tSitApp = await store.createTarget({
        projectId: 51, projectName: 'micro-empty', projectPath: 'fe/micro-empty', repositoryUrl: 'https://git.local/fe/micro-empty.git',
        defaultBranch: '', envName: 'SIT', applicationKind: 'micro', serverId: sSit.id, nginxInstanceId: iSit.id,
        deployRoot: '/www/sit/portal/micro-empty', nginxConfPath: '', installCommand: 'pnpm i', buildCommand: 'pnpm build', artifactDir: 'dist',
      });

      const rec = await store.createRecord({
        targetId: tSitApp.id, projectId: 51, projectName: 'micro-empty', envName: 'SIT', branch: '',
        commitSha: '1111222233334444', status: 'success',
      });
      const pipeline = await pStore.createPipeline({
        name: 'SIT→UAT',
        stages: [
          { envLabel: 'SIT', serverId: sSit.id, anchorTargetId: tSitMain.id },
          { envLabel: 'UAT', serverId: sUat.id, anchorTargetId: tUatMain.id, syncMode: 'artifactSync' },
        ],
      });

      const preview = await promotion.previewPromotion(pipeline.id, {
        sourceTargetId: tSitApp.id,
        toStageId: pipeline.stages[1].id,
        skipCleanupProbe: true,
      });

      let prepareError = null;
      try {
        await promotion.preparePromotionExecution(pipeline.id, {
          sourceTargetId: tSitApp.id,
          toStageId: pipeline.stages[1].id,
          expectedSourceRecordId: rec.id,
        });
      } catch (error) {
        prepareError = { status: error.status, code: error.code, message: error.message };
      }

      const uatTargets = await store.listTargets({ serverId: sUat.id });
      return { preview, prepareError, uatTargetCount: uatTargets.length };
    });

    console.log(JSON.stringify(out));
  `);

  assert.equal(res.preview.canExecute, false);
  assert.ok(res.preview.warnings.some((w) => w.includes('未配置分支')));
  assert.equal(res.prepareError?.status, 400);
  assert.equal(res.prepareError?.code, 'PROMOTION_BRANCH_MISSING');
  assert.equal(res.uatTargetCount, 1, '缺失分支拦截前不应自动派生下游托管目标');
});
