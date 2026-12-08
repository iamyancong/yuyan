import { computed, onScopeDispose, reactive, ref, watch } from 'vue';
import message from 'ant-design-vue/es/message';
import { copyToClipboard } from '@yss-ui/utils';
import { isRecoverableReadError } from '@/utils/centralReadRecovery';
import {
  getCentralBackupStatus,
  startCentralBackup,
  startNginxConfigPatrol,
  type NginxConfigPatrolSummary,
  updateCentralBackupSettings,
  type CentralBackupStatus,
} from '@/api/deploy';
import {
  DEFAULT_BACKUP_REMOTE_DIR,
  resolveCentralBackupPermissions,
  validateBackupRemoteDirClient,
} from '../centralBackupPolicy';

/**
 * 中央灾备抽屉状态与操作 Hook。
 * @param props 抽屉属性（open、userRole、isSystemAdmin）
 */
export function useCentralBackup(props: { open: boolean; userRole?: string; isSystemAdmin?: boolean }) {
  const loading = ref(false);
  const saving = ref(false);
  const runningBackup = ref(false);
  const runningPatrol = ref(false);
  const copiedSha = ref(false);
  const status = ref<CentralBackupStatus | null>(null);

  const form = reactive<{
    serverId: number | null;
    remoteDir: string;
    enabled: boolean;
  }>({
    serverId: null,
    remoteDir: DEFAULT_BACKUP_REMOTE_DIR,
    enabled: false,
  });

  const permissions = computed(() => resolveCentralBackupPermissions(props.userRole, props.isSystemAdmin));
  const dirValidation = computed(() => validateBackupRemoteDirClient(form.remoteDir));

  let requestSequence = 0;
  let drawerSequence = 0;
  let loadedSettingsKey = '';
  let pollingTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingBackup: { id: string; since: number } | null = null;
  let pendingPatrol: { id: string; since: number } | null = null;

  const readFormKey = () => JSON.stringify([form.serverId || null, form.remoteDir, form.enabled]);
  const syncFormFromStatus = (data: CentralBackupStatus) => {
    form.serverId = data.settings.serverId;
    form.remoteDir = data.settings.remoteDir || DEFAULT_BACKUP_REMOTE_DIR;
    form.enabled = Boolean(data.settings.enabled);
    loadedSettingsKey = readFormKey();
  };

  const reportPatrolOutcome = (summary: NginxConfigPatrolSummary) => {
    const detail = `已检查 ${summary.filesChecked} 份文件，更新 ${summary.filesUpdated} 份快照`;
    const errors = summary.failedServers ?? summary.failures.length;
    const skipped = summary.skippedFiles ?? summary.filesSkipped.length;
    if (!summary.filesChecked) message.warning(`巡检未检查到可读配置，失败服务器 ${errors} 台，跳过 ${skipped} 项`);
    else if (errors || skipped) message.warning(`${detail}，失败服务器 ${errors} 台，跳过 ${skipped} 项`);
    else message.success(`巡检完成，${detail}`);
  };

  const reconcilePending = (data: CentralBackupStatus) => {
    if (pendingBackup && !data.running) {
      const matches = pendingBackup.id && pendingBackup.id === data.last.runId;
      if (matches && data.last.status !== 'running') {
        pendingBackup = null;
        runningBackup.value = false;
        if (data.last.status === 'success') message.success(`中央库备份成功：${data.last.fileName}`);
        else if (data.last.status === 'failed') message.error(data.last.error || '中央库备份失败');
      } else if (Date.now() - pendingBackup.since > 30_000) {
        pendingBackup = null;
        runningBackup.value = false;
        message.warning('未取得本次备份的结果，请查看最近备份记录');
      }
    }
    if (pendingPatrol && !data.patrolRunning) {
      const matches = pendingPatrol.id && pendingPatrol.id === data.patrol?.runId;
      if (matches && data.patrol) {
        pendingPatrol = null;
        runningPatrol.value = false;
        reportPatrolOutcome(data.patrol);
      } else if (Date.now() - pendingPatrol.since > 30_000) {
        pendingPatrol = null;
        runningPatrol.value = false;
        message.warning('未取得本次巡检的结果，请查看最近巡检记录');
      }
    }
  };

  const scheduleStatus = () => {
    clearTimeout(pollingTimer);
    if (props.open && (pendingBackup || pendingPatrol || status.value?.running || status.value?.patrolRunning)) {
      pollingTimer = setTimeout(() => { void loadStatus(true); }, 2500);
    }
  };

  /** 拉取中央灾备状态，保留尚未保存的编辑值。 */
  const loadStatus = async (silent = false) => {
    const sequence = ++requestSequence;
    if (!silent) loading.value = true;
    try {
      const data = await getCentralBackupStatus();
      if (!props.open || sequence !== requestSequence) return;
      if (!loadedSettingsKey || readFormKey() === loadedSettingsKey) syncFormFromStatus(data);
      status.value = data;
      reconcilePending(data);
    } catch (error: any) {
      if (!silent && sequence === requestSequence && props.open) {
        message.error(error?.response?.data?.error || error?.message || '获取中央灾备状态失败');
      }
    } finally {
      if (sequence === requestSequence) {
        loading.value = false;
        scheduleStatus();
      }
    }
  };

  /** 保存中央备份配置。 */
  const handleSaveSettings = async () => {
    if (!permissions.value.canEditSettings || saving.value) return;
    if (!dirValidation.value.valid) {
      message.warning(dirValidation.value.error);
      return;
    }
    if (form.enabled && !form.serverId) {
      message.warning('启用定时备份前请先选择备份服务器');
      return;
    }
    const submitted = readFormKey();
    const session = drawerSequence;
    saving.value = true;
    try {
      const updated = await updateCentralBackupSettings({
        serverId: form.serverId || null,
        remoteDir: dirValidation.value.normalized,
        enabled: form.enabled,
      });
      if (session !== drawerSequence) return;
      requestSequence += 1;
      if (readFormKey() === submitted) syncFormFromStatus(updated);
      else loadedSettingsKey = JSON.stringify([updated.settings.serverId, updated.settings.remoteDir, updated.settings.enabled]);
      status.value = updated;
      message.success('中央备份配置已保存');
    } catch (error: any) {
      if (session === drawerSequence) message.error(error?.response?.data?.error || error?.message || '保存中央备份配置失败');
    } finally {
      if (session === drawerSequence) {
        saving.value = false;
        loading.value = false;
        scheduleStatus();
      }
    }
  };

  /** 手动启动中央库异地备份并观察后台结果。 */
  const handleRunBackup = async () => {
    if (!permissions.value.canTriggerBackup || runningBackup.value || status.value?.running) return;
    const session = drawerSequence;
    runningBackup.value = true;
    try {
      const { runId } = await startCentralBackup();
      if (session !== drawerSequence) return;
      pendingBackup = { id: runId, since: Date.now() };
      message.info('已启动中央库备份');
    } catch (error: any) {
      if (session !== drawerSequence) return;
      if (isRecoverableReadError(error)) {
        pendingBackup = { id: '', since: Date.now() };
        message.warning('备份请求的结果待确认，正在查询中央状态');
      } else {
        runningBackup.value = false;
        message.error(error?.response?.data?.error || error?.message || '启动中央库备份失败');
      }
    }
    await loadStatus();
  };

  /** 手动启动 Nginx 配置巡检并观察后台结果。 */
  const handleRunPatrol = async () => {
    if (!permissions.value.canTriggerPatrol || runningPatrol.value || status.value?.patrolRunning) return;
    const session = drawerSequence;
    runningPatrol.value = true;
    try {
      const { runId } = await startNginxConfigPatrol();
      if (session !== drawerSequence) return;
      pendingPatrol = { id: runId, since: Date.now() };
      message.info('已启动 Nginx 配置巡检');
    } catch (error: any) {
      if (session !== drawerSequence) return;
      if (isRecoverableReadError(error)) {
        pendingPatrol = { id: '', since: Date.now() };
        message.warning('巡检请求的结果待确认，正在查询中央状态');
      } else {
        runningPatrol.value = false;
        message.error(error?.response?.data?.error || error?.message || '启动 Nginx 配置巡检失败');
      }
    }
    await loadStatus();
  };

  /** 复制完整 SHA-256 摘要 */
  const handleCopySha = async () => {
    const sha = status.value?.last?.sha256;
    if (!sha) return;
    const ok = await copyToClipboard(sha);
    if (ok) {
      copiedSha.value = true;
      message.success('SHA-256 已复制到剪贴板');
      setTimeout(() => {
        copiedSha.value = false;
      }, 1500);
    }
  };

  const clearStatusPolling = () => {
    drawerSequence += 1;
    requestSequence += 1;
    clearTimeout(pollingTimer);
    pendingBackup = null;
    pendingPatrol = null;
    runningBackup.value = false;
    runningPatrol.value = false;
    loading.value = false;
    saving.value = false;
    status.value = null;
    loadedSettingsKey = '';
  };
  watch(() => props.open, (isOpen) => {
    if (isOpen) void loadStatus();
    else clearStatusPolling();
  }, { immediate: true, flush: 'sync' });
  onScopeDispose(clearStatusPolling);

  return {
    loading,
    saving,
    runningBackup,
    runningPatrol,
    copiedSha,
    status,
    form,
    permissions,
    dirValidation,
    loadStatus,
    handleSaveSettings,
    handleRunBackup,
    handleRunPatrol,
    handleCopySha,
  };
}
