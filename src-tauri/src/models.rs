use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Repository {
    pub root: String,
    pub name: String,
    pub branch: Option<String>,
    pub head: Option<String>,
    pub operation: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Change {
    pub path: String,
    pub old_path: Option<String>,
    pub index: char,
    pub work_tree: char,
    pub conflict: bool,
}

#[derive(Clone, Debug, Serialize)]
pub struct Branch {
    pub name: String,
    pub full: String,
    pub hash: String,
    pub current: bool,
    pub remote: bool,
    pub upstream: String,
    pub ahead: usize,
    pub behind: usize,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct Stash {
    pub reference: String,
    pub hash: String,
    pub message: String,
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
pub struct TagSummary {
    pub name: String,
    pub hash: String,
    pub subject: String,
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
pub struct RemoteSummary {
    pub name: String,
    pub url: String,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitConfigValues {
    pub user_name: String,
    pub user_email: String,
    pub autocrlf: String,
    pub pull_rebase: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitConfigSummary {
    pub local: GitConfigValues,
    pub global: GitConfigValues,
}

#[derive(Clone, Debug, Serialize)]
pub struct Status {
    pub repository: Repository,
    pub changes: Vec<Change>,
    pub branches: Vec<Branch>,
    pub stashes: Vec<Stash>,
    pub tags: Vec<TagSummary>,
    pub remotes: Vec<RemoteSummary>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubmoduleStatus {
    pub path: String,
    pub commit: String,
    pub state: String,
    pub detail: String,
}

#[derive(Clone, Debug, Serialize)]
pub struct BisectStatus {
    pub active: bool,
    pub start: Option<String>,
    pub current: Option<String>,
    pub log: Vec<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Diagnostics {
    pub git_version: String,
    pub root: String,
    pub git_dir: String,
    pub branch: Option<String>,
    pub head: Option<String>,
    pub operation: String,
    pub changed_files: usize,
    pub staged_files: usize,
    pub unstaged_files: usize,
    pub remote_names: Vec<String>,
    pub worktree_count: usize,
    pub autocrlf: String,
    pub commit_gpgsign: String,
    pub lfs_available: bool,
    pub lfs_files: usize,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogQuery {
    #[serde(default)]
    pub offset: usize,
    #[serde(default)]
    pub search: String,
    #[serde(default)]
    pub branch: String,
    #[serde(default)]
    pub author: String,
    #[serde(default)]
    pub since: String,
    #[serde(default)]
    pub until: String,
    #[serde(default)]
    pub path: String,
    #[serde(default)]
    pub revision: String,
    #[serde(default)]
    pub merge: String,
    #[serde(default)]
    pub first_parent: bool,
    #[serde(default)]
    pub content: String,
    #[serde(default)]
    pub content_regex: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Commit {
    pub hash: String,
    pub parents: Vec<String>,
    pub author: String,
    pub email: String,
    pub time: i64,
    pub subject: String,
    pub refs: Vec<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogPage {
    pub commits: Vec<Commit>,
    pub has_more: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitDetails {
    pub commit: Commit,
    pub body: String,
    pub changes: Vec<Change>,
    pub signature_status: String,
    pub signature_signer: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageDiff {
    pub mime: String,
    pub before_data_url: Option<String>,
    pub after_data_url: Option<String>,
    pub before_bytes: usize,
    pub after_bytes: usize,
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CleanEntry {
    pub path: String,
    pub ignored: bool,
    pub directory: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LfsStatus {
    pub available: bool,
    pub version: String,
    pub tracked_patterns: Vec<String>,
    pub files: Vec<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum DiffArea {
    Staged,
    Unstaged,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffRequest {
    pub path: String,
    pub old_path: Option<String>,
    pub revision: Option<String>,
    pub before_revision: Option<String>,
    #[serde(default)]
    pub area: Option<DiffArea>,
    #[serde(default)]
    pub encoding: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileDiff {
    pub before: String,
    pub after: String,
    pub before_encoding: String,
    pub after_encoding: String,
    pub binary: bool,
    pub too_large: bool,
    pub can_load: bool,
    pub large: bool,
    pub reason: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image: Option<ImageDiff>,
}
