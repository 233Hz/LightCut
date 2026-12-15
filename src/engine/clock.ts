import { create } from 'zustand';

export interface ClockState {
  timeUs: number;
  playing: boolean;
  buffering: boolean;
}

/** Transport state kept apart from the undoable project store. */
export const useClock = create<ClockState>(() => ({
  timeUs: 0,
  playing: false,
  buffering: false,
}));
