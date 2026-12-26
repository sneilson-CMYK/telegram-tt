import type { ApiGroupCall, ApiGroupCallMessage } from '../../api/types';
import type { GroupCallParticipant } from '../../lib/vibecalls';
import type { GlobalState } from '../types';

import { omit } from '../../util/iteratees';
import { selectChat } from '../selectors';
import { selectGroupCall } from '../selectors/calls';
import { updateChatFullInfo } from './chats';

// How many messages of a call's chat are kept
const GROUP_CALL_MESSAGES_LIMIT = 200;

export function updateGroupCall<T extends GlobalState>(
  global: T,
  groupCallId: string,
  groupCallUpdate: Partial<ApiGroupCall>,
  addToParticipantCount?: number,
  resetParticipantCount?: number,
): T {
  const unfiltered = Object.values({
    ...global.groupCalls.byId[groupCallId]?.participants,
    ...groupCallUpdate.participants,
  });
  const filtered = unfiltered.filter(({ isLeft }) => !isLeft);
  const participants = filtered.reduce((acc: Record<string, GroupCallParticipant>, el) => {
    acc[el.id] = el;
    return acc;
  }, {});

  return {
    ...global,
    groupCalls: {
      ...global.groupCalls,
      byId: {
        ...global.groupCalls.byId,
        [groupCallId]: {
          ...global.groupCalls.byId[groupCallId],
          ...omit(groupCallUpdate, ['participantsCount']),
          ...(addToParticipantCount && {
            participantsCount: global.groupCalls.byId[groupCallId].participantsCount + addToParticipantCount,
          }),
          ...(resetParticipantCount !== undefined && {
            participantsCount: resetParticipantCount,
          }),
          participants,
        },
      },
    },
  };
}

// One's own message is shown right away with a negative ID. The copy the server sends back takes its place.
export function addGroupCallMessage<T extends GlobalState>(
  global: T, groupCallId: string, message: ApiGroupCallMessage,
): T {
  const groupCall = selectGroupCall(global, groupCallId);
  if (!groupCall) return global;

  const messages = groupCall.messages || [];
  if (messages.some(({ id }) => id === message.id)) return global;

  const localIndex = message.id > 0 ? messages.findIndex(({ id, senderId, text }) => (
    id < 0 && senderId === message.senderId && text.text === message.text.text
  )) : -1;
  const newMessages = localIndex !== -1
    ? [...messages.slice(0, localIndex), message, ...messages.slice(localIndex + 1)]
    : [...messages, message];

  return updateGroupCall(global, groupCallId, { messages: newMessages.slice(-GROUP_CALL_MESSAGES_LIMIT) });
}

export function deleteGroupCallMessages<T extends GlobalState>(
  global: T, groupCallId: string, messageIds: number[],
): T {
  const messages = selectGroupCall(global, groupCallId)?.messages;
  if (!messages?.some(({ id }) => messageIds.includes(id))) return global;

  return updateGroupCall(global, groupCallId, { messages: messages.filter(({ id }) => !messageIds.includes(id)) });
}

export function removeGroupCall<T extends GlobalState>(
  global: T,
  groupCallId: string,
): T {
  const groupCall = selectGroupCall(global, groupCallId);
  if (groupCall && groupCall.chatId) {
    const chat = selectChat(global, groupCall.chatId);
    if (chat) {
      global = updateChatFullInfo(global, groupCall.chatId, {
        groupCallId: undefined,
      });
    }
  }

  return {
    ...global,
    groupCalls: {
      ...global.groupCalls,
      byId: {
        ...omit(global.groupCalls.byId, [groupCallId.toString()]),
      },
    },
  };
}

export function addActiveGroupCall<T extends GlobalState>(global: T, groupCallId: string): T {
  if (global.groupCalls.activeGroupCallIds.includes(groupCallId)) return global;

  return {
    ...global,
    groupCalls: {
      ...global.groupCalls,
      activeGroupCallIds: [...global.groupCalls.activeGroupCallIds, groupCallId],
    },
  };
}

export function removeActiveGroupCall<T extends GlobalState>(global: T, groupCallId: string): T {
  if (!global.groupCalls.activeGroupCallIds.includes(groupCallId)) return global;

  return {
    ...global,
    groupCalls: {
      ...global.groupCalls,
      activeGroupCallIds: global.groupCalls.activeGroupCallIds.filter((id) => id !== groupCallId),
    },
  };
}

// What is known of a call's participants dates from the last time it was joined or shown: no update about them comes
// meanwhile. Without them and the page they were loaded up to, a join loads them all anew.
export function resetGroupCallParticipants<T extends GlobalState>(global: T, groupCallId: string): T {
  const groupCall = selectGroupCall(global, groupCallId);
  if (!groupCall) return global;

  return {
    ...global,
    groupCalls: {
      ...global.groupCalls,
      byId: {
        ...global.groupCalls.byId,
        [groupCallId]: {
          ...groupCall,
          participants: {},
          nextOffset: undefined,
        },
      },
    },
  };
}

export function updateGroupCallParticipant<T extends GlobalState>(
  global: T,
  groupCallId: string,
  userId: string,
  participantUpdate: Partial<GroupCallParticipant>,
  noUpdateCount = false,
): T {
  const groupCall = selectGroupCall(global, groupCallId);
  if (!groupCall) {
    return global;
  }

  return updateGroupCall(global, groupCallId, {
    participants: {
      ...groupCall.participants,
      [userId]: {
        ...groupCall.participants[userId],
        ...participantUpdate,
      },
    },
  }, participantUpdate.isLeft
    ? (noUpdateCount ? 0 : -1)
    : (groupCall.participants[userId] || noUpdateCount ? 0 : 1));
}
