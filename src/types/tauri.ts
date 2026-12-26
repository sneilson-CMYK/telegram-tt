import type { Window as TauriWindow } from '@tauri-apps/api/window';
import type { Update } from '@tauri-apps/plugin-updater';

type TauriApi = {
  version: string;
  markTitleBarOverlay: (isOverlay: boolean, isMobile?: boolean) => Promise<void>;
  setNotificationsCount: (amount: number, isMuted?: boolean) => Promise<void>;
  openNewWindow: (url: string) => Promise<void>;
  closePopupWindow: (label: string) => Promise<void>;
  relaunch: () => Promise<void>;
  checkUpdate: () => Promise<Update | null>;
  getCurrentWindow: () => Promise<TauriWindow>;
  setWindowTitle: (title: string) => Promise<void>;
  showMessageNotification: (notification: TauriMessageNotification) => Promise<void>;
};

export type TauriMessageNotification = {
  title: string;
  body: string;
  chatId: string;
  messageId: number;
  isSilent: boolean;
  avatarUrl?: string;
  avatarPeerId?: string;
};

declare global {
  interface Window {
    tauri: TauriApi;
    // Set by Tauri in each of the app's windows
    __TAURI_INTERNALS__?: { metadata: { currentWindow: { label: string } } };
  }
}

export {};
