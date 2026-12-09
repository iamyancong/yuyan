/**
 * 发布记录「生效分界状态」（deploy_records.release_state）回归测试：
 * 1. reload 成功后成功状态写库失败 / 租约丢失：记录按已生效补记为 success + reconciled，不再停在 running 后被接管标成「已停止」；
 * 2. 接管（acquireTargetLease）与服务重启收口：effective 的 running 记录补记为成功，其余仍标「已停止」；
 * 3. 租约在 reload 执行中丢失：日志写明「reload 结果未知，请人工确认线上版本」，记录 release_state=reload_unknown，不自动恢复目录；
 * 4. 迁移幂等、旧数据 release_state 为空。
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { after, beforeEach } from 'node:test';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yuyan-release-state-'));
process.env.DEPLOY_DATA_DIR = root;
process.env.DEPLOY_DB_PATH = path.join(root, 'deploy.sqlite');
process.env.DEPLOY_SECRET_KEY = 'release-state-secret';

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
  onReloadStart,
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

        if (isReload) onReloadStart?.();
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

const noopEmit = (errors = []) => ({ stage() {}, log() {}, result() {}, error(msg) { errors.push(msg); } });

/** 在测试上下文里创建一条记录。 */
async function createRecordIn(ctx, target, patch = {}) {
  return runRequestContext(ctx, () =>
    store.createRecord({
      targetId: target.id,
      projectId: target.projectId,
      projectName: target.projectName,
      envName: target.envName,
      branch: 'main',
      commitSha: 'abc123',
      commitMessage: 'msg',
      commitAuthor: 'dev',
      status: 'running',
      releasePath: target.deployRoot,
      backupPath: '',
      operator: 'tester',
      ...patch,
    })
  );
}

test('迁移幂等：release_state 列存在，旧记录默认为空，重复初始化不报错', async () => {
  const { ctx, target } = await createFixture();
  const record = await createRecordIn(ctx, target, { status: 'success' });
  store.closeDeployDb();
  const db = await store.getDeployDb();
  const columns = db.prepare('PRAGMA table_info(deploy_records)').all().map((row) => row.name);
  assert.ok(columns.includes('release_state'));
  assert.ok(columns.includes('release_state_at'));
  store.closeDeployDb();
  await store.getDeployDb();
  const fetched = await runRequestContext(ctx, () => store.getRecord(record.id));
  assert.equal(fetched.releaseState, '');
  assert.equal(fetched.status, 'success');
});

test('发布：reload 成功后成功状态写库失败 → 兜底补记为 success + reconciled，字段完整', async () => {
  const { ctx, target, realRoot } = await createFixture();
  const mock = createCutoverMockSsh({ realRoot });
  __setTestHooks({
    skipBuild: true,
    commitSha: 'eeee1111ffff2222',
    prepareArtifacts: prepareDist,
    withSsh: mock.withSsh,
    updateRecord: async (id, patch) => {
      if (patch.status === 'success') throw new Error('SQLITE_BUSY: database is locked');
      return store.updateRecord(id, patch);
    },
  });
  const result = await runRequestContext(ctx, () => service.deployTarget(target.id, { branch: 'main', operator: 'tester' }, noopEmit()));
  assert.equal(result.status, 'success');
  assert.equal(result.releaseState, 'reconciled');
  const dbRecord = await runRequestContext(ctx, () => store.getRecord(result.id));
  assert.equal(dbRecord.status, 'success', '不应停在 running，之后被接管误标为已停止');
  assert.equal(dbRecord.releaseState, 'reconciled');
  assert.equal(dbRecord.commitSha, 'eeee1111ffff2222');
  assert.ok(dbRecord.backupPath, '补记时应带上备份目录，回滚依赖它');
  assert.ok(dbRecord.finishedAt);
  assert.ok(dbRecord.logs.some((entry) => entry.message.includes('按「已生效」补记')));
});

test('发布：正常成功的记录带 release_state=effective，展示与旧逻辑一致', async () => {
  const { ctx, target, realRoot } = await createFixture();
  const mock = createCutoverMockSsh({ realRoot });
  __setTestHooks({ skipBuild: true, commitSha: 'abab1212', prepareArtifacts: prepareDist, withSsh: mock.withSsh });
  const result = await runRequestContext(ctx, () => service.deployTarget(target.id, { branch: 'main', operator: 'tester' }, noopEmit()));
  const dbRecord = await runRequestContext(ctx, () => store.getRecord(result.id));
  assert.equal(dbRecord.status, 'success');
  assert.equal(dbRecord.releaseState, 'effective');
});

test('发布：reload 刚返回租约就丢失 → 成功状态被租约守卫拒绝后兜底补记为 success + reconciled', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() });
  const { ctx, target, realRoot } = await createFixture();
  let leaseLost = false;
  const lease = keepDeployLeaseAlive(() => ({ changes: leaseLost ? 0 : 1 }), { expiresAt: Date.now() + 120_000 });
  const mock = createCutoverMockSsh({ realRoot, onReloadComplete: () => { leaseLost = true; t.mock.timers.tick(20_000); } });
  __setTestHooks({ skipBuild: true, commitSha: 'cdcd3434', prepareArtifacts: prepareDist, withSsh: mock.withSsh });
  let result;
  try {
    result = await runRequestContext(ctx, () => lease.run(() => service.deployTarget(target.id, { branch: 'main', operator: 'tester' }, noopEmit())));
  } finally {
    lease.stop();
  }
  assert.equal(result.status, 'success');
  const dbRecord = await runRequestContext(ctx, () => store.getRecord(result.id));
  assert.equal(dbRecord.status, 'success');
  assert.equal(dbRecord.releaseState, 'reconciled');
});

test('发布：租约在 reload 执行中丢失 → 日志写明结果未知，记录 reload_unknown，不自动恢复目录', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() });
  const { ctx, target, realRoot } = await createFixture();
  let leaseLost = false;
  const lease = keepDeployLeaseAlive(() => ({ changes: leaseLost ? 0 : 1 }), { expiresAt: Date.now() + 120_000 });
  const mock = createCutoverMockSsh({ realRoot, onReloadStart: () => { leaseLost = true; t.mock.timers.tick(20_000); } });
  __setTestHooks({ skipBuild: true, commitSha: 'efef5656', prepareArtifacts: prepareDist, withSsh: mock.withSsh });
  const errors = [];
  let thrown = null;
  try {
    await runRequestContext(ctx, () => lease.run(() => service.deployTarget(target.id, { branch: 'main', operator: 'tester' }, noopEmit(errors))));
  } catch (error) {
    thrown = error;
  } finally {
    lease.stop();
  }
  assert.ok(thrown, 'reload 结果未知时不能当成成功返回');
  assert.equal(thrown.code, 'deploy_lease_lost');
  assert.equal(mock.hasRestoreCommandAfterReload(), false, '租约已丢失，绝不可自动恢复目录覆盖接管方');
  const record = thrown.deployRecord;
  assert.ok(record, '失败记录应挂在错误上');
  const dbRecord = await runRequestContext(ctx, () => store.getRecord(record.id));
  assert.equal(dbRecord.releaseState, 'reload_unknown');
  assert.equal(dbRecord.status, 'failed');
  assert.ok(dbRecord.logs.some((entry) => entry.level === 'error' && entry.message.includes('reload 结果未知，请人工确认线上版本')));
  assert.equal(dbRecord.logs.some((entry) => entry.message.includes('已恢复部署目录到失败前状态')), false);
});

test('回滚：租约在 reload 执行中丢失 → reload_unknown，不恢复操作前目录', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() });
  const { ctx, target, realRoot } = await createFixture();
  const prev = await createRecordIn(ctx, target, { status: 'success', commitSha: '1111', backupPath: `${realRoot}/.yuyan-backups/v0` });
  const current = await createRecordIn(ctx, target, { status: 'success', commitSha: '2222', backupPath: `${realRoot}/.yuyan-backups/v1`, backupRecordId: prev.id });
  let leaseLost = false;
  const lease = keepDeployLeaseAlive(() => ({ changes: leaseLost ? 0 : 1 }), { expiresAt: Date.now() + 120_000 });
  const mock = createCutoverMockSsh({ realRoot, onReloadStart: () => { leaseLost = true; t.mock.timers.tick(20_000); } });
  __setTestHooks({ withSsh: mock.withSsh });
  let thrown = null;
  try {
    await runRequestContext(ctx, () => lease.run(() => service.rollbackRecord(current.id, { operator: 'tester' }, noopEmit())));
  } catch (error) {
    thrown = error;
  } finally {
    lease.stop();
  }
  assert.ok(thrown);
  assert.equal(mock.hasRestoreCommandAfterReload('rollback-'), false);
  const records = await runRequestContext(ctx, () => store.listRecords({ targetId: target.id }));
  const rollback = records.items.find((item) => item.action === 'rollback');
  assert.ok(rollback);
  const dbRecord = await runRequestContext(ctx, () => store.getRecord(rollback.id));
  assert.equal(dbRecord.releaseState, 'reload_unknown');
  assert.ok(dbRecord.logs.some((entry) => entry.message.includes('reload 结果未知，请人工确认线上版本')));
});

test('回滚：reload 成功后成功状态写库失败 → 补记为 success + reconciled', async () => {
  const { ctx, target, realRoot } = await createFixture();
  const prev = await createRecordIn(ctx, target, { status: 'success', commitSha: '3333', backupPath: `${realRoot}/.yuyan-backups/v0` });
  const current = await createRecordIn(ctx, target, { status: 'success', commitSha: '4444', backupPath: `${realRoot}/.yuyan-backups/v1`, backupRecordId: prev.id });
  const mock = createCutoverMockSsh({ realRoot });
  __setTestHooks({
    withSsh: mock.withSsh,
    updateRecord: async (id, patch) => {
      if (patch.status === 'success') throw new Error('SQLITE_FULL: disk full');
      return store.updateRecord(id, patch);
    },
  });
  const res = await runRequestContext(ctx, () => service.rollbackRecord(current.id, { operator: 'tester' }, noopEmit()));
  assert.equal(res.status, 'success');
  const dbRecord = await runRequestContext(ctx, () => store.getRecord(res.id));
  assert.equal(dbRecord.status, 'success');
  assert.equal(dbRecord.releaseState, 'reconciled');
  assert.equal(Number(dbRecord.backupRecordId), Number(current.id));
});

test('finalizeEffectiveRecord 只补记 effective 且仍为 running / stopped 的记录，不覆盖 failed / 未生效记录', async () => {
  const { ctx, target } = await createFixture();
  const notEffective = await createRecordIn(ctx, target);
  const failedEffective = await createRecordIn(ctx, target);
  const stoppedEffective = await createRecordIn(ctx, target);
  await runRequestContext(ctx, async () => {
    assert.equal(await store.finalizeEffectiveRecord(notEffective.id, { status: 'success' }), null);
    await store.markRecordReleaseState(failedEffective.id, 'effective');
    await store.updateRecord(failedEffective.id, { status: 'failed' });
    assert.equal(await store.finalizeEffectiveRecord(failedEffective.id, { status: 'success' }), null);
    await store.markRecordReleaseState(stoppedEffective.id, 'effective', { backupPath: '/data/bk' });
    await store.updateRecord(stoppedEffective.id, { status: 'stopped' });
    const finalized = await store.finalizeEffectiveRecord(stoppedEffective.id, { status: 'success' });
    assert.equal(finalized.status, 'success');
    assert.equal(finalized.releaseState, 'reconciled');
    assert.equal(finalized.backupPath, '/data/bk');
    // 已 reconciled 后再次标记 effective 不会把它降级
    assert.equal(await store.markRecordReleaseState(stoppedEffective.id, 'effective'), false);
    assert.equal((await store.getRecord(stoppedEffective.id)).releaseState, 'reconciled');
  });
});

test('markRecordReleaseState 按团队隔离：不能写其他工作区的记录', async () => {
  const a = await createFixture();
  const b = await createFixture();
  const record = await createRecordIn(a.ctx, a.target);
  const written = await runRequestContext(b.ctx, () => store.markRecordReleaseState(record.id, 'effective'));
  assert.equal(written, false);
  const fetched = await runRequestContext(a.ctx, () => store.getRecord(record.id));
  assert.equal(fetched.releaseState, '');
});

test('接管：租约过期后新任务接管，effective 的 running 记录补记成功，其余标已停止', async () => {
  const { ctx, target } = await createFixture();
  const { acquireTargetLease } = await import('../central-deploy-guard.mjs');
  const release = await acquireTargetLease(ctx, target.id);
  release();
  const effective = await createRecordIn(ctx, target);
  const plain = await createRecordIn(ctx, target);
  await runRequestContext(ctx, () => store.markRecordReleaseState(effective.id, 'effective'));
  const db = await store.getDeployDb();
  db.prepare('INSERT INTO central_target_locks (team_id, target_id, request_id, expires_at, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(ctx.teamId, target.id, 'stale', new Date(Date.now() - 60_000).toISOString(), new Date(Date.now() - 120_000).toISOString());
  const takeover = await acquireTargetLease(ctx, target.id);
  takeover();
  const [effectiveAfter, plainAfter] = await runRequestContext(ctx, () => Promise.all([store.getRecord(effective.id), store.getRecord(plain.id)]));
  assert.equal(effectiveAfter.status, 'success');
  assert.equal(effectiveAfter.releaseState, 'reconciled');
  assert.equal(plainAfter.status, 'stopped');
  assert.equal(plainAfter.releaseState, '');
});

test('服务重启收口：effective 的 running 记录补记成功并写日志，其余标已停止', async () => {
  const { ctx, target } = await createFixture();
  const effective = await createRecordIn(ctx, target);
  const plain = await createRecordIn(ctx, target);
  await runRequestContext(ctx, () => store.markRecordReleaseState(effective.id, 'effective'));
  store.closeDeployDb();
  await store.getDeployDb();
  const [effectiveAfter, plainAfter] = await runRequestContext(ctx, () => Promise.all([store.getRecord(effective.id), store.getRecord(plain.id)]));
  assert.equal(effectiveAfter.status, 'success');
  assert.equal(effectiveAfter.releaseState, 'reconciled');
  assert.ok(effectiveAfter.logs.some((entry) => entry.message.includes('补记为成功')));
  assert.equal(plainAfter.status, 'stopped');
});

test('deploy-root-lock：物理目录检查期间收到 DeployStoppedError 时原样抛出，不改写成 400', async () => {
  const { ctx, target, server } = await createFixture();
  const { assertPhysicalBackendRootIsolation } = await import('../deploy-root-lock.mjs');
  const stopped = Object.assign(new Error('用户已停止发布任务'), { name: 'DeployStoppedError', code: 'DEPLOY_STOPPED' });
  const conn = { exec(_cmd, callback) { callback(stopped); } };
  const error = await runRequestContext(ctx, () =>
    assertPhysicalBackendRootIsolation(conn, { id: 999, serverId: server.id, projectType: 'backend', deployRoot: `${target.deployRoot}-api` }, false)
  ).then(() => null, (e) => e);
  assert.ok(error);
  assert.equal(error.code, 'DEPLOY_STOPPED');
});
