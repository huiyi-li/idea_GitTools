use notify::{EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use std::ffi::OsStr;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::Emitter;
use tokio::sync::watch;

pub struct RepositoryWatcher {
    _watcher: RecommendedWatcher,
    task: tauri::async_runtime::JoinHandle<()>,
}

fn components(path: &Path) -> Vec<String> {
    path.components().filter_map(|component| match component {
        Component::Normal(name) => Some(if cfg!(windows) { name.to_string_lossy().to_lowercase() } else { name.to_string_lossy().into_owned() }),
        Component::Prefix(prefix) => {
            let raw = prefix.as_os_str().to_string_lossy();
            let normalized = if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
                format!(r"\\{unc}")
            } else {
                raw.strip_prefix(r"\\?\").unwrap_or(&raw).to_owned()
            };
            Some(normalized.to_lowercase())
        }
        _ => None,
    }).collect()
}

const SKIP_WORKTREE_DIRS: &[&str] = &[
    "node_modules",
    "target",
    "dist",
    ".venv",
    "venv",
    ".next",
    "build",
    "out",
    ".gradle",
    "__pycache__",
    ".cache",
    "vendor",
    ".nuxt",
    ".svelte-kit",
    ".turbo",
];

fn eq_part(os: &OsStr, target: &str) -> bool {
    if cfg!(windows) {
        os.to_str().is_some_and(|s| s.eq_ignore_ascii_case(target))
    } else {
        os == OsStr::new(target)
    }
}

fn is_internal_git_entry(part: &str) -> bool {
    matches!(
        part,
        "ideagittool-local-history" | "ideagittool-shelf" | "ideagittool-merge-drafts"
    ) || part.starts_with("ideagittool-discard-")
}

fn relevant_git_relative(first: Option<&str>, third: Option<&str>, last: Option<&str>) -> bool {
    if first.is_some_and(is_internal_git_entry)
        || (first == Some("worktrees") && third.is_some_and(is_internal_git_entry))
    {
        return false;
    }
    if last.is_some_and(|part| part.ends_with(".lock") || part.starts_with(".tmp")) {
        return false;
    }
    !first.is_some_and(|part| matches!(part, "objects" | "logs"))
}

fn relevant_path(
    path: &Path,
    worktree_root: Option<&[String]>,
    metadata_roots: &[Vec<String>],
) -> bool {
    if metadata_roots.is_empty() && worktree_root.is_none() {
        let mut after_git = false;
        let mut git_idx = 0usize;
        let mut first: Option<&str> = None;
        let mut third: Option<&str> = None;
        let mut last: Option<&str> = None;
        for component in path.components() {
            let Component::Normal(name) = component else {
                continue;
            };
            if !after_git {
                if eq_part(name, ".git") {
                    after_git = true;
                    continue;
                }
                if SKIP_WORKTREE_DIRS.iter().any(|dir| eq_part(name, dir)) {
                    return false;
                }
            } else {
                let text = name.to_str();
                if git_idx == 0 {
                    first = text;
                } else if git_idx == 2 {
                    third = text;
                }
                last = text;
                git_idx += 1;
            }
        }
        if !after_git {
            return true;
        }
        if cfg!(windows) {
            let f = first.map(str::to_ascii_lowercase);
            let t = third.map(str::to_ascii_lowercase);
            let l = last.map(str::to_ascii_lowercase);
            return relevant_git_relative(f.as_deref(), t.as_deref(), l.as_deref());
        }
        return relevant_git_relative(first, third, last);
    }

    let parts = components(path);
    let metadata_start = metadata_roots.iter().filter(|root| parts.starts_with(root)).map(Vec::len).max()
        .or_else(|| {
            let rel_start = worktree_root
                .filter(|root| parts.starts_with(root))
                .map(|root| root.len())
                .unwrap_or(0);
            parts[rel_start..]
                .iter()
                .position(|part| part == ".git")
                .map(|index| rel_start + index + 1)
        });
    let Some(start) = metadata_start else {
        let rel = worktree_root
            .filter(|root| parts.starts_with(root))
            .map(|root| &parts[root.len()..])
            .unwrap_or(&parts[..]);
        return !rel.iter().any(|part| SKIP_WORKTREE_DIRS.contains(&part.as_str()));
    };
    let relative = &parts[start..];
    relevant_git_relative(
        relative.first().map(String::as_str),
        relative.get(2).map(String::as_str),
        relative.last().map(String::as_str),
    )
}

fn relevant(
    event: &notify::Event,
    worktree_root: Option<&[String]>,
    metadata_roots: &[Vec<String>],
) -> bool {
    !matches!(event.kind, EventKind::Access(_))
        && event
            .paths
            .iter()
            .any(|path| relevant_path(path, worktree_root, metadata_roots))
}

impl RepositoryWatcher {
    pub fn new(paths: Vec<PathBuf>, root: String, app: tauri::AppHandle) -> Result<Self, String> {
        let (sender, mut receiver) = watch::channel(());
        let worktree_root = paths.first().map(|path| components(path));
        let metadata_roots: Vec<_> = paths.iter().skip(1).map(|path| components(path)).collect();
        let last_error_ms = AtomicU64::new(0);
        let mut watcher = notify::recommended_watcher(move |result: notify::Result<notify::Event>| {
            let should_notify = match result {
                Ok(event) => relevant(&event, worktree_root.as_deref(), &metadata_roots),
                Err(_) => {
                    let now = SystemTime::now()
                        .duration_since(UNIX_EPOCH)
                        .map(|d| d.as_millis() as u64)
                        .unwrap_or(0);
                    let prev = last_error_ms.load(Ordering::Relaxed);
                    if now.saturating_sub(prev) >= 3000 {
                        last_error_ms.store(now, Ordering::Relaxed);
                        true
                    } else {
                        false
                    }
                }
            };
            if should_notify {
                sender.send_replace(());
            }
        }).map_err(|error| error.to_string())?;
        for path in paths {
            watcher.watch(&path, RecursiveMode::Recursive).map_err(|error| error.to_string())?;
        }
        let task = tauri::async_runtime::spawn(async move {
            while receiver.changed().await.is_ok() {
                let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
                loop {
                    tokio::select! {
                        _ = tokio::time::sleep_until(deadline) => break,
                        _ = tokio::time::sleep(Duration::from_millis(600)) => break,
                        result = receiver.changed() => if result.is_err() { return; },
                    }
                }
                let _ = app.emit("repository-changed", &root);
            }
        });
        Ok(Self { _watcher: watcher, task })
    }
}

impl Drop for RepositoryWatcher {
    fn drop(&mut self) { self.task.abort(); }
}

#[cfg(test)]
mod tests {
    use super::*;
    use notify::event::{AccessKind, ModifyKind};

    #[test]
    fn history_and_temporary_metadata_writes_do_not_trigger_refresh() {
        for path in [
            "/repo/.git/ideagittool-local-history/file.snapshot",
            "/repo/.git/ideagittool-local-history/file.json",
            "/repo/.git/ideagittool-shelf/shelf.json",
            "/repo/.git/ideagittool-shelf/123.patch",
            "/repo/.git/index.lock",
            "/repo/.git/.tmp123",
            "/repo/.git/objects/aa/blob",
            "/repo/.git/logs/HEAD",
            "/repo/node_modules/pkg/index.js",
            "/repo/target/debug/app.exe",
            "/repo/dist/bundle.js",
            "/repo/.venv/lib/site.py",
        ] {
            assert!(!relevant_path(Path::new(path), None, &[]), "{path}");
        }
        for path in ["/repo/file.txt", "/repo/ideagittool-local-history/source.ts", "/repo/.git/index", "/repo/.git/HEAD", "/repo/.git/refs/heads/logs"] {
            assert!(relevant_path(Path::new(path), None, &[]), "{path}");
        }
    }

    #[test]
    fn ancestor_build_dir_does_not_hide_worktree_changes() {
        let root = components(Path::new("/build/my-repo"));
        assert!(relevant_path(
            Path::new("/build/my-repo/src/main.rs"),
            Some(&root),
            &[]
        ));
        assert!(!relevant_path(
            Path::new("/build/my-repo/target/debug/app.exe"),
            Some(&root),
            &[]
        ));
    }

    #[test]
    fn external_worktree_metadata_is_filtered_without_hiding_real_changes() {
        let roots = vec![components(Path::new("/metadata/custom.git/worktrees/test")), components(Path::new("/metadata/custom.git"))];
        for path in [
            "/metadata/custom.git/worktrees/test/ideagittool-local-history/a.json",
            "/metadata/custom.git/worktrees/test/ideagittool-merge-drafts/draft.json",
            "/metadata/custom.git/worktrees/test/ideagittool-discard-123/0",
            "/repo/.git/ideagittool-merge-drafts/draft.json",
            "/repo/.git/ideagittool-discard-xyz/0",
            "/metadata/custom.git/worktrees/test/logs/HEAD",
            "/metadata/custom.git/worktrees/test/index.lock",
        ] {
            assert!(!relevant_path(Path::new(path), None, &roots), "{path}");
        }
        assert!(relevant_path(Path::new("/metadata/custom.git/worktrees/test/index"), None, &roots));
        assert!(relevant_path(Path::new("/metadata/custom.git/refs/heads/main"), None, &roots));
        let renamed = notify::Event::new(EventKind::Modify(ModifyKind::Any)).add_path(PathBuf::from("/repo/.git/index.lock")).add_path(PathBuf::from("/repo/.git/index"));
        assert!(relevant(&renamed, None, &[]));
        let accessed = notify::Event::new(EventKind::Access(AccessKind::Any)).add_path(PathBuf::from("/repo/file.txt"));
        assert!(!relevant(&accessed, None, &[]));
        #[cfg(windows)]
        assert_eq!(
            components(Path::new(r"\\?\UNC\Server\Share\Repo\src\lib.rs")),
            components(Path::new(r"\\server\share\repo\src\lib.rs"))
        );
    }
}
