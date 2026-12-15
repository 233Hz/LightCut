import { useEffect, useRef, useState, type RefObject } from 'react';
import { useClock } from '../engine/clock';

/**
 * Paused playhead in microseconds. Returns null while playback is running so
 * property editors do not re-render on every animation frame.
 */
export function usePausedPlayhead(): number | null {
  return useClock((s) => (s.playing || s.buffering ? null : s.timeUs));
}

/** Observes an element's client size (excludes scrollbars). */
export function useElementSize<T extends HTMLElement>(): [RefObject<T | null>, { width: number; height: number }] {
  const ref = useRef<T | null>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const update = () => {
      const width = el.clientWidth;
      const height = el.clientHeight;
      setSize((prev) => (prev.width === width && prev.height === height ? prev : { width, height }));
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return [ref, size];
}

export function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}
