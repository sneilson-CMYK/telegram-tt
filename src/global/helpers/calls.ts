import type { ApiMessage, ApiPhoneCall } from '../../api/types';
import type { ApiMessageAction, ApiMessageActionConferenceCall } from '../../api/types/messageActions';

// How a conference call went for the user it invited: still ringing, joined, missed or declined, or left after some
// time. A duration goes before the flags, as in Telegram's apps.
export type ConferenceCallMessageState = 'invitation' | 'active' | 'missed' | 'ended';

// An invitation that rings is shown with its sound. One that comes while the user cannot answer it is declined.
export type ConferenceInviteDecision = 'ring' | 'decline';

// The time a call rings when the server config does not tell it, as TDLib takes it
export const DEFAULT_CALL_RING_TIMEOUT_MS = 90000;
// A conference call that is being created goes by this ID until the server gives it its own
export const UNCREATED_CONFERENCE_CALL_ID = 'uncreatedConferenceCall';

// A conference call's link, `https://t.me/call/<slug>` or `tg://call?slug=<slug>`, with a slug of base64url characters
const RE_CONFERENCE_CALL_LINK = /^(?:https?:\/\/)?(?:t\.me|telegram\.(?:me|dog))\/call\/([\w-]+)(?:[/?#]|$)/i;
const RE_TG_CONFERENCE_CALL_LINK = /^tg:(?:\/\/)?call\?(?:[^#]*&)?slug=([\w-]+)(?:[&#]|$)/i;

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
  message, currentUserId, serverTime, ringTimeoutMs, isCallJoined, ringingCallId, isInCall,
  areCallRequestsDisabled,
}: {
  message: ApiMessage;
  currentUserId?: string;
  // In seconds, as message dates are
  serverTime: number;
  ringTimeoutMs: number;
  // The user is in the call that the message invites to
  isCallJoined?: boolean;
  ringingCallId?: string;
  // In a call of two or in any group call
  isInCall: boolean;
  areCallRequestsDisabled?: boolean;
}): ConferenceInviteDecision | undefined {
  const { action } = message.content;
  if (action?.type !== 'conferenceCall' || getConferenceCallMessageState(action) !== 'invitation') return undefined;
  if (message.isOutgoing || message.senderId === currentUserId || message.chatId === currentUserId) return undefined;
  if (areCallRequestsDisabled) return undefined;
  if (isCallJoined || action.callId === ringingCallId) return undefined;
  // An invitation that is too old to ring is left to the server, which marks it as missed. This also keeps the ones
  // that come as the app catches up from being declined.
  if (message.date * 1000 + ringTimeoutMs < serverTime * 1000) return undefined;
  if (isInCall || ringingCallId) return 'decline';

  return 'ring';
}

// A call of two can be turned into a conference call once it is connected, if the other side's app can follow it there
// (tdesktop `Panel::addPeople`)
export function checkCanUpgradePhoneCall(phoneCall?: ApiPhoneCall) {
  return Boolean(phoneCall?.state === 'active' && phoneCall.isConnected && phoneCall.isConferenceSupported);
}

// The slug of a conference call's link, as TDLib takes it (`LinkManager::get_group_call_invite_link_slug`)
export function getConferenceCallLinkSlug(link: string) {
  return (link.match(RE_CONFERENCE_CALL_LINK) || link.match(RE_TG_CONFERENCE_CALL_LINK))?.[1];
}

// Whether the call of two that the other side ended with `call` is followed into the conference call it became. A call
// that was not going on yet is not, so that a ringing call cannot pull the user into a conference (tdesktop
// `Call::handleUpdate`). The call that one turns into a conference call oneself is forgotten before its end comes back.
export function checkShouldFollowConferenceMigration(phoneCall: ApiPhoneCall | undefined, call: ApiPhoneCall) {
  return Boolean(call.conferenceSlug && phoneCall?.id === call.id && phoneCall.state === 'active');
}
