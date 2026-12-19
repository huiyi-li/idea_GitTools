import { after, afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { Window } from 'happy-dom';
import { render } from 'preact';

const window = new Window({ url: 'http://localhost' });
for (const name of ['window', 'document', 'navigator', 'localStorage', 'HTMLElement', 'Element', 'Node', 'Text', 'MutationObserver', 'ResizeObserver', 'DOMRect', 'Range', 'MouseEvent', 'KeyboardEvent', 'PointerEvent'] as const) {
  Object.defineProperty(globalThis, name, { configurable: true, value: name === 'window' ? window : window[name] });
}
globalThis.getComputedStyle = window.getComputedStyle.bind(window) as typeof getComputedStyle;
globalThis.requestAnimationFrame = window.requestAnimationFrame.bind(window);
globalThis.cancelAnimationFrame = window.cancelAnimationFrame.bind(window);
const { App } = await import('../src/App');
const { SubmoduleDialog } = await import('../src/SubmoduleDialog');
const { BisectDialog } = await import('../src/BisectDialog');
const { DiagnosticsDialog } = await import('../src/DiagnosticsDialog');
const { GitConfigDialog } = await import('../src/GitConfigDialog');
const { FileHistoryDialog } = await import('../src/FileHistoryDialog');
const { RepositoryManager } = await import('../src/RepositoryManager');
const { CompareView } = await import('../src/CompareView');
const { Modal } = await import('../src/ui/controls');
const { LocalHistoryDialog } = await import('../src/LocalHistoryDialog');
const { MultiRepositoryDialog } = await import('../src/MultiRepositoryDialog');
const { SettingsModal } = await import('../src/SettingsModal');
const { CommandPalette } = await import('../src/CommandPalette');
const { CommitContextMenu } = await import('../src/layout/CommitContextMenu');
const { InteractiveRebase } = await import('../src/InteractiveRebase');
const { MaintenanceDialog } = await import('../src/MaintenanceDialog');
const { ShortcutsDialog } = await import('../src/ShortcutsDialog');
const { ImageDiffView } = await import('../src/ui/ImageDiffView');
const { InlineHunkDiff } = await import('../src/ui/InlineHunkDiff');
const { LogTable } = await import('../src/LogTable');
const { getSetting, resetAllSettings } = await import('../src/state/settings');
const host = document.body.appendChild(document.createElement('div'));
afterEach(() => render(null, host));
after(() => window.happyDOM.close());
const tick = () => new Promise(resolve => setTimeout(resolve, 20));
async function waitFor(predicate: () => unknown) {
  for (let n = 0; n < 100; n++) { if (predicate()) return; await tick(); }
  assert.fail(`UI did not settle: ${host.textContent}`);
}
function button(label: string) {
  const result = [...host.querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent?.trim() === label || item.getAttribute('aria-label') === label);
  assert.ok(result, `button ${label}`);
  return result;
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const module = (path = 'libs/core') => ({ path, commit: 'a'.repeat(40), state: '正常', detail: '(heads/main)' });
const noChange = async () => {};
const noClose = () => {};

test('commit context menu fits the measured menu inside the viewport and repositions on resize', async () => {
  const original = window.HTMLElement.prototype.getBoundingClientRect;
  window.HTMLElement.prototype.getBoundingClientRect = function () {
    if (this.classList.contains('commit-context-menu')) return { width: 320, height: 600 } as DOMRect;
    return original.call(this);
  };
  try {
    render(<CommitContextMenu context={{ commit: { hash: 'a'.repeat(40), parents: [], subject: 'test', author: '', email: '', time: 0, refs: [] }, x: 1000, y: 700 }} commits={[]} status={null} busy={false} historyDisabled onClose={noClose} onCopyRevision={noClose} onSavePatch={noClose} onSelectCommit={noClose} onPreviewNavigation={noClose} onOpenInteractive={noClose} onCherryPick={noClose} onRevert={noClose} onCreateTag={noClose} onOpenRevisionTree={noClose} />, host);
    const menu = host.querySelector<HTMLElement>('[role="menu"]')!;
    await waitFor(() => menu.style.top === `${Math.max(8, Math.min(700, window.innerHeight - 608))}px`);
    assert.equal(menu.style.left, `${Math.max(8, Math.min(1000, window.innerWidth - 328))}px`);
    assert.equal(menu.style.overflowY, 'auto');
    window.dispatchEvent(new window.Event('resize'));
    await tick();
    assert.ok(parseFloat(menu.style.top) + 600 <= window.innerHeight);
  } finally { window.HTMLElement.prototype.getBoundingClientRect = original; }
});

test('graph fixup and squash include the preceding commit and reject an absent selection', async () => {
  const parent = { hash: 'a'.repeat(40), parents: [], subject: 'base' };
  const selected = { hash: 'b'.repeat(40), parents: [parent.hash], subject: 'change' };
  for (const action of ['fixup', 'squash']) {
    let calls = 0;
    (globalThis as any).testBackend = async (command: string, args: any) => {
      if (command === 'commit_details') return { commit: parent };
      assert.equal(command, 'preview_interactive');
      assert.equal(args.base, '', 'include root parent in the replay plan');
      calls++;
      return { head: selected.hash, branch: 'main', base: null, onto: null, mergeCount: 0, commits: [parent, selected] };
    };
    render(<InteractiveRebase root="C:/repo" initialBase={parent.hash} initialAction={{ hash: selected.hash, action }} onClose={noClose} onChanged={noChange} />, host);
    button('读取提交计划').click();
    await waitFor(() => host.querySelectorAll('select').length === 2);
    assert.deepEqual([...host.querySelectorAll('select')].map(select => select.value), ['pick', action]);
    button('读取提交计划').click();
    await waitFor(() => calls === 2 && !button('读取提交计划').disabled);
    render(null, host);
  }
  (globalThis as any).testBackend = async () => ({ head: parent.hash, branch: 'other', commits: [parent], mergeCount: 0 });
  render(<InteractiveRebase root="C:/repo" initialBase={parent.hash} initialAction={{ hash: selected.hash, action: 'drop' }} onClose={noClose} onChanged={noChange} />, host);
  button('读取提交计划').click();
  await waitFor(() => host.textContent?.includes('所选提交不在可重放计划中'));
  assert.equal(host.querySelectorAll('.hunk-item').length, 0);
});

test('submodule loading and failed reads never pretend the repository is empty', async () => {
  const pending = deferred<unknown[]>();
  let started = false;
  (globalThis as any).testBackend = () => { started = true; return pending.promise; };
  render(<SubmoduleDialog root="C:/repo" onClose={noClose} onChanged={noChange} />, host);
  await waitFor(() => host.textContent?.includes('正在读取子模块'));
  assert.ok(!host.textContent?.includes('当前仓库没有'));
  assert.equal(button('更新全部…').disabled, true);
  await waitFor(() => started);
  pending.reject(Error('read failed'));
  await waitFor(() => host.textContent?.includes('read failed'));
  assert.ok(!host.textContent?.includes('当前仓库没有'));
  assert.equal(button('更新全部…').disabled, true);
  (globalThis as any).testBackend = async () => [];
  button('重新读取').click();
  await waitFor(() => host.textContent?.includes('当前仓库没有'));
});

test('all-submodule updates require explicit confirmation and do not double submit', async () => {
  let writes = 0;
  let refreshed = 0;
  const completion = deferred<void>();
  (globalThis as any).testBackend = async (command: string, args: any) => {
    if (command === 'submodules') return [module()];
    assert.equal(command, 'update_submodules');
    assert.deepEqual(args.paths, []);
    writes++;
    return completion.promise;
  };
  render(<SubmoduleDialog root="C:/repo" onClose={noClose} onChanged={async () => { refreshed++; }} />, host);
  await waitFor(() => host.querySelector('.submodule-row'));
  assert.equal(button('更新选中 (0)…').disabled, true);
  button('更新全部…').click();
  await waitFor(() => host.querySelector('[aria-label="确认更新子模块"]'));
  assert.equal(writes, 0);
  button('取消').click();
  await waitFor(() => !host.querySelector('[aria-label="确认更新子模块"]'));
  assert.equal(writes, 0);
  button('更新全部…').click();
  await waitFor(() => host.querySelector('[aria-label="确认更新子模块"]'));
  const confirm = button('确认更新');
  confirm.click(); confirm.click();
  assert.equal(writes, 1);
  completion.resolve();
  await waitFor(() => host.textContent?.includes('子模块更新完成'));
  assert.equal(refreshed, 1);
});

test('submodule failure refreshes partial changes and invalidates old selections', async () => {
  let reads = 0;
  let refreshed = 0;
  (globalThis as any).testBackend = async (command: string, args: any) => {
    if (command === 'submodules') return ++reads === 1 ? [module('libs/old')] : [module('libs/new')];
    assert.deepEqual(args.paths, ['libs/old']);
    throw Error('partial update failed');
  };
  render(<SubmoduleDialog root="C:/repo" onClose={noClose} onChanged={async () => { refreshed++; }} />, host);
  await waitFor(() => host.querySelector('.submodule-row'));
  host.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click();
  await waitFor(() => [...host.querySelectorAll<HTMLButtonElement>('button')].some(item => item.textContent === '更新选中 (1)…' && !item.disabled));
  button('更新选中 (1)…').click();
  await waitFor(() => host.querySelector('[aria-label="确认更新子模块"]'));
  button('确认更新').click();
  await waitFor(() => host.textContent?.includes('partial update failed'));
  assert.ok(host.textContent?.includes('libs/new'));
  assert.ok(!host.textContent?.includes('libs/old'));
  assert.equal(refreshed, 1);
  assert.equal(button('更新选中 (0)…').disabled, true);
});

test('diagnostics ignores old repository results and distinguishes detached HEAD', async () => {
  const old = deferred<any>();
  const current = { gitVersion: 'git version fixture', root: 'C:/new', gitDir: 'C:/new/.git', branch: null, head: 'a'.repeat(40), operation: 'none', changedFiles: 0, stagedFiles: 0, unstagedFiles: 0, remoteNames: [], worktreeCount: 1, autocrlf: 'false', commitGpgsign: 'false', lfsAvailable: false, lfsFiles: 0 };
  (globalThis as any).testBackend = async (_: string, args: any) => args.root === 'C:/old' ? old.promise : current;
  render(<DiagnosticsDialog root="C:/old" onClose={noClose} />, host);
  await tick();
  render(<DiagnosticsDialog root="C:/new" onClose={noClose} />, host);
  await waitFor(() => host.textContent?.includes('Detached HEAD'));
  old.resolve({ ...current, root: 'C:/old', branch: 'stale-branch' });
  await tick();
  assert.ok(!host.textContent?.includes('stale-branch'));
  assert.ok(!host.textContent?.includes('C:/old'));
});

test('Bisect does not offer start until status is known and retries failed reads', async () => {
  (globalThis as any).testBackend = async () => { throw Error('unreadable'); };
  render(<BisectDialog root="C:/repo" onClose={noClose} onChanged={noChange} />, host);
  assert.equal(host.querySelector('form'), null);
  await waitFor(() => host.textContent?.includes('unreadable'));
  assert.equal(host.querySelector('form'), null);
  (globalThis as any).testBackend = async () => ({ active: false, start: null, current: null, log: [] });
  button('重新读取').click();
  await waitFor(() => host.querySelector('form'));
  assert.equal(button('开始定位').disabled, true);
});

test('Bisect reset is confirmed and failed operations refresh actual state', async () => {
  let active = true;
  let reset = 0;
  let refreshed = 0;
  (globalThis as any).testBackend = async (command: string) => {
    if (command === 'bisect_status') return { active, start: 'main', current: 'a'.repeat(40), log: [] };
    assert.equal(command, 'bisect_reset');
    reset++; active = false;
    throw Error('hook failed after reset');
  };
  render(<BisectDialog root="C:/repo" onClose={noClose} onChanged={async () => { refreshed++; }} />, host);
  await waitFor(() => host.textContent?.includes('正在定位'));
  button('结束定位并返回…').click();
  await waitFor(() => host.querySelector('[aria-label="确认结束 Bisect"]'));
  assert.equal(reset, 0);
  button('确认结束并返回').click();
  await waitFor(() => host.textContent?.includes('hook failed after reset'));
  assert.equal(reset, 1);
  assert.equal(refreshed, 1);
  assert.ok(host.querySelector('form'));
});

test('multi-repository history disables foreign writes and reloads after removing a repository', async () => {
  localStorage.setItem('multi.repositories', JSON.stringify(['C:/a', 'C:/b']));
  const rows = ['a', 'b'].map(name => ({ root: `C:/${name}`, name, commit: { hash: name.repeat(40), subject: `commit-${name}`, author: 'Test', time: 1, parents: [], email: '', refs: [] } }));
  let writes = 0;
  (globalThis as any).testBackend = async (command: string, args: any) => {
    if (command === 'multi_repository_log') return rows.filter(row => args.roots.includes(row.root));
    writes++; return '';
  };
  render(<MultiRepositoryDialog currentRoot="C:/a" onClose={noClose} />, host);
  button('提交记录').click();
  await waitFor(() => host.querySelectorAll('.multi-commit-row').length === 2);
  (host.querySelectorAll('.multi-commit-row')[1] as HTMLButtonElement).click();
  await waitFor(() => host.textContent?.includes('不是当前打开的仓库'));
  assert.equal(button('删除选中提交…').disabled, true);
  button('移除仓库 C:/b').click();
  await waitFor(() => host.querySelectorAll('.multi-commit-row').length === 1);
  assert.ok(!host.textContent?.includes('commit-b'));
  assert.ok(!host.textContent?.includes('已选择'));
  assert.equal(writes, 0);
});

test('late multi-repository log results cannot restore a removed repository', async () => {
  localStorage.setItem('multi.repositories', JSON.stringify(['C:/a', 'C:/b']));
  const stale = deferred<any[]>();
  let reads = 0;
  (globalThis as any).testBackend = async (_: string, args: any) => {
    reads++;
    return args.roots.includes('C:/b') ? stale.promise : [];
  };
  render(<MultiRepositoryDialog currentRoot="C:/a" onClose={noClose} />, host);
  button('提交记录').click();
  await waitFor(() => reads === 1);
  button('移除仓库 C:/b').click();
  await waitFor(() => reads === 2 && host.textContent?.includes('暂无提交记录'));
  stale.resolve([{ root: 'C:/b', name: 'b', commit: { hash: 'b'.repeat(40), subject: 'stale-commit', author: 'Test', time: 1 } }]);
  await tick();
  assert.ok(!host.textContent?.includes('stale-commit'));
});

test('multi-repository synchronous branch control lists shared branches and executes batch checkout', async () => {
  localStorage.setItem('multi.repositories', JSON.stringify(['C:/a', 'C:/b']));
  let executed: any;
  (globalThis as any).testBackend = async (command: string, args: any) => {
    if (command === 'multi_repository_branches') {
      return [
        { root: 'C:/a', name: 'repo-a', currentBranch: 'main', head: 'a'.repeat(40), dirty: false, branches: ['main', 'feature/sync'] },
        { root: 'C:/b', name: 'repo-b', currentBranch: 'main', head: 'b'.repeat(40), dirty: true, branches: ['main', 'feature/sync'] },
      ];
    }
    if (command === 'multi_repository_branch_action') {
      executed = args;
      return ['C:/a: 已切换到分支 feature/sync', 'C:/b: 已切换到分支 feature/sync'];
    }
    throw Error(command);
  };
  render(<MultiRepositoryDialog currentRoot="C:/a" onClose={noClose} />, host);
  button('跨仓库同步分支').click();
  await waitFor(() => host.textContent?.includes('feature/sync (2/2)'));
  button('feature/sync (2/2)').click();
  button('批量执行分支操作').click();
  await waitFor(() => executed);
  assert.deepEqual(executed, {
    roots: ['C:/a', 'C:/b'],
    action: 'checkout',
    branch: 'feature/sync',
  });
  await waitFor(() => host.textContent?.includes('C:/a: 已切换到分支 feature/sync'));
});

test('local history restore requires confirmation and sends the reviewed worktree stamp', async () => {
  const entry = { id: 'snapshot', path: 'file.txt', timestamp: 1700000000000, reason: 'saved', size: 3, binary: false };
  let restored: any;
  (globalThis as any).testBackend = async (command: string, args: any) => {
    if (command === 'local_history_list') return [entry];
    if (command === 'local_history_preview_restore') { assert.equal(args.id, 'snapshot'); return { stamp: 'reviewed-worktree' }; }
    if (command === 'local_history_restore') { restored = args; return; }
    throw Error(command);
  };
  render(<LocalHistoryDialog root="C:/repo" initialPath="file.txt" onClose={noClose} onChanged={noChange} />, host);
  await waitFor(() => host.textContent?.includes('saved'));
  button('恢复到工作区').click();
  await waitFor(() => host.querySelector('[aria-label="确认恢复本地历史"]'));
  assert.equal(restored, undefined);
  button('取消恢复').click();
  await waitFor(() => !host.querySelector('[aria-label="确认恢复本地历史"]'));
  assert.equal(restored, undefined);
  button('恢复到工作区').click();
  await waitFor(() => host.querySelector('[aria-label="确认恢复本地历史"]'));
  button('确认恢复到工作区').click();
  await waitFor(() => restored);
  assert.deepEqual(restored, { root: 'C:/repo', path: 'file.txt', id: 'snapshot', expectedStamp: 'reviewed-worktree' });
});

test('modal skips disabled and hidden controls and traps keyboard focus', async () => {
  const trigger = document.body.appendChild(document.createElement('button'));
  trigger.focus();
  let closed = 0;
  render(<Modal title="Focus test" onClose={() => { closed++; }}>
    <input disabled aria-label="Disabled" />
    <div hidden><button>Hidden</button></div>
    <div style={{ display: 'none' }}><button>CSS hidden</button></div>
    <button>First</button><button>Last</button>
  </Modal>, host);
  await waitFor(() => document.activeElement === button('First'));
  const panel = host.querySelector<HTMLElement>('[role="dialog"]')!;
  button('First').dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }));
  assert.equal(document.activeElement, button('Last'));
  button('Last').dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
  assert.equal(document.activeElement, button('First'));
  button('First').disabled = true;
  button('Last').disabled = true;
  panel.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
  assert.equal(document.activeElement, panel);
  panel.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  assert.equal(closed, 1);
  render(null, host);
  assert.equal(document.activeElement, trigger);
  trigger.remove();
});

test('SettingsModal persists theme, editor, workflow preferences, supports search filtering and reset', async () => {
  localStorage.clear();
  resetAllSettings();
  render(<SettingsModal onClose={noClose} />, host);
  await waitFor(() => host.textContent?.includes('界面主题'));
  button('浅色').click();
  await waitFor(() => getSetting('theme') === 'light');
  assert.equal(localStorage.getItem('theme'), '"light"');

  // Switch to Git Workflow section and update pull strategy
  button('Git 工作流').click();
  await waitFor(() => host.textContent?.includes('Update Project (Ctrl+T) 默认整合策略'));
  button('Rebase').click();
  await waitFor(() => getSetting('updateStrategy') === 'rebase');

  // Search across sections for "Blame"
  const search = host.querySelector<HTMLInputElement>('[aria-label="搜索设置项"]')!;
  search.value = 'Blame';
  search.dispatchEvent(new window.Event('input', { bubbles: true }));
  await waitFor(() => host.textContent?.includes('默认显示 Inline Blame'));
  const blameSwitch = host.querySelector<HTMLButtonElement>('[role="switch"][aria-label="默认显示 Inline Blame"]')!;
  blameSwitch.click();
  await waitFor(() => getSetting('inlineBlame') === true);

  // Reset all settings to defaults
  button('恢复默认设置').click();
  await waitFor(() => [...host.querySelectorAll('button')].some((b) => b.textContent?.trim() === '确认重置'));
  button('确认重置').click();
  await waitFor(() => getSetting('theme') === 'dark' && getSetting('updateStrategy') === 'ff-only' && getSetting('inlineBlame') === false);
});

test('CommandPalette filters commands by keyword and executes selection with Enter', async () => {
  const ran: string[] = [];
  let closed = 0;
  render(
    <CommandPalette
      commands={[
        { id: 'shelf', label: 'Shelf 管理', category: '储藏', keywords: 'patch unshelve', run: () => ran.push('shelf') },
        { id: 'settings', label: '打开设置中心', category: '设置', keywords: 'theme', run: () => ran.push('settings') },
      ]}
      onClose={() => {
        closed++;
      }}
    />,
    host,
  );
  await waitFor(() => host.querySelector('[aria-label="搜索命令、工具或分支"]'));
  const input = host.querySelector<HTMLInputElement>('[aria-label="搜索命令、工具或分支"]')!;
  input.value = 'theme';
  input.dispatchEvent(new window.Event('input', { bubbles: true }));
  await waitFor(() => host.querySelectorAll('.command-palette-item').length === 1);
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  assert.deepEqual(ran, ['settings']);
  assert.equal(closed, 1);
});

test('ImageDiffView renders side-by-side and swipe modes with byte delta', async () => {
  render(
    <ImageDiffView
      image={{
        mime: 'image/png',
        beforeDataUrl: 'data:image/png;base64,AAAA',
        afterDataUrl: 'data:image/png;base64,BBBBBB',
        beforeBytes: 1024,
        afterBytes: 2048,
      }}
      labels={['HEAD', '工作区']}
    />,
    host,
  );
  await waitFor(() => host.querySelectorAll('img').length === 2);
  assert.ok(host.textContent?.includes('image/png'));
  assert.ok(host.textContent?.includes('+1.0 KB'));
  button('滑块对比').click();
  await waitFor(() => host.querySelector('input[type="range"]'));
});

test('InlineHunkDiff stages selected lines and requires confirmation before discarding a hunk', async () => {
  const calls: { cmd: string; args: any }[] = [];
  (globalThis as any).testBackend = async (cmd: string, args: any) => {
    calls.push({ cmd, args });
    if (cmd === 'preview_hunks') {
      return {
        path: 'src/a.ts',
        area: 'unstaged',
        fingerprint: 'fp-1',
        header: 'diff --git a/src/a.ts b/src/a.ts',
        hunks: ['@@ -1,2 +1,2 @@\n-const a = 1;\n+const a = 2;\n const b = 3;\n'],
      };
    }
    return undefined;
  };
  let mutated = 0;
  render(
    <InlineHunkDiff
      root="C:/repo"
      path="src/a.ts"
      area="unstaged"
      version={1}
      onMutated={() => {
        mutated++;
      }}
    />,
    host,
  );
  await waitFor(() => host.querySelectorAll('.inline-hunk-checkbox').length === 2);
  // Select the inserted line and stage selected lines
  host.querySelectorAll<HTMLInputElement>('.inline-hunk-checkbox')[1].click();
  await waitFor(() => [...host.querySelectorAll('button')].some((b) => b.textContent?.includes('暂存选中行 (1)')));
  button('暂存选中行 (1)').click();
  await waitFor(() => calls.some((c) => c.cmd === 'apply_hunk_lines'));
  await waitFor(() => !button('丢弃此块').disabled);
  const lineCall = calls.find((c) => c.cmd === 'apply_hunk_lines')!;
  assert.equal(lineCall.args.discard, false);
  assert.deepEqual(lineCall.args.selections, [{ hunk: 0, lines: [2] }]);
  assert.ok(mutated >= 1);

  // Discard requires explicit confirmation
  button('丢弃此块').click();
  await waitFor(() => [...host.querySelectorAll('button')].some((b) => b.textContent?.trim() === '确认丢弃此块'));
  assert.equal(calls.some((c) => c.cmd === 'apply_hunk'), false);
  button('确认丢弃此块').click();
  await waitFor(() => calls.some((c) => c.cmd === 'apply_hunk' && c.args.discard === true));
});

test('MaintenanceDialog previews clean, prunes remote, runs gc, and displays LFS status', async () => {
  const calls: { cmd: string; args: any }[] = [];
  (globalThis as any).testBackend = async (cmd: string, args: any) => {
    calls.push({ cmd, args });
    if (cmd === 'preview_clean') {
      return [
        { path: 'temp.log', ignored: false, directory: false },
        ...(args.includeIgnored ? [{ path: 'dist', ignored: true, directory: true }] : []),
      ];
    }
    if (cmd === 'execute_clean') return args.paths.length;
    if (cmd === 'remote_prune') return '已修剪 origin';
    if (cmd === 'run_git_gc') return '压缩完成';
    if (cmd === 'lfs_status') return { available: true, version: 'git-lfs/3.5.1', trackedPatterns: ['*.psd'], files: ['art.psd'] };
    if (cmd === 'lfs_action') return 'lfs pull ok';
    return undefined;
  };
  render(
    <MaintenanceDialog
      root="C:/repo"
      remotes={[{ name: 'origin', url: 'https://example.com/repo.git' }]}
      onClose={noClose}
      onChanged={noChange}
    />,
    host,
  );
  await waitFor(() => host.textContent?.includes('temp.log'));
  button('清理选中 (1)…').click();
  await waitFor(() => [...host.querySelectorAll('button')].some((b) => b.textContent?.trim() === '确认永久删除'));
  button('确认永久删除').click();
  await waitFor(() => calls.some((c) => c.cmd === 'execute_clean'));
  await waitFor(() => !button('远端修剪与 GC').disabled);

  button('远端修剪与 GC').click();
  await waitFor(() => host.textContent?.includes('origin'));
  button('Prune').click();
  await waitFor(() => calls.some((c) => c.cmd === 'remote_prune' && c.args.remote === 'origin'));
  await waitFor(() => !button('标准压缩 (git gc)').disabled);
  button('标准压缩 (git gc)').click();
  await waitFor(() => calls.some((c) => c.cmd === 'run_git_gc' && c.args.aggressive === false));
  await waitFor(() => !button('Git LFS').disabled);

  button('Git LFS').click();
  await waitFor(() => host.textContent?.includes('git-lfs/3.5.1'));
  button('LFS Pull').click();
  await waitFor(() => calls.some((c) => c.cmd === 'lfs_action' && c.args.action === 'pull'));
});

test('ShortcutsDialog and LogTable multi-commit Ctrl+Click selection work', async () => {
  render(<ShortcutsDialog onClose={noClose} />, host);
  await waitFor(() => host.textContent?.includes('Ctrl + F') && host.textContent?.includes('Alt + 1'));
  render(null, host);

  const commits = [
    { hash: '1'.repeat(40), parents: ['2'.repeat(40)], author: 'A', email: 'a@x', time: 100, subject: 'second', refs: ['HEAD -> main'] },
    { hash: '2'.repeat(40), parents: [], author: 'A', email: 'a@x', time: 90, subject: 'first', refs: [] },
  ];
  let multi: string[] = [];
  render(
    <LogTable
      commits={commits}
      selected={commits[0].hash}
      selectedHashes={multi}
      onSelect={() => {}}
      onMultiSelect={(next) => {
        multi = next;
      }}
    />,
    host,
  );
  const rows = host.querySelectorAll<HTMLElement>('.commit-row');
  assert.equal(rows.length, 2);
  rows[1].dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true }));
  assert.deepEqual(multi, [commits[0].hash, commits[1].hash]);
});

test('ShortcutsDialog closes on Ctrl+/ and CommandPalette supports multi-token, shortcut search, IME guard and Ctrl+Shift+P close', async () => {
  let shortcutsClosed = 0;
  render(<ShortcutsDialog onClose={() => { shortcutsClosed++; }} />, host);
  await waitFor(() => host.textContent?.includes('Ctrl + K / Ctrl + Shift + P') && host.textContent?.includes('Ctrl + T'));
  await tick();
  document.dispatchEvent(new KeyboardEvent('keydown', { key: '/', ctrlKey: true, bubbles: true }));
  assert.equal(shortcutsClosed, 1);
  render(null, host);

  const ran: string[] = [];
  let paletteClosed = 0;
  render(
    <CommandPalette
      commands={[
        { id: 'view-changes', label: '切换到「提交」视图', category: '视图与导航', shortcut: 'Alt+2', run: () => ran.push('view-changes') },
        { id: 'compare-feat', label: '比较分支：feature/auth ↔ 当前 HEAD', category: '分支比较', keywords: 'compare diff', run: () => ran.push('compare-feat') },
      ]}
      onClose={() => { paletteClosed++; }}
    />,
    host,
  );
  const input = host.querySelector<HTMLInputElement>('[aria-label="搜索命令、工具或分支"]')!;
  // Multi-token search across label + category
  input.value = '比较 auth';
  input.dispatchEvent(new window.Event('input', { bubbles: true }));
  await waitFor(() => host.querySelectorAll('.command-palette-item').length === 1);
  // IME composing Enter must NOT trigger command execution
  const composingEnter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true });
  Object.defineProperty(composingEnter, 'isComposing', { value: true });
  input.dispatchEvent(composingEnter);
  assert.deepEqual(ran, []);

  // Clear button resets query, then search by shortcut "Alt+2"
  button('清空命令搜索').click();
  await waitFor(() => host.querySelectorAll('.command-palette-item').length === 2);
  input.value = 'alt+2';
  input.dispatchEvent(new window.Event('input', { bubbles: true }));
  await waitFor(() => host.querySelectorAll('.command-palette-item').length === 1);
  // Ctrl+Shift+P toggles CommandPalette closed
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'P', ctrlKey: true, shiftKey: true, bubbles: true }));
  assert.equal(paletteClosed, 1);
});

test('GitConfigDialog retries failed reads, skips no-op writes, and guards against double submit', async () => {
  let failRead = true;
  const writes: any[] = [];
  const writeHold = deferred<void>();
  (globalThis as any).testBackend = async (cmd: string, args: any) => {
    if (cmd === 'read_git_config') {
      if (failRead) throw Error('config locked');
      return {
        local: { userName: writes.length ? 'Ming' : 'Old', userEmail: 'm@x.dev', autocrlf: '', pullRebase: '' },
        global: { userName: 'Global Ming', userEmail: 'g@x.dev', autocrlf: 'input', pullRebase: 'true' },
      };
    }
    if (cmd === 'update_git_config') {
      writes.push(args);
      return writeHold.promise;
    }
    return undefined;
  };
  render(<GitConfigDialog root="C:/repo" onClose={noClose} />, host);
  await waitFor(() => host.textContent?.includes('config locked'));
  assert.equal(button('保存配置').disabled, true);

  failRead = false;
  button('重新读取').click();
  await waitFor(() => host.querySelector<HTMLInputElement>('[aria-label="Git user.name"]')?.value === 'Old');

  // Submitting without edits skips update_git_config
  button('保存配置').click();
  await waitFor(() => host.textContent?.includes('配置未发生变更'));
  assert.equal(writes.length, 0);

  // Editing user.name and double-submitting writes only once with trimmed value
  const nameInput = host.querySelector<HTMLInputElement>('[aria-label="Git user.name"]')!;
  nameInput.value = '  Ming  ';
  nameInput.dispatchEvent(new window.Event('input', { bubbles: true }));
  await tick();
  const form = host.querySelector('form')!;
  form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0], { root: 'C:/repo', scope: 'local', key: 'user.name', value: 'Ming' });
  writeHold.resolve();
  await waitFor(() => host.textContent?.includes('已保存当前仓库 Git 配置'));
});

test('FileHistoryDialog guides empty initialPath, trims submitted path, and submits tree revision on Enter', async () => {
  const calls: { cmd: string; args: any }[] = [];
  (globalThis as any).testBackend = async (cmd: string, args: any) => {
    calls.push({ cmd, args });
    if (cmd === 'file_history') return { revision: 'HEAD', entries: [], hasMore: false };
    if (cmd === 'revision_tree') return { revision: args.revision, entries: [{ path: 'src/main.ts', mode: '100644', objectHash: 'a'.repeat(40), size: 42 }], truncated: false };
    return undefined;
  };
  render(<FileHistoryDialog root="C:/repo" initialPath="" onClose={noClose} />, host);
  await waitFor(() => host.textContent?.includes('请输入仓库相对文件路径'));
  assert.equal(calls.length, 0);

  const pathInput = host.querySelector<HTMLInputElement>('[aria-label="历史文件路径"]')!;
  pathInput.value = '  src/App.tsx  ';
  pathInput.dispatchEvent(new window.Event('input', { bubbles: true }));
  await tick();
  host.querySelector('form')!.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  await waitFor(() => calls.some((c) => c.cmd === 'file_history' && c.args.path === 'src/App.tsx'));

  button('浏览提交文件树').click();
  await waitFor(() => host.querySelector('[aria-label="文件树提交 Revision"]'));
  const revInput = host.querySelector<HTMLInputElement>('[aria-label="文件树提交 Revision"]')!;
  revInput.value = '  v1.2.0  ';
  revInput.dispatchEvent(new window.Event('input', { bubbles: true }));
  await tick();
  host.querySelector('form')!.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  await waitFor(() => calls.some((c) => c.cmd === 'revision_tree' && c.args.revision === 'v1.2.0'));

  const filterInput = host.querySelector<HTMLInputElement>('[aria-label="过滤提交文件树"]')!;
  filterInput.value = 'nonexistent';
  filterInput.dispatchEvent(new window.Event('input', { bubbles: true }));
  await waitFor(() => host.textContent?.includes('未找到匹配 “nonexistent” 的文件'));
});

test('CompareView distinguishes commit comparison empty state and filters/navigates >5 files', async () => {
  let changes: any[] = [];
  (globalThis as any).testBackend = async (cmd: string) => {
    if (cmd === 'compare_revisions') {
      return { base: 'a'.repeat(40), target: 'b'.repeat(40), baseName: 'aaaa', targetName: 'bbbb', baseOnly: 0, targetOnly: 1, changes };
    }
    if (cmd === 'read_diff') {
      return { binary: false, before: '', after: '', editable: false, truncated: false, tooLarge: false, totalLines: 0 };
    }
    return undefined;
  };
  render(<CompareView root="C:/repo" base={'a'.repeat(40)} branch={'b'.repeat(40)} onClose={noClose} />, host);
  await waitFor(() => host.textContent?.includes('两个提交的文件内容相同'));
  render(null, host);

  changes = Array.from({ length: 6 }, (_, idx) => ({ path: `src/file-${idx}.ts`, oldPath: null, index: 'M', workTree: ' ', conflict: false }));
  render(<CompareView root="C:/repo" base={'a'.repeat(40)} branch={'b'.repeat(40)} onClose={noClose} />, host);
  await waitFor(() => host.querySelector('[aria-label="筛选比较变更文件"]'));
  const listbox = host.querySelector<HTMLElement>('[aria-label="分支变更文件"]')!;
  assert.equal(host.querySelector('.comparison-file.selected .ellipsis')?.textContent?.trim(), 'src/file-0.ts');
  listbox.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
  await waitFor(() => host.querySelector('.comparison-file.selected .ellipsis')?.textContent?.trim() === 'src/file-1.ts');

  const filter = host.querySelector<HTMLInputElement>('[aria-label="筛选比较变更文件"]')!;
  filter.value = 'file-5';
  filter.dispatchEvent(new window.Event('input', { bubbles: true }));
  await waitFor(() => host.querySelectorAll('.comparison-file').length === 1);
  assert.equal(host.querySelector('.comparison-file.selected .ellipsis')?.textContent?.trim(), 'src/file-5.ts');
});

test('RepositoryManager shows empty states and submits tag creation on Enter', async () => {
  const calls: { cmd: string; args: any }[] = [];
  (globalThis as any).testBackend = async (cmd: string, args: any) => {
    calls.push({ cmd, args });
    if (cmd === 'repository_management') {
      return {
        status: {
          repository: { root: 'C:/repo', name: 'repo', head: 'a'.repeat(40), branch: 'main', upstream: null, ahead: 0, behind: 0, operation: 'none' },
          changes: [],
          branches: [{ name: 'main', full: 'refs/heads/main', current: true, remote: false, upstream: null, ahead: 0, behind: 0, hash: 'a'.repeat(40) }],
          stashes: [],
          remotes: [],
        },
        tags: [],
        remotes: [],
      };
    }
    if (cmd === 'shelf_list') return [];
    if (cmd === 'edit_ref') return undefined;
    return undefined;
  };
  render(<RepositoryManager root="C:/repo" initialTab="tags" onClose={noClose} onChanged={noChange} />, host);
  await waitFor(() => host.textContent?.includes('当前仓库暂无标签'));
  const tagInput = host.querySelector<HTMLInputElement>('[aria-label="新标签名称"]')!;
  tagInput.value = 'v0.6.0';
  tagInput.dispatchEvent(new window.Event('input', { bubbles: true }));
  await waitFor(() => !button('创建轻量标签').disabled);
  tagInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await waitFor(() => calls.some((c) => c.cmd === 'edit_ref' && c.args.request.action === 'tag-create' && c.args.request.name === 'v0.6.0'));
  await waitFor(() => !button('Shelf 管理').disabled);

  button('Shelf 管理').click();
  await waitFor(() => host.textContent?.includes('当前没有活动 Shelf'));
});

test('App isolates commit flags across repository switches, prunes stale selectedCommits, and falls back smoothly on Ctrl+G / Locate HEAD', async () => {
  localStorage.clear();
  resetAllSettings();
  const headA = '1'.repeat(40);
  const oldA = '2'.repeat(40);
  const featHash = '3'.repeat(40);
  const headB = '9'.repeat(40);
  const makeStatus = (rootPath: string, head: string) => ({
    repository: { root: rootPath, name: rootPath.split('/').pop()!, head, branch: 'main', upstream: null, ahead: 0, behind: 0, operation: 'none' },
    changes: [{ path: 'a.txt', oldPath: null, index: 'M', workTree: ' ', conflict: false }],
    branches: [
      { name: 'main', full: 'refs/heads/main', current: true, remote: false, upstream: null, ahead: 0, behind: 0, hash: head },
      { name: 'feature/deep', full: 'refs/heads/feature/deep', current: false, remote: false, upstream: null, ahead: 0, behind: 0, hash: featHash },
    ],
    stashes: [],
    remotes: [],
  });
  const logQueries: any[] = [];
  (globalThis as any).testBackend = async (cmd: string, args: any) => {
    if (cmd === 'initial_repository') return 'C:/repo-a';
    if (cmd === 'open_repository') return makeStatus(args.path, args.path === 'C:/repo-b' ? headB : headA);
    if (cmd === 'repository_status') return makeStatus(args.root, args.root === 'C:/repo-b' ? headB : headA);
    if (cmd === 'recovery_overview') return { operation: 'none', current: null, progress: null, reason: '', records: [] };
    if (cmd === 'read_commit_template') return '';
    if (cmd === 'close_repository') return undefined;
    if (cmd === 'read_log') {
      logQueries.push(args.query);
      if (args.root === 'C:/repo-b') {
        return { commits: [{ hash: headB, parents: [], author: 'B', email: 'b@x', time: 200, subject: 'repo b head', refs: ['HEAD -> main'] }], hasMore: false };
      }
      if (args.query.branch === 'refs/heads/feature/deep') {
        return { commits: [{ hash: featHash, parents: [oldA], author: 'A', email: 'a@x', time: 150, subject: 'deep feature tip', refs: ['feature/deep'] }], hasMore: false };
      }
      if (args.query.offset > 0) {
        return { commits: [{ hash: oldA, parents: [], author: 'A', email: 'a@x', time: 90, subject: 'page 2 commit', refs: [] }], hasMore: false };
      }
      return {
        commits: [
          { hash: headA, parents: [oldA], author: 'A', email: 'a@x', time: 100, subject: 'head commit', refs: ['HEAD -> main'] },
          { hash: oldA, parents: [], author: 'A', email: 'a@x', time: 90, subject: 'first commit', refs: [] },
        ],
        hasMore: true,
      };
    }
    if (cmd === 'commit_details') {
      return { commit: { hash: args.revision, parents: [], author: 'A', email: 'a@x', time: 100, subject: 'detail', refs: [] }, body: '', changes: [] };
    }
    if (cmd === 'create_commit') return args;
    return undefined;
  };

  render(<App />, host);
  await waitFor(() => host.querySelectorAll('.commit-row').length === 2);

  // 1. Multi-select 2 commits on Page 1, then turn to Page 2 -> ghost selection is pruned
  const rows = host.querySelectorAll<HTMLElement>('.commit-row');
  rows[1].dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true }));
  await waitFor(() => host.textContent?.includes('已多选 2 个提交'));
  button('下一页提交').click();
  await waitFor(() => host.querySelectorAll('.commit-row').length === 1 && !host.textContent?.includes('已多选 2 个提交'));

  // 2. Ctrl+G jump to branch not on current page falls back to filtering that branch & locating its tip
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'g', ctrlKey: true, bubbles: true }));
  await waitFor(() => host.querySelector('.log-jump-bar input'));
  const jumpInput = host.querySelector<HTMLInputElement>('.log-jump-bar input')!;
  jumpInput.value = 'feature/deep';
  jumpInput.dispatchEvent(new window.Event('input', { bubbles: true }));
  await waitFor(() => !button('定位').disabled);
  button('定位').click();
  await waitFor(() => logQueries.some((q) => q.branch === 'refs/heads/feature/deep') && host.textContent?.includes('deep feature tip'));

  // 3. Clicking "定位 HEAD" while filtered to feature/deep clears branch filter and returns to HEAD
  button('定位 HEAD').click();
  await waitFor(() => logQueries.at(-1)?.branch === '' && logQueries.at(-1)?.offset === 0 && host.textContent?.includes('head commit'));

  // 4. Ctrl+Shift+P opens CommandPalette and switches to Commit view
  const paletteItem = (label: string) => {
    const el = [...host.querySelectorAll<HTMLButtonElement>('.command-palette-item')].find((b) =>
      b.textContent?.includes(label),
    );
    assert.ok(el, `palette item ${label}`);
    return el;
  };
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'P', ctrlKey: true, shiftKey: true, bubbles: true }));
  await waitFor(() => host.querySelector('.command-palette-modal'));
  assert.ok(host.textContent?.includes('撤销上次提交'));
  assert.ok(host.textContent?.includes('比较分支：feature/deep'));
  paletteItem('切换到「提交」视图').click();
  await waitFor(() => host.querySelector('#commit-message'));

  // 5. Enable --no-verify / --signoff / -S in Repo A, then open Repo B -> flags reset cleanly!
  const findCheckbox = (label: string) => {
    const lbl = [...host.querySelectorAll('label')].find((el) => el.textContent?.includes(label));
    assert.ok(lbl, `checkbox label ${label}`);
    return lbl.querySelector('input[type="checkbox"]')!;
  };
  findCheckbox('跳过钩子').click();
  findCheckbox('Signed-off-by').click();
  findCheckbox('签名 (-S)').click();
  await waitFor(() => findCheckbox('跳过钩子').checked && findCheckbox('Signed-off-by').checked && findCheckbox('签名 (-S)').checked);

  // Open Repo B via mocked dialog
  (globalThis as any).testDialog = async () => 'C:/repo-b';
  try {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'P', ctrlKey: true, shiftKey: true, bubbles: true }));
    await waitFor(() => host.querySelector('.command-palette-modal'));
    paletteItem('新增仓库标签…').click();
    await waitFor(() => host.textContent?.includes('C:/repo-b'));
    assert.equal(findCheckbox('跳过钩子').checked, false);
    assert.equal(findCheckbox('Signed-off-by').checked, false);
    assert.equal(findCheckbox('签名 (-S)').checked, false);
  } finally {
    delete (globalThis as any).testDialog;
  }
});
