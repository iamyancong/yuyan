use crate::{process_cleanup, LocalServerManager};
use base64::Engine;
use minisign_verify::{PublicKey, Signature};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::cmp::Ordering as CmpOrdering;
use std::collections::VecDeque;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_updater::UpdaterExt;
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};

const UPDATE_SERVER_HOST: &str = match option_env!("UPDATE_SERVER_HOST") {
    Some(host) => host,
    None => "192.168.167.8",
};
const UPDATE_SERVER_SCHEME: &str = match option_env!("UPDATE_SERVER_SCHEME") {
    Some(scheme) => scheme,
    None => "http",
};
const UPDATE_SERVER_PORT_STR: Option<&str> = option_env!("UPDATE_SERVER_PORT");
const UPDATE_DOWNLOAD_PATH: &str = "/deploy-api/app-update/download-asset";
const UPDATE_STATIC_PATH_PREFIX: &str = "/app-updates/";
/** 公开仓库稳定更新清单直链（客户端公网降级权威源）。 */
const CANONICAL_PUBLIC_MANIFEST_URL: &str =
    "https://github.com/iamyancong/yuyan/releases/latest/download/latest.json";
/** 允许公网降级下载的官方 Release 资产地址前缀。 */
const ALLOWED_PUBLIC_DOWNLOAD_PREFIX: &str =
    "https://github.com/iamyancong/yuyan/releases/download/";
/** 仅允许对官方 GitHub 域名拼装加速镜像前缀。 */
const GITHUB_ORIGIN_PREFIX: &str = "https://github.com/";
/** 未通过构建变量覆盖时默认启用的 GitHub 加速镜像前缀。 */
const DEFAULT_UPDATER_MIRRORS: &[&str] = &["https://gh-proxy.org/"];
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const MIRROR_CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const STALL_TIMEOUT: Duration = Duration::from_secs(45);
const CANCEL_POLL_INTERVAL: Duration = Duration::from_secs(1);
const PROGRESS_EMIT_INTERVAL: Duration = Duration::from_millis(120);
const SPEED_WINDOW: Duration = Duration::from_secs(2);
const PUBLIC_MANIFEST_CHECK_TIMEOUT_MS: u64 = 12_000;
const MIRROR_CHECK_TIMEOUT_CAP_MS: u64 = 5_000;
const INSTALL_DEFAULT_SOFT_REVALIDATION_MS: u64 = 3_500;
const MAX_DOWNLOAD_RETRIES: u8 = 3;
const MAX_MIRROR_DOWNLOAD_RETRIES: u8 = 1;
const UPDATE_STATE_FILENAME: &str = "update-state.json";
const UPDATE_STATE_TEMP_FILENAME: &str = "update-state.json.tmp";
const APP_UPDATE_STATUS_EVENT: &str = "app-update-status";
const MIN_FREE_SPACE_RESERVE_BYTES: u64 = 100 * 1024 * 1024;

/** 应用更新下载状态。 */
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AppUpdateStatus {
    status: String,
    progress: u8,
    error: Option<String>,
    local_path: Option<String>,
    downloaded_bytes: u64,
    total_bytes: Option<u64>,
    bytes_per_second: u64,
    remaining_seconds: Option<u64>,
    resumable: bool,
    retry_count: u8,
    version: String,
    asset_id: String,
    filename: String,
    expected_sha256: Option<String>,
    expected_etag: Option<String>,
    expected_signature: Option<String>,
    source: Option<String>,
}

impl Default for AppUpdateStatus {
    fn default() -> Self {
        Self {
            status: "idle".to_string(),
            progress: 0,
            error: None,
            local_path: None,
            downloaded_bytes: 0,
            total_bytes: None,
            bytes_per_second: 0,
            remaining_seconds: None,
            resumable: false,
            retry_count: 0,
            version: String::new(),
            asset_id: String::new(),
            filename: String::new(),
            expected_sha256: None,
            expected_etag: None,
            expected_signature: None,
            source: None,
        }
    }
}

/** 公网降级更新检查返回结构（与内网 /check 元数据语义对齐）。 */
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicAppUpdateCheckResult {
    pub has_update: bool,
    pub version: String,
    pub latest_version: String,
    pub notes: String,
    pub date: Option<String>,
    pub download_url: String,
    pub filename: String,
    pub signature: String,
    pub target: String,
    pub source: String,
}

/** 单个候选下载/清单源及其属性标签。 */
#[derive(Debug, Clone, PartialEq, Eq)]
struct DownloadSourceCandidate {
    url: reqwest::Url,
    is_intranet: bool,
    is_mirror: bool,
    label: String,
}

/** Tauri 命令通用执行结果。 */
#[derive(Debug, Serialize)]
pub struct AppUpdateCommandResult {
    success: bool,
    message: String,
}

/** 当前桌面客户端更新目标。 */
#[derive(Debug, Serialize)]
pub struct AppUpdateTarget {
    platform: &'static str,
    arch: &'static str,
}

/** 跨命令共享的应用更新状态管理器。 */
#[derive(Clone, Default)]
pub struct AppUpdateManager {
    state: Arc<Mutex<AppUpdateStatus>>,
    last_emit_at: Arc<Mutex<Option<Instant>>>,
    cancel_requested: Arc<AtomicBool>,
    initialized: Arc<AtomicBool>,
    task_active: Arc<AtomicBool>,
}

impl AppUpdateManager {
    /** 获取更新状态锁，自动恢复被污染的互斥锁。 */
    fn lock(&self) -> MutexGuard<'_, AppUpdateStatus> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /** 获取当前状态快照。 */
    fn snapshot(&self) -> AppUpdateStatus {
        self.lock().clone()
    }

    /** 替换当前更新状态。 */
    fn replace(&self, status: AppUpdateStatus) {
        *self.lock() = status;
    }

    /** 向前端节流推送最新原生下载状态；状态切换或终态强制立即推送。 */
    fn emit_status(&self, app: &AppHandle, force: bool) {
        let should_emit = if force {
            if let Ok(mut guard) = self.last_emit_at.lock() {
                *guard = Some(Instant::now());
            }
            true
        } else {
            let mut guard = self
                .last_emit_at
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let ready = guard
                .as_ref()
                .is_none_or(|last| last.elapsed() >= PROGRESS_EMIT_INTERVAL);
            if ready {
                *guard = Some(Instant::now());
            }
            ready
        };
        if should_emit {
            let _ = app.emit(APP_UPDATE_STATUS_EVENT, self.snapshot());
        }
    }

    /** 将状态切换为下载中并绑定目标资源。 */
    #[allow(clippy::too_many_arguments)]
    fn mark_downloading(
        &self,
        version: String,
        asset_id: String,
        filename: String,
        downloaded_bytes: u64,
        total_bytes: Option<u64>,
        expected_sha256: Option<String>,
        expected_etag: Option<String>,
        expected_signature: Option<String>,
        source: Option<String>,
    ) {
        self.cancel_requested.store(false, Ordering::Relaxed);
        *self.lock() = AppUpdateStatus {
            status: "downloading".to_string(),
            progress: calculate_progress(downloaded_bytes, total_bytes),
            error: None,
            local_path: None,
            downloaded_bytes,
            total_bytes,
            bytes_per_second: 0,
            remaining_seconds: None,
            resumable: downloaded_bytes > 0,
            retry_count: 0,
            version,
            asset_id,
            filename,
            expected_sha256,
            expected_etag,
            expected_signature,
            source,
        };
    }

    /** 更新下载进度、实时吞吐与当前源标识。 */
    fn set_download_progress(
        &self,
        downloaded_bytes: u64,
        total_bytes: Option<u64>,
        bytes_per_second: u64,
        resumable: bool,
        retry_count: u8,
        source: Option<&str>,
    ) {
        let remaining_seconds = total_bytes.and_then(|total| {
            if bytes_per_second == 0 || downloaded_bytes >= total {
                None
            } else {
                Some((total - downloaded_bytes).div_ceil(bytes_per_second))
            }
        });
        let mut state = self.lock();
        state.progress = calculate_progress(downloaded_bytes, total_bytes);
        state.downloaded_bytes = downloaded_bytes;
        state.total_bytes = total_bytes;
        state.bytes_per_second = bytes_per_second;
        state.remaining_seconds = remaining_seconds;
        state.resumable = resumable;
        state.retry_count = retry_count;
        if let Some(label) = source {
            state.source = Some(label.to_string());
        }
    }

    /** 请求暂停当前下载任务。 */
    fn request_cancel(&self) {
        self.cancel_requested.store(true, Ordering::Relaxed);
    }

    /** 判断当前下载是否已被用户取消。 */
    fn is_cancel_requested(&self) -> bool {
        self.cancel_requested.load(Ordering::Relaxed)
    }

    /** 将状态切换为已暂停，并保留断点信息。 */
    fn mark_paused(&self) {
        let mut state = self.lock();
        state.status = "paused".to_string();
        state.error = None;
        state.bytes_per_second = 0;
        state.remaining_seconds = None;
    }

    /** 将状态切换为下载完成。 */
    fn mark_completed(&self, local_path: &Path) {
        let mut state = self.lock();
        state.status = "completed".to_string();
        state.progress = 100;
        state.error = None;
        state.local_path = Some(local_path.to_string_lossy().into_owned());
        state.downloaded_bytes = state.total_bytes.unwrap_or(state.downloaded_bytes);
        state.bytes_per_second = 0;
        state.remaining_seconds = Some(0);
        state.resumable = false;
    }

    /** 将状态切换为安装中，并保留已校验安装包用于失败重试。 */
    fn mark_installing(&self) {
        let mut state = self.lock();
        state.status = "installing".to_string();
        state.error = None;
        state.bytes_per_second = 0;
        state.remaining_seconds = Some(0);
    }

    /** 将状态切换为失败。 */
    fn mark_error(&self, error: String) {
        let mut state = self.lock();
        state.status = "error".to_string();
        state.error = Some(error);
        state.bytes_per_second = 0;
        state.remaining_seconds = None;
    }

    /** 判断状态是否属于指定版本资源。 */
    fn matches_asset(&self, version: &str, asset_id: &str, filename: &str) -> bool {
        let state = self.lock();
        state.version == version && state.asset_id == asset_id && state.filename == filename
    }

    /** 首次访问时从磁盘恢复更新状态。 */
    async fn ensure_initialized(&self, app: &AppHandle) -> Result<(), String> {
        if self.initialized.swap(true, Ordering::AcqRel) {
            return Ok(());
        }
        match restore_update_state(app).await {
            Ok(status) => {
                self.replace(status);
                Ok(())
            }
            Err(error) => {
                self.initialized.store(false, Ordering::Release);
                Err(error)
            }
        }
    }
}

/** 获取客户端更新缓存目录。 */
fn get_update_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_cache_dir()
        .map(|path| path.join("app-update"))
        .map_err(|error| format!("无法获取应用缓存目录: {error}"))
}

/** 原子保存更新状态，确保 App 重启后可以恢复。 */
async fn persist_update_state(app: &AppHandle, status: &AppUpdateStatus) -> Result<(), String> {
    let update_dir = get_update_dir(app)?;
    tokio::fs::create_dir_all(&update_dir)
        .await
        .map_err(|error| format!("创建更新缓存目录失败: {error}"))?;
    let state_path = update_dir.join(UPDATE_STATE_FILENAME);
    let temporary_path = update_dir.join(UPDATE_STATE_TEMP_FILENAME);
    let content =
        serde_json::to_vec(status).map_err(|error| format!("序列化更新状态失败: {error}"))?;
    tokio::fs::write(&temporary_path, content)
        .await
        .map_err(|error| format!("保存更新状态失败: {error}"))?;
    #[cfg(target_os = "windows")]
    if state_path.is_file() {
        tokio::fs::remove_file(&state_path)
            .await
            .map_err(|error| format!("替换旧更新状态失败: {error}"))?;
    }
    tokio::fs::rename(&temporary_path, &state_path)
        .await
        .map_err(|error| format!("提交更新状态失败: {error}"))
}

/** 删除指定目录中的旧更新包与断点文件。 */
async fn cleanup_update_files(
    update_dir: &Path,
    keep_filename: Option<&str>,
) -> Result<(), String> {
    let mut entries = match tokio::fs::read_dir(update_dir).await {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(format!("读取更新缓存目录失败: {error}")),
    };
    while let Some(entry) = entries
        .next_entry()
        .await
        .map_err(|error| format!("遍历更新缓存目录失败: {error}"))?
    {
        let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        if name == UPDATE_STATE_FILENAME || name == UPDATE_STATE_TEMP_FILENAME {
            continue;
        }
        let should_keep = keep_filename.is_some_and(|filename| {
            name == filename
                || name == format!("{filename}.part")
                || name == format!("{filename}.part.etag")
        });
        if should_keep {
            continue;
        }
        let is_update_file = name.ends_with(".dmg")
            || name.ends_with(".exe")
            || name.ends_with(".app.tar.gz")
            || name.ends_with(".part")
            || name.ends_with(".part.etag");
        if is_update_file {
            let _ = tokio::fs::remove_file(entry.path()).await;
        }
    }
    Ok(())
}

/** 校验剩余空间能够容纳安装包及安全余量。 */
fn ensure_available_space(
    update_dir: &Path,
    expected_size: Option<u64>,
    existing_length: u64,
) -> Result<(), String> {
    let available = fs2::available_space(update_dir)
        .map_err(|error| format!("读取磁盘剩余空间失败: {error}"))?;
    let remaining = expected_size
        .unwrap_or_default()
        .saturating_sub(existing_length);
    let required = remaining.saturating_add(MIN_FREE_SPACE_RESERVE_BYTES);
    if available < required {
        return Err(format!(
            "磁盘空间不足，至少需要保留 {} MB 可用空间",
            required.div_ceil(1024 * 1024)
        ));
    }
    Ok(())
}

/** 校验版本和资源身份，避免持久化异常或超长元数据。 */
fn validate_update_identity(version: &str, asset_id: &str) -> Result<(), String> {
    let is_safe = |value: &str| {
        !value.is_empty()
            && value.len() <= 256
            && value.chars().all(|character| {
                character.is_ascii_alphanumeric() || matches!(character, '.' | '-' | '_' | ':')
            })
    };
    if !is_safe(version) {
        return Err("更新版本号格式无效".to_string());
    }
    if !is_safe(asset_id) {
        return Err("更新资源身份格式无效".to_string());
    }
    Ok(())
}

/** 校验服务端下发的 Minisign 签名元数据。 */
fn validate_update_signature_metadata(signature: &str) -> Result<(), String> {
    if signature.is_empty() || signature.len() > 16_384 {
        return Err("更新资源缺少有效的 Minisign 签名".to_string());
    }
    Ok(())
}

/** 根据字节数计算下载百分比。 */
fn calculate_progress(downloaded_bytes: u64, total_bytes: Option<u64>) -> u8 {
    total_bytes
        .filter(|total| *total > 0)
        .map(|total| ((downloaded_bytes.saturating_mul(100) / total).min(99)) as u8)
        .unwrap_or(0)
}

/** 解析语义化版本号为 (主版本三元组, 预发布分段)。 */
fn parse_semver(version: &str) -> Option<([u64; 3], Vec<String>)> {
    let trimmed = version.trim().trim_start_matches('v');
    let (main_str, pre_str) = match trimmed.split_once('-') {
        Some((main, pre)) => (main, Some(pre)),
        None => (trimmed, None),
    };
    let mut parts = main_str.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next()?.parse::<u64>().ok()?;
    let patch = parts.next()?.parse::<u64>().ok()?;
    if parts.next().is_some() {
        return None;
    }
    let prerelease = pre_str
        .map(|s| s.split('.').map(str::to_string).collect::<Vec<_>>())
        .unwrap_or_default();
    Some(([major, minor, patch], prerelease))
}

/** 比较两个语义化版本号（正式版高于同主版本预发布版）。 */
fn compare_semver(left: &str, right: &str) -> Option<CmpOrdering> {
    let (left_main, left_pre) = parse_semver(left)?;
    let (right_main, right_pre) = parse_semver(right)?;
    for idx in 0..3 {
        match left_main[idx].cmp(&right_main[idx]) {
            CmpOrdering::Equal => continue,
            non_eq => return Some(non_eq),
        }
    }
    match (left_pre.is_empty(), right_pre.is_empty()) {
        (true, true) => return Some(CmpOrdering::Equal),
        (true, false) => return Some(CmpOrdering::Greater),
        (false, true) => return Some(CmpOrdering::Less),
        (false, false) => {}
    }
    for idx in 0..left_pre.len().max(right_pre.len()) {
        let Some(lp) = left_pre.get(idx) else {
            return Some(CmpOrdering::Less);
        };
        let Some(rp) = right_pre.get(idx) else {
            return Some(CmpOrdering::Greater);
        };
        if lp == rp {
            continue;
        }
        match (lp.parse::<u64>().ok(), rp.parse::<u64>().ok()) {
            (Some(ln), Some(rn)) => return Some(ln.cmp(&rn)),
            (Some(_), None) => return Some(CmpOrdering::Less),
            (None, Some(_)) => return Some(CmpOrdering::Greater),
            (None, None) => return Some(lp.cmp(rp)),
        }
    }
    Some(CmpOrdering::Equal)
}

/**
 * 解析构建期配置的公网加速镜像前缀列表。
 * 显式设为 `none` / `off` / `direct` 时仅走 GitHub 官方直链；仅接受 `https://` 前缀并归一化尾斜杠。
 */
fn parse_mirror_prefixes(raw: Option<&str>) -> Vec<String> {
    let Some(raw) = raw.map(str::trim).filter(|value| !value.is_empty()) else {
        return DEFAULT_UPDATER_MIRRORS
            .iter()
            .map(|value| (*value).to_string())
            .collect();
    };
    if matches!(raw.to_ascii_lowercase().as_str(), "none" | "off" | "direct") {
        return Vec::new();
    }
    let mut result = Vec::new();
    for entry in raw.split([',', ';', '\n']) {
        let trimmed = entry.trim();
        if trimmed.is_empty() || !trimmed.starts_with("https://") {
            continue;
        }
        let normalized = if trimmed.ends_with('/') {
            trimmed.to_string()
        } else {
            format!("{trimmed}/")
        };
        if reqwest::Url::parse(&normalized).is_err() {
            continue;
        }
        if !result.contains(&normalized) {
            result.push(normalized);
        }
    }
    result
}

/** 读取当前构建启用的更新加速镜像前缀列表。 */
fn configured_updater_mirrors() -> Vec<String> {
    parse_mirror_prefixes(option_env!("VITE_UPDATER_MIRROR_URLS"))
}

/** 提取 URL 域名用于日志与状态标识。 */
fn endpoint_label(url: &reqwest::Url, is_intranet: bool, is_mirror: bool) -> String {
    let host = url.host_str().unwrap_or("unknown");
    if is_intranet {
        format!("intranet:{host}")
    } else if is_mirror {
        format!("mirror:{host}")
    } else {
        format!("direct:{host}")
    }
}

/** 判断 URL 是否属于受信任的内网雨燕更新代理。 */
fn is_allowed_intranet_url(parsed: &reqwest::Url) -> bool {
    let port = UPDATE_SERVER_PORT_STR
        .and_then(|p| p.parse::<u16>().ok())
        .unwrap_or(3100);
    let is_allowed_origin = parsed.scheme() == UPDATE_SERVER_SCHEME
        && parsed.host_str() == Some(UPDATE_SERVER_HOST)
        && parsed.port_or_known_default() == Some(port);
    let is_allowed_path = parsed.path() == UPDATE_DOWNLOAD_PATH
        || parsed.path().starts_with(UPDATE_STATIC_PATH_PREFIX);
    is_allowed_origin && is_allowed_path
}

/** 判断 URL 是否属于受信任的公开 GitHub Release 官方下载直链。 */
fn is_allowed_public_download_url(parsed: &reqwest::Url) -> bool {
    parsed.scheme() == "https"
        && parsed.host_str() == Some("github.com")
        && parsed.as_str().starts_with(ALLOWED_PUBLIC_DOWNLOAD_PREFIX)
}

/** 校验更新下载地址仅指向受信任的内网代理或官方公开仓库 Release 直链。 */
fn validate_download_url(url: &str) -> Result<reqwest::Url, String> {
    let parsed = reqwest::Url::parse(url).map_err(|error| format!("更新下载地址无效: {error}"))?;
    if is_allowed_intranet_url(&parsed) {
        let has_asset_id = parsed.path() != UPDATE_DOWNLOAD_PATH
            || parsed
                .query_pairs()
                .any(|(key, value)| key == "assetId" && !value.is_empty());
        if !has_asset_id {
            return Err("更新下载地址缺少 assetId".to_string());
        }
        return Ok(parsed);
    }

    if is_allowed_public_download_url(&parsed) {
        return Ok(parsed);
    }

    Err("仅允许从雨燕内网更新代理或官方 Release 源下载安装包".to_string())
}

/** 为官方 GitHub URL 构造「加速镜像优先 + GitHub 官方直链兜底」候选列表。 */
fn build_public_candidate_urls(
    origin_url: &str,
    mirrors: &[String],
) -> Result<Vec<DownloadSourceCandidate>, String> {
    let parsed_origin = reqwest::Url::parse(origin_url)
        .map_err(|error| format!("无效的公网更新地址 {origin_url}: {error}"))?;
    let mut candidates = Vec::new();
    if origin_url.starts_with(GITHUB_ORIGIN_PREFIX) {
        for mirror in mirrors {
            let candidate_str = format!("{mirror}{origin_url}");
            if let Ok(candidate_url) = reqwest::Url::parse(&candidate_str) {
                if !candidates
                    .iter()
                    .any(|item: &DownloadSourceCandidate| item.url == candidate_url)
                {
                    let label = endpoint_label(&candidate_url, false, true);
                    candidates.push(DownloadSourceCandidate {
                        url: candidate_url,
                        is_intranet: false,
                        is_mirror: true,
                        label,
                    });
                }
            }
        }
    }
    if !candidates
        .iter()
        .any(|item: &DownloadSourceCandidate| item.url == parsed_origin)
    {
        let label = endpoint_label(&parsed_origin, false, false);
        candidates.push(DownloadSourceCandidate {
            url: parsed_origin,
            is_intranet: false,
            is_mirror: false,
            label,
        });
    }
    Ok(candidates)
}

/**
 * 将主下载地址与可选回退地址展开为有序候选源列表：
 * - 内网主源直接置首；
 * - 公网官方 Release 直链自动展开为「加速镜像优先 + GitHub 直链兜底」；
 * - 全程去重且只接受白名单源。
 */
fn expand_download_candidates(
    primary_url: &str,
    fallback_urls: &[String],
    mirrors: &[String],
) -> Result<Vec<DownloadSourceCandidate>, String> {
    let mut candidates = Vec::new();
    let mut push_unique = |candidate: DownloadSourceCandidate| {
        if !candidates
            .iter()
            .any(|item: &DownloadSourceCandidate| item.url == candidate.url)
        {
            candidates.push(candidate);
        }
    };

    let primary_parsed = validate_download_url(primary_url)?;
    if is_allowed_intranet_url(&primary_parsed) {
        let label = endpoint_label(&primary_parsed, true, false);
        push_unique(DownloadSourceCandidate {
            url: primary_parsed,
            is_intranet: true,
            is_mirror: false,
            label,
        });
    } else {
        for item in build_public_candidate_urls(primary_parsed.as_str(), mirrors)? {
            push_unique(item);
        }
    }

    for fallback in fallback_urls {
        let Ok(parsed) = validate_download_url(fallback) else {
            continue;
        };
        if is_allowed_intranet_url(&parsed) {
            let label = endpoint_label(&parsed, true, false);
            push_unique(DownloadSourceCandidate {
                url: parsed,
                is_intranet: true,
                is_mirror: false,
                label,
            });
        } else if let Ok(expanded) = build_public_candidate_urls(parsed.as_str(), mirrors) {
            for item in expanded {
                push_unique(item);
            }
        }
    }

    if candidates.is_empty() {
        return Err("没有可用的受信任更新下载源".to_string());
    }
    Ok(candidates)
}

/** 计算公网清单检查单次尝试超时：镜像源设置短上限避免拖慢回退。 */
fn manifest_attempt_timeout(is_mirror: bool, requested_ms: u64) -> Duration {
    let clamped = requested_ms.max(1_000);
    if !is_mirror {
        return Duration::from_millis(clamped);
    }
    if clamped <= MIRROR_CHECK_TIMEOUT_CAP_MS {
        let split = (clamped.saturating_mul(2) / 3).max(1_500);
        return Duration::from_millis(split.min(clamped));
    }
    Duration::from_millis(MIRROR_CHECK_TIMEOUT_CAP_MS)
}

/** 当前客户端在 Tauri latest.json 中对应的标准平台键（例如 darwin-aarch64 / windows-x86_64）。 */
fn current_updater_target_key() -> Result<(&'static str, &'static str, String), String> {
    let platform = match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "windows",
        other => return Err(format!("当前操作系统暂不支持自动更新: {other}")),
    };
    let arch = match std::env::consts::ARCH {
        "aarch64" => "aarch64",
        "x86_64" => "x86_64",
        other => return Err(format!("当前 CPU 架构暂不支持自动更新: {other}")),
    };
    Ok((platform, arch, format!("{platform}-{arch}")))
}

/** 构建 Tauri Updater 动态清单地址，运行时沿用编译期内网代理配置。 */
fn build_tauri_update_endpoint() -> Result<reqwest::Url, String> {
    let port = UPDATE_SERVER_PORT_STR
        .and_then(|value| value.parse::<u16>().ok())
        .unwrap_or(3100);
    reqwest::Url::parse(&format!(
        "{UPDATE_SERVER_SCHEME}://{UPDATE_SERVER_HOST}:{port}/deploy-api/app-update/tauri/{{{{target}}}}/{{{{arch}}}}/{{{{current_version}}}}"
    ))
    .map_err(|error| format!("构建 Updater 清单地址失败: {error}"))
}

/** 判断动态清单中的下载地址仍指向当前已缓存的同名资源。 */
fn updater_url_matches_filename(url: &reqwest::Url, filename: &str) -> bool {
    url.query_pairs()
        .any(|(key, value)| key == "filename" && value == filename)
        || url
            .path_segments()
            .and_then(|mut segments| segments.next_back())
            .is_some_and(|segment| segment == filename)
}

/** 校验并规范安装包文件名，防止路径穿越和错误格式。 */
fn validate_filename(filename: &str) -> Result<&str, String> {
    if filename.is_empty() || filename.len() > 128 {
        return Err("更新安装包文件名长度无效".to_string());
    }
    if Path::new(filename)
        .file_name()
        .and_then(|name| name.to_str())
        != Some(filename)
    {
        return Err("更新安装包文件名包含非法路径".to_string());
    }
    if !filename
        .chars()
        .all(|character| character.is_ascii_alphanumeric() || matches!(character, '.' | '-' | '_'))
    {
        return Err("更新安装包文件名包含非法字符".to_string());
    }

    let normalized_filename = filename.to_ascii_lowercase();
    let valid_extension = if cfg!(target_os = "windows") {
        normalized_filename.ends_with(".exe")
    } else if cfg!(target_os = "macos") {
        normalized_filename.ends_with(".app.tar.gz")
    } else {
        return Err("当前操作系统暂不支持自动安装更新".to_string());
    };
    if !valid_extension {
        let expected = if cfg!(target_os = "windows") {
            ".exe"
        } else {
            ".app.tar.gz"
        };
        return Err(format!("当前系统仅允许下载 {expected} 签名更新包"));
    }

    Ok(filename)
}

/** 校验下载结果不为空，并与响应声明的长度保持一致。 */
fn validate_downloaded_length(
    downloaded_length: u64,
    expected_length: Option<u64>,
) -> Result<(), String> {
    if downloaded_length == 0 {
        return Err("内网更新服务器返回了空安装包".to_string());
    }
    if let Some(total_length) = expected_length {
        if downloaded_length != total_length {
            return Err(format!(
                "安装包大小校验失败，期望 {total_length} 字节，实际 {downloaded_length} 字节"
            ));
        }
    }
    Ok(())
}

/** 根据系统安装包格式校验关键文件签名。 */
fn validate_package_signature(
    filename: &str,
    first_bytes: &[u8],
    dmg_trailer: Option<&[u8]>,
) -> Result<(), String> {
    if filename.to_ascii_lowercase().ends_with(".exe") {
        if first_bytes.starts_with(b"MZ") {
            return Ok(());
        }
        return Err("下载文件不是有效的 Windows EXE 安装包".to_string());
    }
    if filename.to_ascii_lowercase().ends_with(".dmg") {
        if dmg_trailer.is_some_and(|trailer| trailer.starts_with(b"koly")) {
            return Ok(());
        }
        return Err("下载文件不是有效的 macOS DMG 磁盘映像，请重试".to_string());
    }
    if filename.to_ascii_lowercase().ends_with(".app.tar.gz") {
        if first_bytes == [0x1f, 0x8b] {
            return Ok(());
        }
        return Err("下载文件不是有效的 macOS Tauri Updater 压缩包".to_string());
    }
    Err("无法识别更新安装包格式".to_string())
}

/** 从磁盘读取安装包头部和 DMG 尾部签名并执行格式校验。 */
async fn validate_package_file(path: &Path, filename: &str) -> Result<(), String> {
    let mut file = tokio::fs::File::open(path)
        .await
        .map_err(|error| format!("读取更新安装包失败: {error}"))?;
    let file_length = file
        .metadata()
        .await
        .map_err(|error| format!("读取更新安装包大小失败: {error}"))?
        .len();
    let mut first_bytes = [0_u8; 2];
    file.read_exact(&mut first_bytes)
        .await
        .map_err(|error| format!("读取更新安装包头部失败: {error}"))?;

    if filename.to_ascii_lowercase().ends_with(".dmg") {
        if file_length < 512 {
            return Err("下载的 macOS DMG 磁盘映像大小无效".to_string());
        }
        file.seek(std::io::SeekFrom::End(-512))
            .await
            .map_err(|error| format!("定位 DMG 尾部签名失败: {error}"))?;
        let mut trailer = [0_u8; 4];
        file.read_exact(&mut trailer)
            .await
            .map_err(|error| format!("读取 DMG 尾部签名失败: {error}"))?;
        return validate_package_signature(filename, &first_bytes, Some(&trailer));
    }

    validate_package_signature(filename, &first_bytes, None)
}

/** 校验文件大小和 SHA-256 摘要。 */
async fn validate_package_integrity(
    path: &Path,
    expected_size: Option<u64>,
    expected_sha256: Option<&str>,
) -> Result<(), String> {
    let metadata = tokio::fs::metadata(path)
        .await
        .map_err(|error| format!("读取更新安装包大小失败: {error}"))?;
    validate_downloaded_length(metadata.len(), expected_size)?;

    let Some(expected_digest) = expected_sha256.filter(|value| !value.is_empty()) else {
        return Ok(());
    };
    let mut file = tokio::fs::File::open(path)
        .await
        .map_err(|error| format!("读取更新安装包失败: {error}"))?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0_u8; 1024 * 1024];
    loop {
        let read_length = file
            .read(&mut buffer)
            .await
            .map_err(|error| format!("计算安装包 SHA-256 失败: {error}"))?;
        if read_length == 0 {
            break;
        }
        hasher.update(&buffer[..read_length]);
    }
    let actual_digest = format!("{:x}", hasher.finalize());
    if actual_digest.eq_ignore_ascii_case(expected_digest) {
        return Ok(());
    }
    Err(format!(
        "安装包 SHA-256 校验失败，期望 {expected_digest}，实际 {actual_digest}"
    ))
}

/** 使用内置稳定公钥验证 Tauri Updater 资源的 Minisign 签名。 */
fn verify_update_signature(bytes: &[u8], release_signature: &str) -> Result<(), String> {
    validate_update_signature_metadata(release_signature)?;
    let config: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json"))
        .map_err(|error| format!("解析内置 Tauri 配置失败: {error}"))?;
    let configured_public_key = config
        .pointer("/plugins/updater/pubkey")
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| "内置 Tauri 配置缺少 Updater 公钥".to_string())?;
    let public_key_text = base64::engine::general_purpose::STANDARD
        .decode(configured_public_key)
        .map_err(|error| format!("解码 Updater 公钥失败: {error}"))?;
    let public_key_text = std::str::from_utf8(&public_key_text)
        .map_err(|error| format!("Updater 公钥格式无效: {error}"))?;
    let public_key = PublicKey::decode(public_key_text)
        .map_err(|error| format!("读取 Updater 公钥失败: {error}"))?;
    let signature_text = base64::engine::general_purpose::STANDARD
        .decode(release_signature)
        .map_err(|error| format!("解码 Updater 签名失败: {error}"))?;
    let signature_text = std::str::from_utf8(&signature_text)
        .map_err(|error| format!("Updater 签名格式无效: {error}"))?;
    let signature = Signature::decode(signature_text)
        .map_err(|error| format!("读取 Updater 签名失败: {error}"))?;
    public_key
        .verify(bytes, &signature, true)
        .map_err(|error| format!("Updater Minisign 签名校验失败: {error}"))?;
    Ok(())
}

/** 从磁盘恢复已完成安装包或可续传断点；若缓存版本已不高于当前运行版本则自动清理。 */
async fn restore_update_state(app: &AppHandle) -> Result<AppUpdateStatus, String> {
    let update_dir = get_update_dir(app)?;
    let state_path = update_dir.join(UPDATE_STATE_FILENAME);
    let content = match tokio::fs::read(&state_path).await {
        Ok(content) => content,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            let _ = tokio::fs::remove_file(update_dir.join(UPDATE_STATE_TEMP_FILENAME)).await;
            cleanup_update_files(&update_dir, None).await?;
            return Ok(AppUpdateStatus::default());
        }
        Err(error) => return Err(format!("读取更新状态失败: {error}")),
    };
    let mut status = match serde_json::from_slice::<AppUpdateStatus>(&content) {
        Ok(status) => status,
        Err(error) => {
            let _ = tokio::fs::remove_file(&state_path).await;
            let _ = tokio::fs::remove_file(update_dir.join(UPDATE_STATE_TEMP_FILENAME)).await;
            cleanup_update_files(&update_dir, None).await?;
            eprintln!("[App Update] 已清理损坏的更新状态: {error}");
            return Ok(AppUpdateStatus::default());
        }
    };
    if validate_update_identity(&status.version, &status.asset_id).is_err()
        || validate_filename(&status.filename).is_err()
    {
        let _ = tokio::fs::remove_file(&state_path).await;
        let _ = tokio::fs::remove_file(update_dir.join(UPDATE_STATE_TEMP_FILENAME)).await;
        cleanup_update_files(&update_dir, None).await?;
        return Ok(AppUpdateStatus::default());
    }

    let current_version = app.package_info().version.to_string();
    if compare_semver(&status.version, &current_version) != Some(CmpOrdering::Greater) {
        let _ = tokio::fs::remove_file(&state_path).await;
        let _ = tokio::fs::remove_file(update_dir.join(UPDATE_STATE_TEMP_FILENAME)).await;
        cleanup_update_files(&update_dir, None).await?;
        println!(
            "[App Update] 当前版本 {} 已达到或超过缓存版本 {}，已自动清理旧更新缓存",
            current_version, status.version
        );
        return Ok(AppUpdateStatus::default());
    }

    let destination_path = update_dir.join(&status.filename);
    let partial_path = update_dir.join(format!("{}.part", status.filename));
    if matches!(status.status.as_str(), "completed" | "installing") && destination_path.is_file() {
        let integrity = validate_package_integrity(
            &destination_path,
            status.total_bytes,
            status.expected_sha256.as_deref(),
        )
        .await;
        let format = validate_package_file(&destination_path, &status.filename).await;
        let has_signature = status
            .expected_signature
            .as_deref()
            .is_some_and(|sig| validate_update_signature_metadata(sig).is_ok());
        if integrity.is_ok() && format.is_ok() && has_signature {
            status.status = "completed".to_string();
            status.progress = 100;
            status.error = None;
            status.local_path = Some(destination_path.to_string_lossy().into_owned());
            status.downloaded_bytes = status.total_bytes.unwrap_or(status.downloaded_bytes);
            status.bytes_per_second = 0;
            status.remaining_seconds = Some(0);
            status.resumable = false;
            persist_update_state(app, &status).await?;
            return Ok(status);
        }
        let _ = tokio::fs::remove_file(&destination_path).await;
    }

    let partial_length = tokio::fs::metadata(&partial_path)
        .await
        .map(|metadata| metadata.len())
        .unwrap_or_default();
    if partial_length > 0 {
        status.status = "paused".to_string();
        status.progress = calculate_progress(partial_length, status.total_bytes);
        status.error = None;
        status.local_path = None;
        status.downloaded_bytes = partial_length;
        status.bytes_per_second = 0;
        status.remaining_seconds = None;
        status.resumable = true;
        persist_update_state(app, &status).await?;
        return Ok(status);
    }

    let _ = tokio::fs::remove_file(&state_path).await;
    let _ = tokio::fs::remove_file(update_dir.join(UPDATE_STATE_TEMP_FILENAME)).await;
    cleanup_update_files(&update_dir, None).await?;
    Ok(AppUpdateStatus::default())
}

/** 从 Content-Range 响应头中解析起始位置和文件总长度。 */
fn parse_content_range(value: &str) -> Option<(u64, u64)> {
    let range = value.strip_prefix("bytes ")?;
    let (positions, total) = range.split_once('/')?;
    let (start, _) = positions.split_once('-')?;
    Some((start.parse().ok()?, total.parse().ok()?))
}

/** 构建更新包下载请求，仅为受鉴权保护的内网动态代理附加部署 Token，绝不向公网或镜像发送。 */
fn build_download_request(
    client: &reqwest::Client,
    url: reqwest::Url,
    deploy_api_token: Option<&str>,
) -> reqwest::RequestBuilder {
    let is_protected_intranet_proxy =
        is_allowed_intranet_url(&url) && url.path() == UPDATE_DOWNLOAD_PATH;
    let mut request = client.get(url);
    if is_protected_intranet_proxy {
        if let Some(token) = deploy_api_token.filter(|value| !value.is_empty()) {
            request = request.header("X-Deploy-Token", token);
        }
    }
    request
}

/** 在阻塞线程池中完成文件大小、SHA-256、格式魔数与内置公钥 Minisign Ed25519 强验签。 */
async fn verify_downloaded_package_full(
    path: PathBuf,
    filename: String,
    expected_size: Option<u64>,
    expected_sha256: Option<String>,
    expected_signature: String,
) -> Result<(), String> {
    validate_package_integrity(&path, expected_size, expected_sha256.as_deref()).await?;
    validate_package_file(&path, &filename).await?;
    tokio::task::spawn_blocking(move || {
        let bytes =
            std::fs::read(&path).map_err(|error| format!("读取已下载更新包失败: {error}"))?;
        verify_update_signature(&bytes, &expected_signature)
    })
    .await
    .map_err(|error| format!("执行更新包验签任务失败: {error}"))?
}

/**
 * 公网降级检查更新命令（镜像优先 + GitHub 官方直链兜底）。
 * 仅在内网代理不可达、超时或预热失败时由前端触发，强制校验目标平台、官方域名与 Minisign 签名元数据。
 */
#[tauri::command]
pub async fn check_public_app_update(
    app: AppHandle,
    timeout_ms: Option<u64>,
) -> Result<PublicAppUpdateCheckResult, String> {
    let (_, _, target_key) = current_updater_target_key()?;
    let current_version = app.package_info().version.to_string();
    let requested_timeout = timeout_ms.unwrap_or(PUBLIC_MANIFEST_CHECK_TIMEOUT_MS);
    let mirrors = configured_updater_mirrors();
    let candidates = build_public_candidate_urls(CANONICAL_PUBLIC_MANIFEST_URL, &mirrors)?;
    let mut errors = Vec::new();

    for candidate in candidates {
        let timeout = manifest_attempt_timeout(candidate.is_mirror, requested_timeout);
        let client = reqwest::Client::builder()
            .connect_timeout(timeout.min(CONNECT_TIMEOUT))
            .timeout(timeout)
            .user_agent("yuyan-app")
            .build()
            .map_err(|error| format!("创建公网更新检查客户端失败: {error}"))?;

        let response = match client.get(candidate.url.clone()).send().await {
            Ok(resp) => resp,
            Err(error) => {
                errors.push(format!("{} -> {error}", candidate.label));
                continue;
            }
        };
        if !response.status().is_success() {
            errors.push(format!("{} -> HTTP {}", candidate.label, response.status()));
            continue;
        }
        let body_text = match response.text().await {
            Ok(text) => text,
            Err(error) => {
                errors.push(format!("{} -> 读取清单失败: {error}", candidate.label));
                continue;
            }
        };
        let manifest: serde_json::Value = match serde_json::from_str(&body_text) {
            Ok(json) => json,
            Err(error) => {
                errors.push(format!(
                    "{} -> 解析 latest.json 失败: {error}",
                    candidate.label
                ));
                continue;
            }
        };
        let remote_version = manifest
            .get("version")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("")
            .trim()
            .trim_start_matches('v')
            .to_string();
        if remote_version.is_empty() || parse_semver(&remote_version).is_none() {
            errors.push(format!("{} -> latest.json 版本号无效", candidate.label));
            continue;
        }

        if compare_semver(&remote_version, &current_version) != Some(CmpOrdering::Greater) {
            return Ok(PublicAppUpdateCheckResult {
                has_update: false,
                version: remote_version.clone(),
                latest_version: remote_version,
                notes: String::new(),
                date: None,
                download_url: String::new(),
                filename: String::new(),
                signature: String::new(),
                target: target_key,
                source: candidate.label,
            });
        }

        let Some(platform_entry) = manifest
            .get("platforms")
            .and_then(|platforms| platforms.get(&target_key))
        else {
            errors.push(format!(
                "{} -> 清单缺少平台 {target_key} 资产",
                candidate.label
            ));
            continue;
        };
        let download_url = platform_entry
            .get("url")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        let signature = platform_entry
            .get("signature")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();

        let parsed_download = match reqwest::Url::parse(&download_url) {
            Ok(url) if is_allowed_public_download_url(&url) => url,
            _ => {
                errors.push(format!("{} -> 清单资产下载地址不受信任", candidate.label));
                continue;
            }
        };
        let filename = parsed_download
            .path_segments()
            .and_then(|mut segments| segments.next_back())
            .unwrap_or("")
            .to_string();
        if validate_filename(&filename).is_err()
            || validate_update_signature_metadata(&signature).is_err()
        {
            errors.push(format!(
                "{} -> 清单资产文件名或签名元数据无效",
                candidate.label
            ));
            continue;
        }

        let notes = manifest
            .get("notes")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("无更新内容描述。")
            .to_string();
        let date = manifest
            .get("pub_date")
            .and_then(serde_json::Value::as_str)
            .map(str::to_string);

        return Ok(PublicAppUpdateCheckResult {
            has_update: true,
            version: remote_version.clone(),
            latest_version: remote_version,
            notes,
            date,
            download_url,
            filename,
            signature,
            target: target_key,
            source: candidate.label,
        });
    }

    Err(format!("所有公网更新检查源均不可用：{}", errors.join("；")))
}

/** 将更新安装包经多源候选列表下载到临时文件，完成完整性与 Minisign 强验签后原子替换正式文件。 */
#[allow(clippy::too_many_arguments)]
async fn download_update(
    app: AppHandle,
    manager: AppUpdateManager,
    candidates: Vec<DownloadSourceCandidate>,
    version: String,
    asset_id: String,
    filename: String,
    expected_size: Option<u64>,
    expected_sha256: Option<String>,
    expected_etag: Option<String>,
    expected_signature: String,
    deploy_api_token: Option<String>,
    allow_resume: bool,
) -> Result<PathBuf, String> {
    let update_dir = get_update_dir(&app)?;
    tokio::fs::create_dir_all(&update_dir)
        .await
        .map_err(|error| format!("创建更新缓存目录失败: {error}"))?;
    cleanup_update_files(&update_dir, Some(&filename)).await?;

    let destination_path = update_dir.join(&filename);
    let partial_path = update_dir.join(format!("{filename}.part"));
    let etag_path = update_dir.join(format!("{filename}.part.etag"));
    let _ = tokio::fs::remove_file(&destination_path).await;
    if !allow_resume {
        let _ = tokio::fs::remove_file(&partial_path).await;
        let _ = tokio::fs::remove_file(&etag_path).await;
    }

    let stored_etag = tokio::fs::read_to_string(&etag_path).await.ok();
    if partial_path.is_file()
        && expected_etag.is_some()
        && stored_etag.as_deref() != expected_etag.as_deref()
    {
        let _ = tokio::fs::remove_file(&partial_path).await;
    }
    if let Some(etag) = expected_etag.as_deref() {
        tokio::fs::write(&etag_path, etag)
            .await
            .map_err(|error| format!("保存更新断点标识失败: {error}"))?;
    }

    let existing_length = tokio::fs::metadata(&partial_path)
        .await
        .map(|metadata| metadata.len())
        .unwrap_or_default();
    ensure_available_space(&update_dir, expected_size, existing_length)?;
    let initial_source = candidates.first().map(|item| item.label.clone());
    manager.mark_downloading(
        version,
        asset_id,
        filename.clone(),
        existing_length,
        expected_size,
        expected_sha256.clone(),
        expected_etag.clone(),
        Some(expected_signature.clone()),
        initial_source,
    );
    persist_update_state(&app, &manager.snapshot()).await?;
    manager.emit_status(&app, true);

    let mut source_errors = Vec::new();
    for (candidate_index, candidate) in candidates.iter().enumerate() {
        if manager.is_cancel_requested() {
            manager.mark_paused();
            return Err("下载已暂停".to_string());
        }
        if candidate_index > 0 {
            // 切换候选源时清理旧源 ETag，防止不同源 ETag 不一致导致 If-Range 异常
            let _ = tokio::fs::remove_file(&etag_path).await;
        }
        let candidate_etag = if candidate.is_intranet {
            expected_etag.as_deref()
        } else {
            None
        };
        let result = download_to_partial(
            &app,
            &manager,
            candidate,
            &partial_path,
            expected_size,
            candidate_etag,
            deploy_api_token.as_deref(),
        )
        .await;

        if let Err(error) = result {
            if manager.is_cancel_requested() {
                manager.mark_paused();
                return Err(error);
            }
            source_errors.push(format!("{} -> {error}", candidate.label));
            continue;
        }

        match verify_downloaded_package_full(
            partial_path.clone(),
            filename.clone(),
            expected_size,
            expected_sha256.clone(),
            expected_signature.clone(),
        )
        .await
        {
            Ok(()) => {
                tokio::fs::rename(&partial_path, &destination_path)
                    .await
                    .map_err(|error| format!("保存更新安装包失败: {error}"))?;
                let _ = tokio::fs::remove_file(&etag_path).await;
                return Ok(destination_path);
            }
            Err(error) => {
                let _ = tokio::fs::remove_file(&partial_path).await;
                let _ = tokio::fs::remove_file(&etag_path).await;
                source_errors.push(format!("{} 验签/校验失败 -> {error}", candidate.label));
            }
        }
    }

    Err(format!(
        "所有更新下载源均失败：{}",
        source_errors.join("；")
    ))
}

/** 根据最近 2 秒滑动窗口计算平滑瞬时吞吐（字节/秒）。 */
fn compute_window_speed(samples: &mut VecDeque<(Instant, u64)>, now: Instant, bytes: u64) -> u64 {
    samples.push_back((now, bytes));
    while let Some(&(sample_time, _)) = samples.front() {
        if now.duration_since(sample_time) > SPEED_WINDOW && samples.len() > 2 {
            samples.pop_front();
        } else {
            break;
        }
    }
    let Some(&(first_time, first_bytes)) = samples.front() else {
        return 0;
    };
    let elapsed_ms = now.duration_since(first_time).as_millis() as u64;
    if elapsed_ms < 200 {
        return 0;
    }
    bytes.saturating_sub(first_bytes).saturating_mul(1000) / elapsed_ms
}

/** 执行支持 Range、If-Range、滑动窗口速率、实时推送与指数退避重试的流式下载。 */
async fn download_to_partial(
    app: &AppHandle,
    manager: &AppUpdateManager,
    candidate: &DownloadSourceCandidate,
    partial_path: &Path,
    expected_size: Option<u64>,
    expected_etag: Option<&str>,
    deploy_api_token: Option<&str>,
) -> Result<(), String> {
    let connect_timeout = if candidate.is_mirror {
        MIRROR_CONNECT_TIMEOUT
    } else {
        CONNECT_TIMEOUT
    };
    let max_retries = if candidate.is_mirror {
        MAX_MIRROR_DOWNLOAD_RETRIES
    } else {
        MAX_DOWNLOAD_RETRIES
    };
    let client = reqwest::Client::builder()
        .connect_timeout(connect_timeout)
        .user_agent("yuyan-app")
        .build()
        .map_err(|error| format!("创建更新下载客户端失败: {error}"))?;

    let mut retry_count = 0_u8;

    loop {
        if manager.is_cancel_requested() {
            return Err("下载已暂停".to_string());
        }

        let offset = tokio::fs::metadata(partial_path)
            .await
            .map(|metadata| metadata.len())
            .unwrap_or_default();
        if expected_size.is_some_and(|size| offset == size) {
            manager.set_download_progress(
                offset,
                expected_size,
                0,
                true,
                retry_count,
                Some(&candidate.label),
            );
            manager.emit_status(app, true);
            return Ok(());
        }

        let mut request = build_download_request(&client, candidate.url.clone(), deploy_api_token);
        if offset > 0 {
            request = request.header(reqwest::header::RANGE, format!("bytes={offset}-"));
            if let Some(etag) = expected_etag {
                request = request.header(reqwest::header::IF_RANGE, etag);
            }
        }

        let attempt = async {
            let mut response = request
                .send()
                .await
                .map_err(|error| format!("连接更新源 {} 失败: {error}", candidate.label))?;
            let status = response.status();
            if status != reqwest::StatusCode::OK && status != reqwest::StatusCode::PARTIAL_CONTENT {
                return Err(format!("更新源 {} 返回异常: {status}", candidate.label));
            }

            let content_range = response
                .headers()
                .get(reqwest::header::CONTENT_RANGE)
                .and_then(|value| value.to_str().ok())
                .and_then(parse_content_range);
            let is_partial = status == reqwest::StatusCode::PARTIAL_CONTENT;
            let (write_offset, total_length, resumable) = if is_partial {
                let (range_start, total) =
                    content_range.ok_or_else(|| "续传响应缺少有效 Content-Range".to_string())?;
                if range_start != offset {
                    return Err(format!(
                        "续传位置不一致，期望从 {offset} 字节开始，服务器从 {range_start} 字节开始"
                    ));
                }
                (offset, Some(total), true)
            } else {
                (0, response.content_length().or(expected_size), false)
            };

            let mut options = tokio::fs::OpenOptions::new();
            options.create(true).write(true);
            if write_offset > 0 {
                options.append(true);
            } else {
                options.truncate(true);
            }
            let mut file = options
                .open(partial_path)
                .await
                .map_err(|error| format!("打开更新临时文件失败: {error}"))?;
            let mut downloaded_length = write_offset;
            let mut speed_samples = VecDeque::new();
            speed_samples.push_back((Instant::now(), downloaded_length));

            manager.set_download_progress(
                downloaded_length,
                total_length.or(expected_size),
                0,
                resumable,
                retry_count,
                Some(&candidate.label),
            );
            manager.emit_status(app, true);

            let mut last_chunk_at = Instant::now();
            loop {
                if manager.is_cancel_requested() {
                    file.flush()
                        .await
                        .map_err(|error| format!("保存下载断点失败: {error}"))?;
                    return Err("下载已暂停".to_string());
                }
                let chunk = loop {
                    match tokio::time::timeout(CANCEL_POLL_INTERVAL, response.chunk()).await {
                        Ok(result) => {
                            break result.map_err(|error| format!("接收更新数据失败: {error}"))?
                        }
                        Err(_) if manager.is_cancel_requested() => {
                            file.flush()
                                .await
                                .map_err(|error| format!("保存下载断点失败: {error}"))?;
                            return Err("下载已暂停".to_string());
                        }
                        Err(_) if last_chunk_at.elapsed() >= STALL_TIMEOUT => {
                            return Err(format!(
                                "连续 {} 秒未收到更新数据，下载已中断",
                                STALL_TIMEOUT.as_secs()
                            ))
                        }
                        Err(_) => continue,
                    }
                };
                let Some(chunk) = chunk else {
                    break;
                };
                let now = Instant::now();
                last_chunk_at = now;

                file.write_all(&chunk)
                    .await
                    .map_err(|error| format!("写入更新安装包失败: {error}"))?;
                downloaded_length += chunk.len() as u64;
                let bytes_per_second =
                    compute_window_speed(&mut speed_samples, now, downloaded_length);
                manager.set_download_progress(
                    downloaded_length,
                    total_length.or(expected_size),
                    bytes_per_second,
                    resumable,
                    retry_count,
                    Some(&candidate.label),
                );
                manager.emit_status(app, false);
            }

            file.flush()
                .await
                .map_err(|error| format!("刷新更新安装包失败: {error}"))?;
            validate_downloaded_length(downloaded_length, total_length.or(expected_size))
        }
        .await;

        match attempt {
            Ok(()) => return Ok(()),
            Err(error) if manager.is_cancel_requested() => return Err(error),
            Err(_error) if retry_count < max_retries => {
                retry_count += 1;
                let current_length = tokio::fs::metadata(partial_path)
                    .await
                    .map(|metadata| metadata.len())
                    .unwrap_or_default();
                manager.set_download_progress(
                    current_length,
                    expected_size,
                    0,
                    current_length > 0,
                    retry_count,
                    Some(&candidate.label),
                );
                manager.emit_status(app, true);
                tokio::time::sleep(Duration::from_secs(2_u64.pow(retry_count.into()))).await;
            }
            Err(error) => return Err(format!("{error}，已重试 {retry_count} 次")),
        }
    }
}

/** 启动 Tauri 原生后台下载任务（支持主源 + 可选公网多源自动回退）。 */
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn start_app_update_download(
    app: AppHandle,
    manager: State<'_, AppUpdateManager>,
    url: String,
    version: String,
    asset_id: String,
    filename: String,
    expected_size: Option<u64>,
    sha256: Option<String>,
    etag: Option<String>,
    signature: Option<String>,
    deploy_api_token: Option<String>,
    fallback_urls: Option<Vec<String>>,
) -> Result<AppUpdateCommandResult, String> {
    manager.ensure_initialized(&app).await?;
    validate_update_identity(&version, &asset_id)?;
    let signature = signature
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "更新资源缺少有效的 Minisign 签名".to_string())?;
    validate_update_signature_metadata(&signature)?;
    let safe_filename = validate_filename(&filename)?.to_string();
    let matches_asset = manager.matches_asset(&version, &asset_id, &safe_filename);
    let current_status = manager.snapshot().status;
    if manager.task_active.load(Ordering::Acquire) {
        if !matches_asset {
            return Err("另一个版本的更新任务正在收尾，请稍后重试".to_string());
        }
        return Ok(AppUpdateCommandResult {
            success: true,
            message: "当前更新任务正在处理中".to_string(),
        });
    }
    if current_status == "downloading" {
        if !matches_asset {
            return Err("另一个版本的更新包正在下载，请稍后重试".to_string());
        }
        return Ok(AppUpdateCommandResult {
            success: true,
            message: "更新安装包正在下载中".to_string(),
        });
    }
    if current_status == "completed" && matches_asset {
        return Ok(AppUpdateCommandResult {
            success: true,
            message: "更新安装包已下载完成".to_string(),
        });
    }

    let mirrors = configured_updater_mirrors();
    let fallbacks = fallback_urls.unwrap_or_default();
    let candidates = expand_download_candidates(&url, &fallbacks, &mirrors)?;
    let manager = manager.inner().clone();
    let task_manager = manager.clone();
    let task_app = app.clone();
    manager.task_active.store(true, Ordering::Release);

    tauri::async_runtime::spawn(async move {
        match download_update(
            app,
            task_manager.clone(),
            candidates,
            version,
            asset_id,
            safe_filename,
            expected_size.filter(|size| *size > 0),
            sha256.filter(|value| !value.is_empty()),
            etag.filter(|value| !value.is_empty()),
            signature,
            deploy_api_token.filter(|value| !value.is_empty()),
            matches_asset,
        )
        .await
        {
            Ok(local_path) => task_manager.mark_completed(&local_path),
            Err(error) if task_manager.is_cancel_requested() => {
                eprintln!("[App Update] 原生下载已暂停: {error}");
                task_manager.mark_paused();
            }
            Err(error) => {
                eprintln!("[App Update] 原生下载失败: {error}");
                task_manager.mark_error(error);
            }
        }
        if let Err(error) = persist_update_state(&task_app, &task_manager.snapshot()).await {
            eprintln!("[App Update] 持久化原生下载状态失败: {error}");
        }
        task_manager.emit_status(&task_app, true);
        task_manager.task_active.store(false, Ordering::Release);
    });

    Ok(AppUpdateCommandResult {
        success: true,
        message: "已启动 Tauri 原生后台下载".to_string(),
    })
}

/** 暂停当前下载任务并保留断点文件。 */
#[tauri::command]
pub fn cancel_app_update_download(manager: State<'_, AppUpdateManager>) -> AppUpdateCommandResult {
    if manager.snapshot().status != "downloading" {
        return AppUpdateCommandResult {
            success: true,
            message: "当前没有正在下载的更新".to_string(),
        };
    }
    manager.request_cancel();
    AppUpdateCommandResult {
        success: true,
        message: "正在暂停更新下载".to_string(),
    }
}

/** 查询 Tauri 原生更新下载状态。 */
#[tauri::command]
pub async fn get_app_update_status(
    app: AppHandle,
    manager: State<'_, AppUpdateManager>,
) -> Result<AppUpdateStatus, String> {
    manager.ensure_initialized(&app).await?;
    Ok(manager.snapshot())
}

/** 清理不再需要的本机更新包与持久化状态。 */
#[tauri::command]
pub async fn discard_app_update(
    app: AppHandle,
    manager: State<'_, AppUpdateManager>,
) -> Result<AppUpdateCommandResult, String> {
    manager.ensure_initialized(&app).await?;
    if manager.task_active.load(Ordering::Acquire) {
        manager.request_cancel();
        return Ok(AppUpdateCommandResult {
            success: false,
            message: "正在停止旧版本更新下载，请稍后重试".to_string(),
        });
    }
    let update_dir = get_update_dir(&app)?;
    cleanup_update_files(&update_dir, None).await?;
    let _ = tokio::fs::remove_file(update_dir.join(UPDATE_STATE_FILENAME)).await;
    let _ = tokio::fs::remove_file(update_dir.join(UPDATE_STATE_TEMP_FILENAME)).await;
    manager.replace(AppUpdateStatus::default());
    manager.cancel_requested.store(false, Ordering::Release);
    Ok(AppUpdateCommandResult {
        success: true,
        message: "已清理旧版本更新缓存".to_string(),
    })
}

/** 获取当前操作系统和 CPU 架构。 */
#[tauri::command]
pub fn get_app_update_target() -> AppUpdateTarget {
    AppUpdateTarget {
        platform: std::env::consts::OS,
        arch: std::env::consts::ARCH,
    }
}

/** 单次安装前远端软复核结果。 */
#[allow(clippy::large_enum_variant)]
enum SoftRevalidationOutcome {
    /** 远端已确认与本机安装包一致，可直接复用官方 Update 实例。 */
    Confirmed(tauri_plugin_updater::Update),
    /** 远端明确指示更新已撤回或当前已是最新版本。 */
    Revoked,
    /** 远端已发布更新版本或签名元数据变更。 */
    Superseded(String),
    /** 远端网络不可达或超时，允许放行已通过本地 Ed25519 验签的安装包。 */
    NetworkUnavailable(String),
}

/** 构造绑定了 Windows 退出停机钩子与超时的 Tauri Updater。 */
fn build_updater_for_endpoint(
    app: &AppHandle,
    server_manager: &LocalServerManager,
    endpoint: reqwest::Url,
    deploy_api_token: Option<&str>,
    timeout: Duration,
) -> Result<tauri_plugin_updater::Updater, String> {
    let mut updater_builder = app
        .updater_builder()
        .timeout(timeout)
        .endpoints(vec![endpoint])
        .map_err(|error| format!("配置 Updater 清单地址失败: {error}"))?;
    if let Some(token) = deploy_api_token.filter(|value| !value.is_empty()) {
        updater_builder = updater_builder
            .header("X-Deploy-Token", token)
            .map_err(|error| format!("配置 Updater 鉴权失败: {error}"))?;
    }
    #[cfg(target_os = "windows")]
    {
        let exit_server_manager = server_manager.clone();
        updater_builder = updater_builder.on_before_exit(move || {
            exit_server_manager.stop("app update install");
        });
    }
    #[cfg(not(target_os = "windows"))]
    let _ = server_manager;
    updater_builder
        .build()
        .map_err(|error| format!("初始化 Tauri Updater 失败: {error}"))
}

/**
 * 启动仅响应一次请求的本机 loopback 清单服务，将已通过内置公钥 Minisign 验签的本机包元数据
 * 交给 `tauri-plugin-updater` 生成官方 `Update` 安装实例（零外网等待，信任根仍为内置 Ed25519 公钥）。
 */
fn spawn_once_loopback_manifest(
    version: &str,
    filename: &str,
    signature: &str,
) -> Result<(reqwest::Url, std::thread::JoinHandle<()>), String> {
    let listener = TcpListener::bind(("127.0.0.1", 0))
        .map_err(|error| format!("启动本机安装清单回环监听失败: {error}"))?;
    let port = listener
        .local_addr()
        .map_err(|error| format!("读取本机回环监听端口失败: {error}"))?
        .port();
    let payload = serde_json::json!({
        "version": version.trim_start_matches('v'),
        "notes": "已通过本机 Ed25519 验签的安装包",
        "url": format!("http://127.0.0.1:1/{filename}"),
        "signature": signature,
    })
    .to_string();

    let handle = std::thread::spawn(move || {
        let _ = listener.set_nonblocking(false);
        if let Ok((mut stream, _)) = listener.accept() {
            let _ = stream.set_read_timeout(Some(Duration::from_secs(3)));
            let _ = stream.set_write_timeout(Some(Duration::from_secs(3)));
            let mut request_buf = [0_u8; 1024];
            let _ = stream.read(&mut request_buf);
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                payload.len(),
                payload
            );
            let _ = stream.write_all(response.as_bytes());
            let _ = stream.flush();
        }
    });

    let url = reqwest::Url::parse(&format!("http://127.0.0.1:{port}/manifest.json"))
        .map_err(|error| format!("构建本机安装清单地址失败: {error}"))?;
    Ok((url, handle))
}

/** 校验远端返回 Update 与本机已缓存签名包是否完全一致。 */
fn verify_remote_update_matches_snapshot(
    update: tauri_plugin_updater::Update,
    snapshot: &AppUpdateStatus,
    expected_signature: &str,
) -> SoftRevalidationOutcome {
    if update.version.trim_start_matches('v') != snapshot.version.trim_start_matches('v') {
        return SoftRevalidationOutcome::Superseded(format!(
            "签名更新版本已变化，当前缓存为 {}，远端最新为 {}",
            snapshot.version, update.version
        ));
    }
    if update.signature != expected_signature {
        return SoftRevalidationOutcome::Superseded(
            "签名更新元数据已变化，需要重新下载最新安装包".to_string(),
        );
    }
    if !updater_url_matches_filename(&update.download_url, &snapshot.filename) {
        return SoftRevalidationOutcome::Superseded(
            "签名更新资源文件名已变化，需要重新下载最新安装包".to_string(),
        );
    }
    SoftRevalidationOutcome::Confirmed(update)
}

/**
 * 安装前短超时多源软复核：优先内网动态清单，不可达时按需尝试公网镜像/直链；
 * 仅当远端明确返回撤回或更高版本时拦截，纯网络抖动不阻断本地已验签包。
 */
async fn run_soft_revalidation(
    app: &AppHandle,
    server_manager: &LocalServerManager,
    snapshot: &AppUpdateStatus,
    expected_signature: &str,
    deploy_api_token: Option<&str>,
    timeout_ms: u64,
    use_public_fallback: bool,
) -> SoftRevalidationOutcome {
    let mut errors = Vec::new();
    let total_timeout = Duration::from_millis(timeout_ms.max(1_000));

    // 1. 优先尝试内网动态更新清单
    if let Ok(intranet_endpoint) = build_tauri_update_endpoint() {
        let intranet_timeout = if use_public_fallback {
            Duration::from_millis((timeout_ms.max(1_000) / 2).max(1_500))
        } else {
            total_timeout
        };
        if let Ok(updater) = build_updater_for_endpoint(
            app,
            server_manager,
            intranet_endpoint,
            deploy_api_token,
            intranet_timeout,
        ) {
            match updater.check().await {
                Ok(Some(update)) => {
                    return verify_remote_update_matches_snapshot(
                        update,
                        snapshot,
                        expected_signature,
                    );
                }
                Ok(None) => return SoftRevalidationOutcome::Revoked,
                Err(error) => errors.push(format!("intranet -> {error}")),
            }
        }
    }

    // 2. 内网不可达且允许公网降级时，依次尝试加速镜像与 GitHub 官方直链
    if use_public_fallback {
        let mirrors = configured_updater_mirrors();
        if let Ok(candidates) = build_public_candidate_urls(CANONICAL_PUBLIC_MANIFEST_URL, &mirrors)
        {
            for candidate in candidates {
                let attempt_timeout = manifest_attempt_timeout(candidate.is_mirror, timeout_ms);
                if let Ok(updater) = build_updater_for_endpoint(
                    app,
                    server_manager,
                    candidate.url,
                    None,
                    attempt_timeout,
                ) {
                    match updater.check().await {
                        Ok(Some(update)) => {
                            return verify_remote_update_matches_snapshot(
                                update,
                                snapshot,
                                expected_signature,
                            );
                        }
                        Ok(None) => return SoftRevalidationOutcome::Revoked,
                        Err(error) => errors.push(format!("{} -> {error}", candidate.label)),
                    }
                }
            }
        }
    }

    SoftRevalidationOutcome::NetworkUnavailable(errors.join("；"))
}

/**
 * 验签已下载的 Updater 资源，安全停止内嵌服务与同目录占用进程后覆盖安装并自动重启。
 *
 * - `skip_remote_check = true`（30 分钟新鲜度窗口内）跳过联网复核，秒进安装；
 * - 否则执行单次短超时多源软复核，仅在远端明确撤回或发布更新版本时拦截，纯网络抖动放行本地已验签包。
 */
#[tauri::command]
pub async fn install_app_update(
    app: AppHandle,
    manager: State<'_, AppUpdateManager>,
    server_manager: State<'_, LocalServerManager>,
    deploy_api_token: Option<String>,
    skip_remote_check: Option<bool>,
    revalidation_timeout_ms: Option<u64>,
    use_public_fallback: Option<bool>,
) -> Result<AppUpdateCommandResult, String> {
    manager.ensure_initialized(&app).await?;
    let snapshot = manager.snapshot();
    if snapshot.status != "completed" {
        return Err("更新安装包尚未下载完成".to_string());
    }
    let local_path = snapshot
        .local_path
        .as_deref()
        .ok_or_else(|| "更新安装包本地路径不存在".to_string())?;
    let expected_path = get_update_dir(&app)?.join(&snapshot.filename);
    if Path::new(local_path) != expected_path || !expected_path.is_file() {
        return Err("更新安装包文件不存在，请重新下载".to_string());
    }
    let filename = expected_path
        .file_name()
        .and_then(|value| value.to_str())
        .ok_or_else(|| "更新安装包文件名无效".to_string())?
        .to_string();
    let expected_signature = snapshot
        .expected_signature
        .clone()
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "更新资源缺少 Minisign 签名，请重新下载".to_string())?;

    // 1. 安装前再次做完整校验并读取已验签字节（全部在阻塞线程池执行，不阻塞主事件循环）
    validate_package_integrity(
        &expected_path,
        snapshot.total_bytes,
        snapshot.expected_sha256.as_deref(),
    )
    .await?;
    validate_package_file(&expected_path, &filename).await?;

    let read_path = expected_path.clone();
    let verify_sig = expected_signature.clone();
    let bytes = tokio::task::spawn_blocking(move || -> Result<Vec<u8>, String> {
        let data =
            std::fs::read(&read_path).map_err(|error| format!("读取签名更新资源失败: {error}"))?;
        verify_update_signature(&data, &verify_sig)?;
        Ok(data)
    })
    .await
    .map_err(|error| format!("读取与验签安装包任务异常: {error}"))??;

    // 2. 获取官方 Update 实例（30m 内零联网 / 超 30m 单次短超时多源软复核）
    let mut loopback_handle: Option<std::thread::JoinHandle<()>> = None;
    let update = if skip_remote_check.unwrap_or(false) {
        let (loopback_url, handle) =
            spawn_once_loopback_manifest(&snapshot.version, &filename, &expected_signature)?;
        loopback_handle = Some(handle);
        let updater = build_updater_for_endpoint(
            &app,
            server_manager.inner(),
            loopback_url,
            None,
            Duration::from_secs(5),
        )?;
        updater
            .check()
            .await
            .map_err(|error| format!("构建本机更新安装器失败: {error}"))?
            .ok_or_else(|| "UPDATE_REVOKED:当前版本已是最新版本，无需重复安装".to_string())?
    } else {
        let timeout_ms = revalidation_timeout_ms.unwrap_or(INSTALL_DEFAULT_SOFT_REVALIDATION_MS);
        let allow_public = use_public_fallback.unwrap_or(true);
        match run_soft_revalidation(
            &app,
            server_manager.inner(),
            &snapshot,
            &expected_signature,
            deploy_api_token.as_deref(),
            timeout_ms,
            allow_public,
        )
        .await
        {
            SoftRevalidationOutcome::Confirmed(confirmed) => confirmed,
            SoftRevalidationOutcome::Revoked => {
                return Err("UPDATE_REVOKED:该更新版本已撤回或当前版本已是最新版本".to_string());
            }
            SoftRevalidationOutcome::Superseded(reason) => {
                return Err(format!("UPDATE_SUPERSEDED:{reason}"));
            }
            SoftRevalidationOutcome::NetworkUnavailable(reason) => {
                eprintln!(
                    "[App Update] 安装前软复核网络不可达（{reason}），已放行本地通过 Ed25519 验签的安装包"
                );
                let (loopback_url, handle) = spawn_once_loopback_manifest(
                    &snapshot.version,
                    &filename,
                    &expected_signature,
                )?;
                loopback_handle = Some(handle);
                let updater = build_updater_for_endpoint(
                    &app,
                    server_manager.inner(),
                    loopback_url,
                    None,
                    Duration::from_secs(5),
                )?;
                updater
                    .check()
                    .await
                    .map_err(|error| format!("构建本机更新安装器失败: {error}"))?
                    .ok_or_else(|| {
                        "UPDATE_REVOKED:当前版本已是最新版本，无需重复安装".to_string()
                    })?
            }
        }
    };
    if let Some(handle) = loopback_handle {
        let _ = handle.join();
    }

    // 3. 覆盖安装前统一先安全停止内嵌 Node 服务进程树 + Windows 同安装目录 MCP 进程隔离清理
    let stop_server_manager = server_manager.inner().clone();
    let recover_app = app.clone();
    let preflight_result = tokio::task::spawn_blocking(move || -> Result<(), String> {
        stop_server_manager.stop("app update install");
        if let Err(error) = process_cleanup::cleanup_install_dir_locks() {
            stop_server_manager.restart_if_stopped(&recover_app);
            return Err(error);
        }
        Ok(())
    })
    .await
    .map_err(|error| format!("安装前进程清理任务异常: {error}"))?;
    preflight_result?;

    manager.mark_installing();
    persist_update_state(&app, &manager.snapshot()).await?;
    manager.emit_status(&app, true);

    // 4. 在阻塞线程池执行官方覆盖安装，失败时自动恢复本机 Node 服务与 completed 状态
    let install_result = tokio::task::spawn_blocking(move || update.install(&bytes))
        .await
        .map_err(|error| format!("执行官方覆盖安装任务异常: {error}"))?;

    if let Err(error) = install_result {
        let restore_server_manager = server_manager.inner().clone();
        let restore_app = app.clone();
        let _ = tokio::task::spawn_blocking(move || {
            restore_server_manager.restart_if_stopped(&restore_app);
        })
        .await;
        manager.mark_completed(&expected_path);
        let _ = persist_update_state(&app, &manager.snapshot()).await;
        manager.emit_status(&app, true);
        return Err(format!("Tauri Updater 覆盖安装失败: {error}"));
    }

    #[cfg(not(target_os = "windows"))]
    {
        app.restart();
    }

    #[cfg(target_os = "windows")]
    Ok(AppUpdateCommandResult {
        success: true,
        message: "已启动安装程序并准备重启".to_string(),
    })
}

#[cfg(test)]
mod tests {
    use super::{
        build_download_request, build_public_candidate_urls, build_tauri_update_endpoint,
        cleanup_update_files, compare_semver, expand_download_candidates, manifest_attempt_timeout,
        parse_content_range, parse_mirror_prefixes, updater_url_matches_filename,
        validate_download_url, validate_downloaded_length, validate_filename,
        validate_package_signature, validate_update_identity, validate_update_signature_metadata,
        AppUpdateManager, ALLOWED_PUBLIC_DOWNLOAD_PREFIX, CANONICAL_PUBLIC_MANIFEST_URL,
        UPDATE_STATE_FILENAME,
    };
    use std::cmp::Ordering as CmpOrdering;
    use std::time::{Duration, SystemTime, UNIX_EPOCH};

    /** 验证仅允许指定内网更新代理与官方公开 Release 下载源。 */
    #[test]
    fn validates_allowed_update_url() {
        let port = super::UPDATE_SERVER_PORT_STR
            .and_then(|p| p.parse::<u16>().ok())
            .unwrap_or(3100);
        let valid_url = format!(
            "http://{}:{}/deploy-api/app-update/download-asset?assetId=123&filename=yuyan.app.tar.gz",
            super::UPDATE_SERVER_HOST,
            port
        );
        assert!(validate_download_url(&valid_url).is_ok());

        let valid_static_url = format!(
            "http://{}:{}/app-updates/stable/1.2.3/darwin-aarch64/yuyan.app.tar.gz",
            super::UPDATE_SERVER_HOST,
            port
        );
        assert!(validate_download_url(&valid_static_url).is_ok());

        let valid_public_url = format!(
            "{ALLOWED_PUBLIC_DOWNLOAD_PREFIX}v1.3.29/yuyan_1.3.29_darwin-aarch64.app.tar.gz"
        );
        assert!(validate_download_url(&valid_public_url).is_ok());

        assert!(validate_download_url("https://example.com/update?assetId=123").is_err());
        assert!(validate_download_url(
            "https://github.com/other-org/other-repo/releases/download/v1.0.0/fake.exe"
        )
        .is_err());

        let invalid_url = format!(
            "http://{}:{}/deploy-api/app-update/download-asset",
            super::UPDATE_SERVER_HOST,
            port
        );
        assert!(validate_download_url(&invalid_url).is_err());
    }

    /** 验证仅内网动态更新代理携带鉴权头，静态路径、公网镜像与 GitHub 直链绝不泄露 Token。 */
    #[test]
    fn applies_deploy_token_only_to_protected_proxy() {
        let port = super::UPDATE_SERVER_PORT_STR
            .and_then(|p| p.parse::<u16>().ok())
            .unwrap_or(3100);
        let client = reqwest::Client::new();
        let proxy_url = format!(
            "http://{}:{}/deploy-api/app-update/download-asset?assetId=123&filename=yuyan.app.tar.gz",
            super::UPDATE_SERVER_HOST,
            port
        )
        .parse()
        .expect("动态代理 URL 应有效");
        let proxy_request = build_download_request(&client, proxy_url, Some("deploy-secret"))
            .build()
            .expect("动态代理请求应成功构建");
        assert_eq!(
            proxy_request
                .headers()
                .get("X-Deploy-Token")
                .and_then(|value| value.to_str().ok()),
            Some("deploy-secret")
        );

        let static_url = format!(
            "http://{}:{}/app-updates/stable/1.2.3/darwin-aarch64/yuyan.app.tar.gz",
            super::UPDATE_SERVER_HOST,
            port
        )
        .parse()
        .expect("静态安装包 URL 应有效");
        let static_request = build_download_request(&client, static_url, Some("deploy-secret"))
            .build()
            .expect("静态安装包请求应成功构建");
        assert!(static_request.headers().get("X-Deploy-Token").is_none());

        let mirror_url: reqwest::Url =
            "https://gh-proxy.org/https://github.com/iamyancong/yuyan/releases/download/v1.3.29/yuyan.app.tar.gz"
                .parse()
                .expect("镜像 URL 应有效");
        let mirror_request = build_download_request(&client, mirror_url, Some("deploy-secret"))
            .build()
            .expect("镜像请求应成功构建");
        assert!(mirror_request.headers().get("X-Deploy-Token").is_none());
    }

    /** 验证加速镜像解析、多源展开顺序（内网 -> 镜像 -> GitHub 直链）与超时上限。 */
    #[test]
    fn expands_intranet_then_mirror_then_direct_candidates() {
        assert_eq!(parse_mirror_prefixes(None), vec!["https://gh-proxy.org/"]);
        assert!(parse_mirror_prefixes(Some("none")).is_empty());
        assert_eq!(
            parse_mirror_prefixes(Some(
                "https://m1.example.com, http://bad.example.com, https://m1.example.com/"
            )),
            vec!["https://m1.example.com/".to_string()]
        );

        let port = super::UPDATE_SERVER_PORT_STR
            .and_then(|p| p.parse::<u16>().ok())
            .unwrap_or(3100);
        let intranet = format!(
            "http://{}:{}/deploy-api/app-update/download-asset?assetId=99&filename=yuyan.app.tar.gz",
            super::UPDATE_SERVER_HOST,
            port
        );
        let public = format!(
            "{ALLOWED_PUBLIC_DOWNLOAD_PREFIX}v1.3.29/yuyan_1.3.29_darwin-aarch64.app.tar.gz"
        );
        let mirrors = vec!["https://gh-proxy.org/".to_string()];

        let candidates =
            expand_download_candidates(&intranet, std::slice::from_ref(&public), &mirrors)
                .expect("应成功展开多源下载候选");
        assert_eq!(candidates.len(), 3);
        assert!(candidates[0].is_intranet);
        assert!(candidates[1].is_mirror);
        assert_eq!(
            candidates[1].url.as_str(),
            format!("https://gh-proxy.org/{public}")
        );
        assert!(!candidates[2].is_intranet && !candidates[2].is_mirror);
        assert_eq!(candidates[2].url.as_str(), public);

        let manifest_candidates =
            build_public_candidate_urls(CANONICAL_PUBLIC_MANIFEST_URL, &mirrors)
                .expect("应构造公网清单候选");
        assert_eq!(manifest_candidates.len(), 2);
        assert!(manifest_candidates[0].is_mirror);
        assert!(!manifest_candidates[1].is_mirror);
        assert_eq!(
            manifest_attempt_timeout(true, 12_000),
            Duration::from_secs(5)
        );
        assert_eq!(
            manifest_attempt_timeout(false, 12_000),
            Duration::from_secs(12)
        );
    }

    /** 验证语义版本号比较（供公网版本判断与启动自动清理旧缓存使用）。 */
    #[test]
    fn compares_semver_versions_correctly() {
        assert_eq!(
            compare_semver("1.3.29", "1.3.28"),
            Some(CmpOrdering::Greater)
        );
        assert_eq!(
            compare_semver("v1.3.28", "1.3.28"),
            Some(CmpOrdering::Equal)
        );
        assert_eq!(compare_semver("1.3.27", "1.3.28"), Some(CmpOrdering::Less));
        assert_eq!(
            compare_semver("1.3.29", "1.3.29-beta.1"),
            Some(CmpOrdering::Greater)
        );
        assert_eq!(compare_semver("invalid", "1.3.28"), None);
    }

    /** 验证安装包文件名拒绝路径穿越和错误扩展名。 */
    #[test]
    fn validates_update_filename() {
        assert!(validate_filename("../yuyan.dmg").is_err());
        assert!(validate_filename("yuyan 1.0.0.dmg").is_err());

        if cfg!(target_os = "macos") {
            assert!(validate_filename("yuyan-1.0.0.app.tar.gz").is_ok());
            assert!(validate_filename("yuyan-1.0.0.dmg").is_err());
            assert!(validate_filename("yuyan-1.0.0.exe").is_err());
        } else if cfg!(target_os = "windows") {
            assert!(validate_filename("yuyan-1.0.0.exe").is_ok());
            assert!(validate_filename("yuyan-1.0.0.dmg").is_err());
        }
    }

    /** 验证有无 Content-Length 时的文件大小校验行为。 */
    #[test]
    fn validates_downloaded_length() {
        assert!(validate_downloaded_length(1024, None).is_ok());
        assert!(validate_downloaded_length(1024, Some(1024)).is_ok());
        assert!(validate_downloaded_length(0, None).is_err());
        assert!(validate_downloaded_length(1023, Some(1024)).is_err());
    }

    /** 验证共享状态可正确记录下载进度、源标识、完成和失败。 */
    #[test]
    fn manages_update_status_transitions() {
        let manager = AppUpdateManager::default();
        manager.mark_downloading(
            "1.2.9".to_string(),
            "asset:123".to_string(),
            "yuyan-1.2.9.dmg".to_string(),
            420,
            Some(1000),
            Some("a".repeat(64)),
            Some("update-etag".to_string()),
            Some("signed-updater".to_string()),
            Some("intranet:192.168.167.8".to_string()),
        );
        manager.set_download_progress(420, Some(1000), 100, true, 1, Some("mirror:gh-proxy.org"));
        let downloading = manager.snapshot();
        assert_eq!(downloading.status, "downloading");
        assert_eq!(downloading.progress, 42);
        assert_eq!(downloading.remaining_seconds, Some(6));
        assert!(downloading.resumable);
        assert_eq!(downloading.source.as_deref(), Some("mirror:gh-proxy.org"));
        assert!(manager.matches_asset("1.2.9", "asset:123", "yuyan-1.2.9.dmg"));

        manager.mark_error("网络中断".to_string());
        let failed = manager.snapshot();
        assert_eq!(failed.status, "error");
        assert_eq!(failed.error.as_deref(), Some("网络中断"));
    }

    /** 验证版本和资源身份拒绝路径及异常字符。 */
    #[test]
    fn validates_update_identity_metadata() {
        assert!(validate_update_identity("1.2.9", "github:123").is_ok());
        assert!(validate_update_identity("1.2.9-beta.1", "manifest:1.2.9:darwin_aarch64").is_ok());
        assert!(validate_update_identity("../1.2.9", "github:123").is_err());
        assert!(validate_update_identity("1.2.9", "asset/123").is_err());
        assert!(validate_update_signature_metadata("signed-updater").is_ok());
        assert!(validate_update_signature_metadata("").is_err());
    }

    /** 验证清理旧版本时保留当前安装包、断点和状态文件。 */
    #[test]
    fn cleans_obsolete_update_files() {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("系统时间应有效")
            .as_nanos();
        let directory = std::env::temp_dir().join(format!("yuyan-update-cleanup-{unique}"));
        std::fs::create_dir_all(&directory).expect("应创建测试目录");
        for filename in [
            "current.app.tar.gz",
            "current.app.tar.gz.part",
            "current.app.tar.gz.part.etag",
            "old.dmg",
            "old.exe.part",
            UPDATE_STATE_FILENAME,
        ] {
            std::fs::write(directory.join(filename), b"test").expect("应写入测试文件");
        }

        tauri::async_runtime::block_on(cleanup_update_files(
            &directory,
            Some("current.app.tar.gz"),
        ))
        .expect("清理旧更新文件应成功");

        assert!(directory.join("current.app.tar.gz").is_file());
        assert!(directory.join("current.app.tar.gz.part").is_file());
        assert!(directory.join("current.app.tar.gz.part.etag").is_file());
        assert!(directory.join(UPDATE_STATE_FILENAME).is_file());
        assert!(!directory.join("old.dmg").exists());
        assert!(!directory.join("old.exe.part").exists());
        std::fs::remove_dir_all(directory).expect("应清理测试目录");
    }

    /** 验证 Content-Range 响应头解析。 */
    #[test]
    fn parses_content_range_header() {
        assert_eq!(parse_content_range("bytes 100-999/1000"), Some((100, 1000)));
        assert_eq!(parse_content_range("invalid"), None);
    }

    /** 验证 DMG、EXE 和 macOS Updater 关键格式签名。 */
    #[test]
    fn validates_package_signatures() {
        assert!(validate_package_signature("yuyan.exe", b"MZ", None).is_ok());
        assert!(validate_package_signature("yuyan.exe", b"PK", None).is_err());
        assert!(validate_package_signature("yuyan.dmg", b"\0\0", Some(b"koly")).is_ok());
        assert!(validate_package_signature("yuyan.dmg", b"\0\0", Some(b"bad!")).is_err());
        assert!(validate_package_signature("yuyan.app.tar.gz", &[0x1f, 0x8b], None).is_ok());
        assert!(validate_package_signature("yuyan.app.tar.gz", b"PK", None).is_err());
    }

    /** 验证动态清单地址变量和资源文件名匹配。 */
    #[test]
    fn builds_tauri_endpoint_and_matches_asset_filename() {
        let endpoint = build_tauri_update_endpoint().expect("应构建动态清单地址");
        assert!(endpoint.as_str().contains("%7B%7Btarget%7D%7D"));
        let proxy_url: reqwest::Url = format!(
            "http://{}:3100/deploy-api/app-update/download-asset?assetId=1&filename=yuyan.app.tar.gz",
            super::UPDATE_SERVER_HOST
        )
        .parse()
        .expect("代理 URL 应有效");
        assert!(updater_url_matches_filename(&proxy_url, "yuyan.app.tar.gz"));
        assert!(!updater_url_matches_filename(
            &proxy_url,
            "other.app.tar.gz"
        ));
    }
}
