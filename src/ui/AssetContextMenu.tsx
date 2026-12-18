import { Fragment, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { PictureInPicture2, Plus, Trash2 } from 'lucide-react';
import clsx from 'clsx';
import { formatShortTime } from '../core/time';
import { useClock } from '../engine/clock';
import { useEditorStore } from '../store/editor';

const KIND_LABEL = {
  video: '视频',
  audio: '音频',
  image: '图片',
} as const;

interface MenuAction {
  key: string;
  label: string;
  icon: ReactNode;
  title?: string;
  tone?: 'primary' | 'danger';
  dividerBefore?: boolean;
  run: () => void;
}

/** Right-click menu for media library assets (replaces the old hover action buttons). */
export function AssetContextMenu({
  x,
  y,
  assetId,
  onClose,
}: {
  x: number;
  y: number;
  assetId: string;
  onClose: () => void;
}) {
  const asset = useEditorStore((s) => s.assets.find((item) => item.id === assetId));
  const menuRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const [pos, setPos] = useState({ left: x, top: y });

  // Keep the menu inside the viewport, flipping above the cursor when needed.
  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const pad = 8;
    const left = Math.max(pad, Math.min(x, window.innerWidth - rect.width - pad));
    const above = y + rect.height + pad > window.innerHeight;
    const top = Math.max(pad, Math.min(above ? y - rect.height : y, window.innerHeight - rect.height - pad));
    setPos({ left, top });
  }, [x, y, assetId]);

  useEffect(() => {
    const el = menuRef.current;
    const first = el?.querySelector<HTMLButtonElement>('.ctx-item:not(:disabled)');
    first?.focus({ preventScroll: true });

    const onPointerDown = (e: PointerEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) onCloseRef.current();
    };
    const onViewportChange = () => onCloseRef.current();
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('resize', onViewportChange);
    window.addEventListener('scroll', onViewportChange, true);
    window.addEventListener('blur', onViewportChange);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('resize', onViewportChange);
      window.removeEventListener('scroll', onViewportChange, true);
      window.removeEventListener('blur', onViewportChange);
    };
  }, [assetId]);

  if (!asset) return null;

  const metaRight =
    asset.kind === 'image'
      ? `${asset.width}×${asset.height}`
      : asset.durationUs > 0
        ? formatShortTime(asset.durationUs)
        : KIND_LABEL[asset.kind];

  const actions: MenuAction[] = [
    {
      key: 'add',
      label: '添加到时间线',
      icon: <Plus size={14} />,
      tone: 'primary',
      title: '添加到时间线（播放头位置）',
      run: () => useEditorStore.getState().addAssetToTimeline(asset.id, { atUs: useClock.getState().timeUs }),
    },
  ];

  if (asset.kind === 'image') {
    actions.push({
      key: 'overlay',
      label: '叠加到当前画面',
      icon: <PictureInPicture2 size={14} />,
      title: '在播放头处作为画中画添加到叠加轨道',
      run: () => useEditorStore.getState().addImageToFrame(asset.id, { atUs: useClock.getState().timeUs }),
    });
  }

  actions.push({
    key: 'delete',
    label: '从素材库删除',
    icon: <Trash2 size={14} />,
    tone: 'danger',
    dividerBefore: true,
    title: '从素材库移除该素材（正在时间线使用的素材需先删除相关片段）',
    run: () => void useEditorStore.getState().removeAsset(asset.id),
  });

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    e.stopPropagation();
    if (e.key === 'Escape') {
      e.preventDefault();
      onCloseRef.current();
      return;
    }
    if (e.key === 'Tab') {
      onCloseRef.current();
      return;
    }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'Home' && e.key !== 'End') return;
    e.preventDefault();
    const nodes = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('.ctx-item:not(:disabled)') ?? []);
    if (nodes.length === 0) return;
    const current = nodes.indexOf(document.activeElement as HTMLButtonElement);
    let target = current;
    if (e.key === 'ArrowDown') target = (current + 1) % nodes.length;
    else if (e.key === 'ArrowUp') target = (current - 1 + nodes.length) % nodes.length;
    else if (e.key === 'Home') target = 0;
    else target = nodes.length - 1;
    nodes[target]?.focus({ preventScroll: true });
  };

  return createPortal(
    <div
      ref={menuRef}
      className="ctx-menu"
      role="menu"
      aria-label={`${asset.name} · 素材操作`}
      tabIndex={-1}
      style={{ left: pos.left, top: pos.top }}
      onContextMenu={(e) => e.preventDefault()}
      onKeyDown={onKeyDown}
    >
      <div className="ctx-head" title={asset.name}>
        <span className="ctx-head-name">{asset.name}</span>
        <span className="ctx-head-dur">{metaRight}</span>
      </div>
      {actions.map((action) => (
        <Fragment key={action.key}>
          {action.dividerBefore && <div className="ctx-sep" role="separator" />}
          <button
            type="button"
            role="menuitem"
            className={clsx('ctx-item', action.tone && `ctx-${action.tone}`)}
            title={action.title}
            onClick={() => {
              const run = action.run;
              onCloseRef.current();
              run();
            }}
          >
            <span className="ctx-ico" aria-hidden="true">
              {action.icon}
            </span>
            <span className="ctx-label">{action.label}</span>
          </button>
        </Fragment>
      ))}
    </div>,
    document.body,
  );
}
