// How the call window was last arranged. Kept in this browser only, so that the next call opens the same way.
const STORAGE_KEY = 'tt-group-call-layout';

export type CallPanelPlace = 'docked' | 'floating';

export type CallWindowRect = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export type CallLayoutPrefs = {
  participantsPlace?: CallPanelPlace;
  chatPlace?: CallPanelPlace;
  galleryPlace?: CallPanelPlace;
  isParticipantsWindowOpen?: boolean;
  isChatWindowOpen?: boolean;
  rects?: Record<string, CallWindowRect>;
};

let prefs: CallLayoutPrefs | undefined;

export function getCallLayoutPrefs() {
  if (!prefs) {
    try {
      prefs = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}') as CallLayoutPrefs;
    } catch {
      prefs = {};
    }
  }

  return prefs;
}

export function updateCallLayoutPrefs(update: Partial<CallLayoutPrefs>) {
  prefs = { ...getCallLayoutPrefs(), ...update };

  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // The arrangement still lasts until the page is closed
  }
}
