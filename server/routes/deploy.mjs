/**
 * 独立服务器部署路由
 * @description 定义服务器配置、部署目标、发布记录和 Nginx 配置文件 API
 */

import express from 'express';
import {
  appendArtifactChunk,
  cancelCentralOperation,
  createArtifactJob,
  finalizeArtifactJob,
  getCentralOperation,
  listCentralOperations,
} from '../services/artifact-job-service.mjs';
import {
  handleCreateServer,
  handleCreateTarget,
  handleCreateNginxInstance,
  handleDiscoverServerNginx,
  handleDeleteNginxInstance,
  handleDeleteServer,
  handleDeleteTarget,
  handleGetTargetCleanupPreview,
  handleDeployTarget,
  handleDownloadNginxInstanceArchive,
  handleListNginxInstanceArchiveSites,
  handleSaveNginxInstanceArchive,
  handleGetNextNginxInstancePort,
  handleInspectNginxInstanceStorage,
  handlePruneNginxInstanceBackups,
  handleStartNginxStoragePruneJob,
  handleGetLatestNginxStoragePruneJob,
  handleGetNginxStoragePruneJob,
  handleCancelNginxStoragePruneJob,
  handlePreviewTargetOrphanAssets,
  handleCleanTargetOrphanAssets,
  handleGetTargetDeployProgress,
  handleGetDeployTaskReconciliation,
  handleGetRecord,
  handleGetNextNginxRuntimePort,
  handleGetNginxInstanceStatus,
  handleGetNginxRuntime,
  handleInitNginxRuntime,
  handleInitNginxInstance,
  handleListNginxInstances,
  handleListDeployRootOptions,
  handleGetServerFsRoots,
  handleListServerFsEntries,
  handleReadServerFsContent,
  handleDownloadServerFsEntry,
  handleCreateServerFsDownloadTicket,
  handleGetServerFsSize,
  handleExecServerCommand,
  handleDeployEvents,
  handleListRecords,
  handleGetRuntimeMetrics,
  handleListServers,
  handleReorderServers,
  handleListTargets,
  handleListTargetRuntimeSnapshots,
  handleReadNginxConfig,
  handleRollbackRecord,
  handleRefreshNginxInstanceScript,
  handleRunNginxInstanceAction,
  handleRunNginxRuntimeAction,
  handleSaveNginxConfig,
  handleListNginxConfigHistory,
  handleReadNginxConfigHistoryItem,
  handleStopDeployTarget,
  handleSyncTargetNginxSite,
  handleTestNginx,
  handleTestServer,
  handleUndoRollbackRecord,
  handleUpdateServer,
  handleUpdateTarget,
  handleUpdateNginxInstance,
  handleListJdks,
  handleCreateJdk,
  handleUpdateJdk,
  handleDeleteJdk,
  handleCheckAppUpdate,
  handleCheckTauriAppUpdate,
  handleGetAppUpdateCacheStatus,
  handleDownloadAppUpdateAsset,
  handleTestJdk,
  handleScanLocalJdks,
  handleListServerJavaRuntimes,
  handleCreateServerJavaRuntime,
  handleScanServerJavaRuntimes,
  handleTestServerJavaRuntime,
  handleDeleteServerJavaRuntime,
  handleInspectBackendTarget,
  handleGetBackendServiceStatus,
  handleRunBackendServiceAction,
  handleReadBackendServiceLogs,
  handleGenerateTargetOpenApi,
  handleGetLatestTargetOpenApi,
  handleReadOpenApiArtifact,
  handleDownloadOpenApiArtifact,
  handleListDeployEnvironments,
  handleCreateDeployEnvironment,
  handleUpdateDeployEnvironment,
  handleDeleteDeployEnvironment,
  requireSystemAdmin,
  handleGetCentralBackupAccess,
  handleGetCentralBackupStatus,
  handleUpdateCentralBackupSettings,
  handleRunCentralBackup,
  handleRunNginxConfigPatrol,
  handleGetTargetNginxCentralSnapshot,
} from '../controllers/deploy-controller.mjs';
import {
  handleListPipelines,
  handleSuggestPipelines,
  handlePreviewDraftPipeline,
  handleGetPipeline,
  handleCreatePipeline,
  handleUpdatePipeline,
  handleDeletePipeline,
  handleGetPipelineMatrix,
  handleUpsertPipelineOverride,
  handleBatchSetPipelineOverrideAutoSync,
  handleDeletePipelineOverride,
  handleGetTargetPipelines,
  handlePreviewPromotion,
  handlePromoteTarget,
  handlePreviewBatchPromotion,
  handleStartBatchPromotion,
  handleGetPromotionBatch,
  handleRetryBatchPromotionFailed,
} from '../controllers/deploy-pipeline-controller.mjs';

const router = express.Router();

/** 发送产物 v2 稳定错误。 */
function sendArtifactError(res, error) {
  const issue = error?.issues?.[0];
  res.status(Number(error?.status || (issue ? 400 : 500))).json({
    success: false,
    error: {
      code: String(error?.code || (issue ? 'invalid_request' : 'artifact_job_error')),
      message: String(issue?.message || error?.message || '产物任务失败'),
      retryable: false,
      ...(Number.isSafeInteger(error?.expectedOffset) ? { expectedOffset: error.expectedOffset } : {}),
    },
  });
}

router.post('/artifact-jobs', async (req, res) => {
  try { res.json({ success: true, data: await createArtifactJob(req.body) }); } catch (error) { sendArtifactError(res, error); }
});
router.put('/artifact-jobs/:id/chunks', express.raw({ type: 'application/octet-stream', limit: '8mb' }), async (req, res) => {
  try { res.json({ success: true, data: await appendArtifactChunk(req.params.id, req.headers['content-range'], req.body) }); } catch (error) { sendArtifactError(res, error); }
});
router.post('/artifact-jobs/:id/finalize', async (req, res) => {
  try { res.json({ success: true, data: await finalizeArtifactJob(req.params.id) }); } catch (error) { sendArtifactError(res, error); }
});
router.get('/operations', async (req, res) => {
  try { res.json({ success: true, data: await listCentralOperations(req.query) }); } catch (error) { sendArtifactError(res, error); }
});
router.get('/operations/:id', async (req, res) => {
  try { res.json({ success: true, data: await getCentralOperation(req.params.id) }); } catch (error) { sendArtifactError(res, error); }
});
router.post('/operations/:id/cancel', async (req, res) => {
  try { res.json({ success: true, data: await cancelCentralOperation(req.params.id, req) }); } catch (error) { sendArtifactError(res, error); }
});

router.get('/jdks', handleListJdks);
router.post('/jdks', handleCreateJdk);
router.post('/jdks/scan', handleScanLocalJdks);
router.put('/jdks/:id', handleUpdateJdk);
router.delete('/jdks/:id', handleDeleteJdk);
router.post('/jdks/:id/test', handleTestJdk);

router.get('/servers', handleListServers);
router.post('/servers', handleCreateServer);
router.post('/servers/reorder', handleReorderServers);
router.put('/servers/:id', handleUpdateServer);
router.delete('/servers/:id', handleDeleteServer);
router.post('/servers/:id/test', handleTestServer);
router.get('/servers/:id/java-runtimes', handleListServerJavaRuntimes);
router.post('/servers/:id/java-runtimes', handleCreateServerJavaRuntime);
router.post('/servers/:id/java-runtimes/scan', handleScanServerJavaRuntimes);
router.post('/java-runtimes/:id/test', handleTestServerJavaRuntime);
router.delete('/java-runtimes/:id', handleDeleteServerJavaRuntime);
router.get('/environments', handleListDeployEnvironments);
router.post('/environments', handleCreateDeployEnvironment);
router.put('/environments/:id', handleUpdateDeployEnvironment);
router.delete('/environments/:id', handleDeleteDeployEnvironment);
router.get('/servers/:id/deploy-root-options', handleListDeployRootOptions);
router.get('/servers/:id/fs/roots', handleGetServerFsRoots);
router.get('/servers/:id/fs/list', handleListServerFsEntries);
router.get('/servers/:id/fs/read', handleReadServerFsContent);
router.get('/servers/:id/fs/download', handleDownloadServerFsEntry);
router.post('/servers/:id/fs/download-ticket', handleCreateServerFsDownloadTicket);
router.post('/servers/:id/fs/size', handleGetServerFsSize);
router.post('/servers/:id/exec', handleExecServerCommand);
router.get('/servers/:id/nginx-discovery', handleDiscoverServerNginx);
router.get('/servers/:id/nginx-instances', handleListNginxInstances);
router.post('/servers/:id/nginx-instances', handleCreateNginxInstance);
router.get('/servers/:id/nginx-runtime', handleGetNginxRuntime);
router.post('/servers/:id/nginx-runtime/init', handleInitNginxRuntime);
router.get('/servers/:id/nginx-runtime/next-port', handleGetNextNginxRuntimePort);
router.post('/servers/:id/nginx-runtime/:action', handleRunNginxRuntimeAction);
router.put('/nginx-instances/:id', handleUpdateNginxInstance);
router.delete('/nginx-instances/:id', handleDeleteNginxInstance);
router.get('/nginx-instances/:id/archive-sites', handleListNginxInstanceArchiveSites);
router.get('/nginx-instances/:id/archive', handleDownloadNginxInstanceArchive);
router.post('/nginx-instances/:id/archive-save', handleSaveNginxInstanceArchive);
router.get('/nginx-instances/:id/status', handleGetNginxInstanceStatus);
router.post('/nginx-instances/:id/init', handleInitNginxInstance);
router.post('/nginx-instances/:id/refresh-script', handleRefreshNginxInstanceScript);
router.post('/nginx-instances/:id/actions/:action', handleRunNginxInstanceAction);
router.get('/nginx-instances/:id/next-port', handleGetNextNginxInstancePort);
router.get('/nginx-instances/:id/storage/inspect', handleInspectNginxInstanceStorage);
router.post('/nginx-instances/:id/storage/prune-backups', handlePruneNginxInstanceBackups);
router.post('/nginx-instances/:id/storage/prune-jobs', handleStartNginxStoragePruneJob);
router.get('/nginx-instances/:id/storage/prune-jobs/latest', handleGetLatestNginxStoragePruneJob);
router.get('/nginx-instances/:id/storage/prune-jobs/:jobId', handleGetNginxStoragePruneJob);
router.post('/nginx-instances/:id/storage/prune-jobs/:jobId/cancel', handleCancelNginxStoragePruneJob);

router.get('/targets', handleListTargets);
router.get('/targets/runtime-snapshots', handleListTargetRuntimeSnapshots);
router.get('/events', handleDeployEvents);
router.post('/targets', handleCreateTarget);
router.put('/targets/:id', handleUpdateTarget);
router.delete('/targets/:id', handleDeleteTarget);
router.get('/targets/:id/cleanup-preview', handleGetTargetCleanupPreview);
router.post('/targets/:id/storage/orphan-assets/preview', handlePreviewTargetOrphanAssets);
router.post('/targets/:id/storage/orphan-assets/clean', handleCleanTargetOrphanAssets);
router.post('/targets/:id/nginx-site/sync', handleSyncTargetNginxSite);
router.get('/targets/:id/nginx-conf', handleReadNginxConfig);
router.get('/targets/:id/nginx-conf/central-snapshot', handleGetTargetNginxCentralSnapshot);
router.get('/targets/:id/nginx-conf/history', handleListNginxConfigHistory);
router.get('/targets/:id/nginx-conf/history/:name', handleReadNginxConfigHistoryItem);
router.put('/targets/:id/nginx-conf', handleSaveNginxConfig);
router.post('/targets/:id/nginx-test', handleTestNginx);
router.get('/targets/:id/deploy-progress', handleGetTargetDeployProgress);
router.get('/targets/:id/deploy-tasks/:taskId', handleGetDeployTaskReconciliation);
router.post('/targets/:id/deploy', handleDeployTarget);
router.post('/targets/:id/deploy/stop', handleStopDeployTarget);
router.get('/targets/:id/pipelines', handleGetTargetPipelines);

// 前端多环境发布编排接口（suggestions / preview-draft / batches 固定路径需置于 :id 之前）
router.get('/pipelines', handleListPipelines);
router.post('/pipelines', handleCreatePipeline);
router.get('/pipelines/suggestions', handleSuggestPipelines);
router.post('/pipelines/preview-draft', handlePreviewDraftPipeline);
router.get('/pipelines/batches/:batchId', handleGetPromotionBatch);
router.post('/pipelines/batches/:batchId/retry-failed', handleRetryBatchPromotionFailed);
router.get('/pipelines/:id', handleGetPipeline);
router.put('/pipelines/:id', handleUpdatePipeline);
router.delete('/pipelines/:id', handleDeletePipeline);
router.get('/pipelines/:id/matrix', handleGetPipelineMatrix);
router.post('/pipelines/:id/preview', handlePreviewPromotion);
router.post('/pipelines/:id/promote', handlePromoteTarget);
router.post('/pipelines/:id/batch-preview', handlePreviewBatchPromotion);
router.post('/pipelines/:id/batch-promote', handleStartBatchPromotion);
router.put('/pipelines/:id/overrides', handleUpsertPipelineOverride);
router.put('/pipelines/:id/overrides/auto-sync-batch', handleBatchSetPipelineOverrideAutoSync);
router.delete('/pipelines/:id/overrides/:overrideId', handleDeletePipelineOverride);
router.post('/targets/:id/inspect', handleInspectBackendTarget);
router.get('/targets/:id/service-status', handleGetBackendServiceStatus);
router.post('/targets/:id/service-actions/:action', handleRunBackendServiceAction);
router.get('/targets/:id/service-logs', handleReadBackendServiceLogs);
router.post('/targets/:id/openapi/generate', handleGenerateTargetOpenApi);
router.get('/targets/:id/openapi/latest', handleGetLatestTargetOpenApi);
router.get('/openapi-artifacts/:id/content', handleReadOpenApiArtifact);
router.get('/openapi-artifacts/:id/download', handleDownloadOpenApiArtifact);

router.get('/metrics', handleGetRuntimeMetrics);

router.get('/central-backup/access', handleGetCentralBackupAccess);
router.get('/central-backup', requireSystemAdmin, handleGetCentralBackupStatus);
router.put('/central-backup/settings', requireSystemAdmin, handleUpdateCentralBackupSettings);
router.post('/central-backup/run', requireSystemAdmin, handleRunCentralBackup);
router.post('/central-backup/patrol', requireSystemAdmin, handleRunNginxConfigPatrol);

router.get('/records', handleListRecords);
router.get('/records/:id', handleGetRecord);
router.post('/records/:id/rollback', handleRollbackRecord);
router.post('/records/:id/undo-rollback', handleUndoRollbackRecord);

// 原始数据库备份/恢复不再对桌面端开放，避免跨用户整库复制。
router.all('/db/backup', (_req, res) => res.status(410).json({ success: false, error: { code: 'raw_database_sync_removed', message: '原始数据库同步已移除，请直接刷新中央数据' } }));
router.all('/db/restore', (_req, res) => res.status(410).json({ success: false, error: { code: 'raw_database_sync_removed', message: '原始数据库恢复已移除' } }));

// 自动更新检测与原生下载代理接口
router.get('/app-update/check', handleCheckAppUpdate);
router.get('/app-update/tauri/:target/:arch/:currentVersion', handleCheckTauriAppUpdate);
router.get('/app-update/cache-status', handleGetAppUpdateCacheStatus);
router.get('/app-update/download-asset', handleDownloadAppUpdateAsset);

export default router;
