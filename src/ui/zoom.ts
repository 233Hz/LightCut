/** Normalizes wheel deltas (pixel / line / page modes) to approximate pixels. */
export function wheelDeltaPx(e: WheelEvent): number {
  if (e.deltaMode === 1) return e.deltaY * 16;
  if (e.deltaMode === 2) return e.deltaY * 400;
  return e.deltaY;
}

/** The browser page-zoom gesture we intercept: Ctrl on Windows/Linux, ⌘ on macOS. */
export function isZoomGesture(e: WheelEvent): boolean {
  return e.ctrlKey || e.metaKey;
}

/** Multiplicative zoom factor for a zoom wheel event; scrolling up zooms in. */
export function zoomFactorFromWheel(e: WheelEvent, sensitivity = 0.0015): number {
  return Math.exp(-wheelDeltaPx(e) * sensitivity);
}
