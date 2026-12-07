/**
 * 发布编排画布工作台静态常量与环境主题色系定义。
 */

import type { PipelineScopeMode, PromotionSyncMode } from '@/api/deployPipeline';
import type { PipelineTemplateKey } from './types';
export { CANVAS_LAYOUT, ENV_LABEL_PRESETS } from './hooks/pipelineCanvasPolicy';

/** 阶段应用发现作用域选项 */
export const STAGE_SCOPE_MODE_OPTIONS: Array<{
  value: PipelineScopeMode;
  label: string;
  shortLabel: string;
  badge?: string;
  description: string;
}> = [
  {
    value: 'server',
    label: '整台服务器前端',
    shortLabel: '整服前端',
    badge: '推荐',
    description: '自动合并该服务器下的全部前端应用（主应用、微应用及独立路径），支持基准目录相对映射与单项排除。',
  },
  {
    value: 'root',
    label: '按基准目录空间',
    shortLabel: '目录空间',
    description: '仅纳入指定基准目录（如 /home/app/frontend/html）下的全部平级/子目录应用，适合单服跑多套系统时隔离编排。',
  },
  {
    value: 'anchor',
    label: '单门户主应用锚点',
    shortLabel: '门户锚点',
    description: '仅纳入所选门户主应用及其子目录嵌套微应用（兼容传统编排模式）。',
  },
];

/** 环境阶段视觉语调映射（全部基于语义/中性渐变，避免破坏主题系统） */
export interface EnvToneMeta {
  key: string;
  badgeText: string;
  accentColor: string;
  glowColor: string;
}

/**
 * 按环境名称推导 C4D 节点徽标语调。
 * @param envLabel 环境名称
 * @param isSource 是否为起始源环境
 * @returns 环境视觉语调
 */
export function resolveEnvTone(envLabel: string, isSource = false): EnvToneMeta {
  const upper = String(envLabel || '').trim().toUpperCase();
  if (upper.includes('PROD') || upper.includes('PRD') || upper.includes('生产')) {
    return {
      key: 'prod',
      badgeText: '生产环境',
      accentColor: '#10b981',
      glowColor: 'rgba(16, 185, 129, 0.28)',
    };
  }
  if (upper.includes('PRE') || upper.includes('STG') || upper.includes('预发')) {
    return {
      key: 'pre',
      badgeText: '预发环境',
      accentColor: '#f59e0b',
      glowColor: 'rgba(245, 158, 11, 0.28)',
    };
  }
  if (upper.includes('UAT') || upper.includes('验收')) {
    return {
      key: 'uat',
      badgeText: '验收环境',
      accentColor: '#06b6d4',
      glowColor: 'rgba(6, 182, 212, 0.28)',
    };
  }
  if (isSource || upper.includes('SIT') || upper.includes('DEV') || upper.includes('TEST')) {
    return {
      key: 'sit',
      badgeText: isSource ? '起始源环境' : '联调环境',
      accentColor: 'var(--primary-color)',
      glowColor: 'var(--primary-color-light)',
    };
  }
  return {
    key: 'custom',
    badgeText: '下游环境',
    accentColor: 'var(--primary-color)',
    glowColor: 'var(--primary-color-light)',
  };
}

/** 同步模式可视化卡片选项 */
export const EDGE_SYNC_MODE_CARDS: Array<{
  value: PromotionSyncMode;
  title: string;
  shortLabel: string;
  badge: string;
  description: string;
}> = [
  {
    value: 'artifactSync',
    title: '复用同份产物直推',
    shortLabel: '复用产物直推',
    badge: '推荐 · 秒级',
    description: '基于上游精确 current.txt 清单打包中转，零重新编译，确保上下游静态产物逐字节一致。',
  },
  {
    value: 'rebuildCommit',
    title: '同 Commit 重新构建',
    shortLabel: '同 Commit 重建',
    badge: '按环境编译',
    description: '锁定上游当前线上精确 Commit SHA，在下游重新执行安装与构建命令，适合编译期环境变量不同的项目。',
  },
];

/** 快速新建编排模板定义 */
export const PIPELINE_TEMPLATES: Array<{
  key: PipelineTemplateKey;
  title: string;
  subtitle: string;
  stages: string[];
}> = [
  {
    key: 'sit-uat',
    title: 'SIT → UAT 双环境标准链',
    subtitle: '最常用微前端门户联调到验收同步流',
    stages: ['SIT', 'UAT'],
  },
  {
    key: 'sit-uat-prod',
    title: 'SIT → UAT → PROD 三级晋级链',
    subtitle: '完整三阶段渐进式发布与版本对齐拓扑',
    stages: ['SIT', 'UAT', 'PROD'],
  },
];

/** 资产拖拽 DataTransfer MIME Key */
export const PIPELINE_ASSET_DRAG_MIME = 'application/x-yuyan-pipeline-asset';
