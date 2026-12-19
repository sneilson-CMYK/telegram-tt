import type { VideoParticipant } from '../hooks/useGroupCallVideoLayout';

// The videos pinned in each call, kept for this browser tab, so that a reload or a rejoin of the same call keeps them.
// Only the calls pinned in last are kept.
const STORAGE_KEY = 'tt-group-call-pins';
const MAX_STORED_CALLS = 5;

type StoredPins = {
  callId: string;
  pins: VideoParticipant[];
};

export function loadCallPins(callId: string): VideoParticipant[] {
  const pins = readStoredPins().find((stored) => stored.callId === callId)?.pins;
  if (!Array.isArray(pins)) return [];

  return pins.filter((pin) => (
    typeof pin?.id === 'string' && (pin.type === 'video' || pin.type === 'screen')
  ));
}

export function saveCallPins(callId: string, pins: VideoParticipant[]) {
  const storedPins = [...readStoredPins().filter((stored) => stored.callId !== callId), { callId, pins }];

  try {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(storedPins.slice(-MAX_STORED_CALLS)));
  } catch {
    // The pins still last until the page is closed
  }
}

// The pins of one call, as they were kept before several calls could be joined, are dropped
function readStoredPins(): StoredPins[] {
  try {
    const stored = JSON.parse(sessionStorage.getItem(STORAGE_KEY) || 'null') as StoredPins[] | null;
    return Array.isArray(stored) ? stored.filter((item) => typeof item?.callId === 'string') : [];
  } catch {
    return [];
  }
}
