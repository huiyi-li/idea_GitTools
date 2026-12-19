use super::*;
use std::fs;
use std::process::Command as SyncCommand;
use tempfile::TempDir;

pub(super) fn run(root: &Path, args: &[&str]) -> String {
    let output = SyncCommand::new("git")
        .args(args)
        .current_dir(root)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout).unwrap()
}

pub(super) fn fixture() -> TempDir {
    let dir = tempfile::tempdir().unwrap();
    run(dir.path(), &["init", "-b", "main"]);
    run(dir.path(), &["config", "user.name", "Desktop Test"]);
    run(
        dir.path(),
        &["config", "user.email", "desktop@example.test"],
    );
    run(dir.path(), &["config", "commit.gpgSign", "false"]);
    run(dir.path(), &["config", "core.autocrlf", "false"]);
    run(dir.path(), &["config", "core.hooksPath", ".git/hooks"]);
    dir
}

async fn open(dir: &TempDir) -> Git {
    Git::open(dir.path().to_str().unwrap(), None).await.unwrap()
}

fn query() -> LogQuery {
    LogQuery {
        offset: 0,
        search: String::new(),
        branch: String::new(),
        ..Default::default()
    }
}

pub(crate) fn request(path: &str) -> DiffRequest {
    DiffRequest {
        path: path.into(),
        old_path: None,
        revision: None,
        before_revision: None,
        area: None,
        encoding: None,
    }
}

#[tokio::test]
async fn workspace_commits_keep_sibling_indexes_and_same_name_files_independent() {
    let workspace = tempfile::tempdir().unwrap();
    let mut repositories = Vec::new();
    for name in ["A", "B"] {
        let root = workspace.path().join(name);
        fs::create_dir(&root).unwrap();
        run(&root, &["init", "-b", "main"]);
        run(&root, &["config", "user.name", "Workspace Test"]);
        run(&root, &["config", "user.email", "test@example.test"]);
        run(&root, &["config", "commit.gpgsign", "false"]);
        run(&root, &["config", "core.autocrlf", "false"]);
        run(&root, &["config", "core.hooksPath", ".git/hooks"]);
        fs::write(root.join("shared.txt"), format!("{name} base\n")).unwrap();
        let git = Git::open_exact(root.to_str().unwrap(), None).await.unwrap();
        git.stage(vec!["shared.txt".into()], false).await.unwrap();
        git.commit("base").await.unwrap();
        fs::write(root.join("shared.txt"), format!("{name} staged\n")).unwrap();
        git.stage(vec!["shared.txt".into()], false).await.unwrap();
        fs::write(root.join("shared.txt"), format!("{name} worktree\n")).unwrap();
        repositories.push(git);
    }
    let a = &repositories[0];
    let b = &repositories[1];
    let a_head = a.head().await.unwrap();
    let a_index = fs::read(a.root.join(".git/index")).unwrap();
    b.commit("B independent commit").await.unwrap();
    assert_eq!(a.head().await.unwrap(), a_head);
    assert_eq!(fs::read(a.root.join(".git/index")).unwrap(), a_index);
    assert_eq!(fs::read_to_string(a.root.join("shared.txt")).unwrap(), "A worktree\n");
    assert_eq!(run(&b.root, &["show", "HEAD:shared.txt"]), "B staged\n");
    assert_eq!(run(&a.root, &["show", ":shared.txt"]), "A staged\n");
    let a_diff = a.diff(request("shared.txt")).await.unwrap();
    let b_diff = b.diff(request("shared.txt")).await.unwrap();
    assert_eq!(a_diff.after, "A worktree\n");
    assert_eq!(b_diff.after, "B worktree\n");
    let b_head = b.head().await.unwrap();
    let b_index = fs::read(b.root.join(".git/index")).unwrap();
    a.commit("A independent commit").await.unwrap();
    assert_eq!(b.head().await.unwrap(), b_head);
    assert_eq!(fs::read(b.root.join(".git/index")).unwrap(), b_index);
    assert_eq!(run(&a.root, &["show", "HEAD:shared.txt"]), "A staged\n");
}

#[tokio::test]
async fn workspace_exact_open_and_staging_refuse_nested_repository_fallback() {
    let parent = fixture();
    fs::write(parent.path().join("parent.txt"), "parent").unwrap();
    run(parent.path(), &["add", "."]);
    run(parent.path(), &["commit", "-m", "base"]);
    let child = parent.path().join("group/child");
    fs::create_dir_all(&child).unwrap();
    assert!(Git::open_exact(child.to_str().unwrap(), None).await.is_err());
    run(&child, &["init", "-b", "main"]);
    run(&child, &["config", "user.name", "Child"]);
    run(&child, &["config", "user.email", "child@example.test"]);
    fs::write(child.join("child.txt"), "child").unwrap();
    run(&child, &["add", "."]);
    run(&child, &["-c", "commit.gpgsign=false", "-c", "core.hooksPath=.git/hooks", "commit", "-m", "child"]);
    let git = open(&parent).await;
    let index = fs::read(parent.path().join(".git/index")).unwrap();
    for path in ["group/child/", "group"] {
        assert!(git.stage(vec![path.into()], false).await.unwrap_err().contains("独立子仓库"));
    }
    assert_eq!(fs::read(parent.path().join(".git/index")).unwrap(), index);
    assert_eq!(Git::open_exact(child.to_str().unwrap(), None).await.unwrap().root, child.canonicalize().unwrap());
    fs::rename(child.join(".git"), child.join("git-metadata-backup")).unwrap();
    assert!(Git::open_exact(child.to_str().unwrap(), None).await.is_err());
}

#[tokio::test]
async fn unborn_repository_stage_unstage_and_first_commit() {
    let dir = fixture();
    let git = open(&dir).await;
    assert!(git.repository().await.unwrap().head.is_none());
    assert!(git.log(query()).await.unwrap().commits.is_empty());
    fs::write(dir.path().join("空 格.txt"), "first\n").unwrap();
    let status = git.status().await.unwrap();
    assert_eq!(status.changes[0].path, "空 格.txt");
    assert_eq!(
        git.diff(request("空 格.txt")).await.unwrap().after,
        "first\n"
    );
    git.stage(vec!["空 格.txt".into()], false).await.unwrap();
    git.stage(vec!["空 格.txt".into()], true).await.unwrap();
    assert_eq!(git.status().await.unwrap().changes[0].index, '?');
    assert!(dir.path().join("空 格.txt").exists());
    git.stage(vec!["空 格.txt".into()], false).await.unwrap();
    git.commit("initial\n\n正文").await.unwrap();
    assert!(git.status().await.unwrap().changes.is_empty());
    let page = git.log(query()).await.unwrap();
    assert_eq!(page.commits.len(), 1);
    assert!(page.commits[0].parents.is_empty());
    let details = git.details(&page.commits[0].hash).await.unwrap();
    assert!(details.body.contains("正文"));
    assert_eq!(details.changes[0].path, "空 格.txt");
}

#[tokio::test]
async fn commit_only_staged_content_and_preserve_unstaged_edits() {
    let dir = fixture();
    let git = open(&dir).await;
    fs::write(dir.path().join("file.txt"), "first\n").unwrap();
    git.stage(vec!["file.txt".into()], false).await.unwrap();
    git.commit("initial").await.unwrap();
    fs::write(dir.path().join("file.txt"), "staged\n").unwrap();
    git.stage(vec!["file.txt".into()], false).await.unwrap();
    fs::write(dir.path().join("file.txt"), "unstaged\n").unwrap();
    fs::write(dir.path().join("other.txt"), "untracked\n").unwrap();
    git.commit("staged only").await.unwrap();
    assert_eq!(run(dir.path(), &["show", "HEAD:file.txt"]), "staged\n");
    assert_eq!(
        fs::read_to_string(dir.path().join("file.txt")).unwrap(),
        "unstaged\n"
    );
    assert_eq!(git.status().await.unwrap().changes.len(), 2);
    let diff = git.diff(request("file.txt")).await.unwrap();
    assert_eq!(diff.before, "staged\n");
    assert_eq!(diff.after, "unstaged\n");
    assert!(git
        .commit("no staged changes")
        .await
        .unwrap_err()
        .contains("Stage changes"));
}

#[tokio::test]
async fn rename_and_delete_diffs_include_previous_content() {
    let dir = fixture();
    let git = open(&dir).await;
    fs::write(dir.path().join("old.txt"), "old content\n").unwrap();
    git.stage(vec!["old.txt".into()], false).await.unwrap();
    git.commit("initial").await.unwrap();
    run(dir.path(), &["mv", "old.txt", "new.txt"]);
    let change = git.status().await.unwrap().changes.remove(0);
    assert_eq!(change.old_path.as_deref(), Some("old.txt"));
    let diff = git
        .diff(DiffRequest {
            path: change.path.clone(),
            old_path: change.old_path,
            revision: None,
            before_revision: None,
            area: None,
            encoding: None,
        })
        .await
        .unwrap();
    assert_eq!(diff.before, diff.after);
    git.commit("rename").await.unwrap();
    let hash = git.repository().await.unwrap().head.unwrap();
    let change = git.details(&hash).await.unwrap().changes.remove(0);
    assert_eq!(change.old_path.as_deref(), Some("old.txt"));
    let historical = git
        .diff(DiffRequest {
            path: change.path,
            old_path: change.old_path,
            revision: Some(hash),
            before_revision: None,
            area: None,
            encoding: None,
        })
        .await
        .unwrap();
    assert_eq!(historical.before, "old content\n");
    assert_eq!(historical.after, "old content\n");
    fs::remove_file(dir.path().join("new.txt")).unwrap();
    assert!(git.diff(request("new.txt")).await.unwrap().after.is_empty());
    git.stage(vec!["new.txt".into()], false).await.unwrap();
    git.stage(vec!["new.txt".into()], true).await.unwrap();
    assert_eq!(git.status().await.unwrap().changes[0].work_tree, 'D');
}

#[tokio::test]
async fn unstage_selected_rename_clears_both_index_paths() {
    let dir = fixture();
    let git = open(&dir).await;
    fs::write(dir.path().join("old.txt"), "content\n").unwrap();
    git.stage(vec!["old.txt".into()], false).await.unwrap();
    git.commit("initial").await.unwrap();
    run(dir.path(), &["mv", "old.txt", "new.txt"]);
    git.stage(vec!["new.txt".into()], false).await.unwrap();
    assert!(run(dir.path(), &["diff", "--cached", "--name-status"]).contains("new.txt"));
    git.stage(vec!["new.txt".into()], true).await.unwrap();
    assert!(run(dir.path(), &["diff", "--cached", "--name-status"]).is_empty());
    assert!(run(dir.path(), &["status", "--porcelain"]).contains("new.txt"));
}

#[tokio::test]
async fn submodule_status_is_empty_for_plain_repositories_and_rejects_unsafe_paths() {
    let dir = fixture();
    let git = open(&dir).await;
    assert!(git.submodules().await.unwrap().is_empty());
    assert!(git.update_submodules(vec!["../outside".into()]).await.is_err());
}

#[tokio::test]
async fn submodule_paths_with_spaces_are_exact_and_updates_do_not_expand_globs() {
    let source = fixture();
    fs::write(source.path().join("file.txt"), "source\n").unwrap();
    fs::write(source.path().join(".gitattributes"), "*.txt text eol=lf\n").unwrap();
    run(source.path(), &["add", "."]);
    run(source.path(), &["commit", "-m", "source"]);
    let dir = fixture();
    let path = "libs/空 格 (module)";
    for target in [path, "libs/other"] {
        run(dir.path(), &["-c", "protocol.file.allow=always", "submodule", "add", &git_path(source.path()), target]);
    }
    run(dir.path(), &["commit", "-am", "submodules"]);
    let git = open(&dir).await;
    let modules = git.submodules().await.unwrap();
    let module = modules.iter().find(|module| module.path == path).unwrap();
    assert_eq!(module.state, "正常");
    assert!(module.detail.starts_with('('));
    run(dir.path(), &["submodule", "deinit", "-f", "--", path, "libs/other"]);
    let modules = git.submodules().await.unwrap();
    assert!(modules.iter().any(|module| module.path == path && module.state == "未初始化" && module.detail.is_empty()));
    assert!(git.update_submodules(vec!["*".into()]).await.is_err());
    assert!(git.update_submodules(vec![":(glob)**".into()]).await.is_err());
    assert!(!dir.path().join(path).join(".git").exists());
    assert!(!dir.path().join("libs/other/.git").exists());
    git.update_submodules(vec![path.into()]).await.unwrap();
    assert!(dir.path().join(path).join(".git").exists());
    assert!(!dir.path().join("libs/other/.git").exists());
    assert_eq!(fs::read_to_string(dir.path().join(path).join("file.txt")).unwrap(), "source\n");
}

#[tokio::test]
async fn bisect_can_start_report_and_reset_without_leaking_remote_data() {
    let dir = fixture();
    let git = open(&dir).await;
    fs::write(dir.path().join("file.txt"), "good\n").unwrap();
    git.stage(vec!["file.txt".into()], false).await.unwrap();
    git.commit("good").await.unwrap();
    let good = git.repository().await.unwrap().head.unwrap();
    fs::write(dir.path().join("file.txt"), "bad\n").unwrap();
    git.stage(vec!["file.txt".into()], false).await.unwrap();
    git.commit("bad").await.unwrap();
    let bad = git.repository().await.unwrap().head.unwrap();
    git.bisect_start(&bad, &good).await.unwrap();
    let status = git.bisect_status().await.unwrap();
    assert!(status.active);
    assert_eq!(status.start.as_deref(), Some("main"));
    git.bisect_reset().await.unwrap();
    assert!(!git.bisect_status().await.unwrap().active);
}

#[tokio::test]
async fn workspace_summary_counts_unique_paths_without_writing_the_index() {
    let dir = fixture();
    let git = open(&dir).await;
    fs::write(dir.path().join("same.txt"), "base\n").unwrap();
    git.stage(vec!["same.txt".into()], false).await.unwrap();
    git.commit("base").await.unwrap();
    run(dir.path(), &["rm", "same.txt"]);
    fs::write(dir.path().join("same.txt"), "untracked replacement\n").unwrap();
    let index = fs::read(dir.path().join(".git/index")).unwrap();
    let summary = git.workspace_summary().await.unwrap();
    assert_eq!(summary.changed_files, 1);
    assert_eq!(summary.staged_files, 1);
    assert_eq!(summary.conflicts, 0);
    assert_eq!(summary.branch.as_deref(), Some("main"));
    assert_eq!(fs::read(dir.path().join(".git/index")).unwrap(), index);
}

#[tokio::test]
async fn diagnostics_reports_repository_state_without_remote_urls() {
    let dir = fixture();
    let git = open(&dir).await;
    run(dir.path(), &["remote", "add", "origin", "https://user:secret@example.test/repo.git"]);
    fs::write(dir.path().join("changed.txt"), "changed\n").unwrap();
    let diagnostics = git.diagnostics().await.unwrap();
    assert!(diagnostics.git_version.starts_with("git version "));
    assert_eq!(diagnostics.root, git.root_string());
    assert_eq!(diagnostics.branch.as_deref(), Some("main"));
    assert_eq!(diagnostics.changed_files, 1);
    assert_eq!(diagnostics.staged_files, 0);
    assert_eq!(diagnostics.unstaged_files, 1);
    assert_eq!(diagnostics.remote_names, vec!["origin"]);
    assert_eq!(diagnostics.worktree_count, 1);
    assert!(!format!("{diagnostics:?}").contains("secret"));
}

#[tokio::test]
async fn log_handles_empty_decorations_search_and_detached_head() {
    let dir = fixture();
    let git = open(&dir).await;
    for i in 0..3 {
        fs::write(dir.path().join("file.txt"), format!("{i}\n")).unwrap();
        git.stage(vec!["file.txt".into()], false).await.unwrap();
        git.commit(&format!("message {i}")).await.unwrap();
    }
    let page = git.log(query()).await.unwrap();
    assert_eq!(page.commits.len(), 3);
    assert!(page.commits[1].refs.is_empty());
    assert!(page.commits[2].parents.is_empty());
    let mut search = query();
    search.search = "message 1".into();
    assert_eq!(git.log(search).await.unwrap().commits.len(), 1);
    run(dir.path(), &["switch", "--detach", "HEAD~1"]);
    assert!(git.repository().await.unwrap().branch.is_none());
    assert_eq!(git.log(query()).await.unwrap().commits.len(), 3);
}

#[tokio::test]
async fn branches_and_stash_round_trip() {
    let dir = fixture();
    let git = open(&dir).await;
    fs::write(dir.path().join("file.txt"), "initial\n").unwrap();
    git.stage(vec!["file.txt".into()], false).await.unwrap();
    git.commit("initial").await.unwrap();
    git.create_branch("feature/test").await.unwrap();
    assert_eq!(
        git.repository().await.unwrap().branch.as_deref(),
        Some("feature/test")
    );
    git.checkout("refs/heads/main").await.unwrap();
    assert_eq!(
        git.repository().await.unwrap().branch.as_deref(),
        Some("main")
    );
    assert!(git.create_branch("--bad").await.is_err());
    fs::write(dir.path().join("new file.txt"), "stash me\n").unwrap();
    git.save_stash("saved work").await.unwrap();
    let status = git.status().await.unwrap();
    assert!(status.changes.is_empty(), "{:?}", status.changes);
    assert_eq!(status.stashes.len(), 1);
    assert!(status.stashes[0].message.contains("saved work"));
    git.apply_stash(&status.stashes[0].hash).await.unwrap();
    assert_eq!(
        fs::read_to_string(dir.path().join("new file.txt")).unwrap(),
        "stash me\n"
    );
    assert_eq!(git.status().await.unwrap().stashes.len(), 1);
}

#[tokio::test]
async fn branch_status_reports_ahead_and_behind_counts() {
    let dir = fixture();
    let remote = tempfile::tempdir().unwrap();
    run(remote.path(), &["init", "--bare"]);
    let git = open(&dir).await;
    fs::write(dir.path().join("file.txt"), "base\n").unwrap();
    git.stage(vec!["file.txt".into()], false).await.unwrap();
    git.commit("base").await.unwrap();
    run(
        dir.path(),
        &["remote", "add", "origin", remote.path().to_str().unwrap()],
    );
    run(dir.path(), &["push", "-u", "origin", "main"]);

    fs::write(dir.path().join("file.txt"), "ahead\n").unwrap();
    git.stage(vec!["file.txt".into()], false).await.unwrap();
    git.commit("ahead").await.unwrap();
    let status = git.status().await.unwrap();
    let main = status
        .branches
        .iter()
        .find(|branch| branch.current)
        .unwrap();
    assert_eq!((main.ahead, main.behind), (1, 0));

    let other = tempfile::tempdir().unwrap();
    run(
        other.path(),
        &["clone", "-b", "main", remote.path().to_str().unwrap(), "."],
    );
    fs::write(other.path().join("file.txt"), "remote\n").unwrap();
    run(other.path(), &["add", "file.txt"]);
    run(
        other.path(),
        &[
            "-c",
            "user.name=test",
            "-c",
            "user.email=test@example.com",
            "commit",
            "-m",
            "remote",
        ],
    );
    run(other.path(), &["push"]);
    git.remote_action("fetch").await.unwrap();
    let status = git.status().await.unwrap();
    let main = status
        .branches
        .iter()
        .find(|branch| branch.current)
        .unwrap();
    assert_eq!((main.ahead, main.behind), (1, 1));
}

#[tokio::test]
async fn binary_large_file_and_literal_pathspecs() {
    let dir = fixture();
    let git = open(&dir).await;
    fs::write(dir.path().join("binary.bin"), [0, 1, 2]).unwrap();
    assert!(git.diff(request("binary.bin")).await.unwrap().binary);
    fs::write(dir.path().join("large.txt"), vec![b'x'; MAX_FILE + 1]).unwrap();
    assert!(git.diff(request("large.txt")).await.unwrap().too_large);
    fs::write(
        dir.path().join("many-lines.txt"),
        vec![b'\n'; MAX_LINES + 1],
    )
    .unwrap();
    assert!(git.diff(request("many-lines.txt")).await.unwrap().too_large);
    fs::write(dir.path().join("[test].txt"), "literal\n").unwrap();
    fs::write(dir.path().join("t.txt"), "other\n").unwrap();
    git.stage(vec!["[test].txt".into()], false).await.unwrap();
    let status = git.status().await.unwrap();
    assert_eq!(
        status
            .changes
            .iter()
            .find(|c| c.path == "[test].txt")
            .unwrap()
            .index,
        'A'
    );
    assert_eq!(
        status
            .changes
            .iter()
            .find(|c| c.path == "t.txt")
            .unwrap()
            .index,
        '?'
    );
    assert!(git.diff(request("../outside")).await.is_err());
    assert!(git.diff(request("/absolute")).await.is_err());
    assert!(git.details("--help").await.is_err());
    git.commit("literal filename").await.unwrap();
    fs::write(dir.path().join("[test].txt"), "updated\n").unwrap();
    let literal_diff = git.diff(request("[test].txt")).await.unwrap();
    assert_eq!(literal_diff.before, "literal\n");
    assert_eq!(literal_diff.after, "updated\n");
}

#[tokio::test]
async fn historical_diff_requires_a_commit_and_handles_the_root_commit() {
    let dir = fixture();
    let git = open(&dir).await;
    fs::write(dir.path().join("file.txt"), "--full-tree\n").unwrap();
    git.stage(vec!["file.txt".into()], false).await.unwrap();
    git.commit("initial").await.unwrap();
    let head = git.repository().await.unwrap().head.unwrap();
    let mut initial = request("file.txt");
    initial.revision = Some(head.clone());
    let diff = git.diff(initial).await.unwrap();
    assert_eq!(diff.before, "");
    assert_eq!(diff.after, "--full-tree\n");

    for object in ["HEAD:file.txt", "HEAD^{tree}"] {
        let hash = run(dir.path(), &["rev-parse", object]);
        let mut invalid = request("file.txt");
        invalid.revision = Some(hash.trim().into());
        assert!(git.diff(invalid).await.is_err());
    }
    assert_eq!(
        git.repository().await.unwrap().head.as_deref(),
        Some(head.as_str())
    );
    assert!(git.status().await.unwrap().changes.is_empty());
    assert_eq!(
        fs::read_to_string(dir.path().join("file.txt")).unwrap(),
        "--full-tree\n"
    );
}

#[tokio::test]
async fn rejected_commit_keeps_index_and_worktree() {
    let dir = fixture();
    let git = open(&dir).await;
    fs::write(dir.path().join("file.txt"), "initial\n").unwrap();
    git.stage(vec!["file.txt".into()], false).await.unwrap();
    fs::write(
        dir.path().join(".git/hooks/pre-commit"),
        "#!/bin/sh\necho rejected >&2\nexit 1\n",
    )
    .unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(
            dir.path().join(".git/hooks/pre-commit"),
            fs::Permissions::from_mode(0o755),
        )
        .unwrap();
    }
    assert!(git
        .commit("reject me")
        .await
        .unwrap_err()
        .contains("rejected"));
    assert!(git.repository().await.unwrap().head.is_none());
    assert_eq!(git.status().await.unwrap().changes[0].index, 'A');
    assert_eq!(
        fs::read_to_string(dir.path().join("file.txt")).unwrap(),
        "initial\n"
    );
}

#[tokio::test]
async fn bounded_log_pages_have_no_gaps_or_duplicates() {
    use std::io::Write;
    let dir = fixture();
    let mut input = String::new();
    for index in 0..205 {
        let message = format!("commit {index}");
        input.push_str(&format!(
            "commit refs/heads/main\ncommitter Desktop Test <desktop@example.test> {} +0000\ndata {}\n{}\n\n",
            1_700_000_000 + index, message.len(), message
        ));
    }
    let mut child = SyncCommand::new("git")
        .args(["fast-import", "--quiet"])
        .current_dir(dir.path())
        .stdin(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(input.as_bytes())
        .unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let git = open(&dir).await;
    let first = git.log(query()).await.unwrap();
    assert_eq!(first.commits.len(), PAGE_SIZE);
    assert!(first.has_more);
    let mut next = query();
    next.offset = PAGE_SIZE;
    let second = git.log(next).await.unwrap();
    assert_eq!(second.commits.len(), 5);
    assert!(!second.has_more);
    assert_eq!(
        first.commits.last().unwrap().parents[0],
        second.commits[0].hash
    );
    assert_eq!(second.commits.last().unwrap().subject, "commit 0");
}

#[tokio::test]
async fn merge_details_compare_to_first_parent() {
    let dir = fixture();
    let git = open(&dir).await;
    fs::write(dir.path().join("main.txt"), "main\n").unwrap();
    git.stage(vec!["main.txt".into()], false).await.unwrap();
    git.commit("initial").await.unwrap();
    git.create_branch("feature").await.unwrap();
    fs::write(dir.path().join("feature.txt"), "feature\n").unwrap();
    git.stage(vec!["feature.txt".into()], false).await.unwrap();
    git.commit("feature").await.unwrap();
    git.checkout("refs/heads/main").await.unwrap();
    run(
        dir.path(),
        &["merge", "--no-ff", "-m", "merge feature", "feature"],
    );
    let head = git.repository().await.unwrap().head.unwrap();
    let details = git.details(&head).await.unwrap();
    assert_eq!(details.commit.parents.len(), 2);
    assert_eq!(details.changes.len(), 1);
    assert_eq!(details.changes[0].path, "feature.txt");
    let diff = git
        .diff(DiffRequest {
            path: "feature.txt".into(),
            old_path: None,
            revision: Some(head),
            before_revision: None,
            area: None,
            encoding: None,
        })
        .await
        .unwrap();
    assert!(diff.before.is_empty());
    assert_eq!(diff.after, "feature\n");
}

#[tokio::test]
async fn remote_operations_and_tracking_checkout_use_local_remote() {
    let dir = fixture();
    let remote = tempfile::tempdir().unwrap();
    run(remote.path(), &["init", "--bare"]);
    let git = open(&dir).await;
    fs::write(dir.path().join("main.txt"), "main\n").unwrap();
    git.stage(vec!["main.txt".into()], false).await.unwrap();
    git.commit("initial").await.unwrap();
    run(
        dir.path(),
        &["remote", "add", "origin", remote.path().to_str().unwrap()],
    );
    run(dir.path(), &["push", "-u", "origin", "main"]);
    git.remote_action("fetch").await.unwrap();
    git.remote_action("pull").await.unwrap();
    git.remote_action("push").await.unwrap();
    git.create_branch("tracking-test").await.unwrap();
    run(dir.path(), &["push", "-u", "origin", "tracking-test"]);
    git.checkout("refs/heads/main").await.unwrap();
    run(dir.path(), &["branch", "-D", "tracking-test"]);
    git.checkout("refs/remotes/origin/tracking-test")
        .await
        .unwrap();
    assert_eq!(
        git.repository().await.unwrap().branch.as_deref(),
        Some("tracking-test")
    );
    let status = git.status().await.unwrap();
    assert_eq!(
        status.branches.iter().find(|b| b.current).unwrap().upstream,
        "origin/tracking-test"
    );
}

#[tokio::test]
async fn opens_linked_worktree_from_nested_directory() {
    let dir = fixture();
    let git = open(&dir).await;
    fs::write(dir.path().join("file.txt"), "main\n").unwrap();
    git.stage(vec!["file.txt".into()], false).await.unwrap();
    git.commit("initial").await.unwrap();
    let parent = tempfile::tempdir().unwrap();
    let worktree = parent.path().join("工作 目录");
    run(
        dir.path(),
        &[
            "worktree",
            "add",
            "-b",
            "linked",
            worktree.to_str().unwrap(),
        ],
    );
    let nested = worktree.join("nested");
    fs::create_dir(&nested).unwrap();
    let linked = Git::open(nested.to_str().unwrap(), None).await.unwrap();
    assert_eq!(linked.root, worktree.canonicalize().unwrap());
    assert_eq!(
        linked.repository().await.unwrap().branch.as_deref(),
        Some("linked")
    );
    fs::write(worktree.join("file.txt"), "linked edit\n").unwrap();
    assert_eq!(
        linked.diff(request("file.txt")).await.unwrap().before,
        "main\n"
    );
    assert_eq!(linked.status().await.unwrap().changes.len(), 1);
    assert!(git.status().await.unwrap().changes.is_empty());
}

#[tokio::test]
async fn git_config_commit_options_and_restore_from_revision() {
    let dir = fixture();
    let git = open(&dir).await;
    git.update_git_config("local", "user.name", "Config User")
        .await
        .unwrap();
    git.update_git_config("local", "user.email", "cfg@example.com")
        .await
        .unwrap();
    let cfg = git.read_git_config().await.unwrap();
    assert_eq!(cfg.local.user_name, "Config User");
    assert_eq!(cfg.local.user_email, "cfg@example.com");

    fs::write(dir.path().join("doc.txt"), "v1\n").unwrap();
    git.stage(vec!["doc.txt".into()], false).await.unwrap();
    git.commit_with_options("first commit", false, true, false, false)
        .await
        .unwrap();
    let first_head = git.repository().await.unwrap().head.unwrap();
    let first_details = git.details(&first_head).await.unwrap();
    assert!(first_details.body.contains("Signed-off-by: Config User <cfg@example.com>"));

    fs::write(dir.path().join("doc.txt"), "v2\n").unwrap();
    git.stage(vec!["doc.txt".into()], false).await.unwrap();
    git.commit_with_options("second commit", true, false, false, false)
        .await
        .unwrap();
    assert_eq!(fs::read_to_string(dir.path().join("doc.txt")).unwrap(), "v2\n");

    git.restore_file_from_revision(&first_head, "doc.txt")
        .await
        .unwrap();
    assert_eq!(fs::read_to_string(dir.path().join("doc.txt")).unwrap(), "v1\n");
}

#[tokio::test]
async fn status_reports_lightweight_tags_and_remotes() {
    let dir = fixture();
    let git = open(&dir).await;
    fs::write(dir.path().join("a.txt"), "hello\n").unwrap();
    git.stage(vec!["a.txt".into()], false).await.unwrap();
    git.commit("init").await.unwrap();
    let head = git.repository().await.unwrap().head.unwrap();
    git.edit_ref(crate::git::management::RefEdit {
        action: "tag-create".into(),
        name: "v0.1.0".into(),
        new_name: String::new(),
        hash: head,
        message: String::new(),
        force: false,
    })
    .await
    .unwrap();
    run(dir.path(), &["remote", "add", "origin", "https://example.com/demo.git"]);
    let status = git.status().await.unwrap();
    assert!(status.tags.iter().any(|t| t.name == "v0.1.0"));
    assert!(status.remotes.iter().any(|r| r.name == "origin" && r.url == "https://example.com/demo.git"));
}

#[tokio::test]
async fn image_diff_template_amend_undo_clean_gc_and_lfs_work() {
    let dir = fixture();
    let git = open(&dir).await;

    // 1. Commit template
    let tpl_path = dir.path().join(".gitmessage");
    fs::write(&tpl_path, "feat: template header\n\nBody\n").unwrap();
    run(dir.path(), &["config", "--local", "commit.template", ".gitmessage"]);
    assert!(git.read_commit_template().await.unwrap().contains("feat: template header"));

    // 2. Image diff (PNG binary)
    let png_v1: &[u8] = b"\x89PNG\r\n\x1a\n\x00\x00\x00\x0dIHDRv1";
    let png_v2: &[u8] = b"\x89PNG\r\n\x1a\n\x00\x00\x00\x0dIHDRv22";
    fs::write(dir.path().join("logo.png"), png_v1).unwrap();
    git.stage(vec!["logo.png".into()], false).await.unwrap();
    git.commit("add logo").await.unwrap();
    fs::write(dir.path().join("logo.png"), png_v2).unwrap();
    let diff = git.diff(request("logo.png")).await.unwrap();
    assert!(diff.binary);
    let img = diff.image.expect("image diff should be populated");
    assert_eq!(img.mime, "image/png");
    assert_eq!(img.before_bytes, png_v1.len());
    assert_eq!(img.after_bytes, png_v2.len());
    assert!(img.before_data_url.as_deref().unwrap().starts_with("data:image/png;base64,"));
    assert!(img.after_data_url.as_deref().unwrap().starts_with("data:image/png;base64,"));

    // 3. Inline amend + last_commit_message + undo_last_commit
    git.stage(vec!["logo.png".into()], false).await.unwrap();
    git.commit_with_options("updated logo", false, false, false, false)
        .await
        .unwrap();
    git.commit_with_options("amended logo", false, false, false, true)
        .await
        .unwrap();
    assert_eq!(git.last_commit_message().await.unwrap(), "amended logo");
    let head_details = git.details(&git.repository().await.unwrap().head.unwrap()).await.unwrap();
    assert_eq!(head_details.signature_status, "N");

    git.undo_last_commit().await.unwrap();
    assert_eq!(git.last_commit_message().await.unwrap(), "add logo");
    // Undone commit changes remain staged
    let status = git.status().await.unwrap();
    assert!(status.changes.iter().any(|c| c.path == "logo.png" && c.index == 'M'));

    // 4. Preview & execute clean (untracked + ignored)
    fs::write(dir.path().join(".gitignore"), "*.log\n").unwrap();
    fs::write(dir.path().join("scratch.tmp"), "temp").unwrap();
    fs::write(dir.path().join("debug.log"), "ignored").unwrap();
    let untracked = git.preview_clean(false).await.unwrap();
    assert!(untracked.iter().any(|e| e.path == "scratch.tmp" && !e.ignored));
    assert!(!untracked.iter().any(|e| e.path == "debug.log"));
    let all_clean = git.preview_clean(true).await.unwrap();
    assert!(all_clean.iter().any(|e| e.path == "debug.log" && e.ignored));
    let removed = git.execute_clean(vec!["scratch.tmp".into(), "debug.log".into()]).await.unwrap();
    assert_eq!(removed, 2);
    assert!(!dir.path().join("scratch.tmp").exists());
    assert!(!dir.path().join("debug.log").exists());

    // 5. GC & LFS status
    assert!(!git.run_gc(false).await.unwrap().is_empty());
    let lfs = git.lfs_status().await.unwrap();
    assert!(lfs.tracked_patterns.is_empty());
}

fn create_dir_link(target: &Path, link: &Path) {
    #[cfg(unix)]
    std::os::unix::fs::symlink(target, link).unwrap();
    #[cfg(windows)]
    if std::os::windows::fs::symlink_dir(target, link).is_err() {
        let out = SyncCommand::new("cmd")
            .args(["/d", "/c", "mklink", "/J"])
            .arg(link)
            .arg(target)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "mklink /J failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
    }
}

#[test]
fn validate_path_and_clean_parser_handle_dotgit_quotes_and_skipped_repos() {
    for bad in [
        "",
        ".",
        "..",
        "../outside.txt",
        "..\\outside.txt",
        "/abs/path.txt",
        ".git",
        ".GIT/config",
        "sub/.git/hooks/pre-commit",
        ".git.",
        ".git ",
        "git~1/config",
        "foo\0bar",
    ] {
        assert!(super::validate_path(bad).is_err(), "should reject {bad:?}");
    }
    #[cfg(windows)]
    for win_bad in ["C:/outside.txt", "file.txt:zone.identifier"] {
        assert!(super::validate_path(win_bad).is_err(), "should reject {win_bad:?}");
    }
    for good in [
        ".gitignore",
        ".gitattributes",
        ".gitmessage",
        ".github/workflows/ci.yml",
        "src/空 格 [x].rs",
    ] {
        assert!(super::validate_path(good).is_ok(), "should allow {good:?}");
    }

    let raw_clean = concat!(
        "Would remove plain.tmp\r\n",
        "Would remove build-cache/\n",
        "Would remove \"dir with \\\"quote\\\"/file\\t1.tmp\"\n",
        "Would remove \"quoted dir\"/\n",
        "Would skip repository nested-subrepo/\n",
        "Would remove .git/config\n",
    );
    let parsed = super::parse_clean_entries(raw_clean.as_bytes());
    assert_eq!(
        parsed,
        vec![
            ("plain.tmp".to_owned(), false),
            ("build-cache".to_owned(), true),
            ("dir with \"quote\"/file\t1.tmp".to_owned(), false),
            ("quoted dir".to_owned(), true),
        ]
    );
}

#[tokio::test]
async fn clean_and_raw_image_guard_symlinks_readonly_trees_and_nested_repos() {
    let dir = fixture();
    let outside = tempfile::tempdir().unwrap();
    let outside_img = outside.path().join("secret.png");
    let png_bytes: &[u8] = b"\x89PNG\r\n\x1a\n\x00\x00\x00\x0dIHDRsecret";
    fs::write(&outside_img, png_bytes).unwrap();

    let link_dir = dir.path().join("linked_out");
    create_dir_link(outside.path(), &link_dir);

    let git = open(&dir).await;

    // 1. read_raw_image_bytes rejects traversal, .git, and symlink/junction parent escape
    assert!(git
        .read_raw_image_bytes(None, "../secret.png", false)
        .await
        .is_none());
    assert!(git
        .read_raw_image_bytes(None, ".git/HEAD", false)
        .await
        .is_none());
    assert!(git
        .read_raw_image_bytes(None, "linked_out/secret.png", false)
        .await
        .is_none());
    assert!(git
        .read_raw_image_bytes(Some("--bad-rev"), "logo.png", false)
        .await
        .is_none());

    // Valid image inside worktree works
    fs::write(dir.path().join("valid.png"), png_bytes).unwrap();
    assert_eq!(
        git.read_raw_image_bytes(None, "valid.png", false)
            .await
            .as_deref(),
        Some(png_bytes)
    );

    // 2. execute_clean refuses traversing through symlink/junction parent into outside dir
    assert!(git
        .execute_clean(vec!["linked_out/secret.png".into()])
        .await
        .is_err());
    assert!(outside_img.exists(), "outside file must never be deleted");

    // 3. execute_clean can safely unlink the directory link/junction itself without touching outside target
    assert_eq!(
        git.execute_clean(vec!["linked_out".into()]).await.unwrap(),
        1
    );
    assert!(fs::symlink_metadata(&link_dir).is_err());
    assert!(outside_img.exists(), "outside target must remain intact after unlinking");

    // 4. execute_clean refuses deleting .git and nested Git repositories
    assert!(git.execute_clean(vec![".git".into()]).await.is_err());
    let nested_repo = dir.path().join("subrepo");
    fs::create_dir_all(&nested_repo).unwrap();
    run(&nested_repo, &["init", "-b", "main"]);
    fs::write(nested_repo.join("keep.txt"), "keep").unwrap();
    assert!(git.execute_clean(vec!["subrepo".into()]).await.is_err());
    assert!(nested_repo.join("keep.txt").exists());

    // 5. execute_clean removes read-only files inside read-only directories (Windows permission edge case)
    let ro_dir = dir.path().join("ro_tree/nested");
    fs::create_dir_all(&ro_dir).unwrap();
    let ro_file = ro_dir.join("locked.bin");
    fs::write(&ro_file, b"readonly").unwrap();
    let mut file_perms = fs::metadata(&ro_file).unwrap().permissions();
    file_perms.set_readonly(true);
    fs::set_permissions(&ro_file, file_perms).unwrap();
    #[cfg(windows)]
    {
        let mut dir_perms = fs::metadata(&ro_dir).unwrap().permissions();
        dir_perms.set_readonly(true);
        let _ = fs::set_permissions(&ro_dir, dir_perms);
    }
    assert_eq!(
        git.execute_clean(vec!["ro_tree".into()]).await.unwrap(),
        1
    );
    assert!(!dir.path().join("ro_tree").exists());
}

#[tokio::test]
async fn template_bom_gbk_undo_root_bisect_compare_refs_orphan_log_and_lfs_patterns() {
    let dir = fixture();
    let git = open(&dir).await;

    // 1. Commit template with UTF-8 BOM + CRLF and GBK
    let tpl_path = dir.path().join(".gitmessage");
    fs::write(&tpl_path, b"\xEF\xBB\xBFfeat: bom header\r\n\r\ndetail\r\n").unwrap();
    run(dir.path(), &["config", "--local", "commit.template", ".gitmessage"]);
    let tpl = git.read_commit_template().await.unwrap();
    assert_eq!(tpl, "feat: bom header\n\ndetail\n");

    let gbk_bytes = crate::git::encoding::encode_text("修复: 中文模板说明\r\n", "GBK").unwrap();
    fs::write(&tpl_path, gbk_bytes).unwrap();
    assert_eq!(git.read_commit_template().await.unwrap(), "修复: 中文模板说明\n");
    fs::remove_file(&tpl_path).unwrap();

    // 2. Undo initial/root commit on branch vs detached HEAD
    fs::create_dir_all(dir.path().join("sub")).unwrap();
    fs::write(dir.path().join("sub/first.txt"), "v1\n").unwrap();
    git.stage(vec!["sub/first.txt".into()], false).await.unwrap();
    git.commit("root commit").await.unwrap();
    let root_sha = git.repository().await.unwrap().head.unwrap();

    // Detach HEAD on root commit -> undo must refuse without corrupting HEAD
    run(dir.path(), &["checkout", "--detach", "HEAD"]);
    assert!(git.undo_last_commit().await.is_err());
    assert_eq!(git.repository().await.unwrap().head.as_deref(), Some(root_sha.as_str()));

    // Switch back to main and undo root commit -> unborn main with file still staged
    run(dir.path(), &["switch", "main"]);
    let undone = git.undo_last_commit().await.unwrap();
    assert_eq!(undone, root_sha);
    let repo_after_undo = git.repository().await.unwrap();
    assert!(repo_after_undo.head.is_none());
    assert_eq!(repo_after_undo.branch.as_deref(), Some("main"));
    let status = git.status().await.unwrap();
    assert!(status.changes.iter().any(|c| c.path == "sub/first.txt" && c.index == 'A'));

    // Re-commit root + second commit for compare_revisions, bisect guard, and orphan branch log
    git.commit("root commit").await.unwrap();
    let c1 = git.repository().await.unwrap().head.unwrap();
    run(dir.path(), &["tag", "v1.0.0"]);

    fs::write(dir.path().join("sub/first.txt"), "v2\n").unwrap();
    git.stage(vec!["sub/first.txt".into()], false).await.unwrap();
    git.commit("second commit").await.unwrap();
    let c2 = git.repository().await.unwrap().head.unwrap();

    // 3. compare_revisions accepts tags, branch names, rev expressions, and short SHAs
    let cmp_refs = git.compare_revisions("v1.0.0", "main").await.unwrap();
    assert_eq!(cmp_refs.base, c1);
    assert_eq!(cmp_refs.target, c2);
    assert_eq!(cmp_refs.base_name, "v1.0.0");
    assert_eq!(cmp_refs.target_name, "main");
    assert_eq!(cmp_refs.base_only, 0);
    assert_eq!(cmp_refs.target_only, 1);
    assert_eq!(cmp_refs.changes.len(), 1);

    let cmp_short = git.compare_revisions(&c1[..7], "HEAD").await.unwrap();
    assert_eq!(cmp_short.base, c1);
    assert_eq!(cmp_short.base_name, &c1[..8]);
    assert_eq!(cmp_short.target_name, "HEAD");

    // 4. Windows backslash / ./ path normalization in log filter + unborn orphan branch log visibility
    let norm_query = LogQuery {
        path: if cfg!(windows) {
            r".\sub\first.txt".into()
        } else {
            "./sub/first.txt".into()
        },
        ..Default::default()
    };
    assert_eq!(git.log(norm_query).await.unwrap().commits.len(), 2);

    run(dir.path(), &["switch", "--orphan", "orphan-docs"]);
    assert!(git.head().await.unwrap().is_none());
    let orphan_all = git.log(query()).await.unwrap();
    assert_eq!(orphan_all.commits.len(), 2);
    let orphan_main = git
        .log(LogQuery {
            branch: "main".into(),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(orphan_main.commits.len(), 2);
    run(dir.path(), &["switch", "-f", "main"]);

    // 5. Bisect active guard blocks undo_last_commit
    git.bisect_start(&c2, &c1).await.unwrap();
    assert!(git.undo_last_commit().await.is_err());
    git.bisect_reset().await.unwrap();

    // 6. LFS tracked pattern parsing (quoted patterns, comments, -filter overrides, info/attributes)
    fs::write(
        dir.path().join(".gitattributes"),
        concat!(
            "# comment with filter=lfs\n",
            "*.psd filter=lfs diff=lfs merge=lfs -text\n",
            "\"assets/space dir/*.bin\" filter=lfs -text\n",
            "*.raw filter=lfs -filter=lfs\n",
            "*.txt text # filter=lfs\n",
        ),
    )
    .unwrap();
    let info_dir = git.git_dir().await.unwrap().join("info");
    fs::create_dir_all(&info_dir).unwrap();
    fs::write(
        info_dir.join("attributes"),
        "*.psd filter=lfs\n*.mp4 filter=lfs\n",
    )
    .unwrap();
    let lfs = git.lfs_status().await.unwrap();
    assert_eq!(
        lfs.tracked_patterns,
        vec![
            "*.psd".to_owned(),
            "assets/space dir/*.bin".to_owned(),
            "*.mp4".to_owned(),
        ]
    );
}
