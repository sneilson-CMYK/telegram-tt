// A call whose connection is lost is left and joined again, which mounts the call window anew. What is known about
// the rejoins of each call lives here, so that the new window can tell it is a rejoin and automatic rejoins do not go
// on forever.

// Automatic rejoins within this time count together
const AUTO_REJOIN_WINDOW = 5 * 60 * 1000;
const MAX_AUTO_REJOINS = 3;
// A rejoin that never got through is forgotten after this long, so that joining the call later is not taken for it
const REJOIN_EXPIRY = 60 * 1000;

// When each call's rejoin started, by the call
const rejoinStartTimes = new Map<string, number>();
const autoRejoinTimesByCallId = new Map<string, number[]>();

export function markCallRejoining(callId: string, isAuto: boolean) {
  const now = Date.now();
  rejoinStartTimes.set(callId, now);
  if (isAuto) {
    autoRejoinTimesByCallId.set(callId, [...(autoRejoinTimesByCallId.get(callId) || []), now]);
  } else {
    // The Rejoin button starts the count anew
    autoRejoinTimesByCallId.delete(callId);
  }
}

export function checkIsCallRejoining(callId: string) {
  const startTime = rejoinStartTimes.get(callId);
  return startTime !== undefined && Date.now() - startTime < REJOIN_EXPIRY;
}

// The rejoin is over once the call is connected again
export function clearCallRejoining(callId: string) {
  rejoinStartTimes.delete(callId);
}

export function canAutoRejoin(callId: string) {
  const now = Date.now();
  const times = (autoRejoinTimesByCallId.get(callId) || []).filter((time) => now - time < AUTO_REJOIN_WINDOW);
  autoRejoinTimesByCallId.set(callId, times);
  return times.length < MAX_AUTO_REJOINS;
}
