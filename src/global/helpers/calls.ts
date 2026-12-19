import type { ApiMessage } from '../../api/types';
import type { ApiMessageAction, ApiMessageActionConferenceCall } from '../../api/types/messageActions';

// How a conference call went for the user it invited: still ringing, joined, missed or declined, or left after some
// time. A duration goes before the flags, as in Telegram's apps.
export type ConferenceCallMessageState = 'invitation' | 'active' | 'missed' | 'ended';

// An invitation that rings is shown with its sound. One that comes while the user cannot answer it is declined.
export type ConferenceInviteDecision = 'ring' | 'decline';

// The time a call rings when the server config does not tell it, as TDLib takes it
export const DEFAULT_CALL_RING_TIMEOUT_MS = 90000;

// Calls are shown as messages of their own rather than as service messages
export function checkIsCallAction(action?: ApiMessageAction) {
  return action?.type === 'phoneCall' || action?.type === 'conferenceCall';
}

export function getConferenceCallMessageState({
  duration, isMissed, isActive,
}: ApiMessageActionConferenceCall): ConferenceCallMessageState {
  if (duration !== undefined) return 'ended';
  if (isMissed) return 'missed';
  if (isActive) return 'active';
  return 'invitation';
}

// What a new message does as an invitation of the current user to a conference call. It rings unless the session does
// not take calls, the user is in that call already, it rings already, or it is older than the time a call rings. While
// the user is in another call, it is declined.
export function getConferenceInviteDecision({
  message, currentUserId, serverTime, ringTimeoutMs, activeGroupCallId, ringingCallId, isInCall,
  areCallRequestsDisabled,
}: {
  message: ApiMessage;
  currentUserId?: string;
  // In seconds, as message dates are
  serverTime: number;
  ringTimeoutMs: number;
  activeGroupCallId?: string;
  ringingCallId?: string;
  // In a call of two or in any group call
  isInCall: boolean;
  areCallRequestsDisabled?: boolean;
}): ConferenceInviteDecision | undefined {
  const { action } = message.content;
  if (action?.type !== 'conferenceCall' || getConferenceCallMessageState(action) !== 'invitation') return undefined;
  if (message.isOutgoing || message.senderId === currentUserId || message.chatId === currentUserId) return undefined;
  if (areCallRequestsDisabled) return undefined;
  if (action.callId === activeGroupCallId || action.callId === ringingCallId) return undefined;
  // An invitation that is too old to ring is left to the server, which marks it as missed. This also keeps the ones
  // that come as the app catches up from being declined.
  if (message.date * 1000 + ringTimeoutMs < serverTime * 1000) return undefined;
  if (isInCall || ringingCallId) return 'decline';

  return 'ring';
}
