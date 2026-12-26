import type { TauriMessageNotification } from '../../types/tauri';

import { IS_MAC_OS } from '../browser/windowEnvironment';

export default function initTauriApi() {
  const corePromise = import('@tauri-apps/api/core');
  async function markTitleBarOverlay(isOverlay: boolean, isMobile?: boolean) {
    if (!IS_MAC_OS) return;
    const core = await corePromise;
    return core.invoke<void>('mark_title_bar_overlay', { isOverlay, isMobile });
  }

  async function setNotificationsCount(amount: number, isMuted = false) {
    const core = await corePromise;
    return core.invoke<void>('set_notifications_count', { amount, isMuted });
  }

  async function openNewWindow(url: string) {
    const core = await corePromise;
    return core.invoke<boolean>('open_new_window_cmd', { url });
  }

  async function closePopupWindow(label: string) {
    const core = await corePromise;
    return core.invoke<void>('close_popup_window', { label });
  }

  async function setWindowTitle(title: string) {
    const core = await corePromise;
    return core.invoke<void>('set_window_title', { title });
  }

  async function showMessageNotification({ avatarUrl, ...notification }: TauriMessageNotification) {
    const core = await corePromise;
    // The avatar is in the page's memory, and Windows reads a notification's picture from a file
    const avatar = avatarUrl ? await fetchBytes(avatarUrl).catch(() => undefined) : undefined;
    return core.invoke<void>('show_message_notification', { ...notification, avatar });
  }

  // @ts-expect-error
  window.tauri ??= {};
  Object.assign(window.tauri, {
    markTitleBarOverlay,
    setNotificationsCount,
    openNewWindow,
    closePopupWindow,
    relaunch: () => import('@tauri-apps/plugin-process').then(({ relaunch }) => relaunch()),
    checkUpdate: () => import('@tauri-apps/plugin-updater').then(({ check }) => check()),
    getCurrentWindow: () => import('@tauri-apps/api/window').then(({ getCurrentWindow }) => getCurrentWindow()),
    setWindowTitle,
    showMessageNotification,
  });
}

async function fetchBytes(url: string) {
  const response = await fetch(url);
  return Array.from(new Uint8Array(await response.arrayBuffer()));
}
