/**
 * 自动同步事件通知扩展点。
 * @description 默认实现仅输出结构化运行日志；后续可通过 registerAutoSyncNotifier 接入企业微信、钉钉、邮件等外部通知通道。
 */

import { isTestHookAllowed } from './test-hooks.mjs';

const autoSyncNotifiers = new Set();

/**
 * 注册自定义自动同步事件通知器（例如企业微信 / 钉钉 / 邮件告警适配器）。
 * @param {(event: Object) => (void | Promise<void>)} notifier - 通知回调
 * @returns {() => void} 注销函数
 */
export function registerAutoSyncNotifier(notifier) {
  if (typeof notifier !== 'function') {
    throw new TypeError('自动同步通知器必须为函数');
  }
  autoSyncNotifiers.add(notifier);
  return () => {
    autoSyncNotifiers.delete(notifier);
  };
}

/**
 * 派发自动同步事件通知（默认写日志，并尽力通知全部已注册扩展通道，任何异常绝不外抛）。
 * @param {Object} event - 自动同步事件
 */
export async function notifyAutoSyncEvent(event = {}) {
  try {
    const level = event.status === 'failed' || event.status === 'needs_confirmation' ? 'warn' : 'info';
    const summary = `[auto-sync] pipeline=${event.pipelineId || ''} ${event.fromEnvLabel || ''}→${event.toEnvLabel || ''} target=#${event.sourceTargetId || ''} record=#${event.sourceRecordId || ''} status=${event.status || ''} attempts=${event.attempts ?? 0}${event.batchId ? ` batch=${event.batchId}` : ''}${event.errorCode ? ` code=${event.errorCode}` : ''}${event.message ? ` msg=${event.message}` : ''}`;
    if (level === 'warn') console.warn(summary);
    else console.info(summary);
  } catch {
    // 忽略日志输出异常
  }

  // 预留扩展点：后续可在此接入企业微信 / 钉钉 / 邮件等外部通知订阅器
  if (!autoSyncNotifiers.size) return;
  const snapshot = [...autoSyncNotifiers];
  for (const notifier of snapshot) {
    try {
      await notifier(event);
    } catch (error) {
      console.warn('[deploy-auto-sync-notifier] 外部通知器执行异常:', error?.message || error);
    }
  }
}

/**
 * 仅供测试环境清空自定义通知器。
 */
export function __clearAutoSyncNotifiersForTests() {
  if (!isTestHookAllowed()) {
    throw new Error('Test hooks are strictly prohibited outside test execution environments');
  }
  autoSyncNotifiers.clear();
}
