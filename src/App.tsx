import { useEffect, useState } from 'react';
import { ImagePlus, Loader2, Upload } from 'lucide-react';
import clsx from 'clsx';
import { US } from './core/time';
import { getProjectDuration } from './core/project';
import { isImageFile } from './core/media';
import { requestPersistentStorage } from './core/storage';
import { previewEngine } from './engine/preview';
import { useExportStore } from './engine/exporter';
import { useEditorStore } from './store/editor';
import { TopBar } from './ui/TopBar';
import { MediaPanel } from './ui/MediaPanel';
import { PreviewPanel } from './ui/PreviewPanel';
import { Inspector } from './ui/Inspector';
import { Timeline } from './ui/Timeline';
import { ExportDialog } from './ui/ExportDialog';
import { Toasts } from './ui/Toasts';
import { isTypingTarget } from './ui/hooks';

function hasFiles(e: DragEvent): boolean {
  const dt = e.dataTransfer;
  if (!dt) return false;
  return Array.from(dt.types).includes('Files');
}

function isOverPreviewStage(target: EventTarget | null): boolean {
  const el = target instanceof Element ? target : null;
  return Boolean(el?.closest('.preview-stage'));
}

const NARROW_QUERY = '(max-width: 1100px)';

export default function App() {
  const hydrated = useEditorStore((s) => s.hydrated);
  const [fileDrag, setFileDrag] = useState(false);
  const [dropTarget, setDropTarget] = useState<'library' | 'frame'>('library');
  const [narrow, setNarrow] = useState(() => window.matchMedia(NARROW_QUERY).matches);
  const [leftOpen, setLeftOpen] = useState(false);
  const [rightOpen, setRightOpen] = useState(false);

  useEffect(() => {
    void useEditorStore.getState().init();
    void requestPersistentStorage();
  }, []);

  // Narrow windows collapse both side panels into slide-over drawers (toggled from the top bar).
  useEffect(() => {
    const mq = window.matchMedia(NARROW_QUERY);
    const onChange = () => {
      setNarrow(mq.matches);
      if (!mq.matches) {
        setLeftOpen(false);
        setRightOpen(false);
      }
    };
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  const toggleLeft = () => {
    setLeftOpen((open) => !open);
    setRightOpen(false);
  };
  const toggleRight = () => {
    setRightOpen((open) => !open);
    setLeftOpen(false);
  };
  const closeDrawers = () => {
    setLeftOpen(false);
    setRightOpen(false);
  };

  // ---- Global file drop: import dropped local files from anywhere ---------
  useEffect(() => {
    let depth = 0;
    const onEnter = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      depth += 1;
      setFileDrag(true);
    };
    const onOver = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
      const target = isOverPreviewStage(e.target) ? 'frame' : 'library';
      setDropTarget((prev) => (prev === target ? prev : target));
    };
    const onLeave = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      depth = Math.max(0, depth - 1);
      if (depth === 0) {
        setFileDrag(false);
        setDropTarget('library');
      }
    };
    const onDrop = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth = 0;
      const overPreview = isOverPreviewStage(e.target);
      setFileDrag(false);
      setDropTarget('library');
      const files = Array.from(e.dataTransfer?.files ?? []);
      if (files.length === 0) return;
      const editor = useEditorStore.getState();
      // Images dropped onto the preview are added straight onto the current frame.
      if (overPreview && files.every(isImageFile)) void editor.importImagesToFrame(files);
      else void editor.importFiles(files);
    };
    window.addEventListener('dragenter', onEnter);
    window.addEventListener('dragover', onOver);
    window.addEventListener('dragleave', onLeave);
    window.addEventListener('drop', onDrop);
    return () => {
      window.removeEventListener('dragenter', onEnter);
      window.removeEventListener('dragover', onOver);
      window.removeEventListener('dragleave', onLeave);
      window.removeEventListener('drop', onDrop);
    };
  }, []);

  // ---- Global keyboard shortcuts -----------------------------------------
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (useExportStore.getState().dialogOpen) return;
      if (isTypingTarget(e.target)) return;
      const mod = e.ctrlKey || e.metaKey;
      const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
      const editor = useEditorStore.getState();

      if (mod) {
        if (key === 'z') {
          e.preventDefault();
          if (e.shiftKey) editor.redo();
          else editor.undo();
        } else if (key === 'y') {
          e.preventDefault();
          editor.redo();
        } else if (key === 'd') {
          e.preventDefault();
          editor.duplicateSelected();
        } else if (key === 'b') {
          e.preventDefault();
          editor.splitSelected();
        }
        return;
      }

      if (e.code === 'Space') {
        e.preventDefault();
        previewEngine.togglePlay();
        return;
      }
      if (key === 'Delete' || key === 'Backspace') {
        e.preventDefault();
        if (editor.selectedClipId || editor.selectedTransitionId) editor.deleteSelected(e.shiftKey);
        return;
      }
      if (key === 'ArrowLeft') {
        e.preventDefault();
        if (e.shiftKey) previewEngine.seekBy(-US);
        else previewEngine.stepFrame(-1);
        return;
      }
      if (key === 'ArrowRight') {
        e.preventDefault();
        if (e.shiftKey) previewEngine.seekBy(US);
        else previewEngine.stepFrame(1);
        return;
      }
      if (key === 'Home') {
        e.preventDefault();
        previewEngine.seekTo(0);
        return;
      }
      if (key === 'End') {
        e.preventDefault();
        const duration = getProjectDuration(useEditorStore.getState().project);
        previewEngine.seekTo(Math.max(0, duration - 1));
        return;
      }
      if (key === 's') {
        e.preventDefault();
        editor.splitSelected();
        return;
      }
      if (key === 'Escape') {
        if (narrow && (leftOpen || rightOpen)) closeDrawers();
        else editor.clearSelection();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [narrow, leftOpen, rightOpen]);

  // ---- Never let Ctrl/⌘ + wheel zoom the browser page ----
  // Timeline and preview attach their own handlers to zoom their content.
  useEffect(() => {
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) e.preventDefault();
    };
    window.addEventListener('wheel', onWheel, { passive: false });
    return () => window.removeEventListener('wheel', onWheel);
  }, []);

  if (!hydrated) {
    return (
      <div className="splash">
        <div className="splash-logo">
          <svg viewBox="0 0 24 24" width="30" height="30" aria-hidden="true">
            <path
              d="M5 4.5h9.5a1.5 1.5 0 0 1 0 3H5a1.5 1.5 0 0 1 0-3Zm0 6h14a1.5 1.5 0 0 1 0 3H5a1.5 1.5 0 0 1 0-3Zm0 6h7a1.5 1.5 0 0 1 0 3H5a1.5 1.5 0 0 1 0-3Z"
              fill="currentColor"
            />
          </svg>
        </div>
        <div className="splash-name">LightCut</div>
        <div className="splash-status">
          <Loader2 size={15} className="spin" />
          正在恢复项目…
        </div>
      </div>
    );
  }

  return (
    <div className="app">
      <TopBar
        leftOpen={leftOpen}
        rightOpen={rightOpen}
        onToggleLeft={toggleLeft}
        onToggleRight={toggleRight}
      />
      <div className={clsx('workspace', narrow && 'is-narrow', leftOpen && 'left-open', rightOpen && 'right-open')}>
        <MediaPanel />
        <PreviewPanel />
        <Inspector />
        {narrow && (leftOpen || rightOpen) && (
          <button type="button" className="drawer-backdrop" aria-label="关闭面板" onClick={closeDrawers} />
        )}
      </div>
      <Timeline />
      <ExportDialog />
      <Toasts />
      {fileDrag && (
        <div className="drop-overlay">
          <div className="drop-card">
            {dropTarget === 'frame' ? (
              <>
                <ImagePlus size={34} />
                <div className="drop-title">松开鼠标把图片添加到画面</div>
                <div className="drop-sub">图片会叠加在播放头位置，可拖动、缩放与设置关键帧</div>
              </>
            ) : (
              <>
                <Upload size={34} />
                <div className="drop-title">松开鼠标导入素材</div>
                <div className="drop-sub">视频 · 音频 · 图片，仅在本机浏览器内处理</div>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
