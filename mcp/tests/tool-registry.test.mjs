import assert from 'node:assert/strict';
import test from 'node:test';
import { YUYAN_TOOL_DEFINITIONS, createToolResult } from '../dist/tool-registry.js';
import { getRuntimeDescriptorCandidates } from '../dist/runtime-client.js';
import { encodeToon } from '../dist/toon.js';

test('一期 MCP 工具集完整且工具名唯一', () => {
  const names = YUYAN_TOOL_DEFINITIONS.map((item) => item.name);
  assert.equal(names.length, 20);
  assert.equal(new Set(names).size, names.length);
  for (const requiredName of [
    'yuyan_inspect_workspace',
    'yuyan_plan_project_config',
    'yuyan_apply_project_config',
    'yuyan_deploy_target',
    'yuyan_delete_deploy_target',
    'yuyan_delete_deploy_server',
    'yuyan_get_operation',
  ]) {
    assert.ok(names.includes(requiredName));
  }
});

test('输入 Schema 严格拒绝未知字段并强制写操作幂等键', () => {
  const inspect = YUYAN_TOOL_DEFINITIONS.find((item) => item.name === 'yuyan_inspect_workspace');
  assert.equal(inspect.schema.safeParse({ workspacePath: '/tmp/demo' }).success, true);
  assert.equal(inspect.schema.safeParse({ workspacePath: '/tmp/demo', token: 'forbidden' }).success, false);

  const deploy = YUYAN_TOOL_DEFINITIONS.find((item) => item.name === 'yuyan_deploy_target');
  assert.equal(deploy.schema.safeParse({ workspacePath: '/tmp/demo', targetId: 1 }).success, false);
  assert.equal(deploy.schema.safeParse({ workspacePath: '/tmp/demo', targetId: 1, idempotencyKey: 'deploy-0001' }).success, true);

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
    'yuyan_search_projects',
    'yuyan_list_deploy_servers',
    'yuyan_list_deploy_targets',
    'yuyan_get_deploy_history',
  ];
  for (const toolName of listTools) {
    const def = YUYAN_TOOL_DEFINITIONS.find((item) => item.name === toolName);
    assert.ok(def, `缺少工具 ${toolName}`);
    const baseArgs = toolName === 'yuyan_search_projects' ? {} : { workspacePath: '/tmp/repo' };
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
