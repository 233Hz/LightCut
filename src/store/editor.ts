import { create } from 'zustand';
import type {
  AnimatableProp,
  Asset,
  Clip,
  Easing,
  MediaFolder,
  Project,
  PropValues,
  TextStyle,
  TransitionType,
} from '../core/types';
import {
  addAssetClip,
  addImageOverlayClip,
  addTransition,
  insertAssetClip,
  type ImageOverlayClipOptions,
  type MoveClipToTrackOptions,
  applyPropValue,
  applyPropValues,
  createProject,
  createTextClip,
  deleteClip,
  duplicateClip,
  findClip,
  getProjectDuration,
  moveClip,
  moveClipToTrack,
  moveKeyframe,
  removeKeyframe,
  removeTransition,
  renameProject,
  reorderClip,
  removeTrack,
  resetProp,
  setClipPreservePitch,
  setClipSpeed,
  setClipText,
  setClipTextStyle,
  setFade,
  setKeyframeEasing,
  setProjectAspect,
  setTrackFlag,
  splitClipAt,
  toggleKeyframe,
  trimClip,
  updateTransition,
  validateTransitions,
  placeClip,
  addTrack,
  MAX_SPEED,
  MIN_SPEED,
} from '../core/project';
import { clamp } from '../core/time';
import { probeFile, extractWaveform, isImageFile, regenerateThumbnail, THUMB_VERSION } from '../core/media';
import {
  FOLDER_ALL,
  FOLDER_NAME_MAX,
  FOLDER_UNFILED,
  createFolderRecord,
  normalizeAssetFolders,
  normalizeFolders,
  type MediaKindFilter,
} from '../core/library';
import { runtime } from '../core/runtime';
import {
  deleteAssetFile,
  loadAssetFile,
  loadSnapshot,
  saveAssetFile,
  saveSnapshot,
  type EditorSnapshot,
} from '../core/storage';
import { useClock } from '../engine/clock';

let pauseHook: (() => void) | null = null;

/** Registered by the preview engine. Editing actions pause playback before mutating the project. */
export function registerPauseHook(fn: () => void): void {
  pauseHook = fn;
}

function pauseForEdit(): void {
  if (pauseHook) pauseHook();
  else if (useClock.getState().playing) useClock.setState({ playing: false });
}

export type ToastTone = 'info' | 'error' | 'success';
export interface ToastMessage {
  id: number;
  message: string;
  tone: ToastTone;
}

interface ApplyOptions {
  selectClipId?: string | null;
  selectClipIds?: string[];
  selectTransitionId?: string | null;
  seekUs?: number;
  pause?: boolean;
}

export interface EditorState {
  project: Project;
  assets: Asset[];
  folders: MediaFolder[];
  /** Media library view filters (not persisted with the snapshot). */
  mediaKind: MediaKindFilter;
  activeFolderId: string;
  selectedClipId: string | null;
  selectedClipIds: string[];
  selectedTransitionId: string | null;
  past: Project[];
  future: Project[];
  hydrated: boolean;
  importingCount: number;
  zoom: number;
  snapEnabled: boolean;
  toast: ToastMessage | null;
  gestureBase: Project | null;

  init: () => Promise<void>;
  newProject: () => void;
  importFiles: (files: File[]) => Promise<void>;
  addAsset: (asset: Asset, file: File) => void;
  removeAsset: (assetId: string) => Promise<void>;
  addAssetToTimeline: (
    assetId: string,
    options?: { atUs?: number; preferOverlay?: boolean; trackId?: string },
  ) => void;
  /** Drag & drop insert: pushes later clips on the target track to make room at `atUs`. */
  insertAssetToTimeline: (
    assetId: string,
    options?: { atUs?: number; trackId?: string; beforeClipId?: string },
  ) => void;
  addText: () => void;
  /** Overlays an image asset on the current frame (falls back to the main track when it is empty). */
  addImageToFrame: (assetId: string, options?: ImageOverlayClipOptions) => void;
  /** Imports image files and immediately overlays them on the current frame. */
  importImagesToFrame: (files: File[]) => Promise<void>;
  selectClip: (clipId: string | null) => void;
  selectClips: (clipIds: string[]) => void;
  selectTransition: (transitionId: string | null) => void;
  clearSelection: () => void;
  splitSelected: () => void;
  deleteSelected: (ripple?: boolean) => void;
  duplicateSelected: () => void;
  undo: () => void;
  redo: () => void;
  rename: (name: string) => void;
  setAspectSize: (width: number, height: number) => void;
  setZoom: (zoom: number) => void;
  toggleSnap: () => void;
  showToast: (message: string, tone?: ToastTone) => void;
  dismissToast: () => void;
  setAssetWaveform: (assetId: string, waveform: number[]) => void;
  updateAsset: (assetId: string, patch: Partial<Asset>) => void;
  toggleTrackFlag: (trackId: string, flag: 'muted' | 'hidden', value: boolean) => void;

  // Gesture-aware editing
  beginGesture: () => void;
  endGesture: () => void;
  moveClipLive: (clipId: string, startUs: number) => void;
  reorderClipLive: (clipId: string, targetIndex: number) => void;
  moveClipToTrackLive: (clipId: string, targetTrackId: string, startUs: number, mode?: 'place' | 'insert') => void;
  /** Recomputes a cross-track drag preview from the gesture's base project (deterministic, no residue). */
  previewClipMoveLive: (
    clipId: string,
    targetTrackId: string,
    startUs: number,
    options?: MoveClipToTrackOptions,
  ) => void;
  trimClipLive: (clipId: string, edge: 'start' | 'end', edgeUs: number) => void;
  applyProp: (clipId: string, prop: AnimatableProp, value: number) => void;
  applyProps: (clipId: string, patch: Partial<PropValues>) => void;
  applyPropById: (clipId: string, prop: AnimatableProp, playheadUs: number, value: number) => void;
  moveKeyframeLive: (clipId: string, prop: AnimatableProp, keyId: string, timeUs: number) => void;
  updateTransitionLive: (transitionId: string, patch: { type?: TransitionType; durationUs?: number }) => void;

  // Discrete edits
  toggleKeyframeAtPlayhead: (clipId: string, prop: AnimatableProp) => void;
  removeKeyframeById: (clipId: string, prop: AnimatableProp, keyId: string) => void;
  setKeyframeEasingById: (clipId: string, prop: AnimatableProp, keyId: string, easing: Easing) => void;
  resetPropValue: (clipId: string, prop: AnimatableProp) => void;
  setSpeed: (clipId: string, speed: number) => void;
  setPreservePitch: (clipId: string, preserve: boolean) => void;
  setFadeTime: (clipId: string, edge: 'in' | 'out', valueUs: number) => void;
  setTextContent: (clipId: string, text: string) => void;
  setTextStyle: (clipId: string, patch: Partial<TextStyle>) => void;
  addTransitionAtCut: (fromClipId: string, toClipId: string, type?: TransitionType) => void;
  setTransitionType: (transitionId: string, type: TransitionType) => void;
  removeTransitionById: (transitionId: string) => void;
  /** Adds a new overlay (picture / picture-in-picture) track above the main video. */
  addOverlayTrack: () => string | null;
  deleteTrack: (trackId: string) => void;

  // Media library organization
  setMediaKind: (kind: MediaKindFilter) => void;
  setActiveFolder: (folderId: string) => void;
  createFolder: (name?: string) => string;
  renameFolder: (folderId: string, name: string) => boolean;
  deleteFolder: (folderId: string) => void;
  moveAssetToFolder: (assetId: string, folderId: string | null) => void;
}

let saveTimer: ReturnType<typeof setTimeout> | null = null;
let toastTimer: ReturnType<typeof setTimeout> | null = null;
let initStarted = false;
let toastSeq = 0;

function scheduleSave(): void {
  if (typeof window === 'undefined') return;
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    const state = useEditorStore.getState();
    const snapshot: EditorSnapshot = {
      version: 1,
      project: state.project,
      assets: state.assets,
      folders: state.folders,
    };
    saveSnapshot(snapshot).catch((err) => console.warn('[save] failed', err));
  }, 450);
}

export function assetRecord(assets: Asset[]): Record<string, Asset> {
  const record: Record<string, Asset> = {};
  for (const asset of assets) record[asset.id] = asset;
  return record;
}

function normalizeProject(project: Project): Project {
  const next = { ...project };
  next.transitions = validateTransitions(next);
  for (const track of next.tracks) track.clips.sort((a, b) => a.startUs - b.startUs);
  return next;
}

export const useEditorStore = create<EditorState>()((set, get) => {
  const sanitizeSelection = (
    project: Project,
    clipId: string | null,
    transitionId: string | null,
    clipIds?: string[],
  ): { selectedClipId: string | null; selectedClipIds: string[]; selectedTransitionId: string | null } => {
    const clipOk = clipId ? Boolean(findClip(project, clipId)) : false;
    const trOk = transitionId ? project.transitions.some((t) => t.id === transitionId) : false;
    const sourceIds = clipIds ?? (clipOk && clipId ? [clipId] : []);
    const selectedClipIds = Array.from(new Set(sourceIds)).filter((id) => Boolean(findClip(project, id)));
    const primary = clipOk ? clipId : (selectedClipIds[selectedClipIds.length - 1] ?? null);
    return {
      selectedClipId: primary,
      selectedClipIds,
      selectedTransitionId: !primary && trOk ? transitionId : null,
    };
  };

  const clampClock = (project: Project, forceTimeUs?: number): void => {
    const max = getProjectDuration(project);
    const current = forceTimeUs ?? useClock.getState().timeUs;
    const next = clamp(Math.round(current), 0, Math.max(0, max));
    if (next !== useClock.getState().timeUs) useClock.setState({ timeUs: next });
  };

  const apply = (updater: (project: Project) => Project, options: ApplyOptions = {}): boolean => {
    if (options.pause !== false) pauseForEdit();
    const state = get();
    if (state.gestureBase) get().endGesture();
    const fresh = get();
    const produced = updater(fresh.project);
    if (produced === fresh.project) return false;
    const project = normalizeProject(produced);
    const selection = sanitizeSelection(
      project,
      options.selectClipId !== undefined
        ? options.selectClipId
        : options.selectClipIds !== undefined
          ? (options.selectClipIds[options.selectClipIds.length - 1] ?? null)
          : fresh.selectedClipId,
      options.selectTransitionId !== undefined ? options.selectTransitionId : fresh.selectedTransitionId,
      options.selectClipIds !== undefined
        ? options.selectClipIds
        : options.selectClipId !== undefined
          ? options.selectClipId
            ? [options.selectClipId]
            : []
          : fresh.selectedClipIds,
    );
    set({
      project,
      past: [...fresh.past.slice(-49), fresh.project],
      future: [],
      ...selection,
    });
    clampClock(project, options.seekUs);
    scheduleSave();
    return true;
  };

  const liveUpdate = (
    updater: (project: Project) => Project,
    options: ApplyOptions = {},
  ): boolean => {
    const state = get();
    if (!state.gestureBase) {
      return apply(updater, options);
    }
    const produced = updater(state.project);
    if (produced === state.project) return false;
    const project = normalizeProject(produced);
    const selection = sanitizeSelection(
      project,
      options.selectClipId !== undefined
        ? options.selectClipId
        : options.selectClipIds !== undefined
          ? (options.selectClipIds[options.selectClipIds.length - 1] ?? null)
          : state.selectedClipId,
      options.selectTransitionId !== undefined ? options.selectTransitionId : state.selectedTransitionId,
      options.selectClipIds !== undefined
        ? options.selectClipIds
        : options.selectClipId !== undefined
          ? options.selectClipId
            ? [options.selectClipId]
            : []
          : state.selectedClipIds,
    );
    set({ project, ...selection });
    return true;
  };

  return {
    project: createProject(),
    assets: [],
    folders: [],
    mediaKind: 'all',
    activeFolderId: FOLDER_ALL,
    selectedClipId: null,
    selectedClipIds: [],
    selectedTransitionId: null,
    past: [],
    future: [],
    hydrated: false,
    importingCount: 0,
    zoom: 90,
    snapEnabled: true,
    toast: null,
    gestureBase: null,

    init: async () => {
      if (get().hydrated || initStarted) return;
      initStarted = true;
      runtime.setAssetsLookup(() => assetRecord(useEditorStore.getState().assets));
      try {
        const snapshot = await loadSnapshot();
        if (snapshot && snapshot.project && Array.isArray(snapshot.assets)) {
          const project = normalizeProject(snapshot.project);
          const folders = normalizeFolders(snapshot.folders);
          const assets = normalizeAssetFolders(snapshot.assets, folders);
          set({
            project,
            assets,
            folders,
            hydrated: true,
            past: [],
            future: [],
          });
          clampClock(project, 0);
          // Assets imported by older builds may carry letterboxed thumbnails; rebuild them
          // from the local file store in the background so existing projects heal on reload.
          const stale = assets.filter((asset) => asset.thumbVersion !== THUMB_VERSION);
          if (stale.length > 0) {
            void (async () => {
              const patches = new Map<string, Partial<Asset>>();
              for (const asset of stale) {
                const patch: Partial<Asset> = { thumbVersion: THUMB_VERSION };
                try {
                  const blob = await loadAssetFile(asset.id);
                  if (blob && (asset.kind === 'image' || asset.kind === 'video')) {
                    const thumbnail = await regenerateThumbnail(blob, asset.kind, asset.durationUs);
                    if (thumbnail) patch.thumbnail = thumbnail;
                  }
                } catch {
                  // Keep the existing thumbnail if the source file is unavailable.
                }
                patches.set(asset.id, patch);
              }
              set((state) => ({
                assets: state.assets.map((asset) => {
                  const patch = patches.get(asset.id);
                  return patch ? { ...asset, ...patch } : asset;
                }),
              }));
              scheduleSave();
            })();
          }
          return;
        }
      } catch (err) {
        console.warn('[restore] failed', err);
      }
      set({ hydrated: true });
    },

    newProject: () => {
      pauseForEdit();
      const project = createProject();
      set({
        project,
        past: [],
        future: [],
        selectedClipId: null,
        selectedClipIds: [],
        selectedTransitionId: null,
        gestureBase: null,
      });
      useClock.setState({ timeUs: 0, playing: false, buffering: false });
      scheduleSave();
      get().showToast('已新建项目，素材库仍然保留', 'info');
    },

    importFiles: async (files) => {
      if (files.length === 0) return;
      for (const file of files) {
        set((s) => ({ importingCount: s.importingCount + 1 }));
        try {
          const asset = await probeFile(file);
          try {
            await saveAssetFile(asset.id, file);
          } catch (error) {
            console.warn('[import] could not persist asset file', error);
            throw new Error(`无法在本机浏览器中保存「${file.name}」（存储空间不足或被禁用），素材未导入`);
          }
          get().addAsset(asset, file);
          const state = get();
          const isEmpty = state.project.tracks.every((t) => t.clips.length === 0);
          if (isEmpty) {
            get().addAssetToTimeline(asset.id, { atUs: 0 });
          }
          if (asset.warning) get().showToast(asset.warning, 'info');
        } catch (err) {
          const message = err instanceof Error ? err.message : '导入失败';
          get().showToast(message, 'error');
        } finally {
          set((s) => ({ importingCount: Math.max(0, s.importingCount - 1) }));
        }
      }
    },

    addAsset: (asset, file) => {
      runtime.registerFile(asset.id, file);
      const state = get();
      // Assets imported while a folder is open are filed there automatically.
      const targetFolder = state.folders.find((f) => f.id === state.activeFolderId);
      const stored: Asset = targetFolder ? { ...asset, folderId: targetFolder.id } : asset;
      set((s) => ({ assets: [...s.assets, stored] }));
      scheduleSave();
      if (asset.hasAudioTrack) {
        void runtime.getAudioBuffer(asset.id).then((buffer) => {
          if (!buffer) return;
          const waveform = extractWaveform(buffer);
          get().updateAsset(asset.id, { waveform });
        });
      }
    },

    removeAsset: async (assetId) => {
      const state = get();
      const inUse = state.project.tracks.some((t) => t.clips.some((c) => c.assetId === assetId));
      if (inUse) {
        get().showToast('该素材正在时间线上使用，请先删除相关片段', 'error');
        return;
      }
      runtime.disposeAsset(assetId);
      set((s) => ({ assets: s.assets.filter((a) => a.id !== assetId) }));
      scheduleSave();
      await deleteAssetFile(assetId);
    },

    addAssetToTimeline: (assetId, options = {}) => {
      pauseForEdit();
      const state = get();
      const asset = state.assets.find((a) => a.id === assetId);
      if (!asset) return;
      const result = addAssetClip(state.project, asset, options);
      if (!result) {
        get().showToast('无法将该素材放到这个轨道', 'error');
        return;
      }
      const playhead = useClock.getState().timeUs;
      const inside = playhead >= result.clip.startUs && playhead < result.clip.startUs + result.clip.durationUs;
      apply(() => result.project, {
        selectClipId: result.clip.id,
        selectTransitionId: null,
        seekUs: inside ? playhead : result.clip.startUs,
        pause: false,
      });
    },

    insertAssetToTimeline: (assetId, options = {}) => {
      pauseForEdit();
      const state = get();
      const asset = state.assets.find((a) => a.id === assetId);
      if (!asset) return;
      const result = insertAssetClip(state.project, asset, options);
      if (!result) {
        get().showToast('无法将该素材放到这个轨道', 'error');
        return;
      }
      const playhead = useClock.getState().timeUs;
      const inside = playhead >= result.clip.startUs && playhead < result.clip.startUs + result.clip.durationUs;
      apply(() => result.project, {
        selectClipId: result.clip.id,
        selectTransitionId: null,
        seekUs: inside ? playhead : result.clip.startUs,
        pause: false,
      });
    },

    addText: () => {
      pauseForEdit();
      const state = get();
      const result = createTextClip(state.project, { atUs: useClock.getState().timeUs });
      apply(() => result.project, {
        selectClipId: result.clip.id,
        selectTransitionId: null,
        seekUs: useClock.getState().timeUs,
        pause: false,
      });
    },

    addImageToFrame: (assetId, options = {}) => {
      pauseForEdit();
      const state = get();
      const asset = state.assets.find((a) => a.id === assetId);
      if (!asset || asset.kind !== 'image') {
        get().showToast('只能将图片添加到画面', 'error');
        return;
      }
      const playhead = useClock.getState().timeUs;
      const atUs = Math.max(0, Math.round(options.atUs ?? playhead));
      const mainVideo = state.project.tracks.find((t) => t.kind === 'video');
      let result: { project: Project; clip: Clip } | null = null;
      if (mainVideo && mainVideo.clips.length === 0) {
        // No main video yet: the image becomes the base picture at full frame.
        result = addAssetClip(state.project, asset, { atUs, trackId: mainVideo.id });
      }
      if (!result) {
        result = addImageOverlayClip(state.project, asset, {
          atUs,
          durationUs: options.durationUs,
          scale: options.scale,
        });
      }
      if (!result) {
        get().showToast('无法把图片添加到画面', 'error');
        return;
      }
      const inside = playhead >= result.clip.startUs && playhead < result.clip.startUs + result.clip.durationUs;
      apply(() => result!.project, {
        selectClipId: result!.clip.id,
        selectTransitionId: null,
        seekUs: inside ? playhead : result!.clip.startUs,
        pause: false,
      });
    },

    importImagesToFrame: async (files) => {
      if (files.length === 0) return;
      pauseForEdit();
      for (const file of files) {
        if (!isImageFile(file)) {
          get().showToast(`「${file.name}」不是图片文件，无法添加到画面`, 'error');
          continue;
        }
        set((s) => ({ importingCount: s.importingCount + 1 }));
        try {
          const asset = await probeFile(file);
          if (asset.kind !== 'image') {
            get().showToast(`「${file.name}」不是图片文件，无法添加到画面`, 'error');
            continue;
          }
          try {
            await saveAssetFile(asset.id, file);
          } catch (error) {
            console.warn('[import] could not persist asset file', error);
            throw new Error(`无法在本机浏览器中保存「${file.name}」（存储空间不足或被禁用），图片未添加`);
          }
          get().addAsset(asset, file);
          get().addImageToFrame(asset.id, { atUs: Math.round(useClock.getState().timeUs) });
          if (asset.warning) get().showToast(asset.warning, 'info');
        } catch (err) {
          const message = err instanceof Error ? err.message : '添加图片失败';
          get().showToast(message, 'error');
        } finally {
          set((s) => ({ importingCount: Math.max(0, s.importingCount - 1) }));
        }
      }
    },

    selectClip: (clipId) => {
      set({
        selectedClipId: clipId,
        selectedClipIds: clipId ? [clipId] : [],
        selectedTransitionId: null,
      });
    },
    selectClips: (clipIds) => {
      const state = get();
      const valid = Array.from(new Set(clipIds)).filter((id) => Boolean(findClip(state.project, id)));
      set({
        selectedClipIds: valid,
        selectedClipId: valid.length > 0 ? valid[valid.length - 1] : null,
        selectedTransitionId: null,
      });
    },
    selectTransition: (transitionId) => {
      set({ selectedTransitionId: transitionId, selectedClipId: null, selectedClipIds: [] });
    },
    clearSelection: () => set({ selectedClipId: null, selectedClipIds: [], selectedTransitionId: null }),

    splitSelected: () => {
      pauseForEdit();
      const state = get();
      const clipId = state.selectedClipId;
      if (!clipId) {
        get().showToast('先选中一个片段，再把播放头放到要分割的位置', 'info');
        return;
      }
      const found = findClip(state.project, clipId);
      if (!found) return;
      const playhead = useClock.getState().timeUs;
      if (playhead <= found.clip.startUs || playhead >= found.clip.startUs + found.clip.durationUs) {
        get().showToast('播放头需要位于所选片段内部才能分割', 'info');
        return;
      }
      const result = splitClipAt(state.project, clipId, playhead);
      if (!result.secondClipId) {
        get().showToast('片段太短，无法继续分割', 'info');
        return;
      }
      apply(() => result.project, {
        selectClipId: result.secondClipId,
        selectTransitionId: null,
        pause: false,
      });
    },

    deleteSelected: (ripple = false) => {
      pauseForEdit();
      const state = get();
      if (state.selectedTransitionId) {
        const id = state.selectedTransitionId;
        apply((p) => removeTransition(p, id), { selectTransitionId: null, pause: false });
        return;
      }
      const clipIds =
        state.selectedClipIds.length > 0
          ? state.selectedClipIds
          : state.selectedClipId
            ? [state.selectedClipId]
            : [];
      if (clipIds.length === 0) return;
      apply(
        (p) => {
          let next = p;
          for (const clipId of clipIds) {
            if (findClip(next, clipId)) next = deleteClip(next, clipId, ripple);
          }
          return next;
        },
        {
          selectClipId: null,
          selectClipIds: [],
          selectTransitionId: null,
          pause: false,
        },
      );
    },

    duplicateSelected: () => {
      pauseForEdit();
      const state = get();
      const clipId = state.selectedClipId;
      if (!clipId) return;
      const result = duplicateClip(state.project, clipId);
      if (!result.clipId) return;
      const copy = findClip(result.project, result.clipId)?.clip;
      apply(() => result.project, {
        selectClipId: result.clipId,
        selectTransitionId: null,
        seekUs: copy?.startUs,
        pause: false,
      });
    },

    undo: () => {
      pauseForEdit();
      if (get().gestureBase) get().endGesture();
      const state = get();
      const previous = state.past[state.past.length - 1];
      if (!previous) return;
      const selection = sanitizeSelection(
        previous,
        state.selectedClipId,
        state.selectedTransitionId,
        state.selectedClipIds,
      );
      set({
        project: previous,
        past: state.past.slice(0, -1),
        future: [state.project, ...state.future].slice(0, 50),
        ...selection,
      });
      clampClock(previous);
      scheduleSave();
    },

    redo: () => {
      pauseForEdit();
      const state = get();
      const next = state.future[0];
      if (!next) return;
      const selection = sanitizeSelection(next, state.selectedClipId, state.selectedTransitionId, state.selectedClipIds);
      set({
        project: next,
        past: [...state.past.slice(-49), state.project],
        future: state.future.slice(1),
        ...selection,
      });
      clampClock(next);
      scheduleSave();
    },

    rename: (name) => {
      apply((p) => renameProject(p, name), { pause: false });
    },

    setAspectSize: (width, height) => {
      apply((p) => setProjectAspect(p, width, height));
    },

    setZoom: (zoom) => set({ zoom: clamp(Math.round(zoom), 16, 260) }),
    toggleSnap: () => set((s) => ({ snapEnabled: !s.snapEnabled })),

    showToast: (message, tone = 'info') => {
      if (toastTimer) clearTimeout(toastTimer);
      const toast: ToastMessage = { id: ++toastSeq, message, tone };
      set({ toast });
      toastTimer = setTimeout(() => {
        if (get().toast?.id === toast.id) set({ toast: null });
      }, 4200);
    },
    dismissToast: () => set({ toast: null }),

    setAssetWaveform: (assetId, waveform) => {
      get().updateAsset(assetId, { waveform });
    },

    updateAsset: (assetId, patch) => {
      set((s) => ({
        assets: s.assets.map((a) => (a.id === assetId ? { ...a, ...patch } : a)),
      }));
      scheduleSave();
    },

    toggleTrackFlag: (trackId, flag, value) => {
      pauseForEdit();
      apply((p) => setTrackFlag(p, trackId, flag, value), { pause: false });
    },

    beginGesture: () => {
      pauseForEdit();
      const state = get();
      if (!state.gestureBase) set({ gestureBase: state.project });
    },

    endGesture: () => {
      const state = get();
      const base = state.gestureBase;
      if (!base) return;
      if (state.project !== base) {
        const project = normalizeProject(state.project);
        const selection = sanitizeSelection(
          project,
          state.selectedClipId,
          state.selectedTransitionId,
          state.selectedClipIds,
        );
        set({
          project,
          gestureBase: null,
          past: [...state.past.slice(-49), base],
          future: [],
          ...selection,
        });
        clampClock(project);
      } else {
        set({ gestureBase: null });
      }
      scheduleSave();
    },

    moveClipLive: (clipId, startUs) => {
      liveUpdate((p) => moveClip(p, clipId, startUs), { selectClipId: clipId });
    },

    reorderClipLive: (clipId, targetIndex) => {
      liveUpdate((p) => reorderClip(p, clipId, targetIndex), { selectClipId: clipId });
    },

    moveClipToTrackLive: (clipId, targetTrackId, startUs, mode) => {
      liveUpdate((p) => moveClipToTrack(p, clipId, targetTrackId, startUs, mode ? { mode } : {}), {
        selectClipId: clipId,
      });
    },

    previewClipMoveLive: (clipId, targetTrackId, startUs, options = {}) => {
      const base = get().gestureBase ?? get().project;
      liveUpdate(() => moveClipToTrack(base, clipId, targetTrackId, startUs, options), { selectClipId: clipId });
    },

    trimClipLive: (clipId, edge, edgeUs) => {
      liveUpdate(
        (p) => trimClip(p, clipId, edge, edgeUs, (assetId) => {
          const asset = assetId ? get().assets.find((a) => a.id === assetId) : undefined;
          return asset?.kind === 'video' || asset?.kind === 'audio' ? asset.durationUs : undefined;
        }),
        { selectClipId: clipId },
      );
    },

    applyProp: (clipId, prop, value) => {
      liveUpdate((p) => applyPropValue(p, clipId, prop, value, useClock.getState().timeUs), {
        selectClipId: clipId,
      });
    },

    applyProps: (clipId, patch) => {
      liveUpdate((p) => applyPropValues(p, clipId, patch, useClock.getState().timeUs), {
        selectClipId: clipId,
      });
    },

    applyPropById: (clipId, prop, playheadUs, value) => {
      liveUpdate((p) => applyPropValue(p, clipId, prop, value, playheadUs), {
        selectClipId: clipId,
      });
    },

    moveKeyframeLive: (clipId, prop, keyId, timeUs) => {
      liveUpdate((p) => moveKeyframe(p, clipId, prop, keyId, timeUs), { selectClipId: clipId });
    },

    updateTransitionLive: (transitionId, patch) => {
      liveUpdate((p) => updateTransition(p, transitionId, patch), {
        selectTransitionId: transitionId,
      });
    },

    toggleKeyframeAtPlayhead: (clipId, prop) => {
      const playhead = useClock.getState().timeUs;
      apply((p) => toggleKeyframe(p, clipId, prop, playhead), { selectClipId: clipId });
    },

    removeKeyframeById: (clipId, prop, keyId) => {
      apply((p) => removeKeyframe(p, clipId, prop, keyId), { selectClipId: clipId });
    },

    setKeyframeEasingById: (clipId, prop, keyId, easing) => {
      apply((p) => setKeyframeEasing(p, clipId, prop, keyId, easing), { selectClipId: clipId });
    },

    resetPropValue: (clipId, prop) => {
      apply((p) => resetProp(p, clipId, prop), { selectClipId: clipId });
    },

    setSpeed: (clipId, speed) => {
      const clamped = clamp(Math.round(speed * 100) / 100, MIN_SPEED, MAX_SPEED);
      apply((p) => setClipSpeed(p, clipId, clamped), { selectClipId: clipId });
    },

    setPreservePitch: (clipId, preserve) => {
      apply((p) => setClipPreservePitch(p, clipId, preserve), { selectClipId: clipId });
    },

    setFadeTime: (clipId, edge, valueUs) => {
      liveUpdate((p) => setFade(p, clipId, edge, valueUs), { selectClipId: clipId });
    },

    setTextContent: (clipId, text) => {
      liveUpdate((p) => setClipText(p, clipId, text), { selectClipId: clipId });
    },

    setTextStyle: (clipId, patch) => {
      liveUpdate((p) => setClipTextStyle(p, clipId, patch), { selectClipId: clipId });
    },

    addTransitionAtCut: (fromClipId, toClipId, type = 'dissolve') => {
      const result = addTransition(get().project, fromClipId, toClipId, type);
      if (!result.transition) {
        get().showToast('只有同轨道相邻的两个片段之间才能添加转场', 'info');
        return;
      }
      if (result.project === get().project) return;
      apply(() => result.project, {
        selectTransitionId: result.transition!.id,
        selectClipId: null,
      });
    },

    setTransitionType: (transitionId, type) => {
      apply((p) => updateTransition(p, transitionId, { type }), {
        selectTransitionId: transitionId,
        selectClipId: null,
      });
    },

    removeTransitionById: (transitionId) => {
      apply((p) => removeTransition(p, transitionId), {
        selectTransitionId: null,
        pause: true,
      });
    },

    addOverlayTrack: () => {
      const result = addTrack(get().project, 'overlay');
      const ok = apply(() => result.project);
      if (!ok) return null;
      get().showToast(`已添加叠加轨道「${result.track.name}」`, 'info');
      return result.track.id;
    },

    deleteTrack: (trackId) => {
      pauseForEdit();
      apply((p) => removeTrack(p, trackId), { pause: false });
    },

    // ---- Media library organization ---------------------------------------
    setMediaKind: (kind) => set({ mediaKind: kind }),

    setActiveFolder: (folderId) => {
      const state = get();
      if (folderId === FOLDER_ALL || folderId === FOLDER_UNFILED) {
        set({ activeFolderId: folderId });
        return;
      }
      if (state.folders.some((f) => f.id === folderId)) set({ activeFolderId: folderId });
    },

    createFolder: (name) => {
      const folder = createFolderRecord(get().folders, name);
      set((s) => ({ folders: [...s.folders, folder], activeFolderId: folder.id }));
      scheduleSave();
      return folder.id;
    },

    renameFolder: (folderId, rawName) => {
      const name = rawName.trim().slice(0, FOLDER_NAME_MAX);
      const state = get();
      const folder = state.folders.find((f) => f.id === folderId);
      if (!folder) return false;
      if (!name) {
        get().showToast('文件夹名称不能为空', 'info');
        return false;
      }
      if (name === folder.name) return true;
      if (state.folders.some((f) => f.id !== folderId && f.name === name)) {
        get().showToast('已存在同名文件夹', 'error');
        return false;
      }
      set({ folders: state.folders.map((f) => (f.id === folderId ? { ...f, name } : f)) });
      scheduleSave();
      return true;
    },

    deleteFolder: (folderId) => {
      const state = get();
      const folder = state.folders.find((f) => f.id === folderId);
      if (!folder) return;
      const folders = state.folders.filter((f) => f.id !== folderId);
      const assets = state.assets.map((asset) => {
        if (asset.folderId !== folderId) return asset;
        const { folderId: _drop, ...rest } = asset;
        return rest;
      });
      const activeFolderId =
        state.activeFolderId === folderId || (state.activeFolderId === FOLDER_UNFILED && folders.length === 0)
          ? FOLDER_ALL
          : state.activeFolderId;
      set({ folders, assets, activeFolderId });
      scheduleSave();
      get().showToast(`已删除文件夹「${folder.name}」，其中的素材已移回未分类`, 'info');
    },

    moveAssetToFolder: (assetId, folderId) => {
      const state = get();
      const asset = state.assets.find((a) => a.id === assetId);
      if (!asset) return;
      const folder = folderId ? state.folders.find((f) => f.id === folderId) : undefined;
      if (folderId && !folder) return;
      if ((asset.folderId ?? null) === (folder?.id ?? null)) return;
      const assets = state.assets.map((a) => {
        if (a.id !== assetId) return a;
        if (folder) return { ...a, folderId: folder.id };
        const { folderId: _drop, ...rest } = a;
        return rest;
      });
      set({ assets });
      scheduleSave();
      get().showToast(
        folder ? `已将「${asset.name}」移到文件夹「${folder.name}」` : `已将「${asset.name}」移到未分类`,
        'info',
      );
    },
  };
});

/** Absolute placement in non-gesture contexts (drag & drop from library). */
export function placeClipFromLibrary(clipId: string, startUs: number): void {
  const store = useEditorStore.getState();
  const next = placeClip(store.project, clipId, startUs);
  if (next === store.project) return;
  store.beginGesture();
  useEditorStore.setState({ project: next });
  store.endGesture();
}
