import type { VideoParticipant } from '../hooks/useGroupCallVideoLayout';

// The videos pinned in a call, kept for this browser tab, so that a reload or a rejoin of the same call keeps them.
// Only the last call is kept.
const STORAGE_KEY = 'tt-group-call-pins';

type StoredPins = {
  callId: string;
  pins: VideoParticipant[];
};

export function loadCallPins(callId: string): VideoParticipant[] {
  try {
    const stored = JSON.parse(sessionStorage.getItem(STORAGE_KEY) || 'null') as StoredPins | null;
    if (stored?.callId !== callId || !Array.isArray(stored.pins)) return [];

    return stored.pins.filter((pin) => (
      typeof pin?.id === 'string' && (pin.type === 'video' || pin.type === 'screen')
    ));
  } catch {
    return [];
  }
}

export function saveCallPins(callId: string, pins: VideoParticipant[]) {
  try {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify({ callId, pins } satisfies StoredPins));
  } catch {
    // The pins still last until the page is closed
  }
}
