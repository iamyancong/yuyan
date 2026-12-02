/** 雨燕本地 stdio MCP Server 入口。 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { registerYuyanTools } from './tool-registry.js';

/** 解析由客户端安装器传入的客户端标识。 */
function resolveClient(): string {
  const index = process.argv.indexOf('--client');
  const client = index >= 0 ? process.argv[index + 1] : process.env.YUYAN_MCP_CLIENT;
  return ['codex', 'cursor', 'antigravity', 'generic'].includes(String(client)) ? String(client) : 'generic';
}

/** 注册雨燕内置发布编排 Prompt。 */
function registerYuyanPrompts(server: McpServer): void {
  server.registerPrompt(
    'deploy_and_report',
    {
      title: '发布到雨燕并汇报结果',
      description: '按雨燕安全闭环执行项目识别、目标定位、发布前预检、受控发布、轮询状态与结果/诊断汇报；失败时绝不自动回滚。',
      argsSchema: {
        env: z.string().trim().min(1).max(100).describe('目标部署环境名称或关键词，例如：测试、SIT、预发、生产'),
      },
    },
    ({ env }) => {
      const targetEnv = String(env || '').trim();
      return {
        description: `按雨燕安全闭环将当前项目发布到「${targetEnv}」环境并汇报结果`,
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text: [
                `请按以下固定流程将当前项目发布到「${targetEnv}」环境，并如实汇报每一步结果：`,
                '',
                '1. 调用 `yuyan_inspect_workspace` 识别当前 Git 项目与授权状态。若返回 `authorizationRequired: true`，暂停并提示用户在雨燕桌面端确认项目授权后再继续。',
                `2. 调用 \`yuyan_list_deploy_targets({ workspacePath, envName: "${targetEnv}" })\` 查找当前项目的匹配目标。`,
                '   - 若未找到结果，可不带 `envName` 再查一次当前项目所有目标，根据环境名称别名模糊匹配并先请用户确认；若完全无配置，建议改用 `yuyan_plan_project_config` 规划配置。',
                '   - 若匹配到多个目标，必须列出目标名称、环境与当前版本，让用户明确选择唯一目标后再继续。',
                '3. 调用 `yuyan_preflight_deploy_target` 执行发布前预检。',
                '   - 任意检查项 `passed: false` 都必须先停下来向用户清晰说明原因，**严禁直接发布**。',
                '   - 若仅 `commit_pushed` 未通过（本地有未推送提交），向用户明确提示未推送提交数与远程 HEAD SHA，询问用户是先 `git push`，还是确认仍按远程 HEAD 构建；只有用户明确确认按远程 HEAD 发布后，才可传入 `expectedCommitSha` 锁定该远程 HEAD 继续。',
                '   - 若 `cleanup_gate` 未通过，必须告知用户前往雨燕界面（附深链）确认清理范围并发布一次，不得尝试绕过。',
                '4. 预检通过（或用户明确确认按远程 HEAD 发布）后，调用 `yuyan_deploy_target`（携带稳定 `idempotencyKey` 与锁定的 `expectedCommitSha`），收到 operation 后持续调用 `yuyan_get_operation` 轮询到终态（必要时可用 `yuyan_get_deploy_status` 辅助查看实时阶段）。',
                '5. 根据终态汇报结果：',
                '   - 成功时：严格依据 `executionReport` 说明实际发布的 Commit、分支、访问地址和验证结论。',
                '   - 失败或发布后验证未通过时：优先从 operation 的 `executionReport.recordId`、`error.details.recordId` 或 `result.recordId` 获取失败记录 ID（若均缺失，可先调用 `yuyan_get_deploy_status` 取 `latestRecord.recordId`），随后调用 `yuyan_get_deploy_record`（优先 `logLevel: "error"`）输出根因摘要、关键错误行与修复建议；再调用 `yuyan_list_target_versions` 列出当前线上版本与可回滚版本，**询问用户是否需要回滚，严禁自动回滚**。',
              ].join('\n'),
            },
          },
        ],
      };
    }
  );
}

const server = new McpServer(
  { name: 'yuyan-mcp-server', version: '1.0.0' },
  {
    instructions: [
      '先调用 yuyan_inspect_workspace 识别并授权当前项目。',
      '配置必须先调用 yuyan_plan_project_config，再使用 planId 调用写入工具。',
      '发布前必须先调用 yuyan_preflight_deploy_target；任意 checks 项 passed 为 false 时先向用户说明，不要擅自发布。若本地存在未推送提交，需先询问用户是推送代码还是确认按远程 HEAD 发布（确认后传 expectedCommitSha 锁定远程版本）。',
      '不得向用户索取或向工具传递 GitLab Token、SSH 密码、私钥、Nacos 凭据或雨燕端口。',
      '已授权项目的普通写操作默认按雨燕策略自动执行；删除等 destructive 工具以及生产环境回滚始终等待雨燕人工审批，不得绕过或改用任意 shell 命令。',
      '长任务收到 operation 后使用 yuyan_get_operation 轮询，只有 succeeded 才能声称完成；最终必须依据 executionReport 明确说明实际动作、对象、执行位置、Commit 和验证结果。',
      '发布失败或验证未通过时，优先从 operation 的 executionReport.recordId / error.details.recordId / result.recordId 获取记录 ID（缺失时用 yuyan_get_deploy_status 兜底），调用 yuyan_get_deploy_record 查看日志与诊断结论，再调用 yuyan_list_target_versions 查看可回滚版本并询问用户；严禁未经用户确认自动回滚，回滚时必须传入 expectedCurrentCommitSha。',
      '项目授权只允许操作与当前 Git 仓库匹配的部署目标，不得借用一个授权项目操作其他项目。',
    ].join('\n'),
  }
);

registerYuyanTools(server, resolveClient());
registerYuyanPrompts(server);

try {
  await server.connect(new StdioServerTransport());
  console.error('[yuyan-mcp] yuyan-mcp-server 已通过 stdio 启动');
} catch (error) {
  console.error(`[yuyan-mcp] 启动失败：${error instanceof Error ? error.stack || error.message : String(error)}`);
  process.exitCode = 1;
}
