---
name: yuyan-app-update-proxy
description: 实现或审查雨燕桌面端自动更新、GitHub Release 查询、内网代理下载、公网多源降级、预缓存、断点续传和安装前进程清理。修改 UpdateCapsule、app-update API、deploy-controller、app_update.rs、process_cleanup.rs、GITHUB_TOKEN 或缓存目录时使用。
---

# 雨燕自动更新代理与双通道加速架构

## 固定架构

```text
Tauri 客户端
  ├─ 优先通道：内网 API（/deploy-api/app-update/*，192.168.167.8:3100）
  │    ├─ Releases 60s 短缓存 + ETag/304 条件请求 + 异常 stale 兜底
  │    ├─ latest.json 加速镜像优先（无 Token）+ GitHub API 直连兜底（可选 GITHUB_TOKEN）
  │    ├─ P0/P1 优先级限流预热（并发=2）+ 同 SHA-256 秒级本地复用
  │    ├─ 回源多源回退（APP_UPDATE_MIRROR_URLS，默认 gh-proxy.org，无 Token）+ 流式 Stall 看门狗
  │    └─ app-update-cache 磁盘缓存（Range + immutable）
  └─ 外网/故障降级通道（仅公网仓库 iamyancong/yuyan，全程强制 Ed25519 验签）
       └─ 加速镜像（默认 gh-proxy.org / VITE_UPDATER_MIRROR_URLS）→ GitHub 官方直链兜底
```

- 默认托管仓库统一为 `iamyancong/yuyan`（可通过 `GITHUB_REPOSITORY` 覆盖），禁止回退旧名 `ycwang-dev/yuyan`。
- **低扰动多时机检测**：启动 2 秒首次静默检测，窗口切回前台/聚焦按 30 分钟冷却期节流检测，断网恢复/连上 VPN（`online`）按 60 秒冷却期补检，保留 60 分钟兜底轮询与菜单/托盘手动「检查更新」入口。
- 客户端不持有 GitHub Token；服务端请求公共镜像时**严禁携带 `Authorization` / `GITHUB_TOKEN`**，客户端请求公共镜像或 GitHub 直链时**严禁携带 `X-Deploy-Token`**。

## 更新检测

- 内网优先调用 `/deploy-api/app-update/check?currentVersion&platform&arch&channel&cacheAware=1&updaterCapable=1`（短超时 8s，手动触发附加 `forceRefresh=1`）。
- 内网服务不可达、超时或 5xx 时，客户端自动降级调用 Rust `check_public_app_update`，经加速镜像优先 + GitHub 直链读取公开仓库 `latest.json`。
- 服务端 Releases 列表默认走 60 秒短 TTL 内存缓存与 `If-None-Match`（304），忽略 draft，按语义版本排序选择包含当前平台安装包的最高版本；API 瞬时失败且存在历史快照时降级返回旧快照。
- 平台资源映射：macOS 结合 `aarch64` / `x86_64` 选择对应 `.app.tar.gz`（旧客户端/网页端 `.dmg`），Windows x86_64 选择 `.exe`。
- 新客户端携带 `updaterCapable=1`，只允许返回带 Minisign 签名的 `.app.tar.gz` 或 NSIS EXE；缺失签名时返回失败，不得静默退回 DMG 手工替换。

## 预下载与缓存

- 中央 API 启动后定时主动预热最新 Release：P0 优先按有界并发（默认 `APP_UPDATE_PRELOAD_CONCURRENCY=2`）预热 3 平台签名 Updater 资源，完成后再预热 P1 首次安装用 DMG/Installer。
- 相同 SHA-256 资产（如 Windows `-installer.exe` 与 `-setup.exe`）通过硬链接/原子复制本地秒复用，消除重复网络回源。
- 缓存目录固定为 `${DEPLOY_DATA_DIR}/app-update-cache`；临时文件使用 `${assetId}-${filename}.part`，校验（大小/SHA-256/魔数 `MZ`、`koly`、`1f 8b`）通过后原子重命名。
- 服务端回源使用**建连超时（镜像 ≤12s，直连 15s）+ 流式 Stall 空闲超时（45s 无新数据立即断流）**替代固定整包超时，支持 `Range`/`If-Range` 续传与多源自动切换。
- `cache-status` 支持 `retry=1` 清除失败冷却并立即重试。

## 客户端下载、体验与安全安装

- **自动静默 vs 手动可见双态胶囊**：
  - 自动检测、预热与下载保持静默，失败按 1/5/15 分钟阶梯静默重试，直到完整验签就绪后才展示顶部安装胶囊；
  - 用户主动点击「检查更新」时，胶囊实时展示服务端准备百分比/速率 → 本机下载百分比/速率（经 Rust `app-update-status` 120ms 节流实时推送），失败态可点击一键重试。
- **下载即验签与自清理**：
  - Rust 原生下载器支持内网主源 + 公网多源自动回退；下载完成落盘前即在 `spawn_blocking` 完成大小、SHA-256、格式魔数与**内置公钥 Minisign Ed25519 强验签**，任一源验签失败立即删临时文件并切源重试。
  - 启动恢复状态时自动对比 `app.package_info().version`，当前版本 ≥ 缓存版本时自动清理残留旧安装包。
- **安装前智能软复核与进程隔离清理**：
  - 距上次确认/验签 ≤ 30 分钟点击「立即安装」直接零联网等待进入安装；超过 30 分钟执行单次 3.5 秒多源软复核（内网优先 → 公网兜底），仅远端明确撤回或存在更新版本时拦截，纯网络抖动不阻断本地已验签安装包。
  - **覆盖安装前统一停机与锁清理**：在 `spawn_blocking` 中先彻底停止内嵌 Node 服务及完整后代进程树（Unix 叶子优先终止、Windows `taskkill /T`）；Windows 额外按当前安装根目录精准隔离识别并优雅终止同目录 `yuyan-app.exe --mcp` / `resources/bin/node.exe`，若仍无法释放则中止安装、自动恢复内嵌 Node 服务并给出明确中文引导。
  - 覆盖安装失败时自动拉回内嵌 Node 服务并保留 `completed` 状态供重试；macOS 安装成功后调用 `app.restart()`，Windows 由 NSIS `/UPDATE` 接管重启。

## 修改约束与验证

- 不在前端、URL、日志、仓库或 `tauri.conf.json` 中写入 Token。
- 修改版本比较、Release 筛选、缓存或预热逻辑时同步补充 `server/services/tests/app-update-*.test.mjs`；修改前端策略补充 `src/components/UpdateCapsule/tests/updatePolicy.test.ts`；修改 Rust 侧补充 `app_update.rs` 与 `process_cleanup.rs` 单测。
- 至少验证：旧版本有更新、同版本无更新、draft 被忽略、镜像优先不泄露 Token 与回退直连、流式 Stall 切源、同 SHA-256 去重复用、Releases ETag/304 与 stale 降级、下载前置 Minisign 验签、30 分钟软复核与同目录进程归属隔离。
