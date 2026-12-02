import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { PassThrough } from 'node:stream';
import test, { after } from 'node:test';

const suiteRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'yuyan-mcp-65-suite-'));
process.env.DEPLOY_DATA_DIR = path.join(suiteRoot, 'deploy-data');
process.env.DEPLOY_DB_PATH = path.join(suiteRoot, 'deploy-data', 'deploy.sqlite');
process.env.YUYAN_AGENT_DB_PATH = path.join(suiteRoot, 'agent.sqlite');
process.env.DEPLOY_SECRET_KEY = 'agent-65-lifecycle-key';

const helpers = await import('../agent-deploy-helpers.mjs');
const store = await import('../agent-store.mjs');
const workspaceService = await import('../agent-workspace-service.mjs');
const runtime = await import('../agent-runtime-service.mjs');
const commands = await import('../agent-command-service.mjs');
const deployStore = await import('../deploy-store.mjs');
const deployService = await import('../deploy-service.mjs');
const testHooks = await import('../test-hooks.mjs');

after(() => {
  testHooks.__resetTestHooks();
  store.closeAgentDb();
  deployStore.closeDeployDb();
  fs.rmSync(suiteRoot, { recursive: true, force: true });
});

/** 读取 JSON 请求体。 */
async function readJsonBody(request) {
  let body = '';
  for await (const chunk of request) body += chunk;
  return body ? JSON.parse(body) : {};
}

/** 等待 Agent operation 到达目标终态。 */
async function waitForOperation(getOperation, id, terminalStatuses = ['succeeded', 'failed', 'cancelled', 'expired']) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < 6_000) {
    const operation = getOperation(id);
    if (terminalStatuses.includes(operation?.status)) return operation;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`等待 operation ${id} 超时`);
}

test('纯规则单测：生产环境识别与 envName 筛选优先级', () => {
  for (const prodName of ['生产', '生产环境', '华东生产', '正式', '正式环境', '线上', 'prod', 'PROD', 'production', 'prd', 'prod-cn']) {
    assert.equal(helpers.isProductionEnvironmentName(prodName), true, `${prodName} 应识别为生产环境`);
  }
  for (const nonProdName of ['', '测试', '测试环境', '开发', '预生产', '准生产', '非生产', '预发布', 'pre-prod', 'preprod', 'non-prod', 'staging', 'uat', 'sit', 'dev', 'test']) {
    assert.equal(helpers.isProductionEnvironmentName(nonProdName), false, `${nonProdName} 不应识别为生产环境`);
  }

  const targets = [
    { id: 1, envName: '测试' },
    { id: 2, envName: '测试环境' },
    { id: 3, envName: '生产环境' },
  ];
  assert.deepEqual(helpers.filterTargetsByEnvName(targets, '测试').map((item) => item.id), [1]);
  assert.deepEqual(helpers.filterTargetsByEnvName(targets, '生产').map((item) => item.id), [3]);
});

test('Issue #65 全链路：只读工具、权限隔离、预检四项、流式进度、失败诊断与受保护回滚', { timeout: 20_000 }, async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'yuyan-mcp-65-'));
  const repoDir = path.join(tempRoot, 'repo');
  const ungrantedRepoDir = path.join(tempRoot, 'ungranted-repo');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(ungrantedRepoDir, { recursive: true });

  const initGitRepo = (dir, pkgName, remoteUrl) => {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: pkgName, scripts: { build: 'vite build' } }));
    fs.writeFileSync(path.join(dir, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n');
    execFileSync('git', ['init'], { cwd: dir, windowsHide: true });
    execFileSync('git', ['config', 'user.email', 'agent-65@example.com'], { cwd: dir, windowsHide: true });
    execFileSync('git', ['config', 'user.name', 'Agent 65'], { cwd: dir, windowsHide: true });
    execFileSync('git', ['add', '.'], { cwd: dir, windowsHide: true });
    execFileSync('git', ['commit', '-m', 'initial commit'], { cwd: dir, windowsHide: true });
    execFileSync('git', ['remote', 'add', 'origin', remoteUrl], { cwd: dir, windowsHide: true });
  };

  initGitRepo(repoDir, 'demo-web', 'https://git.example.com/team/demo-web.git');
  initGitRepo(ungrantedRepoDir, 'other-web', 'https://git.example.com/team/other-web.git');

  const firstCommitSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8', windowsHide: true }).trim();
  fs.writeFileSync(path.join(repoDir, 'README.md'), 'unpushed change\n');
  execFileSync('git', ['add', 'README.md'], { cwd: repoDir, windowsHide: true });
  execFileSync('git', ['commit', '-m', 'second local commit'], { cwd: repoDir, windowsHide: true });
  const localHeadSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8', windowsHide: true }).trim();

  // 初始模拟远程分支落后 1 个提交
  let remoteBranchHeadSha = firstCommitSha;
  let uiDeployRunning = false;
  let cleanupPreviewState = {
    isSharedRoot: true,
    riskLevel: 'ok',
    scopeFingerprint: 'fp-changed-v2',
    matchesConfirmed: false,
    lastConfirmedAt: '2026-11-20T00:00:00.000Z',
    scopeDiff: { addedProtected: [], addedUnknown: ['legacy-dir'], removedItems: [], hasChanges: true },
  };
  let deployStreamMode = 'success';
  let record88CommitSha = localHeadSha;
  let lastDeployRequestBody = null;

  const targets = [
    {
      id: 11,
      projectId: 101,
      projectName: 'demo-web',
      projectPath: 'team/demo-web',
      repositoryUrl: 'https://git.example.com/team/demo-web.git',
      projectType: 'frontend',
      envName: '测试',
      defaultBranch: 'dev',
      serverId: 1,
      serverName: '测试服',
      serverHost: '10.0.0.11',
      deployRoot: '/data/web',
      uploadStrategy: 'cleanReplace',
      cleanupConfirmedFingerprint: 'fp-confirmed-v1',
      visitUrl: 'https://test.example.com/demo',
      currentVersion: {
        recordId: 88,
        commitSha: localHeadSha,
        commitMessage: 'second local commit',
        finishedAt: '2026-11-24T10:00:00.000Z',
        verifyStatus: 'passed',
      },
    },
    {
      id: 12,
      projectId: 101,
      projectName: 'demo-web',
      projectPath: 'team/demo-web',
      repositoryUrl: 'https://git.example.com/team/demo-web.git',
      projectType: 'frontend',
      envName: '生产环境',
      defaultBranch: 'main',
      serverId: 2,
      serverName: '生产服',
      serverHost: '10.0.0.12',
      deployRoot: '/data/prod-web',
      uploadStrategy: 'overlayKeepAssets',
      visitUrl: 'https://prod.example.com/demo',
      currentVersion: {
        recordId: 91,
        commitSha: localHeadSha,
        commitMessage: 'prod release',
        finishedAt: '2026-11-24T09:00:00.000Z',
        verifyStatus: 'passed',
      },
    },
    {
      id: 99,
      projectId: 202,
      projectName: 'other-web',
      projectPath: 'team/other-web',
      repositoryUrl: 'https://git.example.com/team/other-web.git',
      projectType: 'frontend',
      envName: '测试',
      defaultBranch: 'dev',
      serverId: 1,
      serverName: '测试服',
      serverHost: '10.0.0.11',
      deployRoot: '/data/other',
      uploadStrategy: 'overlayKeepAssets',
      currentVersion: null,
    },
  ];

  const failedRecord90 = {
    id: 90,
    targetId: 11,
    projectName: 'demo-web',
    envName: '测试',
    branch: 'dev',
    action: 'deploy',
    status: 'failed',
    commitSha: localHeadSha,
    commitMessage: 'broken build',
    operator: 'mcp:cursor',
    startedAt: '2026-11-24T10:10:00.000Z',
    finishedAt: '2026-11-24T10:11:30.000Z',
    isCurrentVersion: false,
    canRollback: false,
    errorSummary: {
      stage: 'build',
      category: 'TypeScript 类型错误',
      title: 'TS2322: Type string is not assignable to type number',
    },
    logs: [
      { timestamp: '2026-11-24T10:10:05.000Z', level: 'info', stage: 'clone', message: 'cloning https://oauth2:super-secret-pat@git.example.com/team/demo-web.git' },
      { timestamp: '2026-11-24T10:10:30.000Z', level: 'warn', stage: 'install', message: 'Authorization: Bearer leaked-bearer-token' },
      { timestamp: '2026-11-24T10:11:10.000Z', level: 'error', stage: 'build', source: 'tool', message: 'src/views/Home.vue(12,5): error TS2322: Type \'string\' is not assignable to type \'number\'.' },
      { timestamp: '2026-11-24T10:11:20.000Z', level: 'error', stage: 'build', message: '命令退出码 2 (Private-Token: glpat-secret-xyz)' },
    ],
  };

  const mockServer = http.createServer(async (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    if (request.method === 'GET' && url.pathname.startsWith('/api/v4/projects/101/repository/branches/')) {
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ name: 'dev', commit: { id: remoteBranchHeadSha, title: 'remote head commit' } }));
      return;
    }
    response.setHeader('Content-Type', 'application/json');
    if (request.method === 'GET' && url.pathname === '/deploy-api/v2/targets') {
      response.end(JSON.stringify({ success: true, data: targets }));
      return;
    }
    if (request.method === 'GET' && url.pathname === '/deploy-api/v2/environments') {
      response.end(JSON.stringify({
        success: true,
        data: [
          {
            id: 1,
            name: '测试',
            gatewayPublicUrl: 'https://gw-test.example.com',
            nacosServerAddr: '10.0.0.20:8848',
            nacosNamespace: 'test',
            nacosGroup: 'DEFAULT_GROUP',
            status: 'online',
            hasCredential: true,
            password: 'must-not-leak-password',
            token: 'must-not-leak-token',
          },
        ],
      }));
      return;
    }
    if (request.method === 'GET' && url.pathname === '/deploy-api/v2/targets/11/deploy-progress') {
      response.end(JSON.stringify({
        success: true,
        data: uiDeployRunning
          ? {
              taskId: 'ui-task-1',
              targetId: 11,
              action: 'deploy',
              operator: '张三',
              startedAt: '2026-11-24T10:05:00.000Z',
              currentStage: 'build',
              percent: 52,
              stageMessage: '构建产物',
              running: true,
              events: [
                { type: 'stage', stage: 'clone', percent: 15, message: '拉取代码', timestamp: '2026-11-24T10:05:05.000Z' },
                { type: 'stage', stage: 'build', percent: 52, message: '构建产物', detail: 'pnpm build', timestamp: '2026-11-24T10:05:30.000Z' },
                { type: 'log', level: 'info', stage: 'build', message: 'vite build running', timestamp: '2026-11-24T10:05:31.000Z' },
              ],
            }
          : { targetId: 11, running: false, currentStage: '', percent: 0, events: [] },
      }));
      return;
    }
    if (request.method === 'GET' && url.pathname === '/deploy-api/v2/targets/11/cleanup-preview') {
      response.end(JSON.stringify({ success: true, data: cleanupPreviewState }));
      return;
    }
    if (request.method === 'GET' && url.pathname === '/deploy-api/v2/records') {
      const targetId = Number(url.searchParams.get('targetId') || 0);
      if (targetId === 11) {
        response.end(JSON.stringify({
          success: true,
          data: {
            total: 3,
            items: [
              {
                id: 88,
                targetId: 11,
                projectName: 'demo-web',
                envName: '测试',
                branch: 'dev',
                action: 'deploy',
                status: 'success',
                commitSha: record88CommitSha,
                commitMessage: 'second local commit',
                commitAuthor: 'Ryan',
                operator: 'Ryan',
                startedAt: '2026-11-24T09:58:00.000Z',
                finishedAt: '2026-11-24T10:00:00.000Z',
                isCurrentVersion: true,
                canRollback: true,
                backupRecordId: 80,
                verifyStatus: 'passed',
              },
              {
                id: 80,
                targetId: 11,
                projectName: 'demo-web',
                envName: '测试',
                branch: 'dev',
                action: 'deploy',
                status: 'success',
                commitSha: firstCommitSha,
                commitMessage: 'initial commit',
                commitAuthor: 'Ryan',
                operator: 'Ryan',
                startedAt: '2026-11-24T08:00:00.000Z',
                finishedAt: '2026-11-24T08:02:00.000Z',
                isCurrentVersion: false,
                canRollback: false,
                backupRecordId: 0,
              },
              failedRecord90,
            ],
          },
        }));
        return;
      }
      response.end(JSON.stringify({ success: true, data: { total: 0, items: [] } }));
      return;
    }
    if (request.method === 'GET' && url.pathname === '/deploy-api/v2/records/90') {
      response.end(JSON.stringify({ success: true, data: failedRecord90 }));
      return;
    }
    if (request.method === 'GET' && url.pathname === '/deploy-api/v2/records/999') {
      response.end(JSON.stringify({ success: true, data: { id: 999, targetId: 99, projectName: 'other-web', status: 'failed', logs: [] } }));
      return;
    }
    if (request.method === 'GET' && url.pathname === '/deploy-api/v2/records/88') {
      response.end(JSON.stringify({
        success: true,
        data: {
          id: 88,
          targetId: 11,
          projectName: 'demo-web',
          branch: 'dev',
          action: 'deploy',
          status: 'success',
          commitSha: record88CommitSha,
          commitMessage: 'second local commit',
          isCurrentVersion: true,
          canRollback: true,
          backupRecordId: 80,
        },
      }));
      return;
    }
    if (request.method === 'GET' && url.pathname === '/deploy-api/v2/records/80') {
      response.end(JSON.stringify({
        success: true,
        data: {
          id: 80,
          targetId: 11,
          projectName: 'demo-web',
          branch: 'dev',
          action: 'deploy',
          status: 'success',
          commitSha: firstCommitSha,
          commitMessage: 'initial commit',
          isCurrentVersion: false,
          canRollback: false,
        },
      }));
      return;
    }
    if (request.method === 'GET' && url.pathname === '/deploy-api/v2/records/91') {
      response.end(JSON.stringify({
        success: true,
        data: {
          id: 91,
          targetId: 12,
          projectName: 'demo-web',
          branch: 'main',
          action: 'deploy',
          status: 'success',
          commitSha: localHeadSha,
          commitMessage: 'prod release',
          isCurrentVersion: true,
          canRollback: true,
          backupRecordId: 80,
        },
      }));
      return;
    }
    if (request.method === 'POST' && url.pathname === '/deploy-api/v2/targets/11/deploy') {
      lastDeployRequestBody = await readJsonBody(request);
      assert.equal(lastDeployRequestBody.cleanReplaceConfirmed, undefined);
      assert.equal(lastDeployRequestBody.confirmedFingerprint, undefined);
      if (deployStreamMode === 'commit_mismatch') {
        response.setHeader('Content-Type', 'application/x-ndjson');
        response.write(`${JSON.stringify({ type: 'stage', stage: 'clone', percent: 15, message: '拉取代码' })}\n`);
        response.write(`${JSON.stringify({ type: 'error', stage: 'clone', code: 'commit_mismatch', recordId: 90, message: '远程分支 HEAD 与期望 Commit 不一致' })}\n`);
        response.end();
        return;
      }
      response.setHeader('Content-Type', 'application/x-ndjson');
      response.write(`${JSON.stringify({ type: 'stage', stage: 'clone', percent: 15, message: '拉取代码' })}\n`);
      response.write(`${JSON.stringify({ type: 'stage', stage: 'install', percent: 30, message: '下载依赖' })}\n`);
      response.write(`${JSON.stringify({ type: 'stage', stage: 'build', percent: 50, message: '构建产物' })}\n`);
      response.write(`${JSON.stringify({ type: 'stage', stage: 'upload', percent: 75, message: '上传产物' })}\n`);
      response.write(`${JSON.stringify({ type: 'stage', stage: 'verify', percent: 95, message: '发布后验证' })}\n`);
      response.write(`${JSON.stringify({
        type: 'result',
        data: {
          id: 92,
          recordId: 92,
          status: 'success',
          commitSha: lastDeployRequestBody.expectedCommitSha || firstCommitSha,
          visitUrl: 'https://test.example.com/demo',
          verifyStatus: 'passed',
          verifyResult: { status: 'passed', summary: 'HTTP 200 正常' },
        },
      })}\n`);
      response.end();
      return;
    }
    if (request.method === 'POST' && url.pathname === '/deploy-api/v2/records/88/rollback') {
      response.end(JSON.stringify({ success: true, data: { id: 93, recordId: 93, action: 'rollback', status: 'success', commitSha: firstCommitSha } }));
      return;
    }
    if (request.method === 'POST' && url.pathname === '/deploy-api/v2/records/91/rollback') {
      response.end(JSON.stringify({ success: true, data: { id: 94, recordId: 94, action: 'rollback', status: 'success', commitSha: firstCommitSha } }));
      return;
    }
    response.statusCode = 404;
    response.end(JSON.stringify({ success: false, error: `未模拟 ${request.method} ${url.pathname}` }));
  });

  await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
  const port = mockServer.address().port;
  const previousAllowedGitlabHosts = process.env.YUYAN_ALLOWED_GITLAB_HOSTS;
  process.env.YUYAN_ALLOWED_GITLAB_HOSTS = `http://127.0.0.1:${port}`;

  try {
    runtime.updateAgentRuntimeSettings({
      centralApiBase: `http://127.0.0.1:${port}`,
      centralAccessToken: 'central-access-token',
      centralAccessExpiresAt: new Date(Date.now() + 60_000).toISOString(),
      gitlabHost: `http://127.0.0.1:${port}`,
      gitlabToken: 'runtime-only-token',
      accountId: 'gitlab:test:65',
      deviceId: '22222222-2222-4222-8222-222222222222',
      teamId: 'team-65',
      role: 'viewer',
      forcedApprovalTools: [],
      accountApprovalPolicyReady: true,
    });
    store.updateAgentApprovalPolicy({ autoApproveGrantedProjects: true });

    const workspace = await workspaceService.inspectAgentWorkspace(repoDir);
    store.upsertProjectGrant({ client: 'cursor', workspacePath: workspace.workspacePath, remoteUrl: workspace.remoteUrl });

    // 1. 未授权项目访问新工具返回 authorizationRequired，不泄露数据
    const ungrantedStatus = await commands.executeAgentTool('yuyan_get_deploy_status', 'cursor', { workspacePath: ungrantedRepoDir, targetId: 99 });
    assert.equal(ungrantedStatus.authorizationRequired, true);

    // 2. 跨项目目标/记录一律拒绝
    await assert.rejects(
      () => commands.executeAgentTool('yuyan_get_deploy_status', 'cursor', { workspacePath: repoDir, targetId: 99 }),
      (error) => error.code === 'target_workspace_mismatch'
    );
    await assert.rejects(
      () => commands.executeAgentTool('yuyan_get_deploy_record', 'cursor', { workspacePath: repoDir, recordId: 999 }),
      (error) => error.code === 'target_workspace_mismatch'
    );
    await assert.rejects(
      () => commands.executeAgentTool('yuyan_list_target_versions', 'cursor', { workspacePath: repoDir, targetId: 99 }),
      (error) => error.code === 'target_workspace_mismatch'
    );

    // 3. viewer 可调用全部新只读工具与 preflight，但发布与回滚返回 forbidden_role
    const envList = await commands.executeAgentTool('yuyan_list_deploy_environments', 'cursor', { workspacePath: repoDir });
    assert.equal(envList.items.length, 1);
    assert.equal(envList.items[0].name, '测试');
    assert.equal(envList.items[0].gatewayPublicUrl, 'https://gw-test.example.com');
    assert.equal(envList.items[0].password, undefined);
    assert.equal(envList.items[0].token, undefined);

    const testTargets = await commands.executeAgentTool('yuyan_list_deploy_targets', 'cursor', { workspacePath: repoDir, envName: '测试' });
    assert.equal(testTargets.items.length, 1);
    assert.equal(testTargets.items[0].id, 11);
    assert.equal(testTargets.items[0].currentVersion.recordId, 88);
    assert.equal(testTargets.items[0].currentVersion.verifyStatus, 'passed');

    // 界面正在发布时，yuyan_get_deploy_status 可见阶段和操作人
    uiDeployRunning = true;
    const runningStatus = await commands.executeAgentTool('yuyan_get_deploy_status', 'cursor', { workspacePath: repoDir, targetId: 11 });
    assert.equal(runningStatus.running, true);
    assert.equal(runningStatus.activeTask.stage, 'build');
    assert.equal(runningStatus.activeTask.percent, 52);
    assert.equal(runningStatus.activeTask.operator, '张三');

    // viewer 预检：role=false, target_idle=false, commit_pushed=false (1 unpushed), cleanup_gate=false (指纹已变)
    const blockedPreflight = await commands.executeAgentTool('yuyan_preflight_deploy_target', 'cursor', { workspacePath: repoDir, targetId: 11, branch: 'dev' });
    assert.equal(blockedPreflight.canDeploy, false);
    assert.equal(blockedPreflight.unpushedCount, 1);
    assert.equal(blockedPreflight.remoteCommitSha, firstCommitSha);
    const byKey = Object.fromEntries(blockedPreflight.checks.map((item) => [item.key, item]));
    assert.equal(byKey.role.passed, false);
    assert.equal(byKey.target_idle.passed, false);
    assert.match(byKey.target_idle.message, /张三/);
    assert.equal(byKey.commit_pushed.passed, false);
    assert.match(byKey.commit_pushed.message, /本地有 1 个提交未推送/);
    assert.equal(byKey.cleanup_gate.passed, false);
    assert.match(byKey.cleanup_gate.message, /请先在雨燕界面确认发布一次/);
    assert.match(byKey.cleanup_gate.details.uiDeepLink, /#\/deploy\?/);

    // 失败日志与诊断读取 + 凭据脱敏 + tool_read HMAC 审计
    const recordDetail = await commands.executeAgentTool('yuyan_get_deploy_record', 'cursor', {
      workspacePath: repoDir,
      recordId: 90,
      logLevel: 'error',
      stage: 'build',
      tailLines: 50,
    });
    assert.equal(recordDetail.returnedLines, 2);
    assert.equal(recordDetail.errorSummary.category, 'TypeScript 类型错误');
    assert.ok(recordDetail.diagnosis);
    assert.equal(recordDetail.canRollback, false);
    const serializedRecord = JSON.stringify(recordDetail);
    assert.doesNotMatch(serializedRecord, /super-secret-pat|leaked-bearer-token|glpat-secret-xyz/);
    assert.equal(recordDetail.logs[1].message, '命令退出码 2 (Private-Token: ***)');

    const readAudit = store.listAgentAudit({ limit: 20 }).items.find((item) => item.action === 'tool_read');
    assert.ok(readAudit, 'yuyan_get_deploy_record 必须写入 tool_read 审计');
    assert.equal(readAudit.recordId, 90);
    assert.equal(readAudit.returnedLines, 2);
    assert.equal(readAudit.logs, undefined);
    assert.equal(store.verifyAgentAuditChain().valid, true);

    // 版本列表
    const versions = await commands.executeAgentTool('yuyan_list_target_versions', 'cursor', { workspacePath: repoDir, targetId: 11, limit: 10 });
    assert.equal(versions.currentVersion.recordId, 88);
    assert.equal(versions.canRollback, true);
    assert.equal(versions.rollbackTarget.rollbackRecordId, 88);
    assert.equal(versions.rollbackTarget.restoreToRecordId, 80);
    assert.equal(versions.rollbackTarget.commitSha, firstCommitSha);

    // viewer 调用发布与回滚被拒绝
    await assert.rejects(
      () => commands.executeAgentTool('yuyan_deploy_target', 'cursor', { workspacePath: repoDir, targetId: 11, idempotencyKey: 'viewer-deploy-01' }),
      (error) => error.code === 'forbidden_role'
    );
    await assert.rejects(
      () => commands.executeAgentTool('yuyan_rollback_deployment', 'cursor', { workspacePath: repoDir, recordId: 88, expectedCurrentCommitSha: localHeadSha, idempotencyKey: 'viewer-rollback-01' }),
      (error) => error.code === 'forbidden_role'
    );

    // 4. 切换 operator 角色；恢复空闲 + 清理指纹匹配 + 远程提交同步
    runtime.updateAgentRuntimeSettings({ role: 'operator' });
    uiDeployRunning = false;
    cleanupPreviewState = { ...cleanupPreviewState, scopeFingerprint: 'fp-confirmed-v1', matchesConfirmed: true };
    remoteBranchHeadSha = localHeadSha;

    const cleanPreflight = await commands.executeAgentTool('yuyan_preflight_deploy_target', 'cursor', { workspacePath: repoDir, targetId: 11, branch: 'dev' });
    assert.equal(cleanPreflight.canDeploy, true);
    const cleanByKey = Object.fromEntries(cleanPreflight.checks.map((item) => [item.key, item]));
    assert.equal(cleanByKey.role.passed, true);
    assert.equal(cleanByKey.target_idle.passed, true);
    assert.equal(cleanByKey.commit_pushed.passed, true);
    assert.equal(cleanByKey.cleanup_gate.passed, true);

    // 5. 流式发布：yuyan_get_operation 可看到 clone/install/build/upload/verify 阶段与发布后验证回执
    deployStreamMode = 'success';
    const deployOp = await commands.executeAgentTool('yuyan_deploy_target', 'cursor', {
      workspacePath: repoDir,
      targetId: 11,
      branch: 'dev',
      expectedCommitSha: firstCommitSha,
      idempotencyKey: 'stream-deploy-0001',
    });
    const deployedOp = await waitForOperation(store.getAgentOperation, deployOp.id);
    assert.equal(deployedOp.status, 'succeeded', JSON.stringify(deployedOp.error));
    assert.equal(lastDeployRequestBody.expectedCommitSha, firstCommitSha);
    const seenStages = new Set((deployedOp.logs || []).map((item) => item.stage));
    for (const expectedStage of ['clone', 'install', 'build', 'upload', 'verify']) {
      assert.ok(seenStages.has(expectedStage), `operation 日志应包含阶段 ${expectedStage}`);
    }
    assert.ok(deployedOp.result.executionReport.verification.some((line) => line.includes('发布后验证：passed')));
    assert.equal(deployedOp.result.executionReport.recordId, 92);

    // 6. 强行发布时中央 clone 后报 commit_mismatch 且保留失败 recordId
    deployStreamMode = 'commit_mismatch';
    const mismatchOp = await commands.executeAgentTool('yuyan_deploy_target', 'cursor', {
      workspacePath: repoDir,
      targetId: 11,
      branch: 'dev',
      idempotencyKey: 'mismatch-deploy-0001',
    });
    const failedOp = await waitForOperation(store.getAgentOperation, mismatchOp.id);
    assert.equal(failedOp.status, 'failed');
    assert.equal(failedOp.error.code, 'commit_mismatch');
    assert.equal(failedOp.error.details.recordId, 90);
    assert.equal(failedOp.result.recordId, 90);
    assert.equal(failedOp.result.executionReport.status, 'failed');
    assert.match(failedOp.result.executionReport.summary, /^发布部署目标 11 失败：/);
    assert.equal(failedOp.result.executionReport.recordId, 90);
    assert.equal(failedOp.result.executionReport.error.code, 'commit_mismatch');

    // 7. 回滚保护：canRollback=false 创建即拒绝；expectedCurrentCommitSha 不匹配创建即拒绝
    await assert.rejects(
      () => commands.executeAgentTool('yuyan_rollback_deployment', 'cursor', {
        workspacePath: repoDir,
        recordId: 90,
        expectedCurrentCommitSha: localHeadSha,
        idempotencyKey: 'rollback-unavailable-01',
      }),
      (error) => error.code === 'rollback_unavailable'
    );
    await assert.rejects(
      () => commands.executeAgentTool('yuyan_rollback_deployment', 'cursor', {
        workspacePath: repoDir,
        recordId: 88,
        expectedCurrentCommitSha: '0000000000000000',
        idempotencyKey: 'rollback-mismatch-01',
      }),
      (error) => error.code === 'rollback_target_changed'
    );

    // 8. 非生产环境回滚走授权自动执行策略，审批摘要含前后版本，审计含 expectedCurrentCommitSha 与 reason
    const testRollbackOp = await commands.executeAgentTool('yuyan_rollback_deployment', 'cursor', {
      workspacePath: repoDir,
      recordId: 88,
      expectedCurrentCommitSha: localHeadSha,
      reason: '测试环境验证不通过',
      idempotencyKey: 'rollback-test-env-01',
    });
    assert.equal(testRollbackOp.approvedBy, 'policy:trusted-project');
    assert.match(testRollbackOp.approvalSummary.title, /从 #88.*回滚到 #80/);
    assert.equal(testRollbackOp.approvalSummary.productionApprovalRequired, false);
    assert.equal(testRollbackOp.approvalSummary.fromVersion.commitSha, localHeadSha);
    assert.equal(testRollbackOp.approvalSummary.toVersion.commitSha, firstCommitSha);
    const doneTestRollback = await waitForOperation(store.getAgentOperation, testRollbackOp.id);
    assert.equal(doneTestRollback.status, 'succeeded', JSON.stringify(doneTestRollback.error));

    const rollbackAudit = store.listAgentAudit({ limit: 30 }).items.find(
      (item) => item.action === 'operation_requested' && item.toolName === 'yuyan_rollback_deployment'
    );
    assert.equal(rollbackAudit.expectedCurrentCommitSha, localHeadSha);
    assert.equal(rollbackAudit.reason, '测试环境验证不通过');
    assert.equal(rollbackAudit.sourceRecordId, 88);
    assert.equal(rollbackAudit.restoreToRecordId, 80);

    // 9. 生产环境回滚即使开启自动执行也必须人工审批（pending_approval）
    const prodRollbackOp = await commands.executeAgentTool('yuyan_rollback_deployment', 'cursor', {
      workspacePath: repoDir,
      recordId: 91,
      expectedCurrentCommitSha: localHeadSha,
      reason: '生产异常回退',
      idempotencyKey: 'rollback-prod-env-01',
    });
    assert.equal(prodRollbackOp.status, 'pending_approval');
    assert.equal(prodRollbackOp.approvalSummary.productionApprovalRequired, true);
    assert.match(prodRollbackOp.approvalSummary.title, /从 #91.*回滚到 #80/);
    commands.approveAgentOperation(prodRollbackOp.id, 'prod-approver');
    const doneProdRollback = await waitForOperation(store.getAgentOperation, prodRollbackOp.id);
    assert.equal(doneProdRollback.status, 'succeeded', JSON.stringify(doneProdRollback.error));

    // 10. TOCTOU 复核：等待审批期间线上 Commit 变化，批准后执行中止报 rollback_target_changed
    store.updateAgentApprovalPolicy({ autoApproveGrantedProjects: false });
    const toctouOp = await commands.executeAgentTool('yuyan_rollback_deployment', 'cursor', {
      workspacePath: repoDir,
      recordId: 88,
      expectedCurrentCommitSha: localHeadSha,
      idempotencyKey: 'rollback-toctou-01',
    });
    assert.equal(toctouOp.status, 'pending_approval');
    record88CommitSha = 'deadbeef1234567890abcdef1234567890abcdef';
    commands.approveAgentOperation(toctouOp.id, 'test-approver');
    const failedToctou = await waitForOperation(store.getAgentOperation, toctouOp.id);
    assert.equal(failedToctou.status, 'failed');
    assert.equal(failedToctou.error.code, 'rollback_target_changed');

    // 最终校验整个本机 HMAC 审计链完好无损
    assert.equal(store.verifyAgentAuditChain().valid, true);
  } finally {
    if (previousAllowedGitlabHosts === undefined) delete process.env.YUYAN_ALLOWED_GITLAB_HOSTS;
    else process.env.YUYAN_ALLOWED_GITLAB_HOSTS = previousAllowedGitlabHosts;
    mockServer.closeAllConnections?.();
    await new Promise((resolve) => mockServer.close(resolve));
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('deploy-store 与 deploy-service：listTargets 附带 currentVersion，expectedCommitSha 不匹配报 commit_mismatch 且不进入构建', async () => {
  try {
    const server = await deployStore.createServer({
      name: 'srv-65',
      host: '127.0.0.1',
      port: 22,
      username: 'root',
      authType: 'password',
      password: 'secret',
      defaultDeployRoot: '/data/web',
      defaultNginxConfPath: '/etc/nginx/conf.d',
    });
    const nginxInstance = await deployStore.createNginxInstance(server.id, {
      name: 'srv-65-nginx',
      instanceType: 'external',
      defaultDeployRoot: '/data/web',
      defaultNginxConfPath: '/etc/nginx/conf.d',
      nginxTestCommand: 'nginx -t',
      nginxReloadCommand: 'nginx -s reload',
    });
    const target = await deployStore.createTarget({
      projectId: 6501,
      projectName: 'commit-lock-web',
      projectPath: 'team/commit-lock-web',
      repositoryUrl: 'https://git.example.com/team/commit-lock-web.git',
      defaultBranch: 'dev',
      envName: '测试',
      serverId: server.id,
      nginxInstanceId: nginxInstance.id,
      deployRoot: '/data/web/commit-lock-web',
      installCommand: 'pnpm install',
      buildCommand: 'pnpm build',
      artifactDir: 'dist',
      uploadStrategy: 'overlayKeepAssets',
    });
    const rec = await deployStore.createRecord({
      targetId: target.id,
      projectId: target.projectId,
      projectName: target.projectName,
      envName: '测试',
      branch: 'dev',
      commitSha: 'aaaa1111bbbb2222cccc3333dddd4444eeee5555',
      commitMessage: 'ok release',
      status: 'success',
      operator: 'Ryan',
      logs: [],
    });

    const targetsWithVersion = await deployStore.listTargets({ envName: '测试', includeCurrentVersion: true });
    const found = targetsWithVersion.find((item) => Number(item.id) === Number(target.id));
    assert.ok(found);
    assert.equal(found.currentVersion.recordId, rec.id);
    assert.equal(found.currentVersion.commitSha, 'aaaa1111bbbb2222cccc3333dddd4444eeee5555');

    // 验证 deployTargetInLease 在 expectedCommitSha 不匹配时立即以 commit_mismatch 失败且不进入后续构建
    testHooks.__setTestHooks({
      skipBuild: true,
      commitSha: 'bbbb2222cccc3333dddd4444eeee5555ffff6666',
      withSsh: async (_srv, fn) => fn({
        exec: (_cmd, cb) => {
          const stream = new PassThrough();
          stream.stderr = new PassThrough();
          cb(null, stream);
          setImmediate(() => {
            stream.write('ok\n');
            stream.end();
            stream.stderr.end();
            stream.emit('close', 0);
          });
        },
      }),
    });

    const emittedStages = [];
    const emittedErrors = [];
    await assert.rejects(
      () => deployService.deployTarget(
        target.id,
        {
          branch: 'dev',
          operator: 'mcp:cursor',
          expectedCommitSha: '9999999999999999999999999999999999999999',
        },
        {
          stage: (key) => emittedStages.push(key),
          log: () => {},
          result: () => {},
          error: (message, stage, extra) => emittedErrors.push({ message, stage, extra }),
        }
      ),
      (error) => {
        assert.equal(error.code, 'commit_mismatch');
        assert.equal(error.statusCode, 409);
        assert.ok(error.deployRecord?.id > 0, '失败异常必须附带 deployRecord');
        return true;
      }
    );
    assert.equal(emittedStages.includes('build'), false, 'commit_mismatch 后不得进入 build 阶段');
    assert.equal(emittedStages.includes('upload'), false, 'commit_mismatch 后不得进入 upload 阶段');
    assert.equal(emittedErrors[0]?.extra?.code, 'commit_mismatch');
    assert.ok(emittedErrors[0]?.extra?.recordId > 0);
  } finally {
    testHooks.__resetTestHooks();
  }
});
