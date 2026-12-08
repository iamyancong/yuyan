import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

test('重复目标返回可恢复 ID，其他工作区的历史目标不阻止当前工作区接管', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yuyan-target-conflict-'));
  process.env.DEPLOY_DATA_DIR = root;
  process.env.DEPLOY_DB_PATH = path.join(root, 'deploy.sqlite');
  process.env.DEPLOY_SECRET_KEY = 'deploy-target-conflict-test-secret';

  const store = await import('../deploy-store.mjs');
  const { runRequestContext } = await import('../request-context.mjs');
  t.after(async () => {
    store.closeDeployDb();
    await fs.rm(root, { recursive: true, force: true });
  });

  const context = {
    accountId: 'account-a',
    userId: 'user-a',
    deviceId: 'device-a',
    teamId: 'workspace-a',
    role: 'admin',
    client: 'desktop',
    requestId: 'target-conflict-test',
  };
  const server = await runRequestContext(context, () => store.createServer({
    name: '已有项目服务器',
    host: '127.0.0.1',
    port: 22,
    username: 'root',
    authType: 'password',
    password: 'secret',
    defaultDeployRoot: '/home/app/frontend/html',
    defaultNginxConfPath: '/home/nginx/conf/nginx.conf',
  }));
  const instance = await runRequestContext(context, () => store.createNginxInstance(server.id, {
    name: '已有 Nginx',
    instanceType: 'external',
    defaultDeployRoot: '/home/app/frontend/html',
    defaultNginxConfPath: '/home/nginx/conf/nginx.conf',
    nginxTestCommand: '/home/nginx/sbin/nginx -t',
    nginxReloadCommand: '/home/nginx/sbin/nginx -s reload',
  }));
  const payload = {
    projectId: 1001,
    projectSource: 'gitlab',
    projectName: 'Yss Datamiddle Frontend Ai',
    projectDescription: '数据中台主应用',
    projectPath: 'group/yss-datamiddle-frontend-ai',
    repositoryUrl: 'https://gitlab.example/group/yss-datamiddle-frontend-ai.git',
    defaultBranch: 'dev',
    envName: '测试',
    serverId: server.id,
    nginxInstanceId: instance.id,
    deployRoot: '/home/app/frontend/html',
    nginxConfPath: '/home/nginx/conf/nginx.conf',
    nginxSiteManaged: true,
    listenPort: 9999,
    projectType: 'frontend',
  };

  const first = await runRequestContext(context, () => store.createTarget(payload));
  await assert.rejects(
    () => runRequestContext(context, () => store.createTarget(payload)),
    (error) => {
      assert.equal(error.code, 'deploy_target_exists');
      assert.equal(error.status, 409);
      assert.equal(error.details.targetId, first.id);
      return true;
    },
  );

  const db = await store.getDeployDb();
  db.prepare("UPDATE deploy_targets SET team_id = 'stale-workspace' WHERE id = ?").run(first.id);
  const adopted = await runRequestContext(context, () => store.createTarget(payload));
  assert.notEqual(adopted.id, first.id);
  const visibleTargets = await runRequestContext(context, () => store.listTargets({}));
  assert.deepEqual(visibleTargets.map((target) => target.id), [adopted.id]);
});

test('后端目录隔离、活跃任务保护及迁移后的发布归属', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yuyan-backend-target-conflict-'));
  process.env.DEPLOY_DATA_DIR = root;
  process.env.DEPLOY_DB_PATH = path.join(root, 'deploy.sqlite');
  process.env.DEPLOY_SECRET_KEY = 'deploy-target-isolation-test-secret';
  const store = await import('../deploy-store.mjs');
  const { runRequestContext } = await import('../request-context.mjs');
  t.after(async () => {
    store.closeDeployDb();
    await fs.rm(root, { recursive: true, force: true });
  });

  const inTeam = (callback) => runRequestContext({ teamId: 'team-a', userId: 'alpha', role: 'admin' }, callback);
  await inTeam(async () => {
    const serverPayload = { port: 22, username: 'test', authType: 'password', password: 'test', defaultBackendRoot: '/opt/apps' };
    const oldServer = await store.createServer({ ...serverPayload, name: '旧服务器', host: '192.0.2.1' });
    const newServer = await store.createServer({ ...serverPayload, name: '新服务器', host: '192.0.2.2' });
    const service = {
      projectId: 2001,
      projectName: '示例服务',
      projectPath: 'group/example-a',
      defaultBranch: 'dev',
      envName: '测试',
      repositoryUrl: 'https://example.test/group/example-a.git',
      serverId: oldServer.id,
      projectType: 'backend',
      deployRoot: '/opt/apps/example-a',
      artifactPattern: 'target/app.jar',
      serverPort: 18080,
      processMode: 'pid',
    };
    const target = await store.createTarget(service);
    const second = {
      ...service,
      projectId: 2002,
      projectName: '另一服务',
      projectPath: 'group/example-b',
      repositoryUrl: 'https://example.test/group/example-b.git',
      serverPort: 18081,
    };
    for (const deployRoot of ['/opt/apps/example-a/.', '/opt/apps/example-a/child']) {
      await assert.rejects(() => store.createTarget({ ...second, deployRoot }), { code: 'backend_deploy_root_conflict' });
    }
    const otherTarget = await store.createTarget({ ...second, deployRoot: '/opt/apps/example-b' });
    await assert.rejects(() => store.updateTarget(otherTarget.id, { ...second, expectedUpdatedAt: otherTarget.updatedAt }), { code: 'backend_deploy_root_conflict' });

    const instance = await store.createNginxInstance(oldServer.id, {
      name: '测试 Nginx', instanceType: 'external', defaultNginxConfPath: '/etc/nginx/nginx.conf',
    });
    const frontendPayload = { ...second, projectId: 2003, projectType: 'frontend', nginxInstanceId: instance.id };
    const frontend = await store.createTarget({ ...frontendPayload, deployRoot: '/opt/apps/web' });
    await assert.rejects(() => store.createTarget({ ...second, deployRoot: `${frontend.deployRoot}/api` }), { code: 'backend_deploy_root_conflict' });
    await assert.rejects(() => store.createTarget({ ...frontendPayload, deployRoot: `${target.deployRoot}/web` }), { code: 'backend_deploy_root_conflict' });
    await assert.rejects(() => store.createTarget({ ...frontendPayload, deployRoot: `${frontend.deployRoot}/child` },
      { requireIndependentRoot: true }), { code: 'deploy_root_occupied' });
    const leaf = await store.createTarget({ ...frontendPayload, projectId: 2005, deployRoot: '/opt/apps/portal/leaf' });
    await assert.rejects(() => store.createTarget({ ...frontendPayload, deployRoot: '/opt/apps/portal' },
      { requireIndependentRoot: true }), { code: 'deploy_root_occupied' });

    const movedService = { ...service, serverId: newServer.id, projectPath: 'group/example-renamed' };
    const task = await store.createPersistentDeployTask({ targetId: target.id, action: 'deploy' });
    await assert.rejects(() => store.updateTarget(target.id, movedService), { code: 'target_locked' });
    await assert.rejects(() => store.deleteTarget(target.id), { code: 'target_locked' });
    await store.updatePersistentDeployTask(task.id, { status: 'success' });

    const record = await store.createRecord({ ...service, targetId: target.id, branch: 'dev', status: 'success' });
    await assert.rejects(() => store.updateTarget(target.id, movedService), { code: 'target_config_version_required', status: 428 });
    const updated = await store.updateTarget(target.id, { ...movedService, expectedUpdatedAt: target.updatedAt });
    assert.notEqual(updated.updatedAt, target.updatedAt);
    await assert.rejects(() => store.updateTarget(target.id, { ...movedService, expectedUpdatedAt: target.updatedAt }), { code: 'target_config_changed' });
    const beforeMove = await store.getRecord(record.id);
    assert.equal(beforeMove.serverName, oldServer.name);
    assert.equal(beforeMove.projectPath, service.projectPath);
    assert.equal((await store.listRecords({ serverId: oldServer.id, projectPath: service.projectPath })).total, 1);
    assert.equal((await store.listRecords({ serverId: newServer.id })).total, 0);

    const { assertPhysicalBackendRootIsolation } = await import('../deploy-root-lock.mjs');
    const physicalRoot = path.join(root, 'Web');
    const aliasRoot = path.join(root, 'alias');
    await fs.mkdir(physicalRoot);
    await fs.symlink(physicalRoot, aliasRoot);
    await store.createTarget({ ...frontendPayload, projectId: 2004, deployRoot: physicalRoot });
    const conn = {
      exec(command, callback) {
        const child = spawn('sh', ['-c', command]);
        child.stdout.stderr = child.stderr;
        child.on('close', (code) => child.stdout.emit('close', code));
        callback(null, child.stdout);
      },
    };
    const candidate = { id: 999, serverId: oldServer.id, projectType: 'backend' };
    await assert.rejects(() => assertPhysicalBackendRootIsolation(conn, { ...candidate, deployRoot: `${aliasRoot}/new/api` }, false),
      { code: 'backend_deploy_root_conflict' });
    await assertPhysicalBackendRootIsolation(conn, { ...candidate, deployRoot: `${physicalRoot}-other` }, false);

    const { handleCreateTarget, handleUpdateTarget, __setTestHooks, __resetTestHooks } = await import('../../controllers/deploy-controller.mjs');
    const response = () => ({ statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } });
    __setTestHooks({ withSsh: async (_server, run) => run(conn) });
    try {
      const config = { ...frontendPayload, nginxConfPath: '/etc/nginx/nginx.conf', deployRootRiskConfirmed: true };
      const create = response();
      await handleCreateTarget({ body: { ...config, deployRoot: `${aliasRoot}/child` } }, create);
      assert.equal(create.statusCode, 409);
      assert.equal(create.body.code, 'deploy_root_occupied');
      const edit = response();
      await handleUpdateTarget({ params: { id: leaf.id }, body: {
        ...config, expectedUpdatedAt: leaf.updatedAt, deployRoot: aliasRoot,
      } }, edit);
      assert.equal(edit.statusCode, 409);
      assert.equal(edit.body.code, 'deploy_root_occupied');
      assert.equal((await store.getTarget(leaf.id)).deployRoot, leaf.deployRoot);

      const alternateCase = path.join(root, 'web');
      const insensitive = await fs.stat(alternateCase).then(() => true, () => false);
      const aliasWithCase = response();
      await handleCreateTarget({ body: { ...config, deployRoot: alternateCase } }, aliasWithCase);
      assert.equal(aliasWithCase.statusCode, insensitive ? 409 : 200);
    } finally {
      __resetTestHooks();
    }
  });
});
