use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

/** 系统进程摘要（用于同安装目录进程归属隔离与清理）。 */
#[allow(dead_code)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProcessEntry {
    pub pid: u32,
    pub name: String,
    pub executable_path: String,
    pub command_line: String,
}

/**
 * 从 `ps -axww -o pid=,ppid=` 输出中收集指定根 PID 的全部后代进程，按叶子优先返回。
 * @description 叶子优先顺序可避免先杀父进程后子进程脱离会话/成为孤儿进程。
 */
pub fn collect_descendant_pids(root_pid: u32, ps_output: &str) -> Vec<u32> {
    let mut children_by_parent: HashMap<u32, Vec<u32>> = HashMap::new();
    for line in ps_output.lines() {
        let mut parts = line.split_whitespace();
        let Some(pid_str) = parts.next() else {
            continue;
        };
        let Some(ppid_str) = parts.next() else {
            continue;
        };
        let (Ok(pid), Ok(ppid)) = (pid_str.parse::<u32>(), ppid_str.parse::<u32>()) else {
            continue;
        };
        if pid == ppid {
            continue;
        }
        children_by_parent.entry(ppid).or_default().push(pid);
    }

    let mut ordered = Vec::new();
    let mut visited = HashSet::new();
    visited.insert(root_pid);

    fn visit(
        parent: u32,
        children_by_parent: &HashMap<u32, Vec<u32>>,
        visited: &mut HashSet<u32>,
        ordered: &mut Vec<u32>,
    ) {
        if let Some(children) = children_by_parent.get(&parent) {
            for &child in children {
                if visited.insert(child) {
                    visit(child, children_by_parent, visited, ordered);
                    ordered.push(child);
                }
            }
        }
    }

    visit(root_pid, &children_by_parent, &mut visited, &mut ordered);
    ordered
}

/** 在 Unix/macOS 上沿完整后代树叶子优先终止指定根进程及其子进程。 */
#[cfg(unix)]
pub fn terminate_unix_process_tree(root_pid: u32, force: bool) {
    use std::process::Command;

    let signal = if force { "-KILL" } else { "-TERM" };
    if let Ok(output) = Command::new("/bin/ps")
        .args(["-axww", "-o", "pid=,ppid="])
        .output()
    {
        if output.status.success() {
            let stdout = String::from_utf8_lossy(&output.stdout);
            let descendants = collect_descendant_pids(root_pid, &stdout);
            for pid in descendants {
                let _ = Command::new("/bin/kill")
                    .args([signal, &pid.to_string()])
                    .output();
            }
        }
    }

    let group_pid = format!("-{root_pid}");
    let _ = Command::new("/bin/kill")
        .args([signal, &group_pid])
        .output();
    let _ = Command::new("/bin/kill")
        .args([signal, &root_pid.to_string()])
        .output();
}

/** 归一化路径字符串以便进行跨平台同安装目录前缀匹配。 */
#[allow(dead_code)]
fn normalize_path_for_prefix(path: &str, case_insensitive: bool) -> String {
    let replaced = path.trim().replace('/', "\\");
    let stripped = replaced
        .strip_prefix("\\\\?\\")
        .unwrap_or(replaced.as_str())
        .trim_end_matches('\\');
    if case_insensitive {
        stripped.to_ascii_lowercase()
    } else {
        stripped.to_string()
    }
}

/**
 * 判断候选可执行文件路径是否严格位于当前应用安装根目录内。
 * @description 强制按路径边界匹配，避免把 `C:\Apps\yuyan-dev\...` 误判为 `C:\Apps\yuyan` 内部进程。
 */
#[allow(dead_code)]
pub fn is_path_within_install_root(
    candidate_exe: &str,
    install_root: &Path,
    case_insensitive: bool,
) -> bool {
    let root_raw = install_root.to_string_lossy();
    let root_norm = normalize_path_for_prefix(&root_raw, case_insensitive);
    let candidate_norm = normalize_path_for_prefix(candidate_exe, case_insensitive);
    if root_norm.is_empty() || candidate_norm.is_empty() {
        return false;
    }
    if candidate_norm == root_norm {
        return true;
    }
    candidate_norm
        .strip_prefix(&root_norm)
        .is_some_and(|rest| rest.starts_with('\\'))
}

/**
 * 筛选属于当前应用安装根目录且非主进程的残留/外部拉起进程（如 MCP Sidecar 或本目录 node.exe）。
 */
#[allow(dead_code)]
pub fn filter_same_install_dir_processes(
    entries: &[ProcessEntry],
    current_pid: u32,
    install_root: &Path,
    case_insensitive: bool,
) -> Vec<ProcessEntry> {
    entries
        .iter()
        .filter(|entry| {
            entry.pid != current_pid
                && is_path_within_install_root(
                    &entry.executable_path,
                    install_root,
                    case_insensitive,
                )
        })
        .cloned()
        .collect()
}

/** 推导当前应用安装根目录（可执行文件所在目录）。 */
#[allow(dead_code)]
pub fn resolve_current_install_root() -> Result<PathBuf, String> {
    let current_exe =
        std::env::current_exe().map_err(|error| format!("无法获取雨燕可执行文件路径: {error}"))?;
    current_exe
        .parent()
        .map(Path::to_path_buf)
        .ok_or_else(|| "无法推导雨燕安装根目录".to_string())
}

/** 格式化阻塞进程摘要用于中文诊断提示。 */
#[allow(dead_code)]
pub fn format_blocking_processes(entries: &[ProcessEntry]) -> String {
    entries
        .iter()
        .take(5)
        .map(|entry| {
            if entry.command_line.contains("--mcp") || entry.command_line.contains("mcp") {
                format!("{} (MCP, PID {})", entry.name, entry.pid)
            } else {
                format!("{} (PID {})", entry.name, entry.pid)
            }
        })
        .collect::<Vec<_>>()
        .join("、")
}

#[cfg(target_os = "windows")]
mod windows_impl {
    use super::{
        filter_same_install_dir_processes, format_blocking_processes, resolve_current_install_root,
        ProcessEntry,
    };
    use std::os::windows::process::CommandExt;
    use std::path::Path;
    use std::process::Command;
    use std::thread;
    use std::time::{Duration, Instant};

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    /** 通过 PowerShell CIM 枚举当前系统带可执行路径的进程列表。 */
    fn query_windows_processes() -> Result<Vec<ProcessEntry>, String> {
        let script = r#"
$procs = Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath } | Select-Object ProcessId, Name, ExecutablePath, CommandLine
if ($null -eq $procs) { '[]' } else { @($procs) | ConvertTo-Json -Compress -Depth 2 }
"#;
        let mut cmd = Command::new("powershell.exe");
        cmd.creation_flags(CREATE_NO_WINDOW).args([
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            script,
        ]);
        let output = cmd
            .output()
            .map_err(|error| format!("查询本机进程列表失败: {error}"))?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
            return Err(format!("查询本机进程列表失败: {stderr}"));
        }
        let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
        if stdout.is_empty() {
            return Ok(Vec::new());
        }
        let parsed: serde_json::Value = serde_json::from_str(&stdout)
            .map_err(|error| format!("解析本机进程列表失败: {error}"))?;
        let items = match parsed {
            serde_json::Value::Array(list) => list,
            serde_json::Value::Object(_) => vec![parsed],
            _ => Vec::new(),
        };
        let mut result = Vec::with_capacity(items.len());
        for item in items {
            let Some(pid) = item.get("ProcessId").and_then(|v| v.as_u64()) else {
                continue;
            };
            let name = item
                .get("Name")
                .and_then(|v| v.as_str())
                .unwrap_or("unknown")
                .to_string();
            let executable_path = item
                .get("ExecutablePath")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string();
            let command_line = item
                .get("CommandLine")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string();
            if executable_path.is_empty() {
                continue;
            }
            result.push(ProcessEntry {
                pid: pid as u32,
                name,
                executable_path,
                command_line,
            });
        }
        Ok(result)
    }

    /** 查出当前安装目录中除本进程外的占用进程。 */
    fn find_install_dir_occupants(install_root: &Path) -> Result<Vec<ProcessEntry>, String> {
        let all = query_windows_processes()?;
        Ok(filter_same_install_dir_processes(
            &all,
            std::process::id(),
            install_root,
            true,
        ))
    }

    /** 使用 taskkill 按 PID 优雅或强制终止单个进程树。 */
    fn taskkill_pid(pid: u32, force: bool) {
        let mut args = vec!["/PID".to_string(), pid.to_string(), "/T".to_string()];
        if force {
            args.push("/F".to_string());
        }
        let mut cmd = Command::new("taskkill");
        cmd.creation_flags(CREATE_NO_WINDOW).args(args);
        let _ = cmd.output();
    }

    /** 轮询等待同安装目录占用进程退出。 */
    fn wait_for_occupants_clear(install_root: &Path, timeout: Duration) -> Vec<ProcessEntry> {
        let started = Instant::now();
        loop {
            match find_install_dir_occupants(install_root) {
                Ok(remaining) if remaining.is_empty() => return Vec::new(),
                Ok(remaining) if started.elapsed() >= timeout => return remaining,
                Err(_) => return Vec::new(),
                _ => thread::sleep(Duration::from_millis(250)),
            }
        }
    }

    /**
     * Windows 更新覆盖前精准清理同安装目录的外部占用进程（例如 IDE 启动的 yuyan-app --mcp 或本目录 node.exe）。
     * 先优雅终止，超时补发强制终止；若仍无法释放则阻断本次安装并返回明确中文引导。
     */
    pub fn cleanup_windows_install_dir_locks() -> Result<(), String> {
        let install_root = resolve_current_install_root()?;
        let occupants = match find_install_dir_occupants(&install_root) {
            Ok(list) => list,
            Err(error) => {
                eprintln!("[App Update] 查询同目录占用进程失败，跳过前置清理继续安装: {error}");
                return Ok(());
            }
        };
        if occupants.is_empty() {
            return Ok(());
        }

        println!(
            "[App Update] 检测到同安装目录存在占用进程，正在优雅清理: {}",
            format_blocking_processes(&occupants)
        );
        for entry in &occupants {
            taskkill_pid(entry.pid, false);
        }
        let remaining = wait_for_occupants_clear(&install_root, Duration::from_millis(2500));
        if remaining.is_empty() {
            return Ok(());
        }

        for entry in &remaining {
            taskkill_pid(entry.pid, true);
        }
        let stubborn = wait_for_occupants_clear(&install_root, Duration::from_millis(2500));
        if stubborn.is_empty() {
            return Ok(());
        }

        Err(format!(
            "检测到当前雨燕安装目录仍有进程占用（{}），为避免覆盖安装损坏，已取消本次安装。请先关闭占用雨燕 MCP 的 IDE 后重试",
            format_blocking_processes(&stubborn)
        ))
    }
}

/**
 * 更新覆盖安装前清理当前安装目录的外部文件锁占用进程（仅 Windows 需要）。
 */
pub fn cleanup_install_dir_locks() -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        windows_impl::cleanup_windows_install_dir_locks()
    }
    #[cfg(not(target_os = "windows"))]
    {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::{
        collect_descendant_pids, filter_same_install_dir_processes, format_blocking_processes,
        is_path_within_install_root, ProcessEntry,
    };
    use std::path::Path;

    #[test]
    fn 叶子优先收集完整后代进程树且防环() {
        let ps_output = "\
 100     1
 200   100
 201   100
 300   200
 400   300
 999     1
";
        let descendants = collect_descendant_pids(100, ps_output);
        assert_eq!(descendants, vec![400, 300, 200, 201]);
    }

    #[test]
    fn 路径归属隔离严格限定当前安装目录并排除兄弟前缀与开发版() {
        let root = Path::new(r"C:\Users\Alice\AppData\Local\Yuyan");
        assert!(is_path_within_install_root(
            r"C:\Users\Alice\AppData\Local\Yuyan\yuyan-app.exe",
            root,
            true
        ));
        assert!(is_path_within_install_root(
            r"c:\users\alice\appdata\local\yuyan\resources\bin\node.exe",
            root,
            true
        ));
        assert!(!is_path_within_install_root(
            r"C:\Users\Alice\AppData\Local\Yuyan-dev\yuyan-app.exe",
            root,
            true
        ));
        assert!(!is_path_within_install_root(
            r"C:\Program Files\nodejs\node.exe",
            root,
            true
        ));
    }

    #[test]
    fn 仅筛选同安装目录且排除主进程的占用进程() {
        let root = Path::new(r"C:\Users\Alice\AppData\Local\Yuyan");
        let entries = vec![
            ProcessEntry {
                pid: 1000,
                name: "yuyan-app.exe".to_string(),
                executable_path: r"C:\Users\Alice\AppData\Local\Yuyan\yuyan-app.exe".to_string(),
                command_line: r"yuyan-app.exe".to_string(),
            },
            ProcessEntry {
                pid: 1001,
                name: "yuyan-app.exe".to_string(),
                executable_path: r"C:\Users\Alice\AppData\Local\Yuyan\yuyan-app.exe".to_string(),
                command_line: r"yuyan-app.exe --mcp".to_string(),
            },
            ProcessEntry {
                pid: 1002,
                name: "node.exe".to_string(),
                executable_path: r"C:\Users\Alice\AppData\Local\Yuyan\resources\bin\node.exe"
                    .to_string(),
                command_line: r"node.exe mcp/dist/index.js".to_string(),
            },
            ProcessEntry {
                pid: 2000,
                name: "node.exe".to_string(),
                executable_path: r"C:\Program Files\nodejs\node.exe".to_string(),
                command_line: r"node.exe other-app.js".to_string(),
            },
        ];

        let filtered = filter_same_install_dir_processes(&entries, 1000, root, true);
        assert_eq!(filtered.len(), 2);
        assert_eq!(filtered[0].pid, 1001);
        assert_eq!(filtered[1].pid, 1002);
        assert!(format_blocking_processes(&filtered).contains("MCP"));
    }
}
