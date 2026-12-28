/**
 * 部署目录安全与清理策略模块。
 * @description 遵循“只清理雨燕明确发布过的项，未识别项默认保留”的防御性原则，
 * 提供部署根目录规范化、风险分级、清单解析与清理规划等纯函数逻辑。
 */

import crypto from 'node:crypto';

export const RESERVED_DEPLOY_ENTRIES = Object.freeze([
  '.yuyan-backups',
  '.yuyan-manifests',
  '.yuyan-deploy.lock',
  '.yuyan-state',
]);

/**
 * 判断是否为系统保留条目（包含 .yuyan-retiring-* 等临时暂存目录）。
 * @param {string} name - 条目名称
 * @returns {boolean} 是否为系统保留条目
 */
export function isReservedDeployEntry(name) {
  if (!name || typeof name !== 'string') return false;
  if (RESERVED_DEPLOY_ENTRIES.includes(name)) return true;
  if (name.startsWith('.yuyan-retiring-') || name.startsWith('.yuyan-trash-')) return true;
  return false;
}

/**
 * 辅助函数：连接两个 POSIX 路径。
 * @param {string} a - 基础路径
 * @param {string} b - 子路径
 * @returns {string} 连接后的路径
 */
function pathPosixJoin(a, b) {
  const cleanA = String(a || '').replace(/\/+$/, '');
  const cleanB = String(b || '').replace(/^\/+/, '');
  return `${cleanA}/${cleanB}`;
}

/**
 * 规范化前端应用类型。
 * @param {unknown} value - 原始应用类型
 * @returns {'main'|'micro'|''} 规范化后的应用类型
 */
export function normalizeApplicationKind(value) {
  if (value === 'main') return 'main';
  if (value === 'micro') return 'micro';
  return '';
}

/**
 * 判断部署目标或项目是否为主应用（仅基于名称/描述关键词）。
 * @param {Object} target - 部署目标或候选项目
 * @returns {boolean} 是否为主应用
 */
export function isMainDeployProject(target) {
  const text = `${target?.projectName || ''} ${target?.projectDescription || ''}`.toLowerCase();
  return text.includes('主应用');
}

/**
 * 判断部署目标是否为主应用（综合 projectType、applicationKind 与名称/描述兜底）。
 * 规则：
 * - 后端目标一律不视为主应用；
 * - applicationKind === 'main' 视为主应用；
 * - applicationKind === 'micro' 视为不是主应用；
 * - applicationKind 为空（历史数据）时，回落到 isMainDeployProject（名称或描述包含「主应用」，不区分大小写）。
 *
 * @param {Object|null|undefined} target - 部署目标对象（兼容 camelCase 与 snake_case 字段）
 * @returns {boolean} 是否为主应用
 */
export function isMainDeployTarget(target) {
  if (!target || (target.projectType || target.project_type) === 'backend') return false;
  const kind = normalizeApplicationKind(target.applicationKind ?? target.application_kind);
  if (kind === 'main') return true;
  if (kind === 'micro') return false;
  return isMainDeployProject({
    projectName: target.projectName ?? target.project_name ?? '',
    projectDescription: target.projectDescription ?? target.project_description ?? '',
  });
}

/**
 * 解析本次保存（创建或编辑）后将生效的目标身份与主应用状态。
 * 编辑时 payload 中未传入（undefined）的 applicationKind / projectName / projectDescription 回落到库里现有值。
 *
 * @param {Object} [payload={}] - 本次提交的目标参数
 * @param {Object|null} [current=null] - 编辑时数据库中的现有目标（兼容 camelCase 与 snake_case 字段）
 * @returns {{
 *   projectType: 'frontend'|'backend',
 *   applicationKind: 'main'|'micro'|'',
 *   projectName: string,
 *   projectDescription: string,
 *   isMain: boolean
 * }} 保存后生效的目标身份
 */
export function resolveEffectiveTargetIdentity(payload = {}, current = null) {
  const rawType = payload.projectType !== undefined
    ? payload.projectType
    : (current?.projectType ?? current?.project_type);
  const projectType = rawType === 'backend' ? 'backend' : 'frontend';
  const currentKind = normalizeApplicationKind(current?.applicationKind ?? current?.application_kind);
  const applicationKind = projectType === 'backend'
    ? ''
    : (payload.applicationKind !== undefined
      ? normalizeApplicationKind(payload.applicationKind)
      : currentKind);
  const projectName = payload.projectName !== undefined
    ? String(payload.projectName ?? '')
    : String(current?.projectName ?? current?.project_name ?? '');
  const projectDescription = payload.projectDescription !== undefined
    ? String(payload.projectDescription ?? '')
    : String(current?.projectDescription ?? current?.project_description ?? '');
  return {
    projectType,
    applicationKind,
    projectName,
    projectDescription,
    isMain: isMainDeployTarget({ projectType, applicationKind, projectName, projectDescription }),
  };
}

/**
 * 比较两个已规范化 POSIX 绝对路径之间的词法包含关系。
 * @param {string} targetPath - 目标 S 的路径
 * @param {string} otherPath - 另一目标 O 的路径
 * @returns {'disjoint'|'same'|'target_ancestor'|'other_ancestor'} 路径关系
 */
export function classifyDeployRootPathRelation(targetPath, otherPath) {
  if (!targetPath || !otherPath) return 'disjoint';
  if (targetPath === otherPath) return 'same';
  if (targetPath === '/' || otherPath.startsWith(`${targetPath}/`)) return 'target_ancestor';
  if (otherPath === '/' || targetPath.startsWith(`${otherPath}/`)) return 'other_ancestor';
  return 'disjoint';
}

/**
 * 判断正在保存的目标 S 与同物理服务器上的另一目标 O 的目录重叠是否允许。
 * 规则：
 * 1. 无重叠（disjoint）：允许；
 * 2. 任一方是后端目标：任何重叠（同路径或嵌套）一律拒绝（backend_deploy_root_conflict）；
 * 3. 两个前端且为同一实际目录（same）：一律拒绝（deploy_root_occupied）；
 * 4. 两个前端嵌套且 requireIndependentRoot === false（流水线托管创建）：允许；
 * 5. 两个前端嵌套且 requireIndependentRoot === true：当且仅当「祖先那一方」是主应用时允许，否则拒绝（deploy_root_occupied）。
 *
 * @param {Object} params - 判定参数
 * @param {Object} params.target - 正在保存的目标 S
 * @param {Object} params.other - 同物理服务器上的另一目标 O
 * @param {'disjoint'|'same'|'target_ancestor'|'other_ancestor'} params.relation - S 与 O 的目录关系
 * @param {boolean} [params.requireIndependentRoot=true] - 是否要求独立目录（UI 保存为 true，流水线为 false）
 * @returns {{
 *   allowed: boolean,
 *   conflict: boolean,
 *   backendConflict: boolean,
 *   code: ''|'deploy_root_occupied'|'backend_deploy_root_conflict',
 *   relation: 'disjoint'|'same'|'target_ancestor'|'other_ancestor',
 *   ancestorRole: ''|'target'|'other',
 *   ancestorIsMain: boolean
 * }} 判定结果
 */
export function evaluateDeployRootOverlap({ target, other, relation, requireIndependentRoot = true }) {
  if (!relation || relation === 'disjoint') {
    return {
      allowed: true,
      conflict: false,
      backendConflict: false,
      code: '',
      relation: 'disjoint',
      ancestorRole: '',
      ancestorIsMain: false,
    };
  }
  const isTargetBackend = (target?.projectType || target?.project_type) === 'backend';
  const isOtherBackend = (other?.projectType || other?.project_type) === 'backend';
  if (isTargetBackend || isOtherBackend) {
    return {
      allowed: false,
      conflict: true,
      backendConflict: true,
      code: 'backend_deploy_root_conflict',
      relation,
      ancestorRole: relation === 'target_ancestor' ? 'target' : relation === 'other_ancestor' ? 'other' : '',
      ancestorIsMain: false,
    };
  }
  if (relation === 'same') {
    return {
      allowed: false,
      conflict: true,
      backendConflict: false,
      code: 'deploy_root_occupied',
      relation: 'same',
      ancestorRole: '',
      ancestorIsMain: false,
    };
  }
  const ancestorRole = relation === 'target_ancestor' ? 'target' : 'other';
  const ancestorTarget = ancestorRole === 'target' ? target : other;
  const ancestorIsMain = isMainDeployTarget(ancestorTarget);
  if (!requireIndependentRoot || ancestorIsMain) {
    return {
      allowed: true,
      conflict: false,
      backendConflict: false,
      code: '',
      relation,
      ancestorRole,
      ancestorIsMain,
    };
  }
  return {
    allowed: false,
    conflict: true,
    backendConflict: false,
    code: 'deploy_root_occupied',
    relation,
    ancestorRole,
    ancestorIsMain: false,
  };
}

/**
 * 计算目录重叠冲突的报错优先级（数值越小越优先上报：优先同一目录或后端冲突）。
 * @param {{backendConflict?: boolean, relation?: string}} verdict - 冲突判定结果
 * @returns {number} 优先级数值
 */
export function getDeployRootConflictPriority(verdict) {
  // 与旧实现一致：先前端目标冲突（同路径优先），再后端目标冲突，避免改变既有错误码
  if (!verdict?.backendConflict && verdict?.relation === 'same') return 0;
  if (!verdict?.backendConflict) return 1;
  if (verdict?.relation === 'same') return 2;
  return 3;
}

/**
 * 判断部署根目录是否为共享根目录。
 * 满足以下任一条件即视为共享根目录：
 * 1. 同一服务器下有嵌套在当前部署目录内的其他部署目标；
 * 2. 部署根目录等于所选托管 Nginx 实例的 htmlRoot；
 * 3. 项目名称或描述包含「主应用」。
 *
 * @param {Object} params - 判断参数
 * @param {Object} params.target - 当前部署目标
 * @param {Array<Object>} [params.allServerTargets=[]] - 同服务器下的全部部署目标
 * @param {Object|null} [params.nginxInstance=null] - 关联的 Nginx 实例
 * @returns {boolean} 是否为共享根目录
 */
export function isSharedDeployRoot(params = {}) {
  const { target, allServerTargets = [], nginxInstance = null } = params;
  if (!target) return false;

  // 1. 项目名称或描述含“主应用”
  if (isMainDeployProject(target)) return true;

  let normalizedRoot = '';
  try {
    normalizedRoot = normalizeDeployRootPath(target.deployRoot);
  } catch {
    normalizedRoot = String(target.deployRoot || '').trim();
  }
  if (!normalizedRoot) return false;

  // 2. deployRoot 等于所选托管 Nginx 实例的 htmlRoot
  if (nginxInstance && nginxInstance.instanceType === 'managed' && nginxInstance.htmlRoot) {
    try {
      const instanceHtmlRoot = normalizeDeployRootPath(nginxInstance.htmlRoot);
      if (normalizedRoot === instanceHtmlRoot) return true;
    } catch {}
  }

  // 3. 同服务器下有嵌套在当前部署目录内的其他部署目标
  const prefix = normalizedRoot === '/' ? '/' : `${normalizedRoot}/`;
  for (const other of allServerTargets) {
    if (Number(other.id) === Number(target.id)) continue;
    try {
      const otherRoot = normalizeDeployRootPath(other.deployRoot);
      if (otherRoot.startsWith(prefix) && otherRoot !== normalizedRoot) {
        return true;
      }
    } catch {}
  }

  return false;
}

/**
 * 规划从备份恢复部署目录的操作集合。
 * 回滚、撤销回滚、发布失败自动恢复共用该规划逻辑。
 *
 * @param {Object} params - 规划参数
 * @param {'full'|'entry-only'} [params.backupKind='full'] - 备份类型
 * @param {string[]|null} [params.backupNames=null] - 备份中记录的 .backup-names 列表，为 null 表示历史旧格式备份
 * @param {string[]} [params.backupTopEntries=[]] - 备份目录内的所有顶层项（排除元数据文件）
 * @param {string[]} [params.backupDirs=[]] - 备份目录内的顶层目录列表
 * @param {string[]} [params.backupManifestTopNames=[]] - 备份内 .manifest.txt 中的顶层项
 * @param {string[]} [params.currentManifestTopNames=[]] - 部署根当前 current.txt 清单中的顶层项
 * @param {string[]} [params.existingNames=[]] - 当前部署根目录实际存在的顶层条目
 * @param {string[]} [params.existingDirs=[]] - 当前部署根目录实际存在的顶层目录
 * @param {string[]} [params.protectedNames=[]] - 受保护的子目录列表
 * @param {string[]} [params.extraRemoveNames=[]] - 额外需要移除的条目（如发布失败自动恢复时传入本次产物顶层名）
 * @param {string[]} [params.hashedDirs=['assets']] - 带哈希的静态资源目录
 * @returns {{
 *   kind: 'full'|'entry-only',
 *   restoreNames: string[],
 *   removeNames: string[],
 *   skippedOldBackupNames: string[],
 *   warningMessage: string
 * }} 恢复规划结果
 */
export function planRestore(params = {}) {
  const {
    backupKind = 'full',
    backupNames = null,
    backupTopEntries = [],
    backupDirs = [],
    backupManifestTopNames = [],
    currentManifestTopNames = [],
    existingNames = [],
    existingDirs = [],
    protectedNames = [],
    extraRemoveNames = [],
    hashedDirs = ['assets'],
  } = params;

  const protectedSet = new Set(protectedNames.filter(isValidEntryName));
  const reservedSet = new Set(RESERVED_DEPLOY_ENTRIES);
  const existingSet = new Set(existingNames.filter(isValidEntryName));
  const existingDirsSet = new Set(existingDirs.filter(isValidEntryName));
  const backupDirsSet = new Set(backupDirs.filter(isValidEntryName));
  const hashedSet = new Set(hashedDirs.filter(isValidEntryName));

  let restoreNames = [];
  let skippedOldBackupNames = [];
  let warningMessage = '';

  const isNewFormat = Array.isArray(backupNames);
  if (isNewFormat) {
    // 新格式备份：严格等于 .backup-names 中的名字 − 当前 protected − reserved
    restoreNames = backupNames
      .filter(isValidEntryName)
      .filter((name) => !protectedSet.has(name) && !reservedSet.has(name));
  } else {
    // 旧格式备份（没有 .backup-names）
    const validBackupEntries = backupTopEntries.filter(
      (name) =>
        isValidEntryName(name) &&
        !['.backup-kind', '.backup-names', '.manifest.txt'].includes(name)
    );

    const hasBackupManifest = backupManifestTopNames.length > 0;
    const hasCurrentManifest = currentManifestTopNames.length > 0;

    if (hasBackupManifest || hasCurrentManifest) {
      const recognizedSet = new Set([
        ...backupManifestTopNames.filter(isValidEntryName),
        ...currentManifestTopNames.filter(isValidEntryName),
      ]);
      for (const name of validBackupEntries) {
        if (protectedSet.has(name) || reservedSet.has(name)) continue;
        if (recognizedSet.has(name)) {
          restoreNames.push(name);
        } else {
          skippedOldBackupNames.push(name);
        }
      }
    } else {
      // 两份清单都拿不到的分支：只恢复当前不存在的项、顶层普通文件，以及 hashedDirs；当前已存在的其他目录不动
      for (const name of validBackupEntries) {
        if (protectedSet.has(name) || reservedSet.has(name)) continue;
        if (!existingSet.has(name)) {
          // 当前不存在的项，恢复
          restoreNames.push(name);
        } else if (hashedSet.has(name)) {
          // hashedDirs（如 assets），恢复
          restoreNames.push(name);
        } else if (existingDirsSet.has(name) || backupDirsSet.has(name)) {
          // 当前已存在的其他目录不动，放入 skippedOldBackupNames
          skippedOldBackupNames.push(name);
        } else {
          // 顶层普通文件，恢复
          restoreNames.push(name);
        }
      }
      warningMessage = '旧备份未找到清单文件（.manifest.txt）且当前目录无可用清单。为避免覆盖未登记的子应用，仅恢复普通文件、静态资源与当前不存在项，已有目录已保留';
    }
  }

  // 去重恢复名单
  restoreNames = [...new Set(restoreNames)].sort();
  skippedOldBackupNames = [...new Set(skippedOldBackupNames)].sort();

  // removeNames = (restoreNames ∪ 当前清单顶层名 ∪ extraRemoveNames) ∩ existing − protected − reserved
  const candidateRemove = new Set([
    ...restoreNames,
    ...currentManifestTopNames.filter(isValidEntryName),
    ...extraRemoveNames.filter(isValidEntryName),
  ]);

  let removeNames = [];
  for (const name of candidateRemove) {
    if (
      existingSet.has(name) &&
      !protectedSet.has(name) &&
      !reservedSet.has(name)
    ) {
      // entry-only / cas-entry-only 时再排除 hashedDirs
      if ((backupKind === 'entry-only' || backupKind === 'cas-entry-only') && hashedSet.has(name)) {
        continue;
      }
      removeNames.push(name);
    }
  }
  removeNames = [...new Set(removeNames)].sort();

  // 防线：旧格式备份如果 restoreNames 为空且 removeNames 非空，抛错防只删不恢复
  if (!isNewFormat && restoreNames.length === 0 && removeNames.length > 0) {
    throw new Error('旧格式备份未解析到待恢复条目，但计算出待清理条目；为避免只删不恢复导致文件丢失，已停止恢复，部署目录没有改动');
  }

  return {
    kind: backupKind,
    restoreNames,
    removeNames,
    skippedOldBackupNames,
    warningMessage,
  };
}

/**
 * 校验条目名称是否为合法单段安全名称。
 * 允许名称中包含空格（不进行 trim），但禁止空串、"."、".."、路径分隔符以及回车换行等控制字符。
 * @param {string} name - 待校验条目名称
 * @returns {boolean} 是否合法
 */
export function isValidEntryName(name) {
  if (typeof name !== 'string') return false;
  if (!name) return false;
  if (name === '.' || name === '..') return false;
  if (name.includes('/') || name.includes('\\')) return false;
  if (/[\r\n\x00]/.test(name)) return false;
  return true;
}

/**
 * 标准化远程部署根目录路径。
 * @param {string} raw - 原始路径
 * @returns {string} 标准绝对路径
 * @throws {Error} 路径非法时抛出友好中文错误
 */
export function normalizeDeployRootPath(raw) {
  if (typeof raw !== 'string') {
    throw new Error('部署根目录必须为文本路径');
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('部署根目录不能为空');
  }
  if (/[\r\n\x00-\x1f\x7f]/.test(trimmed)) {
    throw new Error('部署根目录不能包含换行符或特殊控制字符');
  }

  const converted = trimmed.replace(/\\/g, '/');
  if (!converted.startsWith('/')) {
    throw new Error('部署根目录必须使用以 / 开头的绝对路径');
  }

  // 合并连续的斜杠
  const collapsed = converted.replace(/\/+/g, '/');
  const segments = collapsed.split('/').slice(1); // 忽略最开头的空字符串

  // 检查是否包含 . 或 .. 相对路径段
  for (const seg of segments) {
    if (seg === '.' || seg === '..') {
      throw new Error('部署根目录不能包含 "." 或 ".." 相对路径段，请直接填写完整绝对路径');
    }
  }

  // 去除尾部斜杠，但保持根路径 "/"
  const stripped = collapsed.length > 1 ? collapsed.replace(/\/+$/, '') : collapsed;
  return stripped;
}

/**
 * 评估部署根目录的安全风险等级。
 * @param {string} normalizedPath - 标准化后的部署路径
 * @param {Object} [options={}] - 配置选项
 * @param {string[]} [options.nginxPaths=[]] - 关联的 Nginx 关键目录列表
 * @returns {{ level: 'ok'|'warn'|'block', reason: string }} 风险等级与说明
 */
export function classifyDeployRootRisk(normalizedPath, options = {}) {
  const { nginxPaths = [] } = options;

  if (typeof normalizedPath !== 'string' || !normalizedPath.startsWith('/')) {
    return {
      level: 'block',
      reason: '部署根目录不是合法的绝对路径',
    };
  }

  // 1. 检查是否包含系统保留目录段
  const segments = normalizedPath.split('/').filter(Boolean);
  for (const seg of segments) {
    if (RESERVED_DEPLOY_ENTRIES.includes(seg)) {
      return {
        level: 'block',
        reason: `部署根目录中不能包含系统保留目录名「${seg}」，请更换为常规业务目录。`,
      };
    }
  }

  // 2. 检查与关联 Nginx 路径的重叠
  let nginxRoot = '';
  const criticalDirs = [];

  const rawNginxPaths = options.nginxPaths || options.nginxDetails || [];
  if (rawNginxPaths && typeof rawNginxPaths === 'object' && !Array.isArray(rawNginxPaths)) {
    if (rawNginxPaths.nginxRoot) {
      try {
        nginxRoot = normalizeDeployRootPath(rawNginxPaths.nginxRoot);
      } catch {}
    }
    if (Array.isArray(rawNginxPaths.criticalDirs)) {
      for (const d of rawNginxPaths.criticalDirs) {
        try {
          criticalDirs.push(normalizeDeployRootPath(d));
        } catch {}
      }
    }
  } else if (Array.isArray(rawNginxPaths)) {
    for (const d of rawNginxPaths) {
      try {
        criticalDirs.push(normalizeDeployRootPath(d));
      } catch {}
    }
  }
  if (options.nginxRoot) {
    try {
      nginxRoot = normalizeDeployRootPath(options.nginxRoot);
    } catch {}
  }
  if (Array.isArray(options.criticalDirs)) {
    for (const d of options.criticalDirs) {
      try {
        criticalDirs.push(normalizeDeployRootPath(d));
      } catch {}
    }
  }

  // 若提供了 nginxRoot，将 conf、logs、sbin 自动视作关键保护目录
  if (nginxRoot) {
    criticalDirs.push(pathPosixJoin(nginxRoot, 'conf'));
    criticalDirs.push(pathPosixJoin(nginxRoot, 'logs'));
    criticalDirs.push(pathPosixJoin(nginxRoot, 'sbin'));
  }

  // 2.1 nginxRoot 本身及其祖先目录必须 block；但其下的业务目录（如 html）允许
  if (nginxRoot) {
    if (normalizedPath === nginxRoot) {
      return {
        level: 'block',
        reason: `部署根目录不能直接指向 Nginx 运行根目录（${nginxRoot}），避免发布时误删 Nginx 自身程序或配置。建议在其下创建业务子目录（如 ${nginxRoot}/html/<应用名>）。`,
      };
    }
    if (nginxRoot.startsWith(`${normalizedPath}/`)) {
      return {
        level: 'block',
        reason: `部署根目录是 Nginx 运行根目录（${nginxRoot}）的父级目录，清空发布将导致 Nginx 运行目录被删除。建议缩小部署目录范围至具体应用子目录。`,
      };
    }
  }

  // 2.2 关键子系统与配置目录（conf, sitesDir, nginxConfDir, logs, sbin）的本身、子路径与祖先必须 block
  for (const cDir of [...new Set(criticalDirs.filter(Boolean))]) {
    if (normalizedPath === cDir) {
      return {
        level: 'block',
        reason: `部署根目录不能直接指向 Nginx 关键目录（${cDir}），避免发布时误删 Nginx 配置文件或运行日志。`,
      };
    }
    if (normalizedPath.startsWith(`${cDir}/`)) {
      return {
        level: 'block',
        reason: `部署根目录不能位于 Nginx 关键目录（${cDir}）内部，避免发布操作破坏 Nginx 服务。`,
      };
    }
    if (cDir.startsWith(`${normalizedPath}/`)) {
      return {
        level: 'block',
        reason: `部署根目录是 Nginx 关键目录（${cDir}）的父级目录，清空发布将导致 Nginx 关键文件被删除。建议缩小部署目录范围至具体应用子目录。`,
      };
    }
  }

  // 3. 根与顶层核心系统目录硬黑名单（不可覆盖）
  if (normalizedPath === '/') {
    return {
      level: 'block',
      reason: '部署根目录不能设置为系统根目录（/），否则发布清空操作将导致整个操作系统损毁。',
    };
  }

  // /root
  if (normalizedPath === '/root' || normalizedPath.startsWith('/root/')) {
    return {
      level: 'block',
      reason: '部署根目录不能使用 root 用户家目录（/root）及其子目录，请使用 /opt、/data 等公共业务目录。',
    };
  }

  // /home 与 /home/<一级>
  if (normalizedPath === '/home') {
    return {
      level: 'block',
      reason: '部署根目录不能直接使用 /home 目录，请使用具体的应用目录。',
    };
  }
  if (segments.length === 2 && segments[0] === 'home') {
    // /home/<一级>，如 /home/guest、/home/ubuntu
    return {
      level: 'block',
      reason: `部署根目录不能直接使用用户个人家目录（${normalizedPath}），避免覆盖用户配置或私钥。建议在其下建立单独的应用子目录（如 ${normalizedPath}/<应用名>）。`,
    };
  }

  // /opt 本身禁
  if (normalizedPath === '/opt') {
    return {
      level: 'block',
      reason: '部署根目录不能直接使用 /opt 顶层目录，请使用如 /opt/yuyan/html/<应用名> 的独立子目录。',
    };
  }

  // /usr 及其子路径规则
  if (normalizedPath === '/usr' || normalizedPath.startsWith('/usr/')) {
    // 3.1 block 本身
    if (['/usr', '/usr/local', '/usr/share', '/usr/share/nginx'].includes(normalizedPath)) {
      return {
        level: 'block',
        reason: `部署根目录不能直接使用系统目录（${normalizedPath}）。`,
      };
    }

    // 3.2 block 系统二进制与库目录及其所有子路径
    const usrStrictPrefixes = [
      '/usr/bin',
      '/usr/sbin',
      '/usr/lib',
      '/usr/lib64',
      '/usr/lib32',
      '/usr/libexec',
      '/usr/include',
      '/usr/src',
      '/usr/local/bin',
      '/usr/local/sbin',
      '/usr/local/lib',
      '/usr/local/lib64',
      '/usr/local/include',
      '/usr/local/etc',
      '/usr/local/share',
    ];
    for (const prefix of usrStrictPrefixes) {
      if (normalizedPath === prefix || normalizedPath.startsWith(`${prefix}/`)) {
        return {
          level: 'block',
          reason: `部署根目录不能使用系统软件或核心库目录（${normalizedPath}）。`,
        };
      }
    }

    // 3.3 /usr/share/<x>：除 /usr/share/nginx/html 及其子目录外全部 block
    if (normalizedPath.startsWith('/usr/share/')) {
      const allowedNginxHtml = '/usr/share/nginx/html';
      const isAllowed = normalizedPath === allowedNginxHtml || normalizedPath.startsWith(`${allowedNginxHtml}/`);
      if (!isAllowed) {
        return {
          level: 'block',
          reason: `部署根目录不能使用系统共享数据目录（${normalizedPath}）。若需使用系统默认 Web 目录，仅支持 ${allowedNginxHtml} 及其子目录。`,
        };
      }
      return {
        level: 'ok',
        reason: '',
      };
    }

    // 3.4 /usr/local/<x> 分级
    if (normalizedPath.startsWith('/usr/local/')) {
      // segments: ['usr', 'local', '<x>', ...]
      if (segments.length === 3) {
        // /usr/local/<x>（如 /usr/local/nginx）warn
        return {
          level: 'warn',
          reason: `部署根目录「${normalizedPath}」层级较浅，可能包含软件自身运行文件。建议使用如 ${normalizedPath}/html 的独立业务子目录。`,
        };
      }
      // segments.length >= 4（如 /usr/local/nginx/html）ok
      return {
        level: 'ok',
        reason: '',
      };
    }

    // 3.5 其他位于 /usr/ 下的顶层目录（如 /usr/games 等）block
    return {
      level: 'block',
      reason: `部署根目录不能直接使用系统目录（${normalizedPath}）。`,
    };
  }

  // /etc 及子路径
  if (normalizedPath === '/etc' || normalizedPath.startsWith('/etc/')) {
    return {
      level: 'block',
      reason: '部署根目录不能使用系统配置目录（/etc）及其子目录，避免发布导致系统或服务配置丢失。',
    };
  }

  // /var, /var/lib, /var/www（只禁本身）
  if (normalizedPath === '/var') {
    return {
      level: 'block',
      reason: '部署根目录不能直接使用 /var 顶层目录，请使用更深层的独立业务目录。',
    };
  }
  if (normalizedPath === '/var/lib' || normalizedPath.startsWith('/var/lib/')) {
    return {
      level: 'block',
      reason: '部署根目录不能使用系统状态与数据库运行目录（/var/lib）及其子路径。',
    };
  }
  if (normalizedPath === '/var/www') {
    return {
      level: 'block',
      reason: '部署根目录不能直接使用 /var/www 本身，建议在下面创建具体的应用子目录（例如 /var/www/<应用名>）。',
    };
  }

  // 只禁本身的系统目录
  const blockExactOnly = new Set([
    '/bin',
    '/sbin',
    '/lib',
    '/lib64',
    '/lib32',
    '/boot',
    '/dev',
    '/proc',
    '/sys',
    '/run',
    '/tmp',
    '/srv',
    '/mnt',
    '/media',
    '/data',
  ]);
  if (blockExactOnly.has(normalizedPath)) {
    return {
      level: 'block',
      reason: `部署根目录不能直接使用系统根级目录「${normalizedPath}」，请在其中指定专用的业务子目录。`,
    };
  }

  // 任何位于 /bin, /sbin, /lib, /lib64, /lib32, /boot, /dev, /proc, /sys, /run 的子目录也是硬禁止的
  const strictSystemPrefixes = ['/bin/', '/sbin/', '/lib/', '/lib64/', '/lib32/', '/boot/', '/dev/', '/proc/', '/sys/', '/run/'];
  for (const prefix of strictSystemPrefixes) {
    if (normalizedPath.startsWith(prefix)) {
      return {
        level: 'block',
        reason: `部署根目录不能位于系统基础运行目录（${normalizedPath}）内。`,
      };
    }
  }

  // 4. warn（软名单，确认后可继续）：
  // 只有两段的路径，如 /opt/<x>、/srv/<x>、/data/<x>、/var/<x>（未被 block 的）、/mnt/<x>、/home/<x>/<y>
  if (segments.length === 2) {
    return {
      level: 'warn',
      reason: `部署根目录「${normalizedPath}」层级较浅（仅包含两级路径），如果目录中有其他应用或文件，清空操作可能存在风险。建议使用如 ${normalizedPath}/<应用名> 的独立专属目录。`,
    };
  }
  if (segments.length === 3 && segments[0] === 'home') {
    return {
      level: 'warn',
      reason: `部署根目录「${normalizedPath}」位于用户家目录的直接子级，清空操作可能影响该目录下的其他文件。请确认该目录仅由本应用独占使用。`,
    };
  }

  return {
    level: 'ok',
    reason: '',
  };
}

/**
 * 从清单文本提取顶层目录或文件名。
 * @param {string} text - 清单文件内容
 * @returns {string[]} 去重并排序的顶层名称列表
 */
export function manifestTopNames(text) {
  if (!text || typeof text !== 'string') return [];
  const names = new Set();
  const lines = text.split('\n');
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('/')) continue;
    const parts = line.split('/');
    if (parts.includes('..') || parts.includes('.')) continue;
    const top = parts[0];
    if (isValidEntryName(top)) {
      names.add(top);
    }
  }
  return [...names].sort();
}

/**
 * 过滤发布清单中的相对路径列表，严格排除顶层为受保护子目录或系统保留目录的项。
 * 确保受保护子目录下的文件绝不记入雨燕发布清单，避免未来发布被误删。
 *
 * @param {string[]} [relativeFiles=[]] - 待过滤的文件相对路径列表
 * @param {string[]} [protectedSubDirs=[]] - 受保护的子目录名称列表
 * @returns {string[]} 过滤后的安全相对路径列表
 */
export function filterManifestRelativeFiles(relativeFiles = [], protectedSubDirs = []) {
  if (!Array.isArray(relativeFiles)) return [];
  const protectedSet = new Set(protectedSubDirs.filter(isValidEntryName));
  const reservedSet = new Set(RESERVED_DEPLOY_ENTRIES);

  return relativeFiles.filter((relPath) => {
    if (typeof relPath !== 'string') return false;
    const trimmed = relPath.trim();
    if (!trimmed || trimmed.startsWith('/') || trimmed.startsWith('\\')) return false;
    const normalized = trimmed.replace(/\\/g, '/');
    const parts = normalized.split('/');
    if (parts.includes('..') || parts.includes('.')) return false;
    const top = parts[0];
    if (!isValidEntryName(top)) return false;
    if (protectedSet.has(top) || reservedSet.has(top)) return false;
    return true;
  });
}

/**
 * 计算部署清理计划。
 * 核心原则：只删除雨燕能证明是自己发布过的顶层项，未识别项默认保留。
 *
 * @param {Object} params - 计算参数
 * @param {string[]} [params.existingNames=[]] - 目标服务器部署根下实际存在的顶层条目
 * @param {string[]} [params.artifactTopNames=[]] - 本次构建产物的顶层条目
 * @param {string[]} [params.manifestTopNames=[]] - 上次发布清单中记录的顶层条目
 * @param {string[]} [params.protectedNames=[]] - 受保护的子目录/文件名（嵌套目标 + 手填保留）
 * @param {string[]} [params.extraCleanupNames=[]] - 用户在确认界面主动勾选额外清理的未识别项
 * @param {'cleanReplace'|'overlayKeepAssets'} [params.mode='cleanReplace'] - 资源策略
 * @returns {{
 *   deleteNames: string[],
 *   keptProtected: string[],
 *   keptUnknown: string[],
 *   keptReserved: string[],
 *   rejectedExtra: string[]
 * }} 清理规划结果
 */
export function computeCleanupPlan(params = {}) {
  const {
    existingNames = [],
    artifactTopNames = [],
    manifestTopNames = [],
    protectedNames = [],
    extraCleanupNames = [],
  } = params;

  const validExisting = [...new Set(existingNames.filter(isValidEntryName))].sort();
  const existingSet = new Set(validExisting);
  const protectedSet = new Set(protectedNames.filter(isValidEntryName));
  const reservedSet = new Set(RESERVED_DEPLOY_ENTRIES);

  const validArtifact = [...new Set(artifactTopNames.filter(isValidEntryName))];
  const validManifest = [...new Set(manifestTopNames.filter(isValidEntryName))];

  const artifactSet = new Set(validArtifact);
  const manifestSet = new Set(validManifest);

  // 判断是否属于“未识别项”：已存在 - 保护 - 系统保留 - 本次产物 - 上次清单
  const isUnknown = (name) =>
    existingSet.has(name) &&
    !protectedSet.has(name) &&
    !isReservedDeployEntry(name) &&
    !artifactSet.has(name) &&
    !manifestSet.has(name);

  // extraCleanupNames 只有在它属于“未识别项”时才合法，其余进 rejectedExtra
  const validExtraNames = [];
  const rejectedExtra = [];
  for (const name of extraCleanupNames) {
    if (isValidEntryName(name) && isUnknown(name)) {
      validExtraNames.push(name);
    } else {
      rejectedExtra.push(name);
    }
  }

  // 待删除候选 = 本次产物 ∪ 上次清单 ∪ 合法额外清理项
  const candidateDeleteSet = new Set([...validArtifact, ...validManifest, ...validExtraNames]);

  // deleteNames = candidateDelete ∩ existing − protected − reserved
  const deleteNames = [];
  for (const name of validExisting) {
    if (candidateDeleteSet.has(name) && !protectedSet.has(name) && !isReservedDeployEntry(name)) {
      deleteNames.push(name);
    }
  }

  const deleteSet = new Set(deleteNames);

  // keptProtected = existing ∩ protected
  const keptProtected = validExisting.filter((name) => protectedSet.has(name));

  // keptReserved = existing ∩ reserved
  const keptReserved = validExisting.filter((name) => isReservedDeployEntry(name));

  // keptUnknown = existing − protected − reserved − deleteNames
  const keptUnknown = validExisting.filter(
    (name) => !protectedSet.has(name) && !isReservedDeployEntry(name) && !deleteSet.has(name)
  );

  return {
    deleteNames: deleteNames.sort(),
    keptProtected: keptProtected.sort(),
    keptUnknown: keptUnknown.sort(),
    keptReserved: keptReserved.sort(),
    rejectedExtra: [...new Set(rejectedExtra)].sort(),
  };
}

/**
 * 计算部署清理范围指纹（SHA-256）。
 * 遵循指纹规范：
 * scopeFingerprint = sha256(规范化 deployRoot + 排序后的受保护项名 + 排序后的未识别项名)
 * 注意：待替换项（willReplaceOrClean）不进入指纹。
 *
 * @param {string} deployRoot - 远程部署根目录
 * @param {string[]} [protectedNames=[]] - 受保护的子目录/文件名
 * @param {string[]} [unknownNames=[]] - 未识别的顶层条目名
 * @returns {string} 64 位十六进制 SHA-256 指纹
 */
export function computeCleanupScopeFingerprint(deployRoot, protectedNames = [], unknownNames = []) {
  const normRoot = normalizeDeployRootPath(deployRoot);
  const sortedProtected = [...new Set((protectedNames || []).filter(isValidEntryName))].sort();
  const sortedUnknown = [...new Set((unknownNames || []).filter(isValidEntryName))].sort();
  const content = [
    normRoot,
    sortedProtected.join(','),
    sortedUnknown.join(','),
  ].join('\n');
  return crypto.createHash('sha256').update(content).digest('hex');
}

/**
 * 计算当前清理范围与上次确认名单的差异（新增受保护/新增未识别/减少项）。
 *
 * @param {Object} [currentScope={}] - 当前清理范围
 * @param {string[]} [currentScope.protected=[]] - 当前受保护条目
 * @param {string[]} [currentScope.unknown=[]] - 当前未识别条目
 * @param {Object|null} [lastScope=null] - 上次已确认的范围名单
 * @returns {{
 *   addedProtected: string[],
 *   addedUnknown: string[],
 *   removedItems: string[],
 *   hasChanges: boolean
 * }} 差异对比结果
 */
export function diffCleanupScope(currentScope = {}, lastScope = null) {
  const curProtected = new Set((currentScope?.protected || []).filter(isValidEntryName));
  const curUnknown = new Set((currentScope?.unknown || []).filter(isValidEntryName));

  if (!lastScope || typeof lastScope !== 'object') {
    return {
      addedProtected: [],
      addedUnknown: [],
      removedItems: [],
      hasChanges: false,
    };
  }

  const lastProtected = new Set((lastScope.protected || []).filter(isValidEntryName));
  const lastUnknown = new Set((lastScope.unknown || []).filter(isValidEntryName));

  const addedProtected = [...curProtected].filter((name) => !lastProtected.has(name)).sort();
  const addedUnknown = [...curUnknown].filter((name) => !lastUnknown.has(name)).sort();

  const removedItems = [
    ...[...lastProtected].filter((name) => !curProtected.has(name)),
    ...[...lastUnknown].filter((name) => !curUnknown.has(name)),
  ].sort();

  const hasChanges = addedProtected.length > 0 || addedUnknown.length > 0 || removedItems.length > 0;

  return {
    addedProtected,
    addedUnknown,
    removedItems,
    hasChanges,
  };
}

/**
 * 校验清空后替换发布清理门禁。
 *
 * 通过条件：
 * 1. 非 cleanReplace 或非共享根且无额外清理：直接放行；
 * 2. 额外清理项永远需要显式确认（cleanReplaceConfirmed === true）；
 * 3. 共享根且 cleanReplace：
 *    - 条件 A: cleanReplaceConfirmed === true 且 confirmedFingerprint === currentFingerprint（放行并要求持久化确认）；
 *    - 条件 B: currentFingerprint === savedFingerprint 且本次没有 extraCleanupNames（免确认放行）；
 *    - 其它情况一律拒绝并给出中文提示。
 *
 * @param {Object} params - 校验参数
 * @param {boolean} [params.isCleanReplace=false] - 是否清空后替换策略
 * @param {boolean} [params.isSharedRoot=false] - 是否共享根目录
 * @param {string} [params.currentFingerprint=''] - 后端当前计算出的指纹
 * @param {string} [params.confirmedFingerprint=''] - 前端传来的确认指纹
 * @param {string} [params.savedFingerprint=''] - 数据库中已持久化的指纹
 * @param {boolean} [params.cleanReplaceConfirmed=false] - 用户是否显式进行了确认
 * @param {string[]} [params.extraCleanupNames=[]] - 本次勾选的额外清理项
 * @returns {{
 *   allowed: boolean,
 *   code?: string,
 *   reason?: string,
 *   requireSaveConfirmation?: boolean
 * }} 校验结果
 */
export function verifyPublishCleanupGate(params = {}) {
  const {
    isCleanReplace = false,
    isSharedRoot = false,
    currentFingerprint = '',
    confirmedFingerprint = '',
    savedFingerprint = '',
    cleanReplaceConfirmed = false,
    extraCleanupNames = [],
  } = params;

  const hasExtraCleanup = Array.isArray(extraCleanupNames) && extraCleanupNames.length > 0;

  // 1. 非清空后替换模式
  if (!isCleanReplace) {
    return { allowed: true, requireSaveConfirmation: false };
  }

  // 2. 非共享根模式：仅在勾选额外清理时需要显式确认
  if (!isSharedRoot) {
    if (hasExtraCleanup && !cleanReplaceConfirmed) {
      return {
        allowed: false,
        code: 'extra_cleanup_confirmation_required',
        reason: '额外清理项需要二次确认后才能发布',
      };
    }
    return { allowed: true, requireSaveConfirmation: false };
  }

  // 3. 共享根目录且 cleanReplace 模式
  // 3.1 勾选了额外清理项：必须显式确认，且前端确认指纹必须与后端一致
  if (hasExtraCleanup) {
    if (!cleanReplaceConfirmed) {
      return {
        allowed: false,
        code: 'extra_cleanup_confirmation_required',
        reason: '额外清理项需要二次确认后才能发布',
      };
    }
    // 显式确认必须带上前端确认时看到的指纹，且与后端当前指纹完全一致；缺失也视为不一致
    if (!confirmedFingerprint || !currentFingerprint || confirmedFingerprint !== currentFingerprint) {
      return {
        allowed: false,
        code: 'fingerprint_mismatch',
        reason: '服务器目录有变化，请重新预览后确认',
      };
    }
    return { allowed: true, requireSaveConfirmation: true };
  }

  // 3.2 未勾选额外清理项：
  // 检查是否满足条件 B：当前指纹 === 已存指纹
  const matchesSavedFingerprint = Boolean(savedFingerprint && currentFingerprint && currentFingerprint === savedFingerprint);
  if (matchesSavedFingerprint && !cleanReplaceConfirmed) {
    return { allowed: true, requireSaveConfirmation: false };
  }

  // 用户显式确认（条件 A）
  if (cleanReplaceConfirmed) {
    // 显式确认必须带上前端确认时看到的指纹，且与后端当前指纹完全一致；缺失也视为不一致
    if (!confirmedFingerprint || !currentFingerprint || confirmedFingerprint !== currentFingerprint) {
      return {
        allowed: false,
        code: 'fingerprint_mismatch',
        reason: '服务器目录有变化，请重新预览后确认',
      };
    }
    return { allowed: true, requireSaveConfirmation: true };
  }

  // 未显式确认且指纹未匹配
  if (!savedFingerprint) {
    return {
      allowed: false,
      code: 'first_confirmation_required',
      reason: '该共享根目录此前未确认过清理范围或服务器目录已有变化，请先前往界面确认发布一次',
    };
  }

  return {
    allowed: false,
    code: 'scope_changed_confirmation_required',
    reason: '服务器目录有变化，请重新预览后确认',
  };
}

/**
 * 判断两个部署根路径在规范化后是否存在相同或父子嵌套冲突关系。
 * @param {string} rootA - 路径 A
 * @param {string} rootB - 路径 B
 * @returns {boolean} 是否冲突（相同或相互嵌套）
 */
export function isPathNestedOrConflicting(rootA, rootB) {
  if (!rootA || !rootB) return false;
  let cleanA = '';
  let cleanB = '';
  try {
    cleanA = normalizeDeployRootPath(rootA);
  } catch {
    cleanA = String(rootA).trim().replace(/\/+$/, '') || '/';
  }
  try {
    cleanB = normalizeDeployRootPath(rootB);
  } catch {
    cleanB = String(rootB).trim().replace(/\/+$/, '') || '/';
  }
  if (cleanA === cleanB) return true;
  const prefixA = cleanA === '/' ? '/' : `${cleanA}/`;
  const prefixB = cleanB === '/' ? '/' : `${cleanB}/`;
  return cleanB.startsWith(prefixA) || cleanA.startsWith(prefixB);
}

/**
 * 解析最外层的部署目录锁路径（父子目标互斥锁）。
 * 找出所有是 currentRoot 祖先或等于 currentRoot 的目标根（在 otherRoots ∪ {currentRoot} 中），
 * 严格按照目录层级判定（避免 /html 与 /html2 误判），并选取路径最短（最外层）的那个作为 lockRoot。
 * @param {string} currentRoot - 当前部署根路径
 * @param {string[]} [otherRoots=[]] - 其他候选部署根路径列表
 * @returns {string} 最外层部署锁根目录
 */
export function resolveTopmostLockRoot(currentRoot, otherRoots = []) {
  if (!currentRoot) return '';
  let curNorm = '';
  try {
    curNorm = normalizeDeployRootPath(currentRoot);
  } catch {
    curNorm = String(currentRoot).trim().replace(/\/+$/, '') || '/';
  }

  const allCandidates = [curNorm];
  for (const r of otherRoots || []) {
    if (!r) continue;
    let rNorm = '';
    try {
      rNorm = normalizeDeployRootPath(r);
    } catch {
      rNorm = String(r).trim().replace(/\/+$/, '') || '/';
    }
    const isAncestor = curNorm === rNorm || (rNorm === '/' ? curNorm.startsWith('/') : curNorm.startsWith(`${rNorm}/`));
    if (isAncestor) {
      allCandidates.push(rNorm);
    }
  }

  allCandidates.sort((a, b) => {
    if (a.length !== b.length) return a.length - b.length;
    return a.localeCompare(b);
  });

  return allCandidates[0];
}

/**
 * 校验清理计划的安全性与上限保护。
 * @param {Object} params - 校验参数
 * @param {Object} params.cleanupPlan - computeCleanupPlan 的计算结果
 * @param {string[]} [params.artifactTopNames=[]] - 本次构建产物顶层名（兼容回退）
 * @param {string[]} [params.rawArtifactTopNames=[]] - 本次构建产物原始顶层名（未经保留名单过滤）
 * @param {string[]} [params.filteredArtifactTopNames=[]] - 过滤掉受保护项和系统保留项后的产物顶层名
 * @param {Array<string|{name: string, projectName?: string}>} [params.nestedNames=[]] - 受保护的嵌套子应用名单
 * @param {string[]} [params.manifestTopNames=[]] - 上次清单顶层名
 * @param {string[]} [params.extraCleanupNames=[]] - 用户显式确认的额外清理项
 * @throws {Error} 校验未通过时抛出安全熔断错误
 */
export function assertCleanupSafetyCeiling(params = {}) {
  const {
    cleanupPlan,
    artifactTopNames = [],
    nestedNames = [],
    manifestTopNames = [],
    extraCleanupNames = [],
  } = params;

  if (!cleanupPlan) return;

  // 1. 嵌套子应用重名检查：只与嵌套子应用比较，不与手填保留目录比较
  const rawArtifactsSource = params.rawArtifactTopNames !== undefined
    ? params.rawArtifactTopNames
    : artifactTopNames;
  const rawArtifacts = (rawArtifactsSource || []).filter(isValidEntryName);

  const nestedMap = new Map();
  for (const item of nestedNames || []) {
    if (typeof item === 'string') {
      if (isValidEntryName(item)) nestedMap.set(item, item);
    } else if (item && typeof item === 'object' && item.name && isValidEntryName(item.name)) {
      nestedMap.set(item.name, item.projectName || item.name);
    }
  }

  for (const name of rawArtifacts) {
    if (nestedMap.has(name)) {
      const proj = nestedMap.get(name);
      const detail = proj && proj !== name ? `已登记子应用「${proj}」（目录：${name}）` : `已登记子应用（目录：${name}）`;
      throw new Error(
        `构建产物顶层项「${name}」与${detail}重名，已终止发布以防覆盖子应用。请调整构建产物目录或检查子应用配置`
      );
    }
  }

  // 2. 待删除项白名单硬断言：每一项必须来自 (过滤后产物 ∪ 上次清单 ∪ 排除 rejectedExtra 后的合法额外清理)
  const effectiveArtifactSource = params.filteredArtifactTopNames !== undefined
    ? params.filteredArtifactTopNames
    : artifactTopNames.filter((n) => !nestedMap.has(n));
  const effectiveArtifactTops = (effectiveArtifactSource || [])
    .filter((n) => isValidEntryName(n) && !isReservedDeployEntry(n));

  const rejectedExtraSet = new Set(cleanupPlan.rejectedExtra || []);
  const allowedExtraNames = (extraCleanupNames || []).filter(
    (n) => isValidEntryName(n) && !rejectedExtraSet.has(n)
  );

  const candidateSet = new Set([
    ...effectiveArtifactTops,
    ...manifestTopNames.filter(isValidEntryName),
    ...allowedExtraNames,
  ]);

  for (const delName of cleanupPlan.deleteNames || []) {
    if (!candidateSet.has(delName)) {
      throw new Error(
        `安全防御拦截：待删除项「${delName}」既不在产物顶层、也不在上次清单顶层、也不在额外清理项中，已终止清空操作`
      );
    }
  }
}
