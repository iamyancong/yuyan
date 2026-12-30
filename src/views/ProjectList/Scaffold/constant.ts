export const SCAFFOLD_TIPS = {
  appName: '微应用的英文标识，用于仓库名/包名/容器名前缀。仅小写字母、数字和短横线，必须以字母开头，如 data-service',
  appNameZh: '微应用的用户友好中文名称，将显示在菜单和页面标题中，支持中文、英文、数字和空格',
  port: '本地开发端口号，将写入脚手架项目的 devServer 配置，范围 1-65535，避免与已占用端口冲突',
  activeRule:
    '激活路由前缀，也是子应用在模板中的 VITE_SUB_APP_NAME 来源（去掉开头/）。必须以 / 开头且仅一段路径；允许驼峰或短横线命名，如 /dmDataSource、/data-service、/data-source-v3；不得包含多个 /、反斜杠等',
  apiBase: '前端请求统一前缀（baseURL）。用于 axios 基础路径和 Vite 代理匹配，通常填写 /api',
  proxyTarget: '开发阶段通过 Vite 代理转发的后端地址，仅本地生效。例如 http://localhost:3000',
  description: '可选项。项目描述信息，将写入项目的 README.md 文件中',
  gitlabHost: 'GitLab 服务器地址，来自系统全局配置，此处仅展示不可编辑',
  gitlabToken: '用于创建项目并推送代码的 Personal Access Token，需包含 api、read_repository、write_repository 权限',
  namespaceId: '支持直接搜索并选择 GitLab 命名空间（Group/User），显示为 full_path 层级。如需精确选择可点击"按层级选择"。',
  visibility: '新建仓库的可见性：private(仅成员可见) / internal(同实例用户可见) / public(公开)',
  createRepo: '开启后会在 GitLab 自动创建项目并推送初始化代码，需要下方 Token、Namespace 等信息正确且具备权限',
  framework: '选择微应用技术栈模板（默认 YSS UI v1 存量标准，同时支持选择新一代 Keel UI v4）',
  clean: '开启后将自动剥离初始 Demo 示例页与示例 OpenAPI，产出纯净业务骨架（仅 Keel UI v4 支持）',
  openapiUrl: '可选。填写后端 Swagger/OpenAPI JSON 地址，创建时自动下载契约并对齐 Orval 配置',
} as const;

export const SCAFFOLD_RULES = {
  activeRule: '规则：以 / 开头，且仅一段路径；允许驼峰(/dmDataSource)或短横线(/data-service)',
} as const;

/** GitLab Namespace 请求失败后的页面反馈。 */
export interface NamespaceErrorFeedback {
  message: string;
  level: 'warning' | 'error';
  shouldClearSelection: boolean;
}

/** 可解析的 GitLab 请求错误结构。 */
interface GitLabRequestError {
  code?: string;
  message?: string;
  status?: number;
  response?: {
    status?: number;
  };
}

/**
 * 将 GitLab Namespace 请求错误映射为稳定、可操作的用户提示。
 * @param error GitLab 请求错误
 * @returns 页面反馈与是否清空已选项
 */
export function getNamespaceErrorFeedback(error: unknown): NamespaceErrorFeedback {
  const candidate = error as GitLabRequestError | null;
  const status = Number(candidate?.response?.status || candidate?.status || 0);
  const code = String(candidate?.code || '');

  if (code === 'INVALID_NAMESPACE_ID') {
    return {
      message: 'Namespace ID 无效，请重新选择 GitLab Group',
      level: 'warning',
      shouldClearSelection: true,
    };
  }

  if (status === 401) {
    return {
      message: 'GitLab 登录已失效，请重新登录后再校验 Namespace',
      level: 'warning',
      shouldClearSelection: false,
    };
  }

  if (status === 403) {
    return {
      message: '当前 Token 无权访问该 Namespace，请重新选择有权限的 GitLab Group',
      level: 'warning',
      shouldClearSelection: true,
    };
  }

  if (status === 404) {
    return {
      message: '该 Namespace 已不存在，请重新选择 GitLab Group',
      level: 'warning',
      shouldClearSelection: true,
    };
  }

  if (status === 429) {
    return {
      message: 'GitLab 请求过于频繁，已保留当前 Namespace，请稍后重试',
      level: 'warning',
      shouldClearSelection: false,
    };
  }

  if (status >= 500) {
    return {
      message: 'GitLab 服务暂时不可用，已保留当前 Namespace，请稍后重试',
      level: 'error',
      shouldClearSelection: false,
    };
  }

  if (!status || ['ECONNABORTED', 'ERR_NETWORK', 'ETIMEDOUT'].includes(code)) {
    return {
      message: '暂时无法连接 GitLab，已保留当前 Namespace，请检查网络或 Host 配置',
      level: 'error',
      shouldClearSelection: false,
    };
  }

  return {
    message: '校验 GitLab Namespace 失败，已保留当前选择，请稍后重试',
    level: 'error',
    shouldClearSelection: false,
  };
}

/**
 * 生成不暴露 Token 明文的短指纹，用于隔离 Namespace 请求缓存。
 * @param value 敏感字符串
 * @returns 稳定短指纹
 */
export function createCredentialFingerprint(value: string): string {
  let hash = 2166136261;
  for (const character of value) {
    hash ^= character.charCodeAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return `${value.length}-${(hash >>> 0).toString(16)}`;
}

/** 默认微应用模板 ID（当前默认保持 YSS UI v1 存量标准，支持下拉切换 Keel UI v4）。 */
export const DEFAULT_SCAFFOLD_TEMPLATE_ID = 'yss-vue3-v1' as const;

/** 内置兜底双轨模板目录（服务端不可达时保障前端离线可用）。 */
export const DEFAULT_SCAFFOLD_TEMPLATES = [
  {
    id: 'yss-vue3-v1',
    framework: 'vue3',
    uiGeneration: 'yss-v1',
    label: 'Vue3 微应用 (YSS UI v1)',
    shortLabel: 'YSS UI v1',
    badge: '默认',
    description: 'Vue 3 + TypeScript + Vite + YSS UI 标准模板（存量业务默认）',
    techStack: ['Vue 3', 'TypeScript', 'Vite', 'YSS UI 1.x', 'AntDV 4'],
    recommendedNode: '>=20.19.0',
    recommendedPnpm: '9.15.9',
    isDefault: true,
    supportsCleanStarter: false,
    supportsOpenApiInit: true,
    gitlabTopics: ['yuyan-ops', 'yss-v1'],
  },
  {
    id: 'keel-vue3-v4',
    framework: 'keel-vue3-v4',
    uiGeneration: 'v4',
    label: 'Vue3 微应用 (Keel UI v4)',
    shortLabel: 'Keel UI v4',
    badge: '新一代',
    description: 'Vue 3.5 + TypeScript 6 + Vite 8 + Antdv Next + Keel UI v4（去模板化 + AI Skills）',
    techStack: ['Vue 3.5', 'TypeScript 6', 'Vite 8', 'Keel UI v4', 'Antdv Next', 'Orval 8'],
    recommendedNode: '>=24.15.0',
    recommendedPnpm: '12.28.0',
    isDefault: false,
    supportsCleanStarter: true,
    supportsOpenApiInit: true,
    gitlabTopics: ['yuyan-ops', 'keel-v4'],
  },
];

export const FRAMEWORK_OPTIONS = [
  { label: 'Vue3 微应用 (YSS UI v1)', value: 'yss-vue3-v1' },
  { label: 'Vue3 微应用 (Keel UI v4)', value: 'keel-vue3-v4' },
  { label: '其他框架微应用', value: 'other', disabled: true },
] as const;

const ACTIVE_RULE_VALIDATE_RE = /^\/(?:(?:[a-z]+(?:[A-Z][a-z0-9]+)*)|(?:[a-z]+(?:-[a-z0-9]+)*))$/;

/**
 * 根据微应用英文名推荐单段激活路由前缀（优先小驼峰，不满足时回退短横线）。
 * @param appName 微应用英文名（如 order-center）
 * @returns 推荐路由前缀（如 /orderCenter），输入为空返回空串
 */
export function deriveActiveRuleFromAppName(appName: string): string {
  const trimmed = String(appName || '').trim();
  if (!trimmed || !/^[a-z][a-z0-9-]*(?:[a-z0-9])?$/.test(trimmed)) return '';
  const camel = `/${trimmed.replace(/-([a-z0-9])/g, (_, ch: string) => ch.toUpperCase())}`;
  if (ACTIVE_RULE_VALIDATE_RE.test(camel)) return camel;
  const hyphen = `/${trimmed}`;
  if (ACTIVE_RULE_VALIDATE_RE.test(hyphen)) return hyphen;
  return '';
}

/**
 * 格式化字节大小为易读文本
 * @param bytes 字节数
 * @returns 格式化字符串，如 1.8 MB
 */
export function formatDownloadSize(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(1024));
  return `${(bytes / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

/**
 * 提取易读的错误消息文本。
 * @param error 异常对象
 * @returns 友好的错误描述字符串
 */
export function getErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  if (error && typeof error === 'object' && 'message' in error) {
    return String((error as { message: unknown }).message);
  }
  return '未知异常，请重试';
}

