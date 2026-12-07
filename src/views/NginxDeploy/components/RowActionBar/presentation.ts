import {
  ApiOutlined,
  CloudSyncOutlined,
  CodeOutlined,
  DeleteOutlined,
  EditOutlined,
  FileTextOutlined,
  PauseCircleOutlined,
  PlayCircleOutlined,
  ReloadOutlined,
  SyncOutlined,
} from '@ant-design/icons-vue';
import type { RowActionVariant } from './rowActionLayout';

/** 单个行操作的展示信息（只管长相，不管权限/可见性：hideFn / disabledFn 仍来自 useNginxDeployActions） */
export interface RowActionPresentation {
  variant: RowActionVariant;
  icon?: unknown;
  danger?: boolean;
}

/**
 * 部署目标列表行操作的展示映射：
 * - 发布 / 查看进度：主操作（紫色小按钮，第 1 位）
 * - Nginx 配置 / 编辑：图标按钮（第 2 位 Nginx 配置、第 3 位编辑，tooltip 展示文案）
 * - 其余（同步下游、更新站点配置、服务启停、日志、删除…）：更多菜单，删除固定在末尾并用危险色
 */
export const TARGET_ROW_ACTION_PRESENTATION: Record<string, RowActionPresentation> = {
  progress: { variant: 'primary' },
  deploy: { variant: 'primary' },
  nginx: { variant: 'icon', icon: CodeOutlined },
  edit: { variant: 'icon', icon: EditOutlined },
  promote: { variant: 'menu', icon: CloudSyncOutlined },
  openapi: { variant: 'menu', icon: ApiOutlined },
  syncSite: { variant: 'menu', icon: SyncOutlined },
  startService: { variant: 'menu', icon: PlayCircleOutlined },
  stopService: { variant: 'menu', icon: PauseCircleOutlined },
  restartService: { variant: 'menu', icon: ReloadOutlined },
  serviceLogs: { variant: 'menu', icon: FileTextOutlined },
  delete: { variant: 'menu', icon: DeleteOutlined, danger: true },
};
