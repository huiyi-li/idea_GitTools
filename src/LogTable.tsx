import { memo } from 'preact/compat';
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { GraphLayout, graphColor, visualizeRow } from './git/graph';
import type { GraphRow } from './shared/types';
import type { Commit } from './api';

const date = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' });
const ROW_HEIGHT = 26;
const HEADER_HEIGHT = 25;
const OVERSCAN = 8;

const Graph = memo(function Graph({
  row,
  width,
  head,
  onJump,
}: {
  row: GraphRow;
  width: number;
  head: boolean;
  onJump?: (hash: string) => void;
}) {
  const x = (lane: number) => 12 + lane * 12;
  const y = (position: number) => position * 13;
  const cx = x(row.lane);
  const nodeColor = graphColor(row.color, 0.55, 0.85);
  return (
    <svg width={width} height="26" class="commit-graph" aria-hidden="true">
      {row.edges.map((edge, i) => {
        const x1 = x(edge.fromLane);
        const y1 = y(edge.fromY);
        const x2 = x(edge.toLane);
        const y2 = y(edge.toY);
        const color = graphColor(edge.color, 0.55, 0.85);
        return (
          <g
            key={i}
            class={edge.jump ? 'graph-jump-edge' : undefined}
            onClick={
              edge.jump && onJump
                ? (event) => {
                    event.stopPropagation();
                    onJump(edge.jump!);
                  }
                : undefined
            }
          >
            <path
              d={`M ${x1} ${y1} L ${x2} ${y2}`}
              stroke={color}
              fill="none"
              stroke-width="1.6"
              stroke-dasharray={edge.dashed ? '2,2' : undefined}
            />
            {edge.arrow === 'down' && (
              <polygon points={`${x2 - 3},${y2 - 4} ${x2 + 3},${y2 - 4} ${x2},${y2 + 1}`} fill={color} />
            )}
            {edge.arrow === 'up' && (
              <polygon points={`${x1 - 3},${y1 + 4} ${x1 + 3},${y1 + 4} ${x1},${y1 - 1}`} fill={color} />
            )}
          </g>
        );
      })}
      {head ? (
        <>
          <circle cx={cx} cy="13" r="4.5" fill="var(--bg)" stroke={nodeColor} stroke-width="2" />
          <circle cx={cx} cy="13" r="1.8" fill={nodeColor} />
        </>
      ) : (
        <circle cx={cx} cy="13" r="3.5" fill={nodeColor} />
      )}
    </svg>
  );
});

const CommitRow = memo(function CommitRow({
  commit,
  row,
  width,
  selected,
  multiSelected,
  formattedTime,
  onSelect,
  onContextMenu,
  onRefContextMenu,
  onJump,
}: {
  commit: Commit;
  row: GraphRow;
  width: number;
  selected: boolean;
  multiSelected?: boolean;
  formattedTime: string;
  onSelect: (commit: Commit, event?: MouseEvent) => void;
  onContextMenu?: (commit: Commit, x: number, y: number) => void;
  onRefContextMenu?: (refName: string, commit: Commit, x: number, y: number) => void;
  onJump: (hash: string) => void;
}) {
  const isHead = commit.refs.some((ref) => ref === 'HEAD' || ref.startsWith('HEAD -> '));
  return (
    <div
      role="option"
      aria-selected={selected || multiSelected}
      class={`commit-row ${selected ? 'selected' : ''} ${multiSelected ? 'multi-selected' : ''} ${commit.parents.length > 1 ? 'merge-commit' : ''}`}
      onClick={(event) => onSelect(commit, event)}
      onContextMenu={(event) => {
        if (onContextMenu) {
          event.preventDefault();
          onContextMenu(commit, event.clientX, event.clientY);
        }
      }}
    >
      <div class="commit-subject">
        <Graph row={row} width={width} head={isHead} onJump={onJump} />
        <div class="ellipsis">
          {commit.refs.map((ref) => {
            const isRemote = ref.includes('refs/remotes/');
            const isTag = ref.startsWith('tag: ');
            const isHeadRef = ref === 'HEAD' || ref.startsWith('HEAD -> ');
            return (
              <span
                class={`ref-label ${isRemote ? 'remote' : ''} ${isTag ? 'tag' : ''} ${isHeadRef ? 'head' : ''}`}
                key={ref}
                title={`${ref}（右键可执行分支/标签快捷操作）`}
                onContextMenu={(event) => {
                  if (onRefContextMenu) {
                    event.preventDefault();
                    event.stopPropagation();
                    onRefContextMenu(ref, commit, event.clientX, event.clientY);
                  }
                }}
              >
                {ref
                  .replace('HEAD -> ', '')
                  .replace(/^refs\/(heads|remotes|tags)\//, '')
                  .replace('tag: refs/tags/', '')
                  .replace('tag: ', '')}
              </span>
            );
          })}
          <span title={`${commit.subject}\n${commit.hash}`}>{commit.subject}</span>
        </div>
      </div>
      <span class="ellipsis muted" title={`${commit.author} <${commit.email}>`}>
        {commit.author}
      </span>
      <span class="muted">{formattedTime}</span>
      <span class="mono muted commit-short-hash">{commit.hash.slice(0, 8)}</span>
    </div>
  );
});

export const LogTable = memo(function LogTable({
  commits,
  selected,
  selectedHashes,
  scrollToHash,
  onSelect,
  onMultiSelect,
  onContextMenu,
  onRefContextMenu,
}: {
  commits: Commit[];
  selected: string | null;
  selectedHashes?: string[];
  scrollToHash?: { hash: string; nonce: number } | null;
  onSelect: (commit: Commit) => void;
  onMultiSelect?: (hashes: string[]) => void;
  onContextMenu?: (commit: Commit, x: number, y: number) => void;
  onRefContextMenu?: (refName: string, commit: Commit, x: number, y: number) => void;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(720);
  const onSelectRef = useRef(onSelect);
  onSelectRef.current = onSelect;
  const onMultiSelectRef = useRef(onMultiSelect);
  onMultiSelectRef.current = onMultiSelect;
  const onContextMenuRef = useRef(onContextMenu);
  onContextMenuRef.current = onContextMenu;
  const onRefContextMenuRef = useRef(onRefContextMenu);
  onRefContextMenuRef.current = onRefContextMenu;
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  const selectedHashesRef = useRef(selectedHashes ?? []);
  selectedHashesRef.current = selectedHashes ?? [];

  const { rows, width, formattedTimes, indexByHash, childByParent } = useMemo(() => {
    const graph = new GraphLayout();
    const raw = commits.map((commit) => graph.add(commit.hash, commit.parents));
    const computedRows = raw.map((row, index) => visualizeRow(row, index, graph.segments, false));
    let maxW = 32;
    for (const row of computedRows) {
      const candidate = row.width * 12 + 20;
      if (candidate > maxW) maxW = candidate;
    }
    const times = commits.map((commit) => date.format(commit.time * 1000));
    const indexMap = new Map<string, number>();
    const childMap = new Map<string, Commit>();
    for (let i = 0; i < commits.length; i++) {
      const commit = commits[i];
      indexMap.set(commit.hash, i);
      for (const parent of commit.parents) {
        if (!childMap.has(parent)) childMap.set(parent, commit);
      }
    }
    return {
      rows: computedRows,
      width: Math.min(160, maxW),
      formattedTimes: times,
      indexByHash: indexMap,
      childByParent: childMap,
    };
  }, [commits]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const measure = () => {
      if (el.clientHeight > 0) setViewportHeight(el.clientHeight);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const rafRef = useRef(0);
  useEffect(() => () => { if (rafRef.current) cancelAnimationFrame(rafRef.current); }, []);
  const handleScroll = useCallback(() => {
    if (rafRef.current) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = 0;
      const el = containerRef.current;
      if (el) setScrollTop(el.scrollTop);
    });
  }, []);

  const ensureIndexVisible = useCallback((targetIndex: number) => {
    const el = containerRef.current;
    if (!el) return;
    const rowTop = targetIndex * ROW_HEIGHT;
    const rowBottom = rowTop + ROW_HEIGHT;
    const visibleTop = el.scrollTop;
    const visibleBottom = visibleTop + Math.max(0, el.clientHeight - HEADER_HEIGHT);
    if (rowTop < visibleTop) {
      el.scrollTop = rowTop;
    } else if (rowBottom > visibleBottom) {
      el.scrollTop = Math.max(0, rowBottom - Math.max(ROW_HEIGHT, el.clientHeight - HEADER_HEIGHT));
    }
  }, []);

  const handleSelect = useCallback(
    (commit: Commit, event?: MouseEvent) => {
      if (onMultiSelectRef.current && event && (event.ctrlKey || event.metaKey)) {
        const current = new Set(selectedHashesRef.current);
        if (current.size === 0 && selectedRef.current) current.add(selectedRef.current);
        if (current.has(commit.hash)) current.delete(commit.hash);
        else current.add(commit.hash);
        onMultiSelectRef.current([...current]);
        onSelectRef.current(commit);
        return;
      }
      if (onMultiSelectRef.current && event && event.shiftKey && selectedRef.current) {
        const anchorIdx = indexByHash.get(selectedRef.current);
        const targetIdx = indexByHash.get(commit.hash);
        if (anchorIdx !== undefined && targetIdx !== undefined) {
          const from = Math.min(anchorIdx, targetIdx);
          const to = Math.max(anchorIdx, targetIdx);
          onMultiSelectRef.current(commits.slice(from, to + 1).map((c) => c.hash));
          onSelectRef.current(commit);
          return;
        }
      }
      if (selectedHashesRef.current.length) onMultiSelectRef.current?.([]);
      onSelectRef.current(commit);
    },
    [commits, indexByHash],
  );

  const handleContextMenu = useCallback((commit: Commit, x: number, y: number) => {
    onContextMenuRef.current?.(commit, x, y);
  }, []);

  const handleRefContextMenu = useCallback(
    (refName: string, commit: Commit, x: number, y: number) => {
      onRefContextMenuRef.current?.(refName, commit, x, y);
    },
    [],
  );

  useEffect(() => {
    if (!scrollToHash) return;
    const idx = indexByHash.get(scrollToHash.hash);
    if (idx !== undefined) {
      ensureIndexVisible(idx);
    }
  }, [scrollToHash, indexByHash, ensureIndexVisible]);

  const handleJump = useCallback(
    (hash: string) => {
      const idx = indexByHash.get(hash);
      if (idx !== undefined) {
        ensureIndexVisible(idx);
        onSelectRef.current(commits[idx]);
      }
    },
    [commits, indexByHash, ensureIndexVisible],
  );

  const selectIndex = (targetIndex: number) => {
    const clamped = Math.max(0, Math.min(commits.length - 1, targetIndex));
    const commit = commits[clamped];
    if (commit) {
      ensureIndexVisible(clamped);
      onSelectRef.current(commit);
    }
  };
  const selectOffset = (offset: number) => {
    const index = selected ? (indexByHash.get(selected) ?? -1) : -1;
    selectIndex((index < 0 ? 0 : index) + offset);
  };

  const effectiveScroll = Math.max(0, scrollTop - HEADER_HEIGHT);
  const startIndex = Math.max(0, Math.floor(effectiveScroll / ROW_HEIGHT) - OVERSCAN);
  const visibleCount = Math.ceil(viewportHeight / ROW_HEIGHT) + OVERSCAN * 2;
  const endIndex = Math.min(commits.length, startIndex + visibleCount);
  const topSpacer = startIndex * ROW_HEIGHT;
  const bottomSpacer = Math.max(0, (commits.length - endIndex) * ROW_HEIGHT);

  return (
    <div
      ref={containerRef}
      class="log-table"
      role="listbox"
      aria-label="提交历史"
      tabIndex={0}
      onScroll={handleScroll}
      onKeyDown={(event) => {
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault();
          selectOffset(event.key === 'ArrowDown' ? 1 : -1);
        } else if (event.key === 'PageDown' || event.key === 'PageUp') {
          event.preventDefault();
          selectOffset(event.key === 'PageDown' ? 15 : -15);
        } else if (event.key === 'Home') {
          event.preventDefault();
          selectIndex(0);
        } else if (event.key === 'End') {
          event.preventDefault();
          selectIndex(commits.length - 1);
        } else if (event.key === 'ArrowRight') {
          const idx = selected ? indexByHash.get(selected) : undefined;
          const parentHash = idx !== undefined ? commits[idx].parents[0] : undefined;
          const parentIdx = parentHash ? indexByHash.get(parentHash) : undefined;
          if (parentIdx !== undefined) {
            event.preventDefault();
            ensureIndexVisible(parentIdx);
            onSelectRef.current(commits[parentIdx]);
          }
        } else if (event.key === 'ArrowLeft') {
          const child = selected ? childByParent.get(selected) : undefined;
          if (child) {
            event.preventDefault();
            const childIdx = indexByHash.get(child.hash);
            if (childIdx !== undefined) ensureIndexVisible(childIdx);
            onSelectRef.current(child);
          }
        }
      }}
    >
      <div class="log-columns">
        <span>提交</span>
        <span>作者</span>
        <span>时间</span>
        <span>Hash</span>
      </div>
      {topSpacer > 0 && <div style={{ height: `${topSpacer}px` }} aria-hidden="true" />}
      {commits.slice(startIndex, endIndex).map((commit, offset) => {
        const i = startIndex + offset;
        const isMulti = selectedHashes?.includes(commit.hash) ?? false;
        return (
          <CommitRow
            key={commit.hash}
            commit={commit}
            row={rows[i]}
            width={width}
            selected={selected === commit.hash}
            multiSelected={isMulti}
            formattedTime={formattedTimes[i]}
            onSelect={handleSelect}
            onContextMenu={onContextMenu ? handleContextMenu : undefined}
            onRefContextMenu={onRefContextMenu ? handleRefContextMenu : undefined}
            onJump={handleJump}
          />
        );
      })}
      {bottomSpacer > 0 && <div style={{ height: `${bottomSpacer}px` }} aria-hidden="true" />}
      {!commits.length && <div class="empty">没有匹配的提交</div>}
    </div>
  );
});
