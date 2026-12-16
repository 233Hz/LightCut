import {
  Fragment,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { ArrowLeftToLine, Copy, Download, Plus, Scissors, Trash2 } from 'lucide-react';
import clsx from 'clsx';
import { MIN_CLIP_US, US } from '../core/time';
import { findClip } from '../core/project';
import { useClock } from '../engine/clock';
import { useExportStore } from '../engine/exporter';
import { useEditorStore } from '../store/editor';

interface MenuAction {
  key: string;
  label: string;
  icon: ReactNode;
  shortcut?: string;
  title?: string;
  disabled?: boolean;
  tone?: 'primary' | 'danger';
  dividerBefore?: boolean;
  run: () => void;
}

function contextClipLabel(clip: { kind: string; name?: string; text?: string }): string {
  if (clip.kind === 'text') return (clip.text ?? '').split('\n')[0].trim() || '文字';
  return clip.name || '片段';
}

/**
 * Right-click menu for timeline clips. The right-clicked clip is selected by the
 * caller before this opens, so every action (including clip-scoped export) targets it.
 */
export function ClipContextMenu({
  x,
  y,
  clipId,
  onClose,
}: {
  x: number;
  y: number;
  clipId: string;
  onClose: () => void;
}) {
  const project = useEditorStore((s) => s.project);
  const menuRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const [pos, setPos] = useState({ left: x, top: y });
  const found = findClip(project, clipId);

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
  }, [x, y, clipId]);

  // Focus the first action, then close on outside click, scroll, resize or blur.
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
  }, [clipId]);

  if (!found) return null;

  const { clip, track, index } = found;
  const label = contextClipLabel(clip);
  const labelFull = clip.kind === 'text' ? (clip.text ?? '').split('\n')[0].trim() || '文字' : clip.name || label;

  const nowUs = useClock.getState().timeUs;
  const localUs = nowUs - clip.startUs;
  const minSide = Math.min(MIN_CLIP_US, clip.durationUs / 2);
  const canSplit = localUs >= minSide && clip.durationUs - localUs >= minSide;

  const selectAnd = (fn: (editor: ReturnType<typeof useEditorStore.getState>) => void) => () => {
    const editor = useEditorStore.getState();
    editor.selectClip(clip.id);
    fn(useEditorStore.getState());
  };

  const actions: MenuAction[] = [
    {
      key: 'export',
      label: '导出所选片段',
      icon: <Download size={14} />,
      tone: 'primary',
      title: '仅导出此片段，忽略其他轨道与转场',
      run: () => {
        useEditorStore.getState().selectClip(clip.id);
        useExportStore.getState().openDialog('clip');
      },
    },
    {
      key: 'split',
      label: '在播放头处分割',
      shortcut: 'S',
      icon: <Scissors size={14} />,
      disabled: !canSplit,
      title: canSplit ? '在播放头位置把此片段分为两段' : '播放头需位于此片段内部才能分割',
      dividerBefore: true,
      run: selectAnd((editor) => editor.splitSelected()),
    },
    {
      key: 'duplicate',
      label: '复制片段',
      shortcut: 'Ctrl+D',
      icon: <Copy size={14} />,
      title: '在片段后方创建副本',
      run: selectAnd((editor) => editor.duplicateSelected()),
    },
  ];

  const prev = index > 0 ? track.clips[index - 1] : undefined;
  const prevAdjacent = Boolean(prev && prev.startUs + prev.durationUs === clip.startUs);
  const prevTransition =
    prev && prevAdjacent
      ? project.transitions.find((t) => t.fromClipId === prev.id && t.toClipId === clip.id)
      : undefined;

  const next = index + 1 < track.clips.length ? track.clips[index + 1] : undefined;
  const nextAdjacent = Boolean(next && clip.startUs + clip.durationUs === next.startUs);
  const nextTransition =
    next && nextAdjacent
      ? project.transitions.find((t) => t.fromClipId === clip.id && t.toClipId === next.id)
      : undefined;

  if (prev && prevAdjacent) {
    actions.push({
      key: 'prev-transition',
      label: prevTransition ? '编辑与上一片段的转场' : '与上一片段添加叠化',
      icon: <Plus size={14} />,
      dividerBefore: true,
      title: prevTransition ? '在属性面板中编辑转场' : '在此片段与上一片段的剪切点添加叠化转场',
      run: prevTransition
        ? () => useEditorStore.getState().selectTransition(prevTransition.id)
        : () => useEditorStore.getState().addTransitionAtCut(prev.id, clip.id, 'dissolve'),
    });
  }

  if (next && nextAdjacent) {
    actions.push({
      key: 'next-transition',
      label: nextTransition ? '编辑与下一片段的转场' : '与下一片段添加叠化',
      icon: <Plus size={14} />,
      dividerBefore: !prevAdjacent,
      title: nextTransition ? '在属性面板中编辑转场' : '在此片段与下一片段的剪切点添加叠化转场',
      run: nextTransition
        ? () => useEditorStore.getState().selectTransition(nextTransition.id)
        : () => useEditorStore.getState().addTransitionAtCut(clip.id, next.id, 'dissolve'),
    });
  }

  actions.push(
    {
      key: 'ripple-delete',
      label: '波纹删除',
      shortcut: 'Shift+Delete',
      icon: <ArrowLeftToLine size={14} />,
      title: '删除此片段，并让同轨道后续片段左移补齐',
      dividerBefore: true,
      run: selectAnd((editor) => editor.deleteSelected(true)),
    },
    {
      key: 'delete',
      label: '删除片段',
      shortcut: 'Delete',
      icon: <Trash2 size={14} />,
      tone: 'danger',
      title: '仅删除此片段，保留时间线空隙',
      run: selectAnd((editor) => editor.deleteSelected(false)),
    },
  );

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    // Keep timeline/global shortcuts from firing while the menu has focus.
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
      aria-label={`${label} · 片段操作`}
      tabIndex={-1}
      style={{ left: pos.left, top: pos.top }}
      onContextMenu={(e) => e.preventDefault()}
      onKeyDown={onKeyDown}
    >
      <div className="ctx-head" title={labelFull}>
        <span className="ctx-head-name">{label}</span>
        <span className="ctx-head-dur">{(clip.durationUs / US).toFixed(2)}s</span>
      </div>
      {actions.map((action) => (
        <Fragment key={action.key}>
          {action.dividerBefore && <div className="ctx-sep" role="separator" />}
          <button
            type="button"
            role="menuitem"
            className={clsx('ctx-item', action.tone && `ctx-${action.tone}`)}
            disabled={action.disabled}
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
            {action.shortcut && (
              <span className="ctx-shortcut" aria-hidden="true">
                {action.shortcut}
              </span>
            )}
          </button>
        </Fragment>
      ))}
    </div>,
    document.body,
  );
}
