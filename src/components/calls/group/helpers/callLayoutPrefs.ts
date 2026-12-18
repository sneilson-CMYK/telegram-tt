import type { GalleryAutoScrollMode } from '../hooks/useGalleryAutoScroll';
import type { VideoSplit } from '../hooks/useGroupCallVideoLayout';

// How the call window was last arranged. Kept in this browser only, so that the next call opens the same way.
const STORAGE_KEY = 'tt-group-call-layout';

export type CallPanelPlace = 'docked' | 'floating';

export type CallWindowRect = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export type CallTileSize = 'small' | 'medium' | 'large';

export type CallLayoutPrefs = {
  participantsPlace?: CallPanelPlace;
  chatPlace?: CallPanelPlace;
  galleryPlace?: CallPanelPlace;
  isParticipantsWindowOpen?: boolean;
  isChatWindowOpen?: boolean;
  // Whether the side panel was left open. Closed, it leaves its width to the videos.
  isSidebarOpen?: boolean;
  rects?: Record<string, CallWindowRect>;
  // The call window fills the app window, with the videos, the toolbar and the panels. Unset means expanded.
  isExpanded?: boolean;
  // The size of the call's own always-on-top window when it was last closed
  popOutSize?: { width: number; height: number };
  isSpeakerView?: boolean;
  // Where the gallery sits beside the pinned videos and how much of the room it takes, once the divider was moved
  videoSplit?: VideoSplit;
  tileSize?: CallTileSize;
  autoScroll?: GalleryAutoScrollMode;
  isDataSaver?: boolean;
  // No longer used: cameras that bring no pictures never get a tile
  shouldHideStalledCameras?: boolean;
  // The gallery lists the participants who spoke last first
  shouldSortBySpeakers?: boolean;
  isSelfVideoHidden?: boolean;
  // A new direct message plays a sound with its toast. Unset means on.
  isToastSoundOff?: boolean;
  // The devices picked in the video options. Unset means the system's default.
  microphoneId?: string;
  cameraId?: string;
  speakerId?: string;
  // Unset means on, as the browser does by default
  isNoiseSuppressionOff?: boolean;
  // Whether a participant's camera is pinned when they send a message. Turned on unless saved off.
  shouldPinChatCameras?: boolean;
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
