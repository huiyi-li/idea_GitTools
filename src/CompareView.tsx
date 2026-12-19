import { useEffect, useMemo, useState } from 'preact/hooks';
import { call, type BranchComparison } from './api';
import { DiffView } from './DiffView';
import { FileIcon, Icon, Modal, Split, ToolButton } from './ui/controls';

export function CompareView({
  root,
  branch,
  base,
  onClose,
}: {
  root: string;
  branch: string;
  base?: string;
  onClose: () => void;
}) {
  const [comparison, setComparison] = useState<BranchComparison | null>(null);
  const [path, setPath] = useState('');
  const [fileFilter, setFileFilter] = useState('');
  const [version, setVersion] = useState(0);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    setPath('');
    setFileFilter('');
  }, [root, branch, base]);
  useEffect(() => {
    let current = true;
    setLoading(true);
    setError('');
    setComparison(null);
    const req = base
      ? call<BranchComparison>('compare_revisions', { root, base, target: branch })
      : call<BranchComparison>('compare_branch', { root, branch });
    void req
      .then((value) => {
        if (current) setComparison(value);
      })
      .catch((error) => {
        if (current) setError(String(error));
      })
      .finally(() => {
        if (current) setLoading(false);
      });
    return () => {
      current = false;
    };
  }, [root, branch, base, version]);
  const visibleChanges = useMemo(() => {
    const list = comparison?.changes ?? [];
    const needle = fileFilter.trim().toLowerCase();
    if (!needle) return list;
    return list.filter(
      (c) =>
        c.path.toLowerCase().includes(needle) ||
        (c.oldPath ? c.oldPath.toLowerCase().includes(needle) : false),
    );
  }, [comparison, fileFilter]);
  const selected =
    visibleChanges.find((change) => change.path === path) ?? visibleChanges[0];
  return (
    <Modal title={base ? '比较两个提交' : '比较分支'} class="comparison-dialog" onClose={onClose}>
      <header class="compare-header">
        <Icon name="vcs/diff" />
        <h2>{base ? '比较两个提交' : '比较分支'}</h2>
        <span class="spacer" />
        <ToolButton
          icon="general/refresh"
          label="重新比较分支"
          disabled={loading}
          onClick={() => setVersion(version + 1)}
        />
        <ToolButton icon="general/close" label="关闭分支比较" onClick={onClose} />
      </header>
      {comparison && (
        <div class="comparison-summary">
          <span>
            {comparison.baseName}
            <small>独有 {comparison.baseOnly} 个提交</small>
          </span>
          <span class="muted">↔</span>
          <span>
            {comparison.targetName}
            <small>独有 {comparison.targetOnly} 个提交</small>
          </span>
          <span class="spacer" />
          <span class="muted">{comparison.changes.length} 个变更文件</span>
        </div>
      )}
      {error ? (
        <div class="empty error-text" role="alert">
          {error}
        </div>
      ) : loading ? (
        <div class="empty">{base ? '正在比较提交差异…' : '正在比较分支…'}</div>
      ) : (
        comparison && (
          <Split storageKey="compare-files" initial={270} min={180} label="调整比较文件栏宽度">
            <div
              class="comparison-files"
              role="listbox"
              aria-label="分支变更文件"
              onKeyDown={(event) => {
                if (!visibleChanges.length) return;
                const currentIdx = Math.max(
                  0,
                  visibleChanges.findIndex((c) => c.path === selected?.path),
                );
                if (event.key === 'ArrowDown') {
                  event.preventDefault();
                  const next = visibleChanges[Math.min(visibleChanges.length - 1, currentIdx + 1)];
                  if (next) setPath(next.path);
                } else if (event.key === 'ArrowUp') {
                  event.preventDefault();
                  const prev = visibleChanges[Math.max(0, currentIdx - 1)];
                  if (prev) setPath(prev.path);
                }
              }}
            >
              {comparison.changes.length > 5 && (
                <div class="details-file-search">
                  <input
                    type="text"
                    value={fileFilter}
                    placeholder={`筛选 ${comparison.changes.length} 个变更文件…`}
                    aria-label="筛选比较变更文件"
                    onInput={(e) => setFileFilter(e.currentTarget.value)}
                  />
                  {fileFilter && (
                    <button type="button" aria-label="清除文件筛选" onClick={() => setFileFilter('')}>
                      ×
                    </button>
                  )}
                </div>
              )}
              {visibleChanges.map((change) => (
                <button
                  key={change.path}
                  class={'comparison-file ' + (selected?.path === change.path ? 'selected' : '')}
                  role="option"
                  aria-selected={selected?.path === change.path}
                  title={change.oldPath ? change.oldPath + ' → ' + change.path : change.path}
                  onClick={() => setPath(change.path)}
                >
                  <span class={`file-status status-${change.index === 'A' ? 'added' : change.index === 'D' ? 'deleted' : change.index === 'R' ? 'renamed' : 'modified'}`}>{change.index}</span>
                  <FileIcon path={change.path} />
                  <span class="ellipsis">{change.path}</span>
                </button>
              ))}
              {!comparison.changes.length && (
                <div class="empty">
                  {base ? '两个提交的文件内容相同' : '两个分支的文件内容相同'}
                </div>
              )}
              {comparison.changes.length > 0 && !visibleChanges.length && (
                <div class="empty">没有匹配“{fileFilter.trim()}”的变更文件</div>
              )}
            </div>
            <DiffView
              root={root}
              target={
                selected
                  ? {
                      path: selected.path,
                      oldPath: selected.oldPath,
                      revision: comparison.target,
                      beforeRevision: comparison.base,
                    }
                  : null
              }
              version={version}
              labels={[comparison.baseName, comparison.targetName]}
            />
          </Split>
        )
      )}
    </Modal>
  );
}
