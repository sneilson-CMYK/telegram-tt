// A reload drops the running calls. While one runs, the page says so with this mark on <html>: the reload script of the
// local server (local-server.ps1) then waits for the calls to end before it loads a new build.
const CALL_ATTRIBUTE = 'data-group-call';

type WindowWithReloadRequest = Window & { ttIsReloadRequested?: boolean };

const activeCallIds = new Set<string>();

// The dev server's page is reloaded by Vite itself, which nothing can hold back. There the browser asks before it
// leaves the page during a call, unless the reload script asked for that reload.
function handleBeforeUnload(e: BeforeUnloadEvent) {
  if ((window as WindowWithReloadRequest).ttIsReloadRequested) return;

  e.preventDefault();
  // Older browsers only ask when a value is set
  e.returnValue = '';
}

export function markGroupCallActive(groupCallId: string) {
  activeCallIds.add(groupCallId);
  updateMark();

  return () => {
    activeCallIds.delete(groupCallId);
    updateMark();
  };
}

function updateMark() {
  if (!activeCallIds.size) {
    document.documentElement.removeAttribute(CALL_ATTRIBUTE);
    if (import.meta.env.DEV) {
      window.removeEventListener('beforeunload', handleBeforeUnload);
    }
    return;
  }

  document.documentElement.setAttribute(CALL_ATTRIBUTE, Array.from(activeCallIds).join(' '));
  // Added once, however many calls run
  if (import.meta.env.DEV) {
    window.addEventListener('beforeunload', handleBeforeUnload);
  }
}
