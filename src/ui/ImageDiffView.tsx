import { useEffect, useRef, useState } from 'preact/hooks';
import type { ImageDiff } from '../api';

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

type ImageZoom = 'fit' | 0.5 | 1 | 2;

const ZOOM_OPTIONS: { value: ImageZoom; label: string; title: string }[] = [
  { value: 'fit', label: '适应窗口', title: '自动缩放以完整显示在视图内' },
  { value: 0.5, label: '50%', title: '按原始像素 50% 查看' },
  { value: 1, label: '100%', title: '按 1:1 原始像素查看' },
  { value: 2, label: '200%', title: '放大至 200% 查看像素细节' },
];

export function ImageDiffView({
  image,
  labels,
}: {
  image: ImageDiff;
  labels?: [string, string];
}) {
  const [mode, setMode] = useState<'side' | 'swipe'>('side');
  const [zoom, setZoom] = useState<ImageZoom>('fit');
  const [splitPct, setSplitPct] = useState(50);
  const [beforeDim, setBeforeDim] = useState<{ w: number; h: number } | null>(null);
  const [afterDim, setAfterDim] = useState<{ w: number; h: number } | null>(null);
  const [beforeError, setBeforeError] = useState(false);
  const [afterError, setAfterError] = useState(false);
  const beforeImgRef = useRef<HTMLImageElement>(null);
  const afterImgRef = useRef<HTMLImageElement>(null);
  const swipeFrameRef = useRef<HTMLDivElement>(null);
  const draggingPointerRef = useRef<number | null>(null);

  const hasAnyImage = Boolean(image.beforeDataUrl || image.afterDataUrl);
  const canSwipe = Boolean(image.beforeDataUrl && image.afterDataUrl && !beforeError && !afterError);
  const effectiveMode = mode === 'swipe' && canSwipe ? 'swipe' : 'side';

  const prevUrlsRef = useRef({
    before: image.beforeDataUrl,
    after: image.afterDataUrl,
  });

  useEffect(() => {
    const prev = prevUrlsRef.current;
    const beforeChanged = prev.before !== image.beforeDataUrl;
    const afterChanged = prev.after !== image.afterDataUrl;
    if (beforeChanged || afterChanged) {
      prevUrlsRef.current = {
        before: image.beforeDataUrl,
        after: image.afterDataUrl,
      };
      if (beforeChanged) {
        setBeforeDim(null);
        setBeforeError(false);
      }
      if (afterChanged) {
        setAfterDim(null);
        setAfterError(false);
      }
      if (!image.beforeDataUrl || !image.afterDataUrl) {
        setMode('side');
      }
    }
    if (beforeImgRef.current && beforeImgRef.current.naturalWidth > 0 && beforeImgRef.current.naturalHeight > 0) {
      setBeforeDim({ w: beforeImgRef.current.naturalWidth, h: beforeImgRef.current.naturalHeight });
    }
    if (afterImgRef.current && afterImgRef.current.naturalWidth > 0 && afterImgRef.current.naturalHeight > 0) {
      setAfterDim({ w: afterImgRef.current.naturalWidth, h: afterImgRef.current.naturalHeight });
    }
  }, [image.beforeDataUrl, image.afterDataUrl]);

  useEffect(
    () => () => {
      // Release decoded image bitmap buffers immediately on unmount
      if (beforeImgRef.current) beforeImgRef.current.removeAttribute('src');
      if (afterImgRef.current) afterImgRef.current.removeAttribute('src');
    },
    [],
  );

  const delta = image.afterBytes - image.beforeBytes;
  const deltaLabel =
    delta === 0
      ? '大小不变'
      : `${delta > 0 ? '+' : '-'}${formatBytes(Math.abs(delta))}`;

  const hasDimensionMismatch = Boolean(
    beforeDim &&
      afterDim &&
      (beforeDim.w !== afterDim.w || beforeDim.h !== afterDim.h),
  );

  function handleImageLoad(
    side: 'before' | 'after',
    el: HTMLImageElement,
  ) {
    if (el.naturalWidth > 0 && el.naturalHeight > 0) {
      const dim = { w: el.naturalWidth, h: el.naturalHeight };
      if (side === 'before') setBeforeDim(dim);
      else setAfterDim(dim);
    }
  }

  function buildSingleImgStyle(dim: { w: number; h: number } | null) {
    if (zoom === 'fit') return undefined;
    if (dim && dim.w > 0 && dim.h > 0) {
      return {
        width: `${Math.max(1, Math.round(dim.w * zoom))}px`,
        height: `${Math.max(1, Math.round(dim.h * zoom))}px`,
        maxWidth: 'none',
        maxHeight: 'none',
      };
    }
    return {
      maxWidth: 'none',
      maxHeight: 'none',
      transform: zoom !== 1 ? `scale(${zoom})` : undefined,
      transformOrigin: 'center center',
    };
  }

  function updateSplitFromClientX(clientX: number) {
    const rect = swipeFrameRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return;
    const pct = Math.max(0, Math.min(100, Math.round(((clientX - rect.left) / rect.width) * 100)));
    setSplitPct(pct);
  }

  const bothDimsKnown = Boolean(
    beforeDim && afterDim && beforeDim.w > 0 && beforeDim.h > 0 && afterDim.w > 0 && afterDim.h > 0,
  );
  const maxW = bothDimsKnown ? Math.max(beforeDim!.w, afterDim!.w) : 0;
  const maxH = bothDimsKnown ? Math.max(beforeDim!.h, afterDim!.h) : 0;

  const swipeFrameStyle = (() => {
    if (!bothDimsKnown) return undefined;
    if (zoom === 'fit') {
      return {
        aspectRatio: `${maxW} / ${maxH}`,
        width: `min(100%, ${maxW}px)`,
        maxHeight: '60vh',
      };
    }
    return {
      width: `${Math.max(1, Math.round(maxW * zoom))}px`,
      height: `${Math.max(1, Math.round(maxH * zoom))}px`,
    };
  })();

  function buildSwipeImgStyle(dim: { w: number; h: number } | null) {
    if (!bothDimsKnown || !dim) return buildSingleImgStyle(dim);
    if (zoom === 'fit') {
      return {
        width: `${(dim.w / maxW) * 100}%`,
        height: `${(dim.h / maxH) * 100}%`,
        maxWidth: 'none',
        maxHeight: 'none',
      };
    }
    return {
      width: `${Math.max(1, Math.round(dim.w * zoom))}px`,
      height: `${Math.max(1, Math.round(dim.h * zoom))}px`,
      maxWidth: 'none',
      maxHeight: 'none',
    };
  }

  const imgClass = `image-diff-img${zoom === 2 ? ' is-pixelated' : ''}`;

  return (
    <div class="image-diff-view">
      <div class="image-diff-toolbar">
        <div class="diff-mode-toggle" role="group" aria-label="图片对比模式">
          <button
            type="button"
            class={effectiveMode === 'side' ? 'active' : ''}
            aria-pressed={effectiveMode === 'side'}
            onClick={() => setMode('side')}
          >
            并排对比
          </button>
          <button
            type="button"
            class={effectiveMode === 'swipe' ? 'active' : ''}
            aria-pressed={effectiveMode === 'swipe'}
            disabled={!canSwipe}
            title={canSwipe ? '拖动滑块叠加对比前后图片' : '需要前后均存在可加载图片才可使用滑块对比'}
            onClick={() => setMode('swipe')}
          >
            滑块对比
          </button>
        </div>
        <div class="diff-mode-toggle" role="group" aria-label="图片缩放比例">
          {ZOOM_OPTIONS.map((opt) => (
            <button
              key={String(opt.value)}
              type="button"
              class={zoom === opt.value ? 'active' : ''}
              aria-pressed={zoom === opt.value}
              disabled={!hasAnyImage}
              title={opt.title}
              onClick={() => setZoom(opt.value)}
            >
              {opt.label}
            </button>
          ))}
        </div>
        <span class="muted">
          {image.mime} · {formatBytes(image.beforeBytes)} → {formatBytes(image.afterBytes)} ({deltaLabel})
        </span>
        {hasDimensionMismatch && (
          <span class="image-diff-dim-badge" title="修改前后图片像素尺寸不同，滑块对比已按统一画布比例对齐">
            尺寸变化 {beforeDim!.w}×{beforeDim!.h} → {afterDim!.w}×{afterDim!.h}
          </span>
        )}
        {effectiveMode === 'swipe' && (
          <label class="image-diff-slider-label">
            滑块 {splitPct}%
            <input
              type="range"
              aria-label="图片对比滑块比例"
              min={0}
              max={100}
              value={splitPct}
              onInput={(e) => setSplitPct(Number(e.currentTarget.value))}
            />
          </label>
        )}
      </div>

      {!hasAnyImage ? (
        <div class="empty">当前图片无内联预览数据（文件可能为空或超出预览体积上限）</div>
      ) : effectiveMode === 'swipe' ? (
        <div class="image-diff-swipe-stage">
          <div
            ref={swipeFrameRef}
            class={`image-diff-swipe-frame${bothDimsKnown ? ' has-known-dims' : ''}`}
            style={swipeFrameStyle}
            onPointerDown={(e) => {
              if (e.button !== 0) return;
              e.preventDefault();
              draggingPointerRef.current = e.pointerId;
              e.currentTarget.setPointerCapture(e.pointerId);
              updateSplitFromClientX(e.clientX);
            }}
            onPointerMove={(e) => {
              if (draggingPointerRef.current !== e.pointerId) return;
              updateSplitFromClientX(e.clientX);
            }}
            onPointerUp={(e) => {
              if (draggingPointerRef.current === e.pointerId) {
                draggingPointerRef.current = null;
                if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                  e.currentTarget.releasePointerCapture(e.pointerId);
                }
              }
            }}
            onLostPointerCapture={() => {
              draggingPointerRef.current = null;
            }}
          >
            <div class={bothDimsKnown ? 'image-diff-swipe-layer' : 'image-diff-swipe-base'}>
              <img
                ref={afterImgRef}
                src={image.afterDataUrl!}
                alt={labels?.[1] ?? '修改后'}
                class={imgClass}
                style={buildSwipeImgStyle(afterDim)}
                draggable={false}
                onLoad={(e) => handleImageLoad('after', e.currentTarget)}
                onError={() => setAfterError(true)}
              />
            </div>
            <div
              class="image-diff-swipe-overlay"
              style={{ clipPath: `inset(0 ${100 - splitPct}% 0 0)` }}
            >
              <img
                ref={beforeImgRef}
                src={image.beforeDataUrl!}
                alt={labels?.[0] ?? '修改前'}
                class={imgClass}
                style={buildSwipeImgStyle(beforeDim)}
                draggable={false}
                onLoad={(e) => handleImageLoad('before', e.currentTarget)}
                onError={() => setBeforeError(true)}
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
            <div class={`image-diff-canvas${zoom !== 'fit' ? ' is-zoomed' : ''}`}>
              {image.beforeDataUrl ? (
                beforeError ? (
                  <span class="muted">图片解码失败或格式暂不支持预览</span>
                ) : (
                  <img
                    ref={beforeImgRef}
                    src={image.beforeDataUrl}
                    alt={labels?.[0] ?? '修改前'}
                    class={imgClass}
                    style={buildSingleImgStyle(beforeDim)}
                    draggable={false}
                    onLoad={(e) => handleImageLoad('before', e.currentTarget)}
                    onError={() => setBeforeError(true)}
                  />
                )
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
            <div class={`image-diff-canvas${zoom !== 'fit' ? ' is-zoomed' : ''}`}>
              {image.afterDataUrl ? (
                afterError ? (
                  <span class="muted">图片解码失败或格式暂不支持预览</span>
                ) : (
                  <img
                    ref={afterImgRef}
                    src={image.afterDataUrl}
                    alt={labels?.[1] ?? '修改后'}
                    class={imgClass}
                    style={buildSingleImgStyle(afterDim)}
                    draggable={false}
                    onLoad={(e) => handleImageLoad('after', e.currentTarget)}
                    onError={() => setAfterError(true)}
                  />
                )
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
