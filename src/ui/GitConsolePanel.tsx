import { useEffect, useRef, useState } from 'preact/hooks';
import { listen } from '@tauri-apps/api/event';
import { ToolButton } from './controls';

const MAX_LINES = 120;

export function GitConsolePanel({
  open,
  onClose,
  onError,
}: {
  open: boolean;
  onClose: () => void;
  onError?: (message: string) => void;
}) {
  const bufferRef = useRef<string[]>([]);
  const openRef = useRef(open);
  openRef.current = open;
  const [lines, setLines] = useState<string[]>([]);
  const flushTimer = useRef<ReturnType<typeof setTimeout> | undefined>();
  const preRef = useRef<HTMLPreElement>(null);
  const stickBottomRef = useRef(true);

  useEffect(() => {
    if (open) {
      stickBottomRef.current = true;
      setLines([...bufferRef.current]);
    }
  }, [open]);

  useEffect(() => {
    if (open && stickBottomRef.current && preRef.current) {
      preRef.current.scrollTop = preRef.current.scrollHeight;
    }
  }, [lines, open]);

  useEffect(() => {
    let disposed = false;
    const subscription = listen<string>('git-console', (event) => {
      if (disposed) return;
      const next = bufferRef.current;
      next.push(event.payload.slice(0, 4096));
      if (next.length > MAX_LINES) next.splice(0, next.length - MAX_LINES);
      if (openRef.current && !flushTimer.current) {
        flushTimer.current = setTimeout(() => {
          flushTimer.current = undefined;
          if (!disposed && openRef.current) setLines([...bufferRef.current]);
        }, 80);
      }
    });
    void subscription.catch((e) => {
      if (!disposed) onError?.(String(e));
    });
    return () => {
      disposed = true;
      if (flushTimer.current) {
        clearTimeout(flushTimer.current);
        flushTimer.current = undefined;
      }
      void subscription.then((unlisten) => unlisten()).catch(() => {});
    };
  }, []);

  if (!open) return null;

  return (
    <section class="console">
      <div class="panel-heading">
        <span>Console</span>
        <span class="spacer" />
        <button
          onClick={() => {
            bufferRef.current = [];
            setLines([]);
          }}
        >
          清空
        </button>
        <ToolButton icon="general/close" label="关闭 Console" onClick={onClose} />
      </div>
      {lines.length ? (
        <pre
          ref={preRef}
          class="selectable"
          role="log"
          aria-label="Git 命令输出"
          onScroll={(e) => {
            const el = e.currentTarget;
            stickBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 24;
          }}
        >
          {lines.join('\n')}
        </pre>
      ) : (
        <div class="empty small">暂无 Git 命令输出</div>
      )}
    </section>
  );
}
