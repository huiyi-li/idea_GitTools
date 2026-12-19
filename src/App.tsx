import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { lazy, memo, Suspense } from 'preact/compat';
import { open, save as saveDialog } from '@tauri-apps/plugin-dialog';
import { listen } from '@tauri-apps/api/event';
import { UpdateManager, UPDATE_SESSION, readUpdateSession } from './UpdateManager';
import {
  call,
  readSaved,
  save,
  staged,
  unstaged,
  type Change,
  type Commit,
  type Branch,
  type HistoryAction,
  type HistoryRequest,
  type Details,
  type DiffTarget,
  type LogPage,
  type Status,
} from './api';
import { changeListPath, readChangeLists, writeChangeLists, type ChangeListGroup } from './changelists';
import { DiffView } from './DiffView';
import { BackgroundHistoryCapture } from './ui/history-capture';
import { GitConsolePanel } from './ui/GitConsolePanel';
import { RepositoryWorkspaceDialog, WorkspaceRepositoryBar, type WorkspaceRepositories } from './RepositoryWorkspace';
import {
  hasPersistedTabsState,
  mergeRepositoryTabs,
  readPersistedTabSessions,
  readPersistedTabsState,
  removeOtherTabs,
  removePersistedTabSession,
  removeRepositoryTab,
  removeTabsToRight,
  reorderRepositoryTabs,
  savePersistedTabSession,
  savePersistedTabsState,
  upsertRepositoryTab,
  type RepositoryTab,
  type WorkspaceMeta,
} from './state/repositoryTabs';
import type { DiscardMode, DiscardPreview } from './DiscardDialog';
import { LogTable } from './LogTable';
import { LogFilterPanel, EMPTY_FILTERS, type LogFilters } from './LogFilters';
import { RepositorySidebar, type BranchAction } from './RepositorySidebar';
import { ActionMenu, FileIcon, Icon, Modal, Split, ToolButton } from './ui/controls';
import { HistoryDialog, historyLabels, type OperationPreview } from './HistoryDialog';
import type { PaletteCommand } from './CommandPalette';
import { AppHeader } from './layout/AppHeader';
import { CommitContextMenu } from './layout/CommitContextMenu';
import { applySettingsToDocument, getSetting, useSetting } from './state/settings';
import type { NavigationAction, NavigationPreview, NavigationRequest, NavigationResult, OperationRecord, RecoveryOverview } from './navigation/types';
import './navigation/style.css';

const EMPTY_PAGE: LogPage = { commits: [], hasMore: false };
const MergeManager = lazy(() => import('./merge/MergeManager'));
const HostingView = lazy(() => import('./hosting/HostingView'));
const CommitReviewViewer = lazy(() => import('./review/CommitReviewViewer'));
const CloneDialog = lazy(() => import('./TransportDialog').then((m) => ({ default: m.CloneDialog })));
const RemoteDialog = lazy(() => import('./RemoteDialog').then((m) => ({ default: m.RemoteDialog })));
const TransferDialog = lazy(() => import('./RemoteDialog').then((m) => ({ default: m.TransferDialog })));
const RepositoryManager = lazy(() => import('./RepositoryManager').then((m) => ({ default: m.RepositoryManager })));
const WorktreeDialog = lazy(() => import('./WorktreeDialog').then((m) => ({ default: m.WorktreeDialog })));
const IgnoreDialog = lazy(() => import('./IgnoreDialog').then((m) => ({ default: m.IgnoreDialog })));
const HunkDialog = lazy(() => import('./HunkDialog').then((m) => ({ default: m.HunkDialog })));
const AmendDialog = lazy(() => import('./HunkDialog').then((m) => ({ default: m.AmendDialog })));
const InteractiveRebase = lazy(() => import('./InteractiveRebase').then((m) => ({ default: m.InteractiveRebase })));
const FileHistoryDialog = lazy(() => import('./FileHistoryDialog').then((m) => ({ default: m.FileHistoryDialog })));
const LocalHistoryDialog = lazy(() => import('./LocalHistoryDialog').then((m) => ({ default: m.LocalHistoryDialog })));
const MultiRepositoryDialog = lazy(() => import('./MultiRepositoryDialog').then((m) => ({ default: m.MultiRepositoryDialog })));
const DiscardDialog = lazy(() => import('./DiscardDialog').then((m) => ({ default: m.DiscardDialog })));
const BranchDialog = lazy(() => import('./BranchDialog').then((m) => ({ default: m.BranchDialog })));
const CompareView = lazy(() => import('./CompareView').then((m) => ({ default: m.CompareView })));
const NavigationDialog = lazy(() => import('./navigation/NavigationDialog').then((m) => ({ default: m.NavigationDialog })));
const RecoveryDialog = lazy(() => import('./navigation/RecoveryDialog').then((m) => ({ default: m.RecoveryDialog })));
const DiagnosticsDialog = lazy(() => import('./DiagnosticsDialog').then((m) => ({ default: m.DiagnosticsDialog })));
const SettingsModal = lazy(() => import('./SettingsModal').then((m) => ({ default: m.SettingsModal })));
const CommandPalette = lazy(() => import('./CommandPalette').then((m) => ({ default: m.CommandPalette })));
const BisectDialog = lazy(() => import('./BisectDialog').then((m) => ({ default: m.BisectDialog })));
const SubmoduleDialog = lazy(() => import('./SubmoduleDialog').then((m) => ({ default: m.SubmoduleDialog })));
const GitConfigDialog = lazy(() => import('./GitConfigDialog').then((m) => ({ default: m.GitConfigDialog })));
const MaintenanceDialog = lazy(() => import('./MaintenanceDialog').then((m) => ({ default: m.MaintenanceDialog })));
const ShortcutsDialog = lazy(() => import('./ShortcutsDialog').then((m) => ({ default: m.ShortcutsDialog })));
type View = 'log' | 'changes';
type Dialog = { kind: 'branch' | 'stash' | 'shelf'; value: string };
interface RepositorySession {
  view: View;
  target: DiffTarget | null;
  selected: string | null;
  offset: number;
  search: string;
  searchInput: string;
  branch: string;
  filters: LogFilters;
  activeChangeList: string;
  historySig?: string;
  page?: LogPage;
}
function readRepositoryDraft(root: string): string {
  if (!root) return '';
  const value = readSaved<unknown>(`commit.draft.${root}`, '');
  return typeof value === 'string' ? value : '';
}

function historySignature(status: Status): string {
  return JSON.stringify([
    status.repository.root,
    status.repository.head,
    status.repository.branch,
    status.repository.operation,
    status.branches,
    status.stashes,
  ]);
}

function hasActiveLogFilters(filters: LogFilters): boolean {
  return Object.entries(filters).some(([key, value]) =>
    key === 'merge' ? value !== 'all' : key !== 'contentRegex' && Boolean(value),
  );
}

function normalizeRefToken(rawRef: string): string {
  return rawRef
    .replace(/^HEAD -> /, '')
    .replace(/^tag:\s*refs\/tags\//, '')
    .replace(/^tag:\s*/, '')
    .replace(/^refs\/(heads|remotes|tags)\//, '')
    .trim();
}

const ChangeList = memo(function ChangeList({
  changes,
  selected,
  onSelect,
  onOpen,
  onStage,
  onHunks,
  onDiscard,
  onIgnore,
  onAssign,
  onOpenExternal,
  onRevealExternal,
  onFileHistory,
  onFileBlame,
  onLocalHistory,
  onCopyPath,
  onRestoreRevision,
  changeLists,
  unstage,
  groupByDir,
  busy,
}: {
  changes: Change[];
  selected: string | undefined;
  onSelect: (change: Change) => void;
  onOpen?: (change: Change) => void;
  onStage?: (changes: Change[], unstage: boolean) => void;
  onHunks?: (change: Change, area: 'staged' | 'unstaged') => void;
  onDiscard?: (changes: Change[], mode: DiscardMode) => void;
  onIgnore?: (path: string) => void;
  onAssign?: (change: Change) => void;
  onOpenExternal?: (path: string) => void;
  onRevealExternal?: (path: string) => void;
  onFileHistory?: (path: string) => void;
  onFileBlame?: (path: string) => void;
  onLocalHistory?: (path: string) => void;
  onCopyPath?: (path: string) => void;
  onRestoreRevision?: (path: string) => void;
  changeLists?: ChangeListGroup[];
  unstage?: boolean;
  groupByDir?: boolean;
  busy: boolean;
}) {
  const [multiSelected, setMultiSelected] = useState<string[]>([]);
  const [rowContext, setRowContext] = useState<{ path: string; point: { x: number; y: number } }>();
  const hasMenu = Boolean(
    onDiscard || onOpen || onFileHistory || onFileBlame || onLocalHistory || onCopyPath || onRestoreRevision,
  );
  const multiSet = useMemo(() => new Set(multiSelected), [multiSelected]);
  const selectedChanges = useMemo(
    () => changes.filter((c) => multiSet.has(c.path) && !c.conflict),
    [changes, multiSet],
  );

  useEffect(() => {
    setMultiSelected((prev) => {
      if (!prev.length) return prev;
      const valid = new Set(changes.map((c) => c.path));
      const next = prev.filter((p) => valid.has(p));
      return next.length === prev.length ? prev : next;
    });
  }, [changes]);

  function handleRowClick(event: MouseEvent, change: Change) {
    if ((onStage || onDiscard) && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      setMultiSelected((prev) => {
        const base = prev.length ? prev : selected ? [selected] : [];
        return base.includes(change.path)
          ? base.filter((p) => p !== change.path)
          : [...base, change.path];
      });
      onSelect(change);
      return;
    }
    if ((onStage || onDiscard) && event.shiftKey && selected) {
      event.preventDefault();
      const start = changes.findIndex((c) => c.path === selected);
      const end = changes.findIndex((c) => c.path === change.path);
      if (start >= 0 && end >= 0) {
        const [from, to] = start < end ? [start, end] : [end, start];
        setMultiSelected(changes.slice(from, to + 1).map((c) => c.path));
      }
      onSelect(change);
      return;
    }
    if (multiSelected.length) setMultiSelected([]);
    onSelect(change);
  }

  function renderRow(change: Change, hideDir = false) {
    const statusCode = change.conflict ? 'U' : change.index === ' ' ? change.workTree : change.index;
    const statusTone = change.conflict
      ? 'conflict'
      : statusCode === 'A'
        ? 'added'
        : statusCode === 'D'
          ? 'deleted'
          : statusCode === 'R'
            ? 'renamed'
            : statusCode === '?'
              ? 'unknown'
              : 'modified';
    const isSelected = selected === change.path || multiSet.has(change.path);
    return (
      <div
        class={`file-row ${isSelected ? 'selected' : ''}`}
        key={change.path}
        role="listitem"
        onContextMenu={(event) => {
          if (!hasMenu || busy || change.conflict) return;
          event.preventDefault();
          onSelect(change);
          setRowContext({ path: change.path, point: { x: event.clientX, y: event.clientY } });
        }}
      >
        <button
          class="file-select"
          onClick={(event) => handleRowClick(event, change)}
          onDblClick={() => {
            if (busy || change.conflict) return;
            if (onOpen) onOpen(change);
            else if (onStage) onStage([change], !!unstage);
          }}
          onKeyDown={(event) => {
            if (onOpen && !busy && event.key === 'Enter') {
              event.preventDefault();
              onSelect(change);
              onOpen(change);
            }
          }}
          title={change.oldPath ? `${change.oldPath} → ${change.path}` : change.path}
        >
          <span class={`file-status status-${statusTone} ${change.conflict ? 'conflict' : ''}`}>
            {statusCode}
          </span>
          <FileIcon path={change.path} />
          <span class="file-name ellipsis">{change.path.split('/').pop()}</span>
          {!hideDir && (
            <span class="file-directory ellipsis">
              {change.path.includes('/') ? change.path.slice(0, change.path.lastIndexOf('/')) : ''}
            </span>
          )}
        </button>
        {(onStage || hasMenu) && (
          <span class="file-row-actions">
            {onStage && (
              <button
                class="file-action"
                disabled={busy || change.conflict}
                title={unstage ? '取消暂存' : '暂存此文件'}
                aria-label={`${unstage ? '取消暂存' : '暂存'} ${change.path}`}
                onClick={() => onStage([change], !!unstage)}
              >
                <Icon name={unstage ? 'general/remove' : 'general/add'} />
                <span>{unstage ? '取消暂存' : '暂存'}</span>
              </button>
            )}
            {hasMenu && (
              <ActionMenu
                label={`文件操作 ${change.path}`}
                disabled={busy || change.conflict}
                contextPoint={rowContext?.path === change.path ? rowContext.point : undefined}
              >
                {() => (
                  <>
                    {onOpen && (
                      <button onClick={() => onOpen(change)}>在三栏审阅器中打开</button>
                    )}
                    {onDiscard && !unstage && (
                      <button onClick={() => onDiscard([change], 'unstaged')}>放弃未暂存更改…</button>
                    )}
                    {onDiscard && unstage && (
                      <button onClick={() => onStage?.([change], true)}>取消暂存</button>
                    )}
                    {onHunks && (
                      <button onClick={() => onHunks(change, unstage ? 'staged' : 'unstaged')}>
                        {unstage ? '按块／按行取消暂存…' : '按块／按行暂存…'}
                      </button>
                    )}
                    {onAssign && changeLists && <button onClick={() => onAssign(change)}>移动到 Changelist…</button>}
                    {onDiscard && (
                      <button class="menu-item-danger" onClick={() => onDiscard([change], 'all')}>放弃此文件全部更改…</button>
                    )}
                    {onIgnore && <button onClick={() => onIgnore(change.path)}>忽略规则／停止跟踪…</button>}
                    {onRestoreRevision && (
                      <button onClick={() => onRestoreRevision(change.path)}>恢复此文件到此提交版本</button>
                    )}
                    {(onFileHistory || onFileBlame || onLocalHistory || onCopyPath) && <hr />}
                    {onFileHistory && <button onClick={() => onFileHistory(change.path)}>查看文件历史…</button>}
                    {onFileBlame && <button onClick={() => onFileBlame(change.path)}>查看 Blame 注解…</button>}
                    {onLocalHistory && <button onClick={() => onLocalHistory(change.path)}>查看 Local History…</button>}
                    {onCopyPath && <button onClick={() => onCopyPath(change.path)}>复制相对路径</button>}
                    {(onOpenExternal || onRevealExternal) && <hr />}
                    {onOpenExternal && change.workTree !== 'D' && change.index !== 'D' && (
                      <button onClick={() => onOpenExternal(change.path)}>在外部编辑器中打开</button>
                    )}
                    {onRevealExternal && (
                      <button onClick={() => onRevealExternal(change.path)}>在资源管理器中显示</button>
                    )}
                  </>
                )}
              </ActionMenu>
            )}
          </span>
        )}
      </div>
    );
  }

  function renderGrouped() {
    const dirs = new Map<string, Change[]>();
    const rootFiles: Change[] = [];
    for (const change of changes) {
      const slash = change.path.lastIndexOf('/');
      if (slash > 0) {
        const dir = change.path.slice(0, slash);
        let list = dirs.get(dir);
        if (!list) {
          list = [];
          dirs.set(dir, list);
        }
        list.push(change);
      } else {
        rootFiles.push(change);
      }
    }
    return (
      <>
        {[...dirs.entries()].map(([dir, list]) => (
          <details class="tree-group file-dir-group" open key={`dir-${dir}`}>
            <summary class="file-group-heading">
              <Icon name="general/chevronRight" class="tree-chevron" />
              <Icon name="nodes/folder" />
              <span class="ellipsis">{dir}</span>
              <span class="tree-hint">{list.length}</span>
            </summary>
            {list.map((change) => renderRow(change, true))}
          </details>
        ))}
        {rootFiles.map((change) => renderRow(change, true))}
      </>
    );
  }

  return (
    <div class="file-list" role="list" aria-label="文件列表">
      {selectedChanges.length >= 2 && (onStage || onDiscard) && (
        <div class="batch-selection-bar">
          <span>已选 {selectedChanges.length} 项</span>
          <span class="spacer" />
          {onStage && (
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                onStage(selectedChanges, !!unstage);
                setMultiSelected([]);
              }}
            >
              {unstage ? '批量取消暂存' : '批量暂存'}
            </button>
          )}
          {onDiscard && (
            <button
              type="button"
              class="menu-item-danger"
              disabled={busy}
              onClick={() => {
                onDiscard(selectedChanges, unstage ? 'all' : 'unstaged');
                setMultiSelected([]);
              }}
            >
              批量放弃…
            </button>
          )}
          <button type="button" onClick={() => setMultiSelected([])}>
            取消
          </button>
        </div>
      )}
      {groupByDir ? renderGrouped() : changes.map((change) => renderRow(change))}
      {!changes.length && <div class="empty small">暂无文件</div>}
    </div>
  );
});

export function App() {
  const [status, setStatus] = useState<Status | null>(null);
  const [recent, setRecent] = useState<string[]>(() => {
    const paths = readSaved<unknown>('recent', []);
    return Array.isArray(paths) ? paths.filter((p): p is string => typeof p === 'string').slice(0, 8) : [];
  });
  const [theme] = useSetting('theme');
  const [density] = useSetting('density');
  const [editorFontSize] = useSetting('editorFontSize');
  const [editorLineHeight] = useSetting('editorLineHeight');
  const [wordDiffHighlights] = useSetting('wordDiffHighlights');
  const [showSettings, setShowSettings] = useState(false);
  const [showCommandPalette, setShowCommandPalette] = useState(false);
  const [view, setView] = useState<View>('log');
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [discard, setDiscard] = useState<DiscardPreview | null>(null);
  const [discardError, setDiscardError] = useState('');
  const [notice, setNotice] = useState('');
  const [version, setVersion] = useState(0);
  const [historyVersion, setHistoryVersion] = useState(0);
  const lastHistorySignature = useRef('');
  const [page, setPage] = useState<LogPage>(EMPTY_PAGE);
  const [offset, setOffset] = useState(0);
  const [searchInput, setSearchInput] = useState('');
  const [search, setSearch] = useState('');
  const [branch, setBranch] = useState('');
  const [logFilters, setLogFilters] = useState<LogFilters>(EMPTY_FILTERS);
  const [showLogFilters, setShowLogFilters] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [details, setDetails] = useState<Details | null>(null);
  const [loadingLog, setLoadingLog] = useState(false);
  const [loadingDetails, setLoadingDetails] = useState(false);
  const [target, setTarget] = useState<DiffTarget | null>(null);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [messageHistory, setMessageHistory] = useState<string[]>([]);
  const [changeLists, setChangeLists] = useState<ChangeListGroup[]>([]);
  const [activeChangeList, setActiveChangeList] = useState('');
  const [changeListTarget, setChangeListTarget] = useState<Change | null>(null);
  const [newChangeListName, setNewChangeListName] = useState('');
  const [newChangeListDialog, setNewChangeListDialog] = useState(false);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [operationDialog, setOperationDialog] = useState<OperationPreview | null>(null);
  const [navigation, setNavigation] = useState<{ preview: NavigationPreview; creating: boolean } | null>(null);
  const [navigationResult, setNavigationResult] = useState<NavigationResult | null>(null);
  const [navigationError, setNavigationError] = useState('');
  const [revisionInput, setRevisionInput] = useState<string | null>(null);
  const [recovery, setRecovery] = useState<RecoveryOverview | null>(null);
  const [recoveryError, setRecoveryError] = useState('');
  const [showRecovery, setShowRecovery] = useState(false);
  const [liveOperation, setLiveOperation] = useState<OperationRecord | null>(null);
  const [commitContext, setCommitContext] = useState<{ commit: Commit; x: number; y: number } | null>(null);
  const [refContext, setRefContext] = useState<{ refName: string; commit: Commit; x: number; y: number } | null>(null);
  const [selectedCommits, setSelectedCommits] = useState<string[]>([]);
  const [scrollToHash, setScrollToHash] = useState<{ hash: string; nonce: number } | null>(null);
  const [jumpRefOpen, setJumpRefOpen] = useState(false);
  const [jumpRefInput, setJumpRefInput] = useState('');
  const [detailsFileFilter, setDetailsFileFilter] = useState('');
  const [previewStash, setPreviewStash] = useState<{
    stash: Status['stashes'][number];
    files: Change[];
    loading: boolean;
  } | null>(null);
  const [comparisonBranch, setComparisonBranch] = useState<string | null>(null);
  const [comparisonBase, setComparisonBase] = useState<string | undefined>(undefined);
  const [showConsole, setShowConsole] = useState(false);
  const [showDiagnostics, setShowDiagnostics] = useState(false);
  const [showGitConfig, setShowGitConfig] = useState(false);
  const [showMaintenance, setShowMaintenance] = useState(false);
  const [showShortcuts, setShowShortcuts] = useState(false);
  const [commitNoVerify, setCommitNoVerify] = useState(false);
  const [commitSignoff, setCommitSignoff] = useState(false);
  const [commitGpgSign, setCommitGpgSign] = useState(false);
  const [commitInlineAmend, setCommitInlineAmend] = useState(false);
  const [commitTemplate, setCommitTemplate] = useState('');
  const [confirmUndoCommit, setConfirmUndoCommit] = useState(false);
  const [stashIncludeUntracked, setStashIncludeUntracked] = useState(true);
  const [stashKeepIndex, setStashKeepIndex] = useState(false);
  const [showBisect, setShowBisect] = useState(false);
  const [showSubmodules, setShowSubmodules] = useState(false);
  const [showUpdates, setShowUpdates] = useState(false);
  const [showHosting, setShowHosting] = useState(false);
  const [showClone, setShowClone] = useState(false);
  const [showRemotes, setShowRemotes] = useState(false);
  const [showManager, setShowManager] = useState(false);
  const [managerTab, setManagerTab] = useState<'branches' | 'tags' | 'stashes' | 'shelves'>('branches');
  const [managerStash, setManagerStash] = useState<Status['stashes'][number]>();
  const [managerRevision, setManagerRevision] = useState('');
  const [branchDialog, setBranchDialog] = useState<{ branch: Branch; action: 'rename' | 'delete' } | null>(null);
  const [showWorktrees, setShowWorktrees] = useState(false);
  const [ignorePath, setIgnorePath] = useState<string | null>(null);
  const [hunks, setHunks] = useState<{ path: string; area: 'staged' | 'unstaged' } | null>(null);
  const [showAmend, setShowAmend] = useState(false);
  const [showInteractive, setShowInteractive] = useState(false);
  const [interactiveBase, setInteractiveBase] = useState('');
  const [interactiveAction, setInteractiveAction] = useState<{ hash: string; action: 'reword' | 'fixup' | 'squash' | 'drop' }>();
  const [fileHistory, setFileHistory] = useState(false);
  const [fileHistoryTab, setFileHistoryTab] = useState<'history' | 'blame' | 'selection' | 'tree'>('history');
  const [fileHistoryRevision, setFileHistoryRevision] = useState<string | null>(null);
  const [inMemoryEditCommit, setInMemoryEditCommit] = useState<Details | null>(null);
  const [inMemoryEditPaths, setInMemoryEditPaths] = useState<string[]>([]);
  const [inMemoryEditAction, setInMemoryEditAction] = useState<'extract-changes' | 'drop-changes'>('extract-changes');
  const [inMemoryEditMessage, setInMemoryEditMessage] = useState('');
  const [localHistoryPath, setLocalHistoryPath] = useState<string | null>(null);
  const [showMultiRepository, setShowMultiRepository] = useState(false);
  const [showWorkspace, setShowWorkspace] = useState(false);
  const [openTabs, setOpenTabs] = useState<RepositoryTab[]>([]);
  const [workspaceMeta, setWorkspaceMeta] = useState<WorkspaceMeta | null>(null);
  const openTabsRef = useRef<RepositoryTab[]>([]);
  const workspaceMetaRef = useRef<WorkspaceMeta | null>(null);
  const sessions = useRef(new Map<string, RepositorySession>());
  const [transfer, setTransfer] = useState<'fetch' | 'pull' | 'push' | null>(null);
  const [diffPreview, setDiffPreview] = useSetting('logDiffPreview');
  const [groupFilesByDir, setGroupFilesByDir] = useSetting('groupFilesByDir');
  const [review, setReview] = useState<{ root: string; details: Details; path: string } | null>(null);
  const [mergePath, setMergePath] = useState<string | null>(null);
  const gate = useRef(false);
  const updateInstallation = useRef(false);
  const pendingRefresh = useRef(false);
  const historyCapture = useRef<BackgroundHistoryCapture>();
  const activeRoot = useRef('');
  const startupOpen = useRef(true);
  const skipNextLogFetch = useRef(false);
  const pendingLocateRef = useRef<string | null>(null);
  const draftLoadedRef = useRef(new Set<string>());
  const root = status?.repository.root ?? '';
  const message = drafts[root] ?? '';
  const messageRef = useRef(message);
  messageRef.current = message;
  const commitRef = useRef<() => Promise<void>>(async () => {});

  useEffect(() => {
    if (!root || draftLoadedRef.current.has(root)) return;
    draftLoadedRef.current.add(root);
    const saved = readRepositoryDraft(root);
    if (saved) {
      setDrafts((previous) => (previous[root] !== undefined ? previous : { ...previous, [root]: saved }));
    }
  }, [root]);

  function setRepositoryMessage(repository: string, value: string) {
    if (!repository) return;
    draftLoadedRef.current.add(repository);
    setDrafts(previous => ({ ...previous, [repository]: value }));
    try { save(`commit.draft.${repository}`, value); }
    catch { setError('提交草稿已保留在当前会话，但无法保存到本机设置。'); }
  }
  function setMessage(value: string | ((previous: string) => string)) {
    if (root === activeRoot.current) setRepositoryMessage(root, typeof value === 'function' ? value(messageRef.current) : value);
  }

  useEffect(() => {
    const scheduler = new BackgroundHistoryCapture(
      (root, path) => call<boolean>('local_history_capture_background', { root, path }),
      () => !gate.current,
    );
    historyCapture.current = scheduler;
    scheduler.setRoot(activeRoot.current);
    return () => scheduler.dispose();
  }, []);

  useEffect(() => {
    const apply = () =>
      applySettingsToDocument({
        theme,
        density,
        editorFontSize,
        editorLineHeight,
        wordDiffHighlights,
      });
    apply();
    if (theme !== 'system' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(prefers-color-scheme: light)');
    mq.addEventListener?.('change', apply);
    return () => mq.removeEventListener?.('change', apply);
  }, [theme, density, editorFontSize, editorLineHeight, wordDiffHighlights]);

  useEffect(() => {
    let disposed = false;
    const subscription = listen<OperationRecord>('git-operation', (event) => {
      if (!disposed) setLiveOperation(event.payload);
    });
    void subscription.catch(() => {});
    return () => { disposed = true; void subscription.then((stop) => stop()).catch(() => {}); };
  }, []);

  useEffect(() => {
    let current = true;
    if (!root) return;
    void call<RecoveryOverview>('recovery_overview', { root }).then((value) => {
      if (current && activeRoot.current === root) { setRecovery(value); setLiveOperation(null); setRecoveryError(''); }
    }).catch((e) => { if (current && activeRoot.current === root) setRecoveryError(String(e)); });
    return () => { current = false; };
  }, [root, historyVersion]);

  useEffect(() => {
    if (!commitContext) return;
    const close = (e: Event) => { if (!(e.target as Element)?.closest('.commit-context-menu')) setCommitContext(null); };
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') setCommitContext(null); };
    document.addEventListener('pointerdown', close);
    document.addEventListener('keydown', key);
    return () => { document.removeEventListener('pointerdown', close); document.removeEventListener('keydown', key); };
  }, [commitContext]);

  useEffect(() => {
    if (!refContext) return;
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setRefContext(null);
      }
    };
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  }, [refContext]);

  async function perform(label: string, job: () => Promise<void>) {
    if (gate.current) return false;
    gate.current = true;
    setBusy(label);
    if (label !== '刷新') {
      setError('');
      setNotice('');
    }
    try {
      await job();
      return true;
    } catch (e) {
      setError(String(e));
      return false;
    } finally {
      gate.current = false;
      setBusy('');
      if (pendingRefresh.current) {
        pendingRefresh.current = false;
        void perform('刷新', () => refresh());
      }
    }
  }

  async function openPath(path?: string, waitForRefresh = false, initial = false, exactRoot = false) {
    if (!initial) startupOpen.current = false;
    while (waitForRefresh && gate.current) {
      pendingRefresh.current = false;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return perform('打开仓库', async () => {
      // Keep the operation lock while the native dialog restores window focus.
      const selectedPath = path ?? await open({ directory: true, multiple: false, title: '选择 Git 仓库' });
      if (typeof selectedPath !== 'string') return;
      await loadRepository(selectedPath, exactRoot);
    });
  }

  function commitTabs(
    nextTabs: RepositoryTab[],
    nextActiveRoot: string,
    nextMeta: WorkspaceMeta | null = workspaceMetaRef.current,
  ) {
    openTabsRef.current = nextTabs;
    workspaceMetaRef.current = nextMeta;
    setOpenTabs(nextTabs);
    setWorkspaceMeta(nextMeta);
    try {
      savePersistedTabsState({
        version: 1,
        tabs: nextTabs,
        activeRoot: nextActiveRoot,
        workspaceMeta: nextMeta,
      });
    } catch {
      setNotice('标签列表已更新，但无法保存到本机设置。');
    }
  }

  function saveCurrentSession() {
    if (!root || root !== activeRoot.current) return;
    sessions.current.set(root, {
      view,
      target,
      selected,
      offset,
      search,
      searchInput,
      branch,
      filters: logFilters,
      activeChangeList,
      historySig: lastHistorySignature.current,
      page,
    });
    savePersistedTabSession(root, { view, branch, activeChangeList });
  }

  function resetRepositoryUiState() {
    pendingLocateRef.current = null;
    setChangeListTarget(null);
    setNewChangeListDialog(false);
    setNewChangeListName('');
    setShowLogFilters(false);
    setDialog(null);
    setOperationDialog(null);
    setDiscard(null);
    setDiscardError('');
    setNavigation(null);
    setNavigationResult(null);
    setNavigationError('');
    setRevisionInput(null);
    setInMemoryEditCommit(null);
    setInMemoryEditPaths([]);
    setInMemoryEditMessage('');
    setRecovery(null);
    setRecoveryError('');
    setShowRecovery(false);
    setLiveOperation(null);
    setCommitContext(null);
    setRefContext(null);
    setSelectedCommits([]);
    setScrollToHash(null);
    setJumpRefOpen(false);
    setJumpRefInput('');
    setDetailsFileFilter('');
    setPreviewStash(null);
    setComparisonBranch(null);
    setComparisonBase(undefined);
    setCommitNoVerify(false);
    setCommitSignoff(false);
    setCommitGpgSign(false);
    setCommitInlineAmend(false);
    setConfirmUndoCommit(false);
    setStashIncludeUntracked(true);
    setStashKeepIndex(false);
    setMergePath(null);
    setShowHosting(false);
    setShowWorktrees(false);
    setIgnorePath(null);
    setBranchDialog(null);
    setReview(null);
    setLocalHistoryPath(null);
    setShowRemotes(false);
    setShowManager(false);
    setManagerStash(undefined);
    setManagerRevision('');
    setShowDiagnostics(false);
    setShowGitConfig(false);
    setShowMaintenance(false);
    setShowBisect(false);
    setShowSubmodules(false);
    setHunks(null);
    setShowAmend(false);
    setShowInteractive(false);
    setInteractiveBase('');
    setInteractiveAction(undefined);
    setFileHistory(false);
    setFileHistoryRevision(null);
    setTransfer(null);
    setShowMultiRepository(false);
  }

  async function clearActiveRepository() {
    saveCurrentSession();
    const closingRoot = activeRoot.current;
    if (closingRoot) {
      await call('close_repository', { root: closingRoot }).catch(() => {});
    }
    activeRoot.current = '';
    historyCapture.current?.setRoot('');
    lastHistorySignature.current = '';
    setStatus(null);
    setPage(EMPTY_PAGE);
    setSelected(null);
    setDetails(null);
    setTarget(null);
    setLoadingLog(false);
    setLoadingDetails(false);
    setOffset(0);
    setBranch('');
    setSearch('');
    setSearchInput('');
    setLogFilters(EMPTY_FILTERS);
    setMessageHistory([]);
    setChangeLists([]);
    setActiveChangeList('');
    resetRepositoryUiState();
  }

  async function loadRepository(
    selectedPath: string,
    exactRoot = false,
    tabHint?: Partial<RepositoryTab>,
    nextMeta?: WorkspaceMeta | null,
  ) {
      saveCurrentSession();
      const next = await call<Status>('open_repository', { path: selectedPath, ...(exactRoot ? { exactRoot: true } : {}) });
      const memoryRestored = sessions.current.get(next.repository.root);
      const persistedRestored = memoryRestored ? undefined : readPersistedTabSessions()[next.repository.root];
      const lists = readChangeLists(next.repository.root);
      const savedMessages = readSaved<unknown>(`commit.messages.${next.repository.root}`, []);
      const sig = historySignature(next);
      activeRoot.current = next.repository.root;
      historyCapture.current?.setRoot(next.repository.root);
      setStatus(next);
      const hasCachedPage = memoryRestored?.historySig === sig && memoryRestored.page && memoryRestored.page.commits.length > 0;
      setPage(hasCachedPage ? memoryRestored!.page! : EMPTY_PAGE);
      setSelected(memoryRestored?.selected ?? null);
      setDetails(null);
      const nextView = memoryRestored?.view ?? persistedRestored?.view ?? view;
      setView(nextView);
      setLoadingLog(!hasCachedPage);
      setLoadingDetails(false);
      const nextTarget = memoryRestored?.target;
      setTarget(nextTarget && (nextTarget.revision !== null || next.changes.some(change => change.path === nextTarget.path &&
        (nextTarget.area === 'staged' ? staged(change) : unstaged(change)))) ? nextTarget : null);
      setChangeLists(lists);
      const restoredListId = memoryRestored?.activeChangeList ?? persistedRestored?.activeChangeList ?? '';
      setActiveChangeList(lists.some(list => list.id === restoredListId) ? restoredListId : '');
      setMessageHistory(Array.isArray(savedMessages) ? savedMessages.filter((item): item is string => typeof item === 'string').slice(0, 30) : []);
      setOffset(memoryRestored?.offset ?? 0);
      setBranch(memoryRestored?.branch ?? persistedRestored?.branch ?? '');
      setSearch(memoryRestored?.search ?? '');
      setSearchInput(memoryRestored?.searchInput ?? '');
      setLogFilters(memoryRestored?.filters ?? EMPTY_FILTERS);
      resetRepositoryUiState();
      lastHistorySignature.current = sig;
      skipNextLogFetch.current = Boolean(hasCachedPage && nextView === 'log');
      setVersion((v) => v + 1);
      setHistoryVersion((v) => v + 1);
      const paths = [next.repository.root, ...recent.filter((p) => p !== next.repository.root)].slice(0, 8);
      setRecent(paths);
      try { save('recent', paths); }
      catch { setNotice('仓库已打开，但无法保存最近仓库列表。'); }
      const mergedTabs = upsertRepositoryTab(openTabsRef.current, {
        root: next.repository.root,
        name: next.repository.name,
        ...tabHint,
      });
      const targetMeta = nextMeta !== undefined ? nextMeta : workspaceMetaRef.current;
      commitTabs(mergedTabs, next.repository.root, targetMeta);
      if (targetMeta) {
        try { save(`workspace.active.${targetMeta.root}`, next.repository.root); } catch { /* The current session remains usable. */ }
      }
  }

  function rememberWorkspace(next: WorkspaceRepositories, selected: string, depth: number) {
    const meta: WorkspaceMeta = { root: next.root, truncated: next.truncated, warnings: next.warnings };
    workspaceMetaRef.current = meta;
    setWorkspaceMeta(meta);
    try {
      save('workspace.lastFolder', next.root);
      save('workspace.scanDepth', depth);
      if (selected) save(`workspace.active.${next.root}`, selected);
    } catch { setNotice('工作区已打开，本次无法记住路径或选中仓库。'); }
    return meta;
  }

  async function openFolder(path?: string, restoring = false) {
    if (!restoring) startupOpen.current = false;
    return perform('打开工作区', async () => {
      const folder = path ?? await open({ directory: true, multiple: false, title: '打开包含 Git 仓库的文件夹' });
      if (typeof folder !== 'string') return;
      const savedDepth = readSaved<unknown>('workspace.scanDepth', 4);
      const depth = typeof savedDepth === 'number' && Number.isInteger(savedDepth) && savedDepth >= 0 && savedDepth <= 8 ? savedDepth : 4;
      const next = await call<WorkspaceRepositories>('discover_workspace', { path: folder, maxDepth: depth });
      const discoveredTabs: RepositoryTab[] = next.repositories.map(repository => ({
        root: repository.root,
        name: repository.name,
        relativePath: repository.relativePath,
        workspaceRoot: next.root,
      }));
      const remembered = readSaved<unknown>(`workspace.active.${next.root}`, '');
      const savedRoot = typeof remembered === 'string' ? remembered : '';
      const chosen = savedRoot ? next.repositories.find(repository => repository.root === savedRoot) : next.repositories[0];
      if (chosen) {
        const meta: WorkspaceMeta = { root: next.root, truncated: next.truncated, warnings: next.warnings };
        await loadRepository(chosen.root, true, { relativePath: chosen.relativePath, workspaceRoot: next.root }, meta);
        const merged = mergeRepositoryTabs(openTabsRef.current, discoveredTabs);
        commitTabs(merged, chosen.root, meta);
        rememberWorkspace(next, chosen.root, depth);
      } else {
        await clearActiveRepository();
        const meta = rememberWorkspace(next, '', depth);
        const merged = mergeRepositoryTabs(openTabsRef.current, discoveredTabs);
        commitTabs(merged, '', meta);
        setNotice(savedRoot ? '上次使用的仓库不可用，请明确选择另一个标签；不会自动切到其他仓库。' : '没有发现仓库，可调整扫描层级或选择其他文件夹。');
      }
    });
  }

  function closeTab(targetRoot: string) {
    if (gate.current) return;
    const { tabs: nextTabs, nextActiveRoot } = removeRepositoryTab(openTabsRef.current, targetRoot, activeRoot.current);
    sessions.current.delete(targetRoot);
    removePersistedTabSession(targetRoot);
    if (!nextTabs.length) {
      void perform('关闭仓库', async () => {
        await clearActiveRepository();
        commitTabs([], '', null);
      });
      return;
    }
    if (targetRoot !== activeRoot.current) {
      commitTabs(nextTabs, activeRoot.current);
      return;
    }
    commitTabs(nextTabs, nextActiveRoot);
    void openPath(nextActiveRoot, false, false, true).then((opened) => {
      if (!opened && activeRoot.current === targetRoot) {
        void perform('关闭仓库', async () => {
          await clearActiveRepository();
        });
      }
    });
  }

  function closeOtherTabs(keepRoot: string) {
    if (gate.current) return;
    for (const tab of openTabsRef.current) {
      if (tab.root !== keepRoot) {
        sessions.current.delete(tab.root);
        removePersistedTabSession(tab.root);
      }
    }
    const { tabs: nextTabs, nextActiveRoot } = removeOtherTabs(openTabsRef.current, keepRoot);
    if (!nextTabs.length) return;
    commitTabs(nextTabs, nextActiveRoot);
    if (nextActiveRoot !== activeRoot.current) {
      void openPath(nextActiveRoot, false, false, true).then((opened) => {
        if (!opened) void perform('关闭仓库', async () => { await clearActiveRepository(); });
      });
    }
  }

  function closeTabsToRight(pivotRoot: string) {
    if (gate.current) return;
    const { tabs: nextTabs, nextActiveRoot } = removeTabsToRight(openTabsRef.current, pivotRoot, activeRoot.current);
    const keepSet = new Set(nextTabs.map((tab) => tab.root));
    for (const tab of openTabsRef.current) {
      if (!keepSet.has(tab.root)) {
        sessions.current.delete(tab.root);
        removePersistedTabSession(tab.root);
      }
    }
    commitTabs(nextTabs, nextActiveRoot);
    if (nextActiveRoot && nextActiveRoot !== activeRoot.current) {
      void openPath(nextActiveRoot, false, false, true).then((opened) => {
        if (!opened) void perform('关闭仓库', async () => { await clearActiveRepository(); });
      });
    }
  }

  function closeAllTabs() {
    if (gate.current) return;
    for (const tab of openTabsRef.current) {
      sessions.current.delete(tab.root);
      removePersistedTabSession(tab.root);
    }
    void perform('关闭仓库', async () => {
      await clearActiveRepository();
      commitTabs([], '', null);
    });
  }

  function reorderTabs(fromRoot: string, toRoot: string) {
    if (gate.current) return;
    const nextTabs = reorderRepositoryTabs(openTabsRef.current, fromRoot, toRoot);
    if (nextTabs !== openTabsRef.current) {
      commitTabs(nextTabs, activeRoot.current);
    }
  }

  function chooseRepository() {
    return openFolder();
  }

  async function refresh(path = activeRoot.current, openConflicts = false, forceHistory = false) {
    if (!path) return;
    const next = await call<Status>('repository_status', { root: path });
    if (activeRoot.current === path) {
      const signature = historySignature(next);
      const historyChanged = forceHistory || signature !== lastHistorySignature.current;
      lastHistorySignature.current = signature;
      setStatus(next);
      historyCapture.current?.enqueue(path, next.changes
        .filter(change => !change.conflict && change.index !== 'D' && change.workTree !== 'D')
        .map(change => change.path));
      setVersion((v) => v + 1);
      if (historyChanged) setHistoryVersion((v) => v + 1);
      setTarget(previous => {
        if (!previous || previous.revision !== null) return previous;
        const matching = next.changes.filter((change) => change.path === previous.path);
        const change = matching.find((change) =>
          previous.area === 'staged' ? staged(change) : unstaged(change),
        ) ?? matching[0];
        if (!change) return null;
        let area = previous.area;
        if (area === 'unstaged' && !unstaged(change)) area = staged(change) ? 'staged' : undefined;
        if (area === 'staged' && !staged(change)) area = unstaged(change) ? 'unstaged' : undefined;
        return { ...previous, oldPath: change.oldPath, area };
      });
      if (openConflicts && next.changes.some((change) => change.conflict)) setMergePath('');
    }
  }

  async function mutate(
    command: string,
    args: Record<string, unknown>,
    label: string,
    openConflicts = false,
  ) {
    const path = root;
    if (!path || path !== activeRoot.current) return false;
    return perform(label, async () => {
      try {
        const result = await call<unknown>(command, { root: path, ...args });
        setNotice(typeof result === 'string' && result ? result : `${label}完成`);
      } finally {
        // A failed hook, pull or stash apply can still change repository state.
        await refresh(path, openConflicts).catch((e) => setError(String(e)));
      }
    });
  }

  async function stageChanges(changes: Change[], unstage: boolean) {
    const paths = [
      ...new Set(
        changes.flatMap((change) => {
          if (change.oldPath && (change.index === 'R' || change.workTree === 'R')) {
            return [change.path, change.oldPath];
          }
          return [change.path];
        }),
      ),
    ];
    await mutate('stage_paths', { paths, unstage }, unstage ? '取消暂存' : '暂存');
  }

  async function previewDiscard(paths: string[], mode: DiscardMode) {
    const path = root;
    if (!path || path !== activeRoot.current) return;
    await perform('读取放弃更改预览', async () => {
      const preview = await call<DiscardPreview>('preview_discard', { root: path, paths, mode });
      if (activeRoot.current !== path) return;
      setDiscard(preview);
      setDiscardError('');
    });
  }

  async function discardChanges() {
    if (!discard) return;
    const request = discard;
    await perform('放弃本地更改', async () => {
      try {
        await call('discard_changes', { root: request.root, request });
        setDiscard(null);
        setDiscardError('');
        setNotice(`已放弃 ${request.files.length} 个文件的${request.mode === 'unstaged' ? '未暂存' : '全部'}更改`);
      } catch (error) {
        setDiscardError(String(error));
      } finally {
        await refresh(request.root).catch(error => setError(String(error)));
      }
    });
  }

  function pathMatchesList(change: Change, list: ChangeListGroup | undefined) {
    return !list || changeListPath(change).some((path) => list.paths.includes(path));
  }

  function updateChangeLists(next: ChangeListGroup[]) {
    if (!root) return;
    setChangeLists(next);
    writeChangeLists(root, next);
  }

  function assignToChangeList(change: Change, listId: string, baseLists = changeLists) {
    const paths = changeListPath(change);
    const next = baseLists.map((list) => ({ ...list, paths: list.paths.filter((path) => !paths.includes(path)) }));
    if (listId) {
      const target = next.find((list) => list.id === listId);
      if (target) target.paths = [...new Set([...target.paths, ...paths])];
    }
    updateChangeLists(next);
    setChangeListTarget(null);
  }

  function createAndAssignChangeList(change: Change) {
    const name = newChangeListName.trim();
    if (!name) return;
    const list = { id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, name, paths: [] };
    setNewChangeListName('');
    assignToChangeList(change, list.id, [...changeLists, list]);
  }

  async function commit(list?: ChangeListGroup, pushAfter = false) {
    const path = root;
    if (!path || path !== activeRoot.current || status?.repository.root !== path) return;
    if (conflicts.length) return;
    const allStaged = status?.changes.filter(staged) ?? [];
    const selectedFiles = allStaged.filter((change) => pathMatchesList(change, list));
    if (!selectedFiles.length && !commitInlineAmend) return;
    const excluded = commitInlineAmend ? [] : allStaged.filter((change) => !pathMatchesList(change, list));
    const partiallyStagedExcluded = excluded.filter(unstaged);
    if (partiallyStagedExcluded.length) {
      setError(
        `其他 Changelist 中存在部分暂存（按块/按行暂存）的文件（如 ${partiallyStagedExcluded[0].path}），为避免破坏部分暂存状态，请先处理该文件或切换至“全部更改”后再提交。`,
      );
      return;
    }
    const success = await perform(commitInlineAmend ? 'Amend 提交' : '提交', async () => {
      const excludedPaths = [...new Set(excluded.flatMap(changeListPath))];
      try {
        if (excludedPaths.length) await call('stage_paths', { root: path, paths: excludedPaths, unstage: true });
        await call('create_commit', {
          root: path,
          message,
          ...(commitNoVerify ? { noVerify: true } : {}),
          ...(commitSignoff ? { signoff: true } : {}),
          ...(commitGpgSign ? { gpgSign: true } : {}),
          ...(commitInlineAmend ? { amend: true } : {}),
        });
        const nextMessages = [message.trim(), ...messageHistory.filter((item) => item !== message.trim())].slice(0, 30);
        setMessageHistory(nextMessages);
        try {
          save(`commit.messages.${path}`, nextMessages);
        } catch {
          // ignore storage quota errors after commit succeeds
        }
        setMessage('');
        setCommitInlineAmend(false);
      } finally {
        if (excludedPaths.length) {
          await call('stage_paths', { root: path, paths: excludedPaths, unstage: false }).catch((e) =>
            setError(`提交已完成，但恢复其他 Changelist 暂存状态失败：${String(e)}`),
          );
        }
        await refresh(path).catch((e) => setError(String(e)));
      }
    });
    if (success && pushAfter && activeRoot.current === path) setTransfer('push');
  }

  async function toggleInlineAmend(next: boolean) {
    setCommitInlineAmend(next);
    if (next && root && !message.trim()) {
      try {
        const lastMsg = await call<string>('last_commit_message', { root });
        if (lastMsg && activeRoot.current === root && !messageRef.current.trim()) {
          setMessage(lastMsg);
        }
      } catch {
        // ignore
      }
    }
  }

  async function undoLastCommit() {
    if (!root) return;
    setConfirmUndoCommit(false);
    await perform('撤销上次提交', async () => {
      const undone = await call<string>('undo_last_commit', { root });
      setNotice(`已软撤销提交 ${undone.slice(0, 8)}，改动保留在暂存区`);
      await refresh(root);
    });
  }

  async function previewStashFiles(stash: Status['stashes'][number]) {
    if (!root) return;
    setPreviewStash({ stash, files: [], loading: true });
    try {
      const files = await call<Change[]>('stash_files', { root, hash: stash.hash });
      if (activeRoot.current === root) {
        setPreviewStash({ stash, files, loading: false });
        if (files[0]) {
          setDiffPreview(true);
          setTarget({ path: files[0].path, oldPath: files[0].oldPath, revision: stash.hash });
        }
      }
    } catch (e) {
      if (activeRoot.current === root) {
        setPreviewStash(null);
        setError(String(e));
      }
    }
  }

  async function batchCherryPick(hashes: string[]) {
    if (!root || !status?.repository.head || !status.repository.branch || !hashes.length) return;
    // Order oldest-to-newest according to current page list (page.commits is newest-first)
    const ordered = [...hashes].sort((a, b) => {
      const idxA = page.commits.findIndex((c) => c.hash === a);
      const idxB = page.commits.findIndex((c) => c.hash === b);
      return idxB - idxA;
    });
    setSelectedCommits([]);
    await perform(`批量 Cherry-pick (${ordered.length})`, async () => {
      for (const hash of ordered) {
        const currentStatus = await call<Status>('repository_status', { root });
        if (!currentStatus.repository.head || !currentStatus.repository.branch) break;
        const commitObj = page.commits.find((c) => c.hash === hash);
        await call('start_history', {
          request: {
            action: 'cherry-pick',
            target: hash,
            targetHash: hash,
            expectedHead: currentStatus.repository.head,
            expectedBranch: currentStatus.repository.branch,
            mergeMode: 'auto',
            mainline: commitObj && commitObj.parents.length > 1 ? 1 : null,
          },
        });
      }
      setNotice(`已批量 Cherry-pick ${ordered.length} 个提交`);
      await refresh(root, true);
    });
  }

  function locateHead() {
    const head = status?.repository.head;
    if (!head) return;
    if (view !== 'log') {
      pendingLocateRef.current = head;
      changeView('log');
      if (offset > 0 || branch || search || searchInput || hasActiveLogFilters(logFilters)) {
        setOffset(0);
        setBranch('');
        setSearch('');
        setSearchInput('');
        setLogFilters(EMPTY_FILTERS);
      }
      return;
    }
    if (page.commits.some((c) => c.hash === head)) {
      setSelected(head);
      setScrollToHash({ hash: head, nonce: Date.now() });
      return;
    }
    const hadFilters = Boolean(branch || search || searchInput || hasActiveLogFilters(logFilters));
    if (hadFilters || offset > 0) {
      pendingLocateRef.current = head;
      setOffset(0);
      setBranch('');
      setSearch('');
      setSearchInput('');
      setLogFilters(EMPTY_FILTERS);
      setNotice(hadFilters ? '已清除当前筛选并回到首页定位 HEAD' : '已回到第一页并定位 HEAD');
    } else if (loadingLog) {
      pendingLocateRef.current = head;
    } else {
      setNotice('当前已加载日志中未找到 HEAD 提交');
    }
  }

  function jumpToRefOrHash(raw: string) {
    const trimmed = raw.trim();
    const q = trimmed.toLowerCase();
    if (!q) return;
    if (q === 'head' && status?.repository.head) {
      setJumpRefOpen(false);
      setJumpRefInput('');
      locateHead();
      return;
    }
    const exactRefMatch = page.commits.find((c) =>
      c.refs.some((r) => {
        const clean = normalizeRefToken(r).toLowerCase();
        return clean === q || r.toLowerCase() === q;
      }),
    );
    const hashMatch =
      exactRefMatch ??
      (q.length >= 4 ? page.commits.find((c) => c.hash.toLowerCase().startsWith(q)) : undefined);
    const found =
      hashMatch ?? page.commits.find((c) => c.refs.some((r) => r.toLowerCase().includes(q)));
    if (found) {
      setSelected(found.hash);
      setScrollToHash({ hash: found.hash, nonce: Date.now() });
      setJumpRefOpen(false);
      setJumpRefInput('');
      return;
    }
    const branches = status?.branches ?? [];
    const exactBranch = branches.find(
      (b) => b.name.toLowerCase() === q || b.full.toLowerCase() === q,
    );
    const partialBranches = exactBranch
      ? [exactBranch]
      : branches.filter((b) => b.name.toLowerCase().includes(q));
    if (partialBranches.length === 1) {
      const targetBranch = partialBranches[0];
      pendingLocateRef.current = targetBranch.hash;
      setBranch(targetBranch.full);
      setSearch('');
      setSearchInput('');
      setLogFilters(EMPTY_FILTERS);
      setOffset(0);
      setJumpRefOpen(false);
      setJumpRefInput('');
      setNotice(`当前列表未包含 “${targetBranch.name}”，已切换至该分支日志并定位最新提交`);
      return;
    }
    if (/^[0-9a-f]{4,40}$/i.test(q)) {
      pendingLocateRef.current = q;
      setBranch('');
      setSearch('');
      setSearchInput('');
      setLogFilters({ ...EMPTY_FILTERS, revision: q });
      setOffset(0);
      setJumpRefOpen(false);
      setJumpRefInput('');
      setNotice(`当前页未包含 ${q}，已按提交 SHA 精确检索`);
      return;
    }
    const filtered = Boolean(offset > 0 || branch || search || hasActiveLogFilters(logFilters));
    setNotice(
      filtered
        ? `当前筛选或分页范围内未找到匹配 “${trimmed}” 的提交，可清除筛选后重试`
        : `当前已加载日志中未找到匹配 “${trimmed}” 的提交，可尝试搜索框筛选`,
    );
  }

  async function generateCommitMessage() {
    const path = root;
    if (!path || path !== activeRoot.current) return;
    await perform('按本地规则生成变更摘要', async () => {
      const suggestion = await call<string>('generate_commit_message', { root: path });
      setMessage(suggestion);
    });
  }

  async function copyCommitRevision() {
    if (!commitContext) return;
    try {
      await navigator.clipboard.writeText(commitContext.commit.hash);
      setNotice('已复制提交 Revision');
    } catch (error) {
      setError(`复制 Revision 失败。${String(error)}`);
    }
    setCommitContext(null);
  }

  async function copyText(text: string, label: string) {
    try {
      await navigator.clipboard.writeText(text);
      setNotice(`已复制${label}`);
    } catch {
      setError('无法复制到剪贴板');
    }
  }

  async function openTerminal() {
    if (!root) return;
    try {
      await call('open_in_terminal', { root });
    } catch (e) {
      setError(String(e));
    }
  }

  async function initRepository() {
    const picked = await open({ directory: true, multiple: false, title: '选择要初始化 Git 仓库的目录' });
    if (typeof picked !== 'string' || !picked) return;
    try {
      const initialized = await call<string>('init_repository', { path: picked });
      await openPath(initialized, true);
      setNotice('已初始化新的 Git 仓库');
    } catch (e) {
      setError(String(e));
    }
  }

  function openFileHistoryFor(path: string, tab: 'history' | 'blame' = 'history', rev: string | null = null) {
    setTarget((prev) => ({ path, oldPath: prev?.oldPath ?? null, revision: rev }));
    setFileHistoryTab(tab);
    setFileHistoryRevision(rev);
    setFileHistory(true);
  }

  async function restoreFileFromRevision(revision: string, path: string) {
    await mutate(
      'restore_file_from_revision',
      { revision, path },
      `恢复 ${path} 到 ${revision.slice(0, 8)}`,
    );
  }

  async function saveCommitPatch() {
    if (!commitContext || !root) return;
    const commit = commitContext.commit;
    await perform('生成 Patch', async () => {
      const subject = commit.subject.trim().replace(/[\\/:*?"<>|\r\n]+/g, '-').slice(0, 80) || commit.hash.slice(0, 8);
      const destination = await saveDialog({
        title: '保存 Patch',
        defaultPath: `${subject}.patch`,
        filters: [{ name: 'Patch', extensions: ['patch'] }],
      });
      if (!destination) return;
      await call('write_patch_file', { root, revision: commit.hash, destination });
      setNotice(`已保存 ${commit.hash.slice(0, 8)} 的 Patch`);
      setCommitContext(null);
    });
  }

  async function exportWorktreePatch(paths: string[] = []) {
    if (!root) return;
    await perform('导出本地更改 Patch', async () => {
      const destination = await saveDialog({
        title: '保存本地更改为 Patch',
        defaultPath: 'local-changes.patch',
        filters: [{ name: 'Patch', extensions: ['patch'] }],
      });
      if (!destination) return;
      await call('create_worktree_patch', { root, paths, destination });
      setNotice('已导出本地更改为 Patch 文件');
    });
  }

  async function applyExternalPatch() {
    if (!root) return;
    await perform('应用 Patch 文件', async () => {
      const sourcePath = await open({
        multiple: false,
        directory: false,
        title: '选择要应用到工作区的 Patch 文件',
        filters: [{ name: 'Patch', extensions: ['patch', 'diff'] }],
      });
      if (typeof sourcePath !== 'string' || !sourcePath) return;
      try {
        const res = await call<{ conflicts: boolean; message: string }>('apply_worktree_patch', {
          root,
          sourcePath,
        });
        setNotice(res?.message || 'Patch 已应用');
        await refresh(root, res?.conflicts);
      } finally {
        await refresh(root).catch((e) => setError(String(e)));
      }
    });
  }

  function previewHistory(
    action: HistoryAction,
    target: { target: string; hash: string; label: string; parents?: string[] },
    mergeMode: HistoryRequest['mergeMode'] = 'auto',
  ) {
    const repository = status?.repository;
    if (!repository?.head || !repository.branch || gate.current) return;
    setOperationDialog({
      request: {
        action,
        target: target.target,
        targetHash: target.hash,
        expectedHead: repository.head,
        expectedBranch: repository.branch,
        mergeMode,
        mainline: null,
      },
      label: target.label,
      parents: target.parents ?? [],
    });
  }

  function branchAction(item: Branch, action: BranchAction) {
    if (action === 'compare') {
      setComparisonBase(undefined);
      setComparisonBranch(item.full);
    } else {
      const mode = action.startsWith('merge-') ? action.slice(6) as 'ff-only' | 'no-ff' | 'squash' : 'auto';
      previewHistory(action === 'rebase' ? 'rebase' : 'merge', { target: item.full, hash: item.hash, label: item.name }, mode);
    }
  }

  function openManager(tab: 'branches' | 'tags' | 'stashes' | 'shelves', stash?: Status['stashes'][number], revision = '') {
    setManagerTab(tab);
    setManagerStash(stash);
    setManagerRevision(revision);
    setShowManager(true);
  }

  function openInteractiveFor(commit: Commit, action?: 'reword' | 'fixup' | 'squash' | 'drop') {
    setCommitContext(null);
    setInteractiveBase(commit.parents[0] ?? '');
    setInteractiveAction(action ? { hash: commit.hash, action } : undefined);
    setShowInteractive(true);
  }

  async function previewNavigation(target: string, action: NavigationAction = 'checkout', creating = false) {
    const path = root;
    if (!path || path !== activeRoot.current) return;
    await perform('预览 Git 操作', async () => {
      const preview = await call<NavigationPreview>('preview_navigation', { root: path, target, action });
      if (activeRoot.current !== path) return;
      setNavigationResult(null);
      setNavigationError('');
      setNavigation({ preview, creating });
      setRevisionInput(null);
      setShowRecovery(false);
      setCommitContext(null);
    });
  }

  async function runNavigation(request: NavigationRequest) {
    const path = request.preview.root;
    if (!path || path !== root || path !== activeRoot.current) return;
    await perform(request.preview.action === 'reset' ? 'Reset' : '签出', async () => {
      setNavigationError('');
      try {
        const result = await call<NavigationResult>('execute_navigation', { root: path, request });
        setNavigationResult(result);
        if (result.completed) { setNavigation(null); setNotice(result.message); }
        else if (result.kind === 'restore') { setNavigation(null); setShowRecovery(true); setError(result.message); }
      } catch (e) { setNavigationError(String(e)); }
      finally { await refresh(path).catch((e) => setNavigationError(String(e))); }
    });
  }

  useEffect(() => {
    const hasSaved = hasPersistedTabsState();
    const saved = readPersistedTabsState();
    void call<string | null>('initial_repository')
      .then(async (path) => {
        const session = readUpdateSession();
        const next = path || session?.root;
        if (!startupOpen.current) return;
        if (next) {
          if (saved?.tabs.length) {
            openTabsRef.current = saved.tabs;
            workspaceMetaRef.current = saved.workspaceMeta;
            setOpenTabs(saved.tabs);
            setWorkspaceMeta(saved.workspaceMeta);
          }
          if (await openPath(next, false, true)) {
            if (session && (!path || path === session.root) && activeRoot.current === session.root) setRepositoryMessage(session.root, session.message);
            if (session) save(UPDATE_SESSION, null);
          }
        } else if (hasSaved) {
          const restoredTabs = saved?.tabs ?? [];
          const restoredMeta = saved?.workspaceMeta ?? null;
          openTabsRef.current = restoredTabs;
          workspaceMetaRef.current = restoredMeta;
          setOpenTabs(restoredTabs);
          setWorkspaceMeta(restoredMeta);
          if (saved?.activeRoot && restoredTabs.some((tab) => tab.root === saved.activeRoot)) {
            const opened = await openPath(saved.activeRoot, false, true, true);
            if (!opened && startupOpen.current) {
              setNotice('上次使用的仓库不可用，请明确选择另一个标签或关闭该标签；不会自动切到其他仓库。');
            }
          }
        } else if (startupOpen.current) {
          const folder = readSaved<unknown>('workspace.lastFolder', '');
          if (typeof folder === 'string' && folder) await openFolder(folder, true);
        }
      })
      .catch((e) => setError(String(e)));
  }, []);

  useEffect(() => {
    if (searchInput === search) return;
    const timer = setTimeout(() => {
      if (activeRoot.current !== root) return;
      setSearch(searchInput);
      setOffset(0);
    }, 250);
    return () => clearTimeout(timer);
  }, [root, searchInput, search]);

  useEffect(() => {
    let current = true;
    if (!root || view !== 'log') return;
    if (skipNextLogFetch.current) {
      skipNextLogFetch.current = false;
      setLoadingLog(false);
      return;
    }
    setLoadingLog(true);
    void call<LogPage>('read_log', { root, query: { offset, search, branch, ...logFilters } })
      .then((next) => {
        if (!current || activeRoot.current !== root) return;
        setPage(next);
        const locateTarget = pendingLocateRef.current;
        if (locateTarget) {
          const needle = locateTarget.toLowerCase();
          const matched = next.commits.find(
            (c) => c.hash.toLowerCase() === needle || c.hash.toLowerCase().startsWith(needle),
          );
          pendingLocateRef.current = null;
          if (matched) {
            setSelected(matched.hash);
            setScrollToHash({ hash: matched.hash, nonce: Date.now() });
            return;
          }
        }
        setSelected((hash) =>
          next.commits.some((c) => c.hash === hash) ? hash : (next.commits[0]?.hash ?? null),
        );
      })
      .catch((e) => {
        if (current && activeRoot.current === root) {
          setPage(EMPTY_PAGE);
          setSelected(null);
          setError(String(e));
        }
      })
      .finally(() => {
        if (current && activeRoot.current === root) setLoadingLog(false);
      });
    return () => {
      current = false;
    };
  }, [root, offset, search, branch, logFilters, historyVersion, view]);

  useEffect(() => {
    let current = true;
    setDetails(null);
    if (view !== 'log') return;
    setTarget((value) => (value?.revision === selected ? value : null));
    if (!root || !selected) {
      setLoadingDetails(false);
      return;
    }
    setLoadingDetails(true);
    // Debounce keyboard navigation so that only the settled selection loads files.
    const timer = setTimeout(() => {
      void call<Details>('commit_details', { root, revision: selected })
        .then((next) => {
          if (!current || activeRoot.current !== root) return;
          setDetails(next);
          setTarget((previous) => {
            const change =
              next.changes.find((c) => previous?.revision === selected && c.path === previous.path) ??
              next.changes[0];
            return change ? { path: change.path, oldPath: change.oldPath, revision: selected } : null;
          });
        })
        .catch((e) => {
          if (current && activeRoot.current === root) setError(String(e));
        })
        .finally(() => {
          if (current && activeRoot.current === root) setLoadingDetails(false);
        });
    }, 100);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [root, selected, historyVersion, view]);

  useEffect(() => {
    if (!root) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const subscription = listen<string>('repository-changed', (event) => {
      if (disposed || event.payload !== activeRoot.current) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = undefined;
        if (disposed || event.payload !== activeRoot.current) return;
        if (gate.current) pendingRefresh.current = true;
        else void perform('刷新', () => refresh());
      }, 200);
    });
    void subscription.catch((e) => {
      if (!disposed) setError(String(e));
    });
    return () => {
      disposed = true;
      if (timer) clearTimeout(timer);
      void subscription.then((unlisten) => unlisten()).catch(() => {});
    };
  }, [root]);

  useEffect(() => {
    if (!root) return;
    let lastRefresh = 0;
    const focus = () => {
      if (gate.current || Date.now() - lastRefresh < 2000) return;
      lastRefresh = Date.now();
      void perform('刷新', () => refresh());
    };
    window.addEventListener('focus', focus);
    return () => window.removeEventListener('focus', focus);
  }, [root]);

  useEffect(() => {
    setSelectedCommits((prev) => {
      if (!prev.length) return prev;
      const visible = new Set(page.commits.map((c) => c.hash));
      const next = prev.filter((hash) => visible.has(hash));
      return next.length === prev.length ? prev : next;
    });
  }, [page.commits]);

  useEffect(() => {
    setDetailsFileFilter('');
  }, [selected]);

  useEffect(() => {
    setCommitTemplate('');
    setCommitInlineAmend(false);
    setConfirmUndoCommit(false);
    setSelectedCommits([]);
    setPreviewStash(null);
    setDetailsFileFilter('');
    if (!root) return;
    let active = true;
    void call<string>('read_commit_template', { root })
      .then((tpl) => {
        if (active && tpl.trim()) setCommitTemplate(tpl);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [root]);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void listen<{ paths?: string[] }>('tauri://drag-drop', (event) => {
      if (disposed || gate.current) return;
      const dropped = event.payload?.paths?.[0];
      if (dropped) void openPath(dropped);
    })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  const hasOtherModal = Boolean(
    showSettings ||
      showCommandPalette ||
      showHosting ||
      showClone ||
      showRemotes ||
      showManager ||
      showDiagnostics ||
      showGitConfig ||
      showMaintenance ||
      showShortcuts ||
      showBisect ||
      showSubmodules ||
      branchDialog ||
      showWorktrees ||
      ignorePath !== null ||
      transfer ||
      hunks ||
      showAmend ||
      showInteractive ||
      fileHistory ||
      localHistoryPath !== null ||
      showMultiRepository ||
      showWorkspace ||
      mergePath !== null ||
      operationDialog ||
      discard ||
      navigation ||
      showRecovery ||
      revisionInput !== null ||
      comparisonBranch !== null ||
      review ||
      inMemoryEditCommit ||
      dialog,
  );

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(''), 4500);
    return () => clearTimeout(timer);
  }, [notice]);

  commitRef.current = () => {
    if (busy || conflicts.length || (!stagedFiles.length && !commitInlineAmend)) return Promise.resolve();
    return commit(activeList);
  };

  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (document.querySelector('[aria-modal="true"]')) return;
      if (showUpdates || hasOtherModal) return;
      const targetTag = (event.target as HTMLElement | null)?.tagName;
      const isTyping =
        targetTag === 'INPUT' ||
        targetTag === 'TEXTAREA' ||
        targetTag === 'SELECT' ||
        Boolean((event.target as HTMLElement | null)?.isContentEditable);
      if ((event.ctrlKey || event.metaKey) && event.key === '/') {
        event.preventDefault();
        setShowShortcuts(true);
        return;
      }
      if (!isTyping && !event.ctrlKey && !event.metaKey && !event.altKey && event.key === '?') {
        event.preventDefault();
        setShowShortcuts(true);
        return;
      }
      if (event.altKey && !event.ctrlKey && !event.metaKey && event.key === '1' && root) {
        event.preventDefault();
        changeView('log');
        return;
      }
      if (event.altKey && !event.ctrlKey && !event.metaKey && event.key === '2' && root) {
        event.preventDefault();
        changeView('changes');
        return;
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'g' && view === 'log' && root) {
        event.preventDefault();
        setJumpRefOpen(true);
        return;
      }
      if ((event.ctrlKey || event.metaKey) && event.key === ',') {
        event.preventDefault();
        setShowSettings(true);
        return;
      }
      if (
        (event.ctrlKey || event.metaKey) &&
        !event.altKey &&
        ((!event.shiftKey && event.key.toLowerCase() === 'k') ||
          (event.shiftKey && event.key.toLowerCase() === 'p'))
      ) {
        event.preventDefault();
        setShowCommandPalette(true);
        return;
      }
      if (event.key === 'F5') {
        event.preventDefault();
        if (root) void perform('刷新', () => refresh(undefined, false, true));
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'o') {
        event.preventDefault();
        void chooseRepository();
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'l' && view === 'log') {
        event.preventDefault();
        document.getElementById('text-filter')?.focus();
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 't' && root && !busy) {
        event.preventDefault();
        setTransfer('pull');
      }
      if ((event.ctrlKey || event.metaKey) && event.key === 'Enter' && view === 'changes' && messageRef.current.trim()) {
        event.preventDefault();
        void commitRef.current();
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'w' && openTabsRef.current.length > 0 && activeRoot.current && !busy) {
        event.preventDefault();
        closeTab(activeRoot.current);
        return;
      }
      if (event.ctrlKey && event.key === 'Tab' && openTabsRef.current.length > 1 && !busy) {
        event.preventDefault();
        const tabs = openTabsRef.current;
        const currentIndex = tabs.findIndex((tab) => tab.root === activeRoot.current);
        const step = event.shiftKey ? -1 : 1;
        const nextIndex = currentIndex === -1 ? 0 : (currentIndex + step + tabs.length) % tabs.length;
        void openPath(tabs[nextIndex].root, false, false, true);
        return;
      }
      if ((event.ctrlKey || event.metaKey) && /^[1-9]$/.test(event.key) && openTabsRef.current.length > 0 && !busy) {
        const targetTab = openTabsRef.current[Number(event.key) - 1];
        if (targetTab && targetTab.root !== activeRoot.current) {
          event.preventDefault();
          void openPath(targetTab.root, false, false, true);
          return;
        }
      }
      if (event.key === 'Escape' && !gate.current) setDialog(null);
    };
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  }, [root, view, busy, showUpdates, hasOtherModal]);

  const paletteCommands: PaletteCommand[] = useMemo(() => {
    if (!showCommandPalette) return [];
    const openTabRoots = new Set(openTabs.map((tab) => tab.root));
    const hasConflicts = Boolean(status?.changes.some((c) => c.conflict));
    return [
      { id: 'view-log', label: '切换到「日志」视图', category: '视图与导航', keywords: 'view log history 日志 历史 视图', shortcut: 'Alt+1', icon: 'toolwindows/vcs', disabled: !root, run: () => changeView('log') },
      { id: 'view-changes', label: '切换到「提交」视图', category: '视图与导航', keywords: 'view commit changes 提交 更改 暂存 视图', shortcut: 'Alt+2', icon: 'toolwindows/commit', disabled: !root, run: () => changeView('changes') },
      { id: 'locate-head', label: '定位到 HEAD 提交', category: '视图与导航', keywords: 'locate head current commit 定位 当前提交', icon: 'general/locate', disabled: !root || !status?.repository.head, run: () => locateHead() },
      { id: 'jump-ref', label: '跳转到提交 / 分支 / 标签…', category: '视图与导航', keywords: 'jump goto hash branch tag 跳转', shortcut: 'Ctrl+G', icon: 'general/search', disabled: !root, run: () => { if (view !== 'log') changeView('log'); setJumpRefOpen(true); } },
      { id: 'focus-log-search', label: '搜索提交日志…', category: '视图与导航', keywords: 'search filter log 搜索 日志 筛选', shortcut: 'Ctrl+L', icon: 'general/search', disabled: !root, run: () => { if (view !== 'log') changeView('log'); setTimeout(() => document.getElementById('text-filter')?.focus(), 0); } },
      { id: 'undo-last-commit', label: '撤销上次提交（软重置到暂存区）…', category: '提交', keywords: 'undo last commit soft reset 撤销 上次提交 回退', icon: 'general/undo', disabled: !root || !!busy || !status?.repository.head || status.repository.operation !== 'none', run: () => { if (view !== 'changes') changeView('changes'); setConfirmUndoCommit(true); setNotice('已在提交面板展开撤销确认，点击“确认撤销”即可软回退最近一次提交'); } },
      { id: 'amend-last-commit', label: 'Amend 修正最近一次提交…', category: '提交', keywords: 'amend reword commit 修正 最近提交', icon: 'vcs/commit', disabled: !root || !!busy || !status?.repository.head || !['none', 'rebase'].includes(status.repository.operation), run: () => setShowAmend(true) },
      { id: 'quick-stash', label: '保存当前更改到 Stash…', category: '储藏与补丁', keywords: 'stash save wip 储藏 保存', icon: 'vcsimpl/stash', disabled: !root || !!busy || !status?.changes.length || !status.repository.head || hasConflicts, run: () => setDialog({ kind: 'stash', value: 'Work in progress' }) },
      { id: 'quick-shelf', label: '保存当前更改到 Shelf…', category: '储藏与补丁', keywords: 'shelf shelve patch 搁置 保存', icon: 'vcs/shelf', disabled: !root || !!busy || !status?.changes.length || !status.repository.head || hasConflicts, run: () => setDialog({ kind: 'shelf', value: 'Work in progress' }) },
      { id: 'create-branch', label: '新建并切换分支…', category: '分支', keywords: 'create new branch 新建 分支', icon: 'general/add', disabled: !root || !!busy || status?.repository.operation !== 'none', run: () => { if (status?.repository.head) void previewNavigation('HEAD', 'checkout', true); else setDialog({ kind: 'branch', value: '' }); } },
      { id: 'checkout-revision', label: '签出标签或提交 SHA…', category: '分支', keywords: 'checkout tag sha revision 签出 标签 游离', icon: 'dvcs/branchLabel', disabled: !root || !!busy || status?.repository.operation !== 'none', run: () => setRevisionInput('') },
      { id: 'settings', label: '打开设置中心', category: '界面与设置', keywords: 'settings theme font 主题 字号', shortcut: 'Ctrl+,', icon: 'general/settings', run: () => setShowSettings(true) },
      { id: 'open-repo', label: '打开仓库 / 工作区文件夹', category: '仓库', keywords: 'open folder workspace', shortcut: 'Ctrl+O', icon: 'general/open', run: () => void chooseRepository() },
      { id: 'add-repo-tab', label: '新增仓库标签…', category: '仓库标签', keywords: 'add new tab repository', icon: 'general/add', disabled: !!busy, run: () => void openPath(undefined, false, false, false) },
      { id: 'close-repo-tab', label: '关闭当前仓库标签', category: '仓库标签', keywords: 'close tab', shortcut: 'Ctrl+W', icon: 'general/close', disabled: !!busy || !root, run: () => { if (root) closeTab(root); } },
      { id: 'close-other-tabs', label: '关闭其他仓库标签', category: '仓库标签', keywords: 'close other tabs', icon: 'general/close', disabled: !!busy || openTabs.length <= 1 || !root, run: () => { if (root) closeOtherTabs(root); } },
      { id: 'close-all-tabs', label: '关闭全部仓库标签', category: '仓库标签', keywords: 'close all tabs', icon: 'general/close', disabled: !!busy || !openTabs.length, run: () => closeAllTabs() },
      { id: 'workspace', label: '管理工作区多仓库', category: '仓库', keywords: 'workspace scan', icon: 'nodes/folder', run: () => { startupOpen.current = false; setShowWorkspace(true); } },
      { id: 'clone', label: '克隆远程仓库', category: '仓库', keywords: 'clone git', icon: 'general/add', run: () => setShowClone(true) },
      { id: 'init-repo', label: '初始化新的 Git 仓库 (git init)', category: '仓库', keywords: 'init new repo', icon: 'general/add', run: () => void initRepository() },
      { id: 'open-terminal', label: '在系统终端中打开当前仓库', category: '仓库', keywords: 'terminal shell powershell cmd', icon: 'toolwindows/vcs', disabled: !root || !!busy, run: () => void openTerminal() },
      { id: 'git-config', label: 'Git 身份与基础配置 (user.name / email)', category: '设置', keywords: 'config user name email autocrlf', icon: 'general/settings', disabled: !root || !!busy, run: () => setShowGitConfig(true) },
      { id: 'update-project', label: '更新项目 (Pull / Auto-Shelf)', category: '远程同步', keywords: 'pull update rebase merge', shortcut: 'Ctrl+T', icon: 'vcs/update', disabled: !root || !!busy, run: () => setTransfer('pull') },
      { id: 'fetch', label: 'Fetch 获取远程更新', category: '远程同步', keywords: 'fetch remote', icon: 'vcs/fetch', disabled: !root || !!busy, run: () => setTransfer('fetch') },
      { id: 'push', label: 'Push 推送提交', category: '远程同步', keywords: 'push remote', icon: 'vcs/push', disabled: !root || !!busy, run: () => setTransfer('push') },
      { id: 'refresh', label: '刷新仓库状态与日志', category: '仓库', keywords: 'refresh reload', shortcut: 'F5', icon: 'general/refresh', disabled: !root || !!busy, run: () => void perform('刷新', () => refresh(undefined, false, true)) },
      { id: 'shelves', label: 'Shelf 管理（独立 Patch 搁置与回收站）', category: '储藏与补丁', keywords: 'shelf unshelve patch', icon: 'vcs/shelf', disabled: !root || !!busy, run: () => openManager('shelves') },
      { id: 'stashes', label: 'Git Stash 储藏管理', category: '储藏与补丁', keywords: 'stash pop apply', icon: 'vcsimpl/stash', disabled: !root || !!busy, run: () => openManager('stashes') },
      { id: 'branches', label: '分支、标签与 Stash 管理', category: '分支', keywords: 'branch tag', icon: 'dvcs/branchLabel', disabled: !root || !!busy, run: () => openManager('branches') },
      { id: 'multi-repo', label: '多仓库同步、跨仓分支控制与聚合日志', category: '多仓库', keywords: 'multi repo sync branch', icon: 'nodes/folder', disabled: !root || !!busy, run: () => setShowMultiRepository(true) },
      { id: 'remotes', label: '管理远程仓库 (Remotes)', category: '远程同步', keywords: 'remote origin url', icon: 'vcs/cloud', disabled: !root || !!busy, run: () => setShowRemotes(true) },
      { id: 'worktrees', label: 'Worktree 多工作树管理', category: '仓库', keywords: 'worktree', icon: 'nodes/folder', disabled: !root || !!busy, run: () => setShowWorktrees(true) },
      { id: 'interactive', label: '交互式 Rebase', category: '历史', keywords: 'rebase squash fixup reword', icon: 'vcs/merge', disabled: !root || !!busy, run: () => { setInteractiveBase(''); setInteractiveAction(undefined); setShowInteractive(true); } },
      { id: 'file-history', label: '文件历史、Blame 与选区演变 (git log -L)', category: '历史', keywords: 'history blame selection', icon: 'vcs/history', disabled: !root || !!busy, run: () => { setFileHistoryTab('history'); setFileHistoryRevision(target?.revision ?? null); setFileHistory(true); } },
      { id: 'revision-tree', label: '浏览提交时刻完整仓库文件树', category: '历史', keywords: 'tree revision ls-tree', icon: 'nodes/folder', disabled: !root || !!busy, run: () => { setFileHistoryTab('tree'); setFileHistoryRevision(selected ?? status?.repository.head ?? 'HEAD'); setFileHistory(true); } },
      { id: 'local-history', label: 'Local History 本地历史快照', category: '历史', keywords: 'local history snapshot', icon: 'vcs/history', disabled: !root || !!busy, run: () => setLocalHistoryPath('') },
      { id: 'recovery', label: '操作恢复与 Reflog', category: '历史', keywords: 'reflog recovery', icon: 'general/undo', disabled: !root || !!busy, run: () => setShowRecovery(true) },
      { id: 'ignore', label: '忽略规则 (.gitignore) 管理', category: '仓库', keywords: 'gitignore ignore', icon: 'toolwindows/commit', disabled: !root || !!busy, run: () => setIgnorePath('') },
      { id: 'diagnostics', label: 'Git 诊断信息', category: '诊断', keywords: 'diagnostics doctor', icon: 'general/settings', disabled: !root || !!busy, run: () => setShowDiagnostics(true) },
      { id: 'toggle-console', label: '打开 / 关闭 Git Console 控制台', category: '诊断', keywords: 'console log output 控制台 命令日志', icon: 'toolwindows/vcs', run: () => setShowConsole((v) => !v) },
      { id: 'maintenance', label: '仓库清理 (Clean)、远端修剪 (Prune)、GC 与 Git LFS', category: '仓库', keywords: 'clean prune gc lfs maintenance', icon: 'general/settings', disabled: !root || !!busy, run: () => setShowMaintenance(true) },
      { id: 'shortcuts', label: '快捷键速查面板', category: '帮助', keywords: 'shortcuts keyboard keys 快捷键', shortcut: 'Ctrl+/', icon: 'general/search', run: () => setShowShortcuts(true) },
      { id: 'bisect', label: 'Git Bisect 二分排错', category: '诊断', keywords: 'bisect', icon: 'general/search', disabled: !root || !!busy, run: () => setShowBisect(true) },
      { id: 'submodules', label: 'Submodule 子模块管理', category: '仓库', keywords: 'submodule', icon: 'nodes/folder', disabled: !root || !!busy, run: () => setShowSubmodules(true) },
      ...(status?.branches
        .filter((b) => !b.remote && !b.current)
        .slice(0, 12)
        .map((b) => ({
          id: `checkout-${b.full}`,
          label: `切换分支：${b.name}`,
          category: '分支切换',
          keywords: `checkout switch branch ${b.name}`,
          icon: 'dvcs/branchLabel',
          disabled: !!busy || status.repository.operation !== 'none',
          run: () => void previewNavigation(b.full),
        })) ?? []),
      ...(status?.branches
        .filter((b) => !b.current)
        .slice(0, 12)
        .map((b) => ({
          id: `compare-${b.full}`,
          label: `比较分支：${b.name} ↔ 当前 HEAD`,
          category: '分支比较',
          keywords: `compare diff branch 比较 对比 ${b.name}`,
          icon: 'vcs/diff',
          disabled: !!busy || !status.repository.head,
          run: () => {
            setComparisonBase(undefined);
            setComparisonBranch(b.full);
          },
        })) ?? []),
      ...openTabs
        .filter((tab) => tab.root !== root)
        .map((tab) => ({
          id: `tab-${tab.root}`,
          label: `切换标签：${tab.name}`,
          category: '已打开标签',
          keywords: tab.root,
          icon: 'nodes/folder',
          disabled: !!busy,
          run: () => void openPath(tab.root, false, false, true),
        })),
      ...recent
        .filter((p) => p !== root && !openTabRoots.has(p))
        .map((p) => ({
          id: `recent-${p}`,
          label: `打开最近仓库：${p.replaceAll('\\', '/').split('/').pop()}`,
          category: '最近仓库',
          keywords: p,
          icon: 'nodes/folder',
          disabled: !!busy,
          run: () => void openPath(p),
        })),
    ];
  }, [showCommandPalette, busy, root, openTabs, recent, status, target?.revision, selected, view, offset, branch, search, searchInput, logFilters, page.commits, loadingLog]);

  const otherRecent = useMemo(() => recent.filter((path) => path !== root), [recent, root]);
  const handleSelectCommit = useCallback((commit: Commit) => {
    setPreviewStash(null);
    setSelected(commit.hash);
  }, []);
  const handleCommitContextMenu = useCallback((commit: Commit, x: number, y: number) => {
    setSelected(commit.hash);
    setRefContext(null);
    setCommitContext({ commit, x, y });
  }, []);
  const handleRefContextMenu = useCallback((refName: string, commit: Commit, x: number, y: number) => {
    setSelected(commit.hash);
    setCommitContext(null);
    setRefContext({ refName, commit, x, y });
  }, []);

  function changeView(next: View) {
    setView(next);
    setTarget(null);
    if (root && root === activeRoot.current) {
      savePersistedTabSession(root, { view: next, branch, activeChangeList });
    }
  }

  const activeList = useMemo(
    () => changeLists.find((list) => list.id === activeChangeList),
    [changeLists, activeChangeList],
  );
  const { stagedFiles, unstagedFiles, conflicts } = useMemo(() => {
    const changes = status?.changes ?? [];
    const stagedList: Change[] = [];
    const unstagedList: Change[] = [];
    const conflictList: Change[] = [];
    for (const change of changes) {
      if (change.conflict) conflictList.push(change);
      if (pathMatchesList(change, activeList)) {
        if (staged(change)) stagedList.push(change);
        if (unstaged(change)) unstagedList.push(change);
      }
    }
    return { stagedFiles: stagedList, unstagedFiles: unstagedList, conflicts: conflictList };
  }, [status?.changes, activeList]);
  const selectedCommit = page.commits.find((commit) => commit.hash === selected);
  const historyDisabled =
    !!busy || !status?.repository.branch || status.repository.operation !== 'none' || !!status.changes.length;
  const showLocalDiff = (change: Change, area: 'staged' | 'unstaged' = 'unstaged') =>
    setTarget({ path: change.path, oldPath: change.oldPath, revision: null, area });

  return (
    <div class="desktop-app">
      <AppHeader
        root={root}
        status={status}
        recent={recent}
        busy={!!busy}
        showHosting={showHosting}
        showSettings={showSettings}
        onChooseRepository={() => void chooseRepository()}
        onOpenPath={(path) => void openPath(path)}
        onOpenWorkspace={() => {
          startupOpen.current = false;
          setShowWorkspace(true);
        }}
        onOpenCommandPalette={() => setShowCommandPalette(true)}
        onOpenSettings={() => setShowSettings(true)}
        onToggleHosting={() => setShowHosting(!showHosting)}
        onOpenClone={() => setShowClone(true)}
        onOpenRemotes={() => setShowRemotes(true)}
        onOpenManager={(tab) => openManager(tab)}
        onOpenWorktrees={() => setShowWorktrees(true)}
        onOpenIgnore={() => setIgnorePath('')}
        onOpenInteractive={() => {
          setInteractiveBase('');
          setInteractiveAction(undefined);
          setShowInteractive(true);
        }}
        onOpenFileHistory={() => {
          setFileHistoryTab('history');
          setFileHistoryRevision(target?.revision ?? null);
          setFileHistory(true);
        }}
        onOpenRevisionTree={() => {
          setFileHistoryTab('tree');
          setFileHistoryRevision(selected ?? status?.repository.head ?? 'HEAD');
          setFileHistory(true);
        }}
        onOpenLocalHistory={() => setLocalHistoryPath('')}
        onOpenMultiRepo={() => setShowMultiRepository(true)}
        onOpenDiagnostics={() => setShowDiagnostics(true)}
        onOpenBisect={() => setShowBisect(true)}
        onOpenSubmodules={() => setShowSubmodules(true)}
        onOpenRevisionInput={() => setRevisionInput('')}
        onOpenRecovery={() => setShowRecovery(true)}
        onOpenTransfer={(action) => setTransfer(action)}
        onRefresh={() => void perform('刷新', () => refresh(undefined, false, true))}
        onOpenTerminal={() => void openTerminal()}
        onOpenGitConfig={() => setShowGitConfig(true)}
        onOpenMaintenance={() => setShowMaintenance(true)}
        onOpenShortcuts={() => setShowShortcuts(true)}
        onQuickCheckout={(branchFull) => void previewNavigation(branchFull)}
        onCreateBranch={() => {
          if (status?.repository.head) void previewNavigation('HEAD', 'checkout', true);
          else setDialog({ kind: 'branch', value: '' });
        }}
      />

      {openTabs.length > 0 && (
        <WorkspaceRepositoryBar
          tabs={openTabs}
          workspaceMeta={workspaceMeta}
          root={root}
          busy={!!busy}
          status={status}
          recent={recent}
          onSelect={(path) => { if (path !== root) void openPath(path, false, false, true); }}
          onAdd={() => void openPath(undefined, false, false, false)}
          onOpenRecent={(path) => void openPath(path)}
          onCloseTab={closeTab}
          onCloseOtherTabs={closeOtherTabs}
          onCloseTabsToRight={closeTabsToRight}
          onCloseAllTabs={closeAllTabs}
          onReorderTabs={reorderTabs}
          onManage={() => { startupOpen.current = false; setShowWorkspace(true); }}
          onMultiRepo={() => setShowMultiRepository(true)}
        />
      )}

      {error && (
        <div class="message error-message" role="alert">
          <span>{error}</span>
          <ToolButton icon="general/close" label="关闭错误" onClick={() => setError('')} />
        </div>
      )}
      {notice && (
        <div class="message notice-message" role="status">
          <span>{notice}</span>
          <ToolButton icon="general/close" label="关闭通知" onClick={() => setNotice('')} />
        </div>
      )}

      {showHosting ? (
        <Suspense fallback={<div class="empty">正在加载托管平台…</div>}>
          <HostingView
            localRoot={root}
            onClose={() => setShowHosting(false)}
            onOpen={async (path) => {
              if (await openPath(path, true)) setShowHosting(false);
            }}
          />
        </Suspense>
      ) : !status ? (
        <main class="welcome">
          <div class="welcome-heading">
            <Icon name="toolwindows/vcs" />
            <h1>IdeaGitTool</h1>
          </div>
          <p>Git 工作区</p>
          <div class="welcome-actions">
            <button class="primary" disabled={!!busy} onClick={() => void chooseRepository()}>
              <Icon name="general/open" />
              打开 Git 仓库
            </button>
            <button disabled={!!busy} onClick={() => void openFolder()}>打开包含多个仓库的文件夹</button>
            <button disabled={!!busy} onClick={() => setShowClone(true)}>克隆远程仓库</button>
            <button disabled={!!busy} onClick={() => void initRepository()}>初始化新仓库</button>
          </div>
          {!!recent.length && (
            <section class="recent">
              <h2>最近项目</h2>
              {recent.map((path) => (
                <button disabled={!!busy} key={path} title={path} onClick={() => void openPath(path)}>
                  <Icon name="nodes/folder" />
                  <span class="recent-path">
                    <strong>{path.replaceAll('\\', '/').split('/').pop()}</strong>
                    <span class="ellipsis muted">{path}</span>
                  </span>
                </button>
              ))}
            </section>
          )}
          <small>Ctrl+O 打开仓库</small>
        </main>
      ) : (
        <>
          <nav class="workspace-tabs" aria-label="Git 工作区">
            <span class="tool-window-title">Git</span>
            <button
              class={view === 'log' ? 'active' : ''}
              aria-pressed={view === 'log'}
              onClick={() => changeView('log')}
            >
              <Icon name="toolwindows/vcs" />
              日志
            </button>
            <button
              class={view === 'changes' ? 'active' : ''}
              aria-pressed={view === 'changes'}
              onClick={() => changeView('changes')}
            >
              <Icon name="toolwindows/commit" />
              提交<span class="count">{status.changes.length}</span>
            </button>
            <span class="spacer" />
            {(conflicts.length > 0 || status.repository.operation !== 'none') && (
              <button class="operation" disabled={!!busy} onClick={() => setMergePath('')}>
                <Icon name="vcs/merge" />
                {status.repository.operation === 'none' ? '处理冲突' : status.repository.operation}
                <span class="count">{conflicts.length}</span>
              </button>
            )}
          </nav>
          {(liveOperation || recovery?.operation !== 'none' && recovery?.operation || recovery?.records.some((r) => !['completed', 'failed-restored'].includes(r.phase) && (r.stashSha || r.phase === 'interrupted'))) && <div class="navigation-operation-bar" role="status">
            <span>{liveOperation ? `${liveOperation.action} · ${liveOperation.phase}` : recovery?.operation !== 'none' ? `${recovery?.operation} · ${recovery?.progress ?? ''} · ${recovery?.reason}` : '本地修改备份或中断操作可恢复'}</span>
            {recovery?.current && <span class="mono">{recovery.current.slice(0, 8)}</span>}
            <span class="spacer" /><button disabled={!!busy} onClick={() => setShowRecovery(true)}>查看操作恢复</button>
          </div>}
          <div class="workspace">
            {view === 'log' ? (
              <Split key="log" storageKey="branches" initial={228} min={170} label="调整分支栏宽度">
                <RepositorySidebar
                  status={status}
                  branch={branch}
                  busy={!!busy}
                  recent={otherRecent}
                  onFilter={(value) => {
                    setBranch(value);
                    setOffset(0);
                  }}
                  onCheckout={(value) => void previewNavigation(value)}
                  onCreate={(item) => {
                    if (status.repository.head) void previewNavigation(item?.full ?? 'HEAD', 'checkout', true);
                    else setDialog({ kind: 'branch', value: '' });
                  }}
                  onManage={() => openManager('branches')}
                  onEdit={(branch, action) => setBranchDialog({ branch, action })}
                  onFetch={() => setTransfer('fetch')}
                  onStash={() => setDialog({ kind: 'stash', value: 'Work in progress' })}
                  onApplyStash={(stash, pop) => void mutate('edit_stash', { expected: status.stashes, request: {
                    action: pop ? 'pop' : 'apply', hash: stash.hash, reference: stash.reference,
                    message: '', keepIndex: false, includeUntracked: false, paths: [],
                  } }, pop ? '弹出储藏' : '应用储藏', true)}
                  onDropStash={(stash) => void mutate('edit_stash', { expected: status.stashes, request: {
                    action: 'drop', hash: stash.hash, reference: stash.reference,
                    message: '', keepIndex: false, includeUntracked: false, paths: [],
                  } }, '删除储藏')}
                  onPreviewStash={(stash) => void previewStashFiles(stash)}
                  selectedStashHash={previewStash?.stash.hash ?? null}
                  onManageStash={(stash) => openManager('stashes', stash)}
                  onManageTags={() => openManager('tags')}
                  onManageRemotes={() => setShowRemotes(true)}
                  onPruneRemote={(remoteName) =>
                    void perform(`修剪远端 ${remoteName}`, async () => {
                      const msg = await call<string>('remote_prune', { root, remote: remoteName });
                      setNotice(msg);
                      await refresh(root);
                    })
                  }
                  onCopyText={(text, label) => void copyText(text, label)}
                  onOpen={(path) => void openPath(path)}
                  onAction={branchAction}
                />
                <Split storageKey="details" initial={300} min={240} second label="调整提交详情宽度">
                  <Split
                    storageKey="log-diff"
                    initial={270}
                    min={130}
                    vertical
                    second
                    label="调整差异预览高度"
                    hideSecond={!diffPreview}
                  >
                    <section class="history-panel">
                      <div class="log-toolbar">
                        <label class="log-preview-toggle">
                          <input type="checkbox" checked={diffPreview} onChange={(event) => setDiffPreview(event.currentTarget.checked)} />
                          显示 diff 预览
                        </label>
                        <label class="search-field">
                          <Icon name="general/search" />
                          <input
                            id="text-filter"
                            aria-label="搜索提交"
                            placeholder="搜索提交说明"
                            value={searchInput}
                            onInput={(event) => setSearchInput(event.currentTarget.value)}
                          />
                        </label>
                        <span class="filter-chip">
                          <Icon name="dvcs/branchLabel" />
                          <span class="ellipsis">
                            {branch ? branch.replace(/^refs\/(heads|remotes)\//, '') : '所有分支'}
                          </span>
                          {branch && (
                            <ToolButton
                              icon="general/close"
                              label="清除分支筛选"
                              onClick={() => {
                                setBranch('');
                                setOffset(0);
                              }}
                            />
                          )}
                        </span>
                        <button aria-expanded={showLogFilters} onClick={() => setShowLogFilters(!showLogFilters)}>
                          高级筛选{hasActiveLogFilters(logFilters) ? ' · 已启用' : ''}
                        </button>
                        {hasActiveLogFilters(logFilters) && (
                          <ToolButton
                            icon="general/close"
                            label="清除高级筛选"
                            onClick={() => {
                              setLogFilters(EMPTY_FILTERS);
                              setOffset(0);
                            }}
                          />
                        )}
                        <button
                          type="button"
                          disabled={!status.repository.head}
                          title="定位并选中当前 HEAD 提交（若被筛选或不在首页将自动回到首页定位）"
                          onClick={() => locateHead()}
                        >
                          定位 HEAD
                        </button>
                        <button
                          type="button"
                          title="按 Hash / 分支 / 标签快速跳转 · Ctrl+G"
                          onClick={() => setJumpRefOpen((v) => !v)}
                        >
                          跳转
                        </button>
                      </div>
                      {jumpRefOpen && (
                        <form
                          class="batch-selection-bar log-jump-bar"
                          onSubmit={(e) => {
                            e.preventDefault();
                            jumpToRefOrHash(jumpRefInput);
                          }}
                        >
                          <input
                            autoFocus
                            type="text"
                            value={jumpRefInput}
                            placeholder="输入提交 Hash 前缀、分支名或标签名回车跳转…"
                            onInput={(e) => setJumpRefInput(e.currentTarget.value)}
                            onKeyDown={(e) => {
                              if (e.key === 'Escape') setJumpRefOpen(false);
                            }}
                          />
                          <button type="submit" disabled={!jumpRefInput.trim()}>定位</button>
                          <button type="button" onClick={() => setJumpRefOpen(false)}>关闭</button>
                        </form>
                      )}
                      {selectedCommits.length >= 2 && (
                        <div class="batch-selection-bar">
                          <span>已多选 {selectedCommits.length} 个提交</span>
                          {selectedCommits.length === 2 && (
                            <button
                              type="button"
                              disabled={!!busy}
                              onClick={() => {
                                const [h1, h2] = selectedCommits;
                                const i1 = page.commits.findIndex((c) => c.hash === h1);
                                const i2 = page.commits.findIndex((c) => c.hash === h2);
                                // Older commit as base, newer commit as target
                                const baseHash = i1 > i2 ? h1 : h2;
                                const targetHash = i1 > i2 ? h2 : h1;
                                setComparisonBase(baseHash);
                                setComparisonBranch(targetHash);
                              }}
                            >
                              对比这 2 个提交
                            </button>
                          )}
                          <button
                            type="button"
                            disabled={historyDisabled}
                            title={status.changes.length ? '请先提交或储藏当前工作区更改' : '按时间顺序批量 Cherry-pick 所选提交'}
                            onClick={() => void batchCherryPick(selectedCommits)}
                          >
                            批量 Cherry-pick ({selectedCommits.length})
                          </button>
                          <span class="spacer" />
                          <button type="button" onClick={() => setSelectedCommits([])}>清除选择</button>
                        </div>
                      )}
                      {showLogFilters && <LogFilterPanel key={root} root={root} filters={logFilters} search={searchInput} branch={branch}
                        onApply={(filters, text, branch) => {
                          setLogFilters(filters);
                          setSearchInput(text);
                          setSearch(text);
                          setBranch(branch);
                          setOffset(0);
                        }} />}
                      {loadingLog ? (
                        <div class="empty">正在加载提交…</div>
                      ) : (
                        <LogTable
                          commits={page.commits}
                          selected={selected}
                          selectedHashes={selectedCommits}
                          scrollToHash={scrollToHash}
                          onSelect={handleSelectCommit}
                          onMultiSelect={setSelectedCommits}
                          onContextMenu={handleCommitContextMenu}
                          onRefContextMenu={handleRefContextMenu}
                        />
                      )}
                      <div class="pagination">
                        <span class="muted">
                          {page.commits.length ? offset + 1 + '–' + (offset + page.commits.length) : '0'}{' '}
                          条提交
                        </span>
                        <span class="spacer" />
                        <ToolButton
                          icon="general/up"
                          label="上一页提交"
                          disabled={!!busy || loadingLog || offset === 0}
                          onClick={() => setOffset(Math.max(0, offset - 200))}
                        />
                        <ToolButton
                          icon="general/down"
                          label="下一页提交"
                          disabled={!!busy || loadingLog || !page.hasMore}
                          onClick={() => setOffset(offset + 200)}
                        />
                      </div>
                    </section>
                    {diffPreview && mergePath === null && !review ? (
                      <DiffView key={root} root={root} target={target} version={target?.revision ? historyVersion : version} />
                    ) : (
                      <div />
                    )}
                  </Split>
                  <aside class="details-panel">
                    <div class="panel-heading">
                      <Icon name="vcs/changelist" />
                      <span>变更文件</span>
                      <span class="tree-hint">{details?.changes.length ?? 0}</span>
                      <span class="spacer" />
                      <ToolButton
                        icon="nodes/folder"
                        label="按目录分组文件"
                        active={groupFilesByDir}
                        onClick={() => setGroupFilesByDir(!groupFilesByDir)}
                      />
                      <ActionMenu label="提交操作" text="操作" disabled={!selectedCommit || !!busy}>
                        <button disabled={status.repository.operation !== 'none'} onClick={() => selectedCommit && void previewNavigation(selectedCommit.hash)}>签出此提交…</button>
                        <button disabled={status.repository.operation !== 'none'} onClick={() => selectedCommit && void previewNavigation(selectedCommit.hash, 'checkout', true)}>从此提交创建分支…</button>
                        <button disabled={!status.repository.branch || status.repository.operation !== 'none'} onClick={() => selectedCommit && void previewNavigation(selectedCommit.hash, 'reset')}>重置当前分支到此提交…</button>
                        <hr />
                        <button
                          disabled={historyDisabled}
                          title={status.changes.length ? '先提交或保存到 Stash' : ''}
                          onClick={() => {
                            if (selectedCommit)
                              previewHistory('cherry-pick', {
                                target: selectedCommit.hash,
                                hash: selectedCommit.hash,
                                label: selectedCommit.subject,
                                parents: selectedCommit.parents,
                              });
                          }}
                        >
                          Cherry-pick…
                        </button>
                        <button
                          disabled={historyDisabled}
                          title={status.changes.length ? '先提交或保存到 Stash' : ''}
                          onClick={() => {
                            if (selectedCommit)
                              previewHistory('revert', {
                                target: selectedCommit.hash,
                                hash: selectedCommit.hash,
                                label: selectedCommit.subject,
                                parents: selectedCommit.parents,
                              });
                          }}
                        >
                          Revert…
                        </button>
                        <hr />
                        <button
                          disabled={!selectedCommit}
                          onClick={() => {
                            if (!selectedCommit) return;
                            setFileHistoryTab('tree');
                            setFileHistoryRevision(selectedCommit.hash);
                            setFileHistory(true);
                          }}
                        >
                          浏览此提交的完整仓库文件树…
                        </button>
                        <button
                          disabled={!details || details.commit.parents.length !== 1 || !status.repository.branch || status.repository.operation !== 'none'}
                          onClick={() => {
                            if (!details) return;
                            setInMemoryEditCommit(details);
                            setInMemoryEditPaths([]);
                            setInMemoryEditAction('extract-changes');
                            setInMemoryEditMessage(`Extract from ${details.commit.subject}`);
                          }}
                        >
                          拆分或剔除此提交中的文件变更 (In-Memory)…
                        </button>
                      </ActionMenu>
                    </div>
                    {previewStash ? (
                      <>
                        <div class="batch-selection-bar stash-preview-bar">
                          <span class="ellipsis" title={previewStash.stash.message}>
                            储藏预览：{previewStash.stash.reference} · {previewStash.stash.message}
                          </span>
                          <span class="spacer" />
                          <button
                            type="button"
                            disabled={!!busy}
                            onClick={() =>
                              void mutate(
                                'edit_stash',
                                {
                                  expected: status.stashes,
                                  request: {
                                    action: 'apply',
                                    hash: previewStash.stash.hash,
                                    reference: previewStash.stash.reference,
                                    message: '',
                                    keepIndex: false,
                                    includeUntracked: false,
                                    paths: [],
                                  },
                                },
                                '应用储藏',
                                true,
                              )
                            }
                          >
                            应用
                          </button>
                          <button
                            type="button"
                            disabled={!!busy}
                            onClick={() =>
                              void mutate(
                                'edit_stash',
                                {
                                  expected: status.stashes,
                                  request: {
                                    action: 'pop',
                                    hash: previewStash.stash.hash,
                                    reference: previewStash.stash.reference,
                                    message: '',
                                    keepIndex: false,
                                    includeUntracked: false,
                                    paths: [],
                                  },
                                },
                                '弹出储藏',
                                true,
                              ).then((ok) => {
                                if (ok) setPreviewStash(null);
                              })
                            }
                          >
                            弹出
                          </button>
                          <button type="button" onClick={() => setPreviewStash(null)}>返回提交</button>
                        </div>
                        {previewStash.loading ? (
                          <div class="empty">正在读取储藏文件…</div>
                        ) : (
                          <ChangeList
                            changes={previewStash.files}
                            selected={target?.path}
                            groupByDir={groupFilesByDir}
                            busy={!!busy}
                            onCopyPath={(path) => void copyText(path, '文件路径')}
                            onSelect={(change) => {
                              setDiffPreview(true);
                              setTarget({
                                path: change.path,
                                oldPath: change.oldPath,
                                revision: previewStash.stash.hash,
                              });
                            }}
                          />
                        )}
                      </>
                    ) : loadingDetails ? (
                      <div class="empty">正在读取…</div>
                    ) : details ? (
                      <>
                        {details.changes.length > 5 && (
                          <div class="details-file-search">
                            <input
                              type="text"
                              value={detailsFileFilter}
                              placeholder={`筛选 ${details.changes.length} 个变更文件…`}
                              aria-label="筛选提交变更文件"
                              onInput={(e) => setDetailsFileFilter(e.currentTarget.value)}
                            />
                            {detailsFileFilter && (
                              <button type="button" onClick={() => setDetailsFileFilter('')}>×</button>
                            )}
                          </div>
                        )}
                        <ChangeList
                          changes={
                            detailsFileFilter.trim()
                              ? details.changes.filter((c) =>
                                  c.path.toLowerCase().includes(detailsFileFilter.trim().toLowerCase()),
                                )
                              : details.changes
                          }
                          selected={target?.path}
                          groupByDir={groupFilesByDir}
                          busy={!!busy}
                          onOpen={(change) => setReview({ root, details, path: change.path })}
                          onFileHistory={(path) => openFileHistoryFor(path, 'history', details.commit.hash)}
                          onFileBlame={(path) => openFileHistoryFor(path, 'blame', details.commit.hash)}
                          onCopyPath={(path) => void copyText(path, '文件路径')}
                          onRestoreRevision={(path) => void restoreFileFromRevision(details.commit.hash, path)}
                          onSelect={(change) =>
                            setTarget({
                              path: change.path,
                              oldPath: change.oldPath,
                              revision: details.commit.hash,
                            })
                          }
                        />
                        <section class="commit-details">
                          <div class="commit-detail-heading">
                            <Icon name="vcs/commit" />
                            <span class="mono">{details.commit.hash.slice(0, 8)}</span>
                            {details.signatureStatus && details.signatureStatus !== 'N' && (
                              <span
                                class={
                                  'signature-badge ' +
                                  (details.signatureStatus === 'G'
                                    ? 'sig-good'
                                    : details.signatureStatus === 'U'
                                      ? 'sig-untrusted'
                                      : 'sig-bad')
                                }
                                title={details.signatureSigner || `签名状态：${details.signatureStatus}`}
                              >
                                {details.signatureStatus === 'G'
                                  ? '✓ 已验证签名'
                                  : details.signatureStatus === 'U'
                                    ? '✓ 有效签名'
                                    : details.signatureStatus === 'X' ||
                                        details.signatureStatus === 'Y' ||
                                        details.signatureStatus === 'R'
                                      ? '⚠ 签名过期/吊销'
                                      : '✕ 签名未通过'}
                                {details.signatureSigner ? ` · ${details.signatureSigner}` : ''}
                              </span>
                            )}
                          </div>
                          <strong>{details.commit.subject}</strong>
                          <p class="commit-body">{details.body}</p>
                          <div class="commit-author">
                            <span class="avatar">{details.commit.author.charAt(0).toUpperCase()}</span>
                            <span>
                              <span>{details.commit.author}</span>
                              <small>{details.commit.email}</small>
                            </span>
                          </div>
                          <span class="muted">
                            {new Date(details.commit.time * 1000).toLocaleString('zh-CN')}
                          </span>
                          <span class="mono commit-hash">{details.commit.hash}</span>
                        </section>
                      </>
                    ) : (
                      <div class="empty">选择一条提交查看文件</div>
                    )}
                  </aside>
                </Split>
              </Split>
            ) : (
              <Split key="commit" storageKey="commit" initial={340} min={270} label="调整提交面板宽度">
                <section class="changes-panel">
                  <div class="panel-heading">
                    <span>本地更改</span>
                    <label class="change-list-filter">
                      Changelist
                      <select
                        aria-label="选择 Changelist"
                        disabled={!!busy}
                        value={activeChangeList}
                        onChange={(event) => setActiveChangeList(event.currentTarget.value)}
                      >
                        <option value="">全部更改</option>
                        {changeLists.map((list) => <option key={list.id} value={list.id}>{list.name}</option>)}
                      </select>
                    </label>
                    <button disabled={!!busy} onClick={() => { setNewChangeListName(''); setChangeListTarget(null); setNewChangeListDialog(true); }}>新建 Changelist</button>
                    <span class="spacer" />
                    <ToolButton
                      icon="nodes/folder"
                      label="按目录分组文件"
                      active={groupFilesByDir}
                      onClick={() => setGroupFilesByDir(!groupFilesByDir)}
                    />
                    <ActionMenu label="本地更改操作" text="操作" disabled={!!busy || !!conflicts.length}>
                      {!!status.changes.length && (
                        <button onClick={() => void previewDiscard(status.changes.map(change => change.path), 'all')}>放弃全部本地更改…</button>
                      )}
                      {!!status.changes.length && (
                        <button onClick={() => void exportWorktreePatch()}>导出本地更改为 Patch…</button>
                      )}
                      <button onClick={() => void applyExternalPatch()}>应用外部 Patch 文件…</button>
                      <button onClick={() => openManager('shelves')}>管理 Shelf…</button>
                    </ActionMenu>
                    <ToolButton
                      icon="vcsimpl/stash"
                      label="保存到 Stash"
                      disabled={
                        !!busy || !status.changes.length || !status.repository.head || !!conflicts.length
                      }
                      onClick={() => setDialog({ kind: 'stash', value: 'Work in progress' })}
                    />
                    <ToolButton
                      icon="vcs/shelf"
                      label="保存到 Shelf"
                      disabled={!!busy || !status.changes.length || !status.repository.head || !!conflicts.length}
                      onClick={() => setDialog({ kind: 'shelf', value: 'Work in progress' })}
                    />
                  </div>
                  {!!conflicts.length && (
                    <div class="conflict-hint">
                      <Icon name="vcs/merge" />
                      <span>{conflicts.length} 个文件存在冲突</span>
                      <button disabled={!!busy} onClick={() => setMergePath('')}>
                        解决冲突…
                      </button>
                    </div>
                  )}
                  <div class="changes-files">
                    <details class="change-group" open>
                      <summary class="file-group-heading">
                        <Icon name="general/chevronRight" class="tree-chevron" />
                        <span>未暂存</span>
                        <span class="tree-hint">{unstagedFiles.length}</span>
                        <span class="spacer" />
                        <ToolButton
                          icon="general/add"
                          label="全部暂存"
                          disabled={!!busy || !unstagedFiles.length || !!conflicts.length}
                          onClick={(event) => {
                            event.preventDefault();
                            void stageChanges(unstagedFiles, false);
                          }}
                        >暂存</ToolButton>
                        <button
                          disabled={!!busy || !unstagedFiles.length || !!conflicts.length}
                          onClick={(event) => {
                            event.preventDefault();
                            void previewDiscard(unstagedFiles.map(change => change.path), 'unstaged');
                          }}
                        >全部放弃…</button>
                      </summary>
                      <ChangeList
                        changes={unstagedFiles}
                        selected={target?.area === 'unstaged' ? target.path : undefined}
                        onSelect={(change) => {
                          if (change.conflict) setMergePath(change.path);
                          else showLocalDiff(change);
                        }}
                        onStage={(changes, unstage) => void stageChanges(changes, unstage)}
                        onDiscard={(changes, mode) => void previewDiscard(changes.map(change => change.path), mode)}
                        onHunks={(change, area) => setHunks({ path: change.path, area })}
                        onIgnore={setIgnorePath}
                        onAssign={(change) => setChangeListTarget(change)}
                        onOpenExternal={(path) => void call('open_in_editor', { root, path, customCommand: getSetting('externalEditorCommand') || undefined }).catch((e) => setError(String(e)))}
                        onRevealExternal={(path) => void call('reveal_in_explorer', { root, path }).catch((e) => setError(String(e)))}
                        onFileHistory={(path) => openFileHistoryFor(path, 'history')}
                        onFileBlame={(path) => openFileHistoryFor(path, 'blame')}
                        onLocalHistory={(path) => setLocalHistoryPath(path)}
                        onCopyPath={(path) => void copyText(path, '文件路径')}
                        changeLists={changeLists}
                        groupByDir={groupFilesByDir}
                        busy={!!busy}
                      />
                    </details>
                    <details class="change-group" open>
                      <summary class="file-group-heading">
                        <Icon name="general/chevronRight" class="tree-chevron" />
                        <span>已暂存</span>
                        <span class="tree-hint">{stagedFiles.length}</span>
                        <span class="spacer" />
                        <ToolButton
                          icon="general/remove"
                          label="全部取消暂存"
                          disabled={!!busy || !stagedFiles.length}
                          onClick={(event) => {
                            event.preventDefault();
                            void stageChanges(stagedFiles, true);
                          }}
                        >取消暂存</ToolButton>
                      </summary>
                      <ChangeList
                        changes={stagedFiles}
                        selected={target?.area === 'staged' ? target.path : undefined}
                        onSelect={(change) => showLocalDiff(change, 'staged')}
                        onStage={(changes, unstage) => void stageChanges(changes, unstage)}
                        onDiscard={(changes, mode) => void previewDiscard(changes.map(change => change.path), mode)}
                        onHunks={(change, area) => setHunks({ path: change.path, area })}
                        onIgnore={setIgnorePath}
                        onAssign={(change) => setChangeListTarget(change)}
                        onOpenExternal={(path) => void call('open_in_editor', { root, path, customCommand: getSetting('externalEditorCommand') || undefined }).catch((e) => setError(String(e)))}
                        onRevealExternal={(path) => void call('reveal_in_explorer', { root, path }).catch((e) => setError(String(e)))}
                        onFileHistory={(path) => openFileHistoryFor(path, 'history')}
                        onFileBlame={(path) => openFileHistoryFor(path, 'blame')}
                        onLocalHistory={(path) => setLocalHistoryPath(path)}
                        onCopyPath={(path) => void copyText(path, '文件路径')}
                        changeLists={changeLists}
                        unstage
                        groupByDir={groupFilesByDir}
                        busy={!!busy}
                      />
                    </details>
                  </div>
                  <div class="commit-panel">
                    <div class="commit-repository-boundary" aria-label="本次提交仓库">
                      <strong>仅提交当前仓库</strong>
                      <span class="mono selectable ellipsis" title={root}>{root}</span>
                      <small>{status.repository.branch ?? 'Detached HEAD'} · 不包含工作区其他仓库</small>
                    </div>
                    <div class="commit-header-row">
                      <label for="commit-message">提交说明</label>
                      <label class="commit-history-field">
                        <span class="sr-only">提交说明历史</span>
                        <select
                          aria-label="提交说明历史"
                          disabled={!!busy || !messageHistory.length}
                          value=""
                          onChange={(event) => {
                            if (event.currentTarget.value) setMessage(event.currentTarget.value);
                          }}
                        >
                          <option value="">选择历史说明</option>
                          {messageHistory.map((item, index) => <option key={`${item}-${index}`} value={item}>{item}</option>)}
                        </select>
                      </label>
                    </div>
                    <div class="commit-helper-row">
                      <button type="button" aria-label="生成变更摘要" title="根据已暂存文件的变更类型和路径，使用纯本地规则拼接提交摘要（无 AI）" disabled={!!busy || !stagedFiles.length} onClick={() => void generateCommitMessage()}>按暂存路径生成摘要</button>
                      {commitTemplate && (
                        <button type="button" title="从仓库 commit.template 载入提交模板" disabled={!!busy} onClick={() => setMessage(commitTemplate)}>载入模板</button>
                      )}
                      <button type="button" disabled={!!busy || !status.repository.head || !['none', 'rebase'].includes(status.repository.operation)} onClick={() => setShowAmend(true)}>Amend 最近提交…</button>
                      {status.repository.head && status.repository.operation === 'none' &&
                        (confirmUndoCommit ? (
                          <>
                            <button type="button" class="danger" disabled={!!busy} onClick={() => void undoLastCommit()}>确认撤销</button>
                            <button type="button" disabled={!!busy} onClick={() => setConfirmUndoCommit(false)}>取消</button>
                          </>
                        ) : (
                          <button
                            type="button"
                            title="软撤销最近一次提交 (git reset --soft HEAD~1)，改动保留在暂存区"
                            disabled={!!busy}
                            onClick={() => setConfirmUndoCommit(true)}
                          >
                            撤销上次提交
                          </button>
                        ))}
                    </div>
                    <textarea
                      id="commit-message"
                      placeholder="提交说明"
                      value={message}
                      disabled={!!busy}
                      onInput={(event) => setMessage(event.currentTarget.value)}
                    />
                    <div class="commit-options-row">
                      <label title="直接修正最近一次提交（可仅改说明，或合并当前暂存内容）">
                        <input
                          type="checkbox"
                          checked={commitInlineAmend}
                          disabled={!!busy || !status.repository.head || !['none', 'rebase'].includes(status.repository.operation)}
                          onChange={(e) => void toggleInlineAmend(e.currentTarget.checked)}
                        />
                        Amend
                      </label>
                      <label title="跳过 pre-commit / commit-msg 钩子 (--no-verify)">
                        <input
                          type="checkbox"
                          checked={commitNoVerify}
                          disabled={!!busy}
                          onChange={(e) => setCommitNoVerify(e.currentTarget.checked)}
                        />
                        跳过钩子
                      </label>
                      <label title="自动追加 Signed-off-by 署名行 (--signoff)">
                        <input
                          type="checkbox"
                          checked={commitSignoff}
                          disabled={!!busy}
                          onChange={(e) => setCommitSignoff(e.currentTarget.checked)}
                        />
                        Signed-off-by
                      </label>
                      <label title="使用 GPG 或 SSH 密钥对本次提交签名 (-S)">
                        <input
                          type="checkbox"
                          checked={commitGpgSign}
                          disabled={!!busy}
                          onChange={(e) => setCommitGpgSign(e.currentTarget.checked)}
                        />
                        签名 (-S)
                      </label>
                    </div>
                    <div class="commit-summary">
                      {stagedFiles.length} 个暂存文件{activeList ? ` · ${activeList.name}` : ''}
                      {commitInlineAmend ? ' · Amend' : ''}
                      <span class="spacer" />
                      {(() => {
                        const firstLen = (message.split(/\r?\n/, 1)[0] ?? '').length;
                        if (!firstLen) return null;
                        const cls = firstLen > 72 ? 'subject-len over' : firstLen > 50 ? 'subject-len warn' : 'subject-len';
                        return <span class={cls} title="建议首行标题不超过 50 字符（上限 72 字符）">首行 {firstLen}/72</span>;
                      })()}
                      <span>Ctrl+Enter</span>
                    </div>
                    <div class="commit-actions-row">
                      <button
                        class="primary"
                        disabled={!!busy || (!stagedFiles.length && !commitInlineAmend) || !message.trim() || !!conflicts.length}
                        onClick={() => void commit(activeList)}
                      >
                        <Icon name="vcs/commit" />
                        {commitInlineAmend ? 'Amend 提交' : activeList ? `提交 ${activeList.name}` : '提交暂存内容'}
                      </button>
                      <button
                        type="button"
                        disabled={!!busy || (!stagedFiles.length && !commitInlineAmend) || !message.trim() || !!conflicts.length}
                        onClick={() => void commit(activeList, true)}
                      >
                        提交并推送
                      </button>
                    </div>
                  </div>
                </section>
                {mergePath === null ? <DiffView key={root} root={root} target={target} version={version} onSaved={() => void refresh(root)} /> : <div />}
              </Split>
            )}
          </div>
        </>
      )}

      <GitConsolePanel
        open={showConsole}
        onClose={() => setShowConsole(false)}
        onError={(msg) => setError(msg)}
      />
      <footer class="statusbar">
        <span class={busy ? 'busy' : ''}>
          <span class={'status-dot ' + (busy ? 'working' : '')} />
          {busy ? busy + '…' : '就绪'}
        </span>
        <span class="ellipsis" title={root}>
          {root || 'IdeaGitTool'}
        </span>
        <button class={showConsole ? 'active' : ''} onClick={() => setShowConsole(!showConsole)}>
          Console
        </button>
        <UpdateManager open={showUpdates} onOpenChange={setShowUpdates}
          blocked={busy ? `正在${busy}，完成后可安装更新。` :
            hasOtherModal
              ? '请先完成并关闭当前操作窗口，再安装更新。' : ''}
          beforeInstall={() => {
            if (gate.current) throw new Error('Git 操作正在运行，请稍后重试。');
            save(UPDATE_SESSION, { root: activeRoot.current, message, savedAt: Date.now() });
            updateInstallation.current = true;
            gate.current = true;
            setBusy('安装更新');
          }}
          onInstallFailed={() => {
            if (!updateInstallation.current) return;
            updateInstallation.current = false;
            gate.current = false;
            setBusy('');
            save(UPDATE_SESSION, null);
            if (pendingRefresh.current) {
              pendingRefresh.current = false;
              void perform('刷新', () => refresh());
            }
          }} />
      </footer>
      <Suspense fallback={null}>
      {showSettings && <SettingsModal onClose={() => setShowSettings(false)} />}
      {showCommandPalette && (
        <CommandPalette commands={paletteCommands} onClose={() => setShowCommandPalette(false)} />
      )}
      {showWorkspace && <RepositoryWorkspaceDialog initialPath={workspaceMeta?.root} autoScan={!!workspaceMeta} currentRoot={root} onClose={() => setShowWorkspace(false)}
        onOpen={async (nextWorkspace, repository, depth) => {
          const meta: WorkspaceMeta = { root: nextWorkspace.root, truncated: nextWorkspace.truncated, warnings: nextWorkspace.warnings };
          const success = await openPath(repository.root, false, false, true);
          if (success && activeRoot.current === repository.root) {
            const discoveredTabs: RepositoryTab[] = nextWorkspace.repositories.map((item) => ({
              root: item.root,
              name: item.name,
              relativePath: item.relativePath,
              workspaceRoot: nextWorkspace.root,
            }));
            const merged = mergeRepositoryTabs(openTabsRef.current, discoveredTabs);
            commitTabs(merged, repository.root, meta);
            rememberWorkspace(nextWorkspace, repository.root, depth);
            return true;
          }
          return false;
        }} />}
      {showClone && <CloneDialog onOpen={(path) => openPath(path, true)} onClose={() => setShowClone(false)} />}
      {showRemotes && root && <RemoteDialog key={root} root={root} onClose={() => setShowRemotes(false)} onChanged={() => refresh(root)} />}
      {showDiagnostics && root && <DiagnosticsDialog key={root} root={root} onClose={() => setShowDiagnostics(false)} />}
      {showGitConfig && root && <GitConfigDialog key={root} root={root} onClose={() => setShowGitConfig(false)} />}
      {showMaintenance && root && (
        <MaintenanceDialog
          key={root}
          root={root}
          remotes={status?.remotes ?? []}
          onClose={() => setShowMaintenance(false)}
          onChanged={() => refresh(root)}
        />
      )}
      {showShortcuts && <ShortcutsDialog onClose={() => setShowShortcuts(false)} />}
      {showBisect && root && <BisectDialog key={root} root={root} onClose={() => setShowBisect(false)} onChanged={() => refresh(root, true)} />}
      {showSubmodules && root && <SubmoduleDialog key={root} root={root} onClose={() => setShowSubmodules(false)} onChanged={() => refresh(root, true)} />}
      {showManager && root && <RepositoryManager key={`${root}-${managerTab}-${managerStash?.reference ?? ''}-${managerStash?.hash ?? ''}-${managerRevision}`} root={root}
        initialTab={managerTab} initialStash={managerStash} initialRevision={managerRevision} version={version} onClose={() => setShowManager(false)} onChanged={openConflicts => refresh(root, openConflicts)} />}
      {branchDialog && root && <BranchDialog key={`${root}-${branchDialog.branch.full}-${branchDialog.action}`} root={root} initialBranch={branchDialog.branch} action={branchDialog.action}
        onClose={() => setBranchDialog(null)} onOpen={path => openPath(path, true)} onChanged={async renamed => {
          if (branch === branchDialog.branch.full) { setBranch(renamed ?? ''); setOffset(0); }
          await refresh(root);
        }} />}
      {showWorktrees && root && <WorktreeDialog key={root} root={root} onClose={() => setShowWorktrees(false)} onChanged={() => refresh(root)} onOpen={path => openPath(path, true)} />}
      {ignorePath !== null && root && <IgnoreDialog key={root} root={root} initialPath={ignorePath} onClose={() => setIgnorePath(null)} onChanged={() => refresh(root)} />}
      {hunks && root && <HunkDialog key={`${root}-${hunks.path}-${hunks.area}`} root={root} {...hunks} onClose={() => setHunks(null)} onChanged={() => refresh(root)} />}
      {showAmend && root && <AmendDialog key={root} root={root} onClose={() => setShowAmend(false)} onChanged={() => refresh(root)} />}
      {showInteractive && root && <InteractiveRebase key={`${root}-${interactiveBase}-${interactiveAction?.hash ?? ''}-${interactiveAction?.action ?? ''}`} root={root} initialBase={interactiveBase} initialAction={interactiveAction} onClose={() => setShowInteractive(false)} onChanged={() => refresh(root, true)} />}
      {fileHistory && root && <FileHistoryDialog key={`${root}-${fileHistoryTab}-${fileHistoryRevision ?? ''}`} root={root} initialPath={target?.path ?? ''} initialRevision={fileHistoryRevision ?? target?.revision} initialTab={fileHistoryTab} onClose={() => setFileHistory(false)} />}
      {localHistoryPath !== null && root && <LocalHistoryDialog key={`${root}-${localHistoryPath}`} root={root} initialPath={localHistoryPath} onClose={() => setLocalHistoryPath(null)} onChanged={() => refresh(root)} />}
      {showMultiRepository && <MultiRepositoryDialog key={root} currentRoot={root} workspaceRoots={openTabs.map((tab) => tab.root)} onClose={() => setShowMultiRepository(false)} onChanged={() => refresh(root, true)} onOpenCommit={(targetRoot, commitHash) => {
        setShowMultiRepository(false);
        void (async () => {
          if (targetRoot !== root) {
            const opened = await openPath(targetRoot, true, false, true);
            if (!opened || activeRoot.current !== targetRoot) return;
          }
          setBranch('');
          setSearch('');
          setSearchInput('');
          setLogFilters(EMPTY_FILTERS);
          setOffset(0);
          setView('log');
          setSelected(commitHash);
        })();
      }} />}
      {transfer && root && <TransferDialog key={`${root}-${transfer}`} root={root} action={transfer} onClose={() => setTransfer(null)} onChanged={(openConflicts) => refresh(root, openConflicts ?? true)} />}

      {mergePath !== null && (
        <Suspense fallback={<div class="merge-manager empty">正在加载合并编辑器…</div>}>
          <MergeManager
            root={root}
            initialPath={mergePath}
            onClose={() => {
              setMergePath(null);
              void perform('刷新', () => refresh());
            }}
          />
        </Suspense>
      )}

      {review && (
        <Suspense fallback={<div class="commit-review-loading" role="status">正在加载三栏查看器…</div>}>
          <CommitReviewViewer
            key={JSON.stringify([review.root, review.details.commit.hash, review.path])}
            root={review.root}
            details={review.details}
            initialPath={review.path}
            version={version}
            onClose={() => setReview(null)}
            onSaved={() => void refresh(review.root)}
          />
        </Suspense>
      )}

      {operationDialog && (
        <HistoryDialog
          preview={operationDialog}
          onClose={() => setOperationDialog(null)}
          onRun={(request) => {
            setOperationDialog(null);
            void mutate('start_history', { request }, historyLabels[request.action], true).then(success => {
              if (success && request.action === 'merge' && request.mergeMode === 'squash') {
                setView('changes');
                setMessage(previous => previous || `Squash merge ${request.target.replace(/^refs\/(heads|remotes)\//, '')} into ${request.expectedBranch}`);
              }
            });
          }}
        />
      )}
      {commitContext && (
        <CommitContextMenu
          context={commitContext}
          commits={page.commits}
          status={status}
          busy={!!busy}
          historyDisabled={historyDisabled}
          onClose={() => setCommitContext(null)}
          onCopyRevision={() => void copyCommitRevision()}
          onCopyMessage={() => {
            void copyText(commitContext.commit.subject, '提交说明');
            setCommitContext(null);
          }}
          onSavePatch={() => void saveCommitPatch()}
          onSelectCommit={(hash) => setSelected(hash)}
          onPreviewNavigation={(target, action, creating) =>
            void previewNavigation(target, action, creating)
          }
          onOpenInteractive={(commit, action) => openInteractiveFor(commit, action)}
          onCherryPick={(commit) =>
            previewHistory('cherry-pick', {
              target: commit.hash,
              hash: commit.hash,
              label: commit.subject,
              parents: commit.parents,
            })
          }
          onRevert={(commit) =>
            previewHistory('revert', {
              target: commit.hash,
              hash: commit.hash,
              label: commit.subject,
              parents: commit.parents,
            })
          }
          onCreateTag={(commit) => openManager('tags', undefined, commit.hash)}
          onOpenRevisionTree={(commit) => {
            setFileHistoryTab('tree');
            setFileHistoryRevision(commit.hash);
            setFileHistory(true);
          }}
        />
      )}
      {discard && <DiscardDialog preview={discard} busy={!!busy} error={discardError}
        onClose={() => setDiscard(null)} onConfirm={() => void discardChanges()}
        onReload={() => void previewDiscard(discard.paths, discard.mode)} />}
      {navigation && <NavigationDialog key={`${navigation.preview.target}-${navigation.creating}`} preview={navigation.preview} creating={navigation.creating} busy={!!busy} result={navigationResult} error={navigationError}
        onClose={() => setNavigation(null)} onRun={(request) => void runNavigation(request)}
        onRetarget={(target) => void previewNavigation(target, navigation.preview.action)}
        onOpen={(path) => void openPath(path)} />}
      {revisionInput !== null && <Modal title="签出标签或提交 SHA" busy={!!busy} onClose={() => setRevisionInput(null)}>
        <form onSubmit={(e) => { e.preventDefault(); void previewNavigation(revisionInput.trim()); }}>
          <h2>签出标签或提交 SHA</h2><label>分支、标签或提交 SHA<input aria-label="签出目标" value={revisionInput} disabled={!!busy} required onInput={(e) => setRevisionInput(e.currentTarget.value)} /></label>
          {error && <p class="error-text">{error}</p>}<div class="modal-actions"><button type="button" disabled={!!busy} onClick={() => setRevisionInput(null)}>取消</button><button class="primary" disabled={!!busy || !revisionInput.trim()}>预览签出</button></div>
        </form>
      </Modal>}
      {showRecovery && <RecoveryDialog root={root} overview={recovery} busy={!!busy} error={error || recoveryError} onClose={() => setShowRecovery(false)}
        onRestore={(id) => void mutate('recover_navigation', { id, action: 'restore' }, '恢复本地修改', true)}
        onResolve={(id) => void mutate('recover_navigation', { id, action: 'finish' }, '确认操作恢复')}
        onConflicts={() => { setShowRecovery(false); setMergePath(''); }}
        onBranch={(hash, name) => mutate('create_recovery_branch', { hash, name }, '创建恢复分支')}
        onCheckout={(hash) => void previewNavigation(hash)} />}
      {comparisonBranch !== null && (
        <CompareView
          root={root}
          branch={comparisonBranch}
          base={comparisonBase}
          onClose={() => {
            setComparisonBranch(null);
            setComparisonBase(undefined);
          }}
        />
      )}
      </Suspense>

      {refContext && status && (
        <div class="context-backdrop" onClick={() => setRefContext(null)} onContextMenu={(e) => { e.preventDefault(); setRefContext(null); }}>
          <div
            class="menu-popover context-menu"
            role="menu"
            style={{ left: `${Math.min(refContext.x, Math.max(8, window.innerWidth - 220))}px`, top: `${Math.min(refContext.y, Math.max(8, window.innerHeight - 220))}px` }}
            onClick={(e) => e.stopPropagation()}
          >
            {(() => {
              const raw = refContext.refName;
              const isTag = raw.startsWith('tag: ');
              const clean = raw
                .replace('HEAD -> ', '')
                .replace('tag: refs/tags/', '')
                .replace('tag: ', '')
                .replace(/^refs\/(heads|remotes|tags)\//, '');
              const matchedBranch = !isTag
                ? status.branches.find((b) => b.name === clean || b.full === raw.replace('HEAD -> ', ''))
                : undefined;
              const targetRef = isTag ? `refs/tags/${clean}` : matchedBranch?.full ?? clean;
              return (
                <>
                  <div class="menu-caption">{isTag ? `标签 ${clean}` : `分支 ${clean}`}</div>
                  <button
                    type="button"
                    onClick={() => {
                      setBranch(targetRef);
                      setOffset(0);
                      setRefContext(null);
                    }}
                  >
                    仅筛选此引用日志
                  </button>
                  <button
                    type="button"
                    disabled={!!busy || status.repository.operation !== 'none' || matchedBranch?.current}
                    onClick={() => {
                      setRefContext(null);
                      void previewNavigation(targetRef);
                    }}
                  >
                    签出 {clean}…
                  </button>
                  {matchedBranch && !matchedBranch.current && (
                    <button
                      type="button"
                      disabled={historyDisabled}
                      onClick={() => {
                        setRefContext(null);
                        branchAction(matchedBranch, 'merge');
                      }}
                    >
                      合并 {clean} 到当前分支…
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      void copyText(clean, isTag ? '标签名' : '分支名');
                      setRefContext(null);
                    }}
                  >
                    复制名称
                  </button>
                  {matchedBranch && !matchedBranch.current && (
                    <>
                      <hr />
                      <button
                        type="button"
                        class="menu-item-danger"
                        disabled={!!busy || status.repository.operation !== 'none'}
                        onClick={() => {
                          setRefContext(null);
                          setBranchDialog({ branch: matchedBranch, action: 'delete' });
                        }}
                      >
                        删除分支…
                      </button>
                    </>
                  )}
                </>
              );
            })()}
          </div>
        </div>
      )}

      {(newChangeListDialog || changeListTarget) && (
        <Modal title={changeListTarget ? '移动到 Changelist' : '新建 Changelist'} busy={!!busy} onClose={() => { setNewChangeListDialog(false); setChangeListTarget(null); }}>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              if (changeListTarget) createAndAssignChangeList(changeListTarget);
              else {
                const name = newChangeListName.trim();
                if (name) {
                  const list = { id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, name, paths: [] };
                  updateChangeLists([...changeLists, list]);
                  setActiveChangeList(list.id);
                  setNewChangeListName('');
                  setNewChangeListDialog(false);
                }
              }
            }}
          >
            <h2>{changeListTarget ? '移动到 Changelist' : '新建 Changelist'}</h2>
            {changeListTarget && (
              <label>
                目标 Changelist
                <select aria-label="目标 Changelist" value="" onChange={(event) => assignToChangeList(changeListTarget, event.currentTarget.value)}>
                  <option value="">从列表选择</option>
                  {changeLists.map((list) => <option key={list.id} value={list.id}>{list.name}</option>)}
                </select>
              </label>
            )}
            <label>
              {changeListTarget ? '或新建名称' : '名称'}
              <input autoFocus value={newChangeListName} disabled={!!busy} onInput={(event) => setNewChangeListName(event.currentTarget.value)} />
            </label>
            {changeListTarget && <button type="button" disabled={!!busy || !changeListTarget} onClick={() => assignToChangeList(changeListTarget, '')}>移出 Changelist</button>}
            <div class="modal-actions">
              <button type="button" disabled={!!busy} onClick={() => { setNewChangeListDialog(false); setChangeListTarget(null); }}>取消</button>
              <button type="submit" class="primary" disabled={!!busy || !newChangeListName.trim()}>{changeListTarget ? '新建并移动' : '创建'}</button>
            </div>
          </form>
        </Modal>
      )}

      {dialog && (
        <Modal title={dialog.kind === 'branch' ? '新建分支' : dialog.kind === 'shelf' ? '保存 Shelf' : '保存 Stash'} busy={!!busy} onClose={() => setDialog(null)}>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              const useCustomStash =
                dialog.kind === 'stash' && status && (!stashIncludeUntracked || stashKeepIndex);
              void mutate(
                dialog.kind === 'branch'
                  ? 'create_branch'
                  : dialog.kind === 'shelf'
                    ? 'shelf_save'
                    : useCustomStash
                      ? 'edit_stash'
                      : 'save_stash',
                dialog.kind === 'branch'
                  ? { name: dialog.value }
                  : dialog.kind === 'shelf'
                    ? { name: dialog.value, paths: [], rollback: true }
                    : useCustomStash
                      ? {
                          expected: status.stashes,
                          request: {
                            action: 'save',
                            hash: '',
                            reference: '',
                            message: dialog.value,
                            keepIndex: stashKeepIndex,
                            includeUntracked: stashIncludeUntracked,
                            paths: [],
                          },
                        }
                      : { message: dialog.value },
                dialog.kind === 'branch' ? '创建分支' : dialog.kind === 'shelf' ? '保存 Shelf' : '保存 Stash',
              ).then((success) => {
                if (success) setDialog(null);
              });
            }}
          >
            <h2>{dialog.kind === 'branch' ? '新建并切换分支' : dialog.kind === 'shelf' ? '保存到 Shelf' : '保存到 Stash'}</h2>
            <label>
              {dialog.kind === 'branch' ? '分支名称' : '说明'}
              <input
                autoFocus
                value={dialog.value}
                disabled={!!busy}
                onInput={(e) => setDialog({ ...dialog, value: e.currentTarget.value })}
              />
            </label>
            {dialog.kind === 'stash' && (
              <div class="commit-options-row">
                <label>
                  <input
                    type="checkbox"
                    checked={stashIncludeUntracked}
                    disabled={!!busy}
                    onChange={(e) => setStashIncludeUntracked(e.currentTarget.checked)}
                  />
                  包含未跟踪文件 (-u)
                </label>
                <label>
                  <input
                    type="checkbox"
                    checked={stashKeepIndex}
                    disabled={!!busy}
                    onChange={(e) => setStashKeepIndex(e.currentTarget.checked)}
                  />
                  保留已暂存内容 (--keep-index)
                </label>
              </div>
            )}
            {dialog.kind !== 'branch' && (
              <p class="muted">
                {dialog.kind === 'shelf'
                  ? '以独立 Patch 形式保存在本仓库 Shelf 目录（包含未跟踪文件），不混入 Git Stash 栈。'
                  : stashKeepIndex
                    ? '仅储藏未暂存修改，保留当前暂存区内容。'
                    : stashIncludeUntracked
                      ? '包含未跟踪文件，保存后清理工作区。'
                      : '仅储藏已跟踪文件的修改，保留未跟踪文件。'}
              </p>
            )}
            {error && <p class="error-text">{error}</p>}
            <div class="modal-actions">
              <button type="button" disabled={!!busy} onClick={() => setDialog(null)}>
                取消
              </button>
              <button type="submit" class="primary" disabled={!!busy || !dialog.value.trim()}>
                {busy ? '处理中…' : '确定'}
              </button>
            </div>
          </form>
        </Modal>
      )}
      {inMemoryEditCommit && root && (
        <Modal
          title="内存级提交文件拆分与剔除 (In-Memory)"
          busy={!!busy}
          onClose={() => setInMemoryEditCommit(null)}
          class="history-dialog workflow-dialog"
        >
          <h2>内存级提交变更拆分与剔除 (In-Memory)</h2>
          <p class="muted">
            在隔离临时索引中通过 <code>git commit-tree</code> 与 <code>git merge-tree --write-tree</code> 改写提交{" "}
            <code>{inMemoryEditCommit.commit.hash.slice(0, 8)}</code>（{inMemoryEditCommit.commit.subject}），无需清理工作区中其他无关文件的未提交修改。
          </p>
          <form
            class="transport-form"
            onSubmit={(event) => {
              event.preventDefault();
              void mutate(
                'edit_commit_changes_in_memory',
                {
                  request: {
                    revision: inMemoryEditCommit.commit.hash,
                    action: inMemoryEditAction,
                    paths: inMemoryEditPaths,
                    message: inMemoryEditAction === 'extract-changes' ? inMemoryEditMessage : null,
                  },
                },
                inMemoryEditAction === 'extract-changes' ? '拆分提交变更' : '剔除提交变更',
              ).then((ok) => {
                if (ok) setInMemoryEditCommit(null);
              });
            }}
          >
            <label>
              改写方式
              <select
                aria-label="内存提交改写方式"
                value={inMemoryEditAction}
                disabled={!!busy}
                onChange={(event) =>
                  setInMemoryEditAction(
                    event.currentTarget.value as 'extract-changes' | 'drop-changes',
                  )
                }
              >
                <option value="extract-changes">将所选文件的修改拆分为独立提交 (Extract Selected Changes)</option>
                <option value="drop-changes">从该提交中直接剔除所选文件的修改 (Drop Selected Changes)</option>
              </select>
            </label>
            {inMemoryEditAction === 'extract-changes' && (
              <label>
                新拆分提交的说明
                <input
                  aria-label="拆分提交说明"
                  required
                  value={inMemoryEditMessage}
                  disabled={!!busy}
                  onInput={(event) => setInMemoryEditMessage(event.currentTarget.value)}
                />
              </label>
            )}
            <div class="navigation-files" aria-label="内存改写文件列表">
              {inMemoryEditCommit.changes.map((change) => (
                <label key={change.path}>
                  <input
                    type="checkbox"
                    checked={inMemoryEditPaths.includes(change.path)}
                    disabled={!!busy}
                    onChange={(event) =>
                      setInMemoryEditPaths(
                        event.currentTarget.checked
                          ? [...inMemoryEditPaths, change.path]
                          : inMemoryEditPaths.filter((p) => p !== change.path),
                      )
                    }
                  />
                  [{change.index !== ' ' ? change.index : change.workTree}] {change.path}
                </label>
              ))}
            </div>
            <div class="modal-actions">
              <button type="button" disabled={!!busy} onClick={() => setInMemoryEditCommit(null)}>
                取消
              </button>
              <button
                type="submit"
                class="primary"
                disabled={
                  !!busy ||
                  !inMemoryEditPaths.length ||
                  (inMemoryEditAction === 'extract-changes' && !inMemoryEditMessage.trim())
                }
              >
                执行内存改写
              </button>
            </div>
          </form>
        </Modal>
      )}
    </div>
  );
}
