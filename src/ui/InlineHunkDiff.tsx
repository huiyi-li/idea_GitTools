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

function parseHunk(raw: string): { header: string; lines: ParsedHunkLine[] } {
  const split = raw.split('\n');
  const header = split[0] ?? '';
  const match = header.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
  let oldLn = match ? Number(match[1]) : 1;
  let newLn = match ? Number(match[2]) : 1;
  const body = split.slice(1);
  if (body.length && body[body.length - 1] === '') body.pop();
  const parsed: ParsedHunkLine[] = body.map((line, i) => {
    const idx = i + 1;
    if (line.startsWith('-') && !line.startsWith('---')) {
      return {
        index: idx,
        kind: 'delete',
        oldLine: oldLn++,
        text: line.slice(1),
        selectable: true,
      };
    }
    if (line.startsWith('+') && !line.startsWith('+++')) {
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
  // Pair adjacent delete & insert runs for word-level diff highlights
  let i = 0;
  while (i < parsed.length) {
    if (parsed[i].kind === 'delete') {
      const delStart = i;
      while (i < parsed.length && parsed[i].kind === 'delete') i++;
      const insStart = i;
      while (i < parsed.length && parsed[i].kind === 'insert') i++;
      const delCount = insStart - delStart;
      const insCount = i - insStart;
      const pairs = Math.min(delCount, insCount);
      for (let k = 0; k < pairs; k++) {
        parsed[delStart + k].pairText = parsed[insStart + k].text;
        parsed[insStart + k].pairText = parsed[delStart + k].text;
      }
    } else {
      i++;
    }
  }
  return { header, lines: parsed };
}

export function renderHighlightedText(text: string, pairText: string | undefined, kind: 'delete' | 'insert' | 'context' | 'meta') {
  if (!text) return ' ';
  if ((kind !== 'delete' && kind !== 'insert') || pairText === undefined || pairText === text || text.length > 1000 || pairText.length > 1000) {
    return text;
  }
  const spans = cachedWordDiffSpans(text, pairText);
  if (!spans.length) return text;
  const cls = kind === 'delete' ? 'word-removed' : 'word-added';
  const nodes: preact.ComponentChildren[] = [];
  let cursor = 0;
  for (const [from, to] of spans) {
    if (from > cursor) nodes.push(text.slice(cursor, from));
    nodes.push(<mark class={cls}>{text.slice(from, to)}</mark>);
    cursor = to;
  }
  if (cursor < text.length) nodes.push(text.slice(cursor));
  return nodes;
}

export function InlineHunkDiff({
  root,
  path,
  area,
  version,
  findQuery,
  findCaseSensitive,
  onMutated,
}: {
  root: string;
  path: string;
  area: 'staged' | 'unstaged';
  version: number;
  findQuery?: string;
  findCaseSensitive?: boolean;
  onMutated?: () => void;
}) {
  const [preview, setPreview] = useState<HunkPreview | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [confirmDiscard, setConfirmDiscard] = useState<number | null>(null);
  const [confirmDiscardLines, setConfirmDiscardLines] = useState<number | null>(null);
  const [selected, setSelected] = useState<Record<number, number[]>>({});
  const loadGen = useRef(0);

  async function load() {
    const gen = ++loadGen.current;
    setLoading(true);
    try {
      const next = await call<HunkPreview>('preview_hunks', { root, path, area });
      if (gen !== loadGen.current) return;
      setPreview(next);
      setError('');
      setSelected({});
      setConfirmDiscard(null);
      setConfirmDiscardLines(null);
    } catch (e) {
      if (gen === loadGen.current) {
        setPreview(null);
        setError(String(e));
      }
    } finally {
      if (gen === loadGen.current) setLoading(false);
    }
  }

  useEffect(() => {
    void load();
    return () => {
      loadGen.current++;
    };
  }, [root, path, area, version]);

  const parsedHunks = useMemo(
    () => (preview?.hunks ?? []).map((h) => parseHunk(h)),
    [preview],
  );

  function toggleLine(hunkIdx: number, lineIdx: number) {
    setSelected((prev) => {
      const cur = prev[hunkIdx] ?? [];
      const next = cur.includes(lineIdx)
        ? cur.filter((x) => x !== lineIdx)
        : [...cur, lineIdx].sort((a, b) => a - b);
      return { ...prev, [hunkIdx]: next };
    });
  }

  async function applyHunk(index: number, discard: boolean) {
    if (!preview || busy) return;
    setBusy(true);
    setError('');
    try {
      await call('apply_hunk', { root, preview, index, discard });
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
    if (!preview || busy) return;
    const lines = selected[hunkIdx] ?? [];
    if (!lines.length) return;
    setBusy(true);
    setError('');
    try {
      await call('apply_hunk_lines', {
        root,
        preview,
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

  const normalizedQuery = findQuery
    ? findCaseSensitive
      ? findQuery
      : findQuery.toLowerCase()
    : '';

  if (loading && !preview) {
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
    <div class="diff-unified inline-hunk-diff" role="region" aria-label="内联分块差异视图">
      {parsedHunks.map((hunk, hunkIdx) => {
        const picked = selected[hunkIdx] ?? [];
        return (
          <div class="inline-hunk-block" key={hunkIdx} data-change-index={hunkIdx}>
            <div class="inline-hunk-header">
              <span class="mono inline-hunk-range">{hunk.header}</span>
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
                        onClick={() => setConfirmDiscardLines(hunkIdx)}
                      >
                        丢弃选中行 ({picked.length})
                      </button>
                    ))}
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
                    onClick={() => setConfirmDiscard(hunkIdx)}
                  >
                    丢弃此块
                  </button>
                ))}
            </div>
            {hunk.lines.map((line) => {
              const checked = picked.includes(line.index);
              const matched =
                normalizedQuery.length > 0 &&
                (findCaseSensitive ? line.text : line.text.toLowerCase()).includes(normalizedQuery);
              return (
                <div
                  key={line.index}
                  class={
                    'diff-unified-row' +
                    (line.kind === 'delete'
                      ? ' is-delete'
                      : line.kind === 'insert'
                        ? ' is-insert'
                        : line.kind === 'meta'
                          ? ' is-meta'
                          : '') +
                    (checked ? ' is-line-selected' : '') +
                    (matched ? ' is-find-match' : '')
                  }
                  onClick={() => {
                    if (line.selectable && !busy) toggleLine(hunkIdx, line.index);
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
                        aria-label={`选择第 ${line.index} 行`}
                        onClick={(e) => e.stopPropagation()}
                        onChange={() => toggleLine(hunkIdx, line.index)}
                      />
                    ) : (
                      ' '
                    )}
                  </span>
                  <span class="diff-unified-code">
                    <span class="inline-hunk-prefix">
                      {line.kind === 'delete' ? '-' : line.kind === 'insert' ? '+' : ' '}
                    </span>
                    {renderHighlightedText(line.text, line.pairText, line.kind)}
                  </span>
                </div>
              );
            })}
          </div>
        );
      })}
    </div>
  );
}
