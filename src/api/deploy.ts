import { DeployResultUnconfirmed, reconcileDeployTask } from './deployTaskRecovery';
import { extractApiErrorInfo, normalizeDeployHttpError } from './deployResponsePolicy';
import { CENTRAL_LIST_READ_TIMEOUT_MS, isReadCancelled, isRecoverableReadError, recoverCentralRead } from '@/utils/centralReadRecovery';
import axios from 'axios';
import {
  cancelAgentOperation,
  deployBackendTargetFromDesktop,
  generateOpenApiFromDesktop,
  getLatestDesktopOpenApi,
  readDesktopOpenApi,
} from '@/api/agent';
import { createSseFrameParser } from '@/api/agentStream';
import { buildLocalDeployApiUrl } from '@/api/localDeployUrl';

/** 服务器认证方式 */
export type DeployAuthType = 'password' | 'privateKey';

/** 发布状态 */
export type DeployRecordStatus = 'running' | 'success' | 'failed' | 'stopped';

/** 发布记录操作类型 */
export type DeployRecordAction = 'deploy' | 'promote' | 'rollback' | 'undoRollback';

/** 部署项目来源 */
export type DeployProjectSource = 'ops' | 'gitlab';

/** 静态资源上传策略 */
export type DeployUploadStrategy = 'cleanReplace' | 'overlayKeepAssets';

/** 后端服务角色 */
export type BackendServiceRole = 'application' | 'gateway';

/** 后端进程管理模式 */
export type BackendProcessMode = 'pid' | 'systemd' | 'legacy';

/** 后端服务状态 */
export type BackendServiceStatus = 'online' | 'offline' | 'starting' | 'stopping' | 'deploying' | 'error' | 'unknown';

/** Nginx 实例类型 */
export type NginxInstanceType = 'external' | 'managed';

/** 独立服务器配置 */
export interface DeployServer {
  id: number;
  sortOrder: number;
  name: string;
  host: string;
  port: number;
  username: string;
  authType: DeployAuthType;
  useSudo: boolean;
  defaultDeployRoot: string;
  defaultBackendRoot: string;
  defaultNginxConfPath: string;
  nginxWorkDir: string;
  nginxTestCommand: string;
  nginxReloadCommand: string;
  remark: string;
  hasCredential: boolean;
  createdAt: string;
  updatedAt: string;
  defaultNginxInstanceId: number;
  nginxInstances: NginxInstance[];
  nginxRuntime: NginxRuntime | null;
  /** SSH 主机指纹（SHA256:...）：首次连接记录，登录成功后发现变化自动更新，只作审计不拦截。 */
  hostKeySha256?: string;
  /** 最近一次 SSH 连接结果：ok / unknown / auth_failed / refused / timeout / unreachable。 */
  connectionStatus?: DeployServerConnectionStatus;
  connectionCheckedAt?: string;
  connectionError?: string;
  /** 保存时的 SSH 校验摘要，仅新增 / 编辑接口返回。 */
  verification?: DeployServerVerification;
}

/** 服务器 SSH 连接状态。 */
export type DeployServerConnectionStatus = 'ok' | 'unknown' | 'auth_failed' | 'refused' | 'timeout' | 'unreachable';

/** 保存服务器时的 SSH 校验摘要。 */
export interface DeployServerVerification {
  checked: boolean;
  account: string;
  hostKeySha256: string;
  sudo: { checked: boolean; ok: boolean; message: string };
  warnings: string[];
}

/** 部署根目录占用目标摘要 */
export interface DeployRootOccupancy {
  targetId: number;
  projectName: string;
  branch: string;
  envName: string;
}

/** 服务器部署根目录候选 */
export interface DeployRootOption {
  kind: 'root' | 'application';
  name: string;
  path: string;
  exists: boolean;
  hasIndexHtml: boolean;
  occupied: boolean;
  occupiedBy: DeployRootOccupancy[];
}

/** 服务器部署根目录候选响应 */
export interface DeployRootOptionsResult {
  configuredRoot: string;
  nginxInstanceId: number;
  truncated: boolean;
  /** 服务器目录扫描失败时的非阻断提示。 */
  scanWarning?: string;
  items: DeployRootOption[];
}

/** Nginx 发现到的静态根目录状态。 */
export interface NginxDiscoveryRoot {
  path: string;
  exists: boolean;
  readable: boolean;
  hasIndexHtml: boolean;
}

/** Nginx listen 结构化摘要。 */
export interface NginxDiscoveryListen {
  raw: string;
  address: string;
  port: number | null;
  transport: 'tcp' | 'unix';
  ssl: boolean;
  defaultServer: boolean;
  wildcard: boolean;
  loopback: boolean;
}

/** Nginx 站点建议访问地址。 */
export interface NginxDiscoveryAccessEndpoint {
  url: string;
  host: string;
  port: number;
  protocol: 'http' | 'https';
  source: 'serverName' | 'serverHost' | 'listen';
  scope: 'remote' | 'local';
}

/** Nginx 扫描结构化诊断。 */
export interface NginxDiscoveryDiagnostic {
  code: 'binary_unresolved' | 'binary_inferred' | 'command_not_found' | 'permission_denied' | 'sudo_password_required' | 'sudo_unavailable' | 'config_invalid' | 'timeout' | 'no_sites' | 'truncated';
  severity: 'info' | 'warning' | 'error';
  scope: 'scan' | 'runtime';
  summary: string;
  detail?: string;
  action?: string;
}

/** Nginx 发现到的 server 站点。 */
export interface NginxDiscoverySite {
  id: string;
  order: number;
  configPath: string;
  listens: NginxDiscoveryListen[];
  accessEndpoints: NginxDiscoveryAccessEndpoint[];
  listenPorts: number[];
  listenValues: string[];
  serverNames: string[];
  roots: NginxDiscoveryRoot[];
  dynamicRoots: string[];
  aliases: string[];
  dynamicAliases: string[];
  type: 'static' | 'mixed' | 'proxy' | 'unknown';
  hasProxyPass: boolean;
  warnings: string[];
}

/** 宿主机 Nginx 运行实例发现结果。 */
export interface NginxDiscoveryRuntime {
  id: string;
  binaryPath: string;
  binaryResolution: 'resolved' | 'unresolved';
  inspectionState: 'ready' | 'partial' | 'unavailable';
  runtimeFingerprint: string;
  version: string;
  masterPids: number[];
  running: boolean;
  prefix: string;
  mainConfigPath: string;
  nginxWorkDir: string;
  nginxTestCommand: string;
  nginxReloadCommand: string;
  useSudo: boolean;
  connectedInstanceId: number | null;
  connectedInstance: Pick<NginxInstance, 'id' | 'name'> | null;
  diagnostics: NginxDiscoveryDiagnostic[];
  warnings: string[];
  sites: NginxDiscoverySite[];
}

/** 宿主机 Nginx 智能发现响应。 */
export interface NginxDiscoveryResult {
  server: { id: number; name: string; host: string; sshPort: number };
  scannedAt: string;
  durationMs: number;
  useSudo: boolean;
  /** sudo 不可用时降级为 false。 */
  effectiveUseSudo?: boolean;
  runtimes: NginxDiscoveryRuntime[];
  diagnostics: NginxDiscoveryDiagnostic[];
  warnings: string[];
  truncated: boolean;
}

/** 独立服务器保存参数 */
export interface DeployServerPayload {
  name: string;
  host: string;
  port: number;
  username: string;
  authType: DeployAuthType;
  password?: string;
  privateKey?: string;
  passphrase?: string;
  useSudo?: boolean;
  defaultDeployRoot?: string;
  defaultBackendRoot?: string;
  defaultNginxConfPath?: string;
  nginxWorkDir?: string;
  nginxTestCommand?: string;
  nginxReloadCommand?: string;
  remark?: string;
}

export type DeployApplicationKind = 'main' | 'micro' | '';

/** 部署配置 */
export interface DeployTarget {
  id: number;
  projectSource: DeployProjectSource;
  projectId: number;
  projectName: string;
  projectDescription: string;
  projectPath: string;
  repositoryUrl: string;
  defaultBranch: string;
  envName: string;
  applicationKind?: DeployApplicationKind;
  serverId: number;
  serverName: string;
  serverHost: string;
  nginxInstanceId: number;
  nginxInstanceName: string;
  nginxInstanceType: NginxInstanceType | '';
  deployRoot: string;
  nginxConfPath: string;
  nginxSiteManaged: boolean;
  listenPort: number;
  nginxServerName: string;
  enableNginxTest: boolean;
  enableNginxReload: boolean;
  installCommand: string;
  buildCommand: string;
  buildMemoryMb?: number;
  buildPeakMb?: number;
  artifactDir: string;
  preserveSubDirs: string;
  uploadStrategy: DeployUploadStrategy;
  /** 备份保留份数上限（null 表示按策略默认：清空替换 3 份 / 覆盖上传 6 份） */
  backupKeepCount?: number | null;
  /** 备份空间配额上限（MB，null 表示默认 200MB，0 表示不限） */
  backupMaxSizeMb?: number | null;
  /** 备份保留天数 TTL（null 表示默认 14 天，0 表示不限） */
  backupTtlDays?: number | null;
  /** 额外带哈希静态资源目录（逗号分隔，默认始终包含 assets） */
  hashedAssetDirs?: string;
  visitUrl: string;
  remark?: string;
  createdAt: string;
  updatedAt: string;
  projectType: 'frontend' | 'backend';
  jdkId?: number;
  stopCommand?: string;
  startCommand?: string;
  healthCheckUrl?: string;
  serviceRole: BackendServiceRole;
  environmentId: number;
  environmentName: string;
  serviceName: string;
  buildJdkId: number;
  requiredJdkAlias: string;
  serverJavaRuntimeId: number;
  runtimeJavaHome: string;
  runtimeJavaVersion: string;
  serverPort: number;
  springProfiles: string;
  externalConfigPath: string;
  jvmOptions: string;
  appArgs: string;
  processMode: BackendProcessMode;
  stopTimeoutSeconds: number;
  startupTimeoutSeconds: number;
  healthCheckPath: string;
  nacosServerAddr: string;
  nacosConsoleUrl: string;
  nacosNamespace: string;
  nacosGroup: string;
  nacosStatus: 'online' | 'offline' | 'unknown' | 'unconfigured';
  requireNacosRegistration: boolean;
  gatewayUrl: string;
  gatewayProbePath: string;
  artifactPattern: string;
  openapiCommand: string;
  openapiOutputPath: string;
  backendTemplate?: string;
  needsReview: boolean;
  serviceStatus: BackendServiceStatus;
  serviceStatusOutput: string;
  serviceStatusAt: string;
  directUrl: string;
  /** 若由发布编排自动派生，记录所属编排链路 ID */
  managedByPipelineId?: number | null;
  /** 自动派生托管目标的上游来源目标 ID */
  originTargetId?: number | null;
}

/** 部署目标保存参数 */
export interface DeployTargetPayload {
  /** 编辑时用于校验用户看到的配置版本。 */
  expectedUpdatedAt?: string;
  projectSource: DeployProjectSource;
  projectId: number;
  projectName: string;
  projectDescription?: string;
  projectPath: string;
  repositoryUrl: string;
  defaultBranch: string;
  envName: string;
  applicationKind?: DeployApplicationKind;
  serverId?: number;
  nginxInstanceId: number;
  deployRoot: string;
  nginxConfPath: string;
  nginxSiteManaged?: boolean;
  listenPort?: number;
  serverName?: string;
  enableNginxTest: boolean;
  enableNginxReload: boolean;
  installCommand: string;
  buildCommand: string;
  buildMemoryMb?: number;
  buildPeakMb?: number;
  artifactDir: string;
  preserveSubDirs?: string;
  uploadStrategy?: DeployUploadStrategy;
  /** 备份保留份数上限（1-50，null 表示跟随默认） */
  backupKeepCount?: number | null;
  /** 备份空间上限（MB，0-102400，0 表示不限，null 表示默认 200MB） */
  backupMaxSizeMb?: number | null;
  /** 备份过期天数 TTL（0-3650，0 表示不限，null 表示默认 14 天） */
  backupTtlDays?: number | null;
  /** 额外带哈希静态资源目录（逗号分隔） */
  hashedAssetDirs?: string;
  /** 用户已知晓浅层或特殊目录风险并二次确认保存 */
  deployRootRiskConfirmed?: boolean;
  visitUrl?: string;
  remark?: string;
  projectType?: 'frontend' | 'backend';
  jdkId?: number;
  stopCommand?: string;
  startCommand?: string;
  healthCheckUrl?: string;
  serviceRole?: BackendServiceRole;
  environmentId?: number;
  serviceName?: string;
  buildJdkId?: number;
  requiredJdkAlias?: string;
  serverJavaRuntimeId?: number;
  runtimeJavaHome?: string;
  runtimeJavaVersion?: string;
  serverPort?: number;
  springProfiles?: string;
  externalConfigPath?: string;
  jvmOptions?: string;
  appArgs?: string;
  processMode?: BackendProcessMode;
  stopTimeoutSeconds?: number;
  startupTimeoutSeconds?: number;
  healthCheckPath?: string;
  nacosServerAddr?: string;
  nacosConsoleUrl?: string;
  nacosNamespace?: string;
  nacosGroup?: string;
  requireNacosRegistration?: boolean;
  gatewayUrl?: string;
  gatewayProbePath?: string;
  artifactPattern?: string;
  openapiCommand?: string;
  openapiOutputPath?: string;
  backendTemplate?: string;
  needsReview?: boolean;
}

/** OpenAPI 产物元数据 */
export interface OpenApiArtifact {
  id: string | number;
  targetId: number;
  projectName: string;
  branch: string;
  commitSha: string;
  fileName: string;
  sha256: string;
  sizeBytes: number;
  status: 'success';
  generatedAt: string;
}

/** 后端项目检测结果 */
export interface BackendProjectInspection {
  javaVersion: string;
  javaMajorVersion: number;
  starterPom: string;
  starterModule: string;
  applicationName: string;
  serverPort: number;
  springProfiles: string;
  bootstrapFiles: string[];
  healthCheckPath: string;
  buildCommand: string;
  artifactPattern: string;
  openapiCommand: string;
  openapiOutputPath: string;
  branch: string;
  commitSha: string;
}

/** 后端服务状态响应 */
export interface BackendServiceRuntimeStatus {
  targetId: number;
  status: BackendServiceStatus;
  output: string;
  processMode: Exclude<BackendProcessMode, 'legacy'>;
  directUrl?: string;
  gatewayUrl?: string;
  nacosConsoleUrl?: string;
  nacosStatus?: 'online' | 'offline' | 'unknown' | 'unconfigured';
  checkedAt: string;
  /** 是否命中中央服务状态缓存（默认 20 秒内复用最近一次 SSH 探测结果） */
  cached?: boolean;
}

/** 服务器 Java 运行时 */
export interface ServerJavaRuntime {
  id: number;
  serverId: number;
  name: string;
  homePath: string;
  javaVersion: string;
  majorVersion: number;
  vendor: string;
  arch: string;
  status: 'unknown' | 'available' | 'unavailable';
  statusOutput: string;
  lastCheckedAt: string;
  createdAt: string;
  updatedAt: string;
}

/** 后端共享环境依赖配置 */
export interface DeployEnvironment {
  id: number;
  name: string;
  nacosServerAddr: string;
  nacosConsoleUrl: string;
  nacosNamespace: string;
  nacosGroup: string;
  gatewayTargetId: number;
  gatewayPublicUrl: string;
  status: 'unknown' | 'online' | 'offline' | 'error';
  statusOutput: string;
  lastCheckedAt: string;
  hasCredential: boolean;
  createdAt: string;
  updatedAt: string;
}

/** 后端共享环境保存参数 */
export interface DeployEnvironmentPayload {
  name: string;
  nacosServerAddr?: string;
  nacosConsoleUrl?: string;
  nacosNamespace?: string;
  nacosGroup?: string;
  username?: string;
  password?: string;
  token?: string;
  gatewayTargetId?: number;
  gatewayPublicUrl?: string;
}

/** 发布日志项 */
export interface DeployLogItem {
  level: 'info' | 'success' | 'warn' | 'error';
  message: string;
  stage?: string;
  /** 日志来源：tool 为 git / pnpm / vite 等工具原始输出；缺省为雨燕系统说明 */
  source?: DeployLogSource;
  /** SSH 失败日志的错误码（#47），用于发布记录中还原修复引导。 */
  code?: string;
  timestamp: string;
}

/** 日志来源：system 雨燕系统说明 | tool 工具原始输出 */
export type DeployLogSource = 'system' | 'tool';

/** 发布错误根因诊断信息 */
export interface DeployErrorSummary {
  stage?: string;
  category: string;
  title: string;
  violation?: string;
  fileLocation?: string;
  suggestion?: string;
  detail?: string;
  rawDetail?: string;
  lineIndex?: number;
  /** 完整失败命令 */
  failedCommand?: string;
  /** 失败子步骤（如 `vite build`） */
  failedStep?: string;
  /** 因前一步失败未执行的子步骤 */
  skippedSteps?: string[];
  /** 退出码（数字或信号字符串） */
  exitCode?: number | string;
  /** 其余不同错误条数（去重） */
  otherErrorCount?: number;
  /** 原始报错摘录（多行字符串，与本地执行构建命令看到的一致） */
  excerpt?: string;
  /** 原始报错摘录超出展示上限而省略的行数 */
  excerptOmittedLines?: number;
}

/** 发布记录 */
export interface DeployRecord {
  id: number;
  targetId: number;
  projectId: number;
  projectName: string;
  projectType: 'frontend' | 'backend';
  serverId?: number;
  serverName?: string;
  serverHost?: string;
  envName: string;
  branch: string;
  commitSha: string;
  commitMessage: string;
  commitAuthor: string;
  status: DeployRecordStatus;
  stopReason?: 'timeout' | 'cancelled';
  message?: string;
  releasePath: string;
  backupPath: string;
  action: DeployRecordAction;
  sourceRecordId: number;
  restoredRecordId: number;
  backupRecordId: number;
  /** 编排同步来源链路 ID */
  promotionPipelineId?: number;
  /** 编排同步来源上游记录 ID */
  promotionFromRecordId?: number;
  /** 编排同步来源上游目标 ID */
  promotionFromTargetId?: number;
  /** 编排同步模式：artifactSync | rebuildCommit */
  promotionMode?: string;
  isCurrentVersion: boolean;
  canRollback: boolean;
  canUndoRollback: boolean;
  errorSummary?: DeployErrorSummary | null;
  logs: DeployLogItem[];
  operator: string;
  startedAt: string;
  finishedAt: string;
  projectDescription?: string;
  projectPath?: string;
  repositoryUrl?: string;
}

/** 发布记录分页结果 */
export interface DeployRecordPage {
  items: DeployRecord[];
  total: number;
  page: number;
  pageSize: number;
}

/** 发布记录查询参数 */
export interface DeployRecordQuery {
  projectId?: number;
  projectPath?: string;
  projectName?: string;
  branch?: string;
  operator?: string;
  action?: string;
  targetId?: number;
  serverId?: number;
  projectType?: 'frontend' | 'backend';
  page?: number;
  pageSize?: number;
}

/** 部署目标查询参数 */
export interface DeployTargetQuery {
  projectId?: number | string;
  projectPath?: string;
  projectName?: string;
  projectKeyword?: string;
  branch?: string;
  serverId?: number;
  projectType?: string;
  /** 按 Nginx 实例筛选（#47）。 */
  nginxInstanceId?: number;
}

/** 流式发布事件 */
export type DeployTaskResult = DeployRecord | OpenApiArtifact | BackendServiceRuntimeStatus;

export type DeployProgressEvent = (
  | { type: 'stage'; stage: string; percent: number; message: string; detail?: string; timestamp: string }
  | { type: 'log'; level: DeployLogItem['level']; stage?: string; source?: DeployLogSource; code?: string; message: string; timestamp: string }
  | { type: 'result'; data: DeployTaskResult; timestamp: string }
  | {
      type: 'error';
      stage?: string;
      message: string;
      errorSummary?: DeployErrorSummary;
      /** SSH 失败错误码（#47）。 */
      code?: string;
      /** SSH 失败详情：原因、修改入口、定位字段等。 */
      failure?: Record<string, unknown>;
      timestamp: string;
    }) & {
      taskId?: number;
      targetId?: number;
      /** 任务内递增序号（#61），用于去重与 afterSeq 续传 */
      seq?: number;
      /** 服务端折叠中间日志后的省略标记 */
      omittedMarker?: boolean;
    };

/** 流式发布配置 */
export interface DeployProgressOptions {
  /** 已知任务标识用于恢复观察，避免将同目标的新任务误认成原任务。 */
  taskId?: number;
  targetId?: number;
  operationId?: string;
  /** 连接恢复状态不代表执行失败。 */
  onConnection?: (recovering: boolean) => void;
  /** 本机 Agent 启动操作后返回其稳定标识。 */
  onLocalOperation?: (operationId: string) => void;
  signal?: AbortSignal;
  onEvent?: (event: DeployProgressEvent) => void;
  /** 已从快照拿到的最大事件序号，流式订阅只补发之后的事件（#61） */
  afterSeq?: number;
}

/** 托管 Nginx 初始化进度配置 */
export interface NginxRuntimeProgressOptions {
  signal?: AbortSignal;
  onEvent?: (event: DeployProgressEvent) => void;
}

/** 运行中的发布任务快照 */
export interface DeployProgressSnapshot {
  taskId?: number | null;
  operationId?: string;
  targetId: number;
  action: 'deploy' | 'promoteSync' | 'promoteRebuild' | 'rollback' | 'undoRollback' | 'openapi' | 'start' | 'stop' | 'restart';
  operator: string;
  startedAt: string;
  currentStage: string;
  queued?: boolean;
  queuePosition?: number;
  /** 排队原因（#61）：slot = 同时执行的发布已达上限 */
  queueReason?: 'slot' | string;
  queuedCount?: number;
  running: boolean;
  result: DeployTaskResult | null;
  error: string | null;
  /** SSH 失败错误码（#47），任务失败时由后端写入。 */
  failureCode?: string;
  /** SSH 失败详情。 */
  failure?: Record<string, unknown> | null;
  events: DeployProgressEvent[];
  /** 快照中最后一条事件序号（#61） */
  lastSeq?: number;
  /** 快照之前未返回的事件数（#61） */
  omittedEventCount?: number;
  maxConcurrent: number;
  runningCount: number;
}

/** 当前团队运行中部署目标的聚合快照。 */
export interface DeployRuntimeSnapshotBatch {
  items: DeployProgressSnapshot[];
  checkedAt: string;
}

/** 部署模块 SSE 变更域。 */
export type DeployChangeDomain = 'runtime' | 'targets' | 'records' | 'backend-status' | 'pipelines';

/** 部署模块 SSE 事件负载。 */
export interface DeployStreamEvent {
  revision: number;
  domains: DeployChangeDomain[];
  targetIds: number[];
  runtime?: DeployRuntimeSnapshotBatch;
  timestamp: string;
}

interface CentralDeployOperation {
  id: string;
  status: 'uploading' | 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'expired';
  actor?: { accountId: string };
  result?: { progress?: { stage: string; percent: number; message: string }; record?: DeployRecord };
  error?: { message: string };
  createdAt: string;
}

/** 将中央任务映射为既有部署进度快照。 */
function mapCentralDeployOperation(operation: CentralDeployOperation, targetId: number): DeployProgressSnapshot {
  const progress = operation.result?.progress;
  const running = ['uploading', 'queued', 'running'].includes(operation.status);
  return {
    operationId: operation.id,
    targetId,
    action: 'deploy',
    operator: operation.actor?.accountId || '当前账号',
    startedAt: operation.createdAt,
    currentStage: progress?.stage || operation.status,
    running,
    result: operation.result?.record || null,
    error: operation.error?.message || null,
    events: progress ? [{ type: 'stage', ...progress, timestamp: new Date().toISOString() }] : [],
    maxConcurrent: 1,
    runningCount: running ? 1 : 0,
  };
}

/** 托管 Nginx 运行时 */
export interface NginxRuntime {
  id: number;
  serverId: number;
  baseRoot: string;
  nginxRoot: string;
  htmlRoot: string;
  sitesDir: string;
  logsDir: string;
  scriptPath: string;
  portStart: number;
  useSudo: boolean;
  runtimeVersion: string;
  packageSha256: string;
  packageVariant: string;
  status: 'unknown' | 'uninitialized' | 'running' | 'stopped' | 'error';
  statusOutput: string;
  initializedAt: string;
  createdAt: string;
  updatedAt: string;
}

/** Nginx 实例 */
export interface NginxInstance {
  id: number;
  serverId: number;
  name: string;
  instanceType: NginxInstanceType;
  runtimeFingerprint?: string;
  defaultDeployRoot: string;
  defaultNginxConfPath: string;
  nginxWorkDir: string;
  nginxTestCommand: string;
  nginxReloadCommand: string;
  baseRoot: string;
  nginxRoot: string;
  htmlRoot: string;
  sitesDir: string;
  logsDir: string;
  scriptPath: string;
  portStart: number;
  useSudo: boolean;
  runtimeVersion: string;
  packageSha256: string;
  packageVariant: string;
  status: NginxRuntime['status'];
  statusOutput: string;
  initializedAt: string;
  targetCount: number;
  /** 最近一次显式配置校验结果。 */
  configCheckStatus?: 'success' | 'failed' | '';
  createdAt: string;
  updatedAt: string;
}

/** Nginx 实例保存参数 */
export interface NginxInstancePayload {
  name: string;
  instanceType: NginxInstanceType;
  runtimeFingerprint?: string;
  defaultDeployRoot?: string;
  defaultNginxConfPath?: string;
  nginxWorkDir?: string;
  nginxTestCommand?: string;
  nginxReloadCommand?: string;
  baseRoot?: string;
  portStart?: number;
  useSudo?: boolean;
}

/** 托管 Nginx 初始化参数 */
export interface NginxRuntimePayload {
  baseRoot: string;
  portStart: number;
  useSudo: boolean;
}

/** 托管 Nginx 运行时状态 */
export interface NginxRuntimeStatus {
  runtime: NginxRuntime | NginxInstance | null;
  initialized: boolean;
  running: boolean;
  status: NginxRuntime['status'];
  statusOutput: string;
  platform: string;
  manifest: Record<string, unknown> | null;
  manifests?: Record<string, unknown>[];
  version: string;
  /** 运行中二进制版本 */
  runningVersion?: string;
  /** 磁盘二进制版本 */
  diskVersion?: string;
  /** 运行与磁盘版本不一致，待平滑升级 */
  upgradePending?: boolean;
  /** 本次状态探测是否自动修复了 pid 文件 */
  pidRepaired?: boolean;
  masterPid?: number;
  /** 版本探测失败原因（供 tooltip） */
  versionDetectError?: string;
  scriptRefreshed?: boolean;
  packageVariant: string;
  baseRoot: string;
  installRoot: string;
  sitesDir: string;
  webRoot: string;
  scriptPath: string;
  mainConfPath: string;
  portStart: number;
}

/** 托管 Nginx 操作 */
export type NginxRuntimeAction = 'test' | 'start' | 'stop' | 'reload' | 'status' | 'upgrade';

/** 托管 Nginx 运行包下载类型 */
export type NginxArchiveDownloadType = 'all' | 'html' | 'conf';

/** Nginx 归档可选 server 块。 */
export interface NginxArchiveSiteOption {
  id: string;
  order: number;
  listenPorts: number[];
  listenValues: string[];
  roots: string[];
  serverNames: string[];
  targetIds: number[];
  projectNames: string[];
  canDownloadFiles: boolean;
}

/** Nginx 归档站点预览响应。 */
export interface NginxArchiveSitesResponse {
  configPath: string;
  revision: string;
  sites: NginxArchiveSiteOption[];
}

/** Nginx 归档选择参数。 */
export interface NginxArchiveSelection {
  type: NginxArchiveDownloadType;
  siteIds: string[];
  revision: string;
  includeHidden?: boolean;
  /** 纯净迁移模式：按各应用当前发布清单 current.txt 剥离带哈希目录中的历史回滚 chunk */
  cleanExport?: boolean;
}

/** 原生文件下载实时进度。 */
export interface NativeFileDownloadProgress {
  stage: 'connecting' | 'writing' | 'finished';
  loadedBytes: number;
  totalBytes?: number | null;
  fileName?: string | null;
}

/** 原生文件下载真实落盘结果。 */
export interface NativeFileDownloadResult {
  path: string;
  fileName: string;
  fileSize: number;
  sha256: string;
}

/** 托管 Nginx 操作结果 */
export interface NginxRuntimeActionResult {
  success: boolean;
  action: NginxRuntimeAction;
  output: string;
  status: NginxRuntimeStatus;
}

/** 托管 Nginx 实例运行包下载结果 */
export interface NginxInstanceArchiveDownload {
  blob: Blob;
  fileName: string;
  baseRoot: string;
  scriptPath: string;
}

/** 托管 Nginx 站点同步结果 */
export interface NginxSiteSyncResult {
  success: boolean;
  path: string;
  backupPath: string;
  skipped?: boolean;
  testOutput: string;
  reloadOutput: string;
}

/** 执行发布参数 */
export interface DeployTargetPublishPayload {
  /** 发布分支 */
  branch: string;
  /** GitLab Token */
  gitlabToken?: string;
  /** 操作人 */
  operator?: string;
  /** 是否强制重新安装依赖 */
  forceInstallDependencies?: boolean;
  /** 额外清理的顶层文件名列表（用户在二次确认弹窗中主动勾选的未识别文件） */
  extraCleanupNames?: string[];
  /** 清空后替换风险是否已由用户手动二次确认 */
  cleanReplaceConfirmed?: boolean;
  /** 用户确认的目录清理范围指纹 */
  confirmedFingerprint?: string;
}

/** 部署目标清理受保护项详情 */
export interface DeployTargetCleanupProtectedItem {
  name: string;
  source: 'nested' | 'manual';
  reason?: string;
}

/** 部署清理范围差异对比结果 */
export interface DeployCleanupScopeDiff {
  addedProtected: string[];
  addedUnknown: string[];
  removedItems: string[];
  hasChanges: boolean;
}

/** 部署目标清空后替换清理预览数据 */
export interface DeployTargetCleanupPreview {
  realRoot: string;
  configuredRoot: string;
  riskLevel: 'ok' | 'warn' | 'block';
  riskReason: string;
  manifestFound: boolean;
  willReplaceOrClean: string[];
  protected: DeployTargetCleanupProtectedItem[];
  reserved: string[];
  unknown: string[];
  isSharedRoot: boolean;
  scopeFingerprint?: string;
  matchesConfirmed?: boolean;
  lastConfirmedAt?: string;
  lastConfirmedBy?: string;
  scopeDiff?: DeployCleanupScopeDiff;
}

import { getApiBase, isTauri } from '@/utils/env';
import { getCachedSecureAccount } from '@/services/secureAuth';
import { extractBearerToken, reportCentralSessionInvalid } from '@/services/centralSessionGuard';

const client = axios.create();

/** 获取服务器模式部署 API Token。 */
export const getDeployApiToken = (): string => {
  return '';
};

/**
 * 判断缓存中的中央访问会话是否仍然可用。
 * @param session - 当前安全账号
 * @returns 是否可以调用中央 v2 API
 */
function hasUsableCentralSession(session: ReturnType<typeof getCachedSecureAccount>): boolean {
  return Boolean(
    session?.accessToken
    && session.teamId
    && Number.isFinite(Date.parse(session.accessExpiresAt))
    && Date.parse(session.accessExpiresAt) > Date.now()
  );
}

/**
 * 获取部署 API 通用请求头；无中央会话时回退为网页 PAT 鉴权。
 * @returns 部署 API 请求头
 */
export const getDeployApiAuthHeaders = (): Record<string, string> => {
  const session = getCachedSecureAccount();
  const headers: Record<string, string> = {
    'Cache-Control': 'no-cache, no-store',
    Pragma: 'no-cache',
  };

  if (session?.gitlabToken && session?.gitlabHost) {
    if (!hasUsableCentralSession(session)) {
      return {
        ...headers,
        'X-Yuyan-Client': 'web',
        'X-GitLab-Token': session.gitlabToken,
        'X-GitLab-Host': session.gitlabHost,
      };
    }
    return {
      ...headers,
      Authorization: `Bearer ${session.accessToken}`,
      'X-Yuyan-Team-Id': session.teamId,
      'X-Yuyan-Client': 'desktop',
      'X-GitLab-Token': session.gitlabToken,
      'X-GitLab-Host': session.gitlabHost,
    };
  }

  if (!import.meta.env.DEV) return headers;
  const devTeamId = String(import.meta.env.VITE_DEV_TEAM_ID || '').trim();
  const devAccessToken = String(import.meta.env.VITE_DEV_ACCESS_TOKEN || '').trim();

  if (devTeamId) {
    headers['X-Yuyan-Team-Id'] = devTeamId;
  }
  if (devAccessToken) {
    headers.Authorization = `Bearer ${devAccessToken}`;
  }
  if (devTeamId && devAccessToken) {
    headers['X-Yuyan-Client'] = 'desktop';
  }

  return headers;
};

client.interceptors.request.use(async (config) => {
  config.baseURL = await getActiveDeployApiBase();
  Object.assign(config.headers, getDeployApiAuthHeaders());
  return config;
});

/**
 * 归一化响应错误：回填服务端业务错误码与展示文案，保持网络与取消状态；
 * 中央会话失效（401 session_invalid）交给认证层清会话并引导重新登录。
 */
client.interceptors.response.use((r) => r, (error) => {
  const normalized = normalizeDeployHttpError(error);
  reportCentralSessionInvalid(normalized, extractBearerToken(error?.config?.headers));
  return Promise.reject(normalized);
});

/** 提取 API 数据 */
export const unwrapDeployResponse = <T>(response: { data: { data: T } }) => response.data.data;
const unwrap = unwrapDeployResponse;

/** 导出给扩展部署 API 模块复用的 axios 实例 */
export const deployApiClient = client;

/** 获取服务器列表 */
export const listDeployServers = (signal?: AbortSignal) => client.get('/servers', { signal, timeout: CENTRAL_LIST_READ_TIMEOUT_MS }).then(unwrap<DeployServer[]>);

/**
 * 保存部署服务器顺序。
 * @param serverIds 排序后的服务器 ID
 * @returns 排序后的服务器列表
 */
export const reorderDeployServers = (serverIds: number[]) =>
  client.post('/servers/reorder', { serverIds }).then(unwrap<DeployServer[]>);

/** 创建服务器 */
export const createDeployServer = (payload: DeployServerPayload) => client.post('/servers', payload).then(unwrap<DeployServer>);

/** 更新服务器 */
export const updateDeployServer = (id: number, payload: DeployServerPayload) => client.put(`/servers/${id}`, payload).then(unwrap<DeployServer>);

/** 删除服务器 */
export const deleteDeployServer = (id: number, expectedName: string) =>
  client.delete(`/servers/${id}`, { params: { expectedName, cleanupNginx: 1 } });

/** 测试服务器连接 */
export const testDeployServer = (id: number) =>
  client.post(`/servers/${id}/test`).then(unwrap<{ success: boolean; output: string; account?: string; sudo?: { checked: boolean; ok: boolean; message: string } }>);

/**
 * 获取服务器前端部署根目录候选。
 * @param serverId 服务器 ID
 * @param params Nginx 实例与编辑目标参数
 * @returns 服务器应用目录候选
 */
export const getDeployRootOptions = (
  serverId: number,
  params: { nginxInstanceId?: number; excludeTargetId?: number } = {}
) => client.get(`/servers/${serverId}/deploy-root-options`, { params }).then(unwrap<DeployRootOptionsResult>);

/**
 * 只读发现服务器宿主机 Nginx 与前端站点。
 * @param serverId 服务器 ID
 * @param useSudo 是否使用非交互 sudo
 * @param signal 取消信号
 * @returns Nginx 运行实例与站点候选
 */
export const discoverServerNginx = (serverId: number, useSudo: boolean, signal?: AbortSignal, binaryPath = '') =>
  client.get(`/servers/${serverId}/nginx-discovery`, {
    params: { useSudo: useSudo ? 1 : 0, ...(binaryPath.trim() ? { binaryPath: binaryPath.trim() } : {}) },
    signal,
  }).then(unwrap<NginxDiscoveryResult>);

/** 获取服务器 Nginx 实例列表 */
export const listNginxInstances = (serverId: number) => client.get(`/servers/${serverId}/nginx-instances`).then(unwrap<NginxInstance[]>);

/** 创建 Nginx 实例 */
export const createNginxInstance = (serverId: number, payload: NginxInstancePayload) =>
  client.post(`/servers/${serverId}/nginx-instances`, payload).then(unwrap<NginxInstance>);

/** 更新 Nginx 实例 */
export const updateNginxInstance = (id: number, payload: NginxInstancePayload) => client.put(`/nginx-instances/${id}`, payload).then(unwrap<NginxInstance>);

/** 删除 Nginx 实例 */
export const deleteNginxInstance = (id: number) => client.delete(`/nginx-instances/${id}`);

/** 获取 Nginx 实例运行状态 */
export const getNginxInstanceStatus = (id: number) => client.get(`/nginx-instances/${id}/status`).then(unwrap<NginxRuntimeStatus>);

/** 获取托管 Nginx 运行时状态 */
export const getNginxRuntimeStatus = (serverId: number) => client.get(`/servers/${serverId}/nginx-runtime`).then(unwrap<NginxRuntimeStatus>);

/** 初始化托管 Nginx 运行时 */
export const initNginxRuntime = (serverId: number, payload: NginxRuntimePayload) =>
  client.post(`/servers/${serverId}/nginx-runtime/init`, payload).then(unwrap<NginxRuntimeStatus>);

/** 流式初始化托管 Nginx 运行时 */
export async function initNginxRuntimeWithProgress(serverId: number, payload: NginxRuntimePayload, options: NginxRuntimeProgressOptions = {}) {
  const response = await fetch(await getActiveDeployApiUrl(`/servers/${serverId}/nginx-runtime/init?stream=1`), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/x-ndjson', ...getDeployApiAuthHeaders() },
    body: JSON.stringify(payload),
    signal: options.signal,
  });
  if (!response.ok) {
    const data = await parseJsonOrText(response);
    throw new Error(typeof data === 'string' ? data : data?.error || data?.message || '初始化 Nginx 失败');
  }
  if (!response.body) {
    const data = await parseJsonOrText(response);
    return data?.data as NginxRuntimeStatus;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let result: NginxRuntimeStatus | null = null;

  const consumeLine = (rawLine: string) => {
    const line = rawLine.trim();
    if (!line) return;
    const event = JSON.parse(line) as DeployProgressEvent & { data?: NginxRuntimeStatus };
    options.onEvent?.(event);
    if (event.type === 'result') result = event.data || null;
    if (event.type === 'error') throw new Error(event.message || '初始化 Nginx 失败');
  };

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let newlineIndex = buffer.indexOf('\n');
    while (newlineIndex >= 0) {
      const rawLine = buffer.slice(0, newlineIndex);
      buffer = buffer.slice(newlineIndex + 1);
      consumeLine(rawLine);
      newlineIndex = buffer.indexOf('\n');
    }
  }
  buffer += decoder.decode();
  if (buffer.trim()) consumeLine(buffer);
  if (!result) throw new Error('初始化 Nginx 未返回状态');
  return result;
}

/** 流式初始化 Nginx 实例 */
export async function initNginxInstanceWithProgress(
  instanceId: number,
  payload: NginxRuntimePayload & { force?: boolean; expectedSha256?: string },
  options: NginxRuntimeProgressOptions = {}
) {
  const response = await fetch(await getActiveDeployApiUrl(`/nginx-instances/${instanceId}/init?stream=1`), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/x-ndjson', ...getDeployApiAuthHeaders() },
    body: JSON.stringify(payload),
    signal: options.signal,
  });
  if (!response.ok) {
    const data = await parseJsonOrText(response);
    const message = typeof data === 'string' ? data : data?.error || data?.message || '初始化 Nginx 失败';
    const err = new Error(message) as any;
    err.status = response.status;
    err.statusCode = response.status;
    err.code = typeof data === 'object' ? data?.code : undefined;
    err.details = typeof data === 'object' ? (data?.details || data?.data) : undefined;
    err.data = typeof data === 'object' ? (data?.data || data?.details) : undefined;
    err.response = { status: response.status, data };
    throw err;
  }
  if (!response.body) {
    const data = await parseJsonOrText(response);
    return data?.data as NginxRuntimeStatus;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let result: NginxRuntimeStatus | null = null;

  const consumeLine = (rawLine: string) => {
    const line = rawLine.trim();
    if (!line) return;
    const event = JSON.parse(line) as DeployProgressEvent & { data?: NginxRuntimeStatus; code?: string; details?: any };
    options.onEvent?.(event);
    if (event.type === 'result') result = event.data || null;
    if (event.type === 'error') {
      const err = new Error(event.message || '初始化 Nginx 失败') as any;
      err.code = (event as any).code;
      err.details = (event as any).details;
      err.data = (event as any).data || (event as any).details;
      throw err;
    }
  };

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let newlineIndex = buffer.indexOf('\n');
    while (newlineIndex >= 0) {
      const rawLine = buffer.slice(0, newlineIndex);
      buffer = buffer.slice(newlineIndex + 1);
      consumeLine(rawLine);
      newlineIndex = buffer.indexOf('\n');
    }
  }
  buffer += decoder.decode();
  if (buffer.trim()) consumeLine(buffer);
  if (!result) throw new Error('初始化 Nginx 未返回状态');
  return result;
}

/** 执行托管 Nginx 运行时操作 */
export const runNginxRuntimeAction = (serverId: number, action: NginxRuntimeAction) =>
  client.post(`/servers/${serverId}/nginx-runtime/${action}`).then(unwrap<NginxRuntimeActionResult>);

/** 执行 Nginx 实例操作 */
export const runNginxInstanceAction = (instanceId: number, action: NginxRuntimeAction) =>
  client.post(`/nginx-instances/${instanceId}/actions/${action}`).then(unwrap<NginxRuntimeActionResult>);

/** 更新 Nginx 实例管理脚本与定时任务结果 */
export interface RefreshNginxInstanceScriptResult {
  script: {
    backupPath: string;
    skipped: boolean;
  };
  cron: {
    status: 'installed' | 'unchanged' | 'no_crontab' | 'read_failed' | 'write_failed';
    cronLine: string;
    message: string;
  };
  backupGcCron?: {
    status: 'installed' | 'unchanged' | 'no_crontab' | 'read_failed' | 'write_failed';
    cronLine: string;
    message: string;
  };
  status: NginxRuntimeStatus;
}

/** 单条远程备份快照信息 */
export interface StorageBackupItem {
  storageMode: 'inline' | 'external';
  slug: string;
  appRoot: string;
  backupPath: string;
  name: string;
  kind: string;
  createdAtEpoch: number;
  createdAt: string;
  physicalBytes: number;
  logicalBytes: number;
  referencedByDb: boolean;
  recordId: number;
  branch: string;
  commitSha: string;
}

/** 单个应用目录的存储诊断明细 */
export interface StorageAppInspectionItem {
  key: string;
  deployRoot: string;
  slug: string;
  displayName: string;
  targetId: number;
  envName: string;
  uploadStrategy: string;
  managed: boolean;
  otherTeamManaged?: boolean;
  ownership?: 'managed_self' | 'managed_other_team' | 'unmanaged';
  isSharedRoot: boolean;
  exists: boolean;
  hasCurrentManifest: boolean;
  hasExternalManifest: boolean;
  hasInlineManifest: boolean;
  totalBytes: number;
  runtimeBytes: number;
  assetsBytes: number;
  inlineBackupBytes: number;
  inlineBackupCount: number;
  inlineManifestBytes: number;
  stagingBytes: number;
  externalBackupCount: number;
  externalLogicalBytes: number;
  referencedInlineBackupCount?: number;
  referencedExternalBackupCount?: number;
  referencedBackupCount?: number;
  unreferencedBackupCount: number;
  retentionPolicy?: {
    backupKeepCount: number;
    manifestKeepCount: number;
    backupMaxSizeMb: number;
    backupTtlDays: number;
    hashedAssetDirs: string[];
    orphanAssetMinAgeDays: number;
    minKeepCount: number;
  } | null;
  backups: StorageBackupItem[];
}

/** Nginx 实例存储诊断报告 */
export interface NginxStorageInspectionReport {
  instanceId: number;
  instanceName: string;
  serverId: number;
  serverName: string;
  scannedAt: string;
  htmlRoot: { path: string; exists: boolean; totalBytes: number };
  stateRoot: { path: string; exists: boolean; totalBytes: number; objectsBytes: number; objectsCount: number };
  summary: {
    htmlTotalBytes: number;
    htmlRuntimeBytes: number;
    inlineBackupTotalBytes: number;
    inlineBackupTotalCount: number;
    inlineManifestTotalBytes: number;
    inlineStagingTotalBytes: number;
    externalObjectsBytes: number;
    externalObjectsCount: number;
    externalLogicalTotalBytes: number;
    externalBackupTotalCount: number;
    dedupSavedBytes: number;
    dedupSavedPercent: number;
    unreferencedBackupBytes: number;
    unreferencedBackupCount: number;
    reclaimableHtmlBytes: number;
  };
  apps: StorageAppInspectionItem[];
}

/** 实例备份清理请求参数 */
export interface PruneNginxStorageBackupsPayload {
  inlineAction?: 'none' | 'keep_latest_1' | 'purge_unreferenced' | 'purge_all';
  applyRetentionPolicy?: boolean;
  runCasGc?: boolean;
  gcGraceMinutes?: number;
  targetRoots?: string[];
  operator?: string;
}

/** 实例备份清理结果 */
export interface PruneNginxStorageBackupsResult {
  deletedBackups: number;
  freedBytes: number;
  clearedDbRecords: number;
  deletedPaths: string[];
  casGc: {
    status: string;
    scannedObjects: number;
    liveObjects: number;
    deletedObjects: number;
    freedBytes: number;
    skippedGrace: number;
  } | null;
}

/** 后台异步存储清理任务状态 */
export type StoragePruneJobStatus = 'running' | 'succeeded' | 'failed' | 'cancelled';

/** 后台异步存储清理阶段 */
export type StoragePruneJobPhase =
  | 'scanning'
  | 'locking'
  | 'deleting_inline'
  | 'pruning_policy'
  | 'cas_gc'
  | 'syncing_db'
  | 'done';

/** 后台异步存储清理任务快照 */
export interface StoragePruneJobSnapshot {
  jobId: string;
  instanceId: number;
  scope: 'all' | 'single';
  targetRoots: string[];
  status: StoragePruneJobStatus;
  cancelling: boolean;
  phase: StoragePruneJobPhase;
  phaseLabel: string;
  percent: number;
  totalApps: number;
  completedApps: number;
  currentAppName: string;
  deletedBackups: number;
  freedBytes: number;
  clearedDbRecords: number;
  casGc: PruneNginxStorageBackupsResult['casGc'];
  result: PruneNginxStorageBackupsResult | null;
  error: string;
  startedAt: string;
  updatedAt: string;
  finishedAt: string | null;
  reused?: boolean;
}

/** 无主历史静态资源候选文件 */
export interface OrphanAssetCandidate {
  relativePath: string;
  sizeBytes: number;
  mtimeEpoch: number;
  modifiedAt: string;
}

/** 无主历史静态资源预览响应 */
export interface OrphanAssetsPreviewResult {
  targetId: number;
  projectName: string;
  realRoot: string;
  status: string;
  reason: string;
  minAgeDays: number;
  hashedAssetDirs: string[];
  previewToken: string;
  hashedCandidates: OrphanAssetCandidate[];
  otherCandidates: OrphanAssetCandidate[];
  totalCandidateBytes: number;
  hashedCandidateBytes: number;
  otherCandidateBytes: number;
}

/** 无主历史静态资源清理结果 */
export interface CleanOrphanAssetsResult {
  deletedCount: number;
  freedBytes: number;
  skippedCount: number;
}

/** 扫描 Nginx 实例存储与备份占用情况 */
export const inspectNginxInstanceStorage = (instanceId: number) =>
  client.get(`/nginx-instances/${instanceId}/storage/inspect`, { timeout: 60_000 }).then(unwrap<NginxStorageInspectionReport>);

/** 执行 Nginx 实例级备份清理、策略瘦身与 CAS 对象池 GC（同步兼容接口） */
export const pruneNginxInstanceBackups = (instanceId: number, payload: PruneNginxStorageBackupsPayload) =>
  client.post(`/nginx-instances/${instanceId}/storage/prune-backups`, payload, { timeout: 120_000 }).then(unwrap<PruneNginxStorageBackupsResult>);

/** 启动 Nginx 实例后台异步存储清理任务（立即返回 jobId，彻底避免长连接超时） */
export const startNginxStoragePruneJob = (instanceId: number, payload: PruneNginxStorageBackupsPayload) =>
  client.post(`/nginx-instances/${instanceId}/storage/prune-jobs`, payload, { timeout: 15_000 }).then(unwrap<StoragePruneJobSnapshot>);

/** 查询 Nginx 实例当前运行中（或极近期结束）的异步存储清理任务 */
export const getLatestNginxStoragePruneJob = (instanceId: number) =>
  client.get(`/nginx-instances/${instanceId}/storage/prune-jobs/latest`, { timeout: 15_000 }).then(unwrap<StoragePruneJobSnapshot | null>);

/** 查询指定异步存储清理任务的最新阶段与进度 */
export const getNginxStoragePruneJob = (instanceId: number, jobId: string) =>
  client.get(`/nginx-instances/${instanceId}/storage/prune-jobs/${encodeURIComponent(jobId)}`, { timeout: 15_000 }).then(unwrap<StoragePruneJobSnapshot>);

/** 取消正在运行中的异步存储清理任务 */
export const cancelNginxStoragePruneJob = (instanceId: number, jobId: string) =>
  client.post(`/nginx-instances/${instanceId}/storage/prune-jobs/${encodeURIComponent(jobId)}/cancel`, {}, { timeout: 15_000 }).then(unwrap<StoragePruneJobSnapshot>);

/** 预览单个部署目标带哈希目录下的无主历史静态资源 */
export const previewTargetOrphanAssets = (targetId: number, payload?: { minAgeDays?: number }) =>
  client.post(`/targets/${targetId}/storage/orphan-assets/preview`, payload || {}, { timeout: 60_000 }).then(unwrap<OrphanAssetsPreviewResult>);

/** 清理单个部署目标已二次确认的无主历史静态资源 */
export const cleanTargetOrphanAssets = (
  targetId: number,
  payload: { previewToken: string; relativePaths: string[]; operator?: string }
) => client.post(`/targets/${targetId}/storage/orphan-assets/clean`, payload, { timeout: 120_000 }).then(unwrap<CleanOrphanAssetsResult>);

/** 更新托管 Nginx 实例管理脚本与定时任务 */
export const refreshNginxInstanceScript = (instanceId: number) =>
  client.post(`/nginx-instances/${instanceId}/refresh-script`).then(unwrap<RefreshNginxInstanceScriptResult>);

/**
 * 构建托管 Nginx 实例运行包浏览器直连下载地址。
 * @param instanceId Nginx 实例 ID
 * @param type 下载类型
 * @returns 运行包下载 URL
 */
export const getNginxInstanceArchiveDownloadUrl = async (
  instanceId: number,
  type: NginxArchiveDownloadType = 'all',
  selection?: Pick<NginxArchiveSelection, 'siteIds' | 'revision' | 'includeHidden' | 'cleanExport'>
) => {
  const query = new URLSearchParams({ type });
  if (selection?.siteIds?.length) query.set('siteIds', selection.siteIds.join(','));
  if (selection?.revision) query.set('revision', selection.revision);
  if (selection?.includeHidden) query.set('includeHidden', 'true');
  if (selection?.cleanExport) query.set('cleanExport', 'true');
  return getActiveDeployApiUrl(`/nginx-instances/${instanceId}/archive?${query.toString()}`);
};

/**
 * 获取托管 Nginx 主配置中的归档站点选项。
 * @param instanceId Nginx 实例 ID
 * @returns 配置版本与可选 server 列表
 */
export async function getNginxInstanceArchiveSites(instanceId: number): Promise<NginxArchiveSitesResponse> {
  const url = await getActiveDeployApiUrl(`/nginx-instances/${instanceId}/archive-sites`);
  return axios.get(url, { headers: getDeployApiAuthHeaders() }).then(unwrap<NginxArchiveSitesResponse>);
}

/**
 * 下载托管 Nginx 实例运行包。
 * @param instanceId Nginx 实例 ID
 * @param type 下载类型
 * @param onProgress 下载进度回调（已下载字节数）
 * @returns 运行包 Blob 与响应元信息
 */
export async function downloadNginxInstanceArchive(
  instanceId: number,
  type: NginxArchiveDownloadType = 'all',
  onProgress?: (loaded: number) => void,
  signal?: AbortSignal,
  selection?: Pick<NginxArchiveSelection, 'siteIds' | 'revision' | 'includeHidden' | 'cleanExport'>
): Promise<NginxInstanceArchiveDownload> {
  const response = await fetch(await getNginxInstanceArchiveDownloadUrl(instanceId, type, selection), {
    signal,
    headers: getDeployApiAuthHeaders(),
  });
  if (!response.ok) {
    const data = await parseJsonOrText(response);
    const errorMessage = typeof data === 'string'
      ? data
      : typeof data?.error === 'string'
        ? data.error
        : data?.error?.message || data?.message || '下载运行包失败';
    throw new Error(errorMessage);
  }

  const reader = response.body?.getReader();
  let blob: Blob;

  if (reader) {
    const onAbort = () => {
      try {
        void reader.cancel();
      } catch {
        // 忽略重复关闭
      }
    };
    if (signal) {
      if (signal.aborted) {
        void reader.cancel();
        throw new DOMException('The user aborted a request.', 'AbortError');
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    try {
      const chunks: Uint8Array[] = [];
      let loaded = 0;
      while (true) {
        if (signal?.aborted) {
          throw new DOMException('The user aborted a request.', 'AbortError');
        }
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          chunks.push(value);
          loaded += value.length;
          onProgress?.(loaded);
        }
      }
      blob = new Blob(chunks, { type: response.headers.get('Content-Type') || 'application/octet-stream' });
    } finally {
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
    }
  } else {
    blob = await response.blob();
  }
  if (blob.size <= 0) throw new Error('中央服务返回了空文件，下载未保存');

  return {
    blob,
    fileName: parseDownloadFileName(response.headers.get('Content-Disposition'), `nginx-instance-${instanceId}.tar.gz`),
    baseRoot: decodeResponseHeader(response.headers.get('X-Nginx-Base-Root')),
    scriptPath: decodeResponseHeader(response.headers.get('X-Nginx-Script-Path')),
  };
}

/** 获取托管 Nginx 下一个可用端口 */
export const getNextNginxRuntimePort = (serverId: number, excludeTargetId = 0) =>
  client.get(`/servers/${serverId}/nginx-runtime/next-port`, { params: excludeTargetId ? { excludeTargetId } : undefined }).then(unwrap<{ port: number }>);

/** 获取 Nginx 实例下一个可用端口 */
export const getNextNginxInstancePort = (instanceId: number, excludeTargetId = 0) =>
  client.get(`/nginx-instances/${instanceId}/next-port`, { params: excludeTargetId ? { excludeTargetId } : undefined }).then(unwrap<{ port: number }>);

/** 获取部署目标列表 */
export const listDeployTargets = (params?: DeployTargetQuery, signal?: AbortSignal) => client.get('/targets', { params, signal, timeout: CENTRAL_LIST_READ_TIMEOUT_MS }).then(unwrap<DeployTarget[]>);

/** 创建部署目标 */
export const createDeployTarget = (payload: DeployTargetPayload) => client.post('/targets', payload).then(unwrap<DeployTarget>);

/** 更新部署目标 */
export const updateDeployTarget = (id: number, payload: DeployTargetPayload) => client.put(`/targets/${id}`, payload).then(unwrap<DeployTarget>);

/** 获取部署目标的目录清理预览（用于清空后替换发布前的二次确认） */
export const getTargetCleanupPreview = (targetId: number, signal?: AbortSignal) =>
  client.get(`/targets/${targetId}/cleanup-preview`, { signal }).then(unwrap<DeployTargetCleanupPreview>);

/** 删除部署目标 */
export const deleteDeployTarget = (id: number, expectedName: string) => client.delete(`/targets/${id}`, { params: { expectedName } });

/** 获取中央 API 的发布记录列表。 */
export const listDeployRecords = (params?: DeployRecordQuery, gitlabToken = '', gitlabHost = '', signal?: AbortSignal) =>
  client
    .get('/records', { params, signal, timeout: CENTRAL_LIST_READ_TIMEOUT_MS, headers: gitlabToken ? { 'X-GitLab-Token': gitlabToken, 'X-GitLab-Host': gitlabHost } : undefined })
    .then(unwrap<DeployRecordPage>);

/** 获取中央 API 的发布记录详情。 */
export const getDeployRecord = (recordId: number, gitlabToken = '', gitlabHost = '') =>
  client
    .get(`/records/${recordId}`, { headers: gitlabToken ? { 'X-GitLab-Token': gitlabToken, 'X-GitLab-Host': gitlabHost } : undefined })
    .then(unwrap<DeployRecord>);

/** Nginx 配置文件读取结果 */
export interface NginxConfReadResult {
  /** 配置文件路径（服务端解析） */
  path: string;
  /** 文件内容 */
  content: string;
  /** 内容 sha256，保存时作为 expectedSha256 乐观锁基线 */
  sha256?: string;
  /** 文件是否存在 */
  exists?: boolean;
  /** 内容不是合法 UTF-8（例如 GBK 注释），展示可能乱码 */
  encodingWarning?: boolean;
}

/** Nginx 配置文件保存参数 */
export interface NginxConfSaveOptions {
  /** 打开时的线上内容摘要；线上已被修改时后端返回 409 NGINX_CONF_CHANGED */
  expectedSha256?: string;
  /** 从历史版本恢复时的备份文件名，仅用于审计 */
  restoredFrom?: string;
}

/** Nginx 配置文件保存结果 */
export interface NginxConfSaveResult {
  backupPath: string;
  testOutput: string;
  skipped?: boolean;
  reloadOutput?: string;
  /** 保存后线上内容摘要 */
  sha256?: string;
}

/** Nginx 配置历史备份条目 */
export interface NginxConfHistoryItem {
  /** 备份文件名（如 nginx.conf.bak.20261112083005） */
  name: string;
  /** 文件名前缀之后的部分 */
  suffix: string;
  /** yuyan = 平台生成（.bak.<14 位 UTC 时间>）；external = 其他命名 */
  source: 'yuyan' | 'external';
  /** 文件名中解析出的 UTC 时间（ISO），外部备份为空 */
  createdAt: string;
  /** 文件修改时间（ISO） */
  mtime: string;
  /** 文件大小（字节） */
  size: number;
}

/** Nginx 配置历史列表 */
export interface NginxConfHistoryList {
  path: string;
  dir: string;
  base: string;
  /** 平台备份保留份数 */
  keep: number;
  items: NginxConfHistoryItem[];
  truncated: boolean;
  current: { exists: boolean; sha256: string; size: number };
}

/** 单个历史版本内容 */
export interface NginxConfHistoryContent extends NginxConfHistoryItem {
  path: string;
  content: string;
  sha256: string;
  encodingWarning?: boolean;
}

/** 读取 Nginx 配置文件 */
export const readNginxConf = (targetId: number, signal?: AbortSignal) =>
  client.get(`/targets/${targetId}/nginx-conf`, { signal }).then(unwrap<NginxConfReadResult>);

/** 保存 Nginx 配置文件 */
export const saveNginxConf = (targetId: number, content: string, reload = true, options: NginxConfSaveOptions = {}) =>
  client
    .put(`/targets/${targetId}/nginx-conf`, {
      content,
      reload,
      ...(options.expectedSha256 ? { expectedSha256: options.expectedSha256 } : {}),
      ...(options.restoredFrom ? { restoredFrom: options.restoredFrom } : {}),
    })
    .then(unwrap<NginxConfSaveResult>);

/** 列出 Nginx 配置文件历史备份 */
export const listNginxConfHistory = (targetId: number, signal?: AbortSignal) =>
  client.get(`/targets/${targetId}/nginx-conf/history`, { signal }).then(unwrap<NginxConfHistoryList>);

/** 读取单个 Nginx 配置历史备份 */
export const readNginxConfHistoryItem = (targetId: number, name: string, signal?: AbortSignal) =>
  client
    .get(`/targets/${targetId}/nginx-conf/history/${encodeURIComponent(name)}`, { signal })
    .then(unwrap<NginxConfHistoryContent>);

/** 中央库备份配置 */
export interface CentralBackupSettings {
  serverId: number | null;
  serverName: string;
  serverHost: string;
  serverPort: number | null;
  remoteDir: string;
  enabled: boolean;
  scheduleTime: string;
  updatedBy: string;
  updatedAt: string;
}

/** 中央库最近一次备份执行记录 */
export interface CentralBackupLastRun {
  runId?: string;
  runAt: string;
  status: 'success' | 'failed' | 'running' | '';
  trigger: 'schedule' | 'manual' | '';
  operator: string;
  fileName: string;
  fileSize: number;
  sha256: string;
  error: string;
  durationMs: number;
}

/** 巡检发现的 SSL 证书到期条目 */
export interface NginxConfigPatrolCert {
  serverId: number;
  serverName?: string;
  path: string;
  notAfter: string | null;
}

/** Nginx 配置巡检摘要 */
export interface NginxConfigPatrolSummary {
  runId?: string;
  startedAt: string;
  finishedAt: string;
  servers: number;
  scannedServers?: number;
  failedServers?: number;
  skippedFiles?: number;
  filesChecked: number;
  filesUpdated: number;
  filesSkipped: Array<{ serverId?: number; path: string; reason: string }>;
  failures: Array<{ serverId: number; serverName: string; error: string }>;
  certs: NginxConfigPatrolCert[];
}

/** 中央灾备综合状态 */
export interface CentralBackupStatus {
  settings: CentralBackupSettings;
  last: CentralBackupLastRun;
  lastSuccessAt: string;
  lastSuccessDestination?: Pick<CentralBackupSettings, 'serverId' | 'serverName' | 'serverHost' | 'serverPort' | 'remoteDir'> & { hashVerified: boolean };
  running: boolean;
  patrolRunning: boolean;
  patrol: NginxConfigPatrolSummary | null;
}

/** 中央库备份配置保存参数 */
export interface CentralBackupSettingsPayload {
  serverId: number | null;
  remoteDir: string;
  enabled: boolean;
}

/** 手动触发中央库备份结果 */
export interface CentralBackupRunResult {
  fileName: string;
  fileSize: number;
  sha256: string;
  durationMs: number;
  remoteDir: string;
  warnings?: string[];
}

/** 部署目标 Nginx 配置中央快照 */
export interface TargetNginxCentralSnapshot {
  exists: boolean;
  path: string;
  content?: string;
  sha256?: string;
  size?: number;
  source?: string;
  updatedAt?: string;
  updatedBy?: string;
  certInfo?: Array<{ path: string; notAfter: string | null }>;
}

/** 中央灾备入口探测结果（始终 200，不触发 403）。 */
export interface CentralBackupAccess {
  configured: boolean;
  isSystemAdmin: boolean;
}

/** 探测当前会话是否可使用「中央灾备」抽屉（前端隐藏入口仅作体验，门禁以服务端为准）。 */
export const getCentralBackupAccess = () =>
  client.get('/central-backup/access').then(unwrap<CentralBackupAccess>);

/** 获取中央灾备配置与最近备份/巡检状态 */
export const getCentralBackupStatus = () =>
  client.get('/central-backup').then(unwrap<CentralBackupStatus>);

/** 更新中央库备份配置（仅管理员） */
export const updateCentralBackupSettings = (payload: CentralBackupSettingsPayload) =>
  client.put('/central-backup/settings', payload).then(unwrap<CentralBackupStatus>);

/** 手动触发一次中央库异地备份 */
export const runCentralBackup = () =>
  client.post('/central-backup/run', {}, { timeout: 600_000 }).then(unwrap<CentralBackupRunResult>);

/** 启动后台中央库备份并取得任务标识。 */
export const startCentralBackup = () =>
  client.post('/central-backup/run', {}, { params: { background: 1 } }).then(unwrap<{ runId: string }>);

/** 手动触发一次 Nginx 配置与证书到期巡检 */
export const runNginxConfigPatrol = () =>
  client.post('/central-backup/patrol', {}, { timeout: 180_000 }).then(unwrap<NginxConfigPatrolSummary>);

/** 启动后台巡检并取得任务标识。 */
export const startNginxConfigPatrol = () =>
  client.post('/central-backup/patrol', {}, { params: { background: 1 } }).then(unwrap<{ runId: string }>);

/** 获取部署目标 Nginx 配置中央快照（只读） */
export const getTargetNginxCentralSnapshot = (targetId: number, signal?: AbortSignal) =>
  client.get(`/targets/${targetId}/nginx-conf/central-snapshot`, { signal }).then(unwrap<TargetNginxCentralSnapshot>);

/** 测试 Nginx 配置文件 */
export const testNginxConf = (targetId: number) => client.post(`/targets/${targetId}/nginx-test`).then(unwrap<{ output: string }>);

/** 同步托管 Nginx 站点配置 */
export const syncNginxSite = (targetId: number, options: { force?: boolean; expectedSha256?: string | null } = {}) =>
  client.post(`/targets/${targetId}/nginx-site/sync`, options).then(unwrap<NginxSiteSyncResult>);

/**
 * 获取部署目标运行中的发布进度快照。
 * @param targetId 部署目标 ID
 * @param projectType 项目类型
 * @returns 发布任务进度快照
 */
export async function getTargetDeployProgress(
  targetId: number,
  projectType: DeployTarget['projectType'],
  signal?: AbortSignal,
  options: { timeout?: number } = {},
) {
  if (projectType === 'backend') {
    const data = await client.get('/operations', {
      params: { targetId, status: 'uploading,queued,running', limit: 1 },
      signal,
    }).then(unwrap<{ items: CentralDeployOperation[] }>);
    const operation = data.items[0];
    if (!operation) {
      const error = new Error('当前后端目标没有运行中的中央任务') as Error & { response?: { status: number } };
      error.response = { status: 404 };
      throw error;
    }
    return mapCentralDeployOperation(operation, targetId);
  }
  const url = await getTargetExecutionApiUrl(`/targets/${targetId}/deploy-progress`, projectType);
  try {
    const response = await axios.get(url, { headers: getDeployApiAuthHeaders(), signal, ...(options.timeout ? { timeout: options.timeout } : {}) });
    return unwrap<DeployProgressSnapshot>(response);
  } catch (error: any) {
    if (Number(error?.status || error?.response?.status || 0) === 404) {
      const emptySnapshot: DeployProgressSnapshot = {
        taskId: null,
        targetId,
        action: 'deploy',
        operator: '',
        startedAt: '',
        currentStage: '',
        queued: false,
        queuePosition: 0,
        queuedCount: 0,
        running: false,
        result: null,
        error: null,
        failureCode: '',
        failure: null,
        events: [],
        maxConcurrent: 1,
        runningCount: 0,
      };
      return emptySnapshot;
    }
    throw error;
  }
}

/** 获取当前团队全部运行中部署目标的聚合快照。 */
export const listDeployTargetRuntimeSnapshots = (signal?: AbortSignal) =>
  client.get('/targets/runtime-snapshots', { signal }).then(unwrap<DeployRuntimeSnapshotBatch>);

/**
 * 订阅部署模块实时事件流（SSE），在服务端推送运行态或资源变更时实时回调。
 * @param options 取消信号、连接就绪回调与事件回调
 */
export async function subscribeDeployEvents(options: {
  signal: AbortSignal;
  onReady?: (event: DeployStreamEvent) => void;
  onEvent: (event: DeployStreamEvent, eventName: 'ready' | 'change') => void;
}): Promise<void> {
  const url = await getActiveDeployApiUrl('/events');
  const response = await fetch(url, {
    headers: {
      Accept: 'text/event-stream',
      ...getDeployApiAuthHeaders(),
    },
    signal: options.signal,
  });
  if (!response.ok) {
    const body = await parseJsonOrText(response).catch(() => null);
    const error = new Error(
      typeof body === 'string' ? body : body?.error?.message || body?.error || `部署实时事件流返回 HTTP ${response.status}`,
    ) as Error & { status?: number; response?: { status: number } };
    error.status = response.status;
    error.response = { status: response.status };
    throw error;
  }
  const reader = response.body?.getReader();
  if (!reader) {
    const error = new Error('当前环境不支持 SSE 流式读取') as Error & { status?: number };
    error.status = 501;
    throw error;
  }
  const decoder = new TextDecoder();
  const parser = createSseFrameParser((frame) => {
    if (frame.event !== 'ready' && frame.event !== 'change') return;
    try {
      const event = JSON.parse(frame.data) as DeployStreamEvent;
      if (!Number.isFinite(event.revision) || !Array.isArray(event.domains)) return;
      if (frame.event === 'ready') options.onReady?.(event);
      options.onEvent(event, frame.event);
    } catch {
      /** 忽略单帧解析异常，保持后续长连接可用 */
    }
  });
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) parser.push(decoder.decode(value, { stream: true }));
  }
  parser.push(decoder.decode());
  parser.finish();
  if (!options.signal.aborted) {
    throw new Error('部署实时事件流连接已断开');
  }
}

/**
 * 停止部署目标运行中的发布任务。
 * @param targetId 部署目标 ID
 * @param projectType 项目类型
 * @param identity 用户正在观察的确切任务标识
 */
export async function stopTargetDeploy(
  targetId: number,
  projectType: DeployTarget['projectType'],
  identity: { taskId?: number; operationId?: string; localOperationId?: string }
) {
  if (projectType === 'backend') {
    if (identity.localOperationId) {
      await cancelAgentOperation(identity.localOperationId);
      return;
    }
    if (!identity.operationId) throw new Error('尚未取得发布任务标识，请等待任务开始');
    await client.post(`/operations/${encodeURIComponent(identity.operationId)}/cancel`, {}).then(unwrap<CentralDeployOperation>);
    return;
  }
  if (!identity.taskId) throw new Error('尚未取得发布任务标识，请等待任务开始');
  const url = await getTargetExecutionApiUrl(`/targets/${targetId}/deploy/stop`, projectType);
  await axios.post(url, { taskId: identity.taskId }, { headers: getDeployApiAuthHeaders() }).then(unwrap<DeployProgressSnapshot>);
}

/** 检测后端项目配置 */
export const inspectBackendTarget = (targetId: number, branch?: string, gitlabToken = '') =>
  client
    .post(`/targets/${targetId}/inspect`, { branch }, { headers: gitlabToken ? { 'X-GitLab-Token': gitlabToken } : undefined })
    .then(unwrap<BackendProjectInspection>);

/** 后端服务状态查询选项 */
export interface BackendServiceStatusOptions {
  /** 绕过中央状态缓存，强制 SSH 实时探测 */
  fresh?: boolean;
  /** 取消信号 */
  signal?: AbortSignal;
}

/**
 * 获取后端服务真实状态。
 * @description 中央服务按目标缓存探测结果并合并并发请求；部署、启停、回滚、编辑目标后会自动失效缓存。
 * @param targetId 部署目标 ID
 * @param options 查询选项
 * @returns 后端服务运行状态
 */
export const getBackendServiceStatus = (targetId: number, options: BackendServiceStatusOptions = {}) =>
  client
    .get(`/targets/${targetId}/service-status`, {
      params: options.fresh ? { fresh: 1 } : undefined,
      signal: options.signal,
    })
    .then(unwrap<BackendServiceRuntimeStatus>);

/** 执行后端服务启停 */
export const runBackendServiceAction = (targetId: number, action: 'start' | 'stop' | 'restart') =>
  client.post(`/targets/${targetId}/service-actions/${action}`).then(unwrap<BackendServiceRuntimeStatus>);

/** 执行后端服务启停并订阅实时进度 */
export async function runBackendServiceActionWithProgress(
  targetId: number,
  action: 'start' | 'stop' | 'restart',
  options: DeployProgressOptions = {}
): Promise<BackendServiceRuntimeStatus> {
  const response = await fetchDeployProgress(await getActiveDeployApiUrl(`/targets/${targetId}/service-actions/${action}?stream=1`), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/x-ndjson', ...getDeployApiAuthHeaders() },
    body: JSON.stringify({}),
    signal: options.signal,
  });
  return consumeProgressStream<BackendServiceRuntimeStatus>(response, options);
}

/** 获取后端服务日志 */
export const getBackendServiceLogs = (targetId: number, lines = 500) =>
  client.get(`/targets/${targetId}/service-logs`, { params: { lines } }).then(unwrap<{ content: string; lines: number; path: string }>);

/** 获取目标最新 OpenAPI 元数据 */
export const getLatestTargetOpenApi = (targetId: number, branch?: string) =>
  getLatestDesktopOpenApi(targetId, branch) as Promise<OpenApiArtifact>;

/** 读取 OpenAPI 内容 */
export const getOpenApiArtifactContent = (artifactId: string | number) =>
  readDesktopOpenApi(artifactId).then((result) => result.content);

/** 解析 JSON 或文本响应 */
const parseJsonOrText = async (response: Response) => {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
};

/**
 * 解析下载响应文件名。
 * @param disposition Content-Disposition 响应头
 * @param fallback 兜底文件名
 * @returns 下载文件名
 */
function parseDownloadFileName(disposition: string | null, fallback: string) {
  const value = disposition || '';
  const utf8Match = value.match(/filename\*=UTF-8''([^;]+)/i);
  if (utf8Match?.[1]) return decodeResponseHeader(utf8Match[1]) || fallback;
  const plainMatch = value.match(/filename="?([^";]+)"?/i);
  return plainMatch?.[1] || fallback;
}

/**
 * 解码响应头值。
 * @param value 响应头原始值
 * @returns 解码后的值
 */
function decodeResponseHeader(value: string | null) {
  if (!value) return '';
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** 消费 NDJSON 流 */
async function consumeProgressStreamOnce<T extends DeployTaskResult = DeployRecord>(response: Response, options: DeployProgressOptions): Promise<T> {
  if (!response.ok) {
    const data = await parseJsonOrText(response);
    const { code, message } = extractApiErrorInfo(data);
    const error = new Error(typeof data === 'string' ? data : message || '请求失败') as Error & {
      status?: number;
      data?: unknown;
      code?: string;
      details?: unknown;
    };
    error.status = response.status;
    error.data = data;
    if (code) error.code = code;
    if (data && typeof data === 'object') error.details = data.details ?? data.error?.details;
    throw error;
  }

  if (!response.body) {
    const data = await parseJsonOrText(response);
    return data?.data as T;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let result: T | null = null;

  const consumeLine = (rawLine: string) => {
    const line = rawLine.trim();
    if (!line) return;
    const event = JSON.parse(line) as DeployProgressEvent;
    options.onEvent?.(event);
    if (event.type === 'result') result = event.data as T;
    if (event.type === 'error') {
      throw Object.assign(new Error(event.message || '操作失败'), {
        code: 'DEPLOY_EXECUTION_FAILED',
        ...(event.failure ? { failure: event.failure } : {}),
        ...(event.code ? { failureCode: event.code } : {}),
      });
    }
  };

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let newlineIndex = buffer.indexOf('\n');
    while (newlineIndex >= 0) {
      const rawLine = buffer.slice(0, newlineIndex);
      buffer = buffer.slice(newlineIndex + 1);
      consumeLine(rawLine);
      newlineIndex = buffer.indexOf('\n');
    }
  }
  buffer += decoder.decode();
  if (buffer.trim()) consumeLine(buffer);
  if (!result) throw Object.assign(new Error('进度连接已结束，尚未收到执行结果'), { code: 'PROGRESS_DISCONNECTED' });
  return result;
}

/** 消费任务流，断线后只读取同一持久化任务，不重放执行请求。 */
export async function consumeProgressStream<T extends DeployTaskResult = DeployRecord>(response: Response, options: DeployProgressOptions): Promise<T> {
  let taskId = options.taskId;
  let targetId = options.targetId;
  let confirmedResult: T | undefined;
  try {
    return await consumeProgressStreamOnce<T>(response, {
      ...options,
      onEvent(event) {
        taskId = event.taskId ?? taskId;
        targetId = event.targetId ?? targetId;
        if (event.type === 'result') confirmedResult = event.data as T;
        options.onEvent?.(event);
      },
    });
  } catch (error) {
    if (options.signal?.aborted || isReadCancelled(error)) throw error;
    if (confirmedResult) return confirmedResult;
    if (!isRecoverableReadError(error) && (error as { code?: string }).code !== 'PROGRESS_DISCONNECTED') throw error;
    options.onConnection?.(true);
    if (!taskId || !targetId) throw new DeployResultUnconfirmed();
    return recoverKnownDeployTask<T>(taskId, targetId, options);
  }
}

/** 使用已经确认的任务标识恢复观察，终态事件只发送一次。 */
async function recoverKnownDeployTask<T extends DeployTaskResult>(taskId: number, targetId: number, options: DeployProgressOptions): Promise<T> {
  let emittedResult = false;
  const result = await reconcileDeployTask<T>(async (signal) => {
    return client.get(`/targets/${targetId}/deploy-tasks/${taskId}`, { signal, timeout: 5000 }).then(unwrap<DeployProgressSnapshot>) as Promise<DeployProgressSnapshot & { result: T | null }>;
  }, {
    signal: options.signal,
    onConnection: options.onConnection,
    onSnapshot(snapshot) {
      for (const event of (snapshot as DeployProgressSnapshot).events || []) {
        if (event.type === 'result') emittedResult = true;
        options.onEvent?.(event);
      }
    },
  });
  if (!emittedResult) options.onEvent?.({ type: 'result', data: result, timestamp: new Date().toISOString() });
  return result;
}

/** 执行流式请求只发送一次；未收到任务标识前断线，结果必须待确认。 */
export async function fetchDeployProgress(url: string, init: RequestInit): Promise<Response> {
  try { return await fetch(url, init); }
  catch (error) {
    if (init.signal?.aborted || isReadCancelled(error)) throw error;
    if (isRecoverableReadError(error)) throw new DeployResultUnconfirmed();
    throw error;
  }
}

/** 生成 OpenAPI 并订阅进度 */
export async function generateTargetOpenApiWithProgress(
  targetId: number,
  payload: { branch?: string; force?: boolean; gitlabToken?: string },
  options: DeployProgressOptions = {}
): Promise<OpenApiArtifact> {
  let emittedLogCount = 0;
  return generateOpenApiFromDesktop(targetId, payload, {
    signal: options.signal,
    onOperation(operation) {
      options.onLocalOperation?.(operation.id);
      if (operation.progress) {
        options.onEvent?.({ type: 'stage', ...operation.progress, timestamp: new Date().toISOString() });
      }
      for (const log of operation.logs.slice(emittedLogCount)) {
        const level: 'info' | 'success' | 'warn' | 'error' = ['success', 'warn', 'error'].includes(log.level)
          ? log.level as 'success' | 'warn' | 'error'
          : 'info';
        options.onEvent?.({ type: 'log', level, stage: log.stage, source: log.source, code: log.code, message: log.message, timestamp: log.timestamp });
      }
      emittedLogCount = operation.logs.length;
    },
  });
}

/**
 * 执行发布。
 * @param targetId 部署目标 ID
 * @param projectType 项目类型
 * @param payload 发布参数
 * @param options 流式进度配置
 * @returns 发布记录
 */
export async function deployTargetWithProgress(
  targetId: number,
  projectType: DeployTarget['projectType'],
  payload: DeployTargetPublishPayload,
  options: DeployProgressOptions = {}
) {
  if (projectType === 'backend') {
    let emittedLogCount = 0;
    const operation = await deployBackendTargetFromDesktop(targetId, payload.branch, {
      signal: options.signal,
      onConnection: options.onConnection,
      onOperation(current) {
        options.onLocalOperation?.(current.id);
        if (current.progress) {
          options.onEvent?.({
            type: 'stage',
            stage: current.progress.stage,
            percent: current.progress.percent,
            message: current.progress.message,
            timestamp: new Date().toISOString(),
          });
        }
        for (const log of current.logs.slice(emittedLogCount)) {
          const level: 'info' | 'success' | 'warn' | 'error' = ['success', 'warn', 'error'].includes(log.level)
            ? log.level as 'success' | 'warn' | 'error'
            : 'info';
          options.onEvent?.({ type: 'log', level, stage: log.stage || '', source: log.source, code: log.code, message: log.message, timestamp: log.timestamp });
        }
        emittedLogCount = current.logs.length;
      },
    });
    if (operation.status === 'cancelled') {
      return { status: 'stopped', message: operation.error?.message || '发布任务已停止' } as DeployTaskResult;
    }
    if (operation.error?.code === 'central_result_unconfirmed' && operation.result?.centralOperationId) {
      options.onConnection?.(true);
      const confirmed = await reconcileDeployTask<DeployTaskResult>(async (signal) => {
        const central = await client.get(`/operations/${operation.result?.centralOperationId}`, { signal, timeout: 5000 }).then(unwrap<CentralDeployOperation>);
        return mapCentralDeployOperation(central, targetId);
      }, { signal: options.signal, onConnection: options.onConnection });
      options.onEvent?.({ type: 'result', data: confirmed, timestamp: new Date().toISOString() });
      return confirmed;
    }
    const result = operation.result as { record?: DeployRecord } | undefined;
    const record = (result?.record || operation.result) as DeployRecord;
    options.onEvent?.({ type: 'result', data: record, timestamp: new Date().toISOString() });
    return record;
  }
  const response = await fetchDeployProgress(await getTargetExecutionApiUrl(`/targets/${targetId}/deploy?stream=1`, projectType), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/x-ndjson', ...getDeployApiAuthHeaders() },
    body: JSON.stringify(payload),
    signal: options.signal,
  });
  return consumeProgressStream(response, options);
}

/**
 * 订阅部署目标运行中的发布进度。
 * @param targetId 部署目标 ID
 * @param projectType 项目类型
 * @param options 流式进度配置
 * @returns 发布任务结果
 */
export async function subscribeTargetDeployProgress(
  targetId: number,
  projectType: DeployTarget['projectType'],
  options: DeployProgressOptions = {}
) {
  if (projectType === 'backend') {
    const initial = options.operationId ? { operationId: options.operationId }
      : await recoverCentralRead((signal) => getTargetDeployProgress(targetId, projectType, signal), { signal: options.signal });
    let lastStageKey = '';
    const result = await reconcileDeployTask<DeployTaskResult>(async (signal) => {
      const operation = await client.get(`/operations/${initial.operationId}`, { signal, timeout: 5000 }).then(unwrap<CentralDeployOperation>);
      return mapCentralDeployOperation(operation, targetId);
    }, {
      signal: options.signal,
      onConnection: options.onConnection,
      onSnapshot(snapshot) {
        for (const event of (snapshot as DeployProgressSnapshot).events) {
          const key = event.type === 'stage' ? `${event.stage}:${event.percent}:${event.message}` : JSON.stringify(event);
          if (key !== lastStageKey) options.onEvent?.(event);
          lastStageKey = key;
        }
      },
    });
    options.onEvent?.({ type: 'result', data: result, timestamp: new Date().toISOString() });
    return result;
  }

  try {
    const response = await fetchDeployProgress(await getTargetExecutionApiUrl(`/targets/${targetId}/deploy-progress?stream=1${options.taskId ? `&taskId=${options.taskId}` : ''}${options.afterSeq ? `&afterSeq=${options.afterSeq}` : ''}`, projectType), {
      method: 'GET',
      headers: { Accept: 'application/x-ndjson', ...getDeployApiAuthHeaders() },
      signal: options.signal,
    });
    return await consumeProgressStream(response, { ...options, targetId });
  } catch (error) {
    if (options.taskId && ((error instanceof DeployResultUnconfirmed && !error.resume) || (error as { status?: number }).status === 404)) {
      return recoverKnownDeployTask(options.taskId, targetId, options);
    }
    throw error;
  }
}

/**
 * 执行回滚。
 * @param recordId 发布记录 ID
 * @param projectType 项目类型
 * @param payload 回滚参数
 * @param options 流式进度配置
 * @returns 回滚后的发布记录
 */
export async function rollbackRecordWithProgress(
  recordId: number,
  projectType: DeployTarget['projectType'],
  payload: { operator?: string },
  options: DeployProgressOptions = {}
) {
  const response = await fetchDeployProgress(await getTargetExecutionApiUrl(`/records/${recordId}/rollback?stream=1`, projectType), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/x-ndjson', ...getDeployApiAuthHeaders() },
    body: JSON.stringify(payload),
    signal: options.signal,
  });
  return consumeProgressStream(response, options);
}

/**
 * 执行撤销回滚。
 * @param recordId 发布记录 ID
 * @param projectType 项目类型
 * @param payload 撤销回滚参数
 * @param options 流式进度配置
 * @returns 撤销回滚后的发布记录
 */
export async function undoRollbackRecordWithProgress(
  recordId: number,
  projectType: DeployTarget['projectType'],
  payload: { operator?: string },
  options: DeployProgressOptions = {}
) {
  const response = await fetchDeployProgress(await getTargetExecutionApiUrl(`/records/${recordId}/undo-rollback?stream=1`, projectType), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/x-ndjson', ...getDeployApiAuthHeaders() },
    body: JSON.stringify(payload),
    signal: options.signal,
  });
  return consumeProgressStream(response, options);
}

let activeLocalServerUrl: string | null = null;

/** 本地辅助服务状态。 */
export interface LocalServerStatus {
  port: number;
  pid?: number | null;
  running: boolean;
  status: 'idle' | 'starting' | 'running' | 'error' | string;
  nodePath?: string | null;
  lastError?: string | null;
  lastOutput?: string;
}

/** 本地辅助服务不可用错误。 */
export class LocalServerUnavailableError extends Error {
  /** Tauri 原生侧返回的本地服务状态 */
  status?: LocalServerStatus;

  /**
   * 创建本地服务不可用错误。
   * @param message 错误消息
   * @param status 本地服务状态
   */
  constructor(message: string, status?: LocalServerStatus) {
    super(message);
    this.name = 'LocalServerUnavailableError';
    this.status = status;
  }
}

/** 判断是否为本地辅助服务不可用错误。 */
export const isLocalServerUnavailableError = (error: unknown): error is LocalServerUnavailableError => {
  return error instanceof LocalServerUnavailableError || (error as { name?: string })?.name === 'LocalServerUnavailableError';
};

/**
 * 获取显式配置的本地辅助服务地址。
 * @returns 本地辅助服务基础地址
 */
const getConfiguredLocalServerUrl = () => {
  const configuredUrl = String(import.meta.env.VITE_LOCAL_SERVER_URL || '').trim();
  return configuredUrl.replace(/\/$/, '');
};

/**
 * 动态解析当前客户端本地服务地址。
 * @description Tauri 环境下向 Rust 查询动态端口；浏览器调试环境需显式配置 VITE_LOCAL_SERVER_URL
 */
async function getActiveLocalServerUrl(): Promise<string> {
  if (activeLocalServerUrl) {
    return activeLocalServerUrl;
  }

  // 1. 优先读取显式配置的本地服务地址（如 VITE_LOCAL_SERVER_URL），以便于本地联调与指定端口
  const configuredUrl = getConfiguredLocalServerUrl();
  if (configuredUrl) {
    try {
      await axios.get(`${configuredUrl}/health`, { timeout: 1000 });
      activeLocalServerUrl = configuredUrl;
      return activeLocalServerUrl;
    } catch (e) {
      console.warn('[Port Detector] VITE_LOCAL_SERVER_URL 配置的本地服务不可用，将尝试自动探测', e);
    }
  }

  const isTauri = typeof window !== 'undefined' && (window as any).__TAURI_INTERNALS__ !== undefined;
  let localServerError: LocalServerUnavailableError | null = null;

  // 2. 如果没有有效的手动配置，且在 Tauri 环境中，则自动向 Rust 探测内嵌 Node 端口
  if (isTauri) {
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      const status = await invoke<LocalServerStatus>('get_local_server_status');
      if (status?.running && status.port) {
        const baseUrl = `http://127.0.0.1:${status.port}`;
        await axios.get(`${baseUrl}/health`, { timeout: 1200 });
        activeLocalServerUrl = baseUrl;
        return activeLocalServerUrl;
      }
      const detail = status?.lastError || status?.lastOutput || '本地服务仍在启动或已进入降级模式';
      localServerError = new LocalServerUnavailableError(`本地辅助服务未就绪：${detail}`, status);
    } catch (e) {
      if (isLocalServerUnavailableError(e)) {
        localServerError = e;
      } else {
        localServerError = new LocalServerUnavailableError(
          `本地辅助服务健康检查失败：${e instanceof Error ? e.message : String(e || '未知错误')}`
        );
      }
      console.warn('[Port Detector] 本地辅助服务不可用', e);
    }
  }

  if (localServerError) {
    throw localServerError;
  }
  throw new LocalServerUnavailableError('未找到可用的本地辅助服务地址，请在桌面端内使用，或为浏览器调试配置 VITE_LOCAL_SERVER_URL');
}

/**
 * 获取普通部署业务的中央 API 根地址。
 * @description 不再根据 URL 猜测并回退本地 SQLite；设备能力必须显式调用本机辅助 API。
 * @returns {Promise<string>} 部署 API 根地址
 */
async function getActiveDeployApiBase(): Promise<string> {
  if (!isTauri()) return getApiBase('/deploy-api');
  const session = getCachedSecureAccount();
  if (hasUsableCentralSession(session)) {
    return getApiBase('/deploy-api/v2');
  }
  return getApiBase('/deploy-api');
}

/**
 * 构建当前模式的部署 API 完整地址。
 * @param path 部署 API 内部路径
 * @returns 完整请求地址
 */
export async function getActiveDeployApiUrl(path: string): Promise<string> {
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  const base = await getActiveDeployApiBase();
  return `${base}${normalizedPath}`;
}

/**
 * 按项目类型构建发布任务 API 地址。
 * @description 前端项目始终在中央发布服务器执行；后端项目在桌面端使用本地构建服务。
 * @param path 发布任务 API 路径
 * @param projectType 项目类型
 * @returns 完整请求地址
 */
async function getTargetExecutionApiUrl(path: string, projectType: DeployTarget['projectType']): Promise<string> {
  void projectType;
  return getActiveDeployApiUrl(path);
}

/**
 * 构建本机辅助服务 API 地址。
 * @param path - deploy-api 路径
 * @returns 本机辅助服务完整 URL
 */
async function getLocalDeployApiUrl(path: string): Promise<string> {
  const baseUrl = await getActiveLocalServerUrl();
  return buildLocalDeployApiUrl(baseUrl, path);
}

/**
 * 向内网发布服务器代理接口查询新版本信息
 * @description Token 由内网服务器环境变量 GITHUB_TOKEN 统一管理，前端无需传递
 * @param {string} currentVersion - 当前软件版本号
 * @param {string} platform - 客户端系统类型
 * @param {string} arch - 客户端 CPU 架构
 * @param {string} channel - 更新通道
 */
export type AppUpdateCacheState = 'ready' | 'preparing' | 'missing' | 'failed';

/** 更新包内网缓存状态。 */
export interface AppUpdateCacheStatus {
  status: AppUpdateCacheState;
  progress: number;
  downloadedBytes: number;
  totalBytes: number | null;
  bytesPerSecond: number;
  remainingSeconds: number | null;
  retryCount: number;
  error: string | null;
  etag?: string;
  upstreamSource?: string;
  statusUrl?: string;
  downloadUrl?: string;
}

/** 桌面端更新检测结果。 */
export interface AppUpdateCheckResult {
  hasUpdate: boolean;
  version?: string;
  latestVersion?: string;
  notes?: string;
  updateLogs?: string;
  url?: string;
  downloadUrl?: string;
  filename?: string;
  assetId?: string;
  size?: number;
  sha256?: string;
  signature?: string;
  etag?: string;
  channel?: string;
  target?: string;
  source?: 'manifest' | 'github-release' | 'public-fallback';
  cache?: AppUpdateCacheStatus;
  message?: string;
}

/** 查询桌面端更新信息的可选控制参数。 */
export interface CheckAppUpdateOptions {
  /** 单次请求超时时间（毫秒） */
  timeoutMs?: number;
  /** 是否绕过服务端短 TTL 缓存执行一次条件校验 */
  forceRefresh?: boolean;
}

/** 查询桌面端更新信息。 */
export const checkAppUpdateFromServer = (
  currentVersion: string,
  platform: string,
  arch: string,
  channel = 'stable',
  options: CheckAppUpdateOptions = {}
): Promise<AppUpdateCheckResult> => {
  const params: Record<string, string | number> = {
    currentVersion,
    platform,
    arch,
    channel,
    cacheAware: 1,
    updaterCapable: 1,
  };
  if (options.forceRefresh) params.forceRefresh = 1;
  return axios.get(getApiBase('/deploy-api/app-update/check'), {
    params,
    headers: getDeployApiAuthHeaders(),
    timeout: options.timeoutMs ?? 8_000,
  }).then((res) => {
    const data = res.data as AppUpdateCheckResult;
    if (data && data.downloadUrl && !data.downloadUrl.startsWith('http')) {
      data.downloadUrl = getApiBase(data.downloadUrl);
    }
    if (data && data.url && !data.url.startsWith('http')) {
      data.url = getApiBase(data.url);
    }
    if (data?.cache?.statusUrl && !data.cache.statusUrl.startsWith('http')) {
      data.cache.statusUrl = getApiBase(data.cache.statusUrl);
    }
    return data;
  });
};

/**
 * 查询更新包内网缓存准备状态。
 * @param statusUrl - check 接口返回的缓存状态地址
 * @param options - 可选重试与超时控制
 * @returns 最新缓存状态
 */
export const getAppUpdateCacheStatus = (
  statusUrl: string,
  options: { retry?: boolean; timeoutMs?: number } = {}
): Promise<AppUpdateCacheStatus> => {
  const url = statusUrl.startsWith('http') ? statusUrl : getApiBase(statusUrl);
  return axios.get(url, {
    params: options.retry ? { retry: 1 } : undefined,
    headers: getDeployApiAuthHeaders(),
    timeout: options.timeoutMs ?? 8_000,
  }).then((res) => {
    const data = res.data as AppUpdateCacheStatus;
    if (data.downloadUrl && !data.downloadUrl.startsWith('http')) {
      data.downloadUrl = getApiBase(data.downloadUrl);
    }
    if (data.statusUrl && !data.statusUrl.startsWith('http')) {
      data.statusUrl = getApiBase(data.statusUrl);
    }
    return data;
  });
};

/**
 * 查询桌面端离线安装包（.dmg / .exe）下载地址与最新版本信息。
 * @description 专供内网网页版（Web）引导下载桌面端使用，不请求带签名的 .app.tar.gz Updater 资源。
 * @param platform - 目标操作系统 'darwin' | 'windows'
 * @param arch - 目标 CPU 架构 'aarch64' | 'x86_64'
 * @param channel - 发布渠道，默认 'stable'
 * @returns 安装包信息与下载链接
 */
export const fetchDesktopInstallerInfo = (
  platform: string,
  arch: string,
  channel = 'stable'
): Promise<AppUpdateCheckResult> => {
  return axios.get(getApiBase('/deploy-api/app-update/check'), {
    params: {
      currentVersion: '0.0.0',
      platform,
      arch,
      channel,
      cacheAware: 0,
      updaterCapable: 0,
    },
    headers: getDeployApiAuthHeaders(),
    timeout: 10_000,
  }).then((res) => {
    const data = res.data as AppUpdateCheckResult;
    if (data && data.downloadUrl && !data.downloadUrl.startsWith('http')) {
      data.downloadUrl = getApiBase(data.downloadUrl);
    }
    if (data && data.url && !data.url.startsWith('http')) {
      data.url = getApiBase(data.url);
    }
    return data;
  });
};

/** JDK 配置 */
export interface BuildJdk {
  id: number;
  name: string;
  homePath: string;
  javaVersion: string;
  majorVersion: number;
  vendor: string;
  arch: string;
  status: 'unknown' | 'available' | 'unavailable';
  statusOutput: string;
  lastCheckedAt: string;
  remark?: string;
  createdAt: string;
  updatedAt: string;
}

/** JDK 保存参数 */
export interface BuildJdkPayload {
  name: string;
  homePath: string;
  remark?: string;
}

/** 获取 JDK 列表 */
export const listDeployJdks = (): Promise<BuildJdk[]> => {
  return getLocalDeployApiUrl('/jdks').then((url) => axios.get(url).then(unwrap<BuildJdk[]>));
};

/** 新增 JDK 配置 */
export const createDeployJdk = (payload: BuildJdkPayload): Promise<BuildJdk> => {
  return getLocalDeployApiUrl('/jdks').then((url) => axios.post(url, payload).then(unwrap<BuildJdk>));
};

/** 更新 JDK 配置 */
export const updateDeployJdk = (id: number, payload: BuildJdkPayload): Promise<BuildJdk> => {
  return getLocalDeployApiUrl(`/jdks/${id}`).then((url) => axios.put(url, payload).then(unwrap<BuildJdk>));
};

/** 删除 JDK 配置 */
export const deleteDeployJdk = (id: number): Promise<{ deletedJdks: number }> => {
  return getLocalDeployApiUrl(`/jdks/${id}`).then((url) => axios.delete(url).then(unwrap<{ deletedJdks: number }>));
};

/** 检测本机构建 JDK */
export const testDeployJdk = (id: number): Promise<BuildJdk> => {
  return getLocalDeployApiUrl(`/jdks/${id}/test`).then((url) => axios.post(url).then(unwrap<BuildJdk>));
};

/** 扫描并检测本机已安装 JDK */
export const scanLocalDeployJdks = (): Promise<BuildJdk[]> =>
  getLocalDeployApiUrl('/jdks/scan').then((url) => axios.post(url).then(unwrap<BuildJdk[]>));

/** 获取服务器 Java 运行时 */
export const listServerJavaRuntimes = (serverId: number): Promise<ServerJavaRuntime[]> =>
  client.get(`/servers/${serverId}/java-runtimes`).then(unwrap<ServerJavaRuntime[]>);

/** 新增服务器 Java 运行时 */
export const createServerJavaRuntime = (serverId: number, payload: { name: string; homePath: string }): Promise<ServerJavaRuntime> =>
  client.post(`/servers/${serverId}/java-runtimes`, payload).then(unwrap<ServerJavaRuntime>);

/** 扫描服务器 Java 运行时 */
export const scanServerJavaRuntimes = (serverId: number): Promise<ServerJavaRuntime[]> =>
  client.post(`/servers/${serverId}/java-runtimes/scan`).then(unwrap<ServerJavaRuntime[]>);

/** 检测服务器 Java 运行时 */
export const testServerJavaRuntime = (id: number): Promise<ServerJavaRuntime> =>
  client.post(`/java-runtimes/${id}/test`).then(unwrap<ServerJavaRuntime>);

/** 删除服务器 Java 运行时 */
export const deleteServerJavaRuntime = (id: number): Promise<{ deletedRuntimes: number }> =>
  client.delete(`/java-runtimes/${id}`).then(unwrap<{ deletedRuntimes: number }>);

/** 获取共享环境依赖配置 */
export const listDeployEnvironments = (): Promise<DeployEnvironment[]> =>
  client.get('/environments').then(unwrap<DeployEnvironment[]>);

/** 新增共享环境依赖配置 */
export const createDeployEnvironment = (payload: DeployEnvironmentPayload): Promise<DeployEnvironment> =>
  client.post('/environments', payload).then(unwrap<DeployEnvironment>);

/** 更新共享环境依赖配置 */
export const updateDeployEnvironment = (id: number, payload: DeployEnvironmentPayload): Promise<DeployEnvironment> =>
  client.put(`/environments/${id}`, payload).then(unwrap<DeployEnvironment>);

/** 删除共享环境依赖配置 */
export const deleteDeployEnvironment = (id: number): Promise<{ deletedEnvironments: number }> =>
  client.delete(`/environments/${id}`).then(unwrap<{ deletedEnvironments: number }>);

/** 远程文件系统作用域允许根 */
export interface RemoteFsRoot {
  id: string;
  label: string;
  path: string;
  isDefault?: boolean;
}

/** 远程文件/目录条目 */
export interface RemoteFsEntry {
  name: string;
  path: string;
  type: 'directory' | 'file' | 'symlink' | 'parent_dir';
  extension?: string;
  size: number | null;
  mtime: number | null;
  permissions?: string;
  readable?: boolean;
}

/** 远程目录读取结果 */
export interface RemoteFsListResult {
  currentPath: string;
  rootPath: string;
  isAtRoot: boolean;
  truncated: boolean;
  totalEntries?: number;
  offset?: number;
  pageSize?: number;
  nextOffset?: number | null;
  entries: RemoteFsEntry[];
}

/** 远程文件只读预览结果 */
export interface RemoteFsReadResult {
  path: string;
  size: number;
  content: string;
  encoding: string;
  extension: string;
}

/** 远程受控单次命令执行结果 (P2) */
export interface RemoteExecResult {
  command: string;
  cwd: string;
  code: number;
  stdout: string;
  stderr: string;
  durationMs: number;
}

/** 获取服务器远程文件浏览允许根列表 */
export const getServerFsRoots = (serverId: number, signal?: AbortSignal): Promise<{ roots: RemoteFsRoot[] }> =>
  client.get(`/servers/${serverId}/fs/roots`, { signal }).then(unwrap<{ roots: RemoteFsRoot[] }>);

/** 获取服务器指定目录下的文件与目录列表 */
export const listServerFsEntries = (
  serverId: number,
  path?: string,
  options?: { limit?: number; offset?: number; keyword?: string; includeHidden?: boolean; directoryOnly?: boolean; sortField?: string; sortAsc?: boolean },
  signal?: AbortSignal
): Promise<RemoteFsListResult> =>
  client.get(`/servers/${serverId}/fs/list`, { params: { path, ...options }, signal }).then(unwrap<RemoteFsListResult>);

/** 读取服务器远程文本文件进行只读预览 */
export const readServerFsContent = (
  serverId: number,
  path: string,
  options?: { maxBytes?: number }
): Promise<RemoteFsReadResult> =>
  client.get(`/servers/${serverId}/fs/read`, { params: { path, ...options } }).then(unwrap<RemoteFsReadResult>);

/** 执行服务器受控单次远程命令 (P2) */
export const execServerCommand = (
  serverId: number,
  command: string,
  cwd?: string,
  options?: { timeoutMs?: number }
): Promise<RemoteExecResult> =>
  client.post(`/servers/${serverId}/exec`, { command, cwd, ...options }).then(unwrap<RemoteExecResult>);

/**
 * 创建服务器远程文件系统批量下载票据（供批量路径换取短期安全下载凭据，规避 GET URL 超长限制）。
 * @param serverId 服务器 ID
 * @param paths 目标远程绝对路径列表
 * @returns 票据 ID
 */
export const createServerFsDownloadTicket = async (
  serverId: number,
  paths: string[]
): Promise<string> => {
  const result = await client
    .post(`/servers/${serverId}/fs/download-ticket`, { paths })
    .then(unwrap<{ ticket: string; expiresIn: number; count: number }>);
  return result.ticket;
};

/** 远程文件系统预估大小统计明细条目。 */
export interface RemoteFsSizeItem {
  /** 远程绝对路径。 */
  path: string;
  /** 字节数。 */
  bytes: number;
}

/** 远程文件系统大小查询结果。 */
export interface RemoteFsSizeResult {
  /** 排除隐藏文件后的预估总字节数（压缩前）。 */
  totalBytes: number;
  /** 各条目的大小明细。 */
  items: RemoteFsSizeItem[];
  /** 是否因超时未完全统计。 */
  truncated: boolean;
  /** 部分文件不可读或警告信息。 */
  warning?: string;
}

/**
 * 查询远程文件系统指定路径的磁盘占用预估大小（排除隐藏文件后的解压/压缩前体积）。
 * @param serverId 服务器 ID
 * @param paths 目标远程绝对路径列表
 * @param signal 可选的中断信号
 * @returns 预估大小结果
 */
export const getServerFsSize = async (
  serverId: number,
  paths: string[],
  signal?: AbortSignal
): Promise<RemoteFsSizeResult> => {
  return client
    .post(`/servers/${serverId}/fs/size`, { paths }, { signal })
    .then(unwrap<RemoteFsSizeResult>);
};

/**
 * 构建服务器远程文件系统下载 URL（支持单文件、单目录或批量路径）。
 * 统一先通过 POST 获取下载凭据 ticket，再生成短 URL，防止路径过多触发 414/431 并使浏览器原生下载具备鉴权。
 * @param serverId 服务器 ID
 * @param pathOrPaths 目标远程绝对路径、路径列表或直接携带 ticket 的对象
 * @returns 完整下载 URL
 */
export const getServerFsDownloadUrl = async (
  serverId: number,
  pathOrPaths: string | string[] | { ticket: string }
): Promise<string> => {
  const query = new URLSearchParams();

  if (typeof pathOrPaths === 'object' && pathOrPaths !== null && !Array.isArray(pathOrPaths) && 'ticket' in pathOrPaths) {
    query.set('ticket', pathOrPaths.ticket);
  } else if (Array.isArray(pathOrPaths)) {
    if (pathOrPaths.length === 0) {
      throw new Error('下载目标路径不能为空');
    }
    const ticket = await createServerFsDownloadTicket(serverId, pathOrPaths);
    query.set('ticket', ticket);
  } else {
    const rawPath = String(pathOrPaths || '').trim();
    if (!rawPath) {
      throw new Error('下载目标路径不能为空');
    }
    const ticket = await createServerFsDownloadTicket(serverId, [rawPath]);
    query.set('ticket', ticket);
  }

  return getActiveDeployApiUrl(`/servers/${serverId}/fs/download?${query.toString()}`);
};

/**
 * 将远程文件系统流式响应直接写入外部可写流（如 FileSystemWritableFileStream）。
 * 整个过程零内存占用，不产生临时 Blob 或内存缓冲，支持实时字节数回调与 AbortSignal 取消。
 * @param url 携带合法 ticket 的下载 URL
 * @param writable 目标可写流
 * @param onProgress 进度回调函数（已写入总字节数）
 * @param signal 中断信号
 * @returns 下载文件元数据
 */
export async function streamServerFsEntryToWritable(
  url: string,
  writable: WritableStream<Uint8Array>,
  onProgress?: (loaded: number) => void,
  signal?: AbortSignal
): Promise<{ fileName: string }> {
  const response = await fetch(url, {
    signal,
    headers: getDeployApiAuthHeaders(),
  });

  if (!response.ok) {
    const data = await parseJsonOrText(response);
    const errorMessage = typeof data === 'string'
      ? data
      : typeof data?.error === 'string'
        ? data.error
        : data?.error?.message || data?.message || '下载远程文件失败';
    throw new Error(errorMessage);
  }

  if (!response.body) {
    throw new Error('服务器响应体为空，无法流式写入');
  }

  const fileName = parseDownloadFileName(
    response.headers.get('Content-Disposition'),
    'download.tar.gz'
  );

  let loaded = 0;
  const progressStream = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      loaded += chunk.byteLength;
      onProgress?.(loaded);
      controller.enqueue(chunk);
    },
  });

  await response.body.pipeThrough(progressStream, { signal }).pipeTo(writable, { signal });

  return { fileName };
}


