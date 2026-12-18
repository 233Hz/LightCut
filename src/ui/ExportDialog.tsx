import { useEffect } from 'react';
import { AlertTriangle, Check, CheckCircle2, Download, Info, Loader2, X } from 'lucide-react';
import clsx from 'clsx';
import { US, formatBytes, formatShortTime } from '../core/time';
import { extractClipProject, findClip, getProjectDuration } from '../core/project';
import { collectAudioClips } from '../core/scene';
import { assetRecord, useEditorStore } from '../store/editor';
import {
  cancelExport,
  isExportBusy,
  redownloadResult,
  startExport,
  useExportStore,
  type ExportScope,
} from '../engine/exporter';
import {
  EXPORT_FPS,
  EXPORT_QUALITIES,
  EXPORT_RESOLUTIONS,
  estimateExportBytes,
  exportClipLabel,
  getAudioBitrate,
  getExportSize,
  getQualityConfig,
  getVideoBitrate,
} from '../engine/exportConfig';
import type { ExportOptions } from '../core/types';

export function ExportDialog() {
  const dialogOpen = useExportStore((s) => s.dialogOpen);
  const status = useExportStore((s) => s.status);
  const progress = useExportStore((s) => s.progress);
  const stage = useExportStore((s) => s.stage);
  const error = useExportStore((s) => s.error);
  const result = useExportStore((s) => s.result);
  const options = useExportStore((s) => s.options);
  const scope = useExportStore((s) => s.scope);
  const targetClipId = useExportStore((s) => s.targetClipId);
  const project = useEditorStore((s) => s.project);
  const assets = useEditorStore((s) => s.assets);
  const selectedClipId = useEditorStore((s) => s.selectedClipId);

  useEffect(() => {
    if (!dialogOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        useExportStore.getState().closeDialog();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [dialogOpen]);

  if (!dialogOpen) return null;

  const busy = isExportBusy(status);
  const patchOptions = (partial: Partial<ExportOptions>) => {
    const current = useExportStore.getState().options;
    if (!current) return;
    useExportStore.getState().patch({ options: { ...current, ...partial } });
  };
  const close = () => useExportStore.getState().closeDialog();

  const selectedClip = selectedClipId ? findClip(project, selectedClipId)?.clip : undefined;
  const selectedClipLabel = selectedClip ? exportClipLabel(selectedClip) : null;
  const activeClipId = scope === 'clip' ? (targetClipId ?? selectedClipId) : null;
  const scopedProject = scope === 'clip' ? (activeClipId ? extractClipProject(project, activeClipId) : null) : project;
  const durationUs = scopedProject ? getProjectDuration(scopedProject) : 0;
  const hasAudio = scopedProject ? collectAudioClips(scopedProject, assetRecord(assets)).length > 0 : false;

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <div
        className={clsx('modal export-modal', !busy && status !== 'done' && options && 'export-form-modal')}
        role="dialog"
        aria-modal="true"
        aria-label="导出视频"
      >
        <div className="modal-head">
          <div>
            <div className="modal-title">导出视频</div>
            <div className="modal-sub">
              {status === 'done' && result
                ? '导出完成 · 文件已保存'
                : busy
                  ? '正在后台导出，请稍候'
                  : 'MP4 · H.264 + AAC · 本地渲染'}
            </div>
          </div>
          <button className="icon-btn" title={busy ? '关闭窗口（后台继续导出）' : '关闭'} onClick={close}>
            <X size={16} />
          </button>
        </div>

        {status === 'done' && result ? (
          <div className="export-done">
            <div className="done-icon">
              <CheckCircle2 size={28} />
            </div>
            <div className="done-title">导出完成</div>
            <div className="done-file" title={result.fileName}>
              {result.fileName}
            </div>
            <div className="done-meta">
              <span className="meta-chip">
                {result.width}×{result.height}
              </span>
              <span className="meta-chip">{result.fps} fps</span>
              <span className="meta-chip">{formatShortTime(result.durationUs)}</span>
              <span className="meta-chip">{formatBytes(result.size)}</span>
            </div>
            <p className="done-note">文件已开始下载并暂存到本地存储（OPFS）。如未自动下载，请点击「再次下载」。</p>
            <div className="modal-actions">
              <button className="btn btn-primary" onClick={redownloadResult}>
                <Download size={16} />
                再次下载
              </button>
              <button className="btn btn-ghost" onClick={close}>
                完成
              </button>
            </div>
          </div>
        ) : busy ? (
          <div className="export-progress">
            <div className="ep-head">
              <span className="ep-title">
                <Loader2 size={16} className="spin" />
                {status === 'preparing' ? '准备导出' : status === 'saving' ? '写入文件' : '正在导出'}
              </span>
              <span className="ep-pct">{Math.round(progress * 100)}%</span>
            </div>
            <div className="progress-bar">
              <div className="progress-fill" style={{ width: `${Math.max(2, Math.min(100, progress * 100))}%` }} />
            </div>
            <div className="ep-stage">{stage || '处理中…'}</div>
            <div className="ep-note">
              <Info size={14} />
              导出在后台线程进行，关闭窗口后仍可继续编辑。取消将丢弃本次导出。
            </div>
            <div className="modal-actions">
              <button className="btn btn-danger-ghost" onClick={() => cancelExport()}>
                取消导出
              </button>
            </div>
          </div>
        ) : (
          options && (
            <ExportForm
              project={project}
              options={options}
              durationUs={durationUs}
              hasAudio={hasAudio}
              scope={scope}
              selectedClipLabel={selectedClipLabel}
              error={status === 'error' ? error : null}
              onChange={patchOptions}
              onScopeChange={(next) => useExportStore.getState().setScope(next)}
              onClose={close}
            />
          )
        )}
      </div>
    </div>
  );
}

function ExportForm({
  project,
  options,
  durationUs,
  hasAudio,
  scope,
  selectedClipLabel,
  error,
  onChange,
  onScopeChange,
  onClose,
}: {
  project: { width: number; height: number };
  options: ExportOptions;
  durationUs: number;
  hasAudio: boolean;
  scope: ExportScope;
  selectedClipLabel: string | null;
  error: string | null;
  onChange: (patch: Partial<ExportOptions>) => void;
  onScopeChange: (scope: ExportScope) => void;
  onClose: () => void;
}) {
  const size = getExportSize(project, options.resolution);
  const videoBitrate = getVideoBitrate(size.width, size.height, options.fps, options.quality);
  const audioBitrate = getAudioBitrate(options.quality);
  const estimate = estimateExportBytes(project, durationUs, options, hasAudio);
  const quality = getQualityConfig(options.quality);
  const empty = durationUs <= 0;

  return (
    <div className="export-form">
      <div className="export-main">
        <div className="field block">
          <span>导出范围</span>
          <div className="option-row">
            <button
              type="button"
              className={clsx('option-card', scope === 'project' && 'active')}
              onClick={() => onScopeChange('project')}
            >
              <span className="option-title">整个时间线</span>
              <span className="option-hint">导出所有轨道上的全部内容</span>
              {scope === 'project' && <Check size={14} className="option-check" />}
            </button>
            <button
              type="button"
              className={clsx('option-card', scope === 'clip' && 'active')}
              disabled={!selectedClipLabel}
              title={selectedClipLabel ? '仅导出当前所选片段' : '请先在时间线上选择一个片段'}
              onClick={() => onScopeChange('clip')}
            >
              <span className="option-title">当前所选片段</span>
              <span className="option-sub">{selectedClipLabel ?? '未选择片段'}</span>
              <span className="option-hint">仅渲染该片段，忽略其他轨道与转场</span>
              {scope === 'clip' && <Check size={14} className="option-check" />}
            </button>
          </div>
        </div>

        <label className="field block">
          <span>文件名</span>
          <input
            className="text-field"
            value={options.fileName}
            spellCheck={false}
            placeholder="输入导出文件名"
            onChange={(e) => onChange({ fileName: e.target.value })}
          />
        </label>

        <div className="field block">
          <span>分辨率</span>
          <div className="option-row">
            {EXPORT_RESOLUTIONS.map((res) => {
              const dims = getExportSize(project, res.value);
              const active = options.resolution === res.value;
              return (
                <button
                  key={res.value}
                  className={clsx('option-card', active && 'active')}
                  onClick={() => onChange({ resolution: res.value })}
                >
                  <span className="option-title">{res.label}</span>
                  <span className="option-sub">
                    {dims.width}×{dims.height}
                  </span>
                  <span className="option-hint">{res.hint}</span>
                  {active && <Check size={14} className="option-check" />}
                </button>
              );
            })}
          </div>
        </div>

        <div className="field block">
          <span>帧率</span>
          <div className="option-row">
            {EXPORT_FPS.map((item) => {
              const active = options.fps === item.value;
              return (
                <button
                  key={item.value}
                  className={clsx('option-card', active && 'active')}
                  onClick={() => onChange({ fps: item.value })}
                >
                  <span className="option-title">{item.label}</span>
                  <span className="option-hint">{item.hint}</span>
                  {active && <Check size={14} className="option-check" />}
                </button>
              );
            })}
          </div>
        </div>

        <div className="field block">
          <span>画质</span>
          <div className="option-row three">
            {EXPORT_QUALITIES.map((q) => {
              const active = options.quality === q.value;
              return (
                <button
                  key={q.value}
                  className={clsx('option-card', active && 'active')}
                  onClick={() => onChange({ quality: q.value })}
                >
                  <span className="option-title">{q.label}</span>
                  <span className="option-hint">{q.hint}</span>
                  {active && <Check size={14} className="option-check" />}
                </button>
              );
            })}
          </div>
        </div>
      </div>

      <aside className="export-side">
        <div className="export-summary">
          <div className="summary-row">
            <span>输出尺寸</span>
            <strong>
              {size.width}×{size.height}
            </strong>
          </div>
          <div className="summary-row">
            <span>{scope === 'clip' ? '片段时长' : '时间线时长'}</span>
            <strong>{formatShortTime(durationUs)}</strong>
          </div>
          <div className="summary-row">
            <span>视频编码</span>
            <strong>
              H.264 · {quality.label} · {(videoBitrate / 1_000_000).toFixed(1)} Mbps
            </strong>
          </div>
          <div className="summary-row">
            <span>音频编码</span>
            <strong>
              {hasAudio
                ? `AAC · ${(audioBitrate / 1000).toFixed(0)} kbps`
                : scope === 'clip'
                  ? '无音轨（该片段没有声音）'
                  : '无音轨（时间线中没有声音素材）'}
            </strong>
          </div>
          <div className="summary-row total">
            <span>预计文件大小</span>
            <strong>≈ {formatBytes(estimate)}</strong>
          </div>
        </div>

        {error && (
          <div className="export-error" role="alert">
            <AlertTriangle size={16} />
            <span>{error}</span>
          </div>
        )}

        {empty && (
          <div className="export-error" role="alert">
            <AlertTriangle size={16} />
            <span>
              {scope === 'clip'
                ? '所选片段不可用，请重新选择要导出的片段。'
                : '时间线为空，请先导入素材并添加到时间线。'}
            </span>
          </div>
        )}

        <p className="export-note">
          <Info size={14} />
          渲染与编码均在本机浏览器内完成（WebCodecs + Mediabunny），素材不会上传。导出基于点击「开始导出」时的项目快照。
        </p>

        <div className="modal-actions">
          <button className="btn btn-ghost" onClick={onClose}>
            取消
          </button>
          <button
            className="btn btn-primary"
            disabled={empty}
            onClick={() => {
              void startExport(useExportStore.getState().options ?? undefined);
            }}
          >
            <Download size={16} />
            开始导出
          </button>
        </div>
      </aside>
    </div>
  );
}
