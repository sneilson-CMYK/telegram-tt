import type { GlobalState } from '../types';

import { getHasAdminRight, getMainUsername } from '../helpers';
import { selectChat, selectChatFullInfo } from './chats';
import { selectUser } from './users';

export function selectChatGroupCall<T extends GlobalState>(global: T, chatId: string) {
  const fullInfo = selectChatFullInfo(global, chatId);
  if (!fullInfo || !fullInfo.groupCallId) return undefined;

  return selectGroupCall(global, fullInfo.groupCallId);
}

export function selectGroupCall<T extends GlobalState>(global: T, groupCallId: string) {
  return global.groupCalls.byId[groupCallId];
}

export function selectGroupCallParticipant<T extends GlobalState>(
  global: T, groupCallId: string, participantId: string,
) {
  return selectGroupCall(global, groupCallId)?.participants[participantId];
}

export function selectIsGroupCallActive<T extends GlobalState>(global: T, groupCallId: string) {
  return global.groupCalls.activeGroupCallIds.includes(groupCallId);
}

export function selectHasActiveGroupCall<T extends GlobalState>(global: T) {
  return global.groupCalls.activeGroupCallIds.length > 0;
}

// The encrypted call among the joined ones. There is one at most, as the encryption serves one call at a time.
export function selectActiveConferenceCall<T extends GlobalState>(global: T) {
  const groupCallId = global.groupCalls.activeGroupCallIds.find((id) => selectGroupCall(global, id)?.isConference);
  return groupCallId ? selectGroupCall(global, groupCallId) : undefined;
}

export function selectIsAdminInGroupCall<T extends GlobalState>(global: T, groupCallId: string): boolean {
  const chatId = selectGroupCall(global, groupCallId)?.chatId;

  if (!chatId) return false;

  const chat = selectChat(global, chatId);
  if (!chat) return false;

  return getHasAdminRight(chat, 'manageCall');
}

export function selectPhoneCallUser<T extends GlobalState>(global: T) {
  const { phoneCall, currentUserId } = global;
  if (!phoneCall || !phoneCall.participantId || !phoneCall.adminId) {
    return undefined;
  }

  const id = phoneCall.adminId === currentUserId ? phoneCall.participantId : phoneCall.adminId;
  return selectUser(global, id);
}

export function selectCanInviteToGroupCall<T extends GlobalState>(global: T, groupCallId: string) {
  const groupCall = selectGroupCall(global, groupCallId);

  // Anyone in a conference call invites people to it
  if (groupCall?.isConference) {
    return true;
  }

  if (!groupCall || !groupCall.chatId) {
    return false;
  }

  const chat = selectChat(global, groupCall.chatId);
  if (!chat) {
    return false;
  }

  const hasPublicUsername = Boolean(getMainUsername(chat));
  if (hasPublicUsername) {
    return true;
  }

  const inviteLink = selectChatFullInfo(global, chat.id)?.inviteLink;
  return Boolean(inviteLink);
}
