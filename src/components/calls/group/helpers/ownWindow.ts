import { getPageBackgroundColor, mirrorDocument } from '../../../../util/documentPictureInPicture';
import { addFrameWindow } from '../../../../util/schedulers';

// A window of the system, which can be put anywhere on the screen or on another screen
export type OwnWindow = {
  window: Window;
  // Where the content goes in it
  container: HTMLDivElement;
  // Settles once the window has the app's styles
  ready: Promise<void>;
  close: NoneToVoidFunction;
};

// Opens a window of the system with the given outer place and inner size. A blocked window gives `undefined`. The
// browser opens one only shortly after a click.
export function openOwnWindow(
  title: string, left: number | undefined, top: number | undefined, width: number, height: number,
  containerClassName: string | undefined, onClose: NoneToVoidFunction,
): OwnWindow | undefined {
  const features = [
    'popup',
    left !== undefined && `left=${Math.round(left)}`,
    top !== undefined && `top=${Math.round(top)}`,
    `width=${Math.round(width)}`, `height=${Math.round(height)}`,
  ].filter(Boolean).join(',');
  const newWindow = window.open('', '', features);
  if (!newWindow) return undefined;

  const newDocument = newWindow.document;
  newDocument.title = title;
  const container = newDocument.createElement('div');
  if (containerClassName) container.className = containerClassName;
  newDocument.body.appendChild(container);
  const { ready, cleanup } = mirrorDocument(newWindow, getPageBackgroundColor(), true);
  // The window keeps rendering while the main window is hidden or minimized
  const removeFrameWindow = addFrameWindow(newWindow);

  let isClosed = false;
  const release = () => {
    if (isClosed) return;

    isClosed = true;
    cleanup();
    removeFrameWindow();
    newWindow.removeEventListener('pagehide', release);
    window.removeEventListener('pagehide', close);
    onClose();
  };
  // A reload or a closed app takes the content away, so the window goes with it
  function close() {
    release();
    if (newWindow!.closed) return;

    // The Tauri app keeps a window that its page closes, empty, so the app is asked to close it by its label
    const tauriLabel = newWindow!.__TAURI_INTERNALS__?.metadata.currentWindow.label;
    newWindow!.close();
    if (tauriLabel) window.tauri.closePopupWindow(tauriLabel);
  }

  newWindow.addEventListener('pagehide', release);
  window.addEventListener('pagehide', close);

  return {
    window: newWindow, container, ready, close,
  };
}
