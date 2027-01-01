import { create } from 'zustand';
import type { ScanStatus } from './index/scan';

/** Light-weight status shared by the status-bar widget, the settings page and the lazily loaded bridge. */
export interface SmartStatus {
  state: 'off' | 'starting' | 'on' | 'error';
  portable: boolean | null;
  /** `data/smartcomplete` (or the %APPDATA% fallback when the app folder is not writable). */
  dataDir: string | null;
  /**
   * Layer 2 contract: downloading / running an engine or model is allowed only when the app runs from a writable folder
   * (`portable === true`). When false, engine features must stay disabled and show `message`.
   */
  engineAllowed: boolean;
  message: string | null;
  /** Why the last model request gave no suggestion (set by layer 2, shown in the status bar). */
  modelNote?: 'timeout' | 'loading' | 'error' | null;
  /** Progress of the project scan (null: no scan). */
  index?: ScanStatus | null;
  cancelIndex?: (() => void) | null;
}
export const useSmartStatus = create<SmartStatus>(() => ({ state: 'off', portable: null, dataDir: null, engineAllowed: false, message: null }));
