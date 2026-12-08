import { useRoute } from 'vue-router';
import { reactive } from 'vue';
import type { DeployProjectContext } from '../types';

/**
 * 从路由查询参数中读取项目上下文。
 * @returns 项目上下文
 */
export function useNginxDeployProjectContext(): DeployProjectContext {
  const route = useRoute();
  return reactive({
    get projectId() { return Number(route.query.projectId || 0); },
    get projectName() { return String(route.query.projectName || ''); },
    get projectDescription() { return String(route.query.projectDescription || ''); },
    get projectPath() { return String(route.query.projectPath || ''); },
    get repositoryUrl() { return String(route.query.repositoryUrl || ''); },
    get defaultBranch() { return String(route.query.defaultBranch || ''); },
  });
}
