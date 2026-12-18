// A call whose connection is lost is left and joined again, which mounts the call window anew. What is known about
// the rejoin lives here, so that the new window can tell it is a rejoin and automatic rejoins do not go on forever.

// Automatic rejoins within this time count together
const AUTO_REJOIN_WINDOW = 5 * 60 * 1000;
const MAX_AUTO_REJOINS = 3;
// A rejoin that never got through is forgotten after this long, so that joining the call later is not taken for it
const REJOIN_EXPIRY = 60 * 1000;

let rejoiningCallId: string | undefined;
let rejoinStartedAt = 0;
let autoRejoinTimes: number[] = [];

export function markCallRejoining(callId: string, isAuto: boolean) {
  rejoiningCallId = callId;
  rejoinStartedAt = Date.now();
  if (isAuto) autoRejoinTimes.push(rejoinStartedAt);
}

export function checkIsCallRejoining(callId: string) {
  return rejoiningCallId === callId && Date.now() - rejoinStartedAt < REJOIN_EXPIRY;
}

// The rejoin is over once the call is connected again
export function clearCallRejoining(callId: string) {
  if (rejoiningCallId === callId) rejoiningCallId = undefined;
}

export function canAutoRejoin() {
  const now = Date.now();
  autoRejoinTimes = autoRejoinTimes.filter((time) => now - time < AUTO_REJOIN_WINDOW);
  return autoRejoinTimes.length < MAX_AUTO_REJOINS;
}
