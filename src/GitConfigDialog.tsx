import { useEffect, useRef, useState } from 'preact/hooks';
import { call, type GitConfigSummary, type GitConfigValues } from './api';
import { Modal } from './ui/controls';

const EMPTY: GitConfigValues = {
  userName: '',
  userEmail: '',
  autocrlf: '',
  pullRebase: '',
};

export function GitConfigDialog({
  root,
  onClose,
}: {
  root: string;
  onClose: () => void;
}) {
  const [scope, setScope] = useState<'local' | 'global'>('local');
  const [summary, setSummary] = useState<GitConfigSummary | null>(null);
  const [draft, setDraft] = useState<GitConfigValues>(EMPTY);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const gate = useRef(false);
  const readGen = useRef(0);
  const scopeRef = useRef(scope);
  scopeRef.current = scope;

  async function load() {
    if (gate.current) return;
    const id = ++readGen.current;
    gate.current = true;
    setBusy(true);
    setError('');
    try {
      const next = await call<GitConfigSummary>('read_git_config', { root });
      if (readGen.current !== id) return;
      setSummary(next);
      setDraft(next[scopeRef.current]);
    } catch (e) {
      if (readGen.current === id) setError(String(e));
    } finally {
      if (readGen.current === id) {
        gate.current = false;
        setBusy(false);
      }
    }
  }

  useEffect(() => {
    gate.current = false;
    setSummary(null);
    setDraft(EMPTY);
    setNotice('');
    void load();
    return () => {
      readGen.current++;
      gate.current = false;
    };
  }, [root]);

  useEffect(() => {
    if (summary) setDraft(summary[scope]);
  }, [scope, summary]);

  async function save(event: Event) {
    event.preventDefault();
    if (!summary || busy || gate.current) return;
    const id = ++readGen.current;
    gate.current = true;
    setBusy(true);
    setError('');
    setNotice('');
    const current = summary[scope];
    const pairs: [string, string, string][] = [
      ['user.name', current.userName, draft.userName],
      ['user.email', current.userEmail, draft.userEmail],
      ['core.autocrlf', current.autocrlf, draft.autocrlf],
      ['pull.rebase', current.pullRebase, draft.pullRebase],
    ];
    try {
      let updated = 0;
      for (const [key, before, after] of pairs) {
        if (before.trim() !== after.trim()) {
          await call('update_git_config', { root, scope, key, value: after.trim() });
          updated++;
        }
      }
      if (!updated) {
        setNotice('配置未发生变更');
        return;
      }
      const fresh = await call<GitConfigSummary>('read_git_config', { root });
      if (readGen.current !== id) return;
      setSummary(fresh);
      setDraft(fresh[scope]);
      setNotice(scope === 'local' ? '已保存当前仓库 Git 配置' : '已保存全局 Git 配置');
    } catch (e) {
      if (readGen.current === id) setError(String(e));
    } finally {
      if (readGen.current === id) {
        gate.current = false;
        setBusy(false);
      }
    }
  }

  return (
    <Modal title="Git 身份与基础配置" busy={busy} onClose={onClose} class="transport-dialog">
      <h2>Git 身份与基础配置</h2>
      <p class="utility-root mono selectable">{root}</p>
      <div class="inline-actions modal-tab-bar">
        <div class="ui-segmented" role="tablist" aria-label="Git 配置作用域">
          <button
            type="button"
            class="ui-segmented-option"
            aria-pressed={scope === 'local'}
            aria-checked={scope === 'local'}
            disabled={busy}
            onClick={() => {
              setScope('local');
              setNotice('');
            }}
          >
            当前仓库 (Local)
          </button>
          <button
            type="button"
            class="ui-segmented-option"
            aria-pressed={scope === 'global'}
            aria-checked={scope === 'global'}
            disabled={busy}
            onClick={() => {
              setScope('global');
              setNotice('');
            }}
          >
            全局默认 (Global)
          </button>
        </div>
      </div>
      <form class="transport-form" onSubmit={(e) => void save(e)}>
        <label>
          提交作者名称 (user.name)
          <input
            aria-label="Git user.name"
            value={draft.userName}
            disabled={busy}
            placeholder={
              scope === 'local' && summary?.global.userName
                ? `继承全局：${summary.global.userName}`
                : '例如 Zhang San'
            }
            onInput={(e) => setDraft({ ...draft, userName: e.currentTarget.value })}
          />
        </label>
        <label>
          提交作者邮箱 (user.email)
          <input
            aria-label="Git user.email"
            value={draft.userEmail}
            disabled={busy}
            placeholder={
              scope === 'local' && summary?.global.userEmail
                ? `继承全局：${summary.global.userEmail}`
                : '例如 name@example.com'
            }
            onInput={(e) => setDraft({ ...draft, userEmail: e.currentTarget.value })}
          />
        </label>
        <label>
          换行符策略 (core.autocrlf)
          <select
            aria-label="Git core.autocrlf"
            value={draft.autocrlf}
            disabled={busy}
            onChange={(e) => setDraft({ ...draft, autocrlf: e.currentTarget.value })}
          >
            <option value="">默认 / 继承上级</option>
            <option value="true">true（检出 CRLF，提交 LF）</option>
            <option value="input">input（提交时转 LF，检出不转换）</option>
            <option value="false">false（保持原始换行符）</option>
          </select>
        </label>
        <label>
          拉取默认整合方式 (pull.rebase)
          <select
            aria-label="Git pull.rebase"
            value={draft.pullRebase}
            disabled={busy}
            onChange={(e) => setDraft({ ...draft, pullRebase: e.currentTarget.value })}
          >
            <option value="">默认 / 继承上级</option>
            <option value="false">false（Merge 合并）</option>
            <option value="true">true（Rebase 变基）</option>
            <option value="merges">merges（保留合并提交的 Rebase）</option>
          </select>
        </label>
        <p class="muted">清空某项并保存将清除该作用域下的对应配置，恢复继承上级设置。</p>
        {notice && <p role="status">{notice}</p>}
        {error && (
          <p class="error-text" role="alert">
            {error}
          </p>
        )}
        <div class="modal-actions">
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setNotice('');
              void load();
            }}
          >
            重新读取
          </button>
          <span class="spacer" />
          <button type="button" disabled={busy} onClick={onClose}>
            关闭
          </button>
          <button type="submit" class="primary" disabled={busy || !summary}>
            保存配置
          </button>
        </div>
      </form>
    </Modal>
  );
}
