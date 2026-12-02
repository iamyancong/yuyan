import assert from 'node:assert/strict';
import test from 'node:test';
import { YUYAN_TOOL_DEFINITIONS, createToolResult } from '../dist/tool-registry.js';
import { getRuntimeDescriptorCandidates } from '../dist/runtime-client.js';
import { encodeToon } from '../dist/toon.js';

test('MCP 工具集完整（24 个）、工具名唯一且只读/破坏性标注正确', () => {
  const names = YUYAN_TOOL_DEFINITIONS.map((item) => item.name);
  assert.equal(names.length, 24);
  assert.equal(new Set(names).size, names.length);
  for (const requiredName of [
    'yuyan_inspect_workspace',
    'yuyan_plan_project_config',
    'yuyan_apply_project_config',
    'yuyan_deploy_target',
    'yuyan_delete_deploy_target',
    'yuyan_delete_deploy_server',
    'yuyan_get_operation',
    'yuyan_get_deploy_status',
    'yuyan_get_deploy_record',
    'yuyan_list_target_versions',
    'yuyan_list_deploy_environments',
  ]) {
    assert.ok(names.includes(requiredName), `缺少工具 ${requiredName}`);
  }
  for (const newReadOnly of [
    'yuyan_get_deploy_status',
    'yuyan_get_deploy_record',
    'yuyan_list_target_versions',
    'yuyan_list_deploy_environments',
  ]) {
    const def = YUYAN_TOOL_DEFINITIONS.find((item) => item.name === newReadOnly);
    assert.equal(def.readOnly, true, `${newReadOnly} 必须标注 readOnly: true`);
    assert.notEqual(def.destructive, true, `${newReadOnly} 不能标注 destructive`);
  }
});

test('输入 Schema 严格拒绝未知字段并强制写操作幂等键与回滚保护字段', () => {
  const inspect = YUYAN_TOOL_DEFINITIONS.find((item) => item.name === 'yuyan_inspect_workspace');
  assert.equal(inspect.schema.safeParse({ workspacePath: '/tmp/demo' }).success, true);
  assert.equal(inspect.schema.safeParse({ workspacePath: '/tmp/demo', token: 'forbidden' }).success, false);

  const deploy = YUYAN_TOOL_DEFINITIONS.find((item) => item.name === 'yuyan_deploy_target');
  assert.equal(deploy.schema.safeParse({ workspacePath: '/tmp/demo', targetId: 1 }).success, false);
  assert.equal(deploy.schema.safeParse({ workspacePath: '/tmp/demo', targetId: 1, idempotencyKey: 'deploy-0001' }).success, true);
  assert.equal(deploy.schema.safeParse({
    workspacePath: '/tmp/demo',
    targetId: 1,
    expectedCommitSha: 'abcdef1234567',
    idempotencyKey: 'deploy-0001',
  }).success, true);
  assert.equal(deploy.schema.safeParse({
    workspacePath: '/tmp/demo',
    targetId: 1,
    expectedCommitSha: 'not-a-sha',
    idempotencyKey: 'deploy-0001',
  }).success, false);

  const rollback = YUYAN_TOOL_DEFINITIONS.find((item) => item.name === 'yuyan_rollback_deployment');
  assert.equal(rollback.schema.safeParse({ workspacePath: '/tmp/demo', recordId: 88, idempotencyKey: 'rollback-0001' }).success, false);
  assert.equal(rollback.schema.safeParse({
    workspacePath: '/tmp/demo',
    recordId: 88,
    expectedCurrentCommitSha: 'abcdef1234567',
    reason: '验证不通过回滚',
    idempotencyKey: 'rollback-0001',
  }).success, true);
  assert.equal(rollback.schema.safeParse({
    workspacePath: '/tmp/demo',
    recordId: 88,
    expectedCurrentCommitSha: 'abcdef1234567',
    idempotencyKey: 'rollback-0001',
    extra: true,
  }).success, false);

  const targets = YUYAN_TOOL_DEFINITIONS.find((item) => item.name === 'yuyan_list_deploy_targets');
  assert.equal(targets.schema.safeParse({ workspacePath: '/tmp/demo', envName: '测试' }).success, true);
  assert.equal(targets.schema.safeParse({ workspacePath: '/tmp/demo', envName: '测试', extra: 1 }).success, false);

  const deployStatus = YUYAN_TOOL_DEFINITIONS.find((item) => item.name === 'yuyan_get_deploy_status');
  assert.equal(deployStatus.schema.safeParse({ workspacePath: '/tmp/demo', targetId: 1 }).success, true);
  assert.equal(deployStatus.schema.safeParse({ workspacePath: '/tmp/demo', recordId: 88 }).success, true);
  assert.equal(deployStatus.schema.safeParse({ workspacePath: '/tmp/demo', unknownField: 1 }).success, false);

  const deployRecord = YUYAN_TOOL_DEFINITIONS.find((item) => item.name === 'yuyan_get_deploy_record');
  const parsedRecord = deployRecord.schema.safeParse({ workspacePath: '/tmp/demo', recordId: 88 });
  assert.equal(parsedRecord.success, true);
  assert.equal(parsedRecord.data.logLevel, 'all');
  assert.equal(parsedRecord.data.tailLines, 200);
  assert.equal(deployRecord.schema.safeParse({ workspacePath: '/tmp/demo', recordId: 88, logLevel: 'error', stage: 'build', tailLines: 500 }).success, true);
  assert.equal(deployRecord.schema.safeParse({ workspacePath: '/tmp/demo', recordId: 88, tailLines: 1001 }).success, false);
  assert.equal(deployRecord.schema.safeParse({ workspacePath: '/tmp/demo', recordId: 88, format: 'toon' }).success, false);

  const deleteTarget = YUYAN_TOOL_DEFINITIONS.find((item) => item.name === 'yuyan_delete_deploy_target');
  assert.equal(deleteTarget.schema.safeParse({ workspacePath: '/tmp/demo', targetId: 1, idempotencyKey: 'delete-0001' }).success, false);
  assert.equal(deleteTarget.schema.safeParse({ workspacePath: '/tmp/demo', targetId: 1, expectedProjectName: 'demo', idempotencyKey: 'delete-0001' }).success, true);
});

test('运行时描述文件优先使用显式路径', () => {
  const previous = process.env.YUYAN_RUNTIME_DESCRIPTOR;
  process.env.YUYAN_RUNTIME_DESCRIPTOR = '/tmp/yuyan-agent-runtime-test.json';
  assert.equal(getRuntimeDescriptorCandidates()[0], '/tmp/yuyan-agent-runtime-test.json');
  if (previous === undefined) delete process.env.YUYAN_RUNTIME_DESCRIPTOR;
  else process.env.YUYAN_RUNTIME_DESCRIPTOR = previous;
});

test('yuyan_deploy_target 输入严格拒绝 cleanReplaceConfirmed 与 confirmedFingerprint', () => {
  const deployTool = YUYAN_TOOL_DEFINITIONS.find((item) => item.name === 'yuyan_deploy_target');
  assert.ok(deployTool, 'MCP 工具列表中必须定义 yuyan_deploy_target');
  const validArgs = { workspacePath: '/tmp/repo', targetId: 101, idempotencyKey: 'idemp-001' };
  assert.equal(deployTool.schema.safeParse(validArgs).success, true);
  assert.equal(deployTool.schema.safeParse({ ...validArgs, cleanReplaceConfirmed: true }).success, false);
  assert.equal(deployTool.schema.safeParse({ ...validArgs, confirmedFingerprint: 'hack-fp' }).success, false);
});

test('列表工具支持可选 format: toon，非列表工具依然严格拒绝 format 字段', () => {
  const listTools = [
    { name: 'yuyan_search_projects', baseArgs: {} },
    { name: 'yuyan_list_deploy_servers', baseArgs: { workspacePath: '/tmp/repo' } },
    { name: 'yuyan_list_deploy_targets', baseArgs: { workspacePath: '/tmp/repo' } },
    { name: 'yuyan_list_deploy_environments', baseArgs: { workspacePath: '/tmp/repo' } },
    { name: 'yuyan_list_target_versions', baseArgs: { workspacePath: '/tmp/repo', targetId: 1 } },
    { name: 'yuyan_get_deploy_history', baseArgs: { workspacePath: '/tmp/repo' } },
  ];
  for (const { name: toolName, baseArgs } of listTools) {
    const def = YUYAN_TOOL_DEFINITIONS.find((item) => item.name === toolName);
    assert.ok(def, `缺少工具 ${toolName}`);
    const parsedDefault = def.schema.safeParse(baseArgs);
    assert.equal(parsedDefault.success, true);
    assert.equal(parsedDefault.data.format, 'json');
    const parsedToon = def.schema.safeParse({ ...baseArgs, format: 'toon' });
    assert.equal(parsedToon.success, true);
    assert.equal(parsedToon.data.format, 'toon');
    assert.equal(def.schema.safeParse({ ...baseArgs, format: 'xml' }).success, false);
  }

  const statusTool = YUYAN_TOOL_DEFINITIONS.find((item) => item.name === 'yuyan_get_status');
  assert.equal(statusTool.schema.safeParse({ format: 'toon' }).success, false);
  const deployStatusTool = YUYAN_TOOL_DEFINITIONS.find((item) => item.name === 'yuyan_get_deploy_status');
  assert.equal(deployStatusTool.schema.safeParse({ workspacePath: '/tmp/repo', targetId: 1, format: 'toon' }).success, false);
});

test('createToolResult 在 toon 模式下显著压缩文本并保留 structuredContent 原貌', () => {
  const sample = {
    items: [
      { id: 1, projectName: 'portal-web', envName: 'dev', branch: 'main', status: 'succeeded' },
      { id: 2, projectName: 'asset-web', envName: 'test', branch: 'feat/ai', status: 'succeeded' },
      { id: 3, projectName: 'risk-web', envName: 'staging', branch: 'release/1.2', status: 'failed' },
      { id: 4, projectName: 'fund-api', envName: 'prod', branch: 'main', status: 'succeeded' },
    ],
    nextCursor: null,
  };
  const jsonRes = createToolResult(sample, 'json');
  const toonRes = createToolResult(sample, 'toon');

  assert.deepEqual(toonRes.structuredContent, jsonRes.structuredContent);
  assert.match(toonRes.content[0].text, /items\[4\]\{id,projectName,envName,branch,status\}:/);
  assert.ok(
    toonRes.content[0].text.length < jsonRes.content[0].text.length * 0.65,
    `TOON(${toonRes.content[0].text.length}) 应比 JSON(${jsonRes.content[0].text.length}) 至少节省 35% 字符`
  );
  assert.match(encodeToon(sample), /nextCursor: null/);
});

test('createToolResult 区分成功与失败执行回执文案', () => {
  const failedOp = {
    id: 'op-fail-1',
    status: 'failed',
    result: {
      recordId: 90,
      executionReport: {
        status: 'failed',
        summary: '发布部署目标 11 失败：远程分支 HEAD 与期望 Commit 不一致',
        recordId: 90,
      },
    },
  };
  const failedRes = createToolResult(failedOp);
  assert.match(failedRes.content[0].text, /^雨燕执行失败：/);
  assert.match(failedRes.content[0].text, /"recordId": 90/);
});
