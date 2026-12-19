import { useEffect } from 'preact/hooks';
import { Modal, ToolButton } from './ui/controls';

const SHORTCUT_GROUPS: { title: string; items: { keys: string; desc: string }[] }[] = [
  {
    title: '全局导航与工作台',
    items: [
      { keys: 'Ctrl + K / Ctrl + Shift + P', desc: '打开命令面板' },
      { keys: 'Ctrl + O', desc: '打开本地 Git 仓库 / 工作区' },
      { keys: 'Ctrl + T', desc: '更新项目 (Pull / Auto-Shelf)' },
      { keys: 'Ctrl + ,', desc: '打开设置中心' },
      { keys: 'Alt + 1', desc: '切换到「日志」视图' },
      { keys: 'Alt + 2', desc: '切换到「提交」视图' },
      { keys: 'Ctrl + Tab / Ctrl + 1..9', desc: '在已打开的多个仓库标签间切换' },
      { keys: 'Ctrl + W', desc: '关闭当前仓库标签' },
      { keys: 'F5', desc: '刷新当前仓库状态与日志' },
      { keys: 'Ctrl + / 或 ?', desc: '打开 / 关闭快捷键速查面板' },
      { keys: 'Esc', desc: '关闭当前弹窗、菜单或查找条' },
    ],
  },
  {
    title: '提交与变更列表',
    items: [
      { keys: 'Ctrl + Enter', desc: '在提交页提交当前暂存内容' },
      { keys: '双击文件行', desc: '快速暂存 / 取消暂存该文件' },
      { keys: 'Ctrl + 单击 / Shift + 单击', desc: '多选文件进行批量暂存、取消暂存或放弃更改' },
      { keys: '右键文件行', desc: '打开文件历史、Blame、本地历史、复制路径或恢复历史版本' },
    ],
  },
  {
    title: 'Diff 差异与合并视图',
    items: [
      { keys: 'F7 / Shift + F7', desc: '跳转到下一处 / 上一处差异' },
      { keys: 'Ctrl + F', desc: '在当前 Diff 视图中查找代码' },
      { keys: 'Ctrl + S', desc: '保存轻量编辑模式下的工作区修改' },
      { keys: '单栏 + 分块暂存', desc: '直接在 Diff 视图中按块或按行暂存 / 丢弃' },
    ],
  },
  {
    title: '日志与提交图',
    items: [
      { keys: 'Ctrl + G', desc: '在日志中跳转到指定提交 / 分支 / 标签' },
      { keys: 'Ctrl + L', desc: '聚焦提交日志搜索框' },
      { keys: 'Ctrl + 单击 2 个提交', desc: '直接对比任意两个提交之间的完整文件差异' },
      { keys: 'Shift + 单击多个提交', desc: '批量选择连续提交执行 Cherry-pick' },
      { keys: '↑ / ↓', desc: '在提交日志列表中上下移动选择' },
      { keys: '右键提交或分支徽章', desc: '签出、合并、变基、Reset、创建标签或复制提交说明' },
    ],
  },
];

export function ShortcutsDialog({ onClose }: { onClose: () => void }) {
  useEffect(() => {
    const handleKey = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key === '/') {
        event.preventDefault();
        onClose();
      }
    };
    document.addEventListener('keydown', handleKey);
    return () => document.removeEventListener('keydown', handleKey);
  }, [onClose]);

  return (
    <Modal title="快捷键速查" onClose={onClose} class="utility-dialog shortcuts-dialog">
      <header class="utility-heading">
        <div>
          <h2>快捷键速查</h2>
          <p class="muted">纯键盘高效操作指南（macOS 下 Ctrl 对应 Cmd）。</p>
        </div>
        <ToolButton icon="general/close" label="关闭快捷键速查" onClick={onClose} />
      </header>
      <div class="shortcuts-grid">
        {SHORTCUT_GROUPS.map((group) => (
          <section class="shortcuts-group" key={group.title}>
            <h3>{group.title}</h3>
            <ul>
              {group.items.map((item) => (
                <li key={item.keys}>
                  <kbd class="mono">{item.keys}</kbd>
                  <span>{item.desc}</span>
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
      <footer class="modal-actions">
        <span class="spacer" />
        <button type="button" class="primary" onClick={onClose}>知道了</button>
      </footer>
    </Modal>
  );
}
