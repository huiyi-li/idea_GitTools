import type { ComponentChildren, RefObject } from 'preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { call } from '../api';
import { cachedWordDiffSpans } from './diff-highlights';

interface HunkPreview {
  path: string;
  area: string;
  fingerprint: string;
  header: string;
  hunks: string[];
}

interface ParsedHunkLine {
  index: number;
  kind: 'context' | 'delete' | 'insert' | 'meta';
  oldLine?: number;
  newLine?: number;
  text: string;
  selectable: boolean;
  pairText?: string;
}

const LARGE_HUNK_LINE_CAP = 600;

function parseHunk(raw: string): { header: string; lines: ParsedHunkLine[]; selectableCount: number } {
  const split = raw.split('\n');
  const header = split[0] ?? '';
  const match = header.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
  let oldLn = match ? Number(match[1]) : 1;
  let newLn = match ? Number(match[2]) : 1;
  const body = split.slice(1);
  if (body.length && body[body.length - 1] === '') body.pop();
  let selectableCount = 0;
  const parsed: ParsedHunkLine[] = body.map((line, i) => {
    const idx = i + 1;
    if (line.startsWith('-') && !line.startsWith('---')) {
      selectableCount++;
      return {
        index: idx,
        kind: 'delete',
        oldLine: oldLn++,
        text: line.slice(1),
        selectable: true,
      };
    }
    if (line.startsWith('+') && !line.startsWith('+++')) {
      selectableCount++;
      return {
        index: idx,
        kind: 'insert',
        newLine: newLn++,
        text: line.slice(1),
        selectable: true,
      };
    }
    if (line.startsWith('\\')) {
      return { index: idx, kind: 'meta', text: line, selectable: false };
    }
    return {
      index: idx,
      kind: 'context',
      oldLine: oldLn++,
      newLine: newLn++,
      text: line.startsWith(' ') ? line.slice(1) : line,
      selectable: false,
    };
  });
  // Pair adjacent delete & insert runs for word-level diff highlights (bounded to avoid giant hunk stalls)
  let i = 0;
  while (i < parsed.length) {
    if (parsed[i].kind === 'delete') {
      const delStart = i;
      while (i < parsed.length && parsed[i].kind === 'delete') i++;
      const insStart = i;
      while (i < parsed.length && parsed[i].kind === 'insert') i++;
      const delCount = insStart - delStart;
      const insCount = i - insStart;
      if (delCount > 0 && insCount > 0 && delCount <= 60 && insCount <= 60) {
        const pairs = Math.min(delCount, insCount);
        for (let k = 0; k < pairs; k++) {
          parsed[delStart + k].pairText = parsed[insStart + k].text;
          parsed[insStart + k].pairText = parsed[delStart + k].text;
        }
      }
    } else {
      i++;
    }
  }
  return { header, lines: parsed, selectableCount };
}

function renderSegmentWithFind(
  segment: string,
  normalizedQuery: string,
  caseSensitive?: boolean,
): ComponentChildren {
  if (!normalizedQuery || !segment) return segment;
  const hay = caseSensitive ? segment : segment.toLowerCase();
  let first = hay.indexOf(normalizedQuery);
  if (first === -1) return segment;
  const nodes: ComponentChildren[] = [];
  let pos = 0;
  const step = Math.max(1, normalizedQuery.length);
  while (first !== -1) {
    if (first > pos) nodes.push(segment.slice(pos, first));
    nodes.push(<mark class="diff-find-mark">{segment.slice(first, first + normalizedQuery.length)}</mark>);
    pos = first + step;
    first = hay.indexOf(normalizedQuery, pos);
  }
  if (pos < segment.length) nodes.push(segment.slice(pos));
  return nodes;
}

export function renderHighlightedText(
  text: string,
  pairText: string | undefined,
  kind: 'delete' | 'insert' | 'context' | 'meta',
  findQuery?: string,
  findCaseSensitive?: boolean,
) {
  if (!text) return ' ';
  const normalizedQuery = findQuery
    ? findCaseSensitive
      ? findQuery
      : findQuery.toLowerCase()
    : '';
  if (
    (kind !== 'delete' && kind !== 'insert') ||
    pairText === undefined ||
    pairText === text ||
    text.length > 1000 ||
    pairText.length > 1000
  ) {
    return normalizedQuery
      ? renderSegmentWithFind(text, normalizedQuery, findCaseSensitive)
      : text;
  }
  const spans = cachedWordDiffSpans(text, pairText);
  if (!spans.length) {
    return normalizedQuery
      ? renderSegmentWithFind(text, normalizedQuery, findCaseSensitive)
      : text;
  }
  const cls = kind === 'delete' ? 'word-removed' : 'word-added';
  const nodes: ComponentChildren[] = [];
  let cursor = 0;
  for (const [from, to] of spans) {
    if (from > cursor) {
      nodes.push(renderSegmentWithFind(text.slice(cursor, from), normalizedQuery, findCaseSensitive));
    }
    nodes.push(
      <mark class={cls}>
        {renderSegmentWithFind(text.slice(from, to), normalizedQuery, findCaseSensitive)}
      </mark>,
    );
    cursor = to;
  }
  if (cursor < text.length) {
    nodes.push(renderSegmentWithFind(text.slice(cursor), normalizedQuery, findCaseSensitive));
  }
  return nodes;
}

export function InlineHunkDiff({
  root,
  path,
  area,
  version,
  findQuery,
  findCaseSensitive,
  activeFindIndex,
  findJumpNonce,
  onFindCountChange,
  activeChangeIndex,
  onChangeCountChange,
  onOpenFind,
  onNavigateChange,
  containerRef,
  onMutated,
}: {
  root: string;
  path: string;
  area: 'staged' | 'unstaged';
  version: number;
  findQuery?: string;
  findCaseSensitive?: boolean;
  activeFindIndex?: number;
  findJumpNonce?: number;
  onFindCountChange?: (count: number) => void;
  activeChangeIndex?: number;
  onChangeCountChange?: (count: number) => void;
  onOpenFind?: () => void;
  onNavigateChange?: (direction: -1 | 1) => void;
  containerRef?: RefObject<HTMLDivElement>;
  onMutated?: () => void;
}) {
  const targetKey = `${root}\0${path}\0${area}`;
  const prevTargetKeyRef = useRef(targetKey);
  const localRootRef = useRef<HTMLDivElement>(null);
  const rootElRef = containerRef ?? localRootRef;

  const [preview, setPreview] = useState<HunkPreview | null>(null);
  const [previewTargetKey, setPreviewTargetKey] = useState(targetKey);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [confirmDiscard, setConfirmDiscard] = useState<number | null>(null);
  const [confirmDiscardLines, setConfirmDiscardLines] = useState<number | null>(null);
  const [selected, setSelected] = useState<Record<number, number[]>>({});
  const [expandedLargeHunks, setExpandedLargeHunks] = useState<Record<number, boolean>>({});
  const shiftAnchorRef = useRef<{ hunkIdx: number; lineIdx: number; checked: boolean } | null>(null);
  const checkboxClickHandledRef = useRef(false);
  const loadGen = useRef(0);

  if (prevTargetKeyRef.current !== targetKey) {
    prevTargetKeyRef.current = targetKey;
    shiftAnchorRef.current = null;
  }

  const activePreview = previewTargetKey === targetKey ? preview : null;

  async function load(resetPreview = false) {
    const gen = ++loadGen.current;
    const requestedKey = targetKey;
    setLoading(true);
    setConfirmDiscard(null);
    setConfirmDiscardLines(null);
    if (resetPreview) {
      setPreview(null);
      setSelected({});
      setExpandedLargeHunks({});
      setError('');
      shiftAnchorRef.current = null;
    }
    try {
      const next = await call<HunkPreview>('preview_hunks', { root, path, area });
      if (gen !== loadGen.current) return;
      setPreview(next);
      setPreviewTargetKey(requestedKey);
      setError('');
      setSelected({});
      setConfirmDiscard(null);
      setConfirmDiscardLines(null);
      shiftAnchorRef.current = null;
    } catch (e) {
      if (gen === loadGen.current) {
        setPreview(null);
        setPreviewTargetKey(requestedKey);
        setError(String(e));
      }
    } finally {
      if (gen === loadGen.current) setLoading(false);
    }
  }

  const lastLoadedKeyRef = useRef('');
  useEffect(() => {
    const isNewTarget = lastLoadedKeyRef.current !== targetKey;
    lastLoadedKeyRef.current = targetKey;
    void load(isNewTarget);
    return () => {
      loadGen.current++;
    };
  }, [targetKey, version]);

  const parsedHunks = useMemo(
    () => (activePreview?.hunks ?? []).map((h) => parseHunk(h)),
    [activePreview],
  );

  useEffect(() => {
    onChangeCountChange?.(parsedHunks.length);
  }, [parsedHunks.length, onChangeCountChange]);

  const normalizedQuery = findQuery
    ? findCaseSensitive
      ? findQuery
      : findQuery.toLowerCase()
    : '';

  const { findMatchList, findMatchByLineKey } = useMemo(() => {
    const list: { hunkIdx: number; lineIndex: number }[] = [];
    const byKey = new Map<string, number>();
    if (!normalizedQuery) return { findMatchList: list, findMatchByLineKey: byKey };
    for (let hIdx = 0; hIdx < parsedHunks.length; hIdx++) {
      const lines = parsedHunks[hIdx].lines;
      for (let lIdx = 0; lIdx < lines.length; lIdx++) {
        const line = lines[lIdx];
        const hay = findCaseSensitive ? line.text : line.text.toLowerCase();
        if (hay.includes(normalizedQuery)) {
          const matchIdx = list.length;
          list.push({ hunkIdx: hIdx, lineIndex: line.index });
          byKey.set(`${hIdx}:${line.index}`, matchIdx);
        }
      }
    }
    return { findMatchList: list, findMatchByLineKey: byKey };
  }, [parsedHunks, normalizedQuery, findCaseSensitive]);

  useEffect(() => {
    onFindCountChange?.(findMatchList.length);
  }, [findMatchList.length, onFindCountChange]);

  const resolvedActiveFindIdx =
    findMatchList.length > 0 && activeFindIndex !== undefined
      ? ((activeFindIndex % findMatchList.length) + findMatchList.length) % findMatchList.length
      : findMatchList.length > 0
        ? 0
        : -1;

  useEffect(() => {
    if (resolvedActiveFindIdx < 0 || !normalizedQuery) return;
    const activeMatch = findMatchList[resolvedActiveFindIdx];
    if (!activeMatch) return;
    const hunk = parsedHunks[activeMatch.hunkIdx];
    if (
      hunk &&
      hunk.lines.length > LARGE_HUNK_LINE_CAP &&
      activeMatch.lineIndex > LARGE_HUNK_LINE_CAP &&
      !expandedLargeHunks[activeMatch.hunkIdx]
    ) {
      setExpandedLargeHunks((prev) => ({ ...prev, [activeMatch.hunkIdx]: true }));
    }
    const timer = setTimeout(() => {
      const el = rootElRef.current?.querySelector<HTMLElement>(
        `[data-hunk-find-idx="${resolvedActiveFindIdx}"]`,
      );
      if (el && typeof el.scrollIntoView === 'function') {
        el.scrollIntoView({ block: 'center' });
      }
    }, 0);
    return () => clearTimeout(timer);
  }, [resolvedActiveFindIdx, normalizedQuery, findJumpNonce, findMatchList]);

  function selectLine(hunkIdx: number, lineIdx: number, shiftKey = false) {
    const hunk = parsedHunks[hunkIdx];
    if (!hunk) return;
    setConfirmDiscard(null);
    setConfirmDiscardLines(null);
    setSelected((prev) => {
      const cur = prev[hunkIdx] ?? [];
      if (shiftKey) {
        const anchor =
          shiftAnchorRef.current && shiftAnchorRef.current.hunkIdx === hunkIdx
            ? shiftAnchorRef.current
            : cur.length > 0
              ? { hunkIdx, lineIdx: cur[cur.length - 1], checked: true }
              : null;
        if (anchor) {
          const from = Math.min(anchor.lineIdx, lineIdx);
          const to = Math.max(anchor.lineIdx, lineIdx);
          const rangeSelectable = hunk.lines
            .filter((l) => l.selectable && l.index >= from && l.index <= to)
            .map((l) => l.index);
          const nextSet = new Set(cur);
          if (anchor.checked) {
            for (const idx of rangeSelectable) nextSet.add(idx);
          } else {
            for (const idx of rangeSelectable) nextSet.delete(idx);
          }
          return { ...prev, [hunkIdx]: [...nextSet].sort((a, b) => a - b) };
        }
      }
      const nextChecked = !cur.includes(lineIdx);
      shiftAnchorRef.current = { hunkIdx, lineIdx, checked: nextChecked };
      const next = nextChecked
        ? [...cur, lineIdx].sort((a, b) => a - b)
        : cur.filter((x) => x !== lineIdx);
      return { ...prev, [hunkIdx]: next };
    });
  }

  function clearHunkSelection(hunkIdx: number) {
    setConfirmDiscardLines(null);
    if (shiftAnchorRef.current?.hunkIdx === hunkIdx) {
      shiftAnchorRef.current = null;
    }
    setSelected((prev) => {
      if (!prev[hunkIdx]?.length) return prev;
      return { ...prev, [hunkIdx]: [] };
    });
  }

  async function applyHunk(index: number, discard: boolean) {
    if (!activePreview || busy) return;
    setBusy(true);
    setError('');
    try {
      await call('apply_hunk', { root, preview: activePreview, index, discard });
      onMutated?.();
      await load();
    } catch (e) {
      setError(String(e));
      onMutated?.();
    } finally {
      setBusy(false);
    }
  }

  async function applySelectedLines(hunkIdx: number, discard: boolean) {
    if (!activePreview || busy) return;
    const lines = selected[hunkIdx] ?? [];
    if (!lines.length) return;
    setBusy(true);
    setError('');
    try {
      await call('apply_hunk_lines', {
        root,
        preview: activePreview,
        selections: [{ hunk: hunkIdx, lines }],
        discard,
      });
      onMutated?.();
      await load();
    } catch (e) {
      setError(String(e));
      onMutated?.();
    } finally {
      setBusy(false);
    }
  }

  if (loading && !activePreview) {
    return <div class="empty">正在加载分块差异…</div>;
  }
  if (error) {
    return (
      <div class="empty error-text" role="alert">
        {error}
        <button type="button" onClick={() => void load()}>重试</button>
      </div>
    );
  }
  if (!parsedHunks.length) {
    return <div class="empty">当前区域没有可分块操作的文本差异（新文件或整文件变更请使用整文件暂存）</div>;
  }

  const isStaged = area === 'staged';

  return (
    <div
      ref={rootElRef}
      class="diff-unified inline-hunk-diff"
      role="region"
      aria-label="内联分块差异视图"
      tabIndex={0}
      onKeyDown={(event) => {
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
          if (onOpenFind) {
            event.preventDefault();
            onOpenFind();
          }
          return;
        }
        if (event.key === 'F7') {
          if (onNavigateChange) {
            event.preventDefault();
            onNavigateChange(event.shiftKey ? -1 : 1);
          }
          return;
        }
        if (event.key === 'Escape') {
          if (confirmDiscard !== null || confirmDiscardLines !== null) {
            event.preventDefault();
            setConfirmDiscard(null);
            setConfirmDiscardLines(null);
            return;
          }
          const hasAnySelected = Object.values(selected).some((arr) => arr.length > 0);
          if (hasAnySelected) {
            event.preventDefault();
            setSelected({});
            shiftAnchorRef.current = null;
          }
          return;
        }
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          const checkboxes = Array.from(
            rootElRef.current?.querySelectorAll<HTMLInputElement>('.inline-hunk-checkbox:not(:disabled)') ?? [],
          );
          if (!checkboxes.length) return;
          const activeEl = document.activeElement as HTMLInputElement | null;
          const curIdx = activeEl ? checkboxes.indexOf(activeEl) : -1;
          const nextIdx =
            curIdx === -1
              ? event.key === 'ArrowDown'
                ? 0
                : checkboxes.length - 1
              : Math.max(0, Math.min(checkboxes.length - 1, curIdx + (event.key === 'ArrowDown' ? 1 : -1)));
          const targetBox = checkboxes[nextIdx];
          if (targetBox) {
            event.preventDefault();
            targetBox.focus();
            if (event.shiftKey && !busy) {
              const hAttr = Number(targetBox.dataset.hunkIndex);
              const lAttr = Number(targetBox.dataset.lineIndex);
              if (Number.isInteger(hAttr) && Number.isInteger(lAttr)) {
                selectLine(hAttr, lAttr, true);
              }
            }
          }
        }
      }}
    >
      {parsedHunks.map((hunk, hunkIdx) => {
        const picked = selected[hunkIdx] ?? [];
        const pickedSet = new Set(picked);
        const isCapped = hunk.lines.length > LARGE_HUNK_LINE_CAP && !expandedLargeHunks[hunkIdx];
        const visibleLines = isCapped ? hunk.lines.slice(0, LARGE_HUNK_LINE_CAP) : hunk.lines;
        const isActiveHunk = activeChangeIndex !== undefined && activeChangeIndex === hunkIdx;
        return (
          <div
            class={`inline-hunk-block${isActiveHunk ? ' is-active-hunk' : ''}`}
            key={hunkIdx}
            data-change-index={hunkIdx}
          >
            <div class="inline-hunk-header">
              <span class="mono inline-hunk-range">{hunk.header}</span>
              {hunk.selectableCount > 1 && (
                <span class="inline-hunk-hint muted" title="点击增删行，再按住 Shift 点击另一行可快速连选区间">
                  支持 Shift 连选
                </span>
              )}
              <span class="spacer" />
              {picked.length > 0 && (
                <>
                  <button
                    type="button"
                    class="inline-hunk-btn primary-subtle"
                    disabled={busy}
                    onClick={() => void applySelectedLines(hunkIdx, false)}
                  >
                    {isStaged ? `取消暂存选中行 (${picked.length})` : `暂存选中行 (${picked.length})`}
                  </button>
                  {!isStaged &&
                    (confirmDiscardLines === hunkIdx ? (
                      <>
                        <button
                          type="button"
                          class="inline-hunk-btn danger"
                          disabled={busy}
                          onClick={() => void applySelectedLines(hunkIdx, true)}
                        >
                          确认丢弃 {picked.length} 行
                        </button>
                        <button
                          type="button"
                          class="inline-hunk-btn"
                          disabled={busy}
                          onClick={() => setConfirmDiscardLines(null)}
                        >
                          取消
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        class="inline-hunk-btn danger"
                        disabled={busy}
                        onClick={() => {
                          setConfirmDiscard(null);
                          setConfirmDiscardLines(hunkIdx);
                        }}
                      >
                        丢弃选中行 ({picked.length})
                      </button>
                    ))}
                  <button
                    type="button"
                    class="inline-hunk-btn"
                    disabled={busy}
                    title="清空当前块已选行 (Esc)"
                    onClick={() => clearHunkSelection(hunkIdx)}
                  >
                    清空选择
                  </button>
                </>
              )}
              <button
                type="button"
                class="inline-hunk-btn"
                disabled={busy}
                onClick={() => void applyHunk(hunkIdx, false)}
              >
                {isStaged ? '取消暂存此块' : '暂存此块'}
              </button>
              {!isStaged &&
                (confirmDiscard === hunkIdx ? (
                  <>
                    <button
                      type="button"
                      class="inline-hunk-btn danger"
                      disabled={busy}
                      onClick={() => void applyHunk(hunkIdx, true)}
                    >
                      确认丢弃此块
                    </button>
                    <button
                      type="button"
                      class="inline-hunk-btn"
                      disabled={busy}
                      onClick={() => setConfirmDiscard(null)}
                    >
                      取消
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    class="inline-hunk-btn danger"
                    disabled={busy}
                    onClick={() => {
                      setConfirmDiscardLines(null);
                      setConfirmDiscard(hunkIdx);
                    }}
                  >
                    丢弃此块
                  </button>
                ))}
            </div>
            {visibleLines.map((line) => {
              const checked = pickedSet.has(line.index);
              const findMatchIdx = findMatchByLineKey.get(`${hunkIdx}:${line.index}`);
              const matched = findMatchIdx !== undefined;
              const isCurrentFindMatch = matched && findMatchIdx === resolvedActiveFindIdx;
              return (
                <div
                  key={line.index}
                  class={
                    'diff-unified-row' +
                    (line.selectable ? ' is-selectable' : '') +
                    (line.kind === 'delete'
                      ? ' is-delete'
                      : line.kind === 'insert'
                        ? ' is-insert'
                        : line.kind === 'meta'
                          ? ' is-meta'
                          : '') +
                    (checked ? ' is-line-selected' : '') +
                    (matched ? ' is-find-match' : '') +
                    (isCurrentFindMatch ? ' is-find-match-active' : '')
                  }
                  data-hunk-line={line.index}
                  data-hunk-find-idx={findMatchIdx}
                  onMouseDown={(e) => {
                    if (e.shiftKey && line.selectable) e.preventDefault();
                  }}
                  onClick={(e) => {
                    if (line.selectable && !busy) selectLine(hunkIdx, line.index, e.shiftKey);
                  }}
                >
                  <span class="diff-unified-ln">{line.oldLine ?? ''}</span>
                  <span class="diff-unified-ln">{line.newLine ?? ''}</span>
                  <span class="diff-unified-sign">
                    {line.selectable ? (
                      <input
                        type="checkbox"
                        class="inline-hunk-checkbox"
                        checked={checked}
                        disabled={busy}
                        data-hunk-index={hunkIdx}
                        data-line-index={line.index}
                        aria-label={`选择第 ${line.index} 行`}
                        onClick={(e) => {
                          e.stopPropagation();
                          checkboxClickHandledRef.current = true;
                          queueMicrotask(() => {
                            checkboxClickHandledRef.current = false;
                          });
                          if (!busy) selectLine(hunkIdx, line.index, e.shiftKey);
                        }}
                        onChange={() => {
                          if (checkboxClickHandledRef.current) {
                            checkboxClickHandledRef.current = false;
                            return;
                          }
                          if (!busy) selectLine(hunkIdx, line.index, false);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && picked.length > 0 && !busy) {
                            e.preventDefault();
                            void applySelectedLines(hunkIdx, false);
                          }
                        }}
                      />
                    ) : (
                      ' '
                    )}
                  </span>
                  <span class="diff-unified-code">
                    <span class="inline-hunk-prefix">
                      {line.kind === 'delete' ? '-' : line.kind === 'insert' ? '+' : ' '}
                    </span>
                    {renderHighlightedText(
                      line.text,
                      line.pairText,
                      line.kind,
                      findQuery,
                      findCaseSensitive,
                    )}
                  </span>
                </div>
              );
            })}
            {isCapped && (
              <button
                type="button"
                class="diff-unified-fold"
                onClick={() => setExpandedLargeHunks((prev) => ({ ...prev, [hunkIdx]: true }))}
              >
                ⋯ 展开此块剩余 {hunk.lines.length - LARGE_HUNK_LINE_CAP} 行 ⋯
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}
