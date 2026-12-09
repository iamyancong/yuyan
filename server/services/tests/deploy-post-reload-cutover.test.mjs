/**
 * 发布与回滚在 Nginx reload 成功后的不可逆分界点回归测试：
 * 1. 发布 reload 成功后写库（updateRecord）失败：只记告警，绝不恢复远端目录、不删备份、不标 failed。
 * 2. 发布 reload 成功后 pruneRemoteBackups 抛错：只记告警，绝不恢复远端目录，成功记录仍落库。
 * 3. 发布 reload 成功后租约失效（deploy_lease_lost）：只记告警，绝不尝试恢复、不标 failed、不输出人工检查恢复失败错误。
 * 4. 回滚 reload 成功后写库失败 / prune 抛错 / 租约失效：同样只记告警，绝不恢复操作前目录、不删 currentBackup、不标 failed。
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { after, beforeEach } from 'node:test';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yuyan-post-reload-cutover-'));
process.env.DEPLOY_DATA_DIR = root;
process.env.DEPLOY_DB_PATH = path.join(root, 'deploy.sqlite');
process.env.DEPLOY_SECRET_KEY = 'post-reload-cutover-secret';

const store = await import('../deploy-store.mjs');
const service = await import('../deploy-service.mjs');
const { keepDeployLeaseAlive } = await import('../deploy-lease-heartbeat.mjs');
const { runRequestContext } = await import('../request-context.mjs');
const { __setTestHooks, __resetTestHooks } = await import('../test-hooks.mjs');

after(async () => {
  __resetTestHooks();
  store.closeDeployDb();
  await fs.rm(root, { recursive: true, force: true });
});

beforeEach(() => {
  __resetTestHooks();
});

let seq = 0;

/** 构造模拟 SSH 连接，记录每条远端命令，并支持在 reload 后或 prune 时注入故障/失效租约。 */
function createCutoverMockSsh({
  realRoot = '/data/www/app',
  onReloadComplete,
  failPrune = false,
} = {}) {
  const commands = [];
  let reloadCommandIndex = -1;

  const isRestoreOrFailureCleanupCommand = (cmd) =>
    cmd.includes('恢复失败发布前目录') ||
    cmd.includes('恢复操作前目录') ||
    cmd.includes('# yuyan:restore-from-staging') ||
    cmd.includes('# 1. 恢复前严格预检') ||
    cmd.includes('.yuyan-trash-') ||
    cmd.includes('清理失败发布备份目录') ||
    cmd.includes('清理失败回滚备份目录');

  const isPruneBackupsCommand = (cmd) =>
    cmd.includes('SURVIVING') || cmd.includes('min_keep') || cmd.includes('DELETED_COUNT=');

  const conn = {
    exec(cmd, callback) {
      const cmdIndex = commands.push(cmd) - 1;
      const stream = new EventEmitter();
      stream.stderr = new EventEmitter();
      stream.close = () => {};
      stream.destroy = () => {};

      if (failPrune && isPruneBackupsCommand(cmd)) {
        callback(new Error('模拟 prune 阶段 SSH 连接断开'));
        return;
      }

      callback(null, stream);
      queueMicrotask(() => {
        let stdout = '';
        let code = 0;

        let isReload = false;
        if (cmd.includes('===EXISTS===')) {
          stdout = [
            '===EXISTS===1',
            '===REAL_ROOT===',
            realRoot,
            '===ENTRIES===',
            'index.html\0assets\0',
            '===END_ENTRIES===',
            '===MANIFEST===',
            'index.html\nassets',
          ].join('\n');
        } else if (cmd.includes('===BACKUP_KIND===')) {
          stdout = [
            '===BACKUP_KIND===',
            'full',
            '===BACKUP_NAMES===',
            'HAS_BACKUP_NAMES=1',
            'index.html',
            '===END_BACKUP_NAMES===',
            '===BACKUP_ENTRIES===',
            'index.html\0',
            '===END_BACKUP_ENTRIES===',
            '===BACKUP_DIRS===',
            '',
            '===END_BACKUP_DIRS===',
            '===BACKUP_MANIFEST===',
            'index.html',
            '===END_BACKUP_MANIFEST===',
            '===ROOT_ENTRIES===',
            'index.html\0',
            '===END_ROOT_ENTRIES===',
            '===ROOT_DIRS===',
            '',
            '===END_ROOT_DIRS===',
            '===CURRENT_MANIFEST===',
            'index.html',
            '===END_CURRENT_MANIFEST===',
          ].join('\n');
        } else if (cmd.includes('missing_count=')) {
          stdout = 'kind=full\nmissing_count=0\n';
        } else if (cmd.includes('__YUYAN_LOCK_ACQUIRED__')) {
          stdout = '__YUYAN_LOCK_ACQUIRED__';
        } else if (cmd.includes('__YUYAN_ACCESS__')) {
          stdout = '__YUYAN_ACCESS__=writable';
        } else if (cmd.includes('__YUYAN_EXTERNAL_PROBE__')) {
          stdout = 'WRITABLE=0';
        } else if (cmd.includes('readlink') || cmd.includes('realpath')) {
          stdout = `${realRoot}\n`;
        } else if (isPruneBackupsCommand(cmd)) {
          stdout = 'DELETED_COUNT=0\nSURVIVING_COUNT=1\nEFFECTIVE_BYTES=1024\n===SURVIVING===\n===END_SURVIVING===\n===DELETED===\n===END_DELETED===\n';
        } else if (cmd.includes('nginx -s reload')) {
          reloadCommandIndex = cmdIndex;
          isReload = true;
          stdout = 'reload ok\n';
        } else if (cmd.includes('nginx -t')) {
          stdout = 'nginx: configuration file ok\n';
        }

        if (stdout) stream.emit('data', Buffer.from(stdout));
        stream.emit('close', code);
        if (isReload) onReloadComplete?.();
      });
    },
    sftp(callback) {
      callback(null, {
        mkdir(_dir, _opts, done) {
          (typeof _opts === 'function' ? _opts : done)(null);
        },
        stat(_p, done) {
          done(null, { isDirectory: () => true });
        },
        fastPut(_local, _remote, done) {
          done(null);
        },
        createWriteStream() {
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
  };

  return {
    commands,
    get reloadIndex() { return reloadCommandIndex; },
    withSsh: async (_server, task) => task(conn),
    hasRestoreCommandAfterReload: (backupToken = '') => {
      const postReload = reloadCommandIndex >= 0 ? commands.slice(reloadCommandIndex + 1) : commands;
      return postReload.some((cmd) => {
        if (isRestoreOrFailureCleanupCommand(cmd)) return true;
        if (cmd.includes('rm -rf') && cmd.includes('.yuyan-backups/') && !isPruneBackupsCommand(cmd)) return true;
        if (backupToken && cmd.includes(backupToken) && (cmd.includes('cp -a') || cmd.includes('mv ') || cmd.includes('rm -rf'))) {
          return true;
        }
        return false;
      });
    },
  };
}

/** 创建独立隔离的测试团队、服务器、Nginx 实例与前端目标。 */
async function createFixture() {
  seq += 1;
  const ctx = { accountId: `acc-${seq}`, userId: `u-${seq}`, deviceId: `dev-${seq}`, teamId: `team-cutover-${seq}`, role: 'admin', client: 'desktop' };
  const realRoot = `/data/www/app-${seq}`;
  return runRequestContext(ctx, async () => {
    const server = await store.createServer({
      name: `主机-${seq}`,
      host: `192.0.2.${10 + seq}`,
      port: 22,
      username: 'root',
      authType: 'password',
      password: 'pwd',
      defaultDeployRoot: realRoot,
      defaultNginxConfPath: '/etc/nginx/nginx.conf',
    });
    const instance = await store.createNginxInstance(server.id, {
      name: `Nginx-${seq}`,
      instanceType: 'external',
      defaultDeployRoot: realRoot,
      defaultNginxConfPath: '/etc/nginx/nginx.conf',
      nginxTestCommand: 'nginx -t',
      nginxReloadCommand: 'nginx -s reload',
    });
    const target = await store.createTarget({
      projectId: 7000 + seq,
      projectSource: 'gitlab',
      projectName: `cutover-app-${seq}`,
      projectPath: `team/cutover-app-${seq}`,
      repositoryUrl: `https://git.example/team/cutover-app-${seq}.git`,
      defaultBranch: 'main',
      envName: '生产',
      serverId: server.id,
      nginxInstanceId: instance.id,
      deployRoot: realRoot,
      nginxConfPath: '/etc/nginx/nginx.conf',
      enableNginxTest: true,
      enableNginxReload: true,
      uploadStrategy: 'overlayKeepAssets',
      installCommand: 'pnpm i',
      buildCommand: 'pnpm build',
      artifactDir: 'dist',
    });
    return { ctx, server, instance, target, realRoot };
  });
}

async function prepareDist({ repoDir, target }) {
  const distDir = path.join(repoDir, target.artifactDir || 'dist');
  await fs.mkdir(path.join(distDir, 'assets'), { recursive: true });
  await fs.writeFile(path.join(distDir, 'index.html'), '<html>new</html>', 'utf8');
  await fs.writeFile(path.join(distDir, 'assets', 'index.js'), 'console.log("new");', 'utf8');
}

test('发布流程：reload 成功后写库 updateRecord 失败，只记告警、不恢复远端目录且不标 failed', async () => {
  const { ctx, target, realRoot } = await createFixture();
  const mock = createCutoverMockSsh({ realRoot });
  const updateCalls = [];

  __setTestHooks({
    skipBuild: true,
    commitSha: 'aaaa1111bbbb2222',
    prepareArtifacts: prepareDist,
    withSsh: mock.withSsh,
    updateRecord: async (id, patch) => {
      updateCalls.push({ id, status: patch.status });
      if (patch.status === 'success') {
        throw new Error('SQLITE_BUSY: database is locked');
      }
      return store.updateRecord(id, patch);
    },
  });

  const emittedErrors = [];
  const result = await runRequestContext(ctx, () =>
    service.deployTarget(
      target.id,
      { branch: 'main', operator: 'tester' },
      { stage() {}, log() {}, result() {}, error(msg) { emittedErrors.push(msg); } }
    )
  );

  assert.ok(mock.reloadIndex >= 0, '必须先执行过 nginx reload');
  assert.equal(emittedErrors.length, 0, 'reload 成功后写库失败不应向前端发送失败事件');
  assert.equal(result.status, 'success');
  assert.equal(updateCalls.some((c) => c.status === 'failed'), false, '绝不可把已生效发布标记为 failed');
  assert.equal(mock.hasRestoreCommandAfterReload(), false, '绝不可把已生效发布的远端目录恢复回旧版');
  assert.ok(
    result.logs.some((entry) => entry.level === 'warn' && entry.message.includes('远端发布已生效') && entry.message.includes('SQLITE_BUSY')),
    '应记录写库失败告警且说明不再恢复远端目录'
  );
  const dbRecord = await runRequestContext(ctx, () => store.getRecord(result.id));
  assert.notEqual(dbRecord.status, 'failed');
});

test('发布流程：reload 成功后 pruneRemoteBackups 抛错，只记告警、不恢复远端目录且成功记录落库', async () => {
  const { ctx, target, realRoot } = await createFixture();
  const mock = createCutoverMockSsh({ realRoot, failPrune: true });

  __setTestHooks({
    skipBuild: true,
    commitSha: 'bbbb2222cccc3333',
    prepareArtifacts: prepareDist,
    withSsh: mock.withSsh,
  });

  const result = await runRequestContext(ctx, () =>
    service.deployTarget(target.id, { branch: 'main', operator: 'tester' }, { stage() {}, log() {}, result() {}, error() {} })
  );

  assert.ok(mock.reloadIndex >= 0);
  assert.equal(result.status, 'success');
  assert.equal(mock.hasRestoreCommandAfterReload(), false, 'prune 失败绝不可恢复远端目录');
  assert.ok(
    result.logs.some((entry) => entry.level === 'warn' && entry.message.includes('清理旧备份失败')),
    '应记录旧备份清理失败告警'
  );
  const dbRecord = await runRequestContext(ctx, () => store.getRecord(result.id));
  assert.equal(dbRecord.status, 'success');
});

test('发布流程：reload 成功之后租约立即失效，只记告警、不触发恢复且不标 failed', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() });
  const { ctx, target, realRoot } = await createFixture();

  let leaseLost = false;
  const lease = keepDeployLeaseAlive(() => ({ changes: leaseLost ? 0 : 1 }), {
    expiresAt: Date.now() + 120_000,
  });
  const mock = createCutoverMockSsh({
    realRoot,
    onReloadComplete: () => {
      leaseLost = true;
      t.mock.timers.tick(20_000);
    },
  });

  __setTestHooks({
    skipBuild: true,
    commitSha: 'cccc3333dddd4444',
    prepareArtifacts: prepareDist,
    withSsh: mock.withSsh,
  });

  const emittedErrors = [];
  let result;
  try {
    result = await runRequestContext(ctx, () =>
      lease.run(() =>
        service.deployTarget(
          target.id,
          { branch: 'main', operator: 'tester' },
          { stage() {}, log() {}, result() {}, error(msg) { emittedErrors.push(msg); } }
        )
      )
    );
  } finally {
    lease.stop();
  }

  assert.ok(mock.reloadIndex >= 0);
  assert.equal(emittedErrors.length, 0, 'reload 后租约失效不应触发失败事件');
  assert.equal(result.status, 'success');
  assert.equal(mock.hasRestoreCommandAfterReload(), false, 'reload 后租约失效绝不可尝试恢复远端目录');
  assert.equal(
    result.logs.some((entry) => entry.message.includes('请人工检查备份目录')),
    false,
    '不应误报自动恢复失败引导人工检查'
  );
  assert.ok(
    result.logs.some((entry) => entry.level === 'warn' && entry.message.includes('部署租约已失效')),
    '应记录租约失效告警'
  );
  const dbRecord = await runRequestContext(ctx, () => store.getRecord(result.id));
  assert.notEqual(dbRecord.status, 'failed');
});

test('回滚流程：reload 成功后写库失败、prune 抛错与租约失效均只记告警且不恢复操作前目录', async (t) => {
  const setupRollbackSource = async () => {
    const fixture = await createFixture();
    const { ctx, target, realRoot } = fixture;
    const prevRecord = await runRequestContext(ctx, () =>
      store.createRecord({
        targetId: target.id,
        projectId: target.projectId,
        projectName: target.projectName,
        envName: target.envName,
        branch: 'main',
        commitSha: '1111aaaa',
        commitMessage: 'v1',
        commitAuthor: 'dev',
        status: 'success',
        releasePath: realRoot,
        backupPath: `${realRoot}/.yuyan-backups/v0`,
        operator: 'tester',
      })
    );
    const currentRecord = await runRequestContext(ctx, () =>
      store.createRecord({
        targetId: target.id,
        projectId: target.projectId,
        projectName: target.projectName,
        envName: target.envName,
        branch: 'main',
        commitSha: '2222bbbb',
        commitMessage: 'v2',
        commitAuthor: 'dev',
        status: 'success',
        releasePath: realRoot,
        backupPath: `${realRoot}/.yuyan-backups/v1`,
        backupRecordId: prevRecord.id,
        restoredRecordId: 0,
        operator: 'tester',
      })
    );
    return { ...fixture, sourceRecord: currentRecord };
  };

  // 子场景 A：回滚 reload 后写库 updateRecord 失败
  {
    const { ctx, realRoot, sourceRecord } = await setupRollbackSource();
    const mock = createCutoverMockSsh({ realRoot });
    const updateCalls = [];
    __setTestHooks({
      withSsh: mock.withSsh,
      updateRecord: async (id, patch) => {
        updateCalls.push({ id, status: patch.status });
        if (patch.status === 'success') throw new Error('SQLITE_FULL: disk full');
        return store.updateRecord(id, patch);
      },
    });
    const res = await runRequestContext(ctx, () =>
      service.rollbackRecord(sourceRecord.id, { operator: 'tester' }, { stage() {}, log() {}, result() {}, error() {} })
    );
    assert.ok(mock.reloadIndex >= 0);
    assert.equal(res.status, 'success');
    assert.equal(updateCalls.some((c) => c.status === 'failed'), false);
    assert.equal(mock.hasRestoreCommandAfterReload('rollback-'), false, '写库失败绝不可把回滚结果重新恢复回去');
    assert.ok(res.logs.some((entry) => entry.level === 'warn' && entry.message.includes('SQLITE_FULL')));
  }

  // 子场景 B：回滚 reload 后 pruneRemoteBackups 抛错
  {
    const { ctx, realRoot, sourceRecord } = await setupRollbackSource();
    const mock = createCutoverMockSsh({ realRoot, failPrune: true });
    __setTestHooks({ withSsh: mock.withSsh });
    const res = await runRequestContext(ctx, () =>
      service.rollbackRecord(sourceRecord.id, { operator: 'tester' }, { stage() {}, log() {}, result() {}, error() {} })
    );
    assert.ok(mock.reloadIndex >= 0);
    assert.equal(res.status, 'success');
    assert.equal(mock.hasRestoreCommandAfterReload('rollback-'), false);
    assert.ok(res.logs.some((entry) => entry.level === 'warn' && entry.message.includes('清理旧备份失败')));
    const dbRec = await runRequestContext(ctx, () => store.getRecord(res.id));
    assert.equal(dbRec.status, 'success');
  }

  // 子场景 C：回滚 reload 后租约立即失效
  {
    t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() });
    const { ctx, realRoot, sourceRecord } = await setupRollbackSource();
    let leaseLost = false;
    const lease = keepDeployLeaseAlive(() => ({ changes: leaseLost ? 0 : 1 }), {
      expiresAt: Date.now() + 120_000,
    });
    const mock = createCutoverMockSsh({
      realRoot,
      onReloadComplete: () => {
        leaseLost = true;
        t.mock.timers.tick(20_000);
      },
    });
    __setTestHooks({ withSsh: mock.withSsh });
    let res;
    try {
      res = await runRequestContext(ctx, () =>
        lease.run(() =>
          service.rollbackRecord(sourceRecord.id, { operator: 'tester' }, { stage() {}, log() {}, result() {}, error() {} })
        )
      );
    } finally {
      lease.stop();
    }
    assert.ok(mock.reloadIndex >= 0);
    assert.equal(res.status, 'success');
    assert.equal(mock.hasRestoreCommandAfterReload('rollback-'), false);
    assert.equal(res.logs.some((entry) => entry.message.includes('请人工检查备份目录')), false);
    assert.ok(res.logs.some((entry) => entry.level === 'warn' && entry.message.includes('部署租约已失效')));
    const dbRec = await runRequestContext(ctx, () => store.getRecord(res.id));
    assert.notEqual(dbRec.status, 'failed');
  }
});
