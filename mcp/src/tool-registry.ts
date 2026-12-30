/**
 * 雨燕 MCP 工具注册表。
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { callYuyanTool, YuyanGatewayError } from './runtime-client.js';
import { encodeToon } from './toon.js';

const workspacePath = z.string().min(1).describe('当前项目内的任意绝对路径；雨燕会规范化为真实 Git 根目录');
const cursor = z.string().min(1).optional().describe('上一页返回的 nextCursor');
const limit = z.number().int().min(1).max(100).default(20).describe('单页最多返回 100 条');
const responseLength = z.enum(['short', 'medium', 'long']).default('medium').describe('建议的文本响应长度');
const format = z.enum(['json', 'toon']).default('json').describe('文本响应格式：json（默认）或 toon（紧凑表格式，显著节省 Token）');
const idempotencyKey = z.string().min(8).max(128).describe('调用方为本次写操作生成的稳定幂等键，重试时必须复用');
const targetId = z.number().int().positive().describe('雨燕部署目标 ID');

/** MCP 工具定义。 */
export const YUYAN_TOOL_DEFINITIONS = [
  {
    name: 'yuyan_get_status',
    description: '检查雨燕桌面端、Agent Gateway、中央/本地执行上下文、待审批数量和审计链状态。无需项目授权。',
    schema: z.object({}).strict(),
    readOnly: true,
  },
  {
    name: 'yuyan_inspect_workspace',
    description: '识别真实 Git 根目录、远程仓库、项目类型、包管理器、分支、Commit 和现有授权。首次访问会在雨燕中创建项目授权审批。',
    schema: z.object({ workspacePath }).strict(),
    readOnly: true,
  },
  {
    name: 'yuyan_search_projects',
    description: '搜索当前 MCP 客户端已获授权的雨燕项目，不扫描整个磁盘。支持游标分页与 toon 紧凑格式。',
    schema: z.object({ keyword: z.string().max(200).optional(), cursor, limit, responseLength, format }).strict(),
    readOnly: true,
  },
  {
    name: 'yuyan_list_deploy_servers',
    description: '列出雨燕中已配置的部署服务器。只返回脱敏信息和实际配置读取位置，支持 toon 紧凑格式。',
    schema: z.object({ workspacePath, cursor, limit, responseLength, format }).strict(),
    readOnly: true,
  },
  {
    name: 'yuyan_list_deploy_targets',
    description: '列出当前授权项目匹配的部署目标，支持按环境名称筛选，返回脱敏配置、当前线上版本与游标，支持 toon 紧凑格式。',
    schema: z.object({
      workspacePath,
      keyword: z.string().max(200).optional(),
      envName: z.string().max(100).optional().describe('可选，按部署环境名称筛选（如 测试、生产、SIT）'),
      projectType: z.enum(['frontend', 'backend']).optional(),
      cursor,
      limit,
      responseLength,
      format,
    }).strict(),
    readOnly: true,
  },
  {
    name: 'yuyan_list_deploy_environments',
    description: '列出雨燕中已配置的部署环境脱敏信息（环境名称、网关公开地址、Nacos 地址等），绝不返回 Nacos 凭据，支持 toon 紧凑格式。',
    schema: z.object({ workspacePath, cursor, limit, responseLength, format }).strict(),
    readOnly: true,
  },
  {
    name: 'yuyan_get_deploy_history',
    description: '查询脱敏发布历史。不会返回 GitLab Token、SSH 凭据或私钥，支持 toon 紧凑格式。',
    schema: z.object({ workspacePath, targetId: z.number().int().positive().optional(), cursor, limit, responseLength, format }).strict(),
    readOnly: true,
  },
  {
    name: 'yuyan_get_deploy_status',
    description: '查询部署目标的实时发布状态（不分 MCP 或雨燕界面发起）、最近一条发布记录摘要与下一步建议；targetId、recordId、operationId 至少提供一个。',
    schema: z.object({
      workspacePath,
      targetId: targetId.optional().describe('雨燕部署目标 ID（与 recordId、operationId 三选一）'),
      recordId: z.number().int().positive().optional().describe('发布记录 ID（与 targetId、operationId 三选一）'),
      operationId: z.string().uuid().optional().describe('Agent 任务 ID（与 targetId、recordId 三选一）'),
    }).strict(),
    readOnly: true,
  },
  {
    name: 'yuyan_get_deploy_record',
    description: '查询单条发布记录详情、按级别/阶段过滤并脱敏后的日志尾部、errorSummary、共享构建失败诊断与可回滚状态。本次敏感读取会写入本机 HMAC 审计链（不含日志正文）。',
    schema: z.object({
      workspacePath,
      recordId: z.number().int().positive().describe('雨燕发布记录 ID'),
      logLevel: z.enum(['error', 'warn', 'all']).default('all').describe('日志过滤级别：error（仅错误）、warn（告警与错误）或 all（全部，默认）'),
      stage: z.string().max(100).optional().describe('可选，按阶段筛选日志（如 clone、install、build、upload、verify）'),
      tailLines: z.number().int().min(1).max(1000).default(200).describe('返回过滤后日志尾部行数，默认 200，最多 1000'),
      responseLength,
    }).strict(),
    readOnly: true,
  },
  {
    name: 'yuyan_list_target_versions',
    description: '列出当前授权项目指定目标的当前线上版本、可回滚版本及最近 N 条成功发布记录，用于确认回滚前后的 Commit，支持 toon 紧凑格式。',
    schema: z.object({
      workspacePath,
      targetId,
      limit: z.number().int().min(1).max(50).default(10).describe('返回最近成功发布的版本条数，默认 10，最多 50'),
      responseLength,
      format,
    }).strict(),
    readOnly: true,
  },
  {
    name: 'yuyan_plan_project_config',
    description: '解析 package.json、锁文件或 Maven POM，生成部署配置差异和 15 分钟有效的 planId；此工具不写配置。',
    schema: z.object({
      workspacePath,
      projectId: z.number().int().positive().optional(),
      projectName: z.string().min(1).max(120).optional(),
      projectPath: z.string().min(1).max(300).optional(),
      repositoryUrl: z.string().max(500).optional(),
      description: z.string().max(500).optional(),
      branch: z.string().max(200).optional(),
      envName: z.string().max(100).optional(),
      serverId: z.number().int().positive().optional(),
      nginxInstanceId: z.number().int().positive().optional(),
      target: z.object({
        deployRoot: z.string().max(500).optional(),
        nginxConfPath: z.string().max(500).optional(),
        nginxSiteManaged: z.boolean().optional(),
        listenPort: z.number().int().min(1).max(65535).optional(),
        serverName: z.string().max(300).optional(),
        enableNginxTest: z.boolean().optional(),
        enableNginxReload: z.boolean().optional(),
        installCommand: z.string().max(2000).optional(),
        buildCommand: z.string().max(2000).optional(),
        artifactDir: z.string().max(500).optional(),
        visitUrl: z.string().max(500).optional(),
        serverPort: z.number().int().min(1).max(65535).optional(),
        remark: z.string().max(500).optional(),
      }).strict().optional(),
    }).strict(),
    readOnly: true,
  },
  {
    name: 'yuyan_apply_project_config',
    description: '使用短期 planId 应用项目配置。已授权项目默认自动执行；关闭自动执行时等待审批，计划哈希或 Commit 变化会失效。',
    schema: z.object({ workspacePath, planId: z.string().uuid(), idempotencyKey }).strict(),
    readOnly: false,
  },
  {
    name: 'yuyan_create_microapp',
    description: '复用雨燕双轨脚手架创建微应用（默认 YSS UI v1，可选 Keel UI v4），可选纯净骨架与创建 GitLab 仓库并推送。已授权项目按雨燕审批策略执行，凭据只从雨燕读取。',
    schema: z.object({
      workspacePath,
      idempotencyKey,
      templateId: z.enum(['yss-vue3-v1', 'keel-vue3-v4']).default('yss-vue3-v1').describe('模板轨道：yss-vue3-v1（默认存量轨）或 keel-vue3-v4（新一代 Keel UI v4）'),
      appName: z.string().regex(/^[a-z][a-z0-9-]{1,62}$/),
      appNameZh: z.string().min(1).max(100),
      description: z.string().max(500).optional(),
      port: z.number().int().min(1024).max(65535).default(8081),
      activeRule: z.string().max(200).default(''),
      apiBase: z.string().max(200).default('/api'),
      proxyTarget: z.string().max(500).default('http://127.0.0.1:3000'),
      openapiUrl: z.string().max(500).optional(),
      clean: z.boolean().default(false).describe('是否清理示例 Demo 页产出纯净骨架（仅 keel-vue3-v4 支持）'),
      createRepo: z.boolean().default(false),
      namespaceId: z.string().max(100).optional(),
      visibility: z.enum(['private', 'internal', 'public']).default('private'),
    }).strict(),
    readOnly: false,
  },
  {
    name: 'yuyan_preflight_deploy_target',
    description: '发布前检查工作区状态、Commit、远程分支推送一致性（commit_pushed）、#49 清理门禁（cleanup_gate）、目标空闲状态（target_idle）、当前角色（role）与服务器配置，不产生外部副作用。',
    schema: z.object({ workspacePath, targetId, branch: z.string().max(200).optional() }).strict(),
    readOnly: true,
  },
  {
    name: 'yuyan_deploy_target',
    description: '发布当前授权项目的指定目标，支持 expectedCommitSha 锁定构建版本并返回实时进度可查的后台 operation；不接受清理确认参数绕过 #49 门禁。',
    schema: z.object({
      workspacePath,
      targetId,
      branch: z.string().max(200).optional(),
      expectedCommitSha: z.string().regex(/^[0-9a-f]{7,40}$/i).optional().describe('可选，锁定要发布的 Git Commit SHA（7-40 位十六进制）；不传默认锁定本地 HEAD，经用户确认按远程 HEAD 发布时传预检返回的 remoteCommitSha'),
      idempotencyKey,
    }).strict(),
    readOnly: false,
  },
  {
    name: 'yuyan_rollback_deployment',
    description: '回滚当前授权项目的指定发布记录，必须传 expectedCurrentCommitSha 校验当前线上版本以防并发覆盖；生产环境强制人工审批，不开放撤销回滚。',
    schema: z.object({
      workspacePath,
      recordId: z.number().int().positive().describe('当前线上可回滚的发布记录 ID（取自 yuyan_list_target_versions 的 currentVersion.recordId）'),
      expectedCurrentCommitSha: z.string().trim().min(7).max(64).describe('必填，从 yuyan_list_target_versions 获取的当前线上 Commit SHA，不匹配将被拒绝'),
      reason: z.string().trim().max(500).optional().describe('可选，回滚原因说明，写入审批摘要与审计记录'),
      idempotencyKey,
    }).strict(),
    readOnly: false,
  },
  {
    name: 'yuyan_get_service_status',
    description: '查询后端服务受控运行状态、健康信息和实际执行位置。',
    schema: z.object({ workspacePath, targetId }).strict(),
    readOnly: true,
  },
  {
    name: 'yuyan_read_service_logs',
    description: '读取后端服务最近日志，服务端会脱敏凭据；最多返回 1000 行。',
    schema: z.object({ workspacePath, targetId, lines: z.number().int().min(10).max(1000).default(200), responseLength }).strict(),
    readOnly: true,
  },
  {
    name: 'yuyan_control_service',
    description: '申请 start、stop 或 restart 后端服务。仅使用雨燕预配置的受控服务命令，不接受任意 SSH 命令。',
    schema: z.object({ workspacePath, targetId, action: z.enum(['start', 'stop', 'restart']), idempotencyKey }).strict(),
    readOnly: false,
  },
  {
    name: 'yuyan_generate_openapi',
    description: '复用雨燕 JDK 检测、本地构建与缓存生成 OpenAPI，按雨燕审批策略执行。',
    schema: z.object({ workspacePath, targetId, branch: z.string().max(200).optional(), force: z.boolean().default(false), idempotencyKey }).strict(),
    readOnly: false,
  },
  {
    name: 'yuyan_delete_deploy_target',
    description: '删除当前授权项目的雨燕部署目标及其关联历史和产物索引。此高危操作始终需要在雨燕中人工审批，自动执行开关不能绕过。',
    schema: z.object({
      workspacePath,
      targetId,
      expectedProjectName: z.string().trim().min(1).max(120).describe('从目标查询结果原样传回的项目名称，用于防止 ID 指向变化'),
      idempotencyKey,
    }).strict(),
    readOnly: false,
    destructive: true,
  },
  {
    name: 'yuyan_delete_deploy_server',
    description: '删除没有任何部署目标引用的空闲服务器。必须原样传回服务器名称且始终人工审批；不会隐式级联删除目标。',
    schema: z.object({
      workspacePath,
      serverId: z.number().int().positive().describe('雨燕部署服务器 ID'),
      expectedServerName: z.string().trim().min(1).max(120).describe('从服务器查询结果原样传回的名称，用于防止 ID 指向变化'),
      idempotencyKey,
    }).strict(),
    readOnly: false,
    destructive: true,
  },
  {
    name: 'yuyan_get_operation',
    description: '查询审批、排队、执行进度、阶段日志、结果或稳定错误代码。Sidecar 重启后仍可查询。',
    schema: z.object({ operationId: z.string().uuid(), responseLength }).strict(),
    readOnly: true,
  },
  {
    name: 'yuyan_cancel_operation',
    description: '取消待审批、排队中或仍处于可安全停止阶段的任务。不会强行中断已进入不可逆阶段的远程动作。',
    schema: z.object({ operationId: z.string().uuid(), idempotencyKey }).strict(),
    readOnly: false,
  },
] as const;

/** 生成兼容文本与 structuredContent。 */
export function createToolResult(data: unknown, outputFormat: 'json' | 'toon' = 'json') {
  const structuredContent = { ok: true, data };
  const operation = data && typeof data === 'object' ? data as Record<string, unknown> : null;
  const result = operation?.result && typeof operation.result === 'object' ? operation.result as Record<string, unknown> : null;
  const report = result?.executionReport && typeof result.executionReport === 'object'
    ? result.executionReport as Record<string, unknown>
    : null;
  const reportFailed = operation?.status === 'failed' || report?.status === 'failed';
  const text = report?.summary
    ? `${reportFailed ? '雨燕执行失败' : '雨燕执行完成'}：${String(report.summary)}\n执行回执：${JSON.stringify(report, null, 2)}`
    : operation?.status === 'pending_approval'
      ? `雨燕已创建高风险待审批任务 ${String(operation.id || '')}，尚未执行。请等待用户在雨燕中确认。`
      : ['queued', 'running'].includes(String(operation?.status || ''))
        ? `雨燕已${operation?.approvedBy === 'policy:trusted-project' ? '按已授权项目策略自动批准并' : ''}提交后台任务 ${String(operation?.id || '')}，当前状态：${String(operation?.status)}。请用 yuyan_get_operation 轮询到终态后，再向用户说明执行结果。`
        : outputFormat === 'toon'
          ? encodeToon(structuredContent)
          : JSON.stringify(structuredContent, null, 2);
  return {
    content: [{ type: 'text' as const, text }],
    structuredContent,
  };
}

/** 生成可操作的 MCP 错误结果。 */
function createToolError(error: unknown) {
  const source = error instanceof YuyanGatewayError ? error : new YuyanGatewayError({ message: error instanceof Error ? error.message : String(error) });
  const structuredContent = { ok: false, error: { code: source.code, message: source.message, retryable: source.retryable, details: source.details } };
  return {
    isError: true,
    content: [{ type: 'text' as const, text: JSON.stringify(structuredContent, null, 2) }],
    structuredContent,
  };
}

/** 注册全部雨燕 MCP 工具。 */
export function registerYuyanTools(server: McpServer, client: string): void {
  for (const definition of YUYAN_TOOL_DEFINITIONS) {
    server.registerTool(definition.name, {
      title: definition.name,
      description: definition.description,
      inputSchema: definition.schema,
      annotations: {
        readOnlyHint: definition.readOnly,
        destructiveHint: 'destructive' in definition && definition.destructive === true,
        idempotentHint: !definition.readOnly,
        openWorldHint: !definition.readOnly,
      },
    }, async (args: Record<string, unknown>) => {
      try {
        const { format: requestedFormat, ...gatewayArgs } = args;
        const outputFormat = requestedFormat === 'toon' ? 'toon' : 'json';
        return createToolResult(await callYuyanTool(definition.name, client, gatewayArgs), outputFormat);
      } catch (error) {
        return createToolError(error);
      }
    });
  }
}
