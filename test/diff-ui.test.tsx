import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { Window } from 'happy-dom';
import { render } from 'preact';
import { BrowserWorker } from './browser-worker';
import type { DiffTarget, FileDiff } from '../src/api';

const window = new Window({ url: 'http://localhost' });
for (const name of [
  'window',
  'document',
  'navigator',
  'localStorage',
  'HTMLElement',
  'Element',
  'Node',
  'Text',
  'MutationObserver',
  'ResizeObserver',
  'DOMRect',
  'Range',
  'MouseEvent',
  'KeyboardEvent',
] as const) {
  Object.defineProperty(globalThis, name, {
    configurable: true,
    value: name === 'window' ? window : window[name],
  });
}
globalThis.getComputedStyle = window.getComputedStyle.bind(window) as typeof getComputedStyle;
globalThis.requestAnimationFrame = window.requestAnimationFrame.bind(window);
globalThis.cancelAnimationFrame = window.cancelAnimationFrame.bind(window);
const jobs: unknown[] = [];
class TestWorker extends BrowserWorker {
  override postMessage(data: unknown) {
    jobs.push(data);
    super.postMessage(data);
  }
}
Object.defineProperty(globalThis, 'Worker', { configurable: true, value: TestWorker });
const { DiffView } = await import('../src/DiffView');
const { ImageDiffView } = await import('../src/ui/ImageDiffView');
const { InlineHunkDiff } = await import('../src/ui/InlineHunkDiff');
const { LogTable } = await import('../src/LogTable');
const { RepositorySidebar } = await import('../src/RepositorySidebar');
const { EditorView } = await import('@codemirror/view');
const { setSetting } = await import('../src/state/settings');
const root = document.body.appendChild(document.createElement('div'));
after(() => window.happyDOM.close());

async function waitFor(predicate: () => unknown) {
  for (let i = 0; i < 120; i++) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail('The file diff did not reach the expected state');
}

function target(path = 'example.txt', revision: string | null = 'a'.repeat(40)): DiffTarget {
  return { path, oldPath: null, revision };
}

function show(request: DiffTarget, version = 0) {
  render(<DiffView root="C:/fixture" target={request} version={version} />, root);
}

function textAfter() {
  return root.querySelector('.diff-editors > div:last-child .cm-content')?.textContent ?? '';
}

test('inline blame refreshes with worktree changes and never annotates staged content from disk', async () => {
  let author = 'First author';
  let calls = 0;
  globalThis.testBackend = async (command: string) => {
    if (command === 'file_blame') {
      calls++;
      return { lines: [{ hash: 'a'.repeat(40), originalLine: 1, line: 1, author, time: 1, summary: 'message', path: 'working.txt', text: 'working' }] };
    }
    return { before: '', after: 'working', binary: false, tooLarge: false };
  };
  setSetting('inlineBlame', true);
  try {
    show(target('working.txt', null));
    await waitFor(() => root.querySelector('.cm-inline-blame')?.textContent?.includes(author));
    author = 'Second author';
    show(target('working.txt', null), 1);
    await waitFor(() => root.querySelector('.cm-inline-blame')?.textContent?.includes(author));
    assert.equal(calls, 2);
    show({ ...target('working.txt', null), area: 'staged' }, 2);
    await waitFor(() => root.textContent?.includes('HEAD ↔ 暂存区') && root.querySelectorAll('.cm-editor').length === 2 && !root.querySelector('.cm-inline-blame'));
    assert.equal(calls, 2);
  } finally {
    render(null, root);
    setSetting('inlineBlame', false);
  }
});

test('pending saves lock edits and cannot replace a newly selected file', async () => {
  let finishSave!: () => void;
  let started = false;
  const pending = new Promise<void>(resolve => { finishSave = resolve; });
  globalThis.testBackend = async (command: string, args: any) => {
    if (command === 'save_worktree_file') {
      started = true;
      return pending;
    }
    return { before: '', after: args.request.path, binary: false, tooLarge: false };
  };
  try {
    show(target('first.txt', null));
    await waitFor(() => textAfter().includes('first.txt'));
    const toggle = [...root.querySelectorAll('label')].find(node => node.textContent?.includes('轻量编辑'))!.querySelector('input')!;
    toggle.checked = true;
    toggle.dispatchEvent(new window.Event('change', { bubbles: true }));
    await waitFor(() => root.querySelector('.diff-save-btn'));
    const editor = EditorView.findFromDOM(root.querySelector('.diff-editors > div:last-child .cm-editor') as HTMLElement)!;
    editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: 'draft' } });
    await waitFor(() => !(root.querySelector('.diff-save-btn') as HTMLButtonElement).disabled);
    (root.querySelector('.diff-save-btn') as HTMLButtonElement).click();
    await waitFor(() => started);
    editor.dispatch({ changes: { from: 0, insert: 'late typing' } });
    assert.equal(editor.state.doc.toString(), 'draft', 'saving locks changes immediately');
    show(target('second.txt', null));
    await waitFor(() => textAfter().includes('second.txt'));
    const second = root.querySelector('.diff-editors > div:last-child .cm-editor');
    const secondToggle = [...root.querySelectorAll('label')].find(node => node.textContent?.includes('轻量编辑'))!.querySelector('input')!;
    secondToggle.checked = true;
    secondToggle.dispatchEvent(new window.Event('change', { bubbles: true }));
    await waitFor(() => root.querySelector('.diff-save-btn'));
    EditorView.findFromDOM(second as HTMLElement)!.dispatch({ changes: { from: 0, insert: 'second draft ' } });
    finishSave();
    await new Promise(resolve => setTimeout(resolve, 100));
    show(target('second.txt', null), 1);
    await waitFor(() => root.textContent?.includes('保存或还原后刷新'));
    assert.equal(root.querySelector('.diff-editors > div:last-child .cm-editor'), second);
    assert.ok(textAfter().includes('second draft second.txt'));
  } finally {
    finishSave();
    render(null, root);
  }
});

test('background refresh preserves an unsaved diff draft until it is reverted', async () => {
  let disk = 'original';
  globalThis.testBackend = async () => ({ before: '', after: disk, binary: false, tooLarge: false });
  try {
    show(target('working.txt', null));
    await waitFor(() => textAfter() === 'original');
    const toggle = [...root.querySelectorAll('label')].find(node => node.textContent?.includes('轻量编辑'))!.querySelector('input')!;
    toggle.checked = true;
    toggle.dispatchEvent(new window.Event('change', { bubbles: true }));
    await waitFor(() => root.querySelector('.diff-save-btn'));
    const editor = EditorView.findFromDOM(root.querySelector('.diff-editors > div:last-child .cm-editor') as HTMLElement)!;
    editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: 'unsaved draft' } });
    disk = 'external change';
    show(target('working.txt', null), 1);
    await waitFor(() => root.textContent?.includes('保存或还原后刷新'));
    assert.equal(editor.state.doc.toString(), 'unsaved draft');
    (root.querySelector('.diff-revert-btn') as HTMLButtonElement).click();
    await waitFor(() => textAfter() === 'external change');
  } finally { render(null, root); }
});

test('unchanged refreshes preserve editors and a historical file is reused from the bounded cache', async () => {
  const calls: string[] = [];
  jobs.length = 0;
  globalThis.testBackend = async (_command: string, args: any) => {
    calls.push(args.request.path);
    return { before: 'before\r\n', after: args.request.path + '\r\n', binary: false, tooLarge: false };
  };
  try {
    show(target('first.txt'));
    await waitFor(() => textAfter().includes('first.txt'));
    const editor = root.querySelector('.cm-editor');
    show(target('first.txt'), 1);
    await waitFor(() => calls.length === 2 && !root.querySelector('[role="status"]'));
    assert.equal(root.querySelector('.cm-editor'), editor);
    assert.equal(jobs.length, 1, 'unchanged CRLF content avoids another worker calculation');
    show(target('second.txt'), 1);
    await waitFor(() => textAfter().includes('second.txt'));
    show(target('first.txt'), 1);
    await waitFor(() => textAfter().includes('first.txt'));
    assert.deepEqual(calls, ['first.txt', 'first.txt', 'second.txt']);
    assert.equal(jobs.length, 2);
  } finally {
    render(null, root);
  }
});

test('worktree refreshes reread changed content and still report binary, large-file and read errors', async () => {
  let file: FileDiff = { before: 'base\n', after: 'working one\n', binary: false, tooLarge: false };
  let failure = '';
  globalThis.testBackend = async () => {
    if (failure) throw new Error(failure);
    return file;
  };
  const request = target('working.txt', null);
  try {
    show(request);
    await waitFor(() => textAfter().includes('working one'));
    file = { ...file, after: 'working two\n' };
    show(request, 1);
    await waitFor(() => textAfter().includes('working two'));
    file = { before: '', after: '', binary: true, tooLarge: false };
    show(request, 2);
    await waitFor(() => root.textContent?.includes('二进制文件'));
    assert.equal(root.querySelector('.cm-editor'), null);
    file = { ...file, binary: false, tooLarge: true };
    show(request, 3);
    await waitFor(() => root.textContent?.includes('超过自动加载阈值'));
    failure = 'read failed';
    show(request, 4);
    await waitFor(() => root.querySelector('[role="alert"]')?.textContent?.includes(failure));
  } finally {
    render(null, root);
  }
});

test('large file loading is explicit and renders two hundred thousand changed lines with viewport highlights', async () => {
  const calls: any[] = [];
  const after = 'changed source line\n'.repeat(199_999);
  globalThis.testBackend = async (_command: string, args: any) => {
    calls.push(args);
    return args.allowLarge
      ? { before: '', after, binary: false, tooLarge: false, large: true }
      : { before: '', after: '', binary: false, tooLarge: true, canLoad: true };
  };
  try {
    show(target('large.txt'));
    await waitFor(() => root.textContent?.includes('加载大文件'));
    assert.equal(root.querySelector('.cm-editor'), null);
    assert.equal(calls[0].allowLarge, false);
    const load = [...root.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === '加载大文件')!;
    load.click();
    await waitFor(() => root.querySelectorAll('.cm-editor').length === 2);
    const view = EditorView.findFromDOM(root.querySelector('.diff-editors > div:last-child .cm-editor') as HTMLElement)!;
    assert.equal(view.state.doc.lines, 200_000);
    assert.equal(calls[1].allowLarge, true);
    assert.ok(root.textContent?.includes('大文件模式'));
    assert.ok(root.querySelectorAll('.line-added').length < 1000);
    const minimap = [...root.querySelectorAll<HTMLInputElement>('input')].find(input => input.parentElement?.textContent?.includes('代码缩略图'))!;
    assert.equal(minimap.disabled, true);
  } finally { render(null, root); }
});

test('out-of-order file reads discard the old result before starting expensive analysis', async () => {
  const pending = new Map<string, (file: FileDiff) => void>();
  jobs.length = 0;
  globalThis.testBackend = async (_command: string, args: any) =>
    new Promise<FileDiff>((resolve) => pending.set(args.request.path, resolve));
  try {
    show(target('slow.txt'));
    await waitFor(() => pending.has('slow.txt'));
    show(target('latest.txt'));
    await waitFor(() => pending.has('latest.txt'));
    pending.get('latest.txt')!({ before: '', after: 'latest result\n', binary: false, tooLarge: false });
    await waitFor(() => textAfter().includes('latest result'));
    pending.get('slow.txt')!({ before: '', after: 'obsolete result\n', binary: false, tooLarge: false });
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.ok(textAfter().includes('latest result'));
    assert.equal(jobs.length, 1);
  } finally {
    render(null, root);
  }
});

test('historical caching evicts old files after four entries', async () => {
  const calls: string[] = [];
  globalThis.testBackend = async (_command: string, args: any) => {
    calls.push(args.request.path);
    return { before: '', after: args.request.path, binary: false, tooLarge: false };
  };
  try {
    for (let i = 0; i < 5; i++) {
      show(target(`file-${i}.txt`));
      await waitFor(() => textAfter().includes(`file-${i}.txt`));
    }
    show(target('file-0.txt'));
    await waitFor(() => textAfter().includes('file-0.txt'));
    assert.equal(calls.filter((path) => path === 'file-0.txt').length, 2);
  } finally {
    render(null, root);
  }
});

test('file scrolling batches geometry reads and ignores feedback from synchronized panes', async () => {
  globalThis.testBackend = async () => ({
    before: 'before\n',
    after: 'after\n',
    binary: false,
    tooLarge: false,
  });
  try {
    show(target());
    await waitFor(() => root.querySelectorAll('.cm-editor').length === 2);
    const [left, right] = [...root.querySelectorAll<HTMLElement>('.cm-editor')].map((element) =>
      EditorView.findFromDOM(element)!,
    );
    await new Promise((resolve) => setTimeout(resolve, 40));
    const queued = new Map<unknown, any>();
    left.requestMeasure = (request) => {
      if (request) queued.set(request.key, request);
    };
    for (const [view, height] of [
      [left, 1000],
      [right, 2000],
    ] as const) {
      Object.defineProperty(view.scrollDOM, 'scrollHeight', { configurable: true, value: height });
      Object.defineProperty(view.scrollDOM, 'clientHeight', { configurable: true, value: 100 });
    }
    left.scrollDOM.scrollTop = 90;
    for (let i = 0; i < 120; i++) left.scrollDOM.dispatchEvent(new window.Event('scroll'));
    assert.equal(queued.size, 1);
    const pass = [...queued.values()][0];
    pass.write(pass.read(left), left);
    assert.equal(right.scrollDOM.scrollTop, 190);
    queued.clear();
    right.scrollDOM.dispatchEvent(new window.Event('scroll'));
    assert.equal(queued.size, 0);
    right.scrollDOM.scrollTop = 380;
    right.scrollDOM.dispatchEvent(new window.Event('scroll'));
    const reverse = [...queued.values()][0];
    reverse.write(reverse.read(left), left);
    assert.equal(left.scrollDOM.scrollTop, 180);
  } finally {
    render(null, root);
  }
});

test('worktree diff supports lightweight editing, word highlights, revert and atomic save while historical diffs remain read-only', async () => {
  const saves: any[] = [];
  let savedCount = 0;
  let failSave = true;
  globalThis.testBackend = async (command: string, args: any) => {
    if (command === 'save_worktree_file') {
      if (failSave) throw new Error('disk write failed');
      saves.push(args);
      return '';
    }
    return {
      before: 'const count = 1;\nconst stay = true;\n',
      after: 'const count = 2;\nconst stay = true;\n',
      binary: false,
      tooLarge: false,
    };
  };
  try {
    show(target('history.ts', 'a'.repeat(40)));
    await waitFor(() => root.querySelectorAll('.cm-editor').length === 2);
    assert.ok(root.querySelector('.word-removed'));
    assert.ok(root.querySelector('.word-added'));
    assert.equal(
      [...root.querySelectorAll('label')].some((node) => node.textContent?.includes('轻量编辑')),
      false,
    );

    render(
      <DiffView
        root="C:/fixture"
        target={{ path: 'working.ts', oldPath: null, revision: null, area: 'unstaged' }}
        version={0}
        onSaved={() => {
          savedCount++;
        }}
      />,
      root,
    );
    await waitFor(
      () =>
        root.querySelectorAll('.cm-editor').length === 2 &&
        [...root.querySelectorAll('label')].some((node) => node.textContent?.includes('轻量编辑')),
    );
    // Jump preview cursor to line 2 before enabling lightweight edit, and verify cursor position badge & preservation
    const jumpInput = root.querySelector<HTMLInputElement>('[aria-label="跳转到工作区行号"]')!;
    assert.ok(jumpInput);
    jumpInput.value = '2';
    jumpInput.dispatchEvent(new window.Event('input', { bubbles: true }));
    jumpInput.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await waitFor(() =>
      root.querySelector('[aria-label="工作区光标位置"]')?.textContent?.includes('行 2, 列 1'),
    );

    const editLabel = [...root.querySelectorAll('label')].find((node) =>
      node.textContent?.includes('轻量编辑'),
    )!;
    const toggle = editLabel.querySelector('input')!;
    toggle.checked = true;
    toggle.dispatchEvent(new window.Event('change', { bubbles: true }));
    await waitFor(() => root.querySelector('.diff-save-btn'));

    const rightView = EditorView.findFromDOM(
      root.querySelector('.diff-editors > div:last-child .cm-editor') as HTMLElement,
    )!;
    // Cursor position on line 2 was preserved when entering lightweight edit mode
    assert.equal(rightView.state.doc.lineAt(rightView.state.selection.main.head).number, 2);
    rightView.dispatch({
      changes: { from: 0, to: rightView.state.doc.length, insert: 'const count = 3;\nconst stay = true;\n' },
    });
    await waitFor(() => !(root.querySelector('.diff-save-btn') as HTMLButtonElement).disabled);

    (root.querySelector('.diff-revert-btn') as HTMLButtonElement).click();
    await waitFor(() => textAfter().includes('const count = 2;'));
    assert.equal((root.querySelector('.diff-save-btn') as HTMLButtonElement).disabled, true);

    rightView.dispatch({
      changes: { from: 0, to: rightView.state.doc.length, insert: 'const count = 42;\nconst stay = true;\n' },
    });
    await waitFor(() => !(root.querySelector('.diff-save-btn') as HTMLButtonElement).disabled);
    (root.querySelector('.diff-save-btn') as HTMLButtonElement).click();
    await waitFor(() => root.querySelector('[role="alert"]')?.textContent?.includes('disk write failed'));
    assert.equal(EditorView.findFromDOM(root.querySelector('.diff-editors > div:last-child .cm-editor') as HTMLElement), rightView);
    assert.ok(textAfter().includes('const count = 42;'), 'failed saves preserve the draft');
    failSave = false;
    (root.querySelector('.diff-save-btn') as HTMLButtonElement).click();
    await waitFor(() => saves.length === 1 && savedCount === 1);
    assert.equal(saves[0].path, 'working.ts');
    assert.equal(saves[0].content, 'const count = 42;\nconst stay = true;\n');
    assert.equal(saves[0].expected, 'const count = 2;\nconst stay = true;\n');
    assert.equal((root.querySelector('.diff-save-btn') as HTMLButtonElement).disabled, true);
  } finally {
    render(null, root);
  }
});

test('unified view virtualizes multi-thousand-line diffs, supports Ctrl+F deep jump, and resets preferImagePreview on file switch', async () => {
  const beforeLines = Array.from({ length: 2400 }, (_, i) => `context line ${i + 1}`);
  const afterLines = [...beforeLines];
  afterLines[10] = 'updated early needle-token';
  afterLines[2350] = 'updated deep needle-token at bottom';
  globalThis.testBackend = async (_command: string, args: any) => {
    if (args.request.path.endsWith('.svg')) {
      return {
        before: '<svg viewBox="0 0 10 10"></svg>\n',
        after: `<svg viewBox="0 0 20 20"><!-- ${args.request.path} --></svg>\n`,
        binary: false,
        tooLarge: false,
        image: {
          mime: 'image/svg+xml',
          beforeDataUrl: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
          afterDataUrl: 'data:image/svg+xml;base64,PHN2ZyB3aWR0aD0iMjAiPjwvc3ZnPg==',
          beforeBytes: 30,
          afterBytes: 48,
        },
      };
    }
    return {
      before: beforeLines.join('\n'),
      after: afterLines.join('\n'),
      binary: false,
      tooLarge: false,
    };
  };
  setSetting('diffViewMode', 'unified');
  setSetting('diffFoldContext', false);
  try {
    show(target('big-unified.ts', null));
    await waitFor(() => root.querySelector('[aria-label="单栏统一差异视图"]'));
    const renderedCount = root.querySelectorAll('.diff-unified-row').length;
    assert.ok(renderedCount > 0 && renderedCount < 250, `expected virtualized row count < 250, got ${renderedCount}`);

    // Open Find bar via Ctrl+F and jump to second match near line 2351
    const unifiedEl = root.querySelector<HTMLElement>('[aria-label="单栏统一差异视图"]')!;
    unifiedEl.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true }));
    await waitFor(() => root.querySelector('.diff-find-bar input[type="text"]'));
    const findInput = root.querySelector<HTMLInputElement>('.diff-find-bar input[type="text"]')!;
    findInput.value = 'needle-token';
    findInput.dispatchEvent(new window.Event('input', { bubbles: true }));
    await waitFor(() => root.querySelector('.diff-find-count')?.textContent?.includes('1/2'));
    assert.ok(root.querySelector('mark.diff-find-mark')?.textContent === 'needle-token');

    // Press Enter to jump to match 2/2 deep inside the virtualized buffer (row > 2300)
    findInput.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await waitFor(() =>
      root.querySelector('.diff-find-count')?.textContent?.includes('2/2') &&
      root.querySelector('.diff-unified-row.is-find-match-active')?.textContent?.includes('updated deep needle-token at bottom'),
    );

    // Switch to an SVG with both text and image preview, enable image preview, then switch to another SVG
    show(target('icon-a.svg', null));
    await waitFor(() => [...root.querySelectorAll('button')].some((b) => b.textContent?.trim() === '图片预览'));
    [...root.querySelectorAll('button')].find((b) => b.textContent?.trim() === '图片预览')!.click();
    await waitFor(() => root.querySelector('.image-diff-view'));
    show(target('icon-b.svg', null));
    await waitFor(() =>
      !root.querySelector('.image-diff-view') &&
      root.textContent?.includes('icon-b.svg') &&
      [...root.querySelectorAll('button')].some((b) => b.textContent?.trim() === '图片预览'),
    );
  } finally {
    setSetting('diffViewMode', 'split');
    setSetting('diffFoldContext', true);
    render(null, root);
  }
});

test('InlineHunkDiff supports Shift-click range line staging, Ctrl+F search navigation, and clears armed discard confirmations', async () => {
  const calls: { cmd: string; args: any }[] = [];
  globalThis.testBackend = async (cmd: string, args: any) => {
    calls.push({ cmd, args });
    if (cmd === 'preview_hunks') {
      return {
        path: args.path,
        area: 'unstaged',
        fingerprint: `fp-${args.path}`,
        header: `diff --git a/${args.path} b/${args.path}`,
        hunks: [
          '@@ -1,5 +1,5 @@\n-const alpha = 1;\n-const beta = 2;\n const untouched = true;\n+const alpha = 10;\n+const beta = 20;\n',
          '@@ -20,2 +20,2 @@\n-const targetNeedle = "old";\n+const targetNeedle = "new";\n',
        ],
      };
    }
    return {
      before: 'const alpha = 1;\n',
      after: 'const alpha = 10;\n',
      binary: false,
      tooLarge: false,
    };
  };
  setSetting('diffViewMode', 'unified');
  try {
    show({ path: 'range.ts', oldPath: null, revision: null, area: 'unstaged' });
    await waitFor(() => [...root.querySelectorAll('label')].some((l) => l.textContent?.includes('分块暂存')));
    const hunkToggle = [...root.querySelectorAll('label')]
      .find((l) => l.textContent?.includes('分块暂存'))!
      .querySelector('input')!;
    hunkToggle.checked = true;
    hunkToggle.dispatchEvent(new window.Event('change', { bubbles: true }));
    await waitFor(() => root.querySelectorAll('.inline-hunk-block').length === 2);

    // Arm discard confirmation on hunk 0, then click line 1 and verify discard confirmation is disarmed
    const discardBtn = [...root.querySelectorAll<HTMLButtonElement>('.inline-hunk-btn')].find(
      (b) => b.textContent?.trim() === '丢弃此块',
    )!;
    discardBtn.click();
    await waitFor(() => [...root.querySelectorAll('button')].some((b) => b.textContent?.trim() === '确认丢弃此块'));

    const firstBlockCheckboxes = root
      .querySelectorAll('.inline-hunk-block')[0]
      .querySelectorAll<HTMLInputElement>('.inline-hunk-checkbox');
    assert.equal(firstBlockCheckboxes.length, 4);
    firstBlockCheckboxes[0].click();
    await waitFor(() => ![...root.querySelectorAll('button')].some((b) => b.textContent?.trim() === '确认丢弃此块'));

    // Shift-click the 4th selectable checkbox (line index 5, spanning across context line 3)
    firstBlockCheckboxes[3].dispatchEvent(
      new window.MouseEvent('click', { bubbles: true, shiftKey: true }),
    );
    await waitFor(() =>
      [...root.querySelectorAll('button')].some((b) => b.textContent?.trim() === '暂存选中行 (4)'),
    );

    // Open Ctrl+F find bar while in InlineHunkDiff mode and cycle through matches in hunk 2
    const hunkRegion = root.querySelector<HTMLElement>('[aria-label="内联分块差异视图"]')!;
    hunkRegion.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true }));
    await waitFor(() => root.querySelector('.diff-find-bar input[type="text"]'));
    const findInput = root.querySelector<HTMLInputElement>('.diff-find-bar input[type="text"]')!;
    findInput.value = 'targetNeedle';
    findInput.dispatchEvent(new window.Event('input', { bubbles: true }));
    await waitFor(() => root.querySelector('.diff-find-count')?.textContent?.includes('1/2'));
    findInput.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await waitFor(() =>
      root.querySelector('.diff-find-count')?.textContent?.includes('2/2') &&
      root.querySelector('.diff-unified-row.is-find-match-active')?.textContent?.includes('const targetNeedle = "new";'),
    );

    // Stage the 4 Shift-selected lines and verify indices [1, 2, 4, 5] (skipping context line 3)
    [...root.querySelectorAll<HTMLButtonElement>('button')]
      .find((b) => b.textContent?.trim() === '暂存选中行 (4)')!
      .click();
    await waitFor(() => calls.some((c) => c.cmd === 'apply_hunk_lines'));
    const applyCall = calls.find((c) => c.cmd === 'apply_hunk_lines')!;
    assert.deepEqual(applyCall.args.selections, [{ hunk: 0, lines: [1, 2, 4, 5] }]);

    // Arm discard confirmation directly on InlineHunkDiff and verify switching file resets it immediately
    render(
      <InlineHunkDiff root="C:/fixture" path="file-a.ts" area="unstaged" version={1} />,
      root,
    );
    await waitFor(() => root.querySelectorAll('.inline-hunk-block').length === 2);
    [...root.querySelectorAll<HTMLButtonElement>('.inline-hunk-btn')]
      .find((b) => b.textContent?.trim() === '丢弃此块')!
      .click();
    await waitFor(() => [...root.querySelectorAll('button')].some((b) => b.textContent?.trim() === '确认丢弃此块'));
    render(
      <InlineHunkDiff root="C:/fixture" path="file-b.ts" area="unstaged" version={1} />,
      root,
    );
    assert.equal(
      [...root.querySelectorAll('button')].some((b) => b.textContent?.trim() === '确认丢弃此块'),
      false,
    );
  } finally {
    setSetting('diffViewMode', 'split');
    render(null, root);
  }
});

test('ImageDiffView handles mismatched swipe dimensions, zoom presets, mode fallback, and empty payload', async () => {
  try {
    render(
      <ImageDiffView
        image={{
          mime: 'image/png',
          beforeDataUrl: 'data:image/png;base64,AAAA',
          afterDataUrl: 'data:image/png;base64,BBBB',
          beforeBytes: 512,
          afterBytes: 1024,
        }}
        labels={['修改前', '修改后']}
      />,
      root,
    );
    const imgs = root.querySelectorAll<HTMLImageElement>('img.image-diff-img');
    assert.equal(imgs.length, 2);
    Object.defineProperty(imgs[0], 'naturalWidth', { configurable: true, value: 100 });
    Object.defineProperty(imgs[0], 'naturalHeight', { configurable: true, value: 80 });
    imgs[0].dispatchEvent(new window.Event('load'));
    Object.defineProperty(imgs[1], 'naturalWidth', { configurable: true, value: 200 });
    Object.defineProperty(imgs[1], 'naturalHeight', { configurable: true, value: 160 });
    imgs[1].dispatchEvent(new window.Event('load'));

    await waitFor(() => root.querySelector('.image-diff-dim-badge')?.textContent?.includes('100×80 → 200×160'));

    // Switch to 200% zoom and verify pixel scaling & pixelated rendering class
    [...root.querySelectorAll<HTMLButtonElement>('button')]
      .find((b) => b.textContent?.trim() === '200%')!
      .click();
    await waitFor(() => root.querySelector('img.image-diff-img.is-pixelated'));
    const zoomedImgs = root.querySelectorAll<HTMLImageElement>('img.image-diff-img');
    assert.equal(zoomedImgs[0].style.width, '200px');
    assert.equal(zoomedImgs[1].style.width, '400px');

    // Enter swipe mode, then switch to an added-only image (beforeDataUrl: null) and verify clean fallback to side mode
    [...root.querySelectorAll<HTMLButtonElement>('button')]
      .find((b) => b.textContent?.trim() === '滑块对比')!
      .click();
    await waitFor(() => root.querySelector('.image-diff-swipe-frame'));

    render(
      <ImageDiffView
        image={{
          mime: 'image/png',
          beforeDataUrl: null,
          afterDataUrl: 'data:image/png;base64,CCCC',
          beforeBytes: 0,
          afterBytes: 256,
        }}
      />,
      root,
    );
    await waitFor(() => root.querySelector('.image-diff-grid') && !root.querySelector('.image-diff-dim-badge'));
    const sideBtn = [...root.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.textContent?.trim() === '并排对比',
    )!;
    assert.equal(sideBtn.getAttribute('aria-pressed'), 'true');

    // Empty payload fallback
    render(
      <ImageDiffView
        image={{
          mime: 'image/webp',
          beforeDataUrl: null,
          afterDataUrl: null,
          beforeBytes: 0,
          afterBytes: 0,
        }}
      />,
      root,
    );
    await waitFor(() => root.querySelector('.empty')?.textContent?.includes('无内联预览数据'));
  } finally {
    render(null, root);
  }
});

test('LogTable clamps virtual scroll when commit list shrinks and RepositorySidebar clears search on Escape', async () => {
  try {
    const makeCommits = (count: number) =>
      Array.from({ length: count }, (_, idx) => {
        const hash = String(idx + 1).padStart(40, '0');
        const nextHash = idx + 1 < count ? String(idx + 2).padStart(40, '0') : undefined;
        return {
          hash,
          parents: nextHash ? [nextHash] : [],
          author: 'Author',
          email: 'author@local',
          time: 1700000000 - idx * 60,
          subject: `Commit #${idx + 1}`,
          refs: idx === 0 ? ['HEAD -> main'] : [],
        };
      });

    const largeList = makeCommits(240);
    let selectedHash = largeList[0].hash;
    let multiHashes: string[] = [];
    render(
      <LogTable
        commits={largeList}
        selected={selectedHash}
        selectedHashes={multiHashes}
        onSelect={(c) => {
          selectedHash = c.hash;
        }}
        onMultiSelect={(next) => {
          multiHashes = next;
        }}
      />,
      root,
    );
    const table = root.querySelector<HTMLElement>('.log-table')!;
    table.scrollTop = 5200;
    table.dispatchEvent(new window.Event('scroll'));
    await new Promise((r) => setTimeout(r, 40));

    // Shrink commit list to 5 items (simulating branch/text filter) while scrolled deep down
    const filteredList = makeCommits(5);
    selectedHash = filteredList[0].hash;
    render(
      <LogTable
        commits={filteredList}
        selected={selectedHash}
        selectedHashes={multiHashes}
        onSelect={(c) => {
          selectedHash = c.hash;
        }}
        onMultiSelect={(next) => {
          multiHashes = next;
        }}
      />,
      root,
    );
    await waitFor(() => root.querySelectorAll('.commit-row').length === 5);

    // Shift+ArrowDown extends multi-commit selection via keyboard
    table.dispatchEvent(
      new window.KeyboardEvent('keydown', { key: 'ArrowDown', shiftKey: true, bubbles: true }),
    );
    assert.deepEqual(multiHashes, [filteredList[0].hash, filteredList[1].hash]);

    // RepositorySidebar search Escape clearing and narrow-safe remote/stash elements
    render(
      <RepositorySidebar
        status={{
          repository: { root: 'C:/fixture', name: 'fixture', branch: 'main', head: filteredList[0].hash, operation: 'none' },
          changes: [],
          branches: [
            { name: 'main', full: 'refs/heads/main', hash: filteredList[0].hash, current: true, remote: false, upstream: 'origin/main', ahead: 1, behind: 0 },
            { name: 'feature/ui-polish', full: 'refs/heads/feature/ui-polish', hash: filteredList[1].hash, current: false, remote: false, upstream: '', ahead: 0, behind: 0 },
          ],
          stashes: [{ reference: 'stash@{0}', hash: filteredList[2].hash, message: 'WIP narrow sidebar test' }],
          tags: [{ name: 'v1.0.0', hash: filteredList[0].hash, subject: 'Release 1.0' }],
          remotes: [{ name: 'origin', url: 'https://example.invalid/very/long/repository/path/project.git' }],
        }}
        branch=""
        busy={false}
        recent={[]}
        onFilter={() => {}}
        onCheckout={() => {}}
        onCreate={() => {}}
        onFetch={() => {}}
        onStash={() => {}}
        onApplyStash={() => {}}
        onManageStash={() => {}}
        onOpen={() => {}}
        onAction={() => {}}
        onManage={() => {}}
        onEdit={() => {}}
      />,
      root,
    );
    assert.equal(root.querySelector('.remote-name')?.textContent, 'origin');
    assert.ok(root.querySelector('.stash-label')?.textContent?.includes('WIP narrow sidebar test'));
    const searchInput = root.querySelector<HTMLInputElement>('input[aria-label="搜索分支"]')!;
    searchInput.value = 'non-existent-branch';
    searchInput.dispatchEvent(new window.Event('input', { bubbles: true }));
    await waitFor(() => root.textContent?.includes('没有匹配的分支'));
    searchInput.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await waitFor(() => !root.textContent?.includes('没有匹配的分支') && searchInput.value === '');
  } finally {
    render(null, root);
  }
});
