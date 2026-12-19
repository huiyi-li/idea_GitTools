import { memo } from 'preact/compat';
import { useState, useEffect, useMemo } from 'preact/hooks';
import { readSaved, save, type Branch, type Status } from './api';
import { useSetting } from './state/settings';
import { ActionMenu, Icon, ToolButton } from './ui/controls';

export type BranchAction = 'compare' | 'merge' | 'merge-ff-only' | 'merge-no-ff' | 'merge-squash' | 'rebase';

const REMOTE_BRANCH_CAP = 120;

function groupBranchesByPrefix(items: Branch[]) {
  const grouped: [string, Branch[]][] = [];
  const byPrefix = new Map<string, Branch[]>();
  const topLevel: Branch[] = [];
  for (const item of items) {
    const slash = item.name.indexOf('/');
    if (slash > 0) {
      const prefix = item.name.slice(0, slash);
      let list = byPrefix.get(prefix);
      if (!list) {
        list = [];
        byPrefix.set(prefix, list);
        grouped.push([prefix, list]);
      }
      list.push(item);
    } else {
      topLevel.push(item);
    }
  }
  return { grouped, topLevel };
}

export const RepositorySidebar = memo(function RepositorySidebar({
  status,
  branch,
  busy,
  recent,
  onFilter,
  onCheckout,
  onCreate,
  onFetch,
  onStash,
  onApplyStash,
  onDropStash,
  onPreviewStash,
  selectedStashHash,
  onManageStash,
  onManageTags,
  onManageRemotes,
  onPruneRemote,
  onCopyText,
  onOpen,
  onAction,
  onManage,
  onEdit,
}: {
  status: Status;
  branch: string;
  busy: boolean;
  recent: string[];
  onFilter: (branch: string) => void;
  onCheckout: (branch: string) => void;
  onCreate: (branch?: Branch) => void;
  onFetch: () => void;
  onStash: () => void;
  onApplyStash: (stash: Status['stashes'][number], pop?: boolean) => void;
  onDropStash?: (stash: Status['stashes'][number]) => void;
  onPreviewStash?: (stash: Status['stashes'][number]) => void;
  selectedStashHash?: string | null;
  onManageStash: (stash?: Status['stashes'][number]) => void;
  onManageTags?: () => void;
  onManageRemotes?: () => void;
  onPruneRemote?: (remoteName: string) => void;
  onCopyText?: (text: string, label: string) => void;
  onOpen: (path: string) => void;
  onAction: (branch: Branch, action: BranchAction) => void;
  onManage: () => void;
  onEdit: (branch: Branch, action: 'rename' | 'delete') => void;
}) {
  const [search, setSearch] = useState('');
  const [showAllRemotes, setShowAllRemotes] = useState(false);
  const [groupByDir, setGroupByDir] = useSetting('groupBranchesByDir');
  const [context, setContext] = useState<{ branch: string; point: { x: number; y: number } }>();
  const [stashContext, setStashContext] = useState<{ reference: string; point: { x: number; y: number } }>();
  const [tagContext, setTagContext] = useState<{ name: string; point: { x: number; y: number } }>();
  const [remoteContext, setRemoteContext] = useState<{ name: string; point: { x: number; y: number } }>();
  const [favorites, setFavorites] = useState<string[]>(() => readSaved<string[]>(`branch.favorites.${status.repository.root}`, []));
  useEffect(() => {
    setFavorites(readSaved<string[]>(`branch.favorites.${status.repository.root}`, []));
    setShowAllRemotes(false);
    setContext(undefined);
    setStashContext(undefined);
    setTagContext(undefined);
    setRemoteContext(undefined);
  }, [status.repository.root]);
  function toggleGroupByDir() {
    setGroupByDir(!groupByDir);
  }
  function toggleFavorite(full: string) {
    const next = favorites.includes(full) ? favorites.filter((item) => item !== full) : [...favorites, full];
    setFavorites(next);
    try {
      save(`branch.favorites.${status.repository.root}`, next);
    } catch {
      // ignore storage errors
    }
  }
  const favoriteSet = useMemo(() => new Set(favorites), [favorites]);
  const { branches, localBranches, remoteBranches, favoriteBranches } = useMemo(() => {
    const query = search.trim().toLowerCase();
    const filtered = query
      ? status.branches.filter((item) => item.name.toLowerCase().includes(query))
      : status.branches;
    const local: Branch[] = [];
    const remote: Branch[] = [];
    const fav: Branch[] = [];
    for (const item of filtered) {
      if (item.remote) remote.push(item);
      else local.push(item);
      if (favoriteSet.has(item.full)) fav.push(item);
    }
    return {
      branches: filtered,
      localBranches: local,
      remoteBranches: remote,
      favoriteBranches: fav,
    };
  }, [status.branches, search, favoriteSet]);
  const hasConflict = useMemo(
    () => status.changes.some((change) => change.conflict),
    [status.changes],
  );
  const historyDisabled =
    !status.repository.head ||
    !status.repository.branch ||
    status.repository.operation !== 'none' ||
    !!status.changes.length;
  const mergeDisabled = !status.repository.head || !status.repository.branch || status.repository.operation !== 'none' || hasConflict;

  function renderBranchRow(item: Branch, displayLabel = item.name) {
    return (
      <div class={`branch-line ${item.current ? 'current-branch' : ''}`} key={item.full}
        onContextMenu={event => { event.preventDefault(); if (!busy) setContext({ branch: item.full, point: { x: event.clientX, y: event.clientY } }); }}>
        <button
          class={`branch-item ${branch === item.full ? 'active' : ''}`}
          title={`${item.name}${item.upstream ? ` → ${item.upstream}` : ''}\n单击筛选日志，双击签出`}
          onClick={() => onFilter(item.full)}
          onKeyDown={event => {
            if ((event.key === 'ContextMenu' || event.shiftKey && event.key === 'F10') && !busy) {
              event.preventDefault();
              const bounds = event.currentTarget.getBoundingClientRect();
              setContext({ branch: item.full, point: { x: bounds.left + 20, y: bounds.bottom } });
            }
          }}
          onDblClick={() => {
            if (!busy && !item.current) onCheckout(item.full);
          }}
        >
          <Icon name={item.current ? 'general/greenCheckmark' : 'dvcs/branchLabel'} />
          <span class="ellipsis">{displayLabel}</span>
          {!item.remote && (item.ahead > 0 || item.behind > 0) && (
            <span class="branch-tracking" title={`${item.upstream} · 领先 ${item.ahead}，落后 ${item.behind}`}>
              {item.ahead > 0 && <span class="branch-ahead">↑{item.ahead}</span>}
              {item.behind > 0 && <span class="branch-behind">↓{item.behind}</span>}
            </span>
          )}
        </button>
        <div class="branch-actions">
          <ToolButton icon="general/star" label={favoriteSet.has(item.full) ? `取消收藏 ${item.name}` : `收藏 ${item.name}`} active={favoriteSet.has(item.full)} disabled={busy} onClick={() => toggleFavorite(item.full)} />
          <ActionMenu label={`分支操作 ${item.name}`} disabled={busy} contextPoint={context?.branch === item.full ? context.point : undefined}>
            {() => (
              <>
                <div class="menu-caption">{item.name} · {item.hash.slice(0, 8)}</div>
                <button disabled={item.current} onClick={() => onCheckout(item.full)}>
                  签出 {item.name}
                </button>
                {item.remote && <button onClick={() => onCheckout(item.full)}>签出并创建本地跟踪分支…</button>}
                <button disabled={!status.repository.head || status.repository.operation !== 'none'} onClick={() => onCreate(item)}>从此分支新建并签出…</button>
                <button
                  disabled={!status.repository.head}
                  onClick={() => onAction(item, 'compare')}
                >
                  与当前分支比较
                </button>
                <hr />
                <button
                  disabled={item.current || mergeDisabled}
                  title={status.changes.length ? 'Git 将检查是否会覆盖本地更改' : ''}
                  onClick={() => onAction(item, 'merge')}
                >
                  Merge 到当前分支…
                </button>
                <button disabled={item.current || mergeDisabled} onClick={() => onAction(item, 'merge-ff-only')}>仅快进合并到 {status.repository.branch}…</button>
                <button disabled={item.current || mergeDisabled} onClick={() => onAction(item, 'merge-no-ff')}>创建合并提交到 {status.repository.branch}…</button>
                <button disabled={item.current || mergeDisabled} onClick={() => onAction(item, 'merge-squash')}>Squash 合并到 {status.repository.branch}…</button>
                <button
                  disabled={item.current || historyDisabled}
                  title={status.changes.length ? '先提交或保存到 Stash' : ''}
                  onClick={() => onAction(item, 'rebase')}
                >
                  Rebase 当前分支到此处…
                </button>
                <hr />
                {!item.remote && <button disabled={status.repository.operation !== 'none'} onClick={() => onEdit(item, 'rename')}>重命名分支…</button>}
                <button class="menu-item-danger" disabled={item.current || status.repository.operation !== 'none'} onClick={() => onEdit(item, 'delete')}>{item.remote ? '删除远程分支…' : '删除本地分支…'}</button>
              </>
            )}
          </ActionMenu>
        </div>
      </div>
    );
  }

  const isRemoteCapped = !search.trim() && !showAllRemotes && remoteBranches.length > REMOTE_BRANCH_CAP;
  const visibleRemoteBranches = useMemo(
    () => (isRemoteCapped ? remoteBranches.slice(0, REMOTE_BRANCH_CAP) : remoteBranches),
    [remoteBranches, isRemoteCapped],
  );
  const groupedLocal = useMemo(
    () => (groupByDir ? groupBranchesByPrefix(localBranches) : null),
    [groupByDir, localBranches],
  );
  const groupedRemote = useMemo(
    () => (groupByDir ? groupBranchesByPrefix(visibleRemoteBranches) : null),
    [groupByDir, visibleRemoteBranches],
  );

  function renderBranchList(
    items: Branch[],
    groupedData: ReturnType<typeof groupBranchesByPrefix> | null,
  ) {
    if (!groupByDir || !groupedData) return items.map((item) => renderBranchRow(item));
    return (
      <>
        {groupedData.grouped.map(([prefix, list]) => (
          <details class="tree-group branch-dir-group" open key={`dir-${prefix}`}>
            <summary title={prefix}>
              <Icon name="general/chevronRight" class="tree-chevron" />
              <Icon name="nodes/folder" />
              <span class="ellipsis">{prefix}</span>
              <span class="tree-hint">{list.length}</span>
            </summary>
            {list.map((item) => renderBranchRow(item, item.name.slice(prefix.length + 1)))}
          </details>
        ))}
        {groupedData.topLevel.map((item) => renderBranchRow(item))}
      </>
    );
  }

  return (
    <aside class="sidebar">
      <div class="panel-heading">
        <span>分支</span>
        <span class="spacer" />
        <button disabled={busy} onClick={onManage}>管理</button>
        <ToolButton icon="general/add" label="新建并切换分支" disabled={busy} onClick={() => onCreate()} />
      </div>
      <div class="branches-panel">
        <div class="branch-tools">
          <ToolButton icon="vcs/fetch" label="Fetch" disabled={busy} onClick={onFetch} />
          <ToolButton icon="general/locate" label="筛选当前分支" onClick={() => onFilter('HEAD')} />
          <ToolButton icon="nodes/folder" label="按目录分组分支" active={groupByDir} onClick={toggleGroupByDir} />
        </div>
        <div class="branches-body">
          <div class="branch-search">
            <label class="search-field">
              <Icon name="general/search" />
              <input
                aria-label="搜索分支"
                placeholder="搜索分支"
                value={search}
                onInput={(event) => setSearch(event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Escape' && search) {
                    event.preventDefault();
                    event.stopPropagation();
                    setSearch('');
                  }
                }}
              />
              {search && (
                <ToolButton
                  icon="general/close"
                  label="清空分支搜索"
                  class="search-clear-btn"
                  onClick={() => setSearch('')}
                />
              )}
            </label>
          </div>
          <div class="sidebar-scroll">
            <button class={`branch-item ${!branch ? 'active' : ''}`} onClick={() => onFilter('')}>
              <Icon name="toolwindows/vcs" />
              <span class="ellipsis">所有分支</span>
            </button>
            <button
              class={`branch-item ${branch === 'HEAD' ? 'active' : ''}`}
              onClick={() => onFilter('HEAD')}
            >
              <Icon name="dvcs/branchLabel" />
              <span class="ellipsis">HEAD</span>
              <span class="tree-hint">当前分支</span>
            </button>
            {!!favoriteBranches.length && (
              <details class="tree-group" open>
                <summary>
                  <Icon name="general/chevronRight" class="tree-chevron" />
                  <Icon name="general/star" />
                  <span class="ellipsis">收藏分支</span>
                  <span class="tree-hint">{favoriteBranches.length}</span>
                </summary>
                {favoriteBranches.map((item) => (
                  <button
                    class={`branch-item ${item.current ? 'is-current-fav' : ''} ${branch === item.full ? 'active' : ''}`}
                    key={`favorite-${item.full}`}
                    title={`${item.name}${item.upstream ? ` → ${item.upstream}` : ''}\n单击筛选日志，双击签出`}
                    onClick={() => onFilter(item.full)}
                    onDblClick={() => {
                      if (!busy && !item.current) onCheckout(item.full);
                    }}
                  >
                    <Icon name={item.current ? 'general/greenCheckmark' : 'dvcs/branchLabel'} />
                    <span class="ellipsis">{item.name}</span>
                    {!item.remote && (item.ahead > 0 || item.behind > 0) && (
                      <span class="branch-tracking" title={`${item.upstream} · 领先 ${item.ahead}，落后 ${item.behind}`}>
                        {item.ahead > 0 && <span class="branch-ahead">↑{item.ahead}</span>}
                        {item.behind > 0 && <span class="branch-behind">↓{item.behind}</span>}
                      </span>
                    )}
                  </button>
                ))}
              </details>
            )}
            {([
              [false, localBranches, localBranches, groupedLocal],
              [true, remoteBranches, visibleRemoteBranches, groupedRemote],
            ] as const).map(([remote, fullList, visibleList, groupedData]) => (
              <details class="tree-group" open key={String(remote)}>
                <summary>
                  <Icon name="general/chevronRight" class="tree-chevron" />
                  <Icon name="nodes/folder" />
                  <span class="ellipsis">{remote ? '远程' : '本地'}</span>
                  <span class="tree-hint">{fullList.length}</span>
                </summary>
                {renderBranchList(visibleList, groupedData)}
                {remote && isRemoteCapped && (
                  <button
                    type="button"
                    class="branch-item sidebar-more-btn"
                    onClick={() => setShowAllRemotes(true)}
                  >
                    <span class="ellipsis">展开全部 {remoteBranches.length} 个远程分支…</span>
                  </button>
                )}
              </details>
            ))}
            {!branches.length && search && <div class="sidebar-hint">没有匹配的分支</div>}
            <div class="panel-heading sidebar-section">
              <Icon name="vcsimpl/stash" />
              <span class="ellipsis">Stash</span>
              <span class="tree-hint">{status.stashes.length}</span>
              <span class="spacer" />
              <button disabled={busy} onClick={() => onManageStash()}>管理储藏</button>
              <ToolButton
                icon="general/add"
                label="保存工作区到 Stash"
                disabled={
                  busy ||
                  !status.changes.length ||
                  !status.repository.head ||
                  hasConflict
                }
                onClick={onStash}
              />
            </div>
            {status.stashes.map((stash) => (
              <div
                class={`stash-item ${selectedStashHash === stash.hash ? 'active' : ''}`}
                key={`${stash.reference}-${stash.hash}-${stash.message}`}
                onContextMenu={(event) => {
                  event.preventDefault();
                  if (!busy) setStashContext({ reference: stash.reference, point: { x: event.clientX, y: event.clientY } });
                }}
              >
                <Icon name="vcsimpl/stash" />
                <button
                  class="stash-label ellipsis"
                  title={`${stash.reference} · ${stash.message}\n单击预览储藏文件与差异`}
                  disabled={busy}
                  onClick={() => (onPreviewStash ? onPreviewStash(stash) : onManageStash(stash))}
                  onKeyDown={(event) => {
                    if ((event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) && !busy) {
                      event.preventDefault();
                      const bounds = event.currentTarget.getBoundingClientRect();
                      setStashContext({ reference: stash.reference, point: { x: bounds.left + 20, y: bounds.bottom } });
                    }
                  }}
                >
                  {stash.reference} · {stash.message}
                </button>
                <div class="stash-actions">
                  <ToolButton
                    icon="vcs/update"
                    label={`应用并保留 ${stash.message}`}
                    disabled={busy}
                    onClick={() => onApplyStash(stash)}
                  />
                  <ActionMenu
                    label={`储藏操作 ${stash.reference}`}
                    disabled={busy}
                    contextPoint={stashContext?.reference === stash.reference ? stashContext.point : undefined}
                  >
                    {() => (
                      <>
                        <div class="menu-caption">{stash.reference} · {stash.message}</div>
                        <button onClick={() => onApplyStash(stash, true)}>弹出储藏</button>
                        <button onClick={() => onApplyStash(stash)}>应用并保留储藏</button>
                        <button onClick={() => onManageStash(stash)}>取消储藏／恢复到新分支…</button>
                        <button onClick={() => onManageStash(stash)}>显示储藏差异／与本地比较…</button>
                        <hr />
                        {onDropStash && (
                          <button class="menu-item-danger" onClick={() => onDropStash(stash)}>直接删除此储藏</button>
                        )}
                        <button class="menu-item-danger" onClick={() => onManageStash(stash)}>删除／清空储藏…</button>
                      </>
                    )}
                  </ActionMenu>
                </div>
              </div>
            ))}
            {!status.stashes.length && <div class="sidebar-hint">暂无 Stash</div>}
            {!!status.tags?.length && (
              <details class="tree-group">
                <summary>
                  <Icon name="general/chevronRight" class="tree-chevron" />
                  <Icon name="dvcs/branchLabel" />
                  <span class="ellipsis">标签 (Tags)</span>
                  <span class="tree-hint">{status.tags.length}</span>
                </summary>
                {status.tags.slice(0, 60).map((tag) => {
                  const fullRef = `refs/tags/${tag.name}`;
                  return (
                    <div
                      class="branch-line is-single-action"
                      key={tag.name}
                      onContextMenu={(event) => {
                        event.preventDefault();
                        if (!busy) setTagContext({ name: tag.name, point: { x: event.clientX, y: event.clientY } });
                      }}
                    >
                      <button
                        class={`branch-item ${branch === fullRef ? 'active' : ''}`}
                        title={`${tag.name} · ${tag.hash.slice(0, 8)}${tag.subject ? `\n${tag.subject}` : ''}\n单击筛选日志，双击签出`}
                        onClick={() => onFilter(fullRef)}
                        onKeyDown={(event) => {
                          if ((event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) && !busy) {
                            event.preventDefault();
                            const bounds = event.currentTarget.getBoundingClientRect();
                            setTagContext({ name: tag.name, point: { x: bounds.left + 20, y: bounds.bottom } });
                          }
                        }}
                        onDblClick={() => { if (!busy) onCheckout(fullRef); }}
                      >
                        <Icon name="dvcs/branchLabel" />
                        <span class="ellipsis">{tag.name}</span>
                      </button>
                      <div class="branch-actions">
                        <ActionMenu
                          label={`标签操作 ${tag.name}`}
                          disabled={busy}
                          contextPoint={tagContext?.name === tag.name ? tagContext.point : undefined}
                        >
                          {() => (
                            <>
                              <div class="menu-caption">{tag.name} · {tag.hash.slice(0, 8)}</div>
                              <button onClick={() => onFilter(fullRef)}>筛选此标签日志</button>
                              <button onClick={() => onCheckout(fullRef)}>签出此标签…</button>
                              {onCopyText && <button onClick={() => onCopyText(tag.name, '标签名')}>复制标签名</button>}
                              {onManageTags && (
                                <>
                                  <hr />
                                  <button onClick={onManageTags}>推送或删除标签…</button>
                                </>
                              )}
                            </>
                          )}
                        </ActionMenu>
                      </div>
                    </div>
                  );
                })}
                {status.tags.length > 60 && onManageTags && (
                  <button class="branch-item sidebar-more-btn" onClick={onManageTags}>
                    <span class="ellipsis">查看全部 {status.tags.length} 个标签…</span>
                  </button>
                )}
              </details>
            )}
            {!!status.remotes?.length && (
              <details class="tree-group">
                <summary>
                  <Icon name="general/chevronRight" class="tree-chevron" />
                  <Icon name="vcs/cloud" />
                  <span class="ellipsis">远程 (Remotes)</span>
                  <span class="tree-hint">{status.remotes.length}</span>
                </summary>
                {status.remotes.map((remote) => (
                  <div
                    class="branch-line is-single-action"
                    key={remote.name}
                    onContextMenu={(event) => {
                      event.preventDefault();
                      if (!busy) setRemoteContext({ name: remote.name, point: { x: event.clientX, y: event.clientY } });
                    }}
                  >
                    <button
                      class="branch-item remote-branch-item"
                      title={`${remote.name}\n${remote.url}`}
                      disabled={busy}
                      onClick={() => onManageRemotes?.()}
                      onKeyDown={(event) => {
                        if ((event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) && !busy) {
                          event.preventDefault();
                          const bounds = event.currentTarget.getBoundingClientRect();
                          setRemoteContext({ name: remote.name, point: { x: bounds.left + 20, y: bounds.bottom } });
                        }
                      }}
                    >
                      <Icon name="vcs/cloud" />
                      <span class="remote-name ellipsis">{remote.name}</span>
                      <span class="tree-hint remote-url ellipsis">{remote.url}</span>
                    </button>
                    <div class="branch-actions">
                      <ActionMenu
                        label={`远程操作 ${remote.name}`}
                        disabled={busy}
                        contextPoint={remoteContext?.name === remote.name ? remoteContext.point : undefined}
                      >
                        {() => (
                          <>
                            <div class="menu-caption">{remote.name}</div>
                            <button onClick={onFetch}>Fetch 获取远程更新…</button>
                            {onPruneRemote && <button onClick={() => onPruneRemote(remote.name)}>修剪失效跟踪分支 (Prune)</button>}
                            {onCopyText && <button onClick={() => onCopyText(remote.url, '远程 URL')}>复制远程 URL</button>}
                            {onManageRemotes && <button onClick={onManageRemotes}>管理远程仓库…</button>}
                          </>
                        )}
                      </ActionMenu>
                    </div>
                  </div>
                ))}
              </details>
            )}
            {!!recent.length && (
              <details class="tree-group recent-repositories">
                <summary>
                  <Icon name="general/chevronRight" class="tree-chevron" />
                  <span class="ellipsis">最近仓库</span>
                </summary>
                {recent.map((path) => (
                  <button
                    class="branch-item"
                    key={path}
                    title={path}
                    disabled={busy}
                    onClick={() => onOpen(path)}
                  >
                    <Icon name="nodes/folder" />
                    <span class="ellipsis">{path.split(/[\\/]/).pop()}</span>
                  </button>
                ))}
              </details>
            )}
          </div>
        </div>
      </div>
    </aside>
  );
});
