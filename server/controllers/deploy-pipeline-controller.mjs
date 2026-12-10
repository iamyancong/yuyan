/**
 * 前端多环境发布编排 HTTP 控制器。
 * @description 提供编排链路 CRUD、版本对齐矩阵、例外覆盖与目标下游上下文查询接口。
 */

import {
  createPipeline,
  deletePipeline,
  deletePipelineOverride,
  getPipeline,
  listPipelines,
  updatePipeline,
  upsertPipelineOverride,
} from '../services/deploy-pipeline-store.mjs';
import {
  buildPipelineMatrix,
  previewDraftPipeline,
  resolveTargetPromotionContexts,
  suggestDeployPipelines,
} from '../services/deploy-pipeline-resolver.mjs';
import {
  executePreparedPromotion,
  getEnrichedPromotionBatch,
  preparePromotionExecution,
  previewBatchPromotion,
  previewPromotion,
  retryBatchPromotionFailed,
  startBatchPromotion,
} from '../services/deploy-promotion-service.mjs';
import {
  executeScheduledTargetTask,
  extractGitlabTokenFromRequest,
  getActiveTargetTaskSnapshot,
  scheduleBackgroundTargetTask,
} from './deploy-controller.mjs';
import { configureAutoSync } from '../services/deploy-auto-sync-service.mjs';
import { batchSetPipelineOverrideAutoSync } from '../services/deploy-pipeline-override-batch.mjs';
import { publishDeployEvent } from '../services/deploy-event-service.mjs';

// 注入后台任务调度器并注册发布生效监听（幂等，避免 service → controller 循环依赖）
configureAutoSync({ scheduleTargetTask: scheduleBackgroundTargetTask });

/**
 * 统一错误响应输出。
 * @param {import('express').Response} res - Express 响应对象
 * @param {any} error - 错误对象
 * @param {number} [fallbackStatus=400] - 默认状态码
 */
function sendPipelineError(res, error, fallbackStatus = 400) {
  const status = Number(error?.status || error?.statusCode || fallbackStatus);
  res.status(status >= 400 && status < 600 ? status : fallbackStatus).json({
    success: false,
    message: error?.message || '发布编排请求失败',
    ...(error?.code ? { code: error.code } : {}),
    ...(error?.details ? { data: error.details } : {}),
  });
}

/** 获取编排链路列表 */
export async function handleListPipelines(_req, res) {
  try {
    const data = await listPipelines();
    res.json({ success: true, data });
  } catch (error) {
    sendPipelineError(res, error, 500);
  }
}

/** 智能发现可一键生成的编排链路建议 */
export async function handleSuggestPipelines(_req, res) {
  try {
    const data = await suggestDeployPipelines();
    res.json({ success: true, data });
  } catch (error) {
    sendPipelineError(res, error, 500);
  }
}

/** 预览草稿编排配置（不入库）的应用合并与路径映射结果 */
export async function handlePreviewDraftPipeline(req, res) {
  try {
    const data = await previewDraftPipeline(req.body || {});
    res.json({ success: true, data });
  } catch (error) {
    sendPipelineError(res, error, 400);
  }
}

/** 获取单条编排链路详情 */
export async function handleGetPipeline(req, res) {
  try {
    const data = await getPipeline(Number(req.params.id));
    if (!data) {
      res.status(404).json({ success: false, message: '编排链路不存在' });
      return;
    }
    res.json({ success: true, data });
  } catch (error) {
    sendPipelineError(res, error, 500);
  }
}

/** 新建编排链路 */
export async function handleCreatePipeline(req, res) {
  try {
    const data = await createPipeline(req.body || {});
    publishDeployEvent({ domains: ['pipelines'] });
    res.json({ success: true, data });
  } catch (error) {
    sendPipelineError(res, error, 400);
  }
}

/** 更新编排链路 */
export async function handleUpdatePipeline(req, res) {
  try {
    const data = await updatePipeline(Number(req.params.id), req.body || {});
    if (!data) {
      res.status(404).json({ success: false, message: '编排链路不存在' });
      return;
    }
    publishDeployEvent({ domains: ['pipelines'] });
    res.json({ success: true, data });
  } catch (error) {
    sendPipelineError(res, error, 400);
  }
}

/** 删除编排链路 */
export async function handleDeletePipeline(req, res) {
  try {
    const data = await deletePipeline(Number(req.params.id));
    if (!data.deletedPipelines) {
      res.status(404).json({ success: false, message: '编排链路不存在' });
      return;
    }
    publishDeployEvent({ domains: ['pipelines', 'targets'] });
    res.json({ success: true, data });
  } catch (error) {
    sendPipelineError(res, error, 400);
  }
}

/** 查询编排链路跨环境应用版本对齐矩阵 */
export async function handleGetPipelineMatrix(req, res) {
  try {
    const data = await buildPipelineMatrix(Number(req.params.id), {
      fromStageId: Number(req.query.fromStageId || 0),
      toStageId: Number(req.query.toStageId || 0),
    });
    if (!data) {
      res.status(404).json({ success: false, message: '编排链路不存在' });
      return;
    }
    res.json({ success: true, data });
  } catch (error) {
    sendPipelineError(res, error, 400);
  }
}

/** 保存或更新单项目例外覆盖规则 */
export async function handleUpsertPipelineOverride(req, res) {
  try {
    const data = await upsertPipelineOverride(Number(req.params.id), req.body || {});
    publishDeployEvent({ domains: ['pipelines'] });
    res.json({ success: true, data });
  } catch (error) {
    sendPipelineError(res, error, 400);
  }
}

/** 批量设置多个应用的自动同步覆盖规则 */
export async function handleBatchSetPipelineOverrideAutoSync(req, res) {
  try {
    const data = await batchSetPipelineOverrideAutoSync(Number(req.params.id), req.body || {});
    res.json({ success: true, data });
  } catch (error) {
    sendPipelineError(res, error, 400);
  }
}

/** 删除单项目例外覆盖规则 */
export async function handleDeletePipelineOverride(req, res) {
  try {
    const data = await deletePipelineOverride(Number(req.params.id), Number(req.params.overrideId));
    publishDeployEvent({ domains: ['pipelines'] });
    res.json({ success: true, data });
  } catch (error) {
    sendPipelineError(res, error, 400);
  }
}

/** 查询单个部署目标命中的下游编排流转上下文 */
export async function handleGetTargetPipelines(req, res) {
  try {
    const data = await resolveTargetPromotionContexts(Number(req.params.id));
    res.json({ success: true, data });
  } catch (error) {
    sendPipelineError(res, error, 500);
  }
}

/** 晋级前预检（源版本摘要、下游映射、自动派生提示、UAT 清理预览） */
export async function handlePreviewPromotion(req, res) {
  try {
    const data = await previewPromotion(Number(req.params.id), req.body || {});
    res.json({ success: true, data });
  } catch (error) {
    sendPipelineError(res, error, 400);
  }
}

/** 执行单应用晋级同步（复用统一调度器与 SSE 进度流） */
export async function handlePromoteTarget(req, res) {
  let prepared;
  try {
    prepared = await preparePromotionExecution(Number(req.params.id), req.body || {});
  } catch (error) {
    sendPipelineError(res, error, 400);
    return;
  }
  const gitlabToken = extractGitlabTokenFromRequest(req);
  await executeScheduledTargetTask(req, res, {
    targetId: prepared.downstreamTarget.id,
    action: prepared.action,
    body: req.body || {},
    runner: (signal, emit) =>
      executePreparedPromotion(prepared, { ...(req.body || {}), gitlabToken, signal }, emit),
  });
}

/** 批量晋级前统一预检 */
export async function handlePreviewBatchPromotion(req, res) {
  try {
    const data = await previewBatchPromotion(Number(req.params.id), req.body || {});
    res.json({ success: true, data });
  } catch (error) {
    sendPipelineError(res, error, 400);
  }
}

/** 发起批量同步任务 */
export async function handleStartBatchPromotion(req, res) {
  try {
    const gitlabToken = extractGitlabTokenFromRequest(req);
    const data = await startBatchPromotion(Number(req.params.id), req.body || {}, {
      scheduleTargetTask: scheduleBackgroundTargetTask,
      gitlabToken,
    });
    res.json({ success: true, data });
  } catch (error) {
    sendPipelineError(res, error, 400);
  }
}

/** 查询批量同步批次最新状态（融合实时任务进度与日志） */
export async function handleGetPromotionBatch(req, res) {
  try {
    const data = await getEnrichedPromotionBatch(String(req.params.batchId || ''), {
      getActiveSnapshot: getActiveTargetTaskSnapshot,
    });
    if (!data) {
      res.status(404).json({ success: false, message: '批量同步记录不存在' });
      return;
    }
    res.json({ success: true, data });
  } catch (error) {
    sendPipelineError(res, error, 500);
  }
}

/** 一键重试批量同步中的失败项 */
export async function handleRetryBatchPromotionFailed(req, res) {
  try {
    const gitlabToken = extractGitlabTokenFromRequest(req);
    const data = await retryBatchPromotionFailed(String(req.params.batchId || ''), req.body || {}, {
      scheduleTargetTask: scheduleBackgroundTargetTask,
      gitlabToken,
    });
    res.json({ success: true, data });
  } catch (error) {
    sendPipelineError(res, error, 400);
  }
}
