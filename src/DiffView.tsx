import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { Compartment, EditorState, Text, type Extension } from '@codemirror/state';
import { Decoration, EditorView, WidgetType, keymap, lineNumbers } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import { LanguageDescription } from '@codemirror/language';
import { languages } from '@codemirror/language-data';
import { call, readSaved, save, type BlameLine, type DiffTarget, type FileDiff } from './api';
import { MergeAnalysis } from './merge/analysis-client';
import type { PreparedDiff } from './merge/analysis';
import { syntaxTheme } from './merge/theme';
import { buildChanges } from './shared/intellijDiff';
import { ToolButton } from './ui/controls';
import { EncodingSelect } from './ui/encoding-selector';
import { useMinimapPreference } from './ui/editor-preferences';
import { getSetting, useSetting } from './state/settings';
import { codeMinimap, minimapRanges, setMinimapRanges, type MinimapRange } from './ui/minimap';
import {
  diffLineHighlights,
  jumpToEditorLine,
  previewCursorSupport,
  type CursorPositionInfo,
} from './ui/diff-highlights';
import { ImageDiffView } from './ui/ImageDiffView';
import { InlineHunkDiff, renderHighlightedText } from './ui/InlineHunkDiff';

class BlameWidget extends WidgetType {
  constructor(private readonly line: BlameLine) { super(); }
  eq(other: BlameWidget) {
    return (
      this.line.hash === other.line.hash &&
      this.line.line === other.line.line &&
      this.line.author === other.line.author &&
      this.line.time === other.line.time &&
      this.line.summary === other.line.summary
    );
  }
  toDOM() {
    const element = document.createElement('span');
    element.className = 'cm-inline-blame';
    element.textContent = `${this.line.author} · ${new Date(this.line.time * 1000).toLocaleDateString('zh-CN')} · ${this.line.summary}`;
    element.title = `${this.line.hash} · ${this.line.path}`;
    return element;
  }
  ignoreEvent() { return true; }
}

function buildBlameDecorations(doc: Text, lines: BlameLine[]) {
  return Decoration.set(
    lines.flatMap((line) => {
      const number = line.line;
      if (number < 1 || number > doc.lines) return [];
      if (doc.line(number).text.replace(/\r$/, '') !== line.text) return [];
      return [Decoration.widget({ widget: new BlameWidget(line), side: 1 }).range(doc.line(number).to)] as const;
    }),
    true,
  );
}

function normalizeWhitespaceLine(line: string): string {
  return line.replace(/[ \t]+/g, ' ').trim();
}

interface UnifiedRow {
  kind: 'context' | 'delete' | 'insert';
  oldLine?: number;
  newLine?: number;
  text: string;
  pairText?: string;
  changeIndex?: number;
}

type UnifiedDisplayItem =
  | { type: 'row'; row: UnifiedRow; rowIndex: number }
  | { type: 'fold'; id: string; count: number; startIdx: number; endIdx: number };

const UNIFIED_VIRTUAL_THRESHOLD = 600;
const UNIFIED_ROW_HEIGHT = 20;
const UNIFIED_OVERSCAN = 40;

function buildUnifiedRows(
  beforeLines: string[],
  afterLines: string[],
  changes: PreparedDiff['changes'],
  large?: boolean,
): UnifiedRow[] {
  const rows: UnifiedRow[] = [];
  let line0 = 0;
  let line1 = 0;
  for (let idx = 0; idx < changes.length; idx++) {
    const change = changes[idx];
    while (line0 < change.line0 && line1 < change.line1) {
      rows.push({
        kind: 'context',
        oldLine: line0 + 1,
        newLine: line1 + 1,
        text: afterLines[line1] ?? beforeLines[line0] ?? '',
      });
      line0++;
      line1++;
    }
    const pairCount =
      !large && change.deleted > 0 && change.inserted > 0 && change.deleted <= 40 && change.inserted <= 40
        ? Math.min(change.deleted, change.inserted)
        : 0;
    let marked = false;
    for (let i = 0; i < change.deleted; i++) {
      rows.push({
        kind: 'delete',
        oldLine: change.line0 + i + 1,
        text: beforeLines[change.line0 + i] ?? '',
        pairText: i < pairCount ? (afterLines[change.line1 + i] ?? '') : undefined,
        changeIndex: !marked ? idx : undefined,
      });
      marked = true;
    }
    for (let i = 0; i < change.inserted; i++) {
      rows.push({
        kind: 'insert',
        newLine: change.line1 + i + 1,
        text: afterLines[change.line1 + i] ?? '',
        pairText: i < pairCount ? (beforeLines[change.line0 + i] ?? '') : undefined,
        changeIndex: !marked ? idx : undefined,
      });
      marked = true;
    }
    line0 = change.line0 + change.deleted;
    line1 = change.line1 + change.inserted;
  }
  while (line0 < beforeLines.length && line1 < afterLines.length) {
    rows.push({
      kind: 'context',
      oldLine: line0 + 1,
      newLine: line1 + 1,
      text: afterLines[line1] ?? beforeLines[line0] ?? '',
    });
    line0++;
    line1++;
  }
  while (line0 < beforeLines.length) {
    rows.push({ kind: 'delete', oldLine: line0 + 1, text: beforeLines[line0] ?? '' });
    line0++;
  }
  while (line1 < afterLines.length) {
    rows.push({ kind: 'insert', newLine: line1 + 1, text: afterLines[line1] ?? '' });
    line1++;
  }
  return rows;
}

function foldUnifiedRows(
  rows: UnifiedRow[],
  foldEnabled: boolean,
  expanded: Set<string>,
): UnifiedDisplayItem[] {
  if (!foldEnabled || rows.length < 12) {
    return rows.map((row, rowIndex) => ({ type: 'row', row, rowIndex }));
  }
  const CONTEXT = 3;
  const keep = new Uint8Array(rows.length);
  let hasChange = false;
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].kind !== 'context') {
      hasChange = true;
      const from = Math.max(0, i - CONTEXT);
      const to = Math.min(rows.length - 1, i + CONTEXT);
      for (let j = from; j <= to; j++) keep[j] = 1;
    }
  }
  if (!hasChange) {
    return rows.map((row, rowIndex) => ({ type: 'row', row, rowIndex }));
  }
  const items: UnifiedDisplayItem[] = [];
  let i = 0;
  while (i < rows.length) {
    if (keep[i]) {
      items.push({ type: 'row', row: rows[i], rowIndex: i });
      i++;
      continue;
    }
    const start = i;
    while (i < rows.length && !keep[i]) i++;
    const count = i - start;
    const id = `${start}-${i}`;
    if (count <= 3 || expanded.has(id)) {
      for (let j = start; j < i; j++) {
        items.push({ type: 'row', row: rows[j], rowIndex: j });
      }
    } else {
      items.push({ type: 'fold', id, count, startIdx: start, endIdx: i });
    }
  }
  return items;
}

function buildRanges(
  side: 'before' | 'after',
  changes: PreparedDiff['changes'],
  beforeLines: string[],
  afterLines: string[],
  large?: boolean,
): MinimapRange[] {
  return changes.map((change) => {
    const modified =
      !large &&
      change.deleted > 0 &&
      change.inserted > 0 &&
      change.deleted <= 40 &&
      change.inserted <= 40;
    return {
      from: side === 'before' ? change.line0 : change.line1,
      to: side === 'before' ? change.line0 + change.deleted : change.line1 + change.inserted,
      kind: side === 'before' ? 'deleted' : 'inserted',
      pairLines: modified
        ? side === 'before'
          ? afterLines.slice(change.line1, change.line1 + change.inserted)
          : beforeLines.slice(change.line0, change.line0 + change.deleted)
        : undefined,
    };
  });
}

export function DiffEditors({
  data,
  path,
  labels,
  onLineSelect,
  blame,
  showBlame,
  onToggleBlame,
  canEdit,
  onSave,
  onDirtyChange,
  hunkContext,
}: {
  data: PreparedDiff;
  path?: string;
  labels?: [string, string];
  onLineSelect?: (line: number, side: 'LEFT' | 'RIGHT') => void;
  blame?: BlameLine[];
  showBlame?: boolean;
  onToggleBlame?: (enabled: boolean) => void;
  canEdit?: boolean;
  onSave?: (content: string) => Promise<boolean>;
  onDirtyChange?: (dirty: boolean) => void;
  hunkContext?: { root: string; path: string; area: 'staged' | 'unstaged'; version: number; onMutated?: () => void };
}) {
  const selection = useRef(onLineSelect);
  const inlineBlame = showBlame === true;
  selection.current = onLineSelect;
  const left = useRef<HTMLDivElement>(null);
  const right = useRef<HTMLDivElement>(null);
  const unifiedRef = useRef<HTMLDivElement>(null);
  const findInputRef = useRef<HTMLInputElement>(null);
  const [sync, setSync] = useSetting('diffSyncScroll');
  const [ignoreWhitespace, setIgnoreWhitespace] = useSetting('diffIgnoreWhitespace');
  const [foldContext, setFoldContext] = useSetting('diffFoldContext');
  const [viewMode, setViewMode] = useSetting('diffViewMode');
  const [inlineHunks, setInlineHunks] = useState(false);
  const [expandedFolds, setExpandedFolds] = useState<Set<string>>(() => new Set());
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState('');
  const [findCaseSensitive, setFindCaseSensitive] = useState(false);
  const [findIndex, setFindIndex] = useState(0);
  const [minimap, setMinimap] = useMinimapPreference();
  const [editing, setEditing] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [cursorInfo, setCursorInfo] = useState<CursorPositionInfo>({
    line: 1,
    col: 1,
    selectedChars: 0,
    selectedLines: 0,
    pos: 0,
  });
  const [jumpLineInput, setJumpLineInput] = useState('1');
  const [inlineFindCount, setInlineFindCount] = useState(0);
  const [inlineHunkCount, setInlineHunkCount] = useState(0);
  const [findJumpNonce, setFindJumpNonce] = useState(0);
  const [unifiedScrollRow, setUnifiedScrollRow] = useState(0);
  const [unifiedViewportHeight, setUnifiedViewportHeight] = useState(720);
  const unifiedRafRef = useRef(0);
  useEffect(
    () => () => {
      if (unifiedRafRef.current) cancelAnimationFrame(unifiedRafRef.current);
    },
    [],
  );
  const needLineArrays = viewMode === 'unified' || ignoreWhitespace || !data.large;
  const beforeLinesMemo = useMemo(
    () => (needLineArrays ? data.before.split('\n') : []),
    [data.before, needLineArrays],
  );
  const afterLinesMemo = useMemo(
    () => (needLineArrays ? data.after.split('\n') : []),
    [data.after, needLineArrays],
  );
  const effectiveChanges = useMemo(() => {
    if (!ignoreWhitespace) return data.changes;
    if (data.large) {
      return data.changes.filter((change) => {
        const beforeNorm = beforeLinesMemo
          .slice(change.line0, change.line0 + change.deleted)
          .map(normalizeWhitespaceLine)
          .join('\n');
        const afterNorm = afterLinesMemo
          .slice(change.line1, change.line1 + change.inserted)
          .map(normalizeWhitespaceLine)
          .join('\n');
        return beforeNorm !== afterNorm;
      });
    }
    return buildChanges(
      beforeLinesMemo.map(normalizeWhitespaceLine),
      afterLinesMemo.map(normalizeWhitespaceLine),
    );
  }, [data.changes, data.large, beforeLinesMemo, afterLinesMemo, ignoreWhitespace]);
  const showInlineHunks = Boolean(viewMode === 'unified' && hunkContext && inlineHunks);
  const unifiedRows = useMemo(
    () =>
      viewMode === 'unified' && !showInlineHunks
        ? buildUnifiedRows(beforeLinesMemo, afterLinesMemo, effectiveChanges, data.large)
        : [],
    [viewMode, showInlineHunks, beforeLinesMemo, afterLinesMemo, effectiveChanges, data.large],
  );
  const unifiedDisplay = useMemo(
    () => foldUnifiedRows(unifiedRows, foldContext, expandedFolds),
    [unifiedRows, foldContext, expandedFolds],
  );
  const findMatches = useMemo(() => {
    if (!findOpen || !findQuery || showInlineHunks) {
      return [] as { pane: 'left' | 'right' | 'unified'; from: number; to: number; rowIndex?: number }[];
    }
    const needle = findCaseSensitive ? findQuery : findQuery.toLowerCase();
    if (!needle) return [];
    const results: { pane: 'left' | 'right' | 'unified'; from: number; to: number; rowIndex?: number }[] = [];
    if (viewMode === 'unified') {
      for (let i = 0; i < unifiedRows.length && results.length < 2000; i++) {
        const hay = findCaseSensitive ? unifiedRows[i].text : unifiedRows[i].text.toLowerCase();
        if (hay.includes(needle)) {
          results.push({ pane: 'unified', from: 0, to: 0, rowIndex: i });
        }
      }
      return results;
    }
    const scanText = (pane: 'left' | 'right', text: string) => {
      const hay = findCaseSensitive ? text : text.toLowerCase();
      let pos = 0;
      while (results.length < 2000) {
        const found = hay.indexOf(needle, pos);
        if (found === -1) break;
        results.push({ pane, from: found, to: found + needle.length });
        pos = found + Math.max(1, needle.length);
      }
    };
    scanText('right', data.after);
    if (!results.length) scanText('left', data.before);
    return results;
  }, [findOpen, findQuery, findCaseSensitive, viewMode, showInlineHunks, unifiedRows, data.after, data.before]);

  const unifiedFindRowSet = useMemo(() => {
    const set = new Set<number>();
    if (viewMode === 'unified' && !showInlineHunks) {
      for (const m of findMatches) {
        if (m.rowIndex !== undefined) set.add(m.rowIndex);
      }
    }
    return set;
  }, [findMatches, viewMode, showInlineHunks]);

  useEffect(() => {
    if (viewMode !== 'unified' || showInlineHunks) return;
    const el = unifiedRef.current;
    if (!el) return;
    const measure = () => {
      if (el.clientHeight > 0) setUnifiedViewportHeight(el.clientHeight);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [viewMode, showInlineHunks]);

  function scrollUnifiedToDisplayIndex(dispIdx: number, totalCount: number, selector: string) {
    if (dispIdx >= 0 && unifiedRef.current && totalCount > UNIFIED_VIRTUAL_THRESHOLD) {
      const targetTop = Math.max(
        0,
        dispIdx * UNIFIED_ROW_HEIGHT - Math.floor(unifiedViewportHeight / 2),
      );
      unifiedRef.current.scrollTop = targetTop;
      setUnifiedScrollRow(Math.floor(targetTop / UNIFIED_ROW_HEIGHT));
    }
    setTimeout(() => {
      const el = unifiedRef.current?.querySelector(selector);
      if (el && 'scrollIntoView' in el) (el as HTMLElement).scrollIntoView({ block: 'center' });
    }, 0);
  }

  function openFindBar() {
    setFindOpen(true);
    setTimeout(() => findInputRef.current?.focus(), 0);
  }

  function jumpToFindMatch(nextIdx: number) {
    if (showInlineHunks) {
      if (!inlineFindCount) return;
      const wrapped = ((nextIdx % inlineFindCount) + inlineFindCount) % inlineFindCount;
      setFindIndex(wrapped);
      setFindJumpNonce((n) => n + 1);
      return;
    }
    if (!findMatches.length) return;
    const wrapped = ((nextIdx % findMatches.length) + findMatches.length) % findMatches.length;
    setFindIndex(wrapped);
    const match = findMatches[wrapped];
    if (match.pane === 'unified') {
      let activeDisplay = unifiedDisplay;
      if (foldContext && match.rowIndex !== undefined) {
        for (const item of unifiedDisplay) {
          if (item.type === 'fold' && match.rowIndex >= item.startIdx && match.rowIndex < item.endIdx) {
            const nextExpanded = new Set(expandedFolds).add(item.id);
            setExpandedFolds(nextExpanded);
            activeDisplay = foldUnifiedRows(unifiedRows, foldContext, nextExpanded);
            break;
          }
        }
      }
      const dispIdx = activeDisplay.findIndex(
        (it) => it.type === 'row' && it.rowIndex === match.rowIndex,
      );
      scrollUnifiedToDisplayIndex(
        dispIdx,
        activeDisplay.length,
        `[data-unified-row="${match.rowIndex}"]`,
      );
      return;
    }
    const targetView = match.pane === 'right' ? views.current[1] : views.current[0];
    if (!targetView) return;
    const docLen = targetView.state.doc.length;
    const from = Math.min(match.from, docLen);
    const to = Math.min(match.to, docLen);
    targetView.dispatch({
      selection: { anchor: from, head: to },
      effects: EditorView.scrollIntoView(from, { y: 'center' }),
    });
  }

  useEffect(() => {
    setFindIndex(0);
    if (!findOpen || !findQuery) return;
    if (showInlineHunks) {
      if (inlineFindCount > 0) setFindJumpNonce((n) => n + 1);
    } else if (findMatches.length > 0) {
      jumpToFindMatch(0);
    }
  }, [findQuery, findCaseSensitive, viewMode, showInlineHunks]);

  useEffect(() => {
    setExpandedFolds(new Set());
    setUnifiedScrollRow(0);
    if (unifiedRef.current) unifiedRef.current.scrollTop = 0;
  }, [data]);
  const [currentChange, setCurrentChange] = useState(0);
  const [changeCount, setChangeCount] = useState(effectiveChanges.length);
  const liveChanges = useRef(effectiveChanges);
  const ignoreWhitespaceRef = useRef(ignoreWhitespace);
  ignoreWhitespaceRef.current = ignoreWhitespace;
  const changeIndexRef = useRef(0);
  const draftRef = useRef(data.after);
  const dirtyRef = useRef(false);
  dirtyRef.current = dirty;
  const savingRef = useRef(false);
  savingRef.current = saving;
  const onSaveRef = useRef(onSave);
  onSaveRef.current = onSave;
  const onDirtyRef = useRef(onDirtyChange);
  onDirtyRef.current = onDirtyChange;
  const minimapEnabled = useRef(minimap);
  minimapEnabled.current = minimap;
  const minimapMode = useRef(new Compartment());
  const blameMode = useRef(new Compartment());
  const languageMode = useRef(new Compartment());
  const syntaxMode = useRef(new Compartment());
  const editMode = useRef(new Compartment());
  const languageSupport = useRef<Extension>([]);
  const blameLines = useRef(blame ?? []);
  blameLines.current = inlineBlame && !editing ? (blame ?? []) : [];
  const views = useRef<EditorView[]>([]);

  async function saveEdit() {
    if (!onSaveRef.current || !dirtyRef.current || savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    try {
      const latest = views.current?.[1]?.state.doc.toString() ?? draftRef.current;
      draftRef.current = latest;
      const ok = await onSaveRef.current(latest);
      if (ok) {
        dirtyRef.current = false;
        setDirty(false);
        onDirtyRef.current?.(false);
      }
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  function revertEdit() {
    const rightView = views.current[1];
    if (!rightView || savingRef.current) return;
    rightView.dispatch({
      changes: { from: 0, to: rightView.state.doc.length, insert: data.after },
    });
  }

  function navigateChange(direction: -1 | 1) {
    if (showInlineHunks) {
      if (!inlineHunkCount) return;
      const next = (changeIndexRef.current + direction + inlineHunkCount) % inlineHunkCount;
      changeIndexRef.current = next;
      setCurrentChange(next);
      const targetEl = unifiedRef.current?.querySelector(`[data-change-index="${next}"]`);
      if (targetEl && 'scrollIntoView' in targetEl) {
        (targetEl as HTMLElement).scrollIntoView({ block: 'center' });
      }
      return;
    }
    const list = liveChanges.current;
    if (!list.length) return;
    const next = (changeIndexRef.current + direction + list.length) % list.length;
    changeIndexRef.current = next;
    setCurrentChange(next);
    if (viewMode === 'unified') {
      const dispIdx = unifiedDisplay.findIndex(
        (it) => it.type === 'row' && it.row.changeIndex === next,
      );
      scrollUnifiedToDisplayIndex(dispIdx, unifiedDisplay.length, `[data-change-index="${next}"]`);
      return;
    }
    if (views.current.length < 2) return;
    const change = list[next];
    const [a, b] = views.current;
    const lineA = Math.max(1, Math.min(a.state.doc.lines, change.line0 + 1));
    const lineB = Math.max(1, Math.min(b.state.doc.lines, change.line1 + 1));
    a.dispatch({
      effects: EditorView.scrollIntoView(a.state.doc.line(lineA).from, { y: 'center' }),
    });
    b.dispatch({
      effects: EditorView.scrollIntoView(b.state.doc.line(lineB).from, { y: 'center' }),
    });
  }

  useEffect(() => {
    for (const view of views.current) {
      view.dispatch({ effects: minimapMode.current.reconfigure(minimap && !data.large ? codeMinimap() : []) });
    }
  }, [minimap, data.large]);

  useEffect(() => {
    let active = true;
    languageSupport.current = [];
    if (!path || data.large) {
      for (const view of views.current) {
        view.dispatch({ effects: languageMode.current.reconfigure([]) });
      }
      return;
    }
    const desc = LanguageDescription.matchFilename(languages, path);
    if (!desc) return;
    void desc
      .load()
      .then((support) => {
        if (!active) return;
        languageSupport.current = support;
        for (const view of views.current) {
          view.dispatch({ effects: languageMode.current.reconfigure(data.large ? [] : support) });
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [path, data.large]);

  useEffect(() => {
    if (!canEdit && editing) setEditing(false);
  }, [canEdit, editing]);

  useEffect(() => {
    const rightView = views.current[1];
    if (!rightView) return;
    const allowEdit = Boolean(canEdit && editing);
    const savedSelection = rightView.state.selection;
    rightView.dispatch({
      effects: editMode.current.reconfigure(
        allowEdit
          ? [
              EditorState.readOnly.of(false),
              EditorView.editable.of(true),
              EditorView.contentAttributes.of({
                tabindex: '0',
                'aria-label': '工作区代码编辑器',
                'aria-readonly': 'false',
              }),
              history(),
              keymap.of([
                ...historyKeymap,
                {
                  key: 'Mod-s',
                  run: () => {
                    void saveEdit();
                    return true;
                  },
                },
              ]),
            ]
          : [
              EditorState.readOnly.of(true),
              EditorView.editable.of(false),
              EditorView.contentAttributes.of({
                tabindex: '0',
                'aria-label': '工作区代码预览',
                'aria-readonly': 'true',
              }),
            ],
      ),
    });
    if (allowEdit) {
      if (savedSelection.main.head === 0 && savedSelection.main.empty && liveChanges.current.length > 0) {
        const targetChange =
          liveChanges.current[changeIndexRef.current] ?? liveChanges.current[0];
        const targetLine = Math.max(
          1,
          Math.min(rightView.state.doc.lines, (targetChange?.line1 ?? 0) + 1),
        );
        const linePos = rightView.state.doc.line(targetLine).from;
        rightView.dispatch({
          selection: { anchor: linePos, head: linePos },
          effects: EditorView.scrollIntoView(linePos, { y: 'center' }),
        });
      } else {
        rightView.dispatch({
          selection: savedSelection,
          effects: EditorView.scrollIntoView(savedSelection.main.head),
        });
      }
      rightView.contentDOM.focus({ preventScroll: true });
    }
  }, [canEdit, editing]);

  useEffect(() => {
    const rightView = views.current[1];
    if (!rightView) return;
    const activeLines = inlineBlame && !editing ? (blame ?? []) : [];
    rightView.dispatch({
      effects: blameMode.current.reconfigure(
        activeLines.length ? EditorView.decorations.of(buildBlameDecorations(rightView.state.doc, activeLines)) : [],
      ),
    });
  }, [inlineBlame, blame, editing]);
  const synchronized = useRef(sync);
  synchronized.current = sync;

  useEffect(() => {
    liveChanges.current = effectiveChanges;
    changeIndexRef.current = 0;
    setCurrentChange(0);
    setChangeCount(effectiveChanges.length);
    if (views.current.length === 2) {
      const [a, b] = views.current;
      const currentAfter = data.large ? [] : b.state.doc.toString().split('\n');
      a.dispatch({
        effects: setMinimapRanges.of(
          buildRanges('before', effectiveChanges, beforeLinesMemo, currentAfter, data.large),
        ),
      });
      b.dispatch({
        effects: setMinimapRanges.of(
          buildRanges('after', effectiveChanges, beforeLinesMemo, currentAfter, data.large),
        ),
      });
    }
  }, [effectiveChanges, beforeLinesMemo, data.large]);

  useEffect(() => {
    if (viewMode === 'unified') {
      if (editing && !dirty) setEditing(false);
      return;
    }
    if (!left.current || !right.current) return;
    const beforeLines = data.before.split('\n');
    const afterLines = data.after.split('\n');
    const before = Text.of(beforeLines);
    const after = Text.of(afterLines);
    const changes = liveChanges.current;
    changeIndexRef.current = 0;
    setCurrentChange(0);
    setChangeCount(changes.length);
    draftRef.current = data.after;
    dirtyRef.current = false;
    setDirty(false);
    const dark = document.body.classList.contains('ij-dark');
    const theme = EditorView.theme(
      {
        '&': {
          height: '100%',
          fontSize: 'var(--editor-font-size, 12px)',
          backgroundColor: 'var(--bg-editor)',
          color: 'var(--fg)',
        },
        '.cm-scroller': {
          fontFamily: 'var(--font-mono)',
          lineHeight: 'var(--editor-line-height, 20px)',
          overflow: 'auto',
        },
        '.cm-gutters': {
          backgroundColor: 'var(--bg)',
          color: 'var(--fg-secondary)',
          borderRight: '1px solid var(--border-subtle)',
        },
        '.cm-content': { padding: '8px 0' },
        '.cm-line': { padding: '0 12px' },
        '&.cm-focused': { outline: 'none' },
      },
      { dark },
    );
    const navKeymap = keymap.of([
      {
        key: 'Mod-f',
        run: () => {
          openFindBar();
          return true;
        },
      },
      {
        key: 'F7',
        run: () => {
          navigateChange(1);
          return true;
        },
      },
      {
        key: 'Shift-F7',
        run: () => {
          navigateChange(-1);
          return true;
        },
      },
    ]);
    const extensions = [
      lineNumbers(),
      keymap.of(defaultKeymap),
      navKeymap,
      theme,
      minimapMode.current.of(minimapEnabled.current && !data.large ? codeMinimap() : []),
      languageMode.current.of(data.large ? [] : languageSupport.current),
      syntaxMode.current.of(syntaxTheme(dark)),
      diffLineHighlights,
    ];
    const allowEdit = Boolean(canEdit && editing);
    const a = new EditorView({
      parent: left.current,
      doc: before,
      extensions: [
        ...extensions,
        previewCursorSupport(),
        EditorState.readOnly.of(true),
        EditorView.editable.of(false),
        EditorView.contentAttributes.of({
          tabindex: '0',
          'aria-label': '左侧对比代码预览',
          'aria-readonly': 'true',
        }),
        minimapRanges.init(() => buildRanges('before', changes, beforeLines, afterLines, data.large)),
        EditorView.updateListener.of((update) => {
          if (update.selectionSet) {
            selection.current?.(update.state.doc.lineAt(update.state.selection.main.head).number, 'LEFT');
          }
        }),
      ],
    });
    const b = new EditorView({
      parent: right.current,
      doc: after,
      extensions: [
        ...extensions,
        EditorState.transactionFilter.of((transaction) =>
          transaction.docChanged && savingRef.current ? [] : transaction,
        ),
        previewCursorSupport((info) => {
          setCursorInfo(info);
          setJumpLineInput(String(info.line));
        }),
        editMode.current.of(
          allowEdit
            ? [
                EditorState.readOnly.of(false),
                EditorView.editable.of(true),
                EditorView.contentAttributes.of({
                  tabindex: '0',
                  'aria-label': '工作区代码编辑器',
                  'aria-readonly': 'false',
                }),
                history(),
                keymap.of([
                  ...historyKeymap,
                  {
                    key: 'Mod-s',
                    run: () => {
                      void saveEdit();
                      return true;
                    },
                  },
                ]),
              ]
            : [
                EditorState.readOnly.of(true),
                EditorView.editable.of(false),
                EditorView.contentAttributes.of({
                  tabindex: '0',
                  'aria-label': '工作区代码预览',
                  'aria-readonly': 'true',
                }),
              ],
        ),
        blameMode.current.of(
          blameLines.current.length ? EditorView.decorations.of(buildBlameDecorations(after, blameLines.current)) : [],
        ),
        minimapRanges.init(() => buildRanges('after', changes, beforeLines, afterLines, data.large)),
        EditorView.updateListener.of((update) => {
          if (update.selectionSet) {
            selection.current?.(update.state.doc.lineAt(update.state.selection.main.head).number, 'RIGHT');
          }
          if (update.docChanged) {
            if (data.large) {
              const isDirty =
                update.state.doc.length !== data.after.length ||
                update.state.doc.toString() !== data.after;
              dirtyRef.current = isDirty;
              setDirty(isDirty);
              onDirtyRef.current?.(isDirty);
            } else {
              const text = update.state.doc.toString();
              draftRef.current = text;
              const isDirty = text !== data.after;
              dirtyRef.current = isDirty;
              setDirty(isDirty);
              onDirtyRef.current?.(isDirty);
              scheduleEditDiff(text);
            }
          }
        }),
      ],
    });
    views.current = [a, b];
    let disposed = false;
    let editDiffTimer: ReturnType<typeof setTimeout> | undefined;
    let editDiffSeq = 0;
    let editAnalysis: MergeAnalysis | undefined;
    const applyLiveDiff = (nextChanges: typeof changes, currentAfter: string[]) => {
      if (disposed) return;
      liveChanges.current = nextChanges;
      setChangeCount(nextChanges.length);
      a.dispatch({
        effects: setMinimapRanges.of(
          buildRanges('before', nextChanges, beforeLines, currentAfter, data.large),
        ),
      });
      b.dispatch({
        effects: setMinimapRanges.of(
          buildRanges('after', nextChanges, beforeLines, currentAfter, data.large),
        ),
      });
    };
    const scheduleEditDiff = (text: string) => {
      if (editDiffTimer) clearTimeout(editDiffTimer);
      const seq = ++editDiffSeq;
      editDiffTimer = setTimeout(() => {
        if (disposed || seq !== editDiffSeq) return;
        const currentAfter = text.split('\n');
        if (ignoreWhitespaceRef.current) {
          applyLiveDiff(
            buildChanges(
              beforeLines.map(normalizeWhitespaceLine),
              currentAfter.map(normalizeWhitespaceLine),
            ),
            currentAfter,
          );
        } else if (typeof Worker !== 'undefined') {
          if (!editAnalysis || editAnalysis.isClosed) editAnalysis = new MergeAnalysis();
          void editAnalysis
            .diff(data.before, text)
            .then((prepared) => {
              if (!disposed && seq === editDiffSeq) applyLiveDiff(prepared.changes, currentAfter);
            })
            .catch(() => {
              if (!disposed && seq === editDiffSeq) {
                applyLiveDiff(buildChanges(beforeLines, currentAfter), currentAfter);
              }
            });
        } else {
          applyLiveDiff(buildChanges(beforeLines, currentAfter), currentAfter);
        }
      }, 180);
    };
    let master = a;
    const expected = new Map<EditorView, { top: number; left: number }>();
    const scrollKey = {};
    const mirror = (source: EditorView) => {
      const position = expected.get(source);
      expected.delete(source);
      if (
        !synchronized.current ||
        (position &&
          Math.abs(source.scrollDOM.scrollTop - position.top) < 1 &&
          Math.abs(source.scrollDOM.scrollLeft - position.left) < 1)
      )
        return;
      master = source;
      a.requestMeasure({
        key: scrollKey,
        read: () => {
          if (disposed || !synchronized.current) return undefined;
          const target = master === a ? b : a;
          const ratio =
            master.scrollDOM.scrollTop /
            Math.max(1, master.scrollDOM.scrollHeight - master.scrollDOM.clientHeight);
          const top = Math.max(0, ratio * (target.scrollDOM.scrollHeight - target.scrollDOM.clientHeight));
          const left = Math.max(
            0,
            Math.min(
              master.scrollDOM.scrollLeft,
              target.scrollDOM.scrollWidth - target.scrollDOM.clientWidth,
            ),
          );
          return { target, top, left };
        },
        write: (position) => {
          if (disposed || !synchronized.current || !position) return;
          expected.set(position.target, { top: position.top, left: position.left });
          position.target.scrollDOM.scrollTop = position.top;
          position.target.scrollDOM.scrollLeft = position.left;
        },
      });
    };
    const scrollA = () => mirror(a);
    const scrollB = () => mirror(b);
    a.scrollDOM.addEventListener('scroll', scrollA, { passive: true });
    b.scrollDOM.addEventListener('scroll', scrollB, { passive: true });
    if (changes[0]) {
      a.dispatch({
        effects: EditorView.scrollIntoView(
          a.state.doc.line(Math.min(a.state.doc.lines, changes[0].line0 + 1)).from,
          { y: 'center' },
        ),
      });
      b.dispatch({
        effects: EditorView.scrollIntoView(
          b.state.doc.line(Math.min(b.state.doc.lines, changes[0].line1 + 1)).from,
          { y: 'center' },
        ),
      });
    }
    let lastDark = dark;
    const themeObserver =
      typeof MutationObserver !== 'undefined'
        ? new MutationObserver(() => {
            if (disposed) return;
            const nextDark = document.body.classList.contains('ij-dark');
            if (nextDark === lastDark) return;
            lastDark = nextDark;
            const effect = syntaxMode.current.reconfigure(syntaxTheme(nextDark));
            a.dispatch({ effects: effect });
            b.dispatch({ effects: effect });
          })
        : undefined;
    themeObserver?.observe(document.body, { attributes: true, attributeFilter: ['class'] });
    return () => {
      disposed = true;
      themeObserver?.disconnect();
      if (editDiffTimer) clearTimeout(editDiffTimer);
      editAnalysis?.close();
      views.current = [];
      a.scrollDOM.removeEventListener('scroll', scrollA);
      b.scrollDOM.removeEventListener('scroll', scrollB);
      a.destroy();
      b.destroy();
    };
  }, [data, viewMode]);

  const activeChangeTotal = showInlineHunks ? inlineHunkCount : changeCount;
  const activeFindTotal = showInlineHunks ? inlineFindCount : findMatches.length;
  const isUnifiedVirtual =
    viewMode === 'unified' && !showInlineHunks && unifiedDisplay.length > UNIFIED_VIRTUAL_THRESHOLD;
  const unifiedVisibleCount =
    Math.ceil(unifiedViewportHeight / UNIFIED_ROW_HEIGHT) + UNIFIED_OVERSCAN * 2;
  const unifiedMaxStart = Math.max(0, unifiedDisplay.length - unifiedVisibleCount);
  const unifiedStartIdx = isUnifiedVirtual
    ? Math.min(Math.max(0, unifiedScrollRow - UNIFIED_OVERSCAN), unifiedMaxStart)
    : 0;
  const unifiedEndIdx = isUnifiedVirtual
    ? Math.min(unifiedDisplay.length, unifiedStartIdx + unifiedVisibleCount)
    : unifiedDisplay.length;
  const unifiedSlice = isUnifiedVirtual
    ? unifiedDisplay.slice(unifiedStartIdx, unifiedEndIdx)
    : unifiedDisplay;
  const unifiedTopSpacer = isUnifiedVirtual ? unifiedStartIdx * UNIFIED_ROW_HEIGHT : 0;
  const unifiedBottomSpacer = isUnifiedVirtual
    ? Math.max(0, (unifiedDisplay.length - unifiedEndIdx) * UNIFIED_ROW_HEIGHT)
    : 0;

  return (
    <>
      <div class="diff-labels">
        <span>{labels?.[0] ?? '修改前'}</span>
        <div class="diff-nav-tools">
          <ToolButton
            icon="general/up"
            label="上一处差异 · Shift+F7"
            disabled={!activeChangeTotal}
            onClick={() => navigateChange(-1)}
          />
          <ToolButton
            icon="general/down"
            label="下一处差异 · F7"
            disabled={!activeChangeTotal}
            onClick={() => navigateChange(1)}
          />
          <span class="diff-change-count muted">
            {activeChangeTotal ? `${Math.min(currentChange + 1, activeChangeTotal)}/${activeChangeTotal} 处差异` : '无差异'}
          </span>
          <ToolButton
            icon="general/search"
            label="在差异中查找 · Ctrl+F"
            active={findOpen}
            onClick={() => (findOpen ? setFindOpen(false) : openFindBar())}
          />
        </div>
        <div class="diff-mode-toggle" role="group" aria-label="差异视图模式">
          <button
            type="button"
            class={viewMode === 'split' ? 'active' : ''}
            aria-pressed={viewMode === 'split'}
            title="左右并排对比视图"
            onClick={() => setViewMode('split')}
          >
            并排
          </button>
          <button
            type="button"
            class={viewMode === 'unified' ? 'active' : ''}
            aria-pressed={viewMode === 'unified'}
            disabled={dirty}
            title={dirty ? '请先保存或还原未保存的编辑后再切换到单栏视图' : '单栏统一差异视图'}
            onClick={() => setViewMode('unified')}
          >
            单栏
          </button>
        </div>
        {viewMode === 'unified' && hunkContext && (
          <label title="在单栏视图中直接按块或勾选行暂存/取消暂存/丢弃">
            <input
              type="checkbox"
              checked={inlineHunks}
              onChange={(e) => setInlineHunks(e.currentTarget.checked)}
            />
            分块暂存
          </label>
        )}
        {viewMode === 'unified' && !showInlineHunks && (
          <label title="折叠连续未变更代码，仅保留差异前后 3 行上下文">
            <input
              type="checkbox"
              checked={foldContext}
              onChange={(e) => setFoldContext(e.currentTarget.checked)}
            />
            折叠上下文
          </label>
        )}
        <label title="忽略行首尾及连续空格/制表符差异，自动保存设置">
          <input
            type="checkbox"
            checked={ignoreWhitespace}
            onChange={(e) => setIgnoreWhitespace(e.currentTarget.checked)}
          />
          忽略空白
        </label>
        <label>
          <input
            type="checkbox"
            checked={sync}
            disabled={viewMode === 'unified'}
            onChange={(e) => setSync(e.currentTarget.checked)}
          />
          同步滚动
        </label>
        {onToggleBlame && <label title="只读取当前文件的前 200 行 blame，编辑期间隐藏，自动保存设置">
          <input
            type="checkbox"
            checked={inlineBlame}
            disabled={viewMode === 'unified'}
            onChange={(event) => onToggleBlame?.(event.currentTarget.checked)}
          />
          Inline Blame
        </label>}
        <label title="同时应用于文件 diff 和三栏合并，自动保存设置">
          <input
            type="checkbox"
            checked={minimap && !data.large && viewMode === 'split'}
            disabled={data.large || viewMode === 'unified'}
            onChange={(event) => setMinimap(event.currentTarget.checked)}
          />
          代码缩略图
        </label>
        {canEdit && (
          <div class="diff-edit-tools">
            <span
              class="diff-cursor-badge"
              aria-label="工作区光标位置"
              title="点击代码区或行号即可在预览/编辑模式下定位光标与选区"
            >
              行 {cursorInfo.line}, 列 {cursorInfo.col}
              {cursorInfo.selectedChars > 0
                ? ` · 已选 ${cursorInfo.selectedChars} 字符`
                : ''}
            </span>
            <input
              type="number"
              class="diff-jump-input"
              aria-label="跳转到工作区行号"
              min={1}
              value={jumpLineInput}
              placeholder="跳至行"
              title="输入行号并回车定位工作区光标"
              onInput={(event) => setJumpLineInput(event.currentTarget.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  const targetLine = Number(event.currentTarget.value) || Number(jumpLineInput) || 1;
                  const rightView = views.current[1];
                  if (rightView) {
                    jumpToEditorLine(rightView, targetLine);
                  } else {
                    requestAnimationFrame(() => {
                      const mounted = views.current[1];
                      if (mounted) jumpToEditorLine(mounted, targetLine);
                    });
                  }
                }
              }}
            />
            <label title="保留当前预览光标位置，直接在右侧工作区视图中微调代码并按 Ctrl+S 保存">
              <input
                type="checkbox"
                checked={editing}
                disabled={saving}
                onChange={(event) => {
                  const next = event.currentTarget.checked;
                  if (next && viewMode === 'unified') setViewMode('split');
                  setEditing(next);
                }}
              />
              轻量编辑
            </label>
            {editing && (
              <>
                <button
                  type="button"
                  class="diff-save-btn"
                  disabled={!dirty || saving}
                  title="保存工作区修改 · Ctrl+S"
                  onClick={() => void saveEdit()}
                >
                  {saving ? '保存中…' : '保存修改'}
                </button>
                <button
                  type="button"
                  class="diff-revert-btn"
                  disabled={!dirty || saving}
                  title="放弃当前编辑器中的未保存修改"
                  onClick={() => revertEdit()}
                >
                  还原修改
                </button>
              </>
            )}
          </div>
        )}
        <span>{labels?.[1] ?? '修改后'}{editing ? (dirty ? ' · 未保存' : ' · 可编辑') : ''}</span>
      </div>
      {findOpen && (
        <div class="diff-find-bar" role="search" aria-label="在差异中查找">
          <input
            ref={findInputRef}
            type="text"
            value={findQuery}
            placeholder="在当前差异中查找…"
            onInput={(e) => setFindQuery(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault();
                setFindOpen(false);
              } else if (e.key === 'Enter') {
                e.preventDefault();
                jumpToFindMatch(findIndex + (e.shiftKey ? -1 : 1));
              }
            }}
          />
          <span class="muted diff-find-count">
            {findQuery ? (activeFindTotal ? `${Math.min(findIndex + 1, activeFindTotal)}/${activeFindTotal}` : '0 处') : ''}
          </span>
          <label class="diff-find-case" title="区分大小写">
            <input
              type="checkbox"
              checked={findCaseSensitive}
              onChange={(e) => setFindCaseSensitive(e.currentTarget.checked)}
            />
            Aa
          </label>
          <button
            type="button"
            disabled={!activeFindTotal}
            title="上一处 (Shift+Enter)"
            onClick={() => jumpToFindMatch(findIndex - 1)}
          >
            上一处
          </button>
          <button
            type="button"
            disabled={!activeFindTotal}
            title="下一处 (Enter)"
            onClick={() => jumpToFindMatch(findIndex + 1)}
          >
            下一处
          </button>
          <button type="button" title="关闭查找 (Esc)" onClick={() => setFindOpen(false)}>
            ×
          </button>
        </div>
      )}
      {(data.large || data.simplified) && (
        <div class="message notice-message" role="status">
          {data.simplified ? '差异计算超时，当前显示整块变化' : '大文件模式 · 行级比较'}
        </div>
      )}
      {showInlineHunks && hunkContext ? (
        <InlineHunkDiff
          root={hunkContext.root}
          path={hunkContext.path}
          area={hunkContext.area}
          version={hunkContext.version}
          findQuery={findOpen ? findQuery : ''}
          findCaseSensitive={findCaseSensitive}
          activeFindIndex={findIndex}
          findJumpNonce={findJumpNonce}
          onFindCountChange={setInlineFindCount}
          activeChangeIndex={currentChange}
          onChangeCountChange={setInlineHunkCount}
          onOpenFind={openFindBar}
          onNavigateChange={navigateChange}
          containerRef={unifiedRef}
          onMutated={hunkContext.onMutated}
        />
      ) : viewMode === 'unified' ? (
        <div
          ref={unifiedRef}
          class="diff-unified"
          role="region"
          aria-label="单栏统一差异视图"
          tabIndex={0}
          onScroll={(event) => {
            if (unifiedDisplay.length <= UNIFIED_VIRTUAL_THRESHOLD) return;
            const el = event.currentTarget;
            if (unifiedRafRef.current) return;
            unifiedRafRef.current = requestAnimationFrame(() => {
              unifiedRafRef.current = 0;
              const nextRow = Math.floor(el.scrollTop / UNIFIED_ROW_HEIGHT);
              setUnifiedScrollRow((prev) => (prev === nextRow ? prev : nextRow));
            });
          }}
          onKeyDown={(event) => {
            if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
              event.preventDefault();
              openFindBar();
            } else if (event.key === 'F7') {
              event.preventDefault();
              navigateChange(event.shiftKey ? -1 : 1);
            }
          }}
        >
          {unifiedTopSpacer > 0 && (
            <div style={{ height: `${unifiedTopSpacer}px` }} aria-hidden="true" />
          )}
          {unifiedSlice.map((item) => {
            if (item.type === 'fold') {
              return (
                <button
                  type="button"
                  key={`fold-${item.id}`}
                  class="diff-unified-fold"
                  onClick={() => setExpandedFolds((prev) => new Set(prev).add(item.id))}
                >
                  ⋯ 展开 {item.count} 行未变更上下文 ⋯
                </button>
              );
            }
            const { row, rowIndex } = item;
            const isFindMatch = findOpen && unifiedFindRowSet.has(rowIndex);
            const isActiveFindMatch =
              isFindMatch &&
              findMatches.length > 0 &&
              findMatches[findIndex]?.pane === 'unified' &&
              findMatches[findIndex]?.rowIndex === rowIndex;
            return (
              <div
                key={rowIndex}
                class={
                  'diff-unified-row' +
                  (row.kind === 'delete' ? ' is-delete' : row.kind === 'insert' ? ' is-insert' : '') +
                  (row.changeIndex !== undefined && row.changeIndex === currentChange ? ' is-active-change' : '') +
                  (isFindMatch ? ' is-find-match' : '') +
                  (isActiveFindMatch ? ' is-find-match-active' : '')
                }
                data-change-index={row.changeIndex}
                data-unified-row={rowIndex}
                onClick={() => {
                  if (row.newLine) selection.current?.(row.newLine, 'RIGHT');
                  else if (row.oldLine) selection.current?.(row.oldLine, 'LEFT');
                }}
              >
                <span class="diff-unified-ln">{row.oldLine ?? ''}</span>
                <span class="diff-unified-ln">{row.newLine ?? ''}</span>
                <span class="diff-unified-sign">
                  {row.kind === 'delete' ? '-' : row.kind === 'insert' ? '+' : ' '}
                </span>
                <span class="diff-unified-code">
                  {renderHighlightedText(
                    row.text,
                    row.pairText,
                    row.kind,
                    findOpen ? findQuery : undefined,
                    findCaseSensitive,
                  )}
                </span>
              </div>
            );
          })}
          {unifiedBottomSpacer > 0 && (
            <div style={{ height: `${unifiedBottomSpacer}px` }} aria-hidden="true" />
          )}
        </div>
      ) : (
        <div class="diff-editors">
          <div ref={left} />
          <div ref={right} class={editing && canEdit ? 'is-editing-pane' : ''} />
        </div>
      )}
    </>
  );
}

interface LoadedDiff {
  key: string;
  version: number;
  file: FileDiff;
  prepared?: PreparedDiff;
}

function sameContents(left: FileDiff, right: FileDiff) {
  return (
    left.before === right.before &&
    left.after === right.after &&
    left.binary === right.binary &&
    left.tooLarge === right.tooLarge &&
    left.canLoad === right.canLoad &&
    left.large === right.large
  );
}

function cacheBytes(entry: LoadedDiff) {
  return (
    2 *
    (entry.file.before.length +
      entry.file.after.length +
      (entry.prepared?.before.length ?? 0) +
      (entry.prepared?.after.length ?? 0))
  );
}

export function DiffView({
  root,
  target,
  version,
  labels,
  onSaved,
}: {
  root: string;
  target: DiffTarget | null;
  version: number;
  labels?: [string, string];
  onSaved?: () => void;
}) {
  const baseKey = target
    ? JSON.stringify([root, target.path, target.oldPath, target.revision, target.beforeRevision, target.area])
    : '';
  const [encodingOverride, setEncodingOverride] = useState('auto');
  const key = baseKey ? JSON.stringify([baseKey, encodingOverride]) : '';
  const saveContext = useRef({ key });
  const draftKey = useRef('');
  const prevBaseKey = useRef(baseKey);
  if (prevBaseKey.current !== baseKey) {
    prevBaseKey.current = baseKey;
  }
  if (saveContext.current.key !== key) {
    saveContext.current = { key };
    draftKey.current = '';
  }
  const fileContext = saveContext.current;
  useEffect(() => {
    setEncodingOverride('auto');
    setSaveError(null);
    selectedLine.current = 1;
  }, [baseKey]);
  useEffect(() => () => { saveContext.current = { key: '' }; }, []);
  const [loaded, setLoaded] = useState<LoadedDiff | null>(null);
  const latest = useRef(loaded);
  latest.current = loaded;
  const cache = useRef(new Map<string, LoadedDiff>());
  const worker = useRef<MergeAnalysis>();
  const [error, setError] = useState<{ key: string; message: string } | null>(null);
  const [saveError, setSaveError] = useState<{ key: string; message: string } | null>(null);
  const [phase, setPhase] = useState('');
  const [allowedKey, setAllowedKey] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [showBlame, setShowBlame] = useSetting('inlineBlame');
  const [preferImageKey, setPreferImageKey] = useState('');
  const preferImagePreview = Boolean(baseKey) && preferImageKey === baseKey;
  const [blame, setBlame] = useState<BlameLine[]>([]);
  const selectedLine = useRef<number>(1);
  const allowLarge = allowedKey === key;
  useEffect(
    () => () => {
      worker.current?.close();
      worker.current = undefined;
      cache.current.clear();
    },
    [root],
  );

  useEffect(() => {
    let current = true;
    setBlame([]);
    if (!showBlame || !target || !target.path || target.area === 'staged') return;
    void call<{ lines: BlameLine[] }>('file_blame', { root, path: target.path, revision: target.revision, offset: 0 })
      .then((value) => { if (current) setBlame(value.lines); })
      .catch(() => { if (current) setBlame([]); });
    return () => { current = false; };
  }, [root, key, showBlame, target?.path, target?.revision, target?.revision ? 0 : version]);

  useEffect(() => {
    let current = true;
    let analysis: MergeAnalysis | undefined;
    let analyzing = false;
    setError(null);
    if (!target) {
      setLoaded(null);
      setPhase('');
      return;
    }
    if (draftKey.current === key) {
      setPhase('有未保存的编辑，保存或还原后刷新');
      return;
    }
    const cached = cache.current.get(key);
    if (target.revision && cached?.version === version && !(allowLarge && cached.file.canLoad)) {
      cache.current.delete(key);
      cache.current.set(key, cached);
      latest.current = cached;
      setLoaded(cached);
      setPhase('');
      return;
    }
    setPhase('正在读取文件…');
    const publish = (entry: LoadedDiff) => {
      if (!current) return;
      if (draftKey.current === key) {
        setPhase('有未保存的编辑，保存或还原后刷新');
        return;
      }
      latest.current = entry;
      setLoaded(entry);
      setPhase('');
      if (!target.revision) return;
      cache.current.delete(key);
      cache.current.set(key, entry);
      // Keep recent historical files within a small memory budget.
      while (
        cache.current.size > 4 ||
        [...cache.current.values()].reduce((total, value) => total + cacheBytes(value), 0) > 6 * 1024 * 1024
      ) {
        cache.current.delete(cache.current.keys().next().value!);
      }
    };
    const timer = setTimeout(() => {
      void (async () => {
        try {
          const requestPayload = encodingOverride === 'auto' ? target : { ...target, encoding: encodingOverride };
          const file = await call<FileDiff>('read_diff', { root, request: requestPayload, allowLarge });
          if (!current) return;
          const previous = latest.current?.key === key ? latest.current : cache.current.get(key);
          if (previous && sameContents(previous.file, file)) {
            publish({ ...previous, version });
            return;
          }
          if (file.binary || file.tooLarge) {
            publish({ key, version, file });
            return;
          }
          setPhase('正在计算差异…');
          analysis = worker.current && !worker.current.isClosed ? worker.current : new MergeAnalysis();
          worker.current = analysis;
          analyzing = true;
          const prepared = await analysis.diff(file.before, file.after);
          analyzing = false;
          if (file.large || analysis.isClosed) {
            analysis.close();
            if (worker.current === analysis) worker.current = undefined;
          }
          publish({ key, version, file, prepared: { ...prepared, large: file.large } });
        } catch (error) {
          analyzing = false;
          analysis?.close();
          if (worker.current === analysis) worker.current = undefined;
          if (current) {
            if (draftKey.current === key) setSaveError({ key, message: String(error) });
            else setError({ key, message: String(error) });
            setPhase('');
          }
        }
      })();
    }, 40);
    return () => {
      current = false;
      clearTimeout(timer);
      if (analyzing) {
        analysis?.close();
        if (worker.current === analysis) worker.current = undefined;
      }
    };
  }, [root, key, version, allowLarge, attempt]);

  const cached = target?.revision ? cache.current.get(key) : undefined;
  const data = loaded?.key === key ? loaded : cached?.version === version ? cached : undefined;
  const canEdit = Boolean(
    target &&
      !target.revision &&
      !target.beforeRevision &&
      target.area !== 'staged' &&
      data &&
      !data.file.binary &&
      !data.file.tooLarge,
  );
  async function handleSaveWorktree(nextContent: string): Promise<boolean> {
    if (!target || !data) return false;
    const context = saveContext.current;
    setSaveError(null);
    try {
      await call('save_worktree_file', {
        root,
        path: target.path,
        content: nextContent,
        expected: data.file.after,
        encoding: encodingOverride === 'auto' ? (data.file.afterEncoding || undefined) : encodingOverride,
      });
      if (saveContext.current !== context) return true;
      const updatedFile: FileDiff = { ...data.file, after: nextContent };
      const updatedPrepared: PreparedDiff | undefined = data.prepared
        ? {
            ...data.prepared,
            after: nextContent,
            changes: data.file.large
              ? data.prepared.changes
              : buildChanges(data.prepared.before.split('\n'), nextContent.split('\n')),
          }
        : undefined;
      const nextLoaded: LoadedDiff = { ...data, file: updatedFile, prepared: updatedPrepared };
      latest.current = nextLoaded;
      setLoaded(nextLoaded);
      onSaved?.();
      return true;
    } catch (e) {
      if (saveContext.current === context) setSaveError({ key, message: String(e) });
      return false;
    }
  }
  const resolvedLabels: [string, string] | undefined =
    labels ??
    (target?.area === 'staged'
      ? ['HEAD', '暂存区']
      : target?.area === 'unstaged'
        ? ['暂存区', '工作区']
        : undefined);
  const hunkContext =
    target &&
    !target.revision &&
    !target.beforeRevision &&
    (target.area === 'staged' || target.area === 'unstaged')
      ? { root, path: target.path, area: target.area, version, onMutated: onSaved }
      : undefined;
  let content;
  if (!target) content = <div class="empty">选择文件查看差异</div>;
  else if (error?.key === key)
    content = (
      <div class="empty error-text" role="alert">
        {error.message}
        <button onClick={() => setAttempt((value) => value + 1)}>重试</button>
      </div>
    );
  else if (!data) content = <div class="empty">{phase || '正在读取文件…'}</div>;
  else if (data.file.tooLarge)
    content = (
      <div class="empty">
        <p>{data.file.reason || '文件超过自动加载阈值'}</p>
        {data.file.canLoad && (
          <button disabled={!!phase} onClick={() => setAllowedKey(key)}>加载大文件</button>
        )}
      </div>
    );
  else if (data.file.image && (data.file.binary || preferImagePreview))
    content = <ImageDiffView key={baseKey} image={data.file.image} labels={resolvedLabels} />;
  else if (data.file.binary) content = <div class="empty">二进制文件</div>;
  else if (data.prepared)
    content = (
      <DiffEditors
        key={key}
        data={data.prepared}
        path={target.path}
        labels={resolvedLabels}
        onLineSelect={(line) => {
          selectedLine.current = line;
        }}
        blame={blame}
        showBlame={showBlame && target.area !== 'staged'}
        onToggleBlame={target.area === 'staged' ? undefined : setShowBlame}
        canEdit={canEdit}
        onSave={handleSaveWorktree}
        hunkContext={hunkContext}
        onDirtyChange={(dirty) => {
          if (saveContext.current !== fileContext) return;
          const wasDirty = draftKey.current === key;
          draftKey.current = dirty ? key : '';
          if (wasDirty && !dirty) setAttempt(value => value + 1);
        }}
      />
    );

  return (
    <section class="diff-panel">
      <div class="panel-heading">
        <span>文件差异</span>
        <span class="mono ellipsis" title={target?.path}>
          {target?.path}
        </span>
        {target && phase && (
          <span class="muted" role="status">
            {phase}
          </span>
        )}
        {phase === '正在计算差异…' && (
          <button onClick={() => worker.current?.close()}>取消计算</button>
        )}
        <span class="spacer" />
        {target && (
          <div class="diff-external-tools">
            {data?.file.image && !data.file.binary && (
              <button
                type="button"
                class={preferImagePreview ? 'active' : ''}
                onClick={() => setPreferImageKey((prev) => (prev === baseKey ? '' : baseKey))}
              >
                {preferImagePreview ? '源码差异' : '图片预览'}
              </button>
            )}
            <EncodingSelect
              value={encodingOverride}
              detected={data?.file.afterEncoding || data?.file.beforeEncoding}
              disabled={phase === '正在读取文件…'}
              onChange={(next) => {
                if (draftKey.current === key) {
                  setSaveError({ key, message: '请先保存或还原当前编辑草稿，再切换编码' });
                  return;
                }
                setEncodingOverride(next);
              }}
            />
            <button
              type="button"
              title="在外部编辑器中打开工作区文件（如已安装 VS Code 则定位到当前选中行）"
              onClick={() =>
                void call('open_in_editor', {
                  root,
                  path: target.path,
                  line: selectedLine.current,
                  customCommand: getSetting('externalEditorCommand') || undefined,
                }).catch((e) => setError({ key, message: String(e) }))
              }
            >
              外部编辑器
            </button>
            <button
              type="button"
              title="在系统资源管理器中定位该文件"
              onClick={() =>
                void call('reveal_in_explorer', { root, path: target.path }).catch((e) =>
                  setError({ key, message: String(e) }),
                )
              }
            >
              打开所在目录
            </button>
          </div>
        )}
        <span class="muted">
          {target?.beforeRevision
            ? target.beforeRevision.slice(0, 8) + ' ↔ ' + (target.revision?.slice(0, 8) ?? '工作区')
            : target?.revision
              ? target.revision.slice(0, 8)
              : target?.area === 'staged'
                ? 'HEAD ↔ 暂存区'
                : target?.area === 'unstaged'
                  ? '暂存区 ↔ 工作区'
                  : 'HEAD ↔ 工作区'}
        </span>
      </div>
      {saveError?.key === key && <div class="error-text" role="alert">{saveError.message}</div>}
      {content}
    </section>
  );
}
