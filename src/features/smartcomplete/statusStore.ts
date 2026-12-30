import { create } from 'zustand';

/** Light-weight status shared by the status-bar widget, the settings page and the lazily loaded bridge. */
export interface SmartStatus { state: 'off' | 'starting' | 'on' | 'error'; portable: boolean | null; dataDir: string | null; message: string | null }
export const useSmartStatus = create<SmartStatus>(() => ({ state: 'off', portable: null, dataDir: null, message: null }));
