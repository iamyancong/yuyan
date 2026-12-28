import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

/** 构造真实透传子进程退出码与标准流的本地 SSH 模拟连接（避免 stdout EOF 提前触发无退出码 close）。 */
function createLocalShellSshConn() {
  return {
    exec(command, callback) {
      const child = spawn('sh', ['-c', command]);
      const stream = new EventEmitter();
      stream.stderr = new EventEmitter();
      stream.close = () => child.kill();
      stream.destroy = () => child.kill();
      child.stdout.on('data', (chunk) => stream.emit('data', chunk));
      child.stderr.on('data', (chunk) => stream.stderr.emit('data', chunk));
      child.on('error', (error) => stream.emit('error', error));
      child.on('close', (code) => stream.emit('close', code ?? 0));
      callback(null, stream);
    },
  };
}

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
    const conn = createLocalShellSshConn();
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

test('两个工作区共用同一物理服务器时，同路径、非主应用外层嵌套、前后端嵌套及软链别名同路径均被拦截', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yuyan-cross-workspace-conflict-'));
  process.env.DEPLOY_DATA_DIR = root;
  process.env.DEPLOY_DB_PATH = path.join(root, 'deploy.sqlite');
  process.env.DEPLOY_SECRET_KEY = 'deploy-cross-workspace-test-secret';
  const store = await import('../deploy-store.mjs');
  const { runRequestContext } = await import('../request-context.mjs');
  const { handleCreateTarget, __setTestHooks, __resetTestHooks } = await import('../../controllers/deploy-controller.mjs');
  t.after(async () => {
    __resetTestHooks();
    store.closeDeployDb();
    await fs.rm(root, { recursive: true, force: true });
  });

  const inTeam = (teamId, callback) => runRequestContext({ teamId, userId: `user-${teamId}`, role: 'admin' }, callback);
  const serverBase = { host: '192.0.2.88', port: 22, username: 'root', authType: 'password', password: 'secret', defaultBackendRoot: root };

  const serverA = await inTeam('workspace-a', () => store.createServer({ ...serverBase, name: '共享机-A' }));
  const instanceA = await inTeam('workspace-a', () => store.createNginxInstance(serverA.id, {
    name: 'Nginx-A', instanceType: 'external', defaultNginxConfPath: '/etc/nginx/nginx.conf',
  }));
  const serverB = await inTeam('workspace-b', () => store.createServer({ ...serverBase, name: '共享机-B' }));
  const instanceB = await inTeam('workspace-b', () => store.createNginxInstance(serverB.id, {
    name: 'Nginx-B', instanceType: 'external', defaultNginxConfPath: '/etc/nginx/nginx.conf',
  }));

  const physicalRoot = path.join(root, 'portal');
  const aliasRoot = path.join(root, 'portal-link');
  const backendARoot = path.join(root, 'svc-a');
  await fs.mkdir(physicalRoot, { recursive: true });
  await fs.symlink(physicalRoot, aliasRoot);

  await inTeam('workspace-a', () => store.createTarget({
    projectId: 3001, projectName: '隐私主应用A', projectPath: 'team-a/portal',
    repositoryUrl: 'https://example.test/team-a/portal.git', defaultBranch: 'main', envName: '测试',
    serverId: serverA.id, nginxInstanceId: instanceA.id, deployRoot: physicalRoot,
    nginxConfPath: '/etc/nginx/nginx.conf', projectType: 'frontend',
  }));
  await inTeam('workspace-a', () => store.createTarget({
    projectId: 3004, projectName: '隐私后端A', projectPath: 'team-a/svc-a',
    repositoryUrl: 'https://example.test/team-a/svc-a.git', defaultBranch: 'main', envName: '测试',
    serverId: serverA.id, projectType: 'backend', deployRoot: backendARoot,
    artifactPattern: 'target/app.jar', serverPort: 18091, processMode: 'pid',
  }));

  const frontendB = {
    projectId: 3002, projectName: '微应用B', projectPath: 'team-b/sub-app',
    repositoryUrl: 'https://example.test/team-b/sub-app.git', defaultBranch: 'main', envName: '测试',
    serverId: serverB.id, nginxInstanceId: instanceB.id,
    nginxConfPath: '/etc/nginx/nginx.conf', projectType: 'frontend', deployRootRiskConfirmed: true,
  };

  await inTeam('workspace-b', async () => {
    // 主应用根目录下的子目录属于允许的共享布局；同路径与把非主应用放到主应用外层仍拒绝
    const nestedUnderMain = await store.createTarget({ ...frontendB, projectId: 3005, deployRoot: `${physicalRoot}/sub` }, { requireIndependentRoot: true });
    assert.equal(nestedUnderMain.deployRoot, `${physicalRoot}/sub`);
    for (const conflictRoot of [physicalRoot, root]) {
      await assert.rejects(
        () => store.createTarget({ ...frontendB, deployRoot: conflictRoot }, { requireIndependentRoot: true }),
        (error) => {
          assert.equal(error.code, 'deploy_root_occupied');
          assert.equal(error.status, 409);
          assert.equal(error.details?.crossWorkspace, true);
          assert.equal(error.message.includes('隐私主应用A'), false, '跨工作区错误不应泄露另一工作区的项目名');
          return true;
        },
      );
    }

    await assert.rejects(
      () => store.createTarget({ ...frontendB, deployRoot: `${backendARoot}/web` }, { requireIndependentRoot: true }),
      (error) => {
        assert.equal(error.code, 'backend_deploy_root_conflict');
        assert.equal(error.message.includes('隐私后端A'), false);
        return true;
      },
    );

    await assert.rejects(
      () => store.createTarget({
        projectId: 3003, projectName: '后端B', projectPath: 'team-b/api',
        repositoryUrl: 'https://example.test/team-b/api.git', defaultBranch: 'main', envName: '测试',
        serverId: serverB.id, projectType: 'backend', deployRoot: `${physicalRoot}/api`,
        artifactPattern: 'target/app.jar', serverPort: 18090, processMode: 'pid',
      }),
      (error) => {
        assert.equal(error.code, 'backend_deploy_root_conflict');
        assert.equal(error.message.includes('隐私主应用A'), false);
        return true;
      },
    );

    const conn = createLocalShellSshConn();
    const response = () => ({ statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } });
    __setTestHooks({ withSsh: async (_server, run) => run(conn) });
    try {
      const aliasCreate = response();
      await handleCreateTarget({ body: { ...frontendB, projectId: 3006, deployRoot: `${aliasRoot}/nested` } }, aliasCreate);
      assert.equal(aliasCreate.statusCode, 200, JSON.stringify(aliasCreate.body));
      const aliasSame = response();
      await handleCreateTarget({ body: { ...frontendB, projectId: 3007, deployRoot: aliasRoot } }, aliasSame);
      assert.equal(aliasSame.statusCode, 409);
      assert.equal(aliasSame.body.code, 'deploy_root_occupied');
      assert.equal(aliasSame.body.details?.crossWorkspace, true);

      const siblingRoot = path.join(root, 'portal-sibling');
      const siblingCreate = response();
      await handleCreateTarget({ body: { ...frontendB, deployRoot: siblingRoot } }, siblingCreate);
      assert.equal(siblingCreate.statusCode, 200);
    } finally {
      __resetTestHooks();
    }
  });
});

test('跨工作区不可访问目录跳过不阻塞保存且不泄露路径，仅当前目标自身不可访问时返回脱敏 400', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yuyan-cross-workspace-perm-'));
  const lockedDir = path.join(root, 'secret-workspace-a-700');
  const blockedOwnDir = path.join(root, 'blocked-own-dir');
  process.env.DEPLOY_DATA_DIR = root;
  process.env.DEPLOY_DB_PATH = path.join(root, 'deploy.sqlite');
  process.env.DEPLOY_SECRET_KEY = 'deploy-cross-workspace-perm-secret';
  const store = await import('../deploy-store.mjs');
  const { runRequestContext } = await import('../request-context.mjs');
  const { handleCreateTarget, __setTestHooks, __resetTestHooks } = await import('../../controllers/deploy-controller.mjs');

  await fs.mkdir(path.join(lockedDir, 'private-app'), { recursive: true });
  await fs.mkdir(blockedOwnDir, { recursive: true });
  await fs.chmod(lockedDir, 0o000);
  await fs.chmod(blockedOwnDir, 0o000);

  t.after(async () => {
    __resetTestHooks();
    await fs.chmod(lockedDir, 0o755).catch(() => {});
    await fs.chmod(blockedOwnDir, 0o755).catch(() => {});
    store.closeDeployDb();
    await fs.rm(root, { recursive: true, force: true });
  });

  const inTeam = (teamId, callback) => runRequestContext({ teamId, userId: `user-${teamId}`, role: 'admin' }, callback);
  const serverBase = { host: '192.0.2.99', port: 22, username: 'root', authType: 'password', password: 'secret', defaultBackendRoot: root };

  const serverA = await inTeam('workspace-a', () => store.createServer({ ...serverBase, name: '隔离机-A' }));
  const instanceA = await inTeam('workspace-a', () => store.createNginxInstance(serverA.id, {
    name: 'Nginx-A', instanceType: 'external', defaultNginxConfPath: '/etc/nginx/nginx.conf',
  }));
  const serverB = await inTeam('workspace-b', () => store.createServer({ ...serverBase, name: '隔离机-B' }));
  const instanceB = await inTeam('workspace-b', () => store.createNginxInstance(serverB.id, {
    name: 'Nginx-B', instanceType: 'external', defaultNginxConfPath: '/etc/nginx/nginx.conf',
  }));

  await inTeam('workspace-a', () => store.createTarget({
    projectId: 4001, projectName: '私有工作区应用A', projectPath: 'team-a/private-app',
    repositoryUrl: 'https://example.test/team-a/private-app.git', defaultBranch: 'main', envName: '测试',
    serverId: serverA.id, nginxInstanceId: instanceA.id, deployRoot: path.join(lockedDir, 'private-app'),
    nginxConfPath: '/etc/nginx/nginx.conf', projectType: 'frontend',
  }));

  const conn = createLocalShellSshConn();
  const response = () => ({ statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } });
  __setTestHooks({ withSsh: async (_server, run) => run(conn) });

  await inTeam('workspace-b', async () => {
    const baseB = {
      projectId: 4002, projectName: '工作区B应用', projectPath: 'team-b/app-b',
      repositoryUrl: 'https://example.test/team-b/app-b.git', defaultBranch: 'main', envName: '测试',
      serverId: serverB.id, nginxInstanceId: instanceB.id,
      nginxConfPath: '/etc/nginx/nginx.conf', projectType: 'frontend', deployRootRiskConfirmed: true,
    };

    // 1. 工作区 A 的目录无权访问时，工作区 B 保存自己的独立目录必须跳过对方目录并返回 200
    const okRes = response();
    await handleCreateTarget({ body: { ...baseB, deployRoot: path.join(root, 'workspace-b-app') } }, okRes);
    assert.equal(okRes.statusCode, 200, okRes.body?.error || '');

    // 2. 当前目标自身目录无权访问时，返回脱敏 400，且不泄露远端报错原文或另一工作区路径
    const blockedRes = response();
    await handleCreateTarget({ body: { ...baseB, projectId: 4003, deployRoot: path.join(blockedOwnDir, 'child') } }, blockedRes);
    assert.equal(blockedRes.statusCode, 400);
    assert.equal(blockedRes.body.code, 'deploy_root_inaccessible');
    const errorText = String(blockedRes.body?.error || blockedRes.body?.message || '');
    assert.equal(errorText.includes('secret-workspace-a-700'), false, '错误文案不得泄露另一工作区目录');
    assert.equal(errorText.includes('Permission denied'), false, '错误文案不得直接暴露远端 shell 报错原文');
  });
});
