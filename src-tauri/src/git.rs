use crate::models::*;
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, Instant};
use tauri::Emitter;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;

mod content;
pub(crate) mod discard;
pub(crate) mod encoding;
pub(crate) mod file_history;
pub(crate) mod history;
pub(crate) mod hunks;
pub(crate) mod ignore;
pub(crate) mod interactive;
pub(crate) mod local_history;
mod log;
pub(crate) mod management;
pub(crate) mod merge;
pub(crate) mod navigation;
pub(crate) mod remotes;
pub(crate) mod review;
pub(crate) mod shelf;
pub(crate) mod worktrees;

const MAX_OUTPUT: usize = 8 * 1024 * 1024;
const MAX_FILE: usize = 1024 * 1024;
const MAX_LINES: usize = 20_000;
pub const PAGE_SIZE: usize = 200;
const LOG_FORMAT: &str = "%H%x00%P%x00%an%x00%ae%x00%at%x00%s%x00%D%x00";

pub struct Git {
    pub root: PathBuf,
    pub app: Option<tauri::AppHandle>,
    watcher: Option<crate::watcher::RepositoryWatcher>,
    merge_session: tokio::sync::Mutex<Option<merge::MergeSession>>,
    local_history_directory: tokio::sync::OnceCell<PathBuf>,
    git_dir_cache: tokio::sync::OnceCell<PathBuf>,
    common_dir_cache: tokio::sync::OnceCell<PathBuf>,
}

struct Output {
    code: i32,
    stdout: Vec<u8>,
    stderr: Vec<u8>,
}

impl Output {
    fn checked(self) -> Result<Vec<u8>, String> {
        if self.code == 0 {
            Ok(self.stdout)
        } else {
            let error = String::from_utf8_lossy(&self.stderr).trim().to_owned();
            Err(if error.is_empty() {
                format!("Git exited with code {}", self.code)
            } else {
                error
            })
        }
    }
}

pub(crate) async fn read_limited(mut stream: impl AsyncRead + Unpin) -> Result<Vec<u8>, String> {
    read_with_limit(&mut stream, MAX_OUTPUT).await
}

async fn read_with_limit(
    mut stream: impl AsyncRead + Unpin,
    limit: usize,
) -> Result<Vec<u8>, String> {
    let mut bytes = Vec::new();
    let mut chunk = vec![0; 8192];
    loop {
        let count = stream.read(&mut chunk).await.map_err(|e| e.to_string())?;
        if count == 0 {
            return Ok(bytes);
        }
        if bytes.len() + count > limit {
            return Err(format!(
                "Git output exceeds {} MiB. Narrow the query and try again.",
                limit / 1024 / 1024
            ));
        }
        bytes.extend_from_slice(&chunk[..count]);
    }
}

impl Git {
    pub async fn open(path: &str, app: Option<tauri::AppHandle>) -> Result<Self, String> {
        let path = Path::new(path).canonicalize().map_err(|e| e.to_string())?;
        if !path.is_dir() {
            return Err("Select a repository directory.".into());
        }
        let mut git = Self {
            root: path,
            app,
            watcher: None,
            merge_session: tokio::sync::Mutex::new(None),
            local_history_directory: tokio::sync::OnceCell::new(),
            git_dir_cache: tokio::sync::OnceCell::new(),
            common_dir_cache: tokio::sync::OnceCell::new(),
        };
        let root = git.text(&["rev-parse", "--show-toplevel"]).await?;
        git.root = Path::new(root.trim())
            .canonicalize()
            .map_err(|e| e.to_string())?;
        Ok(git)
    }

    pub async fn open_exact(path: &str, app: Option<tauri::AppHandle>) -> Result<Self, String> {
        let expected = Path::new(path).canonicalize().map_err(|error| error.to_string())?;
        let git = Self::open(path, app).await?;
        if git.root != expected {
            return Err("所选目录不再是独立仓库根目录，请重新扫描工作区。不会改为打开父仓库。".into());
        }
        Ok(git)
    }

    pub fn root_string(&self) -> String {
        // Git and the UI use ordinary Windows paths, including for canonical paths.
        git_path(&self.root)
    }

    pub(crate) async fn git_dir(&self) -> Result<&PathBuf, String> {
        self.git_dir_cache
            .get_or_try_init(|| async {
                let raw = PathBuf::from(
                    self.text(&["rev-parse", "--absolute-git-dir"])
                        .await?
                        .trim(),
                );
                Ok(raw.canonicalize().unwrap_or(raw))
            })
            .await
    }

    pub(crate) async fn common_dir(&self) -> Result<&PathBuf, String> {
        self.common_dir_cache
            .get_or_try_init(|| async {
                self.root
                    .join(self.text(&["rev-parse", "--git-common-dir"]).await?.trim())
                    .canonicalize()
                    .map_err(|e| e.to_string())
            })
            .await
    }

    pub(crate) async fn index_path(&self) -> Result<PathBuf, String> {
        Ok(self.git_dir().await?.join("index"))
    }

    pub(crate) async fn stashes(&self) -> Result<Vec<Stash>, String> {
        let stash_data = self
            .text(&["stash", "list", "-z", "--format=%gd%x00%H%x00%gs"])
            .await?;
        let parts: Vec<_> = stash_data.split_terminator('\0').collect();
        Ok(parts
            .as_chunks::<3>()
            .0
            .iter()
            .map(|p| Stash {
                reference: p[0].into(),
                hash: p[1].into(),
                message: p[2].into(),
            })
            .collect())
    }

    pub async fn start_watching(&mut self) -> Result<(), String> {
        let Some(app) = self.app.clone() else {
            return Ok(());
        };
        let (git_dir, common_dir) = tokio::try_join!(self.git_dir(), self.common_dir())?;
        let git_dir = git_dir.clone();
        let common_dir = common_dir.clone();
        let mut paths = vec![self.root.clone()];
        if !git_dir.starts_with(&self.root) {
            paths.push(git_dir);
        }
        if !paths.iter().any(|path| common_dir.starts_with(path)) {
            paths.push(common_dir);
        }
        self.watcher = Some(crate::watcher::RepositoryWatcher::new(
            paths,
            self.root_string(),
            app,
        )?);
        Ok(())
    }

    async fn execute(&self, args: &[&str], input: Option<&[u8]>) -> Result<Output, String> {
        self.execute_with_env(args, input, &[]).await
    }

    async fn execute_with_env(
        &self,
        args: &[&str],
        input: Option<&[u8]>,
        env: &[(&str, &str)],
    ) -> Result<Output, String> {
        self.execute_with_timeout(args, input, env, Duration::from_secs(120))
            .await
    }

    async fn execute_with_timeout(
        &self,
        args: &[&str],
        input: Option<&[u8]>,
        env: &[(&str, &str)],
        timeout: Duration,
    ) -> Result<Output, String> {
        let started = Instant::now();
        let emit_console = should_emit_console(args);
        if emit_console {
            if let Some(app) = &self.app {
                let label = format!("git {}", args.join(" "));
                let _ = app.emit("git-console", &label);
            }
        }
        let mut command = Command::new("git");
        command
            .args([
                "-c",
                "core.quotepath=false",
                "-c",
                "color.ui=false",
                "-c",
                "log.showSignature=false",
                "-c",
                "i18n.logOutputEncoding=utf-8",
            ])
            .args(args)
            .current_dir(&self.root)
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GIT_OPTIONAL_LOCKS", "0")
            .env("GIT_MERGE_AUTOEDIT", "no")
            .env("LC_ALL", "C")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        for (key, value) in env {
            command.env(key, value);
        }
        #[cfg(windows)]
        command.creation_flags(0x08000000);
        let mut child = command
            .spawn()
            .map_err(|e| format!("Cannot start Git. Install Git and add it to PATH. {e}"))?;
        let mut stdin = child.stdin.take().ok_or("Git stdin is unavailable")?;
        let stdout = child.stdout.take().ok_or("Git stdout is unavailable")?;
        let stderr = child.stderr.take().ok_or("Git stderr is unavailable")?;
        let task = async {
            let (stdout, stderr, status, ()) = tokio::try_join!(
                read_with_limit(
                    stdout,
                    if args.starts_with(&["cat-file", "blob"])
                        || args.starts_with(&["cat-file", "--filters"])
                    {
                        content::MAX_LARGE_FILE
                    } else {
                        MAX_OUTPUT
                    }
                ),
                read_limited(stderr),
                async { child.wait().await.map_err(|e| e.to_string()) },
                async {
                    if let Some(bytes) = input {
                        stdin.write_all(bytes).await.map_err(|e| e.to_string())?;
                    }
                    drop(stdin);
                    Ok::<(), String>(())
                },
            )?;
            Ok::<Output, String>(Output {
                code: status.code().unwrap_or(-1),
                stdout,
                stderr,
            })
        };
        let output = match tokio::time::timeout(timeout, task).await {
            Ok(result) => result,
            Err(_) => Err(
                "Git timed out after 120 seconds. Check the repository or network, then refresh."
                    .into(),
            ),
        };
        if output.is_err() {
            let _ = child.kill().await;
            let _ = child.wait().await;
        }
        if emit_console || output.is_err() {
            if let Some(app) = &self.app {
                if !emit_console {
                    let _ = app.emit("git-console", format!("git {}", args.join(" ")));
                }
                let _ = app.emit(
                    "git-console",
                    format!(
                        "  {} ms · {}",
                        started.elapsed().as_millis(),
                        output
                            .as_ref()
                            .map(|o| o.code.to_string())
                            .unwrap_or_else(|e| e.clone())
                    ),
                );
            }
        }
        output
    }

    async fn bytes(&self, args: &[&str]) -> Result<Vec<u8>, String> {
        self.execute(args, None).await?.checked()
    }

    async fn text(&self, args: &[&str]) -> Result<String, String> {
        String::from_utf8(self.bytes(args).await?)
            .map_err(|_| "Git returned non-UTF-8 text.".into())
    }

    async fn head(&self) -> Result<Option<String>, String> {
        let head = self
            .execute(&["rev-parse", "--verify", "HEAD"], None)
            .await?;
        Ok((head.code == 0).then(|| String::from_utf8_lossy(&head.stdout).trim().to_owned()))
    }

    pub async fn submodules(&self) -> Result<Vec<SubmoduleStatus>, String> {
        let output = self
            .execute(&["submodule", "status", "--recursive"], None)
            .await?
            .checked()?;
        let text = String::from_utf8(output).map_err(|_| "Submodule 状态不是 UTF-8 文本")?;
        text.lines().filter(|line| !line.is_empty()).map(|line| {
            let state = match line.as_bytes().first() {
                Some(b' ') => "正常",
                Some(b'-') => "未初始化",
                Some(b'+') => "已修改",
                Some(b'U') => "冲突",
                _ => return Err("无法解析 Submodule 状态".into()),
            };
            let (commit, remainder) = line[1..].split_once(' ').ok_or("Submodule 路径缺失")?;
            validate_hash(commit)?;
            let (path, detail) = if matches!(line.as_bytes()[0], b' ' | b'+') && remainder.ends_with(')') {
                remainder.rsplit_once(" (").map(|(path, detail)| (path, format!("({detail}"))).unwrap_or((remainder, String::new()))
            } else {
                (remainder, String::new())
            };
            validate_path(path)?;
            Ok(SubmoduleStatus { path: path.into(), commit: commit.into(), state: state.into(), detail })
        }).collect()
    }

    pub async fn update_submodules(&self, paths: Vec<String>) -> Result<(), String> {
        if paths.len() > 1000 {
            return Err("Submodule 路径过多".into());
        }
        for path in &paths {
            validate_path(path)?;
        }
        let modules = self.submodules().await?;
        if paths.iter().any(|path| !modules.iter().any(|module| module.path == *path)) {
            return Err("子模块列表已改变或所选路径无效，请重新读取".into());
        }
        let mut args = vec!["--literal-pathspecs", "submodule", "update", "--init", "--recursive", "--checkout", "--"];
        args.extend(paths.iter().map(String::as_str));
        self.bytes(&args).await?;
        Ok(())
    }

    pub async fn add_submodule(&self, url: &str, path: &str) -> Result<(), String> {
        let url = url.trim();
        let path = path.trim();
        if url.is_empty() || url.starts_with('-') || url.contains('\0') || url.contains('\n') {
            return Err("请输入有效的子模块仓库地址".into());
        }
        validate_path(path)?;
        self.bytes(&["submodule", "add", "--", url, path]).await?;
        Ok(())
    }

    pub async fn sync_submodules(&self) -> Result<(), String> {
        self.bytes(&["submodule", "sync", "--recursive"]).await?;
        Ok(())
    }

    pub async fn deinit_submodule(&self, path: &str, force: bool) -> Result<(), String> {
        validate_path(path)?;
        let modules = self.submodules().await?;
        if !modules.iter().any(|module| module.path == path) {
            return Err("未找到指定子模块，请先刷新子模块列表".into());
        }
        let mut args = vec!["submodule", "deinit"];
        if force {
            args.push("--force");
        }
        args.extend(["--", path]);
        self.bytes(&args).await?;
        Ok(())
    }

    pub async fn preview_clean(&self, include_ignored: bool) -> Result<Vec<CleanEntry>, String> {
        if !include_ignored {
            let untracked_raw = self.bytes(&["clean", "-fdn"]).await?;
            return Ok(parse_clean_entries(&untracked_raw)
                .into_iter()
                .map(|(path, directory)| CleanEntry {
                    path,
                    ignored: false,
                    directory,
                })
                .collect());
        }
        let (untracked_raw, all_raw) = tokio::try_join!(
            self.bytes(&["clean", "-fdn"]),
            self.bytes(&["clean", "-fdxn"]),
        )?;
        let untracked_set: std::collections::HashSet<String> = parse_clean_entries(&untracked_raw)
            .into_iter()
            .map(|(path, _)| path)
            .collect();
        Ok(parse_clean_entries(&all_raw)
            .into_iter()
            .map(|(path, directory)| {
                let ignored = !untracked_set.contains(&path);
                CleanEntry {
                    path,
                    ignored,
                    directory,
                }
            })
            .collect())
    }

    pub async fn execute_clean(&self, paths: Vec<String>) -> Result<usize, String> {
        if paths.is_empty() {
            return Ok(0);
        }
        if paths.len() > 2000 {
            return Err("单次清理条目过多，请分批处理".into());
        }
        let mut normalized = Vec::with_capacity(paths.len());
        let mut seen = std::collections::HashSet::with_capacity(paths.len());
        for raw_path in paths {
            let unified = if cfg!(windows) {
                raw_path.replace('\\', "/")
            } else {
                raw_path
            };
            let trimmed = unified.trim_end_matches('/').to_owned();
            validate_path(&trimmed)?;
            if seen.insert(trimmed.clone()) {
                normalized.push(trimmed);
            }
        }
        let root = self.root.clone();
        tokio::task::spawn_blocking(move || -> Result<usize, String> {
            let mut cleaned = 0usize;
            for trimmed in normalized {
                let rel = Path::new(&trimmed);
                let mut ancestor = root.clone();
                let mut components = rel.components().peekable();
                while let Some(comp) = components.next() {
                    if components.peek().is_none() {
                        break;
                    }
                    ancestor.push(comp);
                    if let Ok(anc_meta) = std::fs::symlink_metadata(&ancestor) {
                        if is_link_or_reparse(&anc_meta) {
                            return Err(format!("拒绝通过符号链接目录清理路径：{trimmed}"));
                        }
                    }
                }
                let target = root.join(rel);
                if let Some(parent) = target.parent() {
                    if parent.exists() {
                        let resolved_parent = parent
                            .canonicalize()
                            .map_err(|e| format!("无法校验清理目录 {trimmed}：{e}"))?;
                        if !resolved_parent.starts_with(&root) {
                            return Err(format!("拒绝清理仓库外路径：{trimmed}"));
                        }
                    }
                }
                let Ok(meta) = std::fs::symlink_metadata(&target) else {
                    continue;
                };
                if is_link_or_reparse(&meta) {
                    clear_readonly(&target, &meta);
                    unlink_link(&target, &meta)
                        .map_err(|e| format!("清理链接 {trimmed} 失败：{e}"))?;
                } else if meta.is_dir() {
                    if target == root {
                        return Err("拒绝清理仓库根目录".into());
                    }
                    if target.join(".git").exists() {
                        return Err(format!("拒绝直接清理嵌套 Git 仓库：{trimmed}"));
                    }
                    remove_clean_dir_recursive(&target)
                        .map_err(|e| format!("清理目录 {trimmed} 失败：{e}"))?;
                } else {
                    clear_readonly(&target, &meta);
                    std::fs::remove_file(&target)
                        .map_err(|e| format!("清理文件 {trimmed} 失败：{e}"))?;
                }
                cleaned += 1;
            }
            Ok(cleaned)
        })
        .await
        .map_err(|e| format!("清理任务执行失败：{e}"))?
    }

    pub async fn remote_prune(&self, remote: &str) -> Result<String, String> {
        let remote = remote.trim();
        if remote.is_empty()
            || remote.starts_with('-')
            || remote.contains('/')
            || remote.contains('\\')
            || remote.contains('\0')
            || remote.contains(char::is_whitespace)
        {
            return Err("远端名称无效".into());
        }
        let out = self.bytes(&["remote", "prune", "--", remote]).await?;
        let text = String::from_utf8_lossy(&out).trim().to_owned();
        Ok(if text.is_empty() {
            format!("远端 {remote} 无失效跟踪分支")
        } else {
            text
        })
    }

    pub async fn run_gc(&self, aggressive: bool) -> Result<String, String> {
        let args: &[&str] = if aggressive {
            &["gc", "--aggressive", "--prune=now"]
        } else {
            &["gc"]
        };
        let out = self.execute(args, None).await?.checked()?;
        let text = String::from_utf8_lossy(&out).trim().to_owned();
        Ok(if text.is_empty() {
            "仓库压缩维护完成".into()
        } else {
            text
        })
    }

    pub async fn lfs_status(&self) -> Result<LfsStatus, String> {
        let git_dir = self.git_dir().await?.clone();
        let root = self.root.clone();
        let (version_out, tracked_res) = tokio::join!(
            self.execute(&["lfs", "version"], None),
            tokio::task::spawn_blocking(move || {
                let mut combined = Vec::new();
                for attr_path in [root.join(".gitattributes"), git_dir.join("info/attributes")] {
                    if let Ok(meta) = std::fs::metadata(&attr_path) {
                        if meta.is_file() && meta.len() <= MAX_FILE as u64 {
                            if let Ok(content) = std::fs::read_to_string(&attr_path) {
                                combined.push(content);
                            }
                        }
                    }
                }
                parse_lfs_tracked_patterns(&combined)
            }),
        );
        let (available, version) = match version_out.ok() {
            Some(out) if out.code == 0 => (
                true,
                String::from_utf8_lossy(&out.stdout).trim().to_owned(),
            ),
            _ => (false, String::new()),
        };
        let tracked_patterns = tracked_res.unwrap_or_default();
        let files = if available {
            self.execute(&["lfs", "ls-files", "-n"], None)
                .await
                .ok()
                .filter(|out| out.code == 0)
                .map(|out| {
                    String::from_utf8_lossy(&out.stdout)
                        .lines()
                        .map(str::trim)
                        .filter(|line| !line.is_empty())
                        .take(500)
                        .map(str::to_owned)
                        .collect()
                })
                .unwrap_or_default()
        } else {
            Vec::new()
        };
        Ok(LfsStatus {
            available,
            version,
            tracked_patterns,
            files,
        })
    }

    pub async fn lfs_action(&self, action: &str) -> Result<String, String> {
        let args: &[&str] = match action {
            "pull" => &["lfs", "pull"],
            "fetch" => &["lfs", "fetch"],
            "prune" => &["lfs", "prune"],
            _ => return Err("不支持的 Git LFS 操作".into()),
        };
        let out = self.execute(args, None).await?.checked()?;
        let text = String::from_utf8_lossy(&out).trim().to_owned();
        Ok(if text.is_empty() {
            format!("git lfs {action} 已完成")
        } else {
            text
        })
    }

    pub async fn bisect_status(&self) -> Result<BisectStatus, String> {
        let git_dir = self.git_dir().await?;
        let start = std::fs::read_to_string(git_dir.join("BISECT_START"))
            .ok()
            .map(|value| value.trim().to_owned())
            .filter(|value| !value.is_empty());
        let active = start.is_some() || git_dir.join("BISECT_HEAD").exists();
        let current = if active { self.head().await? } else { None };
        let log = if active {
            self.execute(&["bisect", "log"], None)
                .await
                .ok()
                .filter(|output| output.code == 0)
                .map(|output| {
                    String::from_utf8_lossy(&output.stdout)
                        .lines()
                        .map(str::trim)
                        .filter(|line| !line.is_empty())
                        .map(str::to_owned)
                        .take(40)
                        .collect()
                })
                .unwrap_or_default()
        } else {
            Vec::new()
        };
        Ok(BisectStatus {
            active,
            start,
            current,
            log,
        })
    }

    pub async fn bisect_start(&self, bad: &str, good: &str) -> Result<(), String> {
        validate_hash(bad)?;
        validate_hash(good)?;
        if bad == good {
            return Err("Bad and good commits must differ.".into());
        }
        let (repository, changes) = self.worktree_status().await?;
        if repository.operation != "none" || !changes.is_empty() {
            return Err("Commit or clear local changes before starting Bisect.".into());
        }
        if self.bisect_status().await?.active {
            return Err("Bisect is already active.".into());
        }
        self.bytes(&["bisect", "start", bad, good]).await?;
        Ok(())
    }

    pub async fn bisect_step(&self, action: &str) -> Result<(), String> {
        if !matches!(action, "good" | "bad" | "skip") {
            return Err("Invalid Bisect result.".into());
        }
        if !self.bisect_status().await?.active {
            return Err("Bisect is not active.".into());
        }
        self.bytes(&["bisect", action]).await?;
        Ok(())
    }

    pub async fn bisect_reset(&self) -> Result<(), String> {
        if self.bisect_status().await?.active {
            self.bytes(&["bisect", "reset"]).await?;
        }
        Ok(())
    }

    pub async fn workspace_summary(&self) -> Result<crate::workspace::RepositorySummary, String> {
        let status_bytes = self
            .bytes(&[
                "status",
                "--porcelain=v2",
                "--branch",
                "-z",
                "--untracked-files=all",
            ])
            .await?;
        let (_head, branch, changes) = parse_status_v2(&status_bytes)?;
        let unique = |predicate: fn(&Change) -> bool| {
            changes
                .iter()
                .filter(|change| predicate(change))
                .map(|change| &change.path)
                .collect::<std::collections::HashSet<_>>()
                .len()
        };
        Ok(crate::workspace::RepositorySummary {
            root: self.root_string(),
            branch,
            changed_files: unique(|_| true),
            staged_files: unique(|change| {
                change.index != ' ' && change.index != '?' && !change.conflict
            }),
            conflicts: unique(|change| change.conflict),
        })
    }

    pub async fn diagnostics(&self) -> Result<Diagnostics, String> {
        let (
            status,
            git_dir,
            git_version,
            remotes_text,
            worktrees_text,
            autocrlf,
            commit_gpgsign,
            lfs,
        ) = tokio::try_join!(
            self.status(),
            self.git_dir(),
            async { self.text(&["--version"]).await },
            async { self.text(&["remote"]).await },
            async { self.text(&["worktree", "list", "--porcelain"]).await },
            async { self.execute(&["config", "--get", "core.autocrlf"], None).await },
            async { self.execute(&["config", "--get", "commit.gpgsign"], None).await },
            async { Ok(self.execute(&["lfs", "version"], None).await.ok()) },
        )?;
        let git_dir = git_dir.to_string_lossy().into_owned();
        let git_version = git_version.trim().to_owned();
        let remote_names = remotes_text
            .lines()
            .map(str::trim)
            .filter(|name| !name.is_empty())
            .map(str::to_owned)
            .collect();
        let worktree_count = worktrees_text
            .lines()
            .filter(|line| line.starts_with("worktree "))
            .count();
        let lfs_available = lfs.as_ref().is_some_and(|output| output.code == 0);
        let lfs_files = if lfs_available {
            self.execute(&["lfs", "ls-files", "-n"], None)
                .await
                .ok()
                .filter(|output| output.code == 0)
                .map(|output| {
                    String::from_utf8_lossy(&output.stdout)
                        .lines()
                        .filter(|line| !line.trim().is_empty())
                        .count()
                })
                .unwrap_or(0)
        } else {
            0
        };
        Ok(Diagnostics {
            git_version,
            root: self.root_string(),
            git_dir,
            branch: status.repository.branch,
            head: status.repository.head,
            operation: status.repository.operation,
            changed_files: status.changes.len(),
            staged_files: status
                .changes
                .iter()
                .filter(|change| change.index != ' ' && change.index != '?' && !change.conflict)
                .count(),
            unstaged_files: status
                .changes
                .iter()
                .filter(|change| change.work_tree != ' ')
                .count(),
            remote_names,
            worktree_count,
            autocrlf: if autocrlf.code == 0 {
                String::from_utf8_lossy(&autocrlf.stdout).trim().to_owned()
            } else {
                "未设置".into()
            },
            commit_gpgsign: if commit_gpgsign.code == 0 {
                String::from_utf8_lossy(&commit_gpgsign.stdout)
                    .trim()
                    .to_owned()
            } else {
                "未设置".into()
            },
            lfs_available,
            lfs_files,
        })
    }

    fn operation_state(dir: &Path) -> &'static str {
        if dir.join("rebase-merge").exists() || dir.join("rebase-apply").exists() {
            "rebase"
        } else if dir.join("MERGE_HEAD").exists() {
            "merge"
        } else if dir.join("CHERRY_PICK_HEAD").exists() {
            "cherry-pick"
        } else if dir.join("REVERT_HEAD").exists() {
            "revert"
        } else {
            "none"
        }
    }

    pub async fn repository(&self) -> Result<Repository, String> {
        let (head, branch, git_dir) = tokio::try_join!(
            self.head(),
            async { self.execute(&["symbolic-ref", "--quiet", "--short", "HEAD"], None).await },
            self.git_dir(),
        )?;
        let branch =
            (branch.code == 0).then(|| String::from_utf8_lossy(&branch.stdout).trim().to_owned());
        let operation = Self::operation_state(git_dir);
        Ok(Repository {
            root: self.root_string(),
            name: self
                .root
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .into_owned(),
            head,
            branch,
            operation: operation.into(),
        })
    }

    pub(crate) async fn worktree_status(&self) -> Result<(Repository, Vec<Change>), String> {
        let (git_dir, status_bytes) = tokio::try_join!(self.git_dir(), async {
            self.bytes(&[
                "status",
                "--porcelain=v2",
                "--branch",
                "-z",
                "--untracked-files=all",
            ])
            .await
        })?;
        let (head, branch, changes) = parse_status_v2(&status_bytes)?;
        let repository = Repository {
            root: self.root_string(),
            name: self
                .root
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .into_owned(),
            head,
            branch,
            operation: Self::operation_state(git_dir).into(),
        };
        Ok((repository, changes))
    }

    pub async fn status(&self) -> Result<Status, String> {
        let ((repository, changes), branch_data, stash_data, tag_data, remote_data) =
            tokio::try_join!(
                self.worktree_status(),
                async {
                    self.text(&[
                        "for-each-ref",
                        "--format=%(refname)%00%(objectname)%00%(HEAD)%00%(upstream:short)%00%(upstream:track,nobracket)%00%(symref)",
                        "refs/heads",
                        "refs/remotes",
                    ])
                    .await
                },
                async { self.text(&["stash", "list", "-z", "--format=%gd%x00%H%x00%gs"]).await },
                async {
                    self.text(&[
                        "for-each-ref",
                        "--sort=-creatordate",
                        "--format=%(refname:strip=2)%00%(objectname)%00%(subject)",
                        "refs/tags",
                    ])
                    .await
                },
                async { self.text(&["remote", "-v"]).await },
            )?;
        let branches = branch_data
            .lines()
            .filter_map(|line| {
                let parts: Vec<_> = line.split('\0').collect();
                if parts.len() != 6 || !parts[5].is_empty() {
                    return None;
                }
                let remote = parts[0].starts_with("refs/remotes/");
                let (ahead, behind) = parse_tracking(parts[4]);
                let prefix = if remote {
                    "refs/remotes/"
                } else {
                    "refs/heads/"
                };
                Some(Branch {
                    name: parts[0].strip_prefix(prefix).unwrap_or(parts[0]).into(),
                    full: parts[0].into(),
                    hash: parts[1].into(),
                    current: parts[2] == "*",
                    remote,
                    upstream: parts[3].into(),
                    ahead,
                    behind,
                })
            })
            .collect();
        let parts: Vec<_> = stash_data.split_terminator('\0').collect();
        let stashes = parts
            .as_chunks::<3>()
            .0
            .iter()
            .map(|p| Stash {
                reference: p[0].into(),
                hash: p[1].into(),
                message: p[2].into(),
            })
            .collect();
        let tags = tag_data
            .lines()
            .filter_map(|line| {
                let fields: Vec<_> = line.splitn(3, '\0').collect();
                (fields.len() == 3).then(|| TagSummary {
                    name: fields[0].into(),
                    hash: fields[1].into(),
                    subject: fields[2].into(),
                })
            })
            .collect();
        let mut remotes: Vec<RemoteSummary> = Vec::new();
        for line in remote_data.lines() {
            let Some((name, rest)) = line.split_once('\t') else {
                continue;
            };
            let url = rest
                .strip_suffix(" (fetch)")
                .or_else(|| rest.strip_suffix(" (push)"))
                .unwrap_or(rest)
                .trim();
            if !remotes.iter().any(|r| r.name == name) {
                remotes.push(RemoteSummary {
                    name: name.into(),
                    url: url.into(),
                });
            }
        }
        Ok(Status {
            repository,
            changes,
            branches,
            stashes,
            tags,
            remotes,
        })
    }

    pub async fn details(&self, revision: &str) -> Result<CommitDetails, String> {
        validate_hash(revision)?;
        let format = format!("--format={LOG_FORMAT}%b%x00%G?%x00%GS%x00");
        let (bytes, changes) = tokio::try_join!(
            async { self.bytes(&["show", "--no-patch", &format, revision, "--"]).await },
            async {
                self.bytes(&[
                    "diff-tree",
                    "--root",
                    "--no-commit-id",
                    "-r",
                    "-m",
                    "--first-parent",
                    "--name-status",
                    "-z",
                    "-M",
                    revision,
                    "--",
                ])
                .await
            },
        )?;
        let data = std::str::from_utf8(&bytes).map_err(|_| "Commit message is not UTF-8")?;
        let fields: Vec<_> = data.split('\0').collect();
        let commit = parse_commit(&fields)?;
        let body = fields.get(7).unwrap_or(&"").to_string();
        let signature_status = fields.get(8).unwrap_or(&"").trim().to_string();
        let signature_signer = fields.get(9).unwrap_or(&"").trim().to_string();
        Ok(CommitDetails {
            commit,
            body,
            changes: parse_name_status(&changes)?,
            signature_status,
            signature_signer,
        })
    }

    pub async fn diff(&self, request: DiffRequest) -> Result<FileDiff, String> {
        self.diff_with_options(request, false).await
    }

    pub async fn diff_with_options(
        &self,
        request: DiffRequest,
        allow_large: bool,
    ) -> Result<FileDiff, String> {
        use content::{FileSnapshot, SnapshotState};
        validate_path(&request.path)?;
        let old_path = request.old_path.as_deref().unwrap_or(&request.path);
        validate_path(old_path)?;
        if request.area.is_some()
            && (request.revision.is_some() || request.before_revision.is_some())
        {
            return Err("历史文件比较不使用暂存区范围".into());
        }
        let preferred = request.encoding.as_deref();
        let image_mime = image_mime_for_path(&request.path);
        let mut before_image_source: Option<(Option<String>, String, bool)> = None;
        let mut after_image_source: Option<(Option<String>, String, bool)> = None;
        let (before, after) = if let Some(before_revision) = request.before_revision {
            validate_hash(&before_revision)?;
            if let Some(revision) = &request.revision {
                validate_hash(revision)?;
            }
            if image_mime.is_some() {
                before_image_source = Some((Some(before_revision.clone()), old_path.to_owned(), false));
                after_image_source = Some((request.revision.clone(), request.path.clone(), false));
            }
            tokio::try_join!(
                self.blob_snapshot_with_encoding(Some(&before_revision), old_path, allow_large, preferred),
                async {
                    if let Some(revision) = &request.revision {
                        self.blob_snapshot_with_encoding(Some(revision), &request.path, allow_large, preferred)
                            .await
                    } else {
                        self.worktree_snapshot_with_encoding(&request.path, allow_large, preferred).await
                    }
                },
            )?
        } else if let Some(revision) = request.revision {
            validate_hash(&revision)?;
            let ancestry = self
                .text(&["rev-list", "--parents", "--max-count=1", &revision, "--"])
                .await?;
            let mut hashes = ancestry.split_whitespace();
            validate_hash(hashes.next().ok_or("Select a commit to view its diff.")?)?;
            let parent = hashes.next();
            if let Some(parent) = parent {
                validate_hash(parent)?;
            }
            if image_mime.is_some() {
                before_image_source = parent.map(|p| (Some(p.to_owned()), old_path.to_owned(), false));
                after_image_source = Some((Some(revision.clone()), request.path.clone(), false));
            }
            tokio::try_join!(
                async {
                    if let Some(parent) = parent {
                        self.blob_snapshot_with_encoding(Some(parent), old_path, allow_large, preferred).await
                    } else {
                        Ok(FileSnapshot::new(old_path, None, SnapshotState::Missing, &[]))
                    }
                },
                self.blob_snapshot_with_encoding(Some(&revision), &request.path, allow_large, preferred),
            )?
        } else {
            let head_commit = if !matches!(request.area, Some(DiffArea::Unstaged)) {
                self.head().await?
            } else {
                None
            };
            if image_mime.is_some() {
                before_image_source = if matches!(request.area, Some(DiffArea::Unstaged)) {
                    Some((None, request.path.clone(), true))
                } else {
                    head_commit.clone().map(|h| (Some(h), old_path.to_owned(), false))
                };
                after_image_source = if matches!(request.area, Some(DiffArea::Staged)) {
                    Some((None, request.path.clone(), true))
                } else {
                    Some((None, request.path.clone(), false))
                };
            }
            let head_ref = head_commit.as_deref();
            tokio::try_join!(
                async {
                    if matches!(request.area, Some(DiffArea::Unstaged)) {
                        let indexed = self.index_snapshot_with_encoding(&request.path, allow_large, preferred).await?;
                        if indexed.state == SnapshotState::Missing && old_path != request.path {
                            self.index_snapshot_with_encoding(old_path, allow_large, preferred).await
                        } else {
                            Ok(indexed)
                        }
                    } else if let Some(head) = head_ref {
                        self.blob_snapshot_with_encoding(Some(head), old_path, allow_large, preferred).await
                    } else {
                        Ok(FileSnapshot::new(old_path, None, SnapshotState::Missing, &[]))
                    }
                },
                async {
                    if matches!(request.area, Some(DiffArea::Staged)) {
                        self.index_snapshot_with_encoding(&request.path, allow_large, preferred).await
                    } else {
                        self.worktree_snapshot_with_encoding(&request.path, allow_large, preferred).await
                    }
                },
            )?
        };
        if before.state == SnapshotState::Encoding || after.state == SnapshotState::Encoding {
            return Err("无法识别此文件的字符编码，请在上方手动切换编码或使用外部编辑器查看。".into());
        }
        let binary = [&before, &after]
            .iter()
            .any(|file| matches!(file.state, SnapshotState::Binary | SnapshotState::Submodule));
        let too_large = !binary
            && [&before, &after]
                .iter()
                .any(|file| file.state == SnapshotState::TooLarge);
        let can_load = too_large
            && [&before, &after]
                .iter()
                .filter(|file| file.state == SnapshotState::TooLarge)
                .all(|file| file.can_load);
        let large = before.large || after.large;
        let reason = if can_load {
            "文件超过自动加载阈值，可按需加载大文件"
        } else {
            "文件超过 10 MiB 或 200,000 行，请使用外部工具处理"
        }
        .into();
        let image = if let Some(mime) = image_mime {
            let skip_before = matches!(before.state, SnapshotState::Missing | SnapshotState::Submodule);
            let skip_after = matches!(after.state, SnapshotState::Missing | SnapshotState::Submodule);
            let (before_raw, after_raw) = tokio::join!(
                async {
                    if skip_before {
                        return None;
                    }
                    match before_image_source {
                        Some((rev, path, is_index)) => self.read_raw_image_bytes(rev.as_deref(), &path, is_index).await,
                        None => None,
                    }
                },
                async {
                    if skip_after {
                        return None;
                    }
                    match after_image_source {
                        Some((rev, path, is_index)) => self.read_raw_image_bytes(rev.as_deref(), &path, is_index).await,
                        None => None,
                    }
                },
            );
            if before_raw.is_some() || after_raw.is_some() {
                use base64::Engine as _;
                let before_bytes = before_raw.as_ref().map_or(0, Vec::len);
                let after_bytes = after_raw.as_ref().map_or(0, Vec::len);
                Some(ImageDiff {
                    mime: mime.into(),
                    before_data_url: before_raw
                        .map(|b| format!("data:{mime};base64,{}", base64::engine::general_purpose::STANDARD.encode(b))),
                    after_data_url: after_raw
                        .map(|b| format!("data:{mime};base64,{}", base64::engine::general_purpose::STANDARD.encode(b))),
                    before_bytes,
                    after_bytes,
                })
            } else {
                None
            }
        } else {
            None
        };
        Ok(FileDiff {
            before: if binary || too_large {
                String::new()
            } else {
                before.text
            },
            after: if binary || too_large {
                String::new()
            } else {
                after.text
            },
            before_encoding: before.encoding,
            after_encoding: after.encoding,
            binary,
            too_large,
            can_load,
            large,
            reason,
            image,
        })
    }

    pub(crate) async fn read_raw_image_bytes(
        &self,
        revision: Option<&str>,
        path: &str,
        from_index: bool,
    ) -> Option<Vec<u8>> {
        use std::io::Read;
        const MAX_IMAGE_DIFF: usize = 5 * 1024 * 1024;
        validate_path(path).ok()?;
        if let Some(rev) = revision {
            validate_hash(rev).ok()?;
            let spec = format!("{rev}:{path}");
            let out = self.execute(&["cat-file", "blob", &spec], None).await.ok()?;
            if out.code == 0 && !out.stdout.is_empty() && out.stdout.len() <= MAX_IMAGE_DIFF {
                return Some(out.stdout);
            }
            return None;
        }
        if from_index {
            let spec = format!(":{path}");
            let out = self.execute(&["cat-file", "blob", &spec], None).await.ok()?;
            if out.code == 0 && !out.stdout.is_empty() && out.stdout.len() <= MAX_IMAGE_DIFF {
                return Some(out.stdout);
            }
            return None;
        }
        let target = discard::checked_path(&self.root, path).ok()?;
        let root = self.root.clone();
        tokio::task::spawn_blocking(move || {
            let meta = std::fs::symlink_metadata(&target).ok()?;
            if is_link_or_reparse(&meta)
                || !meta.file_type().is_file()
                || meta.len() == 0
                || meta.len() as usize > MAX_IMAGE_DIFF
            {
                return None;
            }
            let resolved = target.canonicalize().ok()?;
            if !resolved.starts_with(&root) {
                return None;
            }
            let mut bytes = Vec::with_capacity(meta.len() as usize);
            std::fs::File::open(&resolved)
                .ok()?
                .take(MAX_IMAGE_DIFF as u64 + 1)
                .read_to_end(&mut bytes)
                .ok()?;
            (!bytes.is_empty() && bytes.len() <= MAX_IMAGE_DIFF).then_some(bytes)
        })
        .await
        .ok()
        .flatten()
    }

    #[cfg(test)]
    pub async fn save_worktree_file(
        &self,
        path: &str,
        content: &str,
        expected: &str,
    ) -> Result<(), String> {
        self.save_worktree_file_with_encoding(path, content, expected, None)
            .await
    }

    pub async fn save_worktree_file_with_encoding(
        &self,
        path: &str,
        content: &str,
        expected: &str,
        target_encoding: Option<&str>,
    ) -> Result<(), String> {
        use content::SnapshotState;
        if content.len() > content::MAX_LARGE_FILE {
            return Err("文件超过编辑大小限制".into());
        }
        let file_path = discard::checked_path(&self.root, path)?;
        match std::fs::symlink_metadata(&file_path) {
            Ok(metadata) if metadata.file_type().is_symlink() => {
                return Err("符号链接请使用外部工具修改".into());
            }
            Ok(metadata) if !metadata.is_file() => {
                return Err("只能编辑工作区普通文件".into());
            }
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.to_string()),
        }
        let requested = target_encoding
            .map(str::trim)
            .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("auto"));
        let current = match self.worktree_snapshot_with_encoding(path, true, None).await? {
            snapshot if snapshot.state == SnapshotState::Encoding && requested.is_some() => {
                self.worktree_snapshot_with_encoding(path, true, requested).await?
            }
            snapshot => snapshot,
        };
        let current_normalized = match current.state {
            SnapshotState::Text => current.text.replace("\r\n", "\n"),
            SnapshotState::Missing if expected.is_empty() => String::new(),
            SnapshotState::Missing => {
                return Err("工作区文件已被删除，请刷新后再试".into());
            }
            _ => return Err("此文件不是可编辑的文本文件".into()),
        };
        if current_normalized != expected.replace("\r\n", "\n") {
            return Err("工作区文件已在外部改变，请刷新后再编辑".into());
        }
        let _ = self.local_history_capture(path, "Diff 轻量编辑前备份").await;
        let use_crlf = current.text.contains("\r\n")
            || (!current.text.contains('\n') && expected.contains("\r\n"));
        let normalized = content.replace("\r\n", "\n");
        let output = if use_crlf {
            normalized.replace('\n', "\r\n")
        } else {
            normalized
        };
        let write_encoding = requested
            .unwrap_or(if current.state == SnapshotState::Missing {
                encoding::DEFAULT_ENCODING
            } else {
                &current.encoding
            })
            .to_owned();
        tokio::task::spawn_blocking(move || -> Result<(), String> {
            let encoded = encoding::encode_text(&output, &write_encoding)?;
            if encoded.len() > content::MAX_LARGE_FILE {
                return Err("文件超过编辑大小限制".into());
            }
            if let Some(parent) = file_path.parent() {
                std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            }
            merge::atomic_write(&file_path, &encoded, None)
        })
        .await
        .map_err(|_| "写入文件失败")??;
        let _ = self.local_history_capture(path, "Diff 轻量编辑保存").await;
        Ok(())
    }

    pub fn resolve_worktree_file(&self, path: &str) -> Result<PathBuf, String> {
        let file_path = discard::checked_path(&self.root, path)?;
        let metadata = std::fs::symlink_metadata(&file_path)
            .map_err(|_| "该文件在当前工作区中不存在，无法在外部编辑器中打开".to_string())?;
        if metadata.file_type().is_symlink() || !metadata.is_file() {
            return Err("只能打开工作区中的普通文件".into());
        }
        Ok(file_path)
    }

    pub fn resolve_reveal_path(&self, path: &str) -> Result<PathBuf, String> {
        let file_path = discard::checked_path(&self.root, path)?;
        if file_path.exists() {
            return Ok(file_path);
        }
        let mut current = file_path.parent();
        while let Some(dir) = current {
            if dir.starts_with(&self.root) && dir.exists() {
                return Ok(dir.to_path_buf());
            }
            if dir == self.root {
                break;
            }
            current = dir.parent();
        }
        Ok(self.root.clone())
    }

    pub async fn stage(&self, paths: Vec<String>, unstage: bool) -> Result<(), String> {
        if paths.is_empty() || paths.len() > 10_000 {
            return Err("Select between 1 and 10,000 files.".into());
        }
        let mut paths = paths;
        let head = if unstage {
            let (repository, changes) = self.worktree_status().await?;
            let path_set: std::collections::HashSet<&str> =
                paths.iter().map(String::as_str).collect();
            let mut extra = Vec::new();
            for change in changes {
                if path_set.contains(change.path.as_str()) {
                    if let Some(old_path) = change.old_path {
                        extra.push(old_path);
                    }
                }
            }
            paths.extend(extra);
            paths.sort_unstable();
            paths.dedup();
            repository.head
        } else {
            None
        };
        if paths.len() > 10_000 {
            return Err("Select between 1 and 10,000 files.".into());
        }
        for path in &paths {
            validate_path(path)?;
        }
        if !unstage {
            let mut inspect = vec!["--literal-pathspecs", "ls-files", "--others", "--exclude-standard", "-z", "--"];
            inspect.extend(paths.iter().map(String::as_str));
            let untracked = self.text(&inspect).await?;
            for path in untracked.split('\0').filter(|path| path.ends_with('/')) {
                if self.root.join(path).join(".git").exists() {
                    return Err(format!("{path} 是独立子仓库，请先在工作区中选择该仓库，再暂存和提交。"));
                }
            }
        }
        let mut args = if !unstage {
            vec!["--literal-pathspecs", "add", "-A", "--"]
        } else if head.is_some() {
            vec!["--literal-pathspecs", "reset", "--quiet", "HEAD", "--"]
        } else {
            vec![
                "--literal-pathspecs",
                "rm",
                "--cached",
                "--force",
                "--ignore-unmatch",
                "-r",
                "--",
            ]
        };
        args.extend(paths.iter().map(String::as_str));
        self.bytes(&args).await?;
        Ok(())
    }

    #[cfg(test)]
    pub async fn commit(&self, message: &str) -> Result<String, String> {
        self.commit_with_options(message, false, false, false, false).await
    }

    pub async fn commit_with_options(
        &self,
        message: &str,
        no_verify: bool,
        signoff: bool,
        gpg_sign: bool,
        amend: bool,
    ) -> Result<String, String> {
        if message.trim().is_empty() || message.len() > MAX_FILE {
            return Err("Enter a commit message of at most 1 MiB.".into());
        }
        if amend {
            if self.head().await?.is_none() {
                return Err("当前仓库尚无提交，无法 Amend。".into());
            }
        } else {
            let staged = self
                .execute(&["diff", "--cached", "--quiet", "--exit-code"], None)
                .await?;
            if staged.code == 0 {
                return Err("Stage changes before committing.".into());
            }
            if staged.code != 1 {
                staged.checked()?;
            }
        }
        let mut args = vec!["commit", "-F", "-"];
        if amend {
            args.push("--amend");
        }
        if no_verify {
            args.push("--no-verify");
        }
        if signoff {
            args.push("--signoff");
        }
        if gpg_sign {
            args.push("-S");
        }
        let result = self
            .execute(&args, Some(message.as_bytes()))
            .await?
            .checked()?;
        Ok(String::from_utf8_lossy(&result).trim().into())
    }

    pub async fn read_commit_template(&self) -> Result<String, String> {
        use std::io::Read;
        const MAX_TEMPLATE: usize = 64 * 1024;
        let out = self
            .execute(&["config", "--path", "--null", "--get", "commit.template"], None)
            .await?;
        if out.code != 0 {
            return Ok(String::new());
        }
        let raw_bytes = out.stdout.strip_suffix(b"\0").unwrap_or(&out.stdout);
        let raw_path = String::from_utf8_lossy(raw_bytes)
            .trim_matches(['\r', '\n'])
            .to_owned();
        if raw_path.trim().is_empty() {
            return Ok(String::new());
        }
        let path = PathBuf::from(&raw_path);
        let resolved = if path.is_absolute() {
            path
        } else {
            self.root.join(path)
        };
        tokio::task::spawn_blocking(move || {
            let Ok(meta) = std::fs::metadata(&resolved) else {
                return Ok(String::new());
            };
            if !meta.is_file() || meta.len() > MAX_TEMPLATE as u64 {
                return Ok(String::new());
            }
            let mut bytes = Vec::with_capacity(meta.len() as usize);
            let Ok(mut file) = std::fs::File::open(&resolved) else {
                return Ok(String::new());
            };
            if file
                .by_ref()
                .take(MAX_TEMPLATE as u64 + 1)
                .read_to_end(&mut bytes)
                .is_err()
                || bytes.len() > MAX_TEMPLATE
                || bytes.contains(&0) && !encoding::has_utf16_bom(&bytes)
            {
                return Ok(String::new());
            }
            let decoded = match encoding::decode_text(&bytes, None) {
                Ok(decoded) => decoded.text,
                Err(_) => return Ok(String::new()),
            };
            Ok(decoded.replace("\r\n", "\n"))
        })
        .await
        .map_err(|e| format!("读取提交模板失败：{e}"))?
    }

    pub async fn last_commit_message(&self) -> Result<String, String> {
        if self.head().await?.is_none() {
            return Ok(String::new());
        }
        let out = self
            .execute(&["log", "-1", "--format=%B", "HEAD"], None)
            .await?
            .checked()?;
        Ok(String::from_utf8_lossy(&out).trim_end().to_owned())
    }

    pub async fn undo_last_commit(&self) -> Result<String, String> {
        let (repo, git_dir) = tokio::try_join!(self.repository(), self.git_dir())?;
        if repo.operation != "none" {
            return Err("当前仓库正处于合并或变基等操作中，无法撤销上次提交".into());
        }
        if git_dir.join("BISECT_START").exists() || git_dir.join("BISECT_HEAD").exists() {
            return Err("当前仓库正处于 Bisect 二分定位中，请先重置 Bisect 再撤销提交".into());
        }
        let Some(head) = repo.head else {
            return Err("当前仓库尚无提交可撤销".into());
        };
        let ancestry = self
            .text(&["rev-list", "--parents", "--max-count=1", &head, "--"])
            .await?;
        let parents: Vec<_> = ancestry.split_whitespace().skip(1).collect();
        if parents.is_empty() {
            let Some(branch) = repo.branch else {
                return Err("当前处于分离头指针（Detached HEAD）且为根提交，无法撤销上次提交".into());
            };
            self.bytes(&["update-ref", "-d", &format!("refs/heads/{branch}"), &head])
                .await?;
        } else {
            self.bytes(&["reset", "--soft", parents[0]]).await?;
        }
        Ok(head)
    }

    async fn read_config_scope(&self, scope: &str) -> GitConfigValues {
        let flag = if scope == "global" { "--global" } else { "--local" };
        let output = self
            .execute(&["config", flag, "--list", "-z"], None)
            .await
            .ok()
            .filter(|o| o.code == 0)
            .map(|o| String::from_utf8_lossy(&o.stdout).into_owned())
            .unwrap_or_default();
        let mut values = GitConfigValues::default();
        for entry in output.split_terminator('\0') {
            let Some((key, val)) = entry.split_once('\n') else {
                continue;
            };
            match key {
                "user.name" => values.user_name = val.to_owned(),
                "user.email" => values.user_email = val.to_owned(),
                "core.autocrlf" => values.autocrlf = val.to_owned(),
                "pull.rebase" => values.pull_rebase = val.to_owned(),
                _ => {}
            }
        }
        values
    }

    pub async fn read_git_config(&self) -> Result<GitConfigSummary, String> {
        let (local, global) = tokio::join!(
            self.read_config_scope("local"),
            self.read_config_scope("global"),
        );
        Ok(GitConfigSummary { local, global })
    }

    pub async fn update_git_config(
        &self,
        scope: &str,
        key: &str,
        value: &str,
    ) -> Result<(), String> {
        let flag = match scope {
            "local" => "--local",
            "global" => "--global",
            _ => return Err("无效的配置作用域".into()),
        };
        if !matches!(
            key,
            "user.name" | "user.email" | "core.autocrlf" | "pull.rebase"
        ) {
            return Err("不支持修改该配置项".into());
        }
        let trimmed = value.trim();
        if trimmed.len() > 1024 {
            return Err("配置值过长".into());
        }
        if trimmed.is_empty() {
            let output = self
                .execute(&["config", flag, "--unset-all", key], None)
                .await?;
            if output.code != 0 && output.code != 5 {
                output.checked()?;
            }
        } else {
            self.bytes(&["config", flag, key, trimmed]).await?;
        }
        Ok(())
    }

    pub async fn restore_file_from_revision(
        &self,
        revision: &str,
        path: &str,
    ) -> Result<(), String> {
        validate_hash(revision)?;
        validate_path(path)?;
        let _ = self.local_history_capture(path, "恢复历史版本前备份").await;
        self.bytes(&["--literal-pathspecs", "checkout", revision, "--", path])
            .await?;
        Ok(())
    }

    pub async fn generate_commit_message(&self) -> Result<String, String> {
        let result = self
            .execute(&["diff", "--cached", "--name-status"], None)
            .await?
            .checked()?;
        let lines = String::from_utf8_lossy(&result)
            .lines()
            .filter_map(|line| line.split_once('\t'))
            .map(|(status, path)| (status.chars().next().unwrap_or('M'), path.to_owned()))
            .collect::<Vec<_>>();
        if lines.is_empty() {
            return Err("请先暂存需要提交的文件。".into());
        }
        let added = lines.iter().filter(|(status, _)| *status == 'A').count();
        let deleted = lines.iter().filter(|(status, _)| *status == 'D').count();
        let modified = lines.len().saturating_sub(added + deleted);
        let scope = lines
            .iter()
            .map(|(_, path)| path.split('/').next().unwrap_or(path))
            .take(3)
            .collect::<Vec<_>>();
        let scope = scope.join(", ");
        let action = if added > 0 && modified == 0 && deleted == 0 {
            "新增"
        } else if deleted > 0 && added == 0 && modified == 0 {
            "删除"
        } else if modified > 0 && added == 0 && deleted == 0 {
            "更新"
        } else {
            "调整"
        };
        let detail = if lines.len() == 1 {
            lines[0].1.clone()
        } else if scope.is_empty() {
            format!("{} 个文件", lines.len())
        } else {
            format!("{} 等 {} 个文件", scope, lines.len())
        };
        Ok(format!("{}{}", action, detail))
    }

    pub async fn create_patch(&self, revision: &str) -> Result<String, String> {
        validate_hash(revision)?;
        let output = self
            .execute(&["format-patch", "-1", "--stdout", "--binary", "--full-index", revision], None)
            .await?
            .checked()?;
        String::from_utf8(output).map_err(|_| "Patch 不是 UTF-8 文本".into())
    }

    pub async fn write_patch_file(&self, revision: &str, destination: &str) -> Result<(), String> {
        validate_hash(revision)?;
        let destination = Path::new(destination);
        if destination.as_os_str().is_empty() || destination.file_name().is_none() {
            return Err("Patch 保存路径无效".into());
        }
        let output = self
            .execute(&["format-patch", "-1", "--stdout", "--binary", "--full-index", revision], None)
            .await?
            .checked()?;
        std::fs::write(destination, output).map_err(|error| format!("保存 Patch 失败：{error}"))
    }

    pub async fn checkout(&self, name: &str) -> Result<(), String> {
        let status = self.status().await?;
        let branch = status
            .branches
            .iter()
            .find(|b| b.full == name)
            .ok_or("Branch no longer exists. Refresh and try again.")?;
        if branch.remote {
            self.bytes(&["switch", "--track", "--no-guess", "--", &branch.name])
                .await?;
        } else {
            self.bytes(&["switch", "--no-guess", "--", &branch.name])
                .await?;
        }
        Ok(())
    }

    pub async fn create_branch(&self, name: &str) -> Result<(), String> {
        if name.is_empty() || name.starts_with('-') || name.len() > 1024 {
            return Err("Enter a valid branch name.".into());
        }
        self.bytes(&["check-ref-format", "--branch", name]).await?;
        self.bytes(&["switch", "-c", name, "--"]).await?;
        Ok(())
    }

    pub async fn delete_merged_branch(&self, name: &str) -> Result<(), String> {
        if name.is_empty() || name.starts_with('-') || name.len() > 1024 {
            return Err("Enter a valid branch name.".into());
        }
        self.bytes(&["check-ref-format", "--branch", name]).await?;
        self.bytes(&["branch", "-d", "--", name]).await?;
        Ok(())
    }

    pub async fn remote_action(&self, action: &str) -> Result<String, String> {
        let args: &[&str] = match action {
            "fetch" => &["fetch", "--all"],
            "pull" => &["pull", "--ff-only"],
            "push" => &["push"],
            _ => return Err("Unknown remote action.".into()),
        };
        let result = self.execute(args, None).await?;
        let stderr = String::from_utf8_lossy(&result.stderr).trim().to_owned();
        let stdout = String::from_utf8_lossy(&result.checked()?)
            .trim()
            .to_owned();
        Ok(format!("{stdout}\n{stderr}").trim().into())
    }

    pub async fn save_stash(&self, message: &str) -> Result<(), String> {
        if message.len() > 4096 {
            return Err("Stash message is too long.".into());
        }
        self.bytes(&["stash", "push", "--include-untracked", "-m", message])
            .await?;
        Ok(())
    }

    pub async fn apply_stash(&self, hash: &str) -> Result<(), String> {
        validate_hash(hash)?;
        if !self.status().await?.stashes.iter().any(|s| s.hash == hash) {
            return Err("Stash no longer exists.".into());
        }
        self.bytes(&["stash", "apply", hash]).await?;
        Ok(())
    }
}

pub(crate) async fn run_bounded<T, R, F, Fut>(
    items: Vec<T>,
    limit: usize,
    f: F,
) -> Result<Vec<R>, String>
where
    F: Fn(T) -> Fut,
    Fut: std::future::Future<Output = Result<R, String>>,
{
    let total = items.len();
    if total == 0 {
        return Ok(Vec::new());
    }
    let limit = limit.max(1).min(total);
    let mut pending = items.into_iter().enumerate();
    let mut active: Vec<(usize, std::pin::Pin<Box<Fut>>)> = Vec::with_capacity(limit);
    let mut results: Vec<Option<R>> = (0..total).map(|_| None).collect();

    std::future::poll_fn(|cx| {
        while active.len() < limit {
            let Some((idx, item)) = pending.next() else {
                break;
            };
            active.push((idx, Box::pin(f(item))));
        }

        let mut i = 0;
        while i < active.len() {
            match active[i].1.as_mut().poll(cx) {
                std::task::Poll::Ready(Ok(value)) => {
                    let (idx, _) = active.swap_remove(i);
                    results[idx] = Some(value);
                    if let Some((next_idx, next_item)) = pending.next() {
                        active.push((next_idx, Box::pin(f(next_item))));
                    }
                }
                std::task::Poll::Ready(Err(err)) => {
                    active.clear();
                    return std::task::Poll::Ready(Err(err));
                }
                std::task::Poll::Pending => {
                    i += 1;
                }
            }
        }

        if active.is_empty() {
            let ordered = std::mem::take(&mut results).into_iter().flatten().collect();
            std::task::Poll::Ready(Ok(ordered))
        } else {
            std::task::Poll::Pending
        }
    })
    .await
}

fn validate_hash(hash: &str) -> Result<(), String> {
    if (hash.len() == 40 || hash.len() == 64) && hash.bytes().all(|b| b.is_ascii_hexdigit()) {
        Ok(())
    } else {
        Err("Invalid commit ID.".into())
    }
}

pub(crate) fn git_path(path: &Path) -> String {
    let path = path.to_string_lossy();
    if let Some(unc) = path.strip_prefix(r"\\?\UNC\") {
        format!("//{}", unc.replace('\\', "/"))
    } else {
        path.strip_prefix(r"\\?\")
            .unwrap_or(&path)
            .replace('\\', "/")
    }
}

fn is_dotgit_component(name: &str) -> bool {
    let trimmed = name.trim_end_matches([' ', '.']);
    trimmed.eq_ignore_ascii_case(".git") || trimmed.eq_ignore_ascii_case("git~1")
}

fn validate_path(path: &str) -> Result<(), String> {
    if path.is_empty()
        || path.contains('\0')
        || cfg!(windows) && path.contains(':')
        || path
            .split(['/', '\\'])
            .any(|seg| matches!(seg, "." | "..") || is_dotgit_component(seg))
        || Path::new(path).components().any(|c| match c {
            Component::Normal(os) => {
                let s = os.to_string_lossy();
                is_dotgit_component(&s)
            }
            _ => true,
        })
    {
        Err("Expected a repository-relative file path.".into())
    } else {
        Ok(())
    }
}

fn is_link_or_reparse(metadata: &std::fs::Metadata) -> bool {
    if metadata.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        metadata.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    {
        false
    }
}

fn clear_readonly(path: &Path, metadata: &std::fs::Metadata) {
    #[cfg(windows)]
    if metadata.permissions().readonly() {
        let mut perms = metadata.permissions();
        #[allow(clippy::permissions_set_readonly_false)]
        perms.set_readonly(false);
        let _ = std::fs::set_permissions(path, perms);
    }
    #[cfg(not(windows))]
    {
        let _ = (path, metadata);
    }
}

fn unlink_link(path: &Path, metadata: &std::fs::Metadata) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if metadata.file_attributes() & 0x10 != 0 {
            return std::fs::remove_dir(path);
        }
    }
    #[cfg(not(windows))]
    let _ = metadata;
    std::fs::remove_file(path)
}

fn remove_clean_dir_recursive(dir: &Path) -> std::io::Result<()> {
    if dir.join(".git").exists() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "refusing to delete nested .git repository",
        ));
    }
    if let Ok(meta) = std::fs::symlink_metadata(dir) {
        clear_readonly(dir, &meta);
    }
    for entry in std::fs::read_dir(dir)? {
        let entry = entry?;
        let child = entry.path();
        let meta = std::fs::symlink_metadata(&child)?;
        if is_link_or_reparse(&meta) {
            clear_readonly(&child, &meta);
            unlink_link(&child, &meta)?;
        } else if meta.is_dir() {
            remove_clean_dir_recursive(&child)?;
        } else {
            clear_readonly(&child, &meta);
            std::fs::remove_file(&child)?;
        }
    }
    std::fs::remove_dir(dir)
}

fn parse_lfs_tracked_patterns(contents: &[String]) -> Vec<String> {
    let mut patterns = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for content in contents {
        for raw_line in content.lines() {
            let trimmed = raw_line.trim();
            if trimmed.is_empty() || trimmed.starts_with('#') {
                continue;
            }
            let (pattern, rest) = if let Some(after_quote) = trimmed.strip_prefix('"') {
                let mut end = None;
                let bytes = after_quote.as_bytes();
                let mut i = 0;
                while i < bytes.len() {
                    if bytes[i] == b'\\' {
                        i += 2;
                        continue;
                    }
                    if bytes[i] == b'"' {
                        end = Some(i);
                        break;
                    }
                    i += 1;
                }
                let Some(end_idx) = end else {
                    continue;
                };
                let quoted_slice = &trimmed[..=end_idx + 1];
                let Ok(decoded) = file_history::decode_path(quoted_slice) else {
                    continue;
                };
                (decoded, after_quote[end_idx + 1..].trim_start())
            } else {
                let mut parts = trimmed.splitn(2, char::is_whitespace);
                let Some(pat) = parts.next() else {
                    continue;
                };
                (pat.to_owned(), parts.next().unwrap_or("").trim_start())
            };
            if pattern.is_empty() {
                continue;
            }
            let mut is_lfs = false;
            for token in rest.split_whitespace() {
                if token.starts_with('#') {
                    break;
                }
                if token == "filter=lfs" {
                    is_lfs = true;
                } else if matches!(token, "-filter" | "!filter" | "-filter=lfs" | "!filter=lfs")
                    || token.starts_with("filter=")
                {
                    is_lfs = false;
                }
            }
            if is_lfs && seen.insert(pattern.clone()) {
                patterns.push(pattern);
            }
        }
    }
    patterns
}

fn should_emit_console(args: &[&str]) -> bool {
    let mut index = 0;
    while index < args.len() {
        let arg = args[index];
        if arg == "--literal-pathspecs" {
            index += 1;
            continue;
        }
        if matches!(arg, "-C" | "-c") {
            index += 2;
            continue;
        }
        break;
    }
    let Some(&cmd) = args.get(index) else {
        return false;
    };
    let rest = &args[index + 1..];
    let sub = rest.first().copied();
    if cmd == "config"
        && rest.iter().any(|flag| {
            matches!(
                *flag,
                "--get" | "--get-all" | "--get-regexp" | "--list" | "-l"
            )
        })
    {
        return false;
    }
    if cmd == "clean" && sub.is_some_and(|s| s.starts_with('-') && s.contains('n')) {
        return false;
    }
    !matches!(
        (cmd, sub),
        ("rev-parse", _)
            | ("symbolic-ref", _)
            | ("cat-file", _)
            | ("ls-tree", _)
            | ("ls-files", _)
            | ("check-attr", _)
            | ("for-each-ref", _)
            | ("diff-tree", _)
            | ("check-ref-format", _)
            | ("rev-list", _)
            | ("status", _)
            | ("stash", Some("list"))
            | ("lfs", Some("version" | "ls-files"))
            | ("bisect", Some("log"))
            | ("remote", None | Some("-v" | "get-url"))
    )
}

fn image_mime_for_path(path: &str) -> Option<&'static str> {
    let ext = std::path::Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())?;
    match ext.as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        "bmp" => Some("image/bmp"),
        "ico" => Some("image/x-icon"),
        "svg" => Some("image/svg+xml"),
        _ => None,
    }
}

fn parse_clean_entries(bytes: &[u8]) -> Vec<(String, bool)> {
    let text = String::from_utf8_lossy(bytes);
    text.lines()
        .filter_map(|entry| {
            let line = entry.strip_suffix('\r').unwrap_or(entry);
            let raw = line.strip_prefix("Would remove ")?;
            if raw.is_empty() {
                return None;
            }
            let (decoded, is_dir) = if raw.starts_with('"') {
                let trailing_slash = raw.ends_with("\"/");
                let quoted = if trailing_slash {
                    &raw[..raw.len() - 1]
                } else {
                    raw
                };
                let unquoted = file_history::decode_path(quoted).ok()?;
                let dir = trailing_slash || unquoted.ends_with('/');
                (unquoted, dir)
            } else {
                (raw.to_owned(), raw.ends_with('/'))
            };
            let normalized = if cfg!(windows) {
                decoded.replace('\\', "/")
            } else {
                decoded
            };
            let clean = normalized.trim_end_matches('/').to_owned();
            if clean.is_empty() || validate_path(&clean).is_err() {
                return None;
            }
            Some((clean, is_dir))
        })
        .collect()
}

type ParsedStatusV2 = (Option<String>, Option<String>, Vec<Change>);

fn parse_status_v2(bytes: &[u8]) -> Result<ParsedStatusV2, String> {
    let text = std::str::from_utf8(bytes).map_err(|_| "A filename is not UTF-8.")?;
    let mut records = text.split_terminator('\0');
    let mut head = None;
    let mut branch = None;
    let mut changes = vec![];
    while let Some(record) = records.next() {
        if let Some(oid) = record.strip_prefix("# branch.oid ") {
            if oid != "(initial)" {
                head = Some(oid.to_owned());
            }
            continue;
        }
        if let Some(name) = record.strip_prefix("# branch.head ") {
            if name != "(detached)" {
                branch = Some(name.to_owned());
            }
            continue;
        }
        if record.starts_with("# ") {
            continue;
        }
        let mut bytes = record.as_bytes().iter();
        match bytes.next() {
            Some(b'1') => {
                // 1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>
                let mut parts = record.splitn(9, ' ');
                let _kind = parts.next();
                let xy = parts.next().ok_or("Invalid Git status output.")?;
                for _ in 0..6 {
                    parts.next().ok_or("Invalid Git status output.")?;
                }
                let path = parts.next().ok_or("Invalid Git status output.")?;
                let xy_bytes = xy.as_bytes();
                if xy_bytes.len() != 2 {
                    return Err("Invalid Git status output.".into());
                }
                let index = if xy_bytes[0] == b'.' { ' ' } else { xy_bytes[0] as char };
                let work_tree = if xy_bytes[1] == b'.' { ' ' } else { xy_bytes[1] as char };
                changes.push(Change {
                    path: path.into(),
                    old_path: None,
                    index,
                    work_tree,
                    conflict: false,
                });
            }
            Some(b'2') => {
                // 2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <X><score> <path>\0<origPath>
                let mut parts = record.splitn(10, ' ');
                let _kind = parts.next();
                let xy = parts.next().ok_or("Invalid Git status output.")?;
                for _ in 0..7 {
                    parts.next().ok_or("Invalid Git status output.")?;
                }
                let path = parts.next().ok_or("Invalid Git status output.")?;
                let old_path = records.next().ok_or("Missing rename source")?.to_owned();
                let xy_bytes = xy.as_bytes();
                if xy_bytes.len() != 2 {
                    return Err("Invalid Git status output.".into());
                }
                let index = if xy_bytes[0] == b'.' { ' ' } else { xy_bytes[0] as char };
                let work_tree = if xy_bytes[1] == b'.' { ' ' } else { xy_bytes[1] as char };
                changes.push(Change {
                    path: path.into(),
                    old_path: Some(old_path),
                    index,
                    work_tree,
                    conflict: false,
                });
            }
            Some(b'u') => {
                // u <XY> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>
                let mut parts = record.splitn(11, ' ');
                let _kind = parts.next();
                let xy = parts.next().ok_or("Invalid Git status output.")?;
                for _ in 0..8 {
                    parts.next().ok_or("Invalid Git status output.")?;
                }
                let path = parts.next().ok_or("Invalid Git status output.")?;
                let xy_bytes = xy.as_bytes();
                if xy_bytes.len() != 2 {
                    return Err("Invalid Git status output.".into());
                }
                changes.push(Change {
                    path: path.into(),
                    old_path: None,
                    index: xy_bytes[0] as char,
                    work_tree: xy_bytes[1] as char,
                    conflict: true,
                });
            }
            Some(b'?') => {
                let path = record.strip_prefix("? ").ok_or("Invalid Git status output.")?;
                changes.push(Change {
                    path: path.into(),
                    old_path: None,
                    index: '?',
                    work_tree: '?',
                    conflict: false,
                });
            }
            Some(b'!') => {
                let path = record.strip_prefix("! ").ok_or("Invalid Git status output.")?;
                changes.push(Change {
                    path: path.into(),
                    old_path: None,
                    index: '!',
                    work_tree: '!',
                    conflict: false,
                });
            }
            _ => return Err("Invalid Git status output.".into()),
        }
    }
    Ok((head, branch, changes))
}

#[allow(dead_code)]
fn parse_status(bytes: &[u8]) -> Result<Vec<Change>, String> {
    let text = std::str::from_utf8(bytes).map_err(|_| "A filename is not UTF-8.")?;
    let mut records = text.split_terminator('\0');
    let mut changes = vec![];
    while let Some(record) = records.next() {
        if record.len() < 4 {
            return Err("Invalid Git status output.".into());
        }
        let index = record.as_bytes()[0] as char;
        let work_tree = record.as_bytes()[1] as char;
        let old_path = if matches!(index, 'R' | 'C') || matches!(work_tree, 'R' | 'C') {
            Some(records.next().ok_or("Missing rename source")?.to_owned())
        } else {
            None
        };
        changes.push(Change {
            path: record[3..].into(),
            old_path,
            index,
            work_tree,
            conflict: matches!(&record[..2], "DD" | "AU" | "UD" | "UA" | "DU" | "AA" | "UU"),
        });
    }
    Ok(changes)
}

fn parse_tracking(value: &str) -> (usize, usize) {
    let mut ahead = 0;
    let mut behind = 0;
    for field in value.split(',').map(str::trim) {
        let mut parts = field.split_whitespace();
        let kind = parts.next();
        let count = parts
            .next()
            .and_then(|value| value.parse::<usize>().ok())
            .unwrap_or(0);
        match kind {
            Some("ahead") => ahead = count,
            Some("behind") => behind = count,
            _ => {}
        }
    }
    (ahead, behind)
}

fn parse_name_status(bytes: &[u8]) -> Result<Vec<Change>, String> {
    let text = std::str::from_utf8(bytes).map_err(|_| "A filename is not UTF-8.")?;
    let mut records = text.split_terminator('\0');
    let mut changes = vec![];
    while let Some(status) = records.next() {
        let kind = status.chars().next().ok_or("Missing change status")?;
        let first = records.next().ok_or("Missing changed path")?;
        let (path, old_path) = if matches!(kind, 'R' | 'C') {
            (
                records.next().ok_or("Missing rename target")?,
                Some(first.to_owned()),
            )
        } else {
            (first, None)
        };
        changes.push(Change {
            path: path.into(),
            old_path,
            index: kind,
            work_tree: ' ',
            conflict: false,
        });
    }
    Ok(changes)
}

fn parse_commit(fields: &[&str]) -> Result<Commit, String> {
    if fields.len() < 7 {
        return Err("Invalid Git log record.".into());
    }
    Ok(Commit {
        hash: fields[0].into(),
        parents: fields[1].split_whitespace().map(str::to_owned).collect(),
        author: fields[2].into(),
        email: fields[3].into(),
        time: fields[4].parse().map_err(|_| "Invalid commit timestamp")?,
        subject: fields[5].into(),
        refs: fields[6]
            .split(", ")
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .collect(),
    })
}

fn parse_commits(bytes: &[u8]) -> Result<Vec<Commit>, String> {
    let text = std::str::from_utf8(bytes).map_err(|_| "Git log contains non-UTF-8 text.")?;
    // Fixed-width records preserve empty parents and decorations, which also
    // produce adjacent NULs. The eighth field is Git's record separator.
    let fields: Vec<_> = text.split_terminator('\0').collect();
    let (chunks, remainder) = fields.as_chunks::<8>();
    if !remainder.is_empty() {
        return Err("Incomplete Git log record.".into());
    }
    chunks.iter().map(|chunk| parse_commit(chunk)).collect()
}

#[cfg(test)]
mod tests;
