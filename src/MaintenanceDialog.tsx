import { useEffect, useRef, useState } from 'preact/hooks';
import { call, type CleanEntry, type LfsStatus, type RemoteSummary } from './api';
import { Modal, ToolButton } from './ui/controls';

type MaintenanceTab = 'clean' | 'maintenance' | 'lfs';

export function MaintenanceDialog({
  root,
  remotes,
  initialTab = 'clean',
  onClose,
  onChanged,
}: {
  root: string;
  remotes: RemoteSummary[];
  initialTab?: MaintenanceTab;
  onClose: () => void;
  onChanged: () => Promise<void>;
}) {
  const [tab, setTab] = useState<MaintenanceTab>(initialTab);
  const [includeIgnored, setIncludeIgnored] = useState(false);
  const [entries, setEntries] = useState<CleanEntry[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [confirmClean, setConfirmClean] = useState(false);
  const [lfs, setLfs] = useState<LfsStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const gate = useRef(false);
  const readGen = useRef(0);

  async function loadClean(ignored: boolean) {
    const id = ++readGen.current;
    setLoading(true);
    setError('');
    setConfirmClean(false);
    try {
      const list = await call<CleanEntry[]>('preview_clean', { root, includeIgnored: ignored });
      if (readGen.current !== id) return;
      setEntries(list);
      setSelected(list.filter((item) => !item.ignored).map((item) => item.path));
    } catch (e) {
      if (readGen.current === id) setError(String(e));
    } finally {
      if (readGen.current === id) setLoading(false);
    }
  }

  async function loadLfs() {
    const id = ++readGen.current;
    setLoading(true);
    setError('');
    try {
      const status = await call<LfsStatus>('lfs_status', { root });
      if (readGen.current !== id) return;
      setLfs(status);
    } catch (e) {
      if (readGen.current === id) setError(String(e));
    } finally {
      if (readGen.current === id) setLoading(false);
    }
  }

  useEffect(() => {
    setError('');
    setNotice('');
    if (tab === 'clean') void loadClean(includeIgnored);
    else if (tab === 'lfs') void loadLfs();
    return () => {
      readGen.current++;
    };
  }, [root, tab, includeIgnored]);

  async function executeClean() {
    if (gate.current || busy || !selected.length) return;
    gate.current = true;
    setBusy(true);
    setError('');
    setNotice('');
    setConfirmClean(false);
    try {
      const count = await call<number>('execute_clean', { root, paths: selected });
      setNotice(`已安全清理 ${count} 项未跟踪/忽略文件。`);
      await loadClean(includeIgnored);
      await onChanged();
    } catch (e) {
      setError(String(e));
    } finally {
      gate.current = false;
      setBusy(false);
    }
  }

  async function pruneRemote(remoteName: string) {
    if (gate.current || busy) return;
    gate.current = true;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const msg = await call<string>('remote_prune', { root, remote: remoteName });
      setNotice(msg);
      await onChanged();
    } catch (e) {
      setError(String(e));
    } finally {
      gate.current = false;
      setBusy(false);
    }
  }

  async function runGc(aggressive: boolean) {
    if (gate.current || busy) return;
    gate.current = true;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const msg = await call<string>('run_git_gc', { root, aggressive });
      setNotice(msg);
      await onChanged();
    } catch (e) {
      setError(String(e));
    } finally {
      gate.current = false;
      setBusy(false);
    }
  }

  async function runLfs(action: 'pull' | 'fetch' | 'prune') {
    if (gate.current || busy) return;
    gate.current = true;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const msg = await call<string>('lfs_action', { root, action });
      setNotice(msg);
      await loadLfs();
      await onChanged();
    } catch (e) {
      setError(String(e));
    } finally {
      gate.current = false;
      setBusy(false);
    }
  }

  const locked = busy || loading;

  return (
    <Modal title="仓库清理与维护" onClose={onClose} busy={busy} class="utility-dialog maintenance-dialog">
      <header class="utility-heading">
        <div>
          <h2>仓库清理与维护</h2>
          <p class="muted">安全预览清理未跟踪文件、修剪失效远端分支、压缩对象库与管理 Git LFS。</p>
        </div>
        <ToolButton icon="general/close" label="关闭仓库清理与维护" disabled={busy} onClick={onClose} />
      </header>
      <p class="utility-root mono selectable" title={root}>{root}</p>
      <div class="inline-actions" role="tablist" aria-label="维护功能分类">
        <button
          type="button"
          class={tab === 'clean' ? 'active' : ''}
          aria-pressed={tab === 'clean'}
          disabled={busy}
          onClick={() => setTab('clean')}
        >
          清理未跟踪文件 (Clean)
        </button>
        <button
          type="button"
          class={tab === 'maintenance' ? 'active' : ''}
          aria-pressed={tab === 'maintenance'}
          disabled={busy}
          onClick={() => setTab('maintenance')}
        >
          远端修剪与 GC
        </button>
        <button
          type="button"
          class={tab === 'lfs' ? 'active' : ''}
          aria-pressed={tab === 'lfs'}
          disabled={busy}
          onClick={() => setTab('lfs')}
        >
          Git LFS
        </button>
      </div>

      {tab === 'clean' && (
        <section class="maintenance-section">
          <div class="utility-selection">
            <label>
              <input
                type="checkbox"
                checked={includeIgnored}
                disabled={locked}
                onChange={(e) => setIncludeIgnored(e.currentTarget.checked)}
              />
              包含 `.gitignore` 忽略的文件 (-x)
            </label>
            <span class="spacer" />
            <button type="button" disabled={locked || !entries.length} onClick={() => setSelected(entries.map((e) => e.path))}>
              全选 ({entries.length})
            </button>
            <button type="button" disabled={locked || !selected.length} onClick={() => setSelected([])}>
              清除选择
            </button>
          </div>
          {loading ? (
            <p class="utility-state" role="status">正在扫描可清理文件…</p>
          ) : entries.length === 0 ? (
            <p class="utility-state muted">工作区干净，没有可清理的{includeIgnored ? '未跟踪或忽略' : '未跟踪'}文件。</p>
          ) : (
            <div class="submodule-list" aria-label="可清理文件列表">
              {entries.map((entry) => (
                <label class="submodule-row" key={entry.path}>
                  <input
                    type="checkbox"
                    checked={selected.includes(entry.path)}
                    disabled={locked}
                    onChange={(e) => {
                      const checked = e.currentTarget.checked;
                      setConfirmClean(false);
                      setSelected((prev) =>
                        checked ? [...new Set([...prev, entry.path])] : prev.filter((p) => p !== entry.path),
                      );
                    }}
                  />
                  <span class="mono selectable ellipsis" title={entry.path}>
                    {entry.path}{entry.directory ? '/' : ''}
                  </span>
                  <span class="submodule-state">{entry.ignored ? '已忽略' : '未跟踪'}</span>
                </label>
              ))}
            </div>
          )}
          {confirmClean && (
            <section class="confirmation" aria-label="确认清理文件">
              <p>即将永久删除选中的 <strong>{selected.length}</strong> 个未跟踪/忽略条目，删除后无法从 Git 恢复。</p>
              <div class="inline-actions">
                <button type="button" disabled={busy} onClick={() => setConfirmClean(false)}>取消</button>
                <button type="button" class="danger" disabled={busy} onClick={() => void executeClean()}>确认永久删除</button>
              </div>
            </section>
          )}
        </section>
      )}

      {tab === 'maintenance' && (
        <section class="maintenance-section">
          <div class="maintenance-card">
            <h3>修剪远端失效跟踪分支 (git remote prune)</h3>
            {remotes.length === 0 ? (
              <p class="muted">当前仓库未配置远端。</p>
            ) : (
              <div class="submodule-list">
                {remotes.map((r) => (
                  <div class="submodule-row" key={r.name}>
                    <span class="submodule-entry">
                      <strong>{r.name}</strong>
                      <small class="mono muted ellipsis">{r.url}</small>
                    </span>
                    <button type="button" disabled={busy} onClick={() => void pruneRemote(r.name)}>
                      Prune
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
          <div class="maintenance-card">
            <h3>仓库对象库压缩 (git gc)</h3>
            <p class="muted">清理松散对象、打包历史提交以减小 `.git` 目录占用并加速读写。</p>
            <div class="inline-actions">
              <button type="button" class="primary" disabled={busy} onClick={() => void runGc(false)}>
                标准压缩 (git gc)
              </button>
              <button type="button" disabled={busy} onClick={() => void runGc(true)}>
                深度压缩 (--aggressive)
              </button>
            </div>
          </div>
        </section>
      )}

      {tab === 'lfs' && (
        <section class="maintenance-section">
          {loading && !lfs ? (
            <p class="utility-state" role="status">正在检测 Git LFS 状态…</p>
          ) : lfs ? (
            <>
              <div class="maintenance-card">
                <p>
                  <strong>Git LFS 环境：</strong>
                  {lfs.available ? lfs.version : '未检测到 git-lfs（请先安装 git-lfs）'}
                </p>
                <p>
                  <strong>.gitattributes 跟踪规则：</strong>
                  {lfs.trackedPatterns.length ? lfs.trackedPatterns.join('、') : '未配置 filter=lfs 规则'}
                </p>
                <div class="inline-actions">
                  <button type="button" class="primary" disabled={busy || !lfs.available} onClick={() => void runLfs('pull')}>
                    LFS Pull
                  </button>
                  <button type="button" disabled={busy || !lfs.available} onClick={() => void runLfs('fetch')}>
                    LFS Fetch
                  </button>
                  <button type="button" disabled={busy || !lfs.available} onClick={() => void runLfs('prune')}>
                    LFS Prune
                  </button>
                </div>
              </div>
              {lfs.files.length > 0 ? (
                <div class="submodule-list" aria-label="LFS 跟踪文件列表">
                  {lfs.files.map((file) => (
                    <div class="submodule-row" key={file}>
                      <span class="mono selectable ellipsis">{file}</span>
                    </div>
                  ))}
                </div>
              ) : (
                <p class="utility-state muted">当前仓库暂无已检出的 Git LFS 跟踪文件。</p>
              )}
            </>
          ) : null}
        </section>
      )}

      {error && <p class="error-text" role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}

      <footer class="modal-actions utility-actions">
        {tab === 'clean' && (
          <>
            <button type="button" disabled={locked} onClick={() => void loadClean(includeIgnored)}>重新扫描</button>
            <span class="spacer" />
            <button
              type="button"
              class="danger"
              disabled={locked || !selected.length}
              onClick={() => setConfirmClean(true)}
            >
              清理选中 ({selected.length})…
            </button>
          </>
        )}
        {tab !== 'clean' && <span class="spacer" />}
        <button type="button" disabled={busy} onClick={onClose}>关闭</button>
      </footer>
    </Modal>
  );
}
