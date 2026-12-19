import type { ApiError, ApiGroupCall, ApiUpdateGroupCallChainBlocks } from '../../../api/types';
import type { E2eCallUpdate } from '../../../lib/tde2e/e2eCall';
import type { JoinGroupCallPayload } from '../../../lib/vibecalls';
import type { ConferenceChain } from '../../../lib/vibecalls/group/conferenceChain';
import type { RequiredGlobalActions } from '../../index';
import type { ActionReturnType } from '../../types';

import { DEBUG_CALLS, GROUP_CALL_VOLUME_MULTIPLIER } from '../../../config';
import {
  isStreamEnabled,
  joinGroupCall,
  leaveGroupCall,
  setGroupCallAudioLevels,
  setVolume, startSharingScreen,
  stopPhoneCall,
  toggleStream,
} from '../../../lib/vibecalls';
import { createConferenceChain } from '../../../lib/vibecalls/group/conferenceChain';
import { logDebugMessage } from '../../../util/debugConsole';
import { buildEmojiFingerprint } from '../../../util/emojiFingerprint';
import { getCurrentTabId } from '../../../util/establishMultitabRole';
import { EMOJI_DATA, EMOJI_OFFSETS } from '../../../util/phoneCallEmojiConstants';
import { getServerTime } from '../../../util/serverTime';
import { callApi } from '../../../api/gramjs';
import { addActionHandler, getGlobal, setGlobal } from '../../index';
import {
  addGroupCallMessage,
  deleteGroupCallMessages,
  removeGroupCall,
  updateActiveGroupCall,
  updateGroupCall,
} from '../../reducers/calls';
import { updateTabState } from '../../reducers/tabs';
import {
  selectChat, selectPeer, selectTabState, selectUser,
} from '../../selectors';
import {
  selectActiveGroupCall, selectGroupCall, selectPhoneCallUser,
} from '../../selectors/calls';
import { getGroupCallAudioContext, getGroupCallAudioElement, removeGroupCallAudioElement } from '../ui/calls';
import { loadFullChat } from './chats';

type E2eCall = typeof import('../../../lib/tde2e/e2eCall');

const HANG_UP_UI_DELAY = 500;
// The emoji are made of the first bytes of the hash, as for a call of two
const CONFERENCE_EMOJI_HASH_SIZE = 32;
// A conference call that one loses again this soon after joining it again by itself is left
const CONFERENCE_REJOIN_INTERVAL = 60000;
const CONFERENCE_FORBIDDEN_ERRORS = new Set(['GROUPCALL_FORBIDDEN', 'GROUPCALL_INVALID']);

// One's own messages in a call's chat count down from here until the server gives them their IDs
let lastLocalMessageId = 0;
// The key chain of the conference call that is joined
let conferenceChain: ConferenceChain | undefined;
let lastConferenceRejoinTime = 0;

addActionHandler('leaveGroupCall', async (global, actions, payload): Promise<void> => {
  const {
    isFromLibrary, shouldDiscard, shouldRemove, rejoin,
    isPageUnload, tabId = getCurrentTabId(),
  } = payload || {};

  conferenceChain?.stop();
  conferenceChain = undefined;

  const groupCall = selectActiveGroupCall(global);
  if (!groupCall) {
    return;
  }

  global = updateActiveGroupCall(
    global, { connectionState: 'disconnected', e2eEmoji: undefined }, groupCall.participantsCount - 1,
  );
  global = {
    ...global,
    groupCalls: {
      ...global.groupCalls,
      activeGroupCallId: undefined,
    },
  };
  setGlobal(global);

  const localParticipantId = groupCall.localJoinAsId ?? global.currentUserId;
  const source = groupCall.localSource
    ?? (localParticipantId ? groupCall.participants[localParticipantId]?.source : undefined);
  await callApi('leaveGroupCall', {
    call: groupCall, isPageUnload, source,
  });
  await callApi('abortRequestGroup', 'call');

  if (shouldDiscard) {
    await callApi('discardGroupCall', {
      call: groupCall,
    });
  }

  global = getGlobal();
  if (shouldRemove) {
    global = removeGroupCall(global, groupCall.id);
  }

  removeGroupCallAudioElement();

  setGlobal(global);

  actions.toggleGroupCallPanel({ force: undefined, tabId });

  if (!isFromLibrary) {
    leaveGroupCall();
  }

  actions.afterHangUp();

  if (rejoin) {
    actions.requestMasterAndJoinGroupCall({
      ...rejoin,
      tabId,
    });
  }
});

addActionHandler('toggleGroupCallVideo', async (global, actions): Promise<void> => {
  const groupCall = selectActiveGroupCall(global);
  const user = selectUser(global, global.currentUserId!);
  if (!user || !groupCall) {
    return;
  }

  const wasEnabled = isStreamEnabled('video');
  await toggleStream('video');

  // The camera is missing, busy in another app, or brings no picture
  if (!wasEnabled && !isStreamEnabled('video')) {
    actions.showNotification({ message: { key: 'GroupCallCameraFailed' }, tabId: getCurrentTabId() });
    return;
  }

  await callApi('editGroupCallParticipant', {
    call: groupCall,
    videoStopped: !isStreamEnabled('video'),
    participant: user,
  });
});

addActionHandler('requestToSpeak', (global, actions, payload): ActionReturnType => {
  const { value } = payload || { value: true };
  const groupCall = selectActiveGroupCall(global);
  const user = selectUser(global, global.currentUserId!);
  if (!user || !groupCall) {
    return;
  }

  void callApi('editGroupCallParticipant', {
    call: groupCall,
    raiseHand: value,
    participant: user,
  });
});

addActionHandler('setGroupCallParticipantVolume', (global, actions, payload): ActionReturnType => {
  const { participantId, volume } = payload;

  const groupCall = selectActiveGroupCall(global);
  const user = selectUser(global, participantId);
  if (!user || !groupCall) {
    return;
  }

  setVolume(participantId, Math.floor(volume / GROUP_CALL_VOLUME_MULTIPLIER) / 100);

  void callApi('editGroupCallParticipant', {
    call: groupCall,
    volume: Number(volume),
    participant: user,
  });
});

addActionHandler('toggleGroupCallMute', async (global, actions, payload): Promise<void> => {
  const { participantId, value } = payload || {};
  const groupCall = selectActiveGroupCall(global);
  const user = selectUser(global, participantId || global.currentUserId!);
  if (!user || !groupCall) {
    return;
  }

  const muted = value === undefined ? isStreamEnabled('audio', user.id) : value;

  if (!participantId) {
    await toggleStream('audio');
  } else {
    setVolume(participantId, muted ? 0 : 1);
  }

  await callApi('editGroupCallParticipant', {
    call: groupCall,
    muted,
    participant: user,
  });
});

// The message shows right away. The server sends it back as every participant gets it, which takes its place.
addActionHandler('sendGroupCallMessage', async (global, actions, payload): Promise<void> => {
  const { text } = payload;
  const groupCall = selectActiveGroupCall(global);
  const senderId = groupCall?.localJoinAsId ?? global.currentUserId;
  if (!groupCall || !senderId) return;

  lastLocalMessageId--;
  const localId = lastLocalMessageId;
  global = addGroupCallMessage(global, groupCall.id, {
    id: localId, senderId, date: getServerTime(), text: { text },
  });
  setGlobal(global);

  const isSent = await callApi('sendGroupCallMessage', { call: groupCall, text });
  if (isSent) return;

  global = getGlobal();
  global = deleteGroupCallMessages(global, groupCall.id, [localId]);
  setGlobal(global);
});

addActionHandler('toggleGroupCallPresentation', async (global, actions, payload): Promise<void> => {
  const groupCall = selectActiveGroupCall(global);
  const user = selectUser(global, global.currentUserId!);
  if (!user || !groupCall) {
    return;
  }

  const value = payload?.value !== undefined ? payload?.value : !isStreamEnabled('presentation');
  if (value) {
    const params = await startSharingScreen();
    if (!params) {
      return;
    }

    await callApi('joinGroupCallPresentation', {
      call: groupCall,
      params,
    });
  } else {
    await toggleStream('presentation', false);
    await callApi('leaveGroupCallPresentation', {
      call: groupCall,
    });
  }

  await callApi('editGroupCallParticipant', {
    call: groupCall,
    presentationPaused: !isStreamEnabled('presentation'),
    participant: user,
  });
});

addActionHandler('connectToActiveGroupCall', async (global, actions, payload): Promise<void> => {
  const { tabId = getCurrentTabId() } = payload || {};
  const groupCall = selectActiveGroupCall(global);
  if (!groupCall) return;

  if (groupCall.connectionState === 'discarded') {
    actions.showNotification({ message: { key: 'VoiceChatInactive' }, tabId });
    return;
  }

  const audioElement = getGroupCallAudioElement();
  const audioContext = getGroupCallAudioContext();

  if (!audioElement || !audioContext) {
    return;
  }

  const { currentUserId } = global;

  if (!currentUserId) return;

  const localParticipantId = groupCall.localJoinAsId ?? currentUserId;
  const joinAs = groupCall.localJoinAsId ? selectPeer(global, groupCall.localJoinAsId) : undefined;
  if (groupCall.localJoinAsId && !joinAs) return;

  const e2e = groupCall.isConference ? await import('../../../lib/tde2e/e2eCall') : undefined;
  if (e2e && !e2e.IS_E2E_CALL_SUPPORTED) {
    actions.showNotification({ message: { key: 'ConferenceCallUnsupported' }, tabId });
    actions.leaveGroupCall({ tabId });
    return;
  }

  const params = await joinGroupCall(localParticipantId, audioContext, audioElement, actions.apiUpdate, Boolean(e2e));
  if (!params) {
    actions.showNotification({
      message: { key: 'VoiceChatJoinFailed' },
      tabId,
    });
    actions.leaveGroupCall({ tabId });
    return;
  }

  if (e2e) {
    const isJoined = await joinConferenceCall(actions, groupCall, params, e2e, tabId);
    if (!isJoined) return;
  } else {
    const result = await callApi('joinGroupCall', {
      call: groupCall,
      params,
      inviteHash: groupCall.inviteHash,
      joinAs,
    });

    if (!result) {
      actions.showNotification({
        message: { key: 'VoiceChatJoinFailed' },
        tabId,
      });
      actions.leaveGroupCall({ tabId });
      return;
    }
  }

  global = getGlobal();

  if (params.ssrc !== undefined) {
    global = updateActiveGroupCall(global, { localSource: params.ssrc });
    setGlobal(global);
  }

  actions.loadMoreGroupCallParticipants();

  if (groupCall.chatId) {
    const chat = selectChat(global, groupCall.chatId);
    if (!chat) return;
    await loadFullChat(global, actions, chat);
  }
});

// Joins a conference call with a new key and keeps its chain in step until the call is left. A join that fails
// is told about and left.
async function joinConferenceCall(
  actions: RequiredGlobalActions, groupCall: ApiGroupCall, params: JoinGroupCallPayload, e2e: E2eCall, tabId: number,
) {
  const global = getGlobal();
  const chain = createConferenceChain({
    e2e,
    userId: global.currentUserId!,
    api: {
      fetchBlocks: ({ subChainId, offset, limit }) => callApi('fetchGroupCallChainBlocks', {
        call: groupCall, subChainId, offset, limit,
      }),
      join: async ({ publicKey, block }) => Boolean(await callApi('joinGroupCall', {
        call: groupCall, params, publicKey, block,
      })),
      sendBroadcast: (block) => callApi('sendConferenceCallBroadcast', { call: groupCall, block }),
      removeLeftUsers: ({ userIds, block }) => callApi('deleteConferenceCallParticipants', {
        call: groupCall, ids: userIds, block, isOnlyLeft: true,
      }),
      findLeftUserIds: (userIds) => findLeftConferenceUserIds(groupCall, userIds),
    },
    onUpdate: (update) => updateConferenceEmoji(groupCall.id, update),
    onBroken: (error) => handleBrokenConferenceChain(actions, groupCall, tabId, error),
    log: logConferenceCall,
  });
  conferenceChain = chain;
  e2e.setE2eCallHandlers({
    onAudioLevels: setGroupCallAudioLevels,
    onFailure: (error) => leaveFailedConferenceCall(actions, groupCall.id, tabId, error),
  });

  let failureKey: 'ConferenceCallJoinFailed' | 'ConferenceCallNotAccessible' = 'ConferenceCallJoinFailed';
  try {
    const isJoined = await chain.join();
    if (isJoined) return true;
  } catch (err) {
    logConferenceCall('join failed', err);
    if (checkIsConferenceForbiddenError(err)) failureKey = 'ConferenceCallNotAccessible';
  }

  // Left while joining
  if (conferenceChain !== chain) return false;

  actions.showNotification({ message: { key: failureKey }, tabId });
  actions.leaveGroupCall({ tabId });
  return false;
}

export function handleConferenceChainBlocks({ subChainId, blocks, nextOffset }: ApiUpdateGroupCallChainBlocks) {
  conferenceChain?.handleBlocks(subChainId, { blocks, nextOffset });
}

// The participants of the joined conference call have changed, and some may have left its chain behind
export function scheduleConferenceRemovalCheck() {
  conferenceChain?.scheduleRemovalCheck();
}

// The ones of the chain's users that the server no longer has in the call. Only those who are missing from the known
// participants are asked about, which takes their peers: the users never seen are left to the other participants.
async function findLeftConferenceUserIds(groupCall: ApiGroupCall, userIds: string[]) {
  const global = getGlobal();
  const participants = selectGroupCall(global, groupCall.id)?.participants;
  const peers = userIds
    .filter((id) => !participants?.[id])
    .map((id) => selectPeer(global, id))
    .filter(Boolean);
  if (!peers.length) return [];

  const presentParticipants = await callApi('fetchGroupCallParticipantsByPeers', { call: groupCall, peers });
  if (!presentParticipants) return [];

  const presentIds = new Set(presentParticipants.map(({ id }) => id));
  return peers.map(({ id }) => id).filter((id) => !presentIds.has(id));
}

function updateConferenceEmoji(groupCallId: string, { emojiHash }: E2eCallUpdate) {
  const e2eEmoji = emojiHash ? buildEmojiFingerprint(
    Uint8Array.from(emojiHash.slice(0, CONFERENCE_EMOJI_HASH_SIZE), (char) => char.charCodeAt(0)),
    EMOJI_DATA,
    EMOJI_OFFSETS,
  ) : undefined;

  let global = getGlobal();
  const groupCall = selectGroupCall(global, groupCallId);
  if (!groupCall || groupCall.e2eEmoji === e2eEmoji) return;

  global = updateGroupCall(global, groupCallId, { e2eEmoji });
  setGlobal(global);
}

// One is no longer in the call's chain: someone removed one as left, or a block could not be applied. The call is
// joined again with a new key, unless that was just done.
function handleBrokenConferenceChain(
  actions: RequiredGlobalActions, groupCall: ApiGroupCall, tabId: number, error: unknown,
) {
  logConferenceCall('chain broken', error);
  const global = getGlobal();
  if (global.groupCalls.activeGroupCallId !== groupCall.id) return;

  const now = Date.now();
  if (now - lastConferenceRejoinTime < CONFERENCE_REJOIN_INTERVAL) {
    actions.showNotification({
      message: {
        key: checkIsConferenceForbiddenError(error) ? 'ConferenceCallNotAccessible' : 'ConferenceCallEncryptionFailed',
      },
      tabId,
    });
    actions.leaveGroupCall({ tabId });
    return;
  }

  lastConferenceRejoinTime = now;
  actions.leaveGroupCall({ rejoin: { id: groupCall.id, accessHash: groupCall.accessHash }, tabId });
}

function leaveFailedConferenceCall(actions: RequiredGlobalActions, groupCallId: string, tabId: number, error: string) {
  logConferenceCall('encryption failed', error);
  const global = getGlobal();
  if (global.groupCalls.activeGroupCallId !== groupCallId) return;

  actions.showNotification({ message: { key: 'ConferenceCallEncryptionFailed' }, tabId });
  actions.leaveGroupCall({ tabId });
}

function checkIsConferenceForbiddenError(error: unknown) {
  return CONFERENCE_FORBIDDEN_ERRORS.has((error as ApiError | undefined)?.message || '');
}

function logConferenceCall(message: string, error?: unknown) {
  if (!DEBUG_CALLS) return;

  logDebugMessage('warn', `[ConferenceCall] ${message}`, {
    error: (error as { message?: string } | undefined)?.message ?? error,
  });
}

addActionHandler('connectToActivePhoneCall', async (global, actions): Promise<void> => {
  const { phoneCall } = global;

  if (!phoneCall) return;

  const user = selectPhoneCallUser(global);

  if (!user) return;

  const dhConfig = await callApi('fetchDhConfig');

  if (!dhConfig) return;

  await callApi('createPhoneCallState', {
    isOutgoing: true,
    shouldUseSctp: phoneCall.customParameters?.shouldUseSctp ?? true,
  });

  const gAHash = await callApi('requestPhoneCall', dhConfig);

  const result = await callApi('requestCall', { user, gAHash, isVideo: phoneCall.isVideo });

  if (!result) {
    if ('hangUp' in actions) actions.hangUp({ tabId: getCurrentTabId() });
  }
});

addActionHandler('acceptCall', async (global, actions): Promise<void> => {
  const { phoneCall } = global;

  if (!phoneCall?.gAHash) return;

  const dhConfig = await callApi('fetchDhConfig');
  if (!dhConfig) return;

  await callApi('createPhoneCallState', {
    isOutgoing: false,
    shouldUseSctp: phoneCall.customParameters?.shouldUseSctp ?? true,
  });

  let gB;
  try {
    gB = await callApi('acceptPhoneCall', { ...dhConfig, gAHash: phoneCall.gAHash });
  } catch (err) {
    logPhoneCallDebug('Failed to accept phone call', {
      callId: phoneCall.id,
      error: summarizeError(err),
    });
    if ('hangUp' in actions) actions.hangUp({ tabId: getCurrentTabId() });
    return;
  }

  global = getGlobal();
  if (global.phoneCall?.id !== phoneCall.id) return;

  global = {
    ...global,
    phoneCall: {
      ...global.phoneCall,
      isKeyExchangeOwner: true,
    },
  };
  setGlobal(global);

  const isAccepted = await callApi('acceptCall', { call: phoneCall, gB });
  if (isAccepted) return;

  global = getGlobal();
  if (global.phoneCall?.id !== phoneCall.id) return;

  global = {
    ...global,
    phoneCall: {
      ...global.phoneCall,
      isKeyExchangeOwner: undefined,
    },
  };
  setGlobal(global);
});

addActionHandler('sendSignalingData', (global, actions, payload): ActionReturnType => {
  const { phoneCall } = global;
  if (!phoneCall) {
    return;
  }

  (async () => {
    try {
      const encodedData = await callApi('encodePhoneCallData', { data: payload });

      if (!encodedData) {
        return;
      }

      await callApi('sendSignalingData', { data: encodedData, call: phoneCall });
      const pendingPackets = await callApi('drainPhoneCallSignalingData');
      if (!pendingPackets) return;

      for (const data of pendingPackets) {
        await callApi('sendSignalingData', { data, call: phoneCall });
      }
    } catch (error) {
      logPhoneCallDebug('Failed to send phone call signaling data', {
        error: summarizeError(error),
      });
    }
  })();
});

function logPhoneCallDebug<Data extends object>(message: string, data: Data) {
  if (!DEBUG_CALLS) return;

  logDebugMessage('warn', `[PhoneCall] ${message}`, data);
}

function summarizeError(error: unknown) {
  return error instanceof Error ? {
    name: error.name,
    message: error.message,
  } : String(error);
}

addActionHandler('closeCallRatingModal', (global, actions, payload): ActionReturnType => {
  const { tabId = getCurrentTabId() } = payload || {};
  return updateTabState(global, {
    ratingPhoneCall: undefined,
  }, tabId);
});

addActionHandler('setCallRating', (global, actions, payload): ActionReturnType => {
  const { rating, comment, tabId = getCurrentTabId() } = payload;

  const { ratingPhoneCall } = selectTabState(global, tabId);
  if (!ratingPhoneCall) {
    return undefined;
  }

  callApi('setCallRating', { call: ratingPhoneCall, rating, comment });

  return updateTabState(global, {
    ratingPhoneCall: undefined,
  }, tabId);
});

addActionHandler('hangUp', (global, actions, payload): ActionReturnType => {
  const { isPageUnload, tabId = getCurrentTabId() } = payload || {};
  const { phoneCall } = global;

  if (!phoneCall) return undefined;

  if (phoneCall.state === 'discarded') {
    callApi('destroyPhoneCallState');
    stopPhoneCall();

    global = {
      ...global,
      phoneCall: undefined,
    };
    setGlobal(global);
    actions.toggleGroupCallPanel({ force: undefined, tabId });

    actions.afterHangUp();

    return undefined;
  }

  callApi('destroyPhoneCallState');
  stopPhoneCall();
  callApi('discardCall', { call: phoneCall, isPageUnload });

  if (phoneCall.state === 'requesting') {
    global = {
      ...global,
      phoneCall: undefined,
    };
    setGlobal(global);
    actions.toggleGroupCallPanel({ force: undefined, tabId });

    actions.afterHangUp();

    return undefined;
  }

  setTimeout(() => {
    global = getGlobal();
    global = {
      ...global,
      phoneCall: undefined,
    };
    setGlobal(global);

    actions.toggleGroupCallPanel({ force: undefined, tabId });
    actions.afterHangUp();
  }, HANG_UP_UI_DELAY);

  return undefined;
});
