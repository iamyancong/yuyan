import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

/**
 * 解析 SemVer 字符串为数字三元组 [major, minor, patch]。
 * @param {string} version 版本号（例如 "1.3.0"）
 * @returns {[number, number, number]}
 */
export function parseSemVer(version) {
  const clean = String(version).trim().replace(/^v/, '');
  const match = clean.match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!match) {
    return [0, 0, 0];
  }
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/**
 * 比较两个语义化版本号。
 * @param {string} v1 第一个版本号
 * @param {string} v2 第二个版本号
 * @returns {number} 1 (v1 > v2), -1 (v1 < v2), 0 (v1 == v2)
 */
export function compareSemVer(v1, v2) {
  const [maj1, min1, pat1] = parseSemVer(v1);
  const [maj2, min2, pat2] = parseSemVer(v2);
  if (maj1 !== maj2) return maj1 > maj2 ? 1 : -1;
  if (min1 !== min2) return min1 > min2 ? 1 : -1;
  if (pat1 !== pat2) return pat1 > pat2 ? 1 : -1;
  return 0;
}

/**
 * 根据指定递增类型计算下一版本号。
 * @param {object} options
 * @param {string} options.baseVersion 基准版本号（如 "1.3.0"）
 * @param {'patch' | 'minor' | 'major'} [options.bumpType='patch'] 递增类型
 * @returns {string} 计算出的新版本号
 */
export function calculateNextVersion({ baseVersion, bumpType = 'patch' }) {
  const [major, minor, patch] = parseSemVer(baseVersion);
  switch (bumpType) {
    case 'major':
      return `${major + 1}.0.0`;
    case 'minor':
      return `${major}.${minor + 1}.0`;
    case 'patch':
    default:
      return `${major}.${minor}.${patch + 1}`;
  }
}

/** 更新说明展示的最大条目数量，保证客户端 Popover 简洁可读。 */
const MAX_RELEASE_NOTE_ITEMS = 12;

/** Conventional Commits 类型到用户可读中文标签的映射。 */
const COMMIT_TYPE_LABELS = {
  feat: '新功能',
  fix: '修复',
  perf: '性能优化',
  refactor: '体验优化',
};

/**
 * 从 GitHub Releases 列表中找出已发布（非草稿）的最大语义化版本号。
 * 忽略未发布的 draft Release，避免历史草稿排在列表首位导致版本号回退并覆写已有正式版。
 * @param {object[]} releases - GitHub Releases 列表
 * @returns {string} 最大语义化版本号，无匹配时返回 "0.0.0"
 */
export function findLatestPublishedVersion(releases) {
  if (!Array.isArray(releases)) return '0.0.0';
  let latestVersion = '0.0.0';
  for (const rel of releases) {
    if (!rel || rel.draft) continue;
    const tag = String(rel.tag_name || '').trim();
    const match = tag.match(/^v?(\d+\.\d+\.\d+)$/);
    if (!match) continue;
    const candidate = match[1];
    if (compareSemVer(candidate, latestVersion) > 0) {
      latestVersion = candidate;
    }
  }
  return latestVersion;
}

/**
 * 从 GitHub Releases API 获取仓库最新的正式语义化版本号。
 * 拉取失败时立即抛错终止，绝不静默退回 "0.0.0" 造成覆写已有发布版本。
 * @param {object} options
 * @param {string} options.repo 仓库名称（例如 "iamyancong/yuyan"）
 * @param {string} [options.token] GitHub Token
 * @param {typeof fetch} [options.fetchFn=fetch]
 * @returns {Promise<string>} 最新正式版本号，仓库尚无发布时返回 "0.0.0"
 */
export async function fetchLatestReleaseVersion({ repo, token, fetchFn = fetch }) {
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'yuyan-app-version-bumper',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (token && token.trim() !== '') {
    headers.Authorization = `Bearer ${token.trim()}`;
  }

  const res = await fetchFn(`https://api.github.com/repos/${repo}/releases?per_page=100`, { headers });
  if (!res.ok) {
    throw new Error(`无法拉取 ${repo} Releases 列表: HTTP ${res.status} ${res.statusText || ''}`.trim());
  }
  const releases = await res.json();
  return findLatestPublishedVersion(releases);
}

/**
 * 将一组 Git 提交标题整理为面向桌面端用户的中文更新说明。
 * 过滤工程类（chore/ci/docs/style/test/build）、合并提交与 release bump，保证胶囊弹窗整洁易读。
 * @param {string[]} commitSubjects - 提交标题列表（通常由新到旧）
 * @param {string} [version] - 目标版本号（可选，用于回退文案）
 * @returns {string} 格式化后的中文变更说明
 */
export function formatReleaseNotesFromCommits(commitSubjects, version = '') {
  const fallback = version ? `• 雨燕 v${String(version).replace(/^v/, '')} 日常功能优化与稳定性提升` : '• 日常功能优化与稳定性提升';
  if (!Array.isArray(commitSubjects) || commitSubjects.length === 0) {
    return fallback;
  }

  const seen = new Set();
  const formatted = [];
  for (const rawSubject of commitSubjects) {
    const subject = String(rawSubject ?? '').trim();
    if (!subject) continue;
    if (/^Merge\b/i.test(subject)) continue;
    if (/\[skip ci\]/i.test(subject)) continue;
    if (/^chore\(release\):/i.test(subject)) continue;
    if (/^(?:chore|ci|docs|style|test|build)(?:\([^)]*\))?:/i.test(subject)) continue;

    const match = subject.match(/^([a-z]+)(?:\(([^)]+)\))?!?:\s*(.+)$/i);
    let item;
    if (match) {
      const type = match[1].toLowerCase();
      const description = match[3].trim();
      const label = COMMIT_TYPE_LABELS[type];
      if (!label || !description) continue;
      item = `• [${label}] ${description}`;
    } else {
      item = `• ${subject}`;
    }

    if (seen.has(item)) continue;
    seen.add(item);
    formatted.push(item);
  }

  if (formatted.length === 0) return fallback;
  const visible = formatted.slice(0, MAX_RELEASE_NOTE_ITEMS);
  if (formatted.length > MAX_RELEASE_NOTE_ITEMS) {
    visible.push(`• 其余 ${formatted.length - MAX_RELEASE_NOTE_ITEMS} 项更新请查看 GitHub Release`);
  }
  return visible.join('\n');
}

/**
 * 提取自上一个 Release Tag 以来的 Git 提交记录，用于生成面向客户端与 Release 的中文更新说明。
 * @param {object} [options]
 * @param {string} [options.prevTag] 上一个 Git Tag
 * @param {string} [options.customNotes] 用户手动指定的补充说明
 * @param {string} [options.version] 目标版本号
 * @returns {string} 格式化后的变更日志
 */
export function getGitChangelog({ prevTag, customNotes, version = '' } = {}) {
  const notes = [];
  if (customNotes && customNotes.trim() !== '') {
    notes.push(customNotes.trim(), '');
  }

  let range = 'HEAD';
  if (prevTag) {
    range = `${prevTag}..HEAD`;
  } else {
    try {
      const detectedTag = execSync('git describe --tags --abbrev=0 2>/dev/null', { encoding: 'utf8' }).trim();
      if (detectedTag) {
        range = `${detectedTag}..HEAD`;
      }
    } catch {
      range = '-n 20 HEAD';
    }
  }

  try {
    const gitLogCmd = `git log ${range} --no-merges --pretty=format:"%s"`;
    const subjects = execSync(gitLogCmd, { encoding: 'utf8' })
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    notes.push(formatReleaseNotesFromCommits(subjects, version));
  } catch {
    notes.push('• 桌面端功能优化与稳定性提升');
  }

  return notes.join('\n').trim();
}

/**
 * 解析并生成完整的发版计划（版本号、Tag、Release Notes、Dry-run 等）。
 * @param {object} options
 * @param {string} [options.tauriConfigPath='src-tauri/tauri.conf.json']
 * @param {string} [options.githubRef]
 * @param {string} [options.bumpType='patch']
 * @param {boolean} [options.dryRun=false]
 * @param {boolean} [options.prerelease=false]
 * @param {string} [options.customNotes='']
 * @param {string} [options.repo]
 * @param {string} [options.token]
 * @param {typeof fetch} [options.fetchFn]
 * @returns {Promise<{ version: string; tag: string; prerelease: boolean; dry_run: boolean; release_notes: string }>}
 */
export async function resolveReleasePlan({
  tauriConfigPath = path.resolve('src-tauri/tauri.conf.json'),
  githubRef = process.env.GITHUB_REF || '',
  bumpType = process.env.BUMP || 'patch',
  dryRun = process.env.DRY_RUN === 'true',
  prerelease = process.env.PRERELEASE === 'true',
  customNotes = process.env.CUSTOM_NOTES || '',
  repo = process.env.GITHUB_REPOSITORY || 'iamyancong/yuyan',
  token = process.env.GITHUB_TOKEN,
  fetchFn = fetch,
} = {}) {
  // 1. 如果是推送 Tag 触发（例如 refs/tags/v1.3.0），直接使用 Tag 里的版本，不进行二次 bump
  if (githubRef.startsWith('refs/tags/')) {
    const rawTag = githubRef.replace('refs/tags/', '');
    const version = rawTag.replace(/^v/, '');
    console.log(`[bump-version] 由 Tag (${rawTag}) 触发，直接使用版本号: ${version}`);
    const releaseNotes = getGitChangelog({ customNotes, version });
    return {
      version,
      tag: `v${version}`,
      prerelease,
      dry_run: dryRun,
      release_notes: releaseNotes,
    };
  }

  // 2. 读取本地 tauri.conf.json 版本
  if (!fs.existsSync(tauriConfigPath)) {
    throw new Error(`未找到 Tauri 配置文件: ${tauriConfigPath}`);
  }
  const tauriConfig = JSON.parse(fs.readFileSync(tauriConfigPath, 'utf8'));
  const localVersion = tauriConfig.version || '0.0.0';

  // 3. 读取线上最新的 Release 版本
  const latestOnlineVersion = await fetchLatestReleaseVersion({ repo, token, fetchFn });

  // 4. 计算基准版本：取本地版本与线上版本中的较大者
  const baseVersion = compareSemVer(localVersion, latestOnlineVersion) > 0 ? localVersion : latestOnlineVersion;

  // 5. 根据 bump 类型计算下一版本
  const targetVersion = calculateNextVersion({ baseVersion, bumpType });

  console.log(`[bump-version] 版本推算: 基准版本 ${baseVersion} (本地: ${localVersion}, 线上最新: ${latestOnlineVersion}) -> 下一版本 ${targetVersion} [${bumpType}]`);
  if (dryRun) {
    console.log(`[bump-version] ⚠️ 当前处于 dry-run 预览模式，不会真正创建 Release 或推送 commit。`);
  }

  const releaseNotes = getGitChangelog({ customNotes, version: targetVersion });

  return {
    version: targetVersion,
    tag: `v${targetVersion}`,
    prerelease,
    dry_run: dryRun,
    release_notes: releaseNotes,
  };
}

/**
 * 解析 CLI 命令行参数。
 */
export function parseArgs(argv = process.argv.slice(2)) {
  const args = {
    bumpType: 'patch',
    dryRun: false,
    prerelease: false,
    customNotes: '',
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--bump' && argv[i + 1]) {
      args.bumpType = argv[++i];
    } else if (arg.startsWith('--bump=')) {
      args.bumpType = arg.slice(arg.indexOf('=') + 1);
    } else if (arg === '--dry-run' || arg === '--dry_run') {
      const next = argv[i + 1];
      if (next === 'true' || next === 'false') {
        args.dryRun = next === 'true';
        i++;
      } else {
        args.dryRun = true;
      }
    } else if (arg.startsWith('--dry-run=') || arg.startsWith('--dry_run=')) {
      args.dryRun = arg.slice(arg.indexOf('=') + 1) === 'true';
    } else if (arg === '--prerelease') {
      const next = argv[i + 1];
      if (next === 'true' || next === 'false') {
        args.prerelease = next === 'true';
        i++;
      } else {
        args.prerelease = true;
      }
    } else if (arg.startsWith('--prerelease=')) {
      args.prerelease = arg.slice(arg.indexOf('=') + 1) === 'true';
    } else if (arg === '--notes' && argv[i + 1]) {
      args.customNotes = argv[++i];
    } else if (arg.startsWith('--notes=')) {
      args.customNotes = arg.slice(arg.indexOf('=') + 1);
    }
  }

  return args;
}

/**
 * 主执行函数。
 */
async function main() {
  const cliArgs = parseArgs();
  const plan = await resolveReleasePlan({
    bumpType: cliArgs.bumpType || process.env.BUMP || 'patch',
    dryRun: cliArgs.dryRun || process.env.DRY_RUN === 'true',
    prerelease: cliArgs.prerelease || process.env.PRERELEASE === 'true',
    customNotes: cliArgs.customNotes || process.env.CUSTOM_NOTES || '',
  });

  const githubOutput = process.env.GITHUB_OUTPUT;
  if (githubOutput) {
    fs.appendFileSync(githubOutput, `version=${plan.version}\n`);
    fs.appendFileSync(githubOutput, `tag=${plan.tag}\n`);
    fs.appendFileSync(githubOutput, `prerelease=${plan.prerelease}\n`);
    fs.appendFileSync(githubOutput, `dry_run=${plan.dry_run}\n`);

    // 多行输出 Release Notes
    const delimiter = `EOF_${Date.now()}`;
    fs.appendFileSync(githubOutput, `release_notes<<${delimiter}\n${plan.release_notes}\n${delimiter}\n`);
  }

  console.log(`[bump-version] 计算结果: version=${plan.version}, tag=${plan.tag}, dry_run=${plan.dry_run}, prerelease=${plan.prerelease}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error('[bump-version] 执行异常:', err);
    process.exit(1);
  });
}
