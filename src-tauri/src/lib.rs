#[cfg(all(not(debug_assertions), not(feature = "custom-protocol")))]
compile_error!(
    "Release builds MUST enable `--features custom-protocol` so Tauri serves embedded ../dist instead of devUrl."
);

mod git;
mod hosting;
mod models;
pub mod transport;
#[cfg(test)]
mod update_tests;
mod watcher;
mod workspace;
#[cfg(test)]
mod repository_scope_tests;

use git::discard::{DiscardMode, DiscardPreview};
use git::history::{BranchComparison, HistoryAction, HistoryRequest};
use git::merge::{MergeDocument, MergeOverview, SaveMerge};
use git::navigation::{
    NavigationAction, NavigationPreview, NavigationRequest, NavigationResult, RecoveryOverview,
    ReflogEntry,
};
use git::review::{CommitReview, WorktreeSnapshot};
use git::Git;
use models::*;
use std::sync::Arc;
use tauri::Manager;
use tauri::State;
use tokio::sync::{Mutex, RwLock};

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct MultiRepositoryCommit {
    root: String,
    name: String,
    commit: Commit,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct MultiRepositoryBranchInfo {
    root: String,
    name: String,
    current_branch: Option<String>,
    head: Option<String>,
    dirty: bool,
    branches: Vec<String>,
}

// Active repository uses a RwLock so concurrent read IPCs never block each other
// or stall behind long-running transfers; mutating operations and transfers serialize
// via `write_lock`.
#[derive(Default)]
struct AppState {
    repo: Arc<RwLock<Option<Arc<Git>>>>,
    write_lock: Arc<Mutex<()>>,
}

impl AppState {
    async fn read_git(&self, root: &str) -> Result<Arc<Git>, String> {
        let guard = self.repo.read().await;
        active(&guard, root).cloned()
    }

    async fn write_git(
        &self,
        root: &str,
    ) -> Result<(tokio::sync::MutexGuard<'_, ()>, Arc<Git>), String> {
        let write = self.write_lock.lock().await;
        let git = self.read_git(root).await?;
        Ok((write, git))
    }

    async fn write_lease(
        &self,
        root: &str,
    ) -> Result<(tokio::sync::OwnedMutexGuard<()>, Arc<Git>), String> {
        let lease = self.write_lock.clone().lock_owned().await;
        let git = self.read_git(root).await?;
        Ok((lease, git))
    }
}

fn active<'a>(git: &'a Option<Arc<Git>>, root: &str) -> Result<&'a Arc<Git>, String> {
    git.as_ref()
        .filter(|g| g.root_string() == root && g.root.join(".git").exists())
        .ok_or_else(|| "Repository changed. Refresh and retry the operation.".into())
}

#[tauri::command]
async fn open_repository(
    path: String,
    exact_root: Option<bool>,
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<Status, String> {
    let mut git = if exact_root.unwrap_or(false) {
        Git::open_exact(&path, Some(app.clone())).await?
    } else {
        Git::open(&path, Some(app.clone())).await?
    };
    let status = git.status().await?;
    if let Err(error) = git.start_watching().await {
        use tauri::Emitter;
        let _ = app.emit(
            "git-console",
            format!("File watcher unavailable. Use F5 to refresh. {error}"),
        );
    }
    let mut current = state.repo.write().await;
    *current = Some(Arc::new(git));
    Ok(status)
}

#[tauri::command]
async fn workspace_repository_summary(root: String) -> Result<workspace::RepositorySummary, String> {
    Git::open_exact(&root, None).await?.workspace_summary().await
}

#[tauri::command]
async fn close_repository(root: String, state: State<'_, AppState>) -> Result<(), String> {
    let mut current = state.repo.write().await;
    if current.as_ref().is_none_or(|git| git.root_string() != root) {
        return Err("当前仓库已改变".into());
    }
    *current = None;
    Ok(())
}

#[tauri::command]
async fn discover_workspace(path: String, max_depth: Option<usize>) -> Result<workspace::WorkspaceRepositories, String> {
    workspace::discover(&path, max_depth.unwrap_or(4)).await
}

#[tauri::command]
fn initial_repository() -> Option<String> {
    std::env::args().nth(1).filter(|p| !p.starts_with('-'))
}

#[tauri::command]
fn open_release_page(app: tauri::AppHandle) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    app.opener()
        .open_url(
            "https://github.com/huiyi-li/idea_GitTools/releases",
            None::<&str>,
        )
        .map_err(|e| format!("打开发布页失败。{e}"))
}

#[tauri::command]
async fn repository_status(root: String, state: State<'_, AppState>) -> Result<Status, String> {
    state.read_git(&root).await?.status().await
}

#[tauri::command]
async fn git_diagnostics(root: String, state: State<'_, AppState>) -> Result<Diagnostics, String> {
    state.read_git(&root).await?.diagnostics().await
}

#[tauri::command]
async fn submodules(root: String, state: State<'_, AppState>) -> Result<Vec<SubmoduleStatus>, String> {
    state.read_git(&root).await?.submodules().await
}

#[tauri::command]
async fn update_submodules(root: String, paths: Vec<String>, state: State<'_, AppState>) -> Result<(), String> {
    let (_write, git) = state.write_git(&root).await?;
    git.update_submodules(paths).await
}

#[tauri::command]
async fn add_submodule(root: String, url: String, path: String, state: State<'_, AppState>) -> Result<(), String> {
    let (_write, git) = state.write_git(&root).await?;
    git.add_submodule(&url, &path).await
}

#[tauri::command]
async fn sync_submodules(root: String, state: State<'_, AppState>) -> Result<(), String> {
    let (_write, git) = state.write_git(&root).await?;
    git.sync_submodules().await
}

#[tauri::command]
async fn deinit_submodule(root: String, path: String, force: Option<bool>, state: State<'_, AppState>) -> Result<(), String> {
    let (_write, git) = state.write_git(&root).await?;
    git.deinit_submodule(&path, force.unwrap_or(false)).await
}

#[tauri::command]
async fn preview_clean(root: String, include_ignored: Option<bool>, state: State<'_, AppState>) -> Result<Vec<CleanEntry>, String> {
    state.read_git(&root).await?.preview_clean(include_ignored.unwrap_or(false)).await
}

#[tauri::command]
async fn execute_clean(root: String, paths: Vec<String>, state: State<'_, AppState>) -> Result<usize, String> {
    let (_write, git) = state.write_git(&root).await?;
    git.execute_clean(paths).await
}

#[tauri::command]
async fn remote_prune(root: String, remote: String, state: State<'_, AppState>) -> Result<String, String> {
    let (_write, git) = state.write_git(&root).await?;
    git.remote_prune(&remote).await
}

#[tauri::command]
async fn run_git_gc(root: String, aggressive: Option<bool>, state: State<'_, AppState>) -> Result<String, String> {
    let (_write, git) = state.write_git(&root).await?;
    git.run_gc(aggressive.unwrap_or(false)).await
}

#[tauri::command]
async fn lfs_status(root: String, state: State<'_, AppState>) -> Result<LfsStatus, String> {
    state.read_git(&root).await?.lfs_status().await
}

#[tauri::command]
async fn lfs_action(root: String, action: String, state: State<'_, AppState>) -> Result<String, String> {
    let (_write, git) = state.write_git(&root).await?;
    git.lfs_action(&action).await
}

#[tauri::command]
async fn bisect_status(root: String, state: State<'_, AppState>) -> Result<BisectStatus, String> {
    state.read_git(&root).await?.bisect_status().await
}

#[tauri::command]
async fn bisect_start(root: String, bad: String, good: String, state: State<'_, AppState>) -> Result<(), String> {
    let (_write, git) = state.write_git(&root).await?;
    git.bisect_start(&bad, &good).await
}

#[tauri::command]
async fn bisect_step(root: String, action: String, state: State<'_, AppState>) -> Result<(), String> {
    let (_write, git) = state.write_git(&root).await?;
    git.bisect_step(&action).await
}

#[tauri::command]
async fn bisect_reset(root: String, state: State<'_, AppState>) -> Result<(), String> {
    let (_write, git) = state.write_git(&root).await?;
    git.bisect_reset().await
}

#[tauri::command]
async fn read_log(
    root: String,
    query: LogQuery,
    state: State<'_, AppState>,
) -> Result<LogPage, String> {
    state.read_git(&root).await?.log(query).await
}

#[tauri::command]
async fn commit_details(
    root: String,
    revision: String,
    state: State<'_, AppState>,
) -> Result<CommitDetails, String> {
    state.read_git(&root).await?.details(&revision).await
}

#[tauri::command]
async fn generate_commit_message(
    root: String,
    state: State<'_, AppState>,
) -> Result<String, String> {
    state.read_git(&root).await?.generate_commit_message().await
}

#[tauri::command]
async fn create_patch(
    root: String,
    revision: String,
    state: State<'_, AppState>,
) -> Result<String, String> {
    state.read_git(&root).await?.create_patch(&revision).await
}

#[tauri::command]
async fn write_patch_file(
    root: String,
    revision: String,
    destination: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    state
        .read_git(&root)
        .await?
        .write_patch_file(&revision, &destination)
        .await
}

async fn checked_repositories(roots: Vec<String>) -> Result<Vec<Git>, String> {
    if roots.is_empty() || roots.len() > 32 {
        return Err("请选择 1 到 32 个仓库".into());
    }
    let opened = git::run_bounded(roots, 6, |root| async move {
        Git::open_exact(&root, None).await
    })
    .await?;
    let mut seen = std::collections::HashSet::new();
    let mut repositories = Vec::with_capacity(opened.len());
    for git in opened {
        if seen.insert(git.root.clone()) {
            repositories.push(git);
        }
    }
    Ok(repositories)
}

#[tauri::command]
async fn multi_repository_log(
    roots: Vec<String>,
    query: LogQuery,
) -> Result<Vec<MultiRepositoryCommit>, String> {
    let repositories = checked_repositories(roots).await?;
    let query_ref = &query;
    let batches = git::run_bounded(repositories, 6, |git| async move {
        let page = git.log(query_ref.clone()).await?;
        let name = git
            .root
            .file_name()
            .and_then(|value| value.to_str())
            .unwrap_or("仓库")
            .to_owned();
        let root = git.root_string();
        Ok(page
            .commits
            .into_iter()
            .map(|commit| MultiRepositoryCommit {
                root: root.clone(),
                name: name.clone(),
                commit,
            })
            .collect::<Vec<_>>())
    })
    .await?;
    let mut commits: Vec<MultiRepositoryCommit> = batches.into_iter().flatten().collect();
    commits.sort_by_key(|item| std::cmp::Reverse(item.commit.time));
    commits.truncate(500);
    Ok(commits)
}

#[tauri::command]
async fn multi_repository_sync(roots: Vec<String>, action: String, state: State<'_, AppState>) -> Result<Vec<String>, String> {
    if roots.is_empty() || roots.len() > 32 {
        return Err("请选择 1 到 32 个仓库".into());
    }
    if !matches!(action.as_str(), "fetch" | "pull" | "push") {
        return Err("不支持的多仓库同步操作".into());
    }
    let _lease = state.write_lock.lock().await;
    let repositories = checked_repositories(roots).await?;
    let mut results = Vec::new();
    for git in repositories {
        let root = git.root_string();
        results.push(match git.remote_action(&action).await {
            Ok(output) if output.is_empty() => format!("{root}: 完成"),
            Ok(output) => format!("{root}: {output}"),
            Err(error) => format!("{root}: 失败：{error}"),
        });
    }
    Ok(results)
}

#[tauri::command]
async fn multi_repository_branches(
    roots: Vec<String>,
) -> Result<Vec<MultiRepositoryBranchInfo>, String> {
    let repositories = checked_repositories(roots).await?;
    git::run_bounded(repositories, 6, |git| async move {
        let status = git.status().await?;
        let branches = status
            .branches
            .into_iter()
            .filter(|b| !b.remote)
            .map(|b| b.name)
            .collect();
        Ok(MultiRepositoryBranchInfo {
            root: git.root_string(),
            name: status.repository.name,
            current_branch: status.repository.branch,
            head: status.repository.head,
            dirty: !status.changes.is_empty(),
            branches,
        })
    })
    .await
}

#[tauri::command]
async fn multi_repository_branch_action(
    roots: Vec<String>,
    action: String,
    branch: String,
    state: State<'_, AppState>,
) -> Result<Vec<String>, String> {
    let branch = branch.trim().to_owned();
    if branch.is_empty() {
        return Err("请输入目标分支名称".into());
    }
    let _lease = state.write_lock.lock().await;
    let repositories = checked_repositories(roots).await?;
    let mut results = Vec::with_capacity(repositories.len());
    for git in repositories {
        let root = git.root_string();
        let outcome = match action.as_str() {
            "checkout" => {
                let target = if branch.starts_with("refs/") {
                    branch.clone()
                } else {
                    format!("refs/heads/{branch}")
                };
                git.checkout(&target)
                    .await
                    .map(|()| format!("已切换到分支 {branch}"))
            }
            "create" => git
                .create_branch(&branch)
                .await
                .map(|()| format!("已新建并切换到分支 {branch}")),
            "delete" => git
                .delete_merged_branch(&branch)
                .await
                .map(|()| format!("已删除本地分支 {branch}")),
            _ => Err("不支持的跨仓库分支操作".into()),
        };
        results.push(match outcome {
            Ok(msg) => format!("{root}: {msg}"),
            Err(err) => format!("{root}: 失败：{err}"),
        });
    }
    Ok(results)
}

#[tauri::command]
async fn multi_repository_history_action(
    root: String,
    revision: String,
    action: String,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let (_write, git) = state.write_git(&root).await?;
    match action.as_str() {
        "drop" => {
            let details = git.details(&revision).await?;
            let base = details.commit.parents.first().cloned().unwrap_or_default();
            let preview = git.preview_interactive(&base, "").await?;
            let mut entries: Vec<_> = preview
                .commits
                .iter()
                .map(|commit| git::interactive::RebaseEntry {
                    hash: commit.hash.clone(),
                    action: if commit.hash == revision { "drop".into() } else { "pick".into() },
                    message: String::new(),
                })
                .collect();
            if !entries.iter().any(|entry| entry.hash == revision) {
                return Err("选中的提交不在当前分支的可重放范围内".into());
            }
            let mut command = git.interactive_command(preview, std::mem::take(&mut entries)).await?;
            command.kill_on_drop(true);
            let output = tokio::time::timeout(std::time::Duration::from_secs(120), command.output())
                .await
                .map_err(|_| "删除提交超时（120 秒），请刷新后检查仓库状态".to_string())?
                .map_err(|error| format!("删除提交失败：{error}"))?;
            if !output.status.success() {
                return Err(String::from_utf8_lossy(&output.stderr).trim().to_owned());
            }
            Ok(String::from_utf8_lossy(&output.stdout).trim().to_owned())
        }
        "extract" => {
            let repository = git.repository().await?;
            let expected_head = repository.head.ok_or("当前仓库尚无提交")?;
            let expected_branch = repository.branch.ok_or("当前仓库没有签出本地分支")?;
            let details = git.details(&revision).await?;
            if details.commit.parents.len() > 1 {
                return Err("暂不支持直接提取合并提交，请在当前仓库提交图中选择主线后 Cherry-pick".into());
            }
            git.start_history(HistoryRequest {
                action: HistoryAction::CherryPick,
                target: revision.clone(),
                target_hash: revision,
                expected_head,
                expected_branch,
                merge_mode: Default::default(),
                mainline: None,
            })
            .await
        }
        _ => Err("未知的多仓库提交操作".into()),
    }
}

#[tauri::command]
async fn read_diff(
    root: String,
    request: DiffRequest,
    allow_large: Option<bool>,
    state: State<'_, AppState>,
) -> Result<FileDiff, String> {
    let git = state.read_git(&root).await?;
    if allow_large.unwrap_or(false) {
        git.diff_with_options(request, true).await
    } else {
        git.diff(request).await
    }
}

#[tauri::command]
async fn save_worktree_file(
    root: String,
    path: String,
    content: String,
    expected: String,
    encoding: Option<String>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let (_write, git) = state.write_git(&root).await?;
    git.save_worktree_file_with_encoding(&path, &content, &expected, encoding.as_deref())
        .await
}

fn normalize_os_path(path: &std::path::Path) -> std::path::PathBuf {
    #[cfg(windows)]
    {
        let text = path.to_string_lossy();
        if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
            return std::path::PathBuf::from(format!(r"\\{rest}"));
        }
        if let Some(rest) = text.strip_prefix(r"\\?\") {
            return std::path::PathBuf::from(rest);
        }
    }
    path.to_path_buf()
}

fn supports_goto_flag(program: &str) -> bool {
    let name = std::path::Path::new(program)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(program)
        .to_ascii_lowercase();
    matches!(
        name.as_str(),
        "code" | "code.cmd" | "code.exe" | "code-insiders" | "code-insiders.cmd" | "cursor" | "cursor.cmd" | "cursor.exe" | "windsurf" | "windsurf.cmd" | "codium" | "codium.cmd"
    )
}

#[tauri::command]
async fn open_in_editor(
    root: String,
    path: String,
    line: Option<usize>,
    custom_command: Option<String>,
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    let file_path = normalize_os_path(&state.read_git(&root).await?.resolve_worktree_file(&path)?);
    let file_text = file_path.to_string_lossy().into_owned();
    let custom = custom_command
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if let Some(program) = custom {
        let mut cmd = tokio::process::Command::new(program);
        if let Some(line_num) = line.filter(|&l| l > 0) {
            if supports_goto_flag(program) {
                cmd.args(["--reuse-window", "--goto", &format!("{file_text}:{line_num}")]);
            } else {
                cmd.arg(&file_text);
            }
        } else {
            cmd.arg(&file_text);
        }
        #[cfg(windows)]
        {
            cmd.creation_flags(0x08000000);
        }
        if cmd.spawn().is_ok() {
            return Ok(());
        }
    }
    if let Some(line_num) = line.filter(|&l| l > 0) {
        let goto = format!("{file_text}:{line_num}");
        let mut cmd = tokio::process::Command::new(if cfg!(windows) { "code.cmd" } else { "code" });
        cmd.args(["--reuse-window", "--goto", &goto]);
        #[cfg(windows)]
        {
            cmd.creation_flags(0x08000000);
        }
        if cmd.status().await.is_ok_and(|s| s.success()) {
            return Ok(());
        }
    }
    app.opener()
        .open_path(&file_text, None::<&str>)
        .map_err(|e| format!("打开外部编辑器失败：{e}"))
}

#[tauri::command]
async fn reveal_in_explorer(
    root: String,
    path: String,
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    let target = normalize_os_path(&state.read_git(&root).await?.resolve_reveal_path(&path)?);
    app.opener()
        .reveal_item_in_dir(&target)
        .map_err(|e| format!("在资源管理器中显示失败：{e}"))
}

#[tauri::command]
async fn read_commit_review(
    root: String,
    revision: String,
    path: String,
    allow_large: Option<bool>,
    encoding: Option<String>,
    state: State<'_, AppState>,
) -> Result<CommitReview, String> {
    let git = state.read_git(&root).await?;
    git.commit_review_with_encoding(&revision, &path, allow_large.unwrap_or(false), encoding.as_deref())
        .await
}

#[tauri::command]
async fn read_review_worktree(
    root: String,
    path: String,
    allow_large: Option<bool>,
    encoding: Option<String>,
    state: State<'_, AppState>,
) -> Result<WorktreeSnapshot, String> {
    let git = state.read_git(&root).await?;
    git.review_worktree_with_encoding(&path, allow_large.unwrap_or(false), encoding.as_deref())
        .await
}

#[tauri::command]
async fn local_history_list(
    root: String,
    path: String,
    state: State<'_, AppState>,
) -> Result<Vec<git::local_history::LocalHistoryEntry>, String> {
    state.read_git(&root).await?.local_history_list(&path).await
}

#[tauri::command]
async fn local_history_capture(
    root: String,
    path: String,
    reason: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let (_write, git) = state.write_git(&root).await?;
    git.local_history_capture(&path, &reason).await
}

async fn capture_history_when_idle(state: &AppState, root: &str, path: &str) -> Result<bool, String> {
    let Ok(_write) = state.write_lock.try_lock() else { return Ok(false); };
    let Ok(git) = state.read_git(root).await else { return Ok(false); };
    git.local_history_capture(path, "Git 工作区刷新").await?;
    Ok(true)
}

#[tauri::command]
async fn local_history_capture_background(root: String, path: String, state: State<'_, AppState>) -> Result<bool, String> {
    capture_history_when_idle(&state, &root, &path).await
}

#[tauri::command]
async fn local_history_read(
    root: String,
    path: String,
    id: String,
    state: State<'_, AppState>,
) -> Result<git::local_history::LocalHistorySnapshot, String> {
    state.read_git(&root).await?.local_history_read(&id, &path).await
}

#[tauri::command]
async fn local_history_preview_restore(
    root: String,
    path: String,
    id: String,
    state: State<'_, AppState>,
) -> Result<git::local_history::RestorePreview, String> {
    state.read_git(&root).await?.local_history_preview_restore(&id, &path).await
}

#[tauri::command]
async fn local_history_restore(
    root: String,
    path: String,
    id: String,
    expected_stamp: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let (_write, git) = state.write_git(&root).await?;
    git.local_history_restore(&id, &path, &expected_stamp).await
}

#[tauri::command]
async fn stage_paths(
    root: String,
    paths: Vec<String>,
    unstage: bool,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let (_write, git) = state.write_git(&root).await?;
    git.stage(paths, unstage).await
}

#[tauri::command]
async fn preview_discard(
    root: String,
    paths: Vec<String>,
    mode: DiscardMode,
    state: State<'_, AppState>,
) -> Result<DiscardPreview, String> {
    state.read_git(&root).await?.preview_discard(paths, mode).await
}

#[tauri::command]
async fn discard_changes(
    root: String,
    request: DiscardPreview,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let (_write, git) = state.write_git(&root).await?;
    git.discard_changes(request).await
}

#[tauri::command]
async fn open_in_terminal(root: String, state: State<'_, AppState>) -> Result<(), String> {
    let dir = normalize_os_path(&state.read_git(&root).await?.root);
    let dir_text = dir.to_string_lossy().into_owned();
    #[cfg(windows)]
    {
        let mut wt = tokio::process::Command::new("wt.exe");
        wt.args(["-d", &dir_text]);
        if wt.spawn().is_ok() {
            return Ok(());
        }
        let escaped = dir_text.replace('\'', "''");
        let mut ps = tokio::process::Command::new("cmd.exe");
        ps.args([
            "/c",
            "start",
            "powershell.exe",
            "-NoExit",
            "-Command",
            &format!("Set-Location -LiteralPath '{escaped}'"),
        ]);
        ps.creation_flags(0x08000000);
        ps.spawn()
            .map_err(|e| format!("打开系统终端失败：{e}"))?;
        Ok(())
    }
    #[cfg(target_os = "macos")]
    {
        tokio::process::Command::new("open")
            .args(["-a", "Terminal", &dir_text])
            .spawn()
            .map_err(|e| format!("打开系统终端失败：{e}"))?;
        Ok(())
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        for (bin, args) in [
            ("x-terminal-emulator", vec!["--working-directory", &dir_text]),
            ("gnome-terminal", vec!["--working-directory", &dir_text]),
            ("konsole", vec!["--workdir", &dir_text]),
            ("kitty", vec!["--directory", &dir_text]),
            ("alacritty", vec!["--working-directory", &dir_text]),
        ] {
            if tokio::process::Command::new(bin).args(&args).spawn().is_ok() {
                return Ok(());
            }
        }
        Err("未找到可用的系统终端程序".into())
    }
}

#[tauri::command]
async fn init_repository(
    path: String,
    default_branch: Option<String>,
) -> Result<String, String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err("请选择要初始化的目录".into());
    }
    let dir = std::path::PathBuf::from(trimmed);
    if !dir.is_dir() {
        return Err("目标目录不存在".into());
    }
    if dir.join(".git").exists() {
        return Err("该目录已经是 Git 仓库，请直接打开".into());
    }
    let mut cmd = tokio::process::Command::new("git");
    cmd.current_dir(&dir);
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    let branch = default_branch
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if let Some(branch_name) = branch {
        if branch_name.starts_with('-') || branch_name.len() > 256 {
            return Err("默认分支名称无效".into());
        }
        cmd.args(["init", "-b", branch_name]);
    } else {
        cmd.arg("init");
    }
    let output = cmd
        .output()
        .await
        .map_err(|e| format!("无法执行 git init：{e}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_owned();
        return Err(if stderr.is_empty() {
            "初始化 Git 仓库失败".into()
        } else {
            stderr
        });
    }
    let canonical = dir.canonicalize().unwrap_or(dir);
    Ok(git::git_path(&canonical))
}

#[tauri::command]
async fn read_git_config(
    root: String,
    state: State<'_, AppState>,
) -> Result<GitConfigSummary, String> {
    state.read_git(&root).await?.read_git_config().await
}

#[tauri::command]
async fn update_git_config(
    root: String,
    scope: String,
    key: String,
    value: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let (_write, git) = state.write_git(&root).await?;
    git.update_git_config(&scope, &key, &value).await
}

#[tauri::command]
async fn restore_file_from_revision(
    root: String,
    revision: String,
    path: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let (_write, git) = state.write_git(&root).await?;
    git.restore_file_from_revision(&revision, &path).await
}

#[tauri::command]
async fn create_commit(
    root: String,
    message: String,
    no_verify: Option<bool>,
    signoff: Option<bool>,
    gpg_sign: Option<bool>,
    amend: Option<bool>,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let (_write, git) = state.write_git(&root).await?;
    git.commit_with_options(
        &message,
        no_verify.unwrap_or(false),
        signoff.unwrap_or(false),
        gpg_sign.unwrap_or(false),
        amend.unwrap_or(false),
    )
    .await
}

#[tauri::command]
async fn read_commit_template(root: String, state: State<'_, AppState>) -> Result<String, String> {
    state.read_git(&root).await?.read_commit_template().await
}

#[tauri::command]
async fn last_commit_message(root: String, state: State<'_, AppState>) -> Result<String, String> {
    state.read_git(&root).await?.last_commit_message().await
}

#[tauri::command]
async fn undo_last_commit(root: String, state: State<'_, AppState>) -> Result<String, String> {
    let (_write, git) = state.write_git(&root).await?;
    git.undo_last_commit().await
}

#[tauri::command]
async fn checkout_branch(
    root: String,
    branch: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let (_write, git) = state.write_git(&root).await?;
    git.checkout(&branch).await
}

#[tauri::command]
async fn create_branch(
    root: String,
    name: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let (_write, git) = state.write_git(&root).await?;
    git.create_branch(&name).await
}

#[tauri::command]
async fn remote_action(
    root: String,
    action: String,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let (_write, git) = state.write_git(&root).await?;
    git.remote_action(&action).await
}

#[tauri::command]
async fn save_stash(
    root: String,
    message: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let (_write, git) = state.write_git(&root).await?;
    git.save_stash(&message).await
}

#[tauri::command]
async fn apply_stash(root: String, hash: String, state: State<'_, AppState>) -> Result<(), String> {
    let (_write, git) = state.write_git(&root).await?;
    git.apply_stash(&hash).await
}

#[tauri::command]
async fn shelf_list(
    root: String,
    state: State<'_, AppState>,
) -> Result<Vec<git::shelf::ShelfEntry>, String> {
    state.read_git(&root).await?.shelf_list().await
}

#[tauri::command]
async fn shelf_save(
    root: String,
    name: String,
    paths: Option<Vec<String>>,
    rollback: Option<bool>,
    state: State<'_, AppState>,
) -> Result<git::shelf::ShelfEntry, String> {
    let (_write, git) = state.write_git(&root).await?;
    git.shelf_save(&name, paths.unwrap_or_default(), rollback.unwrap_or(true))
        .await
}

#[tauri::command]
async fn shelf_apply(
    root: String,
    id: String,
    paths: Option<Vec<String>>,
    remove_applied: Option<bool>,
    state: State<'_, AppState>,
) -> Result<git::shelf::ShelfApplyResult, String> {
    let (_write, git) = state.write_git(&root).await?;
    git.shelf_apply(&id, paths.unwrap_or_default(), remove_applied.unwrap_or(true))
        .await
}

#[tauri::command]
async fn shelf_rename(
    root: String,
    id: String,
    name: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let (_write, git) = state.write_git(&root).await?;
    git.shelf_rename(&id, &name).await
}

#[tauri::command]
async fn shelf_restore(
    root: String,
    id: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let (_write, git) = state.write_git(&root).await?;
    git.shelf_restore(&id).await
}

#[tauri::command]
async fn shelf_delete(
    root: String,
    id: String,
    permanent: Option<bool>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let (_write, git) = state.write_git(&root).await?;
    git.shelf_delete(&id, permanent.unwrap_or(false)).await
}

#[tauri::command]
async fn shelf_clean_deleted(root: String, state: State<'_, AppState>) -> Result<(), String> {
    let (_write, git) = state.write_git(&root).await?;
    git.shelf_clean_deleted().await
}

#[tauri::command]
async fn shelf_export_patch(
    root: String,
    id: String,
    paths: Option<Vec<String>>,
    destination: Option<String>,
    state: State<'_, AppState>,
) -> Result<String, String> {
    state
        .read_git(&root)
        .await?
        .shelf_export_patch(&id, paths.unwrap_or_default(), destination)
        .await
}

#[tauri::command]
async fn shelf_import_patch(
    root: String,
    source_path: String,
    state: State<'_, AppState>,
) -> Result<git::shelf::ShelfEntry, String> {
    let (_write, git) = state.write_git(&root).await?;
    git.shelf_import_patch(&source_path).await
}

#[tauri::command]
async fn create_worktree_patch(
    root: String,
    paths: Option<Vec<String>>,
    destination: Option<String>,
    state: State<'_, AppState>,
) -> Result<String, String> {
    state
        .read_git(&root)
        .await?
        .create_worktree_patch(paths.unwrap_or_default(), destination)
        .await
}

#[tauri::command]
async fn apply_worktree_patch(
    root: String,
    source_path: String,
    state: State<'_, AppState>,
) -> Result<git::shelf::ShelfApplyResult, String> {
    let (_write, git) = state.write_git(&root).await?;
    git.apply_worktree_patch(&source_path).await
}

#[tauri::command]
async fn compare_branch(
    root: String,
    branch: String,
    state: State<'_, AppState>,
) -> Result<BranchComparison, String> {
    state.read_git(&root).await?.compare_branch(&branch).await
}

#[tauri::command]
async fn compare_revisions(
    root: String,
    base: String,
    target: String,
    state: State<'_, AppState>,
) -> Result<BranchComparison, String> {
    state.read_git(&root).await?.compare_revisions(&base, &target).await
}

#[tauri::command]
async fn start_history(
    root: String,
    request: HistoryRequest,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let (_write, git) = state.write_git(&root).await?;
    git.start_history(request).await
}

#[tauri::command]
async fn merge_overview(root: String, state: State<'_, AppState>) -> Result<MergeOverview, String> {
    state.read_git(&root).await?.merge_overview().await
}

#[tauri::command]
async fn open_merge(
    root: String,
    path: String,
    allow_large: Option<bool>,
    encoding: Option<String>,
    state: State<'_, AppState>,
) -> Result<MergeDocument, String> {
    let (_write, git) = state.write_git(&root).await?;
    git.open_merge_with_encoding(path, allow_large.unwrap_or(false), encoding.as_deref())
        .await
}

#[tauri::command]
async fn save_merge(
    root: String,
    request: SaveMerge,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let (_write, git) = state.write_git(&root).await?;
    git.save_merge(request).await
}

#[tauri::command]
async fn merge_operation(
    root: String,
    operation_id: String,
    action: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let (_write, git) = state.write_git(&root).await?;
    git.merge_operation(operation_id, action).await
}

#[tauri::command]
async fn preview_navigation(
    root: String,
    target: String,
    action: NavigationAction,
    state: State<'_, AppState>,
) -> Result<NavigationPreview, String> {
    state
        .read_git(&root)
        .await?
        .preview_navigation(&target, action)
        .await
}

#[tauri::command]
async fn execute_navigation(
    root: String,
    request: NavigationRequest,
    state: State<'_, AppState>,
) -> Result<NavigationResult, String> {
    let (_write, git) = state.write_git(&root).await?;
    git.execute_navigation(request).await
}

#[tauri::command]
async fn recovery_overview(
    root: String,
    state: State<'_, AppState>,
) -> Result<RecoveryOverview, String> {
    let (_write, git) = state.write_git(&root).await?;
    git.recovery_overview().await
}

#[tauri::command]
async fn recover_navigation(
    root: String,
    id: String,
    action: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let (_write, git) = state.write_git(&root).await?;
    git.recover_navigation(&id, &action).await
}

#[tauri::command]
async fn read_reflog(root: String, state: State<'_, AppState>) -> Result<Vec<ReflogEntry>, String> {
    state.read_git(&root).await?.reflog().await
}

#[tauri::command]
async fn create_recovery_branch(
    root: String,
    name: String,
    hash: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let (_write, git) = state.write_git(&root).await?;
    git.create_recovery_branch(&name, &hash).await
}

#[tauri::command]
async fn transfer_overview(
    root: String,
    state: State<'_, AppState>,
) -> Result<git::remotes::TransferOverview, String> {
    state.read_git(&root).await?.transfer_overview().await
}
#[tauri::command]
async fn edit_remote(
    root: String,
    request: git::remotes::RemoteEdit,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let (_write, git) = state.write_git(&root).await?;
    git.edit_remote(request).await
}
#[tauri::command]
async fn outgoing_commits(
    root: String,
    remote: String,
    branch: String,
    state: State<'_, AppState>,
) -> Result<Vec<Commit>, String> {
    state.read_git(&root).await?.outgoing(&remote, &branch).await
}
#[tauri::command]
async fn start_transfer(
    root: String,
    request: git::remotes::TransferRequest,
    state: State<'_, AppState>,
    jobs: State<'_, transport::Jobs>,
) -> Result<String, String> {
    let (lease, git) = state.write_lease(&root).await?;
    let command = git.transfer_command(request).await?;
    jobs.start_with_lease(command, root, Some(lease))
}

#[tauri::command]
async fn finish_update_project(
    root: String,
    state: State<'_, AppState>,
) -> Result<git::remotes::UpdateFinishResult, String> {
    let (_write, git) = state.write_git(&root).await?;
    git.finish_update_project().await
}

#[tauri::command]
async fn repository_management(
    root: String,
    state: State<'_, AppState>,
) -> Result<git::management::Management, String> {
    state.read_git(&root).await?.management().await
}
#[tauri::command]
async fn edit_ref(
    root: String,
    request: git::management::RefEdit,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let (_write, git) = state.write_git(&root).await?;
    git.edit_ref(request).await
}
#[tauri::command]
async fn edit_stash(
    root: String,
    request: git::management::StashEdit,
    expected: Option<Vec<Stash>>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let (_write, git) = state.write_git(&root).await?;
    git.edit_stash_snapshot(request, expected).await
}
#[tauri::command]
async fn stash_files(
    root: String,
    hash: String,
    state: State<'_, AppState>,
) -> Result<Vec<git::management::StashFile>, String> {
    state.read_git(&root).await?.stash_files(&hash).await
}

#[tauri::command]
async fn clear_stashes(
    root: String,
    request: Vec<Stash>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let (_write, git) = state.write_git(&root).await?;
    git.clear_stashes(request).await
}

#[tauri::command]
async fn restore_stash_branch(
    root: String,
    request: git::management::StashBranch,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let (_write, git) = state.write_git(&root).await?;
    git.restore_stash_branch(request).await
}
#[tauri::command]
async fn push_tag(
    root: String,
    name: String,
    hash: String,
    remote: String,
    state: State<'_, AppState>,
    jobs: State<'_, transport::Jobs>,
) -> Result<String, String> {
    let (lease, git) = state.write_lease(&root).await?;
    let command = git.tag_push_command(&name, &hash, &remote).await?;
    jobs.start_with_lease(command, root, Some(lease))
}

#[tauri::command]
async fn delete_remote_ref(
    root: String,
    remote: String,
    name: String,
    kind: String,
    hash: String,
    state: State<'_, AppState>,
    jobs: State<'_, transport::Jobs>,
) -> Result<String, String> {
    let (lease, git) = state.write_lease(&root).await?;
    let command = git
        .delete_remote_ref_command(&remote, &name, &kind, &hash)
        .await?;
    jobs.start_with_lease(command, root, Some(lease))
}

#[tauri::command]
async fn preview_hunks(
    root: String,
    path: String,
    area: String,
    state: State<'_, AppState>,
) -> Result<git::hunks::HunkPreview, String> {
    state.read_git(&root).await?.preview_hunks(&path, &area).await
}

#[tauri::command]
async fn read_worktrees(
    root: String,
    state: State<'_, AppState>,
) -> Result<git::worktrees::WorktreeOverview, String> {
    state.read_git(&root).await?.worktrees().await
}

#[tauri::command]
async fn read_ignore(
    root: String,
    path: String,
    state: State<'_, AppState>,
) -> Result<git::ignore::IgnoreState, String> {
    state.read_git(&root).await?.read_ignore(&path).await
}

#[tauri::command]
async fn ignore_files(
    root: String,
    kind: String,
    query: String,
    offset: usize,
    state: State<'_, AppState>,
) -> Result<git::ignore::IgnoreFiles, String> {
    state
        .read_git(&root)
        .await?
        .ignore_files(&kind, &query, offset)
        .await
}

#[tauri::command]
async fn edit_ignore(
    root: String,
    preview: git::ignore::IgnoreState,
    action: String,
    value: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let (_write, git) = state.write_git(&root).await?;
    git.edit_ignore(preview, &action, &value).await
}

#[tauri::command]
async fn create_worktree(
    root: String,
    request: git::worktrees::CreateWorktree,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let (_write, git) = state.write_git(&root).await?;
    git.create_worktree(request).await
}

#[tauri::command]
async fn edit_worktree(
    root: String,
    entry: git::worktrees::Worktree,
    action: String,
    reason: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let (_write, git) = state.write_git(&root).await?;
    git.edit_worktree(entry, &action, &reason).await
}

#[tauri::command]
async fn prune_worktrees(
    root: String,
    entries: Vec<git::worktrees::Worktree>,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let (_write, git) = state.write_git(&root).await?;
    git.prune_worktrees(entries).await
}
#[tauri::command]
async fn apply_hunk(
    root: String,
    preview: git::hunks::HunkPreview,
    index: usize,
    discard: bool,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let (_write, git) = state.write_git(&root).await?;
    git.apply_hunk(preview, index, discard).await
}

#[tauri::command]
async fn apply_hunk_lines(
    root: String,
    preview: git::hunks::HunkPreview,
    selections: Vec<git::hunks::lines::LineSelection>,
    discard: bool,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let (_write, git) = state.write_git(&root).await?;
    git.apply_hunk_lines(preview, selections, discard).await
}
#[tauri::command]
async fn preview_amend(
    root: String,
    state: State<'_, AppState>,
) -> Result<git::hunks::AmendPreview, String> {
    state.read_git(&root).await?.preview_amend().await
}
#[tauri::command]
async fn amend_commit(
    root: String,
    expected_head: String,
    fingerprint: String,
    message: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let (_write, git) = state.write_git(&root).await?;
    git.amend(&expected_head, &fingerprint, &message).await
}

pub fn git_editor_helper() -> bool {
    git::interactive::editor_helper()
}

#[tauri::command]
async fn preview_interactive(
    root: String,
    base: String,
    onto: String,
    state: State<'_, AppState>,
) -> Result<git::interactive::RebasePreview, String> {
    state
        .read_git(&root)
        .await?
        .preview_interactive(&base, &onto)
        .await
}
#[tauri::command]
async fn start_interactive(
    root: String,
    preview: git::interactive::RebasePreview,
    entries: Vec<git::interactive::RebaseEntry>,
    state: State<'_, AppState>,
    jobs: State<'_, transport::Jobs>,
) -> Result<String, String> {
    let (lease, git) = state.write_lease(&root).await?;
    let command = git.interactive_command(preview, entries).await?;
    jobs.start_with_lease(command, root, Some(lease))
}

#[tauri::command]
async fn file_history(
    root: String,
    path: String,
    revision: Option<String>,
    offset: usize,
    state: State<'_, AppState>,
) -> Result<git::file_history::FileHistory, String> {
    state
        .read_git(&root)
        .await?
        .file_history(&path, revision.as_deref(), offset)
        .await
}
#[tauri::command]
async fn file_blame(
    root: String,
    path: String,
    revision: Option<String>,
    offset: usize,
    state: State<'_, AppState>,
) -> Result<git::file_history::BlamePage, String> {
    state
        .read_git(&root)
        .await?
        .blame(&path, revision.as_deref(), offset)
        .await
}

#[tauri::command]
async fn selection_history(
    root: String,
    path: String,
    start_line: usize,
    end_line: usize,
    revision: Option<String>,
    state: State<'_, AppState>,
) -> Result<git::file_history::FileHistory, String> {
    state
        .read_git(&root)
        .await?
        .selection_history(&path, start_line, end_line, revision.as_deref())
        .await
}

#[tauri::command]
async fn revision_tree(
    root: String,
    revision: String,
    state: State<'_, AppState>,
) -> Result<git::file_history::RevisionTree, String> {
    state.read_git(&root).await?.revision_tree(&revision).await
}

#[tauri::command]
async fn edit_commit_changes_in_memory(
    root: String,
    request: git::file_history::InMemoryCommitEditRequest,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let (_write, git) = state.write_git(&root).await?;
    git.edit_commit_changes_in_memory(request).await
}

#[derive(serde::Serialize)]
struct ReviewFetch {
    id: String,
    reference: String,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReviewFetchRequest {
    account_id: String,
    repository: String,
    number: u64,
    head_sha: String,
    protocol: String,
    ssh_alias: String,
}

#[tauri::command]
async fn fetch_review_branch(
    root: String,
    request: ReviewFetchRequest,
    state: State<'_, AppState>,
    hosting: State<'_, hosting::Hosting>,
    jobs: State<'_, transport::Jobs>,
) -> Result<ReviewFetch, String> {
    let (lease, git) = state.write_lease(&root).await?;
    let (url, source, reference) = hosting::commands::review_fetch_source(
        request.account_id,
        request.repository,
        request.number,
        request.head_sha,
        request.protocol,
        request.ssh_alias,
        hosting,
    )
    .await?;
    let mut command = tokio::process::Command::new("git");
    command.current_dir(&git.root).args([
        "fetch",
        "--progress",
        "--no-tags",
        "--",
        &url,
        &format!("{source}:{reference}"),
    ]);
    let id = jobs.start_with_lease(command, root, Some(lease))?;
    Ok(ReviewFetch { id, reference })
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(|app| {
            let directory = app.path().app_data_dir()?;
            app.manage(hosting::Hosting::new(directory).map_err(std::io::Error::other)?);
            Ok(())
        })
        .manage(AppState::default())
        .manage(transport::Jobs::default())
        .invoke_handler(tauri::generate_handler![
            transport::start_clone,
            transport::transport_progress,
            transport::cancel_transport,
            transport::answer_transport,
            transfer_overview,
            edit_remote,
            outgoing_commits,
            start_transfer,
            finish_update_project,
            repository_management,
            edit_ref,
            edit_stash,
            stash_files,
            clear_stashes,
            restore_stash_branch,
            push_tag,
            delete_remote_ref,
            preview_hunks,
            read_worktrees,
            read_ignore,
            ignore_files,
            edit_ignore,
            create_worktree,
            edit_worktree,
            prune_worktrees,
            apply_hunk,
            apply_hunk_lines,
            preview_amend,
            amend_commit,
            preview_interactive,
            start_interactive,
            file_history,
            file_blame,
            selection_history,
            revision_tree,
            edit_commit_changes_in_memory,
            fetch_review_branch,
            initial_repository,
            discover_workspace,
            close_repository,
            workspace_repository_summary,
            open_release_page,
            open_repository,
            repository_status,
            git_diagnostics,
            submodules,
            update_submodules,
            add_submodule,
            sync_submodules,
            deinit_submodule,
            preview_clean,
            execute_clean,
            remote_prune,
            run_git_gc,
            lfs_status,
            lfs_action,
            bisect_status,
            bisect_start,
            bisect_step,
            bisect_reset,
            read_log,
            commit_details,
            generate_commit_message,
            create_patch,
            write_patch_file,
            multi_repository_log,
            multi_repository_sync,
            multi_repository_branches,
            multi_repository_branch_action,
            multi_repository_history_action,
            read_diff,
            save_worktree_file,
            open_in_editor,
            reveal_in_explorer,
            read_commit_review,
            read_review_worktree,
            local_history_list,
            local_history_capture,
            local_history_capture_background,
            local_history_read,
            local_history_preview_restore,
            local_history_restore,
            stage_paths,
            preview_discard,
            discard_changes,
            create_commit,
            read_commit_template,
            last_commit_message,
            undo_last_commit,
            open_in_terminal,
            init_repository,
            read_git_config,
            update_git_config,
            restore_file_from_revision,
            checkout_branch,
            create_branch,
            remote_action,
            save_stash,
            apply_stash,
            shelf_list,
            shelf_save,
            shelf_apply,
            shelf_rename,
            shelf_restore,
            shelf_delete,
            shelf_clean_deleted,
            shelf_export_patch,
            shelf_import_patch,
            create_worktree_patch,
            apply_worktree_patch,
            compare_branch,
            compare_revisions,
            start_history,
            preview_navigation,
            execute_navigation,
            recovery_overview,
            recover_navigation,
            read_reflog,
            create_recovery_branch,
            merge_overview,
            open_merge,
            save_merge,
            merge_operation,
            hosting::read::hosting_read,
            hosting::read::hosting_cancel_read,
            hosting::commands::hosting_login,
            hosting::oauth::hosting_oauth_start,
            hosting::oauth::hosting_oauth_open,
            hosting::oauth::hosting_oauth_finish,
            hosting::oauth::hosting_oauth_cancel,
            hosting::oauth::hosting_oauth_registration,
            hosting::commands::hosting_logout,
            hosting::commands::hosting_validate,
            hosting::commands::hosting_repository,
            hosting::commands::hosting_create_review,
            hosting::commands::hosting_change_state,
            hosting::commands::hosting_comment,
            hosting::commands::hosting_local_root,
            hosting::commands::hosting_clone,
            hosting::commands::hosting_review_mutation,
            hosting::commands::hosting_start_clone,
            hosting::commands::hosting_open_url
        ])
        .run(tauri::generate_context!())
        .expect("Could not start IdeaGitTool");
}
