import type { DeployServer, NginxInstance } from '@/api/deploy';
import { getVisibleNginxInstances } from '../../../../utils';

function describeInstanceStatus(status: NginxInstance['status']) {
  switch (status) {
    case 'running': return { statusLabel: '运行中', statusColor: '#52c41a' };
    case 'stopped': return { statusLabel: '已停止', statusColor: '#faad14' };
    case 'error': return { statusLabel: '异常', statusColor: '#ff4d4f' };
    default: return { statusLabel: '未就绪', statusColor: '#8c8c8c' };
  }
}

/** 计算当前绑定实例的拓扑和路径展示信息。 */
export function resolveBindingPreviewInfo(server?: DeployServer | null, instance?: NginxInstance | null) {
  if (!server || !instance) return null;

  const serverName = server.name || '未知服务器';
  const isManaged = instance.instanceType === 'managed';
  const instanceName = instance.name || (isManaged ? 'yuyan托管' : '外部实例');
  const instanceTypeLabel = isManaged ? '平台托管' : '已有外部';
  const status = describeInstanceStatus(instance.status);
  const defaultRoot = instance.htmlRoot || instance.defaultDeployRoot || server.defaultDeployRoot || '/opt/yuyan/html';
  const fallbackConfPath = isManaged ? `${instance.baseRoot || '/opt/yuyan'}/nginx/conf/conf.d/*.conf` : '/etc/nginx/conf.d/*.conf';

  return {
    serverName,
    serverHost: server.host || '',
    instanceName,
    instanceVersion: instance.runtimeVersion ? `v${instance.runtimeVersion}` : '',
    instanceType: instance.instanceType,
    instanceTypeLabel,
    instanceTypeColor: isManaged ? 'blue' : 'purple',
    ...status,
    defaultRoot,
    confPath: instance.defaultNginxConfPath || server.defaultNginxConfPath || fallbackConfPath,
    tooltipText: `该目标将通过【${serverName}】上的 Nginx 实例【${instanceName}】（${instanceTypeLabel} · ${status.statusLabel}）进行静态代理。发布时自动在该实例下生成站点配置与路由。`,
  };
}

/**
 * 将过长路径压缩为保留首尾的中间省略文本。
 * @param value 原始路径
 * @param maxLength 展示文本最大长度
 * @returns 适合在窄容器内展示的路径文本
 */
export function formatPathForDisplay(value: string, maxLength = 34): string {
  const text = value.trim();
  if (!text || text.length <= maxLength) return text || '—';

  const contentLength = Math.max(maxLength - 1, 2);
  const headLength = Math.ceil(contentLength / 2);
  const tailLength = Math.floor(contentLength / 2);
  return `${text.slice(0, headLength)}…${text.slice(-tailLength)}`;
}

/** 构造服务器下可见的 Nginx 实例选项。 */
export function buildNginxInstanceOptions(server?: DeployServer | null) {
  if (!server) return [];
  return getVisibleNginxInstances(server).map((instance) => {
    const isManaged = instance.instanceType === 'managed';
    const typeLabel = isManaged ? '系统托管' : '外部已有';
    const { statusLabel, statusColor } = describeInstanceStatus(instance.status);
    const description = `${typeLabel} · ${statusLabel} · 绑定 ${instance.targetCount || 0} 个站点`;

    return {
      title: instance.name,
      value: instance.id,
      searchKey: `${instance.name} ${description}`,
      typeLabel,
      typeColor: isManaged ? 'blue' : 'purple',
      statusColor,
      description,
    };
  });
}
