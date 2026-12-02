import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(testDir, '..', '..');

test('stdio 初始化与工具列表可用且 stdout 保持协议纯净', async () => {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(projectRoot, 'mcp', 'dist', 'index.js'), '--client', 'generic'],
    cwd: projectRoot,
    stderr: 'pipe',
  });
  const client = new Client({ name: 'yuyan-mcp-test', version: '1.0.0' });
  try {
    await client.connect(transport);
    const result = await client.listTools();
    assert.equal(result.tools.length, 24);
    assert.ok(result.tools.every((tool) => tool.inputSchema?.type === 'object'));
    assert.ok(result.tools.find((tool) => tool.name === 'yuyan_deploy_target')?.annotations?.destructiveHint === false);
    assert.ok(result.tools.find((tool) => tool.name === 'yuyan_delete_deploy_target')?.annotations?.destructiveHint === true);
    for (const readOnlyName of [
      'yuyan_get_deploy_status',
      'yuyan_get_deploy_record',
      'yuyan_list_target_versions',
      'yuyan_list_deploy_environments',
    ]) {
      const tool = result.tools.find((item) => item.name === readOnlyName);
      assert.ok(tool, `stdio 工具列表缺少 ${readOnlyName}`);
      assert.equal(tool.annotations?.readOnlyHint, true, `${readOnlyName} readOnlyHint 应为 true`);
      assert.equal(tool.annotations?.destructiveHint, false, `${readOnlyName} destructiveHint 应为 false`);
    }

    const prompts = await client.listPrompts();
    assert.ok(prompts.prompts.some((prompt) => prompt.name === 'deploy_and_report'), '必须注册 deploy_and_report Prompt');
    const promptResult = await client.getPrompt({ name: 'deploy_and_report', arguments: { env: '测试' } });
    const promptText = promptResult.messages.map((item) => item.content?.text || '').join('\n');
    assert.match(promptText, /yuyan_inspect_workspace/);
    assert.match(promptText, /yuyan_list_deploy_targets/);
    assert.match(promptText, /yuyan_preflight_deploy_target/);
    assert.match(promptText, /expectedCommitSha/);
    assert.match(promptText, /executionReport\.recordId/);
    assert.match(promptText, /error\.details\.recordId/);
    assert.match(promptText, /yuyan_get_deploy_record/);
    assert.match(promptText, /yuyan_list_target_versions/);
    assert.match(promptText, /严禁自动回滚/);
  } finally {
    await client.close();
  }
});
