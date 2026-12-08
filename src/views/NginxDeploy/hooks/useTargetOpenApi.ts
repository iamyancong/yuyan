import { computed, onScopeDispose, ref, watch, type Ref } from 'vue';
import message from 'ant-design-vue/es/message';
import {
  generateTargetOpenApiWithProgress,
  getLatestTargetOpenApi,
  getOpenApiArtifactContent,
  stopTargetDeploy,
  type DeployProgressEvent,
  type DeployTarget,
  type OpenApiArtifact,
} from '@/api/deploy';
import { getErrorMessage, isAbortError, isNotFoundError } from '../utils';

/** OpenAPI Hook 参数 */
interface UseTargetOpenApiParams {
  ensureLoggedIn: () => boolean;
  authState: Readonly<Ref<{ token?: string | null }>>;
}

/**
 * 管理后端目标 OpenAPI 的缓存读取、生成、预览和下载。
 * @param params 认证依赖
 * @returns OpenAPI 抽屉状态和操作方法
 */
export function useTargetOpenApi(params: UseTargetOpenApiParams) {
  const drawerOpen = ref(false);
  const activeTarget = ref<DeployTarget | null>(null);
  const artifact = ref<OpenApiArtifact | null>(null);
  const content = ref('');
  const loading = ref(false);
  const generating = ref(false);
  const errorMessage = ref('');
  const events = ref<DeployProgressEvent[]>([]);
  let abortController: AbortController | null = null;
  let drawerSequence = 0;
  const localOperationId = ref('');

  /** 清空当前预览并取消对应设备上的生成任务。 */
  const clearOpenApiData = () => {
    drawerSequence += 1;
    abortController?.abort();
    abortController = null;
    localOperationId.value = '';
    generating.value = false;
    loading.value = false;
    activeTarget.value = null;
    artifact.value = null;
    content.value = '';
    events.value = [];
    errorMessage.value = '';
    drawerOpen.value = false;
  };
  watch(drawerOpen, (open) => { if (!open) clearOpenApiData(); }, { flush: 'sync' });
  onScopeDispose(clearOpenApiData);
  /** 当前生成进度 */
  const percent = computed(() => {
    const stage = [...events.value].reverse().find((event) => event.type === 'stage');
    return stage?.type === 'stage' ? stage.percent : generating.value ? 2 : artifact.value ? 100 : 0;
  });

  /** 当前阶段说明 */
  const stageText = computed(() => {
    const stage = [...events.value].reverse().find((event) => event.type === 'stage');
    return stage?.type === 'stage' ? stage.message : generating.value ? '准备生成 OpenAPI' : '';
  });

  /** 生成日志文本 */
  const logContent = computed(() => events.value
    .filter((event) => event.type === 'log' || event.type === 'error')
    .map((event) => {
      if (event.type === 'log') return `[${event.level.toUpperCase()}] ${event.message}`;
      if (event.type === 'error') return `[ERROR] ${event.message}`;
      return '';
    })
    .filter(Boolean)
    .join('\n'));

  /** 读取指定产物内容。 */
  const loadArtifact = async (nextArtifact: OpenApiArtifact, sequence: number) => {
    const nextContent = await getOpenApiArtifactContent(nextArtifact.id);
    if (sequence !== drawerSequence || !drawerOpen.value) return false;
    artifact.value = nextArtifact;
    content.value = nextContent;
    return true;
  };

  /**
   * 生成 OpenAPI。
   * @param force 是否忽略当前 commit 缓存
   * @param silent 是否静默校验当前分支 commit
   */
  const generateOpenApi = async (force = true, silent = false) => {
    const target = activeTarget.value;
    if (!target || generating.value) return;
    const sequence = drawerSequence;
    const controller = new AbortController();
    let operationId = '';
    let cancellationRequested = false;
    const cancelOnClose = () => {
      if (!operationId || cancellationRequested) return;
      cancellationRequested = true;
      void stopTargetDeploy(target.id, 'backend', { localOperationId: operationId }).catch((error) => {
        if (error?.code !== 'operation_not_cancellable') message.warning(`OpenAPI 停止未确认：${getErrorMessage(error)}`);
      });
    };
    controller.signal.addEventListener('abort', cancelOnClose, { once: true });
    abortController = controller;
    localOperationId.value = '';
    generating.value = true;
    errorMessage.value = '';
    events.value = [];
    try {
      const result = await generateTargetOpenApiWithProgress(
        target.id,
        {
          branch: target.defaultBranch,
          force,
          gitlabToken: String(params.authState.value.token || ''),
        },
        {
          signal: controller.signal,
          onLocalOperation(id) {
            operationId = id;
            if (controller.signal.aborted) cancelOnClose();
            if (sequence === drawerSequence) localOperationId.value = id;
          },
          onEvent(event) {
            if (sequence === drawerSequence) events.value.push(event);
          },
        }
      );
      if (await loadArtifact(result, sequence) && !silent) message.success('OpenAPI 生成完成');
    } catch (error: any) {
      if (sequence !== drawerSequence || !drawerOpen.value) return;
      if (isAbortError(error) || controller.signal.aborted) {
        message.warning('已请求取消 OpenAPI 生成');
      } else {
        const errorMsg = getErrorMessage(error);
        errorMessage.value = errorMsg;
        message.error(errorMessage.value);
      }
    } finally {
      controller.signal.removeEventListener('abort', cancelOnClose);
      if (sequence === drawerSequence) {
        generating.value = false;
        abortController = null;
        localOperationId.value = '';
      }
    }
  };

  /**
   * 打开后端目标 OpenAPI 抽屉。
   * @param target 后端部署目标
   */
  const openOpenApi = async (target: DeployTarget) => {
    if (!params.ensureLoggedIn()) return;
    clearOpenApiData();
    const sequence = drawerSequence;
    activeTarget.value = target;
    drawerOpen.value = true;
    loading.value = true;
    try {
      const cached = await getLatestTargetOpenApi(target.id, target.defaultBranch);
      if (sequence !== drawerSequence || !drawerOpen.value) return;
      if (await loadArtifact(cached, sequence)) void generateOpenApi(false, true);
    } catch (error: any) {
      if (sequence !== drawerSequence || !drawerOpen.value) return;
      if (isNotFoundError(error)) {
        void generateOpenApi(false);
      } else {
        errorMessage.value = getErrorMessage(error);
      }
    } finally {
      if (sequence === drawerSequence) loading.value = false;
    }
  };

  /** 请求取消当前 OpenAPI 任务。 */
  const cancelOpenApi = async () => {
    const targetId = activeTarget.value?.id;
    if (!targetId || !localOperationId.value) return;
    try {
      await stopTargetDeploy(targetId, 'backend', { localOperationId: localOperationId.value });
    } catch (error) {
      message.error(getErrorMessage(error));
    }
  };

  /** 下载当前 OpenAPI 文件。 */
  const downloadOpenApi = async () => {
    if (!artifact.value) return;
    try {
      const blobUrl = window.URL.createObjectURL(new Blob([content.value], { type: 'application/json;charset=utf-8' }));
      const link = document.createElement('a');
      link.href = blobUrl;
      link.download = artifact.value.fileName;
      link.style.display = 'none';
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      window.setTimeout(() => window.URL.revokeObjectURL(blobUrl), 1000);
      message.success('下载已开始');
    } catch (error: any) {
      message.error(getErrorMessage(error));
    }
  };

  return {
    drawerOpen,
    activeTarget,
    artifact,
    content,
    loading,
    generating,
    errorMessage,
    percent,
    stageText,
    logContent,
    openOpenApi,
    generateOpenApi,
    cancelOpenApi,
    downloadOpenApi,
    clearOpenApiData,
  };
}
