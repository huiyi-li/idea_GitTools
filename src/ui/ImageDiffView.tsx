import { useState } from 'preact/hooks';
import type { ImageDiff } from '../api';

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function ImageDiffView({
  image,
  labels,
}: {
  image: ImageDiff;
  labels?: [string, string];
}) {
  const [mode, setMode] = useState<'side' | 'swipe'>('side');
  const [splitPct, setSplitPct] = useState(50);
  const [beforeDim, setBeforeDim] = useState<{ w: number; h: number } | null>(null);
  const [afterDim, setAfterDim] = useState<{ w: number; h: number } | null>(null);
  const canSwipe = Boolean(image.beforeDataUrl && image.afterDataUrl);
  const delta = image.afterBytes - image.beforeBytes;
  const deltaLabel =
    delta === 0
      ? '大小不变'
      : `${delta > 0 ? '+' : '-'}${formatBytes(Math.abs(delta))}`;

  return (
    <div class="image-diff-view">
      <div class="image-diff-toolbar">
        <div class="diff-mode-toggle" role="group" aria-label="图片对比模式">
          <button
            type="button"
            class={mode === 'side' ? 'active' : ''}
            aria-pressed={mode === 'side'}
            onClick={() => setMode('side')}
          >
            并排对比
          </button>
          <button
            type="button"
            class={mode === 'swipe' ? 'active' : ''}
            aria-pressed={mode === 'swipe'}
            disabled={!canSwipe}
            title={canSwipe ? '拖动滑块叠加对比前后图片' : '需要前后均存在图片才可使用滑块对比'}
            onClick={() => setMode('swipe')}
          >
            滑块对比
          </button>
        </div>
        <span class="muted">
          {image.mime} · {formatBytes(image.beforeBytes)} → {formatBytes(image.afterBytes)} ({deltaLabel})
        </span>
        {mode === 'swipe' && canSwipe && (
          <label class="image-diff-slider-label">
            滑块 {splitPct}%
            <input
              type="range"
              min={0}
              max={100}
              value={splitPct}
              onInput={(e) => setSplitPct(Number(e.currentTarget.value))}
            />
          </label>
        )}
      </div>

      {mode === 'swipe' && canSwipe ? (
        <div class="image-diff-swipe-stage">
          <div class="image-diff-swipe-frame">
            <img
              src={image.afterDataUrl!}
              alt={labels?.[1] ?? '修改后'}
              class="image-diff-img"
            />
            <div class="image-diff-swipe-overlay" style={{ width: `${splitPct}%` }}>
              <img
                src={image.beforeDataUrl!}
                alt={labels?.[0] ?? '修改前'}
                class="image-diff-img"
              />
            </div>
            <div class="image-diff-swipe-divider" style={{ left: `${splitPct}%` }} />
          </div>
          <div class="image-diff-swipe-legend muted">
            <span>左：{labels?.[0] ?? '修改前'} {beforeDim ? `(${beforeDim.w}×${beforeDim.h})` : ''}</span>
            <span>右：{labels?.[1] ?? '修改后'} {afterDim ? `(${afterDim.w}×${afterDim.h})` : ''}</span>
          </div>
        </div>
      ) : (
        <div class="image-diff-grid">
          <div class="image-diff-pane">
            <div class="image-diff-pane-header">
              <span>{labels?.[0] ?? '修改前'}</span>
              <span class="muted">
                {image.beforeDataUrl
                  ? `${beforeDim ? `${beforeDim.w}×${beforeDim.h} · ` : ''}${formatBytes(image.beforeBytes)}`
                  : '无（新增图片）'}
              </span>
            </div>
            <div class="image-diff-canvas">
              {image.beforeDataUrl ? (
                <img
                  src={image.beforeDataUrl}
                  alt={labels?.[0] ?? '修改前'}
                  class="image-diff-img"
                  onLoad={(e) =>
                    setBeforeDim({
                      w: e.currentTarget.naturalWidth,
                      h: e.currentTarget.naturalHeight,
                    })
                  }
                />
              ) : (
                <span class="muted">修改前不存在</span>
              )}
            </div>
          </div>
          <div class="image-diff-pane">
            <div class="image-diff-pane-header">
              <span>{labels?.[1] ?? '修改后'}</span>
              <span class="muted">
                {image.afterDataUrl
                  ? `${afterDim ? `${afterDim.w}×${afterDim.h} · ` : ''}${formatBytes(image.afterBytes)}`
                  : '无（已删除图片）'}
              </span>
            </div>
            <div class="image-diff-canvas">
              {image.afterDataUrl ? (
                <img
                  src={image.afterDataUrl}
                  alt={labels?.[1] ?? '修改后'}
                  class="image-diff-img"
                  onLoad={(e) =>
                    setAfterDim({
                      w: e.currentTarget.naturalWidth,
                      h: e.currentTarget.naturalHeight,
                    })
                  }
                />
              ) : (
                <span class="muted">修改后已删除</span>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
