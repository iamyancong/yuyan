import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yuyan-main-root-overlap-'));
process.env.DEPLOY_DATA_DIR = root;
process.env.DEPLOY_DB_PATH = path.join(root, 'deploy.sqlite');
process.env.DEPLOY_SECRET_KEY = 'deploy-main-root-overlap-test-secret';

const store = await import('../deploy-store.mjs');
const { runRequestContext } = await import('../request-context.mjs');
const { withVerifiedDeployRoot } = await import('../deploy-root-lock.mjs');
const policy = await import('../deploy-cleanup-policy.mjs');

test.after(async () => {
  store.closeDeployDb();
  await fs.rm(root, { recursive: true, force: true });
});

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

const team = (teamId) => ({
  accountId: 'account', userId: `user-${teamId}`, deviceId: 'device', teamId, role: 'admin', client: 'desktop', requestId: 'main-root-overlap',
});
const inTeam = (teamId, fn) => runRequestContext(team(teamId), fn);

let hostSeq = 0;
/** 每组用例使用独立物理服务器，避免相互干扰。 */
async function createHost(teamId = 'workspace-a') {
  hostSeq += 1;
  const host = `192.0.2.${100 + hostSeq}`;
  const server = await inTeam(teamId, () => store.createServer({
    name: `服务器-${hostSeq}`, host, port: 22, username: 'root', authType: 'password', password: 'secret',
    defaultDeployRoot: '/srv/html', defaultBackendRoot: '/srv/backend',
  }));
  const instance = await inTeam(teamId, () => store.createNginxInstance(server.id, {
    name: 'Nginx', instanceType: 'external', defaultDeployRoot: '/srv/html', defaultNginxConfPath: '/etc/nginx/nginx.conf',
  }));
  return { host, server, instance, teamId };
}

let projectSeq = 5000;
function frontend(env, deployRoot, extra = {}) {
  projectSeq += 1;
  return {
    projectId: projectSeq, projectSource: 'gitlab', projectName: `子应用-${projectSeq}`, projectDescription: '',
    projectPath: `g/p${projectSeq}`, repositoryUrl: `https://example.test/g/p${projectSeq}.git`, defaultBranch: 'dev', envName: '测试',
    serverId: env.server.id, nginxInstanceId: env.instance.id, deployRoot, nginxConfPath: '/etc/nginx/nginx.conf', projectType: 'frontend',
    ...extra,
  };
}
function backend(env, deployRoot, extra = {}) {
  projectSeq += 1;
  return {
    projectId: projectSeq, projectName: `后端-${projectSeq}`, projectPath: `g/b${projectSeq}`,
    repositoryUrl: `https://example.test/g/b${projectSeq}.git`, defaultBranch: 'main', envName: '测试',
    serverId: env.server.id, projectType: 'backend', deployRoot, artifactPattern: 'target/app.jar', serverPort: 18000 + projectSeq % 1000, processMode: 'pid',
    ...extra,
  };
}
const ui = { requireIndependentRoot: true };
const rejectsCode = (fn, code) => assert.rejects(fn, (error) => {
  assert.equal(error.code, code, error.message);
  return true;
});

test('主应用判定：applicationKind 优先，空值回落名称/描述，后端不是主应用', () => {
  assert.equal(policy.isMainDeployTarget({ applicationKind: 'main', projectName: 'x' }), true);
  assert.equal(policy.isMainDeployTarget({ applicationKind: 'micro', projectName: '门户主应用' }), false);
  assert.equal(policy.isMainDeployTarget({ applicationKind: '', projectName: '门户主应用' }), true);
  assert.equal(policy.isMainDeployTarget({ application_kind: '', project_description: 'Portal 主应用' }), true);
  assert.equal(policy.isMainDeployTarget({ projectName: 'child' }), false);
  assert.equal(policy.isMainDeployTarget({ projectType: 'backend', applicationKind: 'main' }), false);
  const current = { project_type: 'frontend', application_kind: 'main', project_name: 'a', project_description: '' };
  assert.equal(policy.resolveEffectiveTargetIdentity({}, current).isMain, true);
  assert.equal(policy.resolveEffectiveTargetIdentity({ applicationKind: 'micro' }, current).isMain, false);
  assert.equal(policy.resolveEffectiveTargetIdentity({ applicationKind: '' , projectName: '普通' }, current).isMain, false);
});

test('DB：主应用保存到含子应用的共享根目录允许，子应用保存到主应用根目录下允许', async () => {
  const env = await createHost();
  await inTeam(env.teamId, async () => {
    await store.createTarget(frontend(env, '/srv/html/chinalife-hk-dashboard'), ui);
    await store.createTarget(frontend(env, '/srv/html/dataService'), ui);
    const main = await store.createTarget(frontend(env, '/srv/html', { projectName: 'Yss Datamiddle Frontend Ai', projectDescription: '数据中台主应用' }), ui);
    assert.equal(main.deployRoot, '/srv/html');
    const child = await store.createTarget(frontend(env, '/srv/html/dmDataService'), ui);
    assert.equal(child.deployRoot, '/srv/html/dmDataService');
    const kindMain = await store.createTarget(frontend(env, '/srv/other', { applicationKind: 'main' }), ui);
    assert.ok(kindMain.id);
    const underKindMain = await store.createTarget(frontend(env, '/srv/other/app'), ui);
    assert.ok(underKindMain.id);
  });
});

test('DB：同路径拒绝；与后端任何重叠拒绝；祖先非主应用的嵌套拒绝', async () => {
  const env = await createHost();
  await inTeam(env.teamId, async () => {
    await store.createTarget(frontend(env, '/srv/html/app-a'), ui);
    await rejectsCode(() => store.createTarget(frontend(env, '/srv/html/app-a/'), ui), 'deploy_root_occupied');
    await rejectsCode(() => store.createTarget(frontend(env, '/srv/html/app-a', { applicationKind: 'main' }), ui), 'deploy_root_occupied');
    // 非主应用祖先
    await rejectsCode(() => store.createTarget(frontend(env, '/srv/html/app-a/deep'), ui), 'deploy_root_occupied');
    // 非主应用包含已有目标
    await rejectsCode(() => store.createTarget(frontend(env, '/srv/html'), ui), 'deploy_root_occupied');
    // 名称含主应用但显式 micro：不算主应用
    await rejectsCode(() => store.createTarget(frontend(env, '/srv/html', { projectName: '伪主应用', applicationKind: 'micro' }), ui), 'deploy_root_occupied');

    await store.createTarget(backend(env, '/srv/backend/api'));
    await rejectsCode(() => store.createTarget(frontend(env, '/srv/backend/api', { applicationKind: 'main' }), ui), 'backend_deploy_root_conflict');
    await rejectsCode(() => store.createTarget(frontend(env, '/srv/backend', { applicationKind: 'main' }), ui), 'backend_deploy_root_conflict');
    await rejectsCode(() => store.createTarget(frontend(env, '/srv/backend/api/web', { applicationKind: 'main' }), ui), 'backend_deploy_root_conflict');
    await store.createTarget(frontend(env, '/srv/backend/fe-main', { applicationKind: 'main' }), ui);
    await rejectsCode(() => store.createTarget(backend(env, '/srv/backend/fe-main/api')), 'backend_deploy_root_conflict');
  });
});

test('DB：孙目录逐对判断；多个主应用', async () => {
  const env = await createHost();
  await inTeam(env.teamId, async () => {
    await store.createTarget(frontend(env, '/srv/html', { applicationKind: 'main' }), ui);
    await store.createTarget(frontend(env, '/srv/html/a'), ui);
    // /srv/html/a/b 的祖先 /srv/html/a 不是主应用
    await rejectsCode(() => store.createTarget(frontend(env, '/srv/html/a/b'), ui), 'deploy_root_occupied');
    // 中间层也是主应用时允许
    await store.createTarget(frontend(env, '/srv/html/m', { applicationKind: 'main' }), ui);
    const grand = await store.createTarget(frontend(env, '/srv/html/m/b'), ui);
    assert.equal(grand.deployRoot, '/srv/html/m/b');
    // 新主应用位于已有主应用之下，且包含已有子目标
    await store.createTarget(frontend(env, '/srv/html/n/leaf'), ui);
    const nestedMain = await store.createTarget(frontend(env, '/srv/html/n', { applicationKind: 'main' }), ui);
    assert.equal(nestedMain.deployRoot, '/srv/html/n');
    // 新主应用位于非主应用之下：拒绝
    await rejectsCode(() => store.createTarget(frontend(env, '/srv/html/a/sub-main', { applicationKind: 'main' }), ui), 'deploy_root_occupied');
  });
});

test('DB：编辑排除自身；改根目录进入/离开嵌套；主应用降级时重新校验', async () => {
  const env = await createHost();
  await inTeam(env.teamId, async () => {
    const main = await store.createTarget(frontend(env, '/srv/html', { applicationKind: 'main' }), ui);
    const child = await store.createTarget(frontend(env, '/srv/html/child'), ui);
    const lone = await store.createTarget(frontend(env, '/srv/lone'), ui);

    // 自身排除：只改备注
    const same = await store.updateTarget(main.id, { ...main, remark: '备注', expectedUpdatedAt: main.updatedAt }, ui);
    assert.equal(same.remark, '备注');

    // 子应用改到另一个主应用目录下：允许；改到非主应用目录下：拒绝
    const moved = await store.updateTarget(lone.id, { ...lone, deployRoot: '/srv/html/lone', expectedUpdatedAt: lone.updatedAt }, ui);
    assert.equal(moved.deployRoot, '/srv/html/lone');
    await rejectsCode(() => store.updateTarget(child.id, { ...child, deployRoot: '/srv/html/lone/inner', expectedUpdatedAt: child.updatedAt }, ui), 'deploy_root_occupied');
    const out = await store.updateTarget(moved.id, { ...moved, deployRoot: '/srv/lone2', expectedUpdatedAt: moved.updatedAt }, ui);
    assert.equal(out.deployRoot, '/srv/lone2');

    // 非主应用改到包含其他目标的目录：拒绝
    await rejectsCode(() => store.updateTarget(out.id, { ...out, deployRoot: '/srv/html', expectedUpdatedAt: out.updatedAt }, ui), 'deploy_root_occupied');

    // 主应用降级为 micro，根目录不变：留下非法嵌套，拒绝
    const freshMain = await store.getTarget(main.id);
    await rejectsCode(() => store.updateTarget(main.id, { ...freshMain, applicationKind: 'micro', expectedUpdatedAt: freshMain.updatedAt }, ui), 'deploy_root_occupied');
    // 名称判定的主应用去掉「主应用」且 kind 为空，同样重新校验
    const named = await store.createTarget(frontend(env, '/srv/named', { projectName: '门户主应用' }), ui);
    await store.createTarget(frontend(env, '/srv/named/x'), ui);
    await rejectsCode(() => store.updateTarget(named.id, { ...named, projectName: '门户', expectedUpdatedAt: named.updatedAt }, ui), 'deploy_root_occupied');
    // 子应用升级为主应用不影响其位于主应用之下的合法性
    const promoted = await store.updateTarget(child.id, { ...child, applicationKind: 'main', expectedUpdatedAt: child.updatedAt }, ui);
    assert.equal(promoted.applicationKind, 'main');
  });
});

test('DB：流水线托管创建（requireIndependentRoot false）仍允许嵌套，但同路径拒绝', async () => {
  const env = await createHost();
  await inTeam(env.teamId, async () => {
    await store.createTarget(frontend(env, '/srv/plain'));
    const nested = await store.createTarget(frontend(env, '/srv/plain/pipeline'));
    assert.equal(nested.deployRoot, '/srv/plain/pipeline');
    await rejectsCode(() => store.createTarget(frontend(env, '/srv/plain')), 'deploy_root_occupied');
  });
});

test('DB：跨工作区沿用主应用嵌套规则，错误不泄露另一工作区项目名', async () => {
  const envA = await createHost('workspace-a');
  const serverB = await inTeam('workspace-b', () => store.createServer({
    name: 'B', host: envA.host, port: 22, username: 'root', authType: 'password', password: 'secret', defaultDeployRoot: '/srv/html',
  }));
  const instanceB = await inTeam('workspace-b', () => store.createNginxInstance(serverB.id, {
    name: 'Nginx-B', instanceType: 'external', defaultNginxConfPath: '/etc/nginx/nginx.conf',
  }));
  await inTeam('workspace-a', () => store.createTarget(frontend(envA, '/srv/html', { projectName: '隐私主应用' }), ui));
  const envB = { server: serverB, instance: instanceB };
  await inTeam('workspace-b', async () => {
    const ok = await store.createTarget(frontend(envB, '/srv/html/from-b'), ui);
    assert.ok(ok.id);
    await assert.rejects(() => store.createTarget(frontend(envB, '/srv/html'), ui), (error) => {
      assert.equal(error.code, 'deploy_root_occupied');
      assert.equal(error.details?.crossWorkspace, true);
      assert.equal(error.message.includes('隐私主应用'), false);
      return true;
    });
  });
});

async function physical(env, target) {
  const conn = createLocalShellSshConn();
  let saved = false;
  await withVerifiedDeployRoot(env.server, { serverId: env.server.id, projectType: 'frontend', ...target }, env.teamId, false, async () => {
    saved = true;
  }, async (_server, run) => run(conn));
  return saved;
}

test('物理校验：主应用共享根目录与子应用嵌套允许，同路径、非主应用嵌套、后端重叠拒绝', async () => {
  const env = await createHost();
  const base = path.join(root, 'phys-basic');
  await fs.mkdir(path.join(base, 'html', 'child-a'), { recursive: true });
  const html = path.join(base, 'html');
  await inTeam(env.teamId, async () => {
    await store.createTarget(frontend(env, path.join(html, 'child-a')), ui);
    await store.createTarget(frontend(env, path.join(html, 'child-b')), ui);
    assert.equal(await physical(env, { deployRoot: html, projectName: '门户主应用' }), true);
    assert.equal(await physical(env, { deployRoot: html, applicationKind: 'main', projectName: 'portal' }), true);
    await rejectsCode(() => physical(env, { deployRoot: html, applicationKind: 'micro', projectName: '门户主应用' }), 'deploy_root_occupied');
    await rejectsCode(() => physical(env, { deployRoot: html, projectName: 'plain' }), 'deploy_root_occupied');

    const main = await store.createTarget(frontend(env, html, { applicationKind: 'main' }), ui);
    assert.equal(await physical(env, { deployRoot: path.join(html, 'child-c'), projectName: 'c' }), true);
    await rejectsCode(() => physical(env, { deployRoot: path.join(html, 'child-a'), projectName: 'dup' }), 'deploy_root_occupied');
    await rejectsCode(() => physical(env, { deployRoot: path.join(html, 'child-a', 'deep'), projectName: 'deep' }), 'deploy_root_occupied');
    // 编辑自身：排除自己
    assert.equal(await physical(env, { id: main.id, deployRoot: html, applicationKind: 'main' }), true);
    // 后端
    await store.createTarget(backend(env, '/srv/backend/api'));
    await rejectsCode(() => physical(env, { deployRoot: '/srv/backend/api/web', applicationKind: 'main' }), 'backend_deploy_root_conflict');
    await rejectsCode(() => physical(env, { deployRoot: '/srv/backend', applicationKind: 'main' }), 'backend_deploy_root_conflict');
  });
});

test('物理校验：先遇到允许的嵌套，后面仍有同路径冲突时拒绝', async () => {
  const env = await createHost();
  const base = path.join(root, 'phys-order');
  const html = path.join(base, 'html');
  await fs.mkdir(path.join(html, 'a'), { recursive: true });
  await inTeam(env.teamId, async () => {
    // 先创建的主应用位于 html，之后创建同路径占用者？同路径无法重复创建，改为：
    // 目标 S = html/a/b（非主应用），先与主应用 html 形成允许嵌套，再与 html/a/b 同路径冲突。
    await store.createTarget(frontend(env, html, { applicationKind: 'main' }), ui);
    await store.createTarget(frontend(env, path.join(html, 'a', 'b'), { applicationKind: 'main' }), ui);
    await rejectsCode(() => physical(env, { deployRoot: path.join(html, 'a', 'b'), projectName: 'x' }), 'deploy_root_occupied');
    // 反向：S 为主应用 html，先与子目录 child 允许嵌套，再与另一个同路径主应用冲突 —— 同路径无法重复，使用符号链接别名制造同目录
    const alias = path.join(base, 'html-alias');
    await fs.symlink(html, alias);
    await rejectsCode(() => physical(env, { deployRoot: alias, applicationKind: 'main' }), 'deploy_root_occupied');
  });
});

test('物理校验：符号链接使子路径等于父目录本身时按同一目录拒绝；符号链接嵌套按真实路径判断', async () => {
  const env = await createHost();
  const base = path.join(root, 'phys-link');
  const html = path.join(base, 'html');
  await fs.mkdir(html, { recursive: true });
  await fs.symlink(html, path.join(html, 'self'));
  const outside = path.join(base, 'outside');
  await fs.mkdir(path.join(outside, 'inner'), { recursive: true });
  await fs.symlink(outside, path.join(base, 'outside-link'));
  await inTeam(env.teamId, async () => {
    await store.createTarget(frontend(env, html, { applicationKind: 'main' }), ui);
    // html/self 解析后就是 html 本身
    await rejectsCode(() => physical(env, { deployRoot: path.join(html, 'self'), projectName: 'child' }), 'deploy_root_occupied');
    await store.createTarget(frontend(env, outside, { applicationKind: 'main' }), ui);
    assert.equal(await physical(env, { deployRoot: path.join(base, 'outside-link', 'inner'), projectName: 'child' }), true);
    await store.createTarget(frontend(env, path.join(outside, 'plain')), ui);
    await rejectsCode(() => physical(env, { deployRoot: path.join(base, 'outside-link', 'plain', 'deep'), projectName: 'deep' }), 'deploy_root_occupied');
  });
});
