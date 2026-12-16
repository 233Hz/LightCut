import { create } from 'zustand';
import { canEncodeAudio, canEncodeVideo } from 'mediabunny';
import type { ExportOptions } from '../core/types';
import { collectAudioClips } from '../core/scene';
import { extractClipProject, findClip, getProjectDuration } from '../core/project';
import { renderAudioMix } from '../core/audio';
import { runtime } from '../core/runtime';
import { saveExportToOpfs } from '../core/storage';
import { safeFileName } from '../core/time';
import { assetRecord, useEditorStore } from '../store/editor';
import { getExportSize, defaultExportFileName, exportClipLabel, getQualityConfig } from './exportConfig';
import type { ExportTiming } from './exportTiming';
import type {
  ExportStartMessage,
  ExportWorkerIn,
  ExportWorkerOut,
} from '../workers/export.worker';

export type ExportStatus = 'idle' | 'preparing' | 'exporting' | 'saving' | 'done' | 'error' | 'cancelled';

/** What an export covers: the whole timeline or only one selected clip. */
export type ExportScope = 'project' | 'clip';

export interface ExportResultInfo {
  fileName: string;
  size: number;
  mimeType: string;
  url: string;
  durationUs: number;
  width: number;
  height: number;
  fps: number;
}

interface ExportStoreState {
  dialogOpen: boolean;
  scope: ExportScope;
  targetClipId: string | null;
  status: ExportStatus;
  progress: number;
  stage: string;
  error: string | null;
  result: ExportResultInfo | null;
  options: ExportOptions | null;
  /** Timing data of the most recent export run (diagnostics only, not shown in the UI). */
  lastTiming: ExportTiming | null;
  openDialog: (scope?: ExportScope) => void;
  setScope: (scope: ExportScope) => void;
  closeDialog: () => void;
  patch: (partial: Partial<ExportStoreState>) => void;
}

function defaultFileNameFor(
  project: ReturnType<typeof useEditorStore.getState>['project'],
  scope: ExportScope,
  clipId: string | null,
): string {
  if (scope === 'clip' && clipId) {
    const found = findClip(project, clipId);
    if (found) return defaultExportFileName(safeFileName(exportClipLabel(found.clip)));
  }
  return defaultExportFileName(project.name);
}

function initialOptions(scope: ExportScope = 'project', targetClipId: string | null = null): ExportOptions {
  const project = useEditorStore.getState().project;
  return {
    resolution: '1080p',
    fps: project.fps >= 60 ? 60 : 30,
    quality: 'high',
    fileName: defaultFileNameFor(project, scope, targetClipId),
  };
}

export const useExportStore = create<ExportStoreState>((set) => ({
  dialogOpen: false,
  scope: 'project',
  targetClipId: null,
  status: 'idle',
  progress: 0,
  stage: '',
  error: null,
  result: null,
  options: null,
  lastTiming: null,
  openDialog: (requestedScope = 'project') =>
    set((s) => {
      const busy = isExportBusy(s.status);
      if (busy) {
        return { dialogOpen: true };
      }
      // A fresh open after a finished export starts from the form again (with current project options).
      if (s.result?.url) URL.revokeObjectURL(s.result.url);
      const editor = useEditorStore.getState();
      const selectedId = editor.selectedClipId;
      const canClip = Boolean(selectedId && findClip(editor.project, selectedId));
      const scope: ExportScope = requestedScope === 'clip' && canClip ? 'clip' : 'project';
      const targetClipId = scope === 'clip' ? selectedId : null;
      return {
        dialogOpen: true,
        scope,
        targetClipId,
        options: initialOptions(scope, targetClipId),
        status: 'idle' as ExportStatus,
        progress: 0,
        stage: '',
        error: null,
        result: null,
      };
    }),
  setScope: (requested) =>
    set((s) => {
      if (isExportBusy(s.status)) return {};
      const editor = useEditorStore.getState();
      const selectedId = editor.selectedClipId;
      const canClip = Boolean(selectedId && findClip(editor.project, selectedId));
      const scope: ExportScope = requested === 'clip' && canClip ? 'clip' : 'project';
      const targetClipId = scope === 'clip' ? selectedId : null;
      const options = s.options
        ? { ...s.options, fileName: defaultFileNameFor(editor.project, scope, targetClipId) }
        : s.options;
      return { scope, targetClipId, options };
    }),
  closeDialog: () => set({ dialogOpen: false }),
  patch: (partial) => set(partial),
}));

let worker: Worker | null = null;
let runId = 0;

function cleanupWorker(): void {
  if (worker) {
    try {
      worker.terminate();
    } catch {
      // ignore
    }
    worker = null;
  }
}

function triggerDownload(url: string, fileName: string): void {
  try {
    const link = document.createElement('a');
    link.href = url;
    link.download = fileName;
    link.rel = 'noopener';
    link.style.display = 'none';
    document.body.appendChild(link);
    link.click();
    link.remove();
  } catch (error) {
    console.warn('[export] download trigger failed', error);
  }
}

export function isExportBusy(status: ExportStatus): boolean {
  return status === 'preparing' || status === 'exporting' || status === 'saving';
}

function fail(id: number, message: string): void {
  if (id !== runId) return;
  cleanupWorker();
  useExportStore.getState().patch({
    status: 'error',
    error: message,
    stage: '导出失败',
  });
}

export async function startExport(rawOptions?: Partial<ExportOptions>): Promise<void> {
  const exportStore = useExportStore.getState();
  if (isExportBusy(exportStore.status)) return;
  const id = ++runId;
  cleanupWorker();

  const editor = useEditorStore.getState();
  const assets = editor.assets;
  const patch = (partial: Partial<ExportStoreState>) => {
    if (id === runId) useExportStore.getState().patch(partial);
  };

  const scope = exportStore.scope;
  const targetClipId = scope === 'clip' ? (exportStore.targetClipId ?? editor.selectedClipId) : null;
  let project = editor.project;
  if (scope === 'clip') {
    const extracted = targetClipId ? extractClipProject(editor.project, targetClipId) : null;
    if (!extracted) {
      patch({
        status: 'error',
        error: '所选片段已不存在，请先在时间线上重新选择要导出的片段。',
        progress: 0,
        stage: '无法导出',
      });
      return;
    }
    project = extracted;
  }

  const options: ExportOptions = {
    ...(exportStore.options ?? initialOptions(scope, targetClipId)),
    ...rawOptions,
  };
  const fileName = options.fileName.trim() || defaultFileNameFor(editor.project, scope, targetClipId);
  if (!/\.mp4$/i.test(fileName)) options.fileName = `${fileName}.mp4`;
  else options.fileName = fileName;

  const durationUs = getProjectDuration(project);
  if (durationUs <= 0) {
    patch({
      status: 'error',
      error:
        scope === 'clip'
          ? '所选片段没有可导出的时长。'
          : '时间线为空，请先导入素材并添加到时间线后再导出。',
      progress: 0,
      stage: '无法导出',
    });
    return;
  }

  const previous = useExportStore.getState().result;
  if (previous?.url) URL.revokeObjectURL(previous.url);

  patch({ status: 'preparing', progress: 0, stage: '检查浏览器编码能力…', error: null, result: null, options, lastTiming: null });

  const timing: ExportTiming = {};
  const exportStart = performance.now();
  const finishTiming = (workerTiming?: ExportTiming, extra?: Partial<ExportTiming>): ExportTiming => {
    const combined: ExportTiming = {
      ...timing,
      ...(workerTiming ?? {}),
      ...(extra ?? {}),
      totalMs: performance.now() - exportStart,
    };
    console.debug(`[export timing] ${JSON.stringify(combined)}`);
    return combined;
  };

  try {
    const { width, height } = getExportSize(project, options.resolution);
    const audioClips = collectAudioClips(project, assetRecord(assets));
    const hasAudio = audioClips.length > 0;

    const codecStart = performance.now();
    const [videoOk, audioOk] = await Promise.all([
      canEncodeVideo('avc', { width, height, frameRate: options.fps }),
      hasAudio
        ? canEncodeAudio('aac', { numberOfChannels: 2, sampleRate: 48_000 })
        : Promise.resolve(true),
    ]);
    timing.codecCheckMs = performance.now() - codecStart;
    if (id !== runId) return;
    if (!videoOk) {
      throw new Error(
        `当前浏览器无法以 H.264 编码 ${width}×${height} @ ${options.fps}fps。请尝试降低分辨率或帧率，或使用最新版 Chrome / Edge。`,
      );
    }
    if (!audioOk) {
      throw new Error('当前浏览器无法以 AAC 编码音频，请使用最新版 Chrome / Edge 后再试。');
    }

    // Collect the source files referenced by the timeline so the worker can decode them.
    patch({ stage: '读取素材文件…', progress: 0.02 });
    const fileReadStart = performance.now();
    const referenced = new Set<string>();
    for (const track of project.tracks) {
      for (const clip of track.clips) if (clip.assetId) referenced.add(clip.assetId);
    }
    const files: Record<string, File> = {};
    const assetById = new Map(assets.map((asset) => [asset.id, asset] as const));
    await Promise.all(
      [...referenced].map(async (assetId) => {
        const asset = assetById.get(assetId);
        if (!asset) return;
        let blob: Blob;
        try {
          blob = await runtime.getFile(assetId);
        } catch {
          throw new Error(`素材「${asset.name}」的源文件已丢失，请重新导入该素材。`);
        }
        files[assetId] = blob instanceof File ? blob : new File([blob], asset.name, { type: blob.type || asset.mimeType });
      }),
    );
    timing.fileReadMs = performance.now() - fileReadStart;
    if (id !== runId) return;

    // Offline audio mix (native OfflineAudioContext, same scheduling logic as preview).
    let audio: ExportStartMessage['audio'] = null;
    if (hasAudio) {
      patch({ stage: '解码音频…', progress: 0.03 });
      const audioStart = performance.now();
      let decodeMs = 0;
      let stretchMs = 0;
      const timedRuntime = {
        getAudioBuffer: async (assetId: string) => {
          const start = performance.now();
          try {
            return await runtime.getAudioBuffer(assetId);
          } finally {
            decodeMs += performance.now() - start;
          }
        },
        getStretchedBuffer: async (assetId: string, speed: number) => {
          const start = performance.now();
          try {
            return await runtime.getStretchedBuffer(assetId, speed);
          } finally {
            stretchMs += performance.now() - start;
          }
        },
      };
      const mix = await renderAudioMix(project, assetRecord(assets), timedRuntime, durationUs, 48_000, {
        onStage: (stage) => {
          if (id !== runId) return;
          if (stage === 'decode') patch({ stage: '解码音频…', progress: 0.03 });
          else patch({ stage: '混合音频轨道…', progress: 0.045 });
        },
      });
      const totalMixMs = performance.now() - audioStart;
      timing.audioMixMs = totalMixMs;
      timing.audioDecodeMs = decodeMs;
      timing.audioStretchMs = stretchMs;
      timing.audioOfflineMixMs = Math.max(0, totalMixMs - decodeMs - stretchMs);
      if (id !== runId) return;
      if (mix) {
        audio = { sampleRate: mix.sampleRate, length: mix.length, left: mix.channels[0], right: mix.channels[1] };
      }
    }

    patch({ status: 'exporting', stage: '启动后台编码…', progress: 0.05 });

    const workerLaunchStart = performance.now();
    worker = new Worker(new URL('../workers/export.worker.ts', import.meta.url), {
      type: 'module',
      name: 'lightcut-export',
    });
    const activeWorker = worker;
    const currentId = id;
    let waitingForWorker = true;

    activeWorker.onmessage = (event: MessageEvent<ExportWorkerOut>) => {
      if (currentId !== runId) return;
      if (waitingForWorker) {
        waitingForWorker = false;
        timing.workerStartupMs = performance.now() - workerLaunchStart;
      }
      const msg = event.data;
      if (msg.type === 'progress') {
        useExportStore.getState().patch({ progress: msg.progress, stage: msg.stage });
        return;
      }
      if (msg.type === 'error') {
        fail(currentId, msg.message || '导出失败');
        return;
      }
      if (msg.type === 'done') {
        cleanupWorker();
        try {
          const blob = new Blob([msg.buffer], { type: msg.mimeType || 'video/mp4' });
          const downloadStart = performance.now();
          const url = URL.createObjectURL(blob);
          triggerDownload(url, options.fileName);
          const downloadTriggerMs = performance.now() - downloadStart;
          const combined = finishTiming(msg.timing, { downloadTriggerMs });
          useExportStore.getState().patch({
            status: 'done',
            progress: 1,
            stage: '导出完成',
            lastTiming: combined,
            result: {
              fileName: options.fileName,
              size: blob.size,
              mimeType: msg.mimeType || 'video/mp4',
              url,
              durationUs,
              width,
              height,
              fps: options.fps,
            },
          });
          const quality = getQualityConfig(options.quality).label;
          useEditorStore
            .getState()
            .showToast(`已导出 ${options.fileName}（${quality} · ${width}×${height}）`, 'success');

          // Staging to OPFS happens in the background; the download does not wait for it.
          const saveStart = performance.now();
          void saveExportToOpfs(options.fileName, blob)
            .catch(() => undefined)
            .finally(() => {
              const opfsSaveMs = performance.now() - saveStart;
              console.debug(`[export timing] opfs save ${JSON.stringify({ fileName: options.fileName, opfsSaveMs })}`);
            });
        } catch (error) {
          fail(currentId, error instanceof Error ? error.message : '保存导出文件失败');
        }
      }
    };
    activeWorker.onerror = (event) => {
      if (currentId !== runId) return;
      const message = event.message || '导出线程发生错误';
      console.error('[export] worker error', event);
      fail(currentId, `导出失败：${message}`);
    };

    const message: ExportStartMessage = {
      type: 'start',
      project: structuredClone(project),
      assets: structuredClone(assets),
      files,
      options,
      audio,
    };
    const workerIn: ExportWorkerIn = message;
    const transfer: Transferable[] = [];
    if (audio) {
      transfer.push(audio.left.buffer as ArrayBuffer, audio.right.buffer as ArrayBuffer);
    }
    activeWorker.postMessage(workerIn, transfer);
  } catch (error) {
    fail(id, error instanceof Error ? error.message : '导出失败');
  }
}

export function cancelExport(): void {
  runId++;
  cleanupWorker();
  useExportStore.getState().patch({
    status: 'cancelled',
    progress: 0,
    stage: '已取消导出',
    error: null,
  });
}

export function redownloadResult(): void {
  const result = useExportStore.getState().result;
  if (result) triggerDownload(result.url, result.fileName);
}
