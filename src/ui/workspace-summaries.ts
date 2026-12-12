import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { call, staged, type Status } from '../api';
import type { RepositoryTab } from '../state/repositoryTabs';
import type { WorkspaceRepositorySummary } from '../RepositoryWorkspace';

function fromStatus(status: Status): WorkspaceRepositorySummary {
  const unique = (predicate: (change: Status['changes'][number]) => boolean) => new Set(status.changes.filter(predicate).map(change => change.path)).size;
  return { branch: status.repository.branch, changedFiles: unique(() => true), stagedFiles: unique(staged), conflicts: unique(change => change.conflict) };
}

export function useRepositoryTabSummaries(tabs: RepositoryTab[], status: Status | null) {
  const [summaries, setSummaries] = useState<Record<string, WorkspaceRepositorySummary>>({});
  const activeRoot = useRef(status?.repository.root ?? '');
  activeRoot.current = status?.repository.root ?? '';
  const roots = useMemo(() => tabs.map(tab => tab.root), [tabs]);
  const key = useMemo(() => JSON.stringify(roots), [roots]);
  useEffect(() => {
    let disposed = false;
    let running = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    setSummaries(previous => {
      const next: Record<string, WorkspaceRepositorySummary> = {};
      let changed = Object.keys(previous).length !== roots.filter(r => previous[r]).length;
      for (const root of roots) {
        if (previous[root]) next[root] = previous[root];
      }
      return changed ? next : previous;
    });
    const schedule = () => { if (!disposed && roots.length) timer = setTimeout(() => void refresh(), 20000); };
    async function refresh() {
      if (disposed || running || !roots.length) return;
      if (timer) clearTimeout(timer);
      if (document.visibilityState === 'hidden') { schedule(); return; }
      const targets = roots.filter(root => root !== activeRoot.current);
      if (!targets.length) { schedule(); return; }
      running = true;
      const updates: Record<string, WorkspaceRepositorySummary> = {};
      let cursor = 0;
      const read = async () => {
        while (!disposed && cursor < targets.length) {
          const root = targets[cursor++];
          if (root === activeRoot.current) continue;
          try {
            const result = await call<WorkspaceRepositorySummary & { root: string }>('workspace_repository_summary', { root });
            if (result.root !== root) throw Error('仓库路径已改变，请重新扫描');
            if (!disposed && root !== activeRoot.current) {
              updates[root] = { ...result, loading: false, error: undefined };
            }
          } catch (error) {
            if (!disposed && root !== activeRoot.current) {
              updates[root] = { branch: null, changedFiles: 0, stagedFiles: 0, conflicts: 0, loading: false, error: String(error) };
            }
          }
        }
      };
      await Promise.all([read(), read()]);
      if (!disposed && Object.keys(updates).length > 0) {
        setSummaries(previous => {
          const next = { ...previous };
          for (const [root, value] of Object.entries(updates)) {
            next[root] = value.error ? { ...(previous[root] ?? value), loading: false, error: value.error } : value;
          }
          return next;
        });
      }
      running = false;
      schedule();
    }
    const resume = () => { if (document.visibilityState !== 'hidden') void refresh(); };
    void refresh();
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('focus', resume);
    return () => {
      disposed = true;
      if (timer) clearTimeout(timer);
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('focus', resume);
    };
  }, [key]);
  const activeSummary = useMemo(() => (status ? fromStatus(status) : null), [status]);
  return useMemo(
    () => (status && activeSummary ? { ...summaries, [status.repository.root]: activeSummary } : summaries),
    [summaries, status, activeSummary],
  );
}
