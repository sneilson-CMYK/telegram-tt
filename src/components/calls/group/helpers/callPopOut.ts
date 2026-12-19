import { createSignal } from '../../../../util/signals';

// The calls that are in windows of their own. The main window's call bar shows their controls then.
export const [getPoppedOutCallIds, setPoppedOutCallIds] = createSignal<string[]>([]);

export function setIsCallPoppedOut(callId: string, isPoppedOut: boolean) {
  const callIds = getPoppedOutCallIds();
  if (callIds.includes(callId) === isPoppedOut) return;

  setPoppedOutCallIds(isPoppedOut ? [...callIds, callId] : callIds.filter((id) => id !== callId));
}
