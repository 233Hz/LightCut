import { create } from 'zustand';
import type {
  AnimatableProp,
  Asset,
  Easing,
  Project,
  PropValues,
  TextStyle,
  TransitionType,
} from '../core/types';
import {
  addAssetClip,
  addTransition,
  applyPropValue,
  applyPropValues,
  createProject,
  createTextClip,
  deleteClip,
  duplicateClip,
  findClip,
  getProjectDuration,
  moveClip,
  moveKeyframe,
  removeKeyframe,
  removeTransition,
  renameProject,
  reorderClip,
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
import { probeFile, extractWaveform } from '../core/media';
import { runtime } from '../core/runtime';
import {
  deleteAssetFile,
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
  selectTransitionId?: string | null;
  seekUs?: number;
  pause?: boolean;
}

export interface EditorState {
  project: Project;
  assets: Asset[];
  selectedClipId: string | null;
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
  addText: () => void;
  selectClip: (clipId: string | null) => void;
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
  ensureOverlayTrack: () => string | null;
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
  ): { selectedClipId: string | null; selectedTransitionId: string | null } => {
    const clipOk = clipId ? Boolean(findClip(project, clipId)) : false;
    const trOk = transitionId ? project.transitions.some((t) => t.id === transitionId) : false;
    return {
      selectedClipId: clipOk ? clipId : null,
      selectedTransitionId: !clipOk && trOk ? transitionId : null,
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
      options.selectClipId !== undefined ? options.selectClipId : fresh.selectedClipId,
      options.selectTransitionId !== undefined ? options.selectTransitionId : fresh.selectedTransitionId,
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
      options.selectClipId !== undefined ? options.selectClipId : state.selectedClipId,
      options.selectTransitionId !== undefined ? options.selectTransitionId : state.selectedTransitionId,
    );
    set({ project, ...selection });
    return true;
  };

  return {
    project: createProject(),
    assets: [],
    selectedClipId: null,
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
          set({
            project,
            assets: snapshot.assets,
            hydrated: true,
            past: [],
            future: [],
          });
          clampClock(project, 0);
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
      set((s) => ({ assets: [...s.assets, asset] }));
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

    selectClip: (clipId) => {
      set({ selectedClipId: clipId, selectedTransitionId: null });
    },
    selectTransition: (transitionId) => {
      set({ selectedTransitionId: transitionId, selectedClipId: null });
    },
    clearSelection: () => set({ selectedClipId: null, selectedTransitionId: null }),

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
      const clipId = state.selectedClipId;
      if (!clipId) return;
      apply((p) => deleteClip(p, clipId, ripple), {
        selectClipId: null,
        selectTransitionId: null,
        pause: false,
      });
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
      const selection = sanitizeSelection(previous, state.selectedClipId, state.selectedTransitionId);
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
      const selection = sanitizeSelection(next, state.selectedClipId, state.selectedTransitionId);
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
        const selection = sanitizeSelection(project, state.selectedClipId, state.selectedTransitionId);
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

    ensureOverlayTrack: () => {
      const existing = get().project.tracks.find((t) => t.kind === 'overlay');
      if (existing) return existing.id;
      const result = addTrack(get().project, 'overlay');
      const ok = apply(() => result.project);
      return ok ? result.track.id : null;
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
