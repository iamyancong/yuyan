/**
 * 前端发布与产物同步传输耗时埋点工具
 * @description 提供纯函数化的耗时/体积/吞吐格式化，以及零异常外抛的阶段耗时采集与总览汇总能力。
 */

const BYTE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB'];

/**
 * 格式化耗时（毫秒转秒，保留两位小数）。
 * @param {number} ms - 耗时（毫秒）
 * @returns {string} 格式化后的耗时文本，如 `1.25 s`
 */
export function formatDurationMs(ms) {
  const num = Number(ms);
  if (!Number.isFinite(num) || num <= 0) return '0.00 s';
  const seconds = num / 1000;
  if (!Number.isFinite(seconds) || seconds <= 0) return '0.00 s';
  return `${seconds.toFixed(2)} s`;
}

/**
 * 格式化字节数为人类可读大小。
 * @param {number} bytes - 字节数
 * @returns {string} 格式化后的大小文本，如 `1.50 MB`
 */
export function formatBytes(bytes) {
  const num = Number(bytes);
  if (!Number.isFinite(num) || num <= 0) return '0 B';
  if (num < 1024) {
    const rounded = Math.round(num);
    if (rounded < 1024) return `${rounded} B`;
  }
  let value = num;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < BYTE_UNITS.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  if (!Number.isFinite(value)) return '0 B';
  return `${value.toFixed(2)} ${BYTE_UNITS[unitIndex]}`;
}

/**
 * 格式化传输吞吐速率。
 * 当字节数或耗时 <= 0、非有限数或计算溢出时统一返回 `—`，避免出现 NaN/Infinity。
 * @param {number} bytes - 传输字节数
 * @param {number} ms - 传输耗时（毫秒）
 * @returns {string} 吞吐文本，如 `12.50 MB/s` 或 `—`
 */
export function formatThroughput(bytes, ms) {
  const bytesNum = Number(bytes);
  const msNum = Number(ms);
  if (!Number.isFinite(bytesNum) || !Number.isFinite(msNum) || bytesNum <= 0 || msNum <= 0) {
    return '—';
  }
  const seconds = msNum / 1000;
  if (!Number.isFinite(seconds) || seconds <= 0) return '—';
  const bytesPerSec = bytesNum / seconds;
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return '—';
  return `${formatBytes(bytesPerSec)}/s`;
}

/**
 * 判断数值是否为有效的非负有限数字。
 * @param {*} value - 待校验值
 * @returns {boolean} 是否有效
 */
function isValidNonNegativeNumber(value) {
  if (value === undefined || value === null || value === '') return false;
  const num = Number(value);
  return Number.isFinite(num) && num >= 0;
}

/**
 * 格式化单个阶段的耗时日志行。
 * @param {Object} record - 阶段记录
 * @returns {string} 日志文本
 */
function formatPhaseLogLine(record) {
  const segments = [`[耗时] ${record.label}：${formatDurationMs(record.durationMs)}`];
  if (isValidNonNegativeNumber(record.files)) {
    segments.push(`${Math.round(Number(record.files))} 个文件`);
  }
  if (isValidNonNegativeNumber(record.bytes)) {
    const rawBytes = Number(record.bytes);
    segments.push(formatBytes(rawBytes));
    if (isValidNonNegativeNumber(record.archiveBytes)) {
      segments.push(`压缩包 ${formatBytes(Number(record.archiveBytes))}`);
    }
    segments.push(`吞吐 ${formatThroughput(rawBytes, record.durationMs)}`);
  } else if (isValidNonNegativeNumber(record.archiveBytes)) {
    segments.push(`压缩包 ${formatBytes(Number(record.archiveBytes))}`);
  }
  return segments.join('，');
}

/**
 * 创建传输耗时采集器。
 * 所有方法均保证绝不抛异常（即使外部 log 回调抛错也会静默吞掉）。
 * @param {Object} [options={}] - 采集器选项
 * @param {(level: string, message: string, stage?: string) => void} [options.log] - 日志回调
 * @param {string} [options.stage='upload'] - 默认日志阶段
 * @param {() => number} [options.now] - 自定义时钟函数（返回毫秒，默认使用 performance.now）
 * @returns {{
 *   startPhase: (key: string, label: string, phaseOptions?: { stage?: string }) => Function,
 *   addPhase: (record: Object) => void,
 *   phases: () => Array<Object>,
 *   logSummary: (title?: string) => string,
 * }} 耗时采集器实例
 */
export function createTransferMetrics(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const log = typeof opts.log === 'function' ? opts.log : null;
  const defaultStage = typeof opts.stage === 'string' && opts.stage ? opts.stage : 'upload';
  const clock = typeof opts.now === 'function' ? opts.now : () => performance.now();
  const recordedPhases = [];

  /**
   * 安全读取当前时间戳（毫秒）。
   * @returns {number} 时间戳
   */
  const safeNow = () => {
    try {
      const value = Number(clock());
      return Number.isFinite(value) ? value : Date.now();
    } catch {
      return Date.now();
    }
  };

  /**
   * 安全输出日志，任何异常均被吞掉。
   * @param {string} level - 日志级别
   * @param {string} message - 日志内容
   * @param {string} [logStage] - 日志阶段
   */
  const safeLog = (level, message, logStage) => {
    if (!log) return;
    try {
      log(level, message, logStage || defaultStage);
    } catch {
      // 耗时埋点绝不影响发布主流程
    }
  };

  /**
   * 开始记录一个耗时阶段，返回幂等的结束函数（重复调用仅首次生效）。
   * @param {string} key - 阶段唯一键
   * @param {string} label - 阶段中文名称
   * @param {{ stage?: string }} [phaseOptions={}] - 阶段选项
   * @returns {Function} 结束回调 end({ files?, bytes?, archiveBytes?, stage? })
   */
  const startPhase = (key, label, phaseOptions = {}) => {
    const startedAt = safeNow();
    const safeKey = String(key || '').trim();
    const safeLabel = String(label || safeKey || '未知阶段').trim();
    const phaseStage = (phaseOptions && typeof phaseOptions === 'object' && phaseOptions.stage) || defaultStage;
    let ended = false;
    let savedRecord = null;

    const end = (meta = {}) => {
      try {
        if (ended) return savedRecord;
        ended = true;
        const durationMs = Math.max(0, safeNow() - startedAt);
        const safeMeta = meta && typeof meta === 'object' ? meta : {};
        const record = {
          key: safeKey,
          label: safeLabel,
          durationMs: Number.isFinite(durationMs) ? durationMs : 0,
        };
        if (isValidNonNegativeNumber(safeMeta.files)) {
          record.files = Math.round(Number(safeMeta.files));
        }
        if (isValidNonNegativeNumber(safeMeta.bytes)) {
          record.bytes = Number(safeMeta.bytes);
        }
        if (isValidNonNegativeNumber(safeMeta.archiveBytes)) {
          record.archiveBytes = Number(safeMeta.archiveBytes);
        }
        savedRecord = record;
        recordedPhases.push(record);
        safeLog('info', formatPhaseLogLine(record), safeMeta.stage || phaseStage);
        return record;
      } catch {
        return savedRecord;
      }
    };
    // 兼容既可直接调用 end(...) 也可通过 handle.end(...) 调用的方式
    end.end = end;
    return end;
  };

  /**
   * 合并一个已记录的外部阶段（例如上游提取阶段），不重复输出单阶段日志。
   * @param {Object} record - 外部阶段记录
   */
  const addPhase = (record) => {
    try {
      if (!record || typeof record !== 'object') return;
      const safeKey = String(record.key || '').trim();
      const safeLabel = String(record.label || safeKey || '').trim();
      if (!safeLabel) return;
      const rawMs = Number(record.durationMs);
      const normalized = {
        key: safeKey,
        label: safeLabel,
        durationMs: Number.isFinite(rawMs) && rawMs > 0 ? rawMs : 0,
      };
      if (isValidNonNegativeNumber(record.files)) {
        normalized.files = Math.round(Number(record.files));
      }
      if (isValidNonNegativeNumber(record.bytes)) {
        normalized.bytes = Number(record.bytes);
      }
      if (isValidNonNegativeNumber(record.archiveBytes)) {
        normalized.archiveBytes = Number(record.archiveBytes);
      }
      recordedPhases.push(normalized);
    } catch {
      // 忽略异常外部记录
    }
  };

  /**
   * 获取当前已记录的全部阶段副本。
   * @returns {Array<Object>} 阶段列表
   */
  const phases = () => {
    try {
      return recordedPhases.map((item) => ({ ...item }));
    } catch {
      return [];
    }
  };

  /**
   * 输出耗时总览日志，仅列出实际发生的阶段，合计为各阶段之和；传入合法正值 wallClockMs 时追加「全程」墙钟耗时。
   * @param {string|{ title?: string, wallClockMs?: number }} [title] - 可选标题（例如 `失败前`）或选项对象
   * @param {{ wallClockMs?: number }} [summaryOptions={}] - 可选汇总选项
   * @returns {string} 实际输出的汇总文本；若无已发生阶段则返回空字符串
   */
  const logSummary = (title, summaryOptions = {}) => {
    try {
      if (!recordedPhases.length) return '';
      const totalMs = recordedPhases.reduce((sum, item) => {
        const ms = Number(item.durationMs);
        return sum + (Number.isFinite(ms) && ms > 0 ? ms : 0);
      }, 0);
      const isObjArg = Boolean(title && typeof title === 'object');
      const rawTitle = isObjArg ? title.title : title;
      const rawWallClockMs = isObjArg ? title.wallClockMs : summaryOptions?.wallClockMs;
      const normalizedTitle = String(rawTitle || '').trim();
      const heading = !normalizedTitle
        ? '耗时总览'
        : (normalizedTitle.includes('耗时总览') ? normalizedTitle : `耗时总览（${normalizedTitle}）`);
      const parts = recordedPhases.map((item) => `${item.label} ${formatDurationMs(item.durationMs)}`);
      parts.push(`合计 ${formatDurationMs(totalMs)}`);
      const wallClockNum = Number(rawWallClockMs);
      if (Number.isFinite(wallClockNum) && wallClockNum > 0) {
        parts.push(`全程 ${formatDurationMs(wallClockNum)}`);
      }
      const line = `[${heading}] ${parts.join(' · ')}`;
      safeLog('info', line, defaultStage);
      return line;
    } catch {
      return '';
    }
  };

  return {
    startPhase,
    addPhase,
    phases,
    logSummary,
  };
}
