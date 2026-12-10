/**
 * 可视化发布编排画布工作台类型契约。
 */

import type { Edge, Node } from '@xyflow/vue';
import type { PipelineScopeMode, PromotionSyncMode, StageAutoSyncLastRun } from '@/api/deployPipeline';

/** 阶段节点在拓扑链路中的角色 */
export type StageNodeRole = 'source' | 'middle' | 'terminal' | 'orphan';

/** 阶段节点渲染数据 */
export interface StageNodeData extends Record<string, unknown> {
  /** 后端持久化阶段 ID（新建未保存节点为空） */
  stageId?: number | null;
  /** 链路内的阶段序号（-1 表示尚未接入主链的草稿节点） */
  stageOrder: number;
  /** 环境展示名称（如 SIT / UAT / PRE / PROD） */
  envLabel: string;
  /** 阶段应用发现作用域（整服前端 / 目录空间 / 单门户锚点） */
  scopeMode: PipelineScopeMode;
  /** 基准部署根目录（用于 server / root 模式自动推导相对路径） */
  baseDeployRoot: string;
  /** 绑定的服务器 ID */
  serverId?: number;
  /** 绑定的服务器名称 */
  serverName: string;
  /** 服务器地址 */
  serverHost: string;
  /** 绑定的门户主应用目标 ID（仅 anchor 模式必填） */
  anchorTargetId?: number | null;
  /** 门户主应用名称 */
  anchorTargetName: string;
  /** 门户主应用部署根目录 */
  anchorDeployRoot: string;
  /** 门户主应用访问地址 */
  anchorVisitUrl: string;
  /** 当前阶段纳入的前端应用总数 */
  appCount: number;
  /** 当前阶段主应用数 */
  mainAppCount: number;
  /** 该阶段纳入的微应用数量 */
  microAppCount: number;
  /** 该阶段纳入的独立/目录外前端数量 */
  linkedAppCount: number;
  /** 拓扑角色 */
  role: StageNodeRole;
  /** 是否属于当前激活展示的流转边 */
  inActiveTransition: boolean;
  /** 是否存在待校验的配置缺失（保存拦截定位高亮） */
  hasValidationError?: boolean;
  /** 当前环境下的待同步计数（仅源节点在激活边上展示） */
  pendingOutCount?: number;
  /** 当前节点是否正在同步中 */
  syncing?: boolean;
  /** 是否处于可编辑拖拽连线状态 */
  editable: boolean;
}

/** 晋级连线渲染数据 */
export interface PromotionEdgeData extends Record<string, unknown> {
  /** 同步模式 */
  syncMode: PromotionSyncMode;
  /** 是否开启自动同步（对应下游阶段的 autoSync 配置） */
  autoSync?: boolean;
  /** 最近一次自动同步执行摘要（运维态展示） */
  autoSyncLastRun?: StageAutoSyncLastRun | null;
  /** 后端下游阶段 ID（新建草稿边为空） */
  toStageId?: number | null;
  /** 上游环境名 */
  fromEnvLabel: string;
  /** 下游环境名 */
  toEnvLabel: string;
  /** 是否为当前下方版本矩阵对应的激活流转边 */
  isActiveTransition: boolean;
  /** 待同步应用数（领先 + 未同步） */
  pendingCount: number;
  /** 已对齐应用数 */
  alignedCount: number;
  /** 存在歧义需手动绑定的应用数 */
  ambiguousCount: number;
  /** 纳入流转的应用总数 */
  totalCount: number;
  /** 是否处于实时同步中 */
  syncing: boolean;
  /** 是否处于可编辑状态 */
  editable: boolean;
  /** 动画是否暂停（页面失活或系统减弱动效时） */
  animationPaused: boolean;
}

/** 画布自定义阶段节点类型 */
export type PipelineStageFlowNode = Node<StageNodeData, 'stage'>;

/** 画布自定义流光连线类型 */
export type PipelinePromotionFlowEdge = Edge<PromotionEdgeData, 'promotion'>;

/** 画布当前选中的检查器对象 */
export type CanvasSelection =
  | { kind: 'pipeline' }
  | { kind: 'node'; id: string }
  | { kind: 'edge'; id: string };

/** 链路基础信息草稿 */
export interface PipelineMetaDraft {
  id: number | null;
  name: string;
  description: string;
  enabled: boolean;
}

/** 左侧资产库分组维度（新增 wholeServer 整服一键拖入模式） */
export type AssetDockGroupBy = 'wholeServer' | 'project' | 'server';

/** 左侧「整台服务器」快捷资产卡片（拖入即建 server 模式环境节点，自动合并全服前端应用） */
export interface ServerScopeAsset {
  key: string;
  serverId: number;
  serverName: string;
  serverHost: string;
  envHint: string;
  recommendedBaseRoot: string;
  frontendTargetCount: number;
  mainAppCount: number;
  microAppCount: number;
  linkedAppCount: number;
  sampleAppNames: string[];
}

/** 左侧服务器门户资产项（用于拖入画布一键生成环境节点） */
export interface ServerPortalAsset {
  key: string;
  serverId: number;
  serverName: string;
  serverHost: string;
  anchorTargetId: number;
  anchorTargetName: string;
  anchorDeployRoot: string;
  anchorVisitUrl: string;
  applicationKind: string;
  envHint: string;
  microAppCount: number;
  /** 归一化后的门户/项目归属键（用于跨服务器聚类与画布同门户匹配） */
  portalGroupKey: string;
  /** 归一化后的仓库键（若配置了仓库地址，用于跨名同仓识别） */
  repositoryKey: string;
  /** 该门户下自动发现的下属微应用名称（用于搜索穿透父门户） */
  nestedMicroAppNames: string[];
  /** 是否为已归属于父门户目录或显式标记为 micro 的子微应用 */
  isNestedMicroApp: boolean;
  /** 若被同服务器某父级门户目录包含，记录最近父级门户名 */
  parentAnchorTargetName?: string;
}

/** 左侧资产库单个分组项 */
export interface AssetDockGroupItem {
  asset: ServerPortalAsset;
  /** 是否已在当前画布中 */
  isUsed: boolean;
  /** 若搜索词通过下属微应用名命中，返回命中的微应用名用于展示提示 */
  matchedMicroAppNames: string[];
}

/** 左侧资产库折叠分组 */
export interface AssetDockGroup {
  /** 分组唯一键（project:<portalGroupKey> 或 server:<serverId>） */
  key: string;
  /** 分组主标题（项目/门户名或服务器名） */
  title: string;
  /** 分组副标题（如服务器 Host） */
  subtitle: string;
  /** 是否与当前画布中已有门户同源（用于自动置顶与高亮） */
  isCanvasRelated: boolean;
  /** 是否含至少一个主应用门户 */
  hasMainPortal: boolean;
  /** 过滤后该组下的条目总数 */
  totalCount: number;
  /** 过滤后该组下已在画布中的条目数 */
  usedCount: number;
  /** 过滤后该组下仍可添加的条目数 */
  availableCount: number;
  /** 分组内的资产卡片项 */
  items: AssetDockGroupItem[];
}

/** 画布快捷模板标识 */
export type PipelineTemplateKey = 'sit-uat' | 'sit-uat-prod';
