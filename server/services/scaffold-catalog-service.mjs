/**
 * 多轨微应用模板注册表服务
 * @description 统一管理 YSS UI v1（当前默认存量轨）与 Keel UI v4（新一代标准轨）模板元数据与路由解析，
 * 彻底解耦单全局变量硬编码，同时 100% 向后兼容旧版 `framework: 'vue3'` 参数。
 */

import path from 'node:path';
import {
  DEPLOY_DATA_DIR,
  KEEL_TEMPLATE_BRANCH,
  KEEL_TEMPLATE_REPO_URL,
  KEEL_TEMPLATE_SOURCE,
  KEEL_TEMPLATE_TARBALL,
  TEMPLATE_BRANCH,
  TEMPLATE_REPO_PATH,
  TEMPLATE_REPO_URL,
} from '../config/constants.mjs';

/** 默认模板 ID（现阶段保持 YSS UI v1 存量默认轨，待过渡期结束后可直接切换为 keel-vue3-v4）。 */
export const DEFAULT_SCAFFOLD_TEMPLATE_ID = 'yss-vue3-v1';

/** 兼容旧版前端或外部调用方传入的 framework 别名映射。 */
const LEGACY_FRAMEWORK_ALIAS = Object.freeze({
  vue3: 'yss-vue3-v1',
  'yss-vue3': 'yss-vue3-v1',
  'yss-v1': 'yss-vue3-v1',
  'keel-v4': 'keel-vue3-v4',
  'keel-vue3': 'keel-vue3-v4',
});

/**
 * 构建当前生效的内部模板注册表（实时读取常量，供测试与运行时复用）。
 * @returns {Array<Record<string, any>>} 完整模板定义列表
 */
export function getScaffoldTemplateDefinitions() {
  return [
    {
      id: 'yss-vue3-v1',
      framework: 'vue3',
      uiGeneration: 'yss-v1',
      driver: 'yss-legacy-script',
      label: 'Vue3 微应用 (YSS UI v1)',
      shortLabel: 'YSS UI v1',
      badge: '默认',
      description: 'Vue 3 + TypeScript + Vite + YSS UI 标准模板（存量业务默认轨）',
      techStack: ['Vue 3', 'TypeScript', 'Vite', 'YSS UI 1.x', 'AntDV 4'],
      recommendedNode: '>=20.19.0',
      recommendedPnpm: '9.15.9',
      isDefault: DEFAULT_SCAFFOLD_TEMPLATE_ID === 'yss-vue3-v1',
      supportsCleanStarter: false,
      supportsOpenApiInit: true,
      gitlabTopics: ['yuyan-ops', 'yss-v1'],
      repoUrl: TEMPLATE_REPO_URL,
      branch: TEMPLATE_BRANCH,
      cachePath: TEMPLATE_REPO_PATH,
    },
    {
      id: 'keel-vue3-v4',
      framework: 'keel-vue3-v4',
      uiGeneration: 'v4',
      driver: 'keel-create-core',
      label: 'Vue3 微应用 (Keel UI v4)',
      shortLabel: 'Keel UI v4',
      badge: '新一代',
      description: 'Vue 3.5 + TypeScript 6 + Vite 8 + Antdv Next + Keel UI v4（支持去模板化、纯净骨架与 AI Skills）',
      techStack: ['Vue 3.5', 'TypeScript 6', 'Vite 8', 'Keel UI v4', 'Antdv Next', 'Orval 8'],
      recommendedNode: '>=24.15.0',
      recommendedPnpm: '12.28.0',
      isDefault: DEFAULT_SCAFFOLD_TEMPLATE_ID === 'keel-vue3-v4',
      supportsCleanStarter: true,
      supportsOpenApiInit: true,
      gitlabTopics: ['yuyan-ops', 'keel-v4'],
      repoUrl: KEEL_TEMPLATE_REPO_URL,
      branch: KEEL_TEMPLATE_BRANCH,
      tarballSource: KEEL_TEMPLATE_TARBALL,
      templateSource: KEEL_TEMPLATE_SOURCE,
      cachePath: path.join(DEPLOY_DATA_DIR, 'templates', 'keel-vue3-v4'),
    },
  ];
}

/**
 * 规范化并解析请求的模板定义。
 * @param {{ templateId?: string, framework?: string }} [input={}] - 请求参数
 * @returns {Record<string, any>} 匹配的模板定义
 * @throws {Error} 传入未知模板标识时抛出明确校验错误
 */
export function resolveScaffoldTemplate(input = {}) {
  const definitions = getScaffoldTemplateDefinitions();
  const rawCandidate = String(input?.templateId || input?.framework || '').trim();
  const resolvedId = rawCandidate
    ? (LEGACY_FRAMEWORK_ALIAS[rawCandidate.toLowerCase()] || rawCandidate)
    : DEFAULT_SCAFFOLD_TEMPLATE_ID;

  const matched = definitions.find((item) => item.id === resolvedId);
  if (!matched) {
    const allowed = definitions.map((item) => item.id).join('、');
    throw new Error(`不支持的微应用模板类型：${rawCandidate}（当前支持：${allowed}）`);
  }
  return matched;
}

/**
 * 返回面向前端与 MCP 的公开模板目录（剔除服务端本地路径等内部字段）。
 * @returns {Array<Record<string, any>>} 脱敏后的模板列表
 */
export function listPublicScaffoldTemplates() {
  return getScaffoldTemplateDefinitions().map((item) => ({
    id: item.id,
    framework: item.framework,
    uiGeneration: item.uiGeneration,
    label: item.label,
    shortLabel: item.shortLabel,
    badge: item.badge,
    description: item.description,
    techStack: item.techStack,
    recommendedNode: item.recommendedNode,
    recommendedPnpm: item.recommendedPnpm,
    isDefault: item.isDefault,
    supportsCleanStarter: item.supportsCleanStarter,
    supportsOpenApiInit: item.supportsOpenApiInit,
    gitlabTopics: item.gitlabTopics,
  }));
}
