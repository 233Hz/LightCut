import { useEffect, useState } from 'react';
import { Download, FilePlus2, Loader2, Moon, PanelLeft, PanelRight, Redo2, ShieldCheck, Sun, Undo2 } from 'lucide-react';
import clsx from 'clsx';
import { ASPECT_PRESETS } from '../core/types';
import { useEditorStore } from '../store/editor';
import { isExportBusy, useExportStore } from '../engine/exporter';
import { getTheme, subscribeTheme, toggleTheme, type ThemeMode } from './theme';

function AspectGlyph({ width, height }: { width: number; height: number }) {
  const max = 13;
  const ratio = width / height;
  const w = ratio >= 1 ? max : Math.round(max * ratio);
  const h = ratio >= 1 ? Math.round(max / ratio) : max;
  return <span className="aspect-glyph" style={{ width: w, height: h }} />;
}

export function TopBar({
  leftOpen = false,
  rightOpen = false,
  onToggleLeft,
  onToggleRight,
}: {
  leftOpen?: boolean;
  rightOpen?: boolean;
  onToggleLeft?: () => void;
  onToggleRight?: () => void;
}) {
  const project = useEditorStore((s) => s.project);
  const canUndo = useEditorStore((s) => s.past.length > 0);
  const canRedo = useEditorStore((s) => s.future.length > 0);
  const exportStatus = useExportStore((s) => s.status);
  const exportProgress = useExportStore((s) => s.progress);
  const busy = isExportBusy(exportStatus);

  const [nameDraft, setNameDraft] = useState(project.name);
  const [theme, setTheme] = useState<ThemeMode>(() => getTheme());
  useEffect(() => {
    setNameDraft(project.name);
  }, [project.name]);
  useEffect(() => subscribeTheme(setTheme), []);

  const commitName = () => {
    const trimmed = nameDraft.trim();
    const current = useEditorStore.getState().project.name;
    if (trimmed && trimmed !== current) {
      useEditorStore.getState().rename(trimmed);
    } else {
      setNameDraft(current);
    }
  };

  const handleNew = () => {
    const state = useEditorStore.getState();
    const hasClips = state.project.tracks.some((t) => t.clips.length > 0);
    if (hasClips && !window.confirm('新建项目会清空当前时间线（素材库仍然保留），确定继续吗？')) return;
    state.newProject();
  };

  return (
    <header className="topbar">
      <div className="brand" title="LightCut · 本地剪辑台">
        <span className="brand-logo">
          <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
            <path d="M5 4.5h9.5a1.5 1.5 0 0 1 0 3H5a1.5 1.5 0 0 1 0-3Zm0 6h14a1.5 1.5 0 0 1 0 3H5a1.5 1.5 0 0 1 0-3Zm0 6h7a1.5 1.5 0 0 1 0 3H5a1.5 1.5 0 0 1 0-3Z" fill="currentColor" />
          </svg>
        </span>
        <span className="brand-text">
          <span className="brand-name">LightCut</span>
          <span className="brand-sub">本地剪辑台</span>
        </span>
      </div>

      <span className="tb-divider" />

      <div className="project-name-wrap">
        <input
          className="project-name"
          aria-label="项目名称"
          value={nameDraft}
          spellCheck={false}
          onChange={(e) => setNameDraft(e.target.value)}
          onBlur={commitName}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.currentTarget.blur();
            } else if (e.key === 'Escape') {
              setNameDraft(useEditorStore.getState().project.name);
              e.currentTarget.blur();
            }
          }}
          title="点击重命名项目"
        />
      </div>

      <span className="tb-divider panel-toggle-divider" />
      <button
        type="button"
        className={clsx('icon-btn panel-toggle', leftOpen && 'active')}
        title={leftOpen ? '收起素材库' : '展开素材库'}
        aria-label={leftOpen ? '收起素材库' : '展开素材库'}
        aria-pressed={leftOpen}
        onClick={onToggleLeft}
      >
        <PanelLeft size={16} />
      </button>

      <span className="local-pill" title="素材仅在本机浏览器内解码和合成，不会上传到任何服务器">
        <ShieldCheck size={14} />
        本地处理 · 素材不上传
      </span>

      <div className="tb-spacer" />

      <div className="aspect-group" role="group" aria-label="画布比例">
        {ASPECT_PRESETS.map((preset) => {
          const active = project.width === preset.width && project.height === preset.height;
          const ratio = preset.width / preset.height;
          return (
            <button
              key={preset.key}
              className={clsx('aspect-chip', active && 'active')}
              title={`${preset.label} · ${preset.width}×${preset.height}`}
              onClick={() => useEditorStore.getState().setAspectSize(preset.width, preset.height)}
            >
              <span className="aspect-shape" style={{ aspectRatio: `${ratio}` }} />
              <span>{preset.key}</span>
            </button>
          );
        })}
      </div>

      <button
        type="button"
        className={clsx('icon-btn panel-toggle', rightOpen && 'active')}
        title={rightOpen ? '收起属性面板' : '展开属性面板'}
        aria-label={rightOpen ? '收起属性面板' : '展开属性面板'}
        aria-pressed={rightOpen}
        onClick={onToggleRight}
      >
        <PanelRight size={16} />
      </button>

      <button
        className="icon-btn theme-toggle"
        title={theme === 'dark' ? '切换到亮色模式' : '切换到暗色模式'}
        aria-label={theme === 'dark' ? '切换到亮色模式' : '切换到暗色模式'}
        onClick={() => setTheme(toggleTheme())}
      >
        {theme === 'dark' ? <Sun size={16} /> : <Moon size={16} />}
      </button>

      <span className="tb-divider" />

      <div className="tb-actions">
        <button className="icon-btn" disabled={!canUndo} title="撤销 (Ctrl+Z)" onClick={() => useEditorStore.getState().undo()}>
          <Undo2 size={16} />
        </button>
        <button className="icon-btn" disabled={!canRedo} title="重做 (Ctrl+Shift+Z)" onClick={() => useEditorStore.getState().redo()}>
          <Redo2 size={16} />
        </button>
        <button className="btn btn-ghost" title="新建项目（保留素材库）" onClick={handleNew}>
          <FilePlus2 size={16} />
          新建
        </button>
        <button
          className={clsx('btn btn-primary export-btn', busy && 'busy')}
          title="导出 MP4 视频"
          onClick={() => useExportStore.getState().openDialog()}
        >
          {busy ? <Loader2 size={16} className="spin" /> : <Download size={16} />}
          {busy ? `导出中 ${Math.round(exportProgress * 100)}%` : '导出'}
        </button>
      </div>
    </header>
  );
}
