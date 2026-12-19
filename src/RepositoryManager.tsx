import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { open, save as saveDialog } from '@tauri-apps/plugin-dialog';
import { call, type Status } from './api';
import { Modal } from './ui/controls';
import { DiffEditors, DiffView } from './DiffView';
import { buildChanges } from './shared/intellijDiff';
import { TransportProgress } from './TransportDialog';

export interface ShelfFile {
  path: string;
  oldPath?: string | null;
  status: string;
  before: string;
  after: string;
  binary: boolean;
}

export interface ShelfEntry {
  id: string;
  name: string;
  timestamp: number;
  deleted: boolean;
  files: ShelfFile[];
}

interface Tag {
  name: string;
  hash: string;
  subject: string;
}
interface Management {
  status: Status;
  tags: Tag[];
  remotes: { name: string }[];
}
interface StashFile {
  path: string;
  oldPath?: string | null;
  revision: string;
  base: string;
}

export function RepositoryManager({
  root,
  onClose,
  onChanged,
  initialTab = 'branches',
  initialStash,
  initialRevision,
  version = 0,
}: {
  root: string;
  onClose: () => void;
  onChanged: (openConflicts?: boolean) => Promise<void>;
  initialTab?: 'branches' | 'tags' | 'stashes' | 'shelves';
  initialStash?: { reference: string; hash: string };
  initialRevision?: string;
  version?: number;
}) {
  const [data, setData] = useState<Management>();
  const [tab, setTab] = useState(initialTab);
  const [selected, setSelected] = useState('');
  const [selectedStashHash, setSelectedStashHash] = useState('');
  const [remoteBranch, setRemoteBranch] = useState('');
  const [remoteConfirm, setRemoteConfirm] = useState(false);
  const [name, setName] = useState('');
  const [message, setMessage] = useState('');
  const [revision, setRevision] = useState('');
  const [remote, setRemote] = useState('');
  const [force, setForce] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [keepIndex, setKeepIndex] = useState(false);
  const [reinstateIndex, setReinstateIndex] = useState(false);
  const [clearConfirm, setClearConfirm] = useState(false);
  const [stashBranchName, setStashBranchName] = useState('');
  const [stashCompare, setStashCompare] = useState<'changes' | 'before-local' | 'after-local'>('changes');
  const [comparisonVersion, setComparisonVersion] = useState(0);
  const [untracked, setUntracked] = useState(true);
  const [paths, setPaths] = useState<string[]>([]);
  const [files, setFiles] = useState<StashFile[]>([]);
  const [file, setFile] = useState<StashFile | null>(null);
  const [job, setJob] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [shelves, setShelves] = useState<ShelfEntry[]>([]);
  const [selectedShelfId, setSelectedShelfId] = useState('');
  const [selectedShelfPaths, setSelectedShelfPaths] = useState<string[]>([]);
  const [previewShelfFile, setPreviewShelfFile] = useState<ShelfFile | null>(null);
  const [removeAppliedShelf, setRemoveAppliedShelf] = useState(true);
  const [shelfRollback, setShelfRollback] = useState(true);
  const [showDeletedShelves, setShowDeletedShelves] = useState(false);
  const [shelfRenameText, setShelfRenameText] = useState('');
  const stashTab = tab === 'stashes';
  const visibleStashes = data?.status.stashes ?? [];
  const visibleShelves = shelves.filter((item) => (showDeletedShelves ? item.deleted : !item.deleted));
  const selectedShelf = visibleShelves.find((item) => item.id === selectedShelfId);
  const preparedShelfDiff = useMemo(() => {
    if (!previewShelfFile || previewShelfFile.binary) return undefined;
    const before = (previewShelfFile.before ?? '').replace(/\r\n/g, '\n');
    const after = (previewShelfFile.after ?? '').replace(/\r\n/g, '\n');
    return {
      before,
      after,
      changes: buildChanges(before.split('\n'), after.split('\n')),
    };
  }, [previewShelfFile]);

  const loadGeneration = useRef(0);
  const actionGate = useRef(false);

  async function runExclusive(job: () => Promise<void>) {
    if (actionGate.current || busy) return;
    actionGate.current = true;
    setBusy(true);
    setError('');
    try {
      await job();
    } catch (e) {
      setError(String(e));
    } finally {
      actionGate.current = false;
      setBusy(false);
    }
  }

  async function load() {
    const generation = ++loadGeneration.current;
    const [next, shelfResult] = await Promise.all([
      call<Management>('repository_management', { root }),
      tab === 'shelves'
        ? call<ShelfEntry[]>('shelf_list', { root }).then(
            (entries) => ({ ok: true as const, entries }),
            (err) => ({ ok: false as const, error: String(err) }),
          )
        : Promise.resolve(undefined),
    ]);
    if (generation !== loadGeneration.current) return;
    setData(next);
    if (tab === 'shelves' && shelfResult) {
      if (shelfResult.ok) {
        setShelves(Array.isArray(shelfResult.entries) ? shelfResult.entries : []);
      } else {
        setShelves([]);
        setError(shelfResult.error);
      }
    }
    setRevision(previous => previous || initialRevision || next.status.repository.head || '');
    setRemote((previous) => previous || next.remotes[0]?.name || '');
    setClearConfirm(false);
    if (stashTab && selected && (JSON.stringify(next.status.stashes) !== JSON.stringify(data?.status.stashes)
      || !next.status.stashes.some(stash => stash.reference === selected && stash.hash === selectedStashHash))) {
      setSelected('');
      setSelectedStashHash('');
    }
  }
  useEffect(() => {
    void load().catch((error) => setError(String(error)));
  }, [root, tab]);
  useEffect(() => {
    setSelected(stashTab ? initialStash?.reference ?? '' : '');
    setSelectedStashHash(stashTab ? initialStash?.hash ?? '' : '');
    setStashBranchName('');
    setClearConfirm(false);
    setRemoteConfirm(false);
    setRemoteBranch('');
    setConfirm(false);
    setForce(false);
    setName('');
    setMessage('');
    setFile(null);
    setFiles([]);
    setSelectedShelfId('');
    setSelectedShelfPaths([]);
    setPreviewShelfFile(null);
    setShelfRenameText('');
  }, [tab]);
  useEffect(() => {
    setFile(null);
    setFiles([]);
    setStashCompare('changes');
    if (!stashTab || !selected) return;
    let current = true;
    const stash = visibleStashes.find((stash) => stash.reference === selected && stash.hash === selectedStashHash);
    if (!stash) return;
    void call<StashFile[]>('stash_files', { root, hash: stash.hash })
      .then((files) => {
        if (current) setFiles(files);
      })
      .catch((error) => {
        if (current) setError(String(error));
      });
    return () => {
      current = false;
    };
  }, [root, tab, selected, selectedStashHash, data?.status.stashes]);
  async function mutate(command: string, request: unknown) {
    if (actionGate.current || busy) return;
    actionGate.current = true;
    setBusy(true);
    setError('');
    try {
      await call(command, { root, request, ...(command === 'edit_stash' ? { expected: data?.status.stashes } : {}) });
      setSelected('');
      setSelectedStashHash('');
      setPaths([]);
      setConfirm(false);
    } catch (error) {
      setError(String(error));
    } finally {
      await load().catch((error) => setError(String(error)));
      const action = (request as { action?: string })?.action;
      await onChanged(command === 'restore_stash_branch' || command === 'edit_stash' && (action === 'apply' || action === 'pop')).catch((error) => setError(String(error)));
      actionGate.current = false;
      setBusy(false);
    }
  }
  const branch = data?.status.branches.find((branch) => branch.full === selected);
  const tag = data?.tags.find((tag) => tag.name === selected);
  const stash = visibleStashes.find((stash) => stash.reference === selected && stash.hash === selectedStashHash);
  const invalidUntrackedSelection = !untracked && data?.status.changes.some(change => change.index === '?' && paths.includes(change.path));
  const selectedRemoteBranch = data?.status.branches.find((branch) => branch.full === remoteBranch);
  const branchRemote = data?.remotes
    .filter((remote) => selectedRemoteBranch?.name.startsWith(remote.name + '/'))
    .sort((a, b) => b.name.length - a.name.length)[0];
  function refAction(action: string) {
    void mutate('edit_ref', {
      action,
      name: action === 'tag-create' ? name : (tag?.name ?? branch?.name ?? ''),
      newName: name,
      hash: action === 'tag-create' ? revision : (tag?.hash ?? branch?.hash ?? ''),
      message,
      force,
    });
  }
  function stashAction(action: string) {
    void mutate('edit_stash', {
      action,
      hash: stash?.hash ?? '',
      reference: stash?.reference ?? '',
      message: tab === 'shelves' && action === 'save'
        ? `Shelf: ${message || 'Work in progress'}`
        : message || 'Work in progress',
      keepIndex: action === 'save' ? keepIndex : reinstateIndex,
      includeUntracked: untracked,
      paths,
    });
  }
  async function deleteRemote(kind: 'heads' | 'tags') {
    const selected = kind === 'heads' ? selectedRemoteBranch : tag;
    const targetRemote = kind === 'heads' ? branchRemote?.name : remote;
    if (!selected || !targetRemote || busy || !remoteConfirm) return;
    setBusy(true);
    setError('');
    try {
      setJob(
        await call<string>('delete_remote_ref', {
          root,
          remote: targetRemote,
          name: kind === 'heads' ? selected.name.slice(targetRemote.length + 1) : selected.name,
          kind,
          hash: selected.hash,
        }),
      );
      setRemoteConfirm(false);
    } catch (error) {
      setError(String(error));
      setBusy(false);
    }
  }
  return (
    <Modal
      title="分支、标签与 Stash"
      busy={busy}
      onClose={onClose}
      class="history-dialog workflow-dialog"
    >
      <h2>分支、标签与 Stash</h2>
      <div class="inline-actions modal-tab-bar">
        <div class="ui-segmented" role="tablist" aria-label="仓库管理分组">
          {(['branches', 'tags', 'stashes', 'shelves'] as const).map((item) => (
            <button
              key={item}
              type="button"
              class="ui-segmented-option"
              disabled={busy}
              aria-pressed={tab === item}
              aria-checked={tab === item}
              onClick={() => setTab(item)}
            >
              {item === 'branches' ? '分支管理' : item === 'tags' ? '标签管理' : item === 'shelves' ? 'Shelf 管理' : 'Stash 管理'}
            </button>
          ))}
        </div>
        <span class="spacer" />
        <button
          disabled={busy}
          onClick={() => void load().catch((error) => setError(String(error)))}
        >
          重新读取
        </button>
      </div>
      {tab === 'branches' && (
        <div class="transport-form">
          <label>
            本地分支
            <select
              aria-label="管理本地分支"
              disabled={busy}
              value={selected}
              onChange={(event) => {
                setSelected(event.currentTarget.value);
                setConfirm(false);
              }}
            >
              {[
                <option value="">选择分支</option>,
                ...(data?.status.branches
                  .filter((branch) => !branch.remote)
                  .map((branch) => (
                    <option key={branch.full} value={branch.full}>
                      {branch.name}
                      {branch.current ? '（当前）' : ''}
                    </option>
                  )) ?? []),
              ]}
            </select>
          </label>
          <label>
            新名称
            <input
              aria-label="分支新名称"
              value={name}
              disabled={busy}
              onInput={(event) => setName(event.currentTarget.value)}
              onKeyDown={(event) => {
                if (
                  event.key === 'Enter' &&
                  !event.isComposing &&
                  !busy &&
                  branch &&
                  name.trim() &&
                  name.trim() !== branch.name
                ) {
                  event.preventDefault();
                  refAction('branch-rename');
                }
              }}
            />
          </label>
          <button
            disabled={busy || !branch || !name.trim() || name.trim() === branch.name}
            onClick={() => refAction('branch-rename')}
          >
            重命名分支
          </button>
          <label>
            <input
              type="checkbox"
              checked={force}
              disabled={busy}
              onChange={(event) => {
                setForce(event.currentTarget.checked);
                setConfirm(false);
              }}
            />
            允许删除未合并分支
          </label>
          <label>
            <input
              type="checkbox"
              checked={confirm}
              disabled={busy}
              onChange={(event) => setConfirm(event.currentTarget.checked)}
            />
            确认删除 {branch?.name}
          </label>
          <button
            disabled={busy || !branch || branch.current || !confirm}
            onClick={() => refAction('branch-delete')}
          >
            删除本地分支
          </button>
        </div>
      )}
      {tab === 'branches' && (
        <div class="transport-form">
          <label>
            远程分支
            <select
              aria-label="管理远程分支"
              value={remoteBranch}
              disabled={busy}
              onChange={(event) => {
                setRemoteBranch(event.currentTarget.value);
                setRemoteConfirm(false);
              }}
            >
              <option value="">选择远程分支</option>
              {data?.status.branches
                .filter((branch) => branch.remote)
                .map((branch) => (
                  <option key={branch.full} value={branch.full}>
                    {branch.name}
                  </option>
                ))}
            </select>
          </label>
          <label>
            <input
              type="checkbox"
              checked={remoteConfirm}
              disabled={busy}
              onChange={(event) => setRemoteConfirm(event.currentTarget.checked)}
            />
            确认删除服务器上的分支 {selectedRemoteBranch?.name}
          </label>
          <button
            disabled={busy || !selectedRemoteBranch || !branchRemote || !remoteConfirm}
            onClick={() => void deleteRemote('heads')}
          >
            删除远程分支
          </button>
        </div>
      )}
      {tab === 'tags' && (
        <div class="transport-form">
          <label>
            已有标签
            <select
              aria-label="管理标签"
              disabled={busy}
              value={selected}
              onChange={(event) => {
                setSelected(event.currentTarget.value);
                setConfirm(false);
                setRemoteConfirm(false);
              }}
            >
              <option value="">选择标签</option>
              {data?.tags.map((tag) => (
                <option key={tag.name} value={tag.name}>
                  {tag.name} · {tag.subject}
                </option>
              ))}
            </select>
          </label>
          {data && !data.tags.length && (
            <p class="muted">当前仓库暂无标签，可在下方填写新标签名称与目标提交进行创建。</p>
          )}
          <label>
            新标签名称
            <input
              aria-label="新标签名称"
              value={name}
              disabled={busy}
              onInput={(event) => setName(event.currentTarget.value)}
              onKeyDown={(event) => {
                if (
                  event.key === 'Enter' &&
                  !event.isComposing &&
                  !busy &&
                  name.trim() &&
                  revision.trim()
                ) {
                  event.preventDefault();
                  refAction('tag-create');
                }
              }}
            />
          </label>
          <label>
            目标提交 SHA
            <input
              aria-label="标签目标提交"
              value={revision}
              disabled={busy}
              onInput={(event) => setRevision(event.currentTarget.value)}
              onKeyDown={(event) => {
                if (
                  event.key === 'Enter' &&
                  !event.isComposing &&
                  !busy &&
                  name.trim() &&
                  revision.trim()
                ) {
                  event.preventDefault();
                  refAction('tag-create');
                }
              }}
            />
          </label>
          <label>
            标签说明（留空创建轻量标签）
            <textarea
              placeholder="可选：填写说明将创建附注标签，留空则创建轻量标签"
              value={message}
              disabled={busy}
              onInput={(event) => setMessage(event.currentTarget.value)}
            />
          </label>
          <button
            class="primary"
            disabled={busy || !name.trim() || !revision.trim()}
            onClick={() => refAction('tag-create')}
          >
            {message.trim() ? '创建附注标签' : '创建轻量标签'}
          </button>
          <label>
            推送远程
            <select
              value={remote}
              disabled={busy}
              onChange={(event) => {
                setRemote(event.currentTarget.value);
                setRemoteConfirm(false);
              }}
            >
              {data?.remotes.map((remote) => (
                <option key={remote.name} value={remote.name}>
                  {remote.name}
                </option>
              ))}
            </select>
          </label>
          <button
            disabled={busy || !tag || !remote}
            onClick={() => {
              setBusy(true);
              setError('');
              void call<string>('push_tag', {
                root,
                name: tag!.name,
                hash: tag!.hash,
                remote,
              })
                .then(setJob)
                .catch((error) => {
                  setError(String(error));
                  setBusy(false);
                });
            }}
          >
            推送所选标签
          </button>
          <label>
            <input
              type="checkbox"
              checked={confirm}
              disabled={busy}
              onChange={(event) => setConfirm(event.currentTarget.checked)}
            />
            确认删除本地标签 {tag?.name}
          </label>
          <button disabled={busy || !tag || !confirm} onClick={() => refAction('tag-delete')}>
            删除本地标签
          </button>
        </div>
      )}
      {tab === 'tags' && (
        <div class="transport-form">
          <label>
            <input
              type="checkbox"
              checked={remoteConfirm}
              disabled={busy}
              onChange={(event) => setRemoteConfirm(event.currentTarget.checked)}
            />
            确认删除 {remote} 服务器上的标签 {tag?.name}
          </label>
          <button
            disabled={busy || !tag || !remote || !remoteConfirm}
            onClick={() => void deleteRemote('tags')}
          >
            删除远程标签
          </button>
        </div>
      )}
      {tab === 'shelves' && (
        <div class="transport-form">
          <div class="inline-actions">
            <label>
              <input
                type="checkbox"
                checked={showDeletedShelves}
                disabled={busy}
                onChange={(event) => {
                  setShowDeletedShelves(event.currentTarget.checked);
                  setSelectedShelfId('');
                  setSelectedShelfPaths([]);
                  setPreviewShelfFile(null);
                }}
              />
              显示已恢复／回收站 Shelf（{shelves.filter((s) => s.deleted).length}）
            </label>
            {showDeletedShelves && shelves.some((s) => s.deleted) && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void mutate('shelf_clean_deleted', {})}
              >
                清空回收站
              </button>
            )}
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                void (async () => {
                  try {
                    const picked = await open({
                      multiple: false,
                      directory: false,
                      title: '导入 Patch 文件到 Shelf',
                      filters: [{ name: 'Patch', extensions: ['patch', 'diff'] }],
                    });
                    if (typeof picked === 'string' && picked) {
                      setBusy(true);
                      setError('');
                      await call('shelf_import_patch', { root, sourcePath: picked });
                      await load();
                    }
                  } catch (e) {
                    setError(String(e));
                  } finally {
                    setBusy(false);
                  }
                })()
              }
            >
              导入 Patch 到 Shelf…
            </button>
          </div>
          {data && !visibleShelves.length && (
            <p class="muted">
              {showDeletedShelves
                ? 'Shelf 回收站为空。'
                : '当前没有活动 Shelf，可在下方将工作区修改保存为独立 Patch Shelf，或导入外部 Patch。'}
            </p>
          )}
          {visibleShelves.length > 0 && (
            <div class="shelf-card-list" aria-label="Shelf 快捷列表">
              {visibleShelves.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  disabled={busy}
                  class={`shelf-card-item ${selectedShelf?.id === item.id ? 'active' : ''}`}
                  onClick={() => {
                    setSelectedShelfId(item.id);
                    setSelectedShelfPaths([]);
                    setPreviewShelfFile(item.files[0] ?? null);
                    setShelfRenameText(item.name);
                    setConfirm(false);
                  }}
                >
                  <strong>{item.name}</strong>
                  <small class="muted">
                    {item.files.length} 个文件 · {new Date(item.timestamp).toLocaleString('zh-CN')}
                  </small>
                </button>
              ))}
            </div>
          )}
          <label>
            {showDeletedShelves ? '回收站中的 Shelf' : '活动 Shelf'}
            <select
              aria-label="选择 Shelf"
              disabled={busy}
              value={selectedShelf?.id ?? ''}
              onChange={(event) => {
                const id = event.currentTarget.value;
                setSelectedShelfId(id);
                const found = visibleShelves.find((s) => s.id === id);
                setSelectedShelfPaths([]);
                setPreviewShelfFile(found?.files[0] ?? null);
                setShelfRenameText(found?.name ?? '');
                setConfirm(false);
              }}
            >
              <option value="">选择 Shelf</option>
              {visibleShelves.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name} · {item.files.length} 个文件 · {new Date(item.timestamp).toLocaleString('zh-CN')}
                </option>
              ))}
            </select>
          </label>
          {selectedShelf && (
            <>
              <div class="navigation-files" aria-label="Shelf 文件列表">
                {selectedShelf.files.map((item) => (
                  <div class="inline-actions" key={item.path}>
                    <label>
                      <input
                        type="checkbox"
                        checked={selectedShelfPaths.includes(item.path)}
                        disabled={busy}
                        onChange={(event) =>
                          setSelectedShelfPaths(
                            event.currentTarget.checked
                              ? [...selectedShelfPaths, item.path]
                              : selectedShelfPaths.filter((p) => p !== item.path),
                          )
                        }
                      />
                      [{item.status}] {item.path}
                      {item.oldPath ? `（自 ${item.oldPath}）` : ''}
                    </label>
                    <button
                      type="button"
                      disabled={busy}
                      aria-pressed={previewShelfFile?.path === item.path}
                      onClick={() => setPreviewShelfFile(item)}
                    >
                      查看差异
                    </button>
                  </div>
                ))}
              </div>
              {previewShelfFile && (
                <div style={{ height: 280 }}>
                  {previewShelfFile.binary ? (
                    <div class="empty">二进制文件补丁（{previewShelfFile.path}）</div>
                  ) : (
                    preparedShelfDiff && (
                      <DiffEditors
                        key={`${selectedShelf.id}-${previewShelfFile.path}`}
                        data={preparedShelfDiff}
                        path={previewShelfFile.path}
                        labels={['Shelve 基准', `Shelf · ${selectedShelf.name}`]}
                      />
                    )
                  )}
                </div>
              )}
              <label>
                <input
                  type="checkbox"
                  checked={removeAppliedShelf}
                  disabled={busy}
                  onChange={(event) => setRemoveAppliedShelf(event.currentTarget.checked)}
                />
                恢复后将已应用文件移入回收站（Uncheck 则保留在活动列表）
              </label>
              <div class="inline-actions">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    void runExclusive(async () => {
                      const res = await call<{ conflicts: boolean }>('shelf_apply', {
                        root,
                        id: selectedShelf.id,
                        paths: selectedShelfPaths,
                        removeApplied: removeAppliedShelf,
                      });
                      setSelectedShelfPaths([]);
                      await load();
                      await onChanged(res?.conflicts);
                    })
                  }
                >
                  {selectedShelfPaths.length
                    ? `Unshelve 选中的 ${selectedShelfPaths.length} 个文件`
                    : 'Unshelve 全部文件'}
                </button>
                {selectedShelf.deleted && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      void runExclusive(async () => {
                        await call('shelf_restore', { root, id: selectedShelf.id });
                        await load();
                      })
                    }
                  >
                    还原到活动列表
                  </button>
                )}
                <button
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    void (async () => {
                      try {
                        const dest = await saveDialog({
                          title: '导出 Shelf 为 Patch',
                          defaultPath: `${selectedShelf.name.replace(/[\\/:*?"<>|\r\n]+/g, '-') || 'shelf'}.patch`,
                          filters: [{ name: 'Patch', extensions: ['patch'] }],
                        });
                        if (!dest) return;
                        setBusy(true);
                        setError('');
                        await call('shelf_export_patch', {
                          root,
                          id: selectedShelf.id,
                          paths: selectedShelfPaths,
                          destination: dest,
                        });
                      } catch (e) {
                        setError(String(e));
                      } finally {
                        setBusy(false);
                      }
                    })()
                  }
                >
                  导出为 Patch…
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    void runExclusive(async () => {
                      await call('shelf_delete', {
                        root,
                        id: selectedShelf.id,
                        permanent: selectedShelf.deleted,
                      });
                      setSelectedShelfId('');
                      setPreviewShelfFile(null);
                      await load();
                    })
                  }
                >
                  {selectedShelf.deleted ? '彻底删除' : '移入回收站'}
                </button>
              </div>
              <div class="inline-actions">
                <input
                  aria-label="重命名 Shelf"
                  value={shelfRenameText}
                  disabled={busy}
                  placeholder="修改 Shelf 名称"
                  onInput={(event) => setShelfRenameText(event.currentTarget.value)}
                  onKeyDown={(event) => {
                    if (
                      event.key === 'Enter' &&
                      !event.isComposing &&
                      !busy &&
                      shelfRenameText.trim() &&
                      shelfRenameText.trim() !== selectedShelf.name
                    ) {
                      event.preventDefault();
                      void runExclusive(async () => {
                        await call('shelf_rename', {
                          root,
                          id: selectedShelf.id,
                          name: shelfRenameText.trim(),
                        });
                        await load();
                      });
                    }
                  }}
                />
                <button
                  type="button"
                  disabled={busy || !shelfRenameText.trim() || shelfRenameText.trim() === selectedShelf.name}
                  onClick={() =>
                    void runExclusive(async () => {
                      await call('shelf_rename', {
                        root,
                        id: selectedShelf.id,
                        name: shelfRenameText.trim(),
                      });
                      await load();
                    })
                  }
                >
                  重命名 Shelf
                </button>
              </div>
            </>
          )}
          <h3>保存新的独立 Patch Shelf</h3>
          <label>
            <input
              type="checkbox"
              checked={shelfRollback}
              disabled={busy}
              onChange={(event) => setShelfRollback(event.currentTarget.checked)}
            />
            保存后回滚工作区修改（包含未跟踪文件，不占用 Git Stash 栈）
          </label>
          <label>
            Shelf 说明
            <input
              aria-label="新 Shelf 说明"
              value={message}
              disabled={busy}
              placeholder="Work in progress"
              onInput={(event) => setMessage(event.currentTarget.value)}
              onKeyDown={(event) => {
                if (
                  event.key === 'Enter' &&
                  !event.isComposing &&
                  !busy &&
                  data?.status.changes.length &&
                  !data.status.changes.some((c) => c.conflict)
                ) {
                  event.preventDefault();
                  void runExclusive(async () => {
                    await call('shelf_save', {
                      root,
                      name: message.trim() || 'Work in progress',
                      paths,
                      rollback: shelfRollback,
                    });
                    setPaths([]);
                    setMessage('');
                    await load();
                    await onChanged();
                  });
                }
              }}
            />
          </label>
          <p>勾选文件后只将所选文件存入 Shelf，留空保存全部更改。</p>
          <div class="navigation-files">
            {data?.status.changes
              .filter((change) => !change.conflict)
              .map((change) => (
                <label key={change.path}>
                  <input
                    type="checkbox"
                    checked={paths.includes(change.path)}
                    disabled={busy}
                    onChange={(event) =>
                      setPaths(
                        event.currentTarget.checked
                          ? [...paths, change.path]
                          : paths.filter((p) => p !== change.path),
                      )
                    }
                  />
                  {change.path}
                </label>
              ))}
          </div>
          <button
            type="button"
            disabled={busy || !data?.status.changes.length || data.status.changes.some((c) => c.conflict)}
            onClick={() =>
              void runExclusive(async () => {
                await call('shelf_save', {
                  root,
                  name: message.trim() || 'Work in progress',
                  paths,
                  rollback: shelfRollback,
                });
                setPaths([]);
                setMessage('');
                await load();
                await onChanged();
              })
            }
          >
            保存 Shelf
          </button>
        </div>
      )}
      {stashTab && (
        <div class="transport-form">
          {data && !visibleStashes.length && (
            <p class="muted">当前仓库暂无 Git Stash 储藏记录。</p>
          )}
          <label>
              Stash
            <select
              aria-label="选择 Stash"
              disabled={busy}
              value={stash?.reference ?? ''}
              onChange={(event) => {
                setSelected(event.currentTarget.value);
                setSelectedStashHash(data?.status.stashes.find(stash => stash.reference === event.currentTarget.value)?.hash ?? '');
                setStashBranchName('');
                setConfirm(false);
              }}
            >
              <option value="">选择 Stash</option>
              {visibleStashes.map((stash) => (
                <option key={stash.reference} value={stash.reference}>
                  {stash.reference} · {stash.message}
                </option>
              ))}
            </select>
          </label>
          <label>
            <input
              type="checkbox"
              checked={reinstateIndex}
              disabled={busy}
              onChange={(event) => setReinstateIndex(event.currentTarget.checked)}
            />
            恢复暂存区布局 · --index
          </label>
          <div class="modal-actions">
            <button disabled={busy || !stash} onClick={() => stashAction('apply')}>
              Apply · 应用并保留
            </button>
            <button disabled={busy || !stash} onClick={() => stashAction('pop')}>
              Pop · 弹出
            </button>
          </div>
          <label>
            <input
              type="checkbox"
              checked={confirm}
              disabled={busy}
              onChange={(event) => setConfirm(event.currentTarget.checked)}
            />
            确认删除所选 Stash
          </label>
          <button disabled={busy || !stash || !confirm} onClick={() => stashAction('drop')}>
            Drop · 删除
          </button>
          <div class="modal-actions">
            {files.map((file) => (
              <button key={`${file.revision}-${file.path}`} disabled={busy} onClick={() => { setFile(file); setStashCompare('changes'); }}>
                {file.path}{file.base ? '' : '（未跟踪文件）'}
              </button>
            ))}
          </div>
          {file && (
            <><div class="modal-actions">
              <button aria-pressed={stashCompare === 'changes'} onClick={() => setStashCompare('changes')}>显示储藏差异</button>
              <button aria-pressed={stashCompare === 'after-local'} onClick={() => setStashCompare('after-local')}>储藏版本与本地比较</button>
              <button disabled={!file.base} aria-pressed={stashCompare === 'before-local'} onClick={() => setStashCompare('before-local')}>储藏基准与本地比较</button>
              {stashCompare !== 'changes' && <button onClick={() => setComparisonVersion(value => value + 1)}>刷新本地比较</button>}
            </div><div style={{ height: 320 }}>
              <DiffView
                root={root}
                version={version + comparisonVersion}
                target={{
                  path: file.path,
                  oldPath: stashCompare === 'after-local' ? null : file.oldPath ?? null,
                  revision: stashCompare === 'changes' ? file.revision : null,
                  beforeRevision: stashCompare === 'after-local' ? file.revision : file.base || undefined,
                }}
                labels={stashCompare === 'changes' ? [file.base ? '储藏基准' : '新增文件之前', '储藏版本'] : [stashCompare === 'after-local' ? '储藏版本' : '储藏基准', '当前工作区']}
              />
            </div></>
          )}
          <label>从储藏基准恢复到新分支<input aria-label="储藏恢复分支名称" value={stashBranchName} disabled={busy} onInput={event => setStashBranchName(event.currentTarget.value)} onKeyDown={event => {
            if (event.key === 'Enter' && !event.isComposing && !busy && stash && stashBranchName.trim()) {
              event.preventDefault();
              void mutate('restore_stash_branch', {
                hash: stash.hash, reference: stash.reference, name: stashBranchName.trim(),
                expectedHead: data!.status.repository.head, expectedBranch: data!.status.repository.branch,
                expectedStashes: data!.status.stashes,
              });
            }
          }} /></label>
          <button disabled={busy || !stash || !stashBranchName.trim()} onClick={() => void mutate('restore_stash_branch', {
            hash: stash!.hash, reference: stash!.reference, name: stashBranchName.trim(),
            expectedHead: data!.status.repository.head, expectedBranch: data!.status.repository.branch,
            expectedStashes: data!.status.stashes,
          })}>从储藏创建并切换分支</button>
          <p>从储藏的原始基准恢复文件及暂存布局，成功后删除该条储藏。发生冲突时保留储藏。</p>
          <label><input type="checkbox" checked={clearConfirm} disabled={busy || !visibleStashes.length} onChange={event => setClearConfirm(event.currentTarget.checked)} />确认清空此仓库的 {visibleStashes.length} 条 Stash</label>
          <button disabled={busy || !clearConfirm || !visibleStashes.length} onClick={() => void mutate('clear_stashes', visibleStashes)}>清空全部储藏</button>
          <h3>保存新的 Stash</h3>
          <label><input type="checkbox" checked={keepIndex} disabled={busy} onChange={event => setKeepIndex(event.currentTarget.checked)} />保存后保留暂存内容 · --keep-index</label>
          <label>
            说明
            <input
              aria-label="新 Stash 说明"
              value={message}
              disabled={busy}
              onInput={(event) => setMessage(event.currentTarget.value)}
              onKeyDown={(event) => {
                if (
                  event.key === 'Enter' &&
                  !event.isComposing &&
                  !busy &&
                  data?.status.changes.length &&
                  !invalidUntrackedSelection &&
                  !data.status.changes.some((change) => change.conflict)
                ) {
                  event.preventDefault();
                  stashAction('save');
                }
              }}
            />
          </label>
          <label>
            <input
              type="checkbox"
              checked={untracked}
              disabled={busy}
              onChange={(event) => setUntracked(event.currentTarget.checked)}
            />
            包含未跟踪文件
          </label>
          <p>勾选文件后只保存这些文件，留空保存全部更改。</p>
          <div class="navigation-files">
            {data?.status.changes
              .filter((change) => !change.conflict)
              .map((change) => (
                <label key={change.path}>
                  <input
                    type="checkbox"
                    checked={paths.includes(change.path)}
                    disabled={busy || (!untracked && change.index === '?' && !paths.includes(change.path))}
                    onChange={(event) =>
                      setPaths(
                        event.currentTarget.checked
                          ? [...paths, change.path]
                          : paths.filter((path) => path !== change.path),
                      )
                    }
                  />
                  {change.path}
                </label>
              ))}
          </div>
          <button
            disabled={busy || !data?.status.changes.length || invalidUntrackedSelection || data.status.changes.some(change => change.conflict)}
            onClick={() => stashAction('save')}
          >
            保存 Stash
          </button>
          {invalidUntrackedSelection && <p class="error-text">开启“包含未跟踪文件”后可保存所选新增文件。</p>}
        </div>
      )}
      {job && (
        <TransportProgress
          id={job}
          onIdle={(idle) => setBusy(!idle)}
          onDone={async () => {
            await load();
            await onChanged();
          }}
        />
      )}
      {error && (
        <p role="alert" class="error-text">
          {error}
        </p>
      )}
      <div class="modal-actions">
        <button disabled={busy} onClick={onClose}>
          关闭
        </button>
      </div>
    </Modal>
  );
}
