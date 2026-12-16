/**
 * Lightweight, best-effort timing data for an export run.
 * All values are milliseconds unless the key ends in `Frames` / `Requests` / `Restarts` / `Fetches`.
 * Sent via worker messages and logged with `console.debug('[export timing] ...')`; never shown in the UI.
 */
export interface ExportTiming {
  // Main thread preparation / hand-off.
  codecCheckMs?: number;
  fileReadMs?: number;
  audioDecodeMs?: number;
  audioStretchMs?: number;
  audioMixMs?: number;
  audioOfflineMixMs?: number;
  workerStartupMs?: number;
  downloadTriggerMs?: number;
  opfsSaveMs?: number;
  totalMs?: number;

  // Worker.
  totalWorkerMs?: number;
  audioEncodeMs?: number;
  videoDecodeWaitMs?: number;
  videoDecodeByAssetMs?: Record<string, number>;
  videoFrameRequests?: number;
  videoDecodedFrames?: number;
  videoIteratorRestarts?: number;
  videoRandomFetches?: number;
  renderMs?: number;
  blitMs?: number;
  videoEncodeMs?: number;
  finalizeMs?: number;
  outputFrames?: number;
}
