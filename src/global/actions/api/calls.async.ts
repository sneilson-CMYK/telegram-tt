import type {
  ApiError, ApiGroupCall, ApiUpdateGroupCallChainBlocks, ApiUpdateGroupCallEncryptedMessage,
} from '../../../api/types';
import type { E2eCallUpdate } from '../../../lib/tde2e/e2eCall';
import type { JoinGroupCallPayload } from '../../../lib/vibecalls';
import type { ConferenceChain } from '../../../lib/vibecalls/group/conferenceChain';
import type { RequiredGlobalActions } from '../../index';
import type { ActionReturnType } from '../../types';

import { DEBUG_CALLS, GROUP_CALL_VOLUME_MULTIPLIER } from '../../../config';
import {
  changeGroupCallId,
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
import { pause } from '../../../util/schedulers';
import { getServerTime } from '../../../util/serverTime';
import { callApi } from '../../../api/gramjs';
import { getConferenceCallLinkSlug } from '../../helpers/calls';
import {
  buildConferenceCallMessageKey,
  decodeConferenceCallMessage,
  DEFAULT_GROUP_CALL_MESSAGE_LENGTH_LIMIT,
  encodeConferenceCallMessage,
} from '../../helpers/conferenceCallMessages';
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
const REJOIN_CHECK_INTERVAL = 100;
const REJOIN_CHECKS = 50;
const CONFERENCE_FORBIDDEN_ERRORS = new Set(['GROUPCALL_FORBIDDEN', 'GROUPCALL_INVALID']);
const USER_ALREADY_PARTICIPANT_ERROR = 'USER_ALREADY_PARTICIPANT';
// An invitation that the server neither took nor refused with an error
const INVITE_FAILED_ERROR = 'INVITE_FAILED';
// The joined conference call goes by this ID while it is being created, until the server gives it its own
export const UNCREATED_CONFERENCE_CALL_ID = 'uncreatedConferenceCall';

// One's own messages in a call's chat count down from here until the server gives them their IDs
let lastLocalMessageId = 0;
// The server does not number the messages of a conference call, so the ones that come are numbered here
let lastConferenceMessageId = 0;
// The messages of the joined conference call that have come, by `buildConferenceCallMessageKey`
const conferenceMessageKeys = new Set<string>();
// The key chain of the conference call that is joined
let conferenceChain: ConferenceChain | undefined;
let lastConferenceRejoinTime = 0;
// The conference call that is being connected to or is connected to: it is not connected to a second time
let connectedConferenceCallId: string | undefined;

addActionHandler('leaveGroupCall', async (global, actions, payload): Promise<void> => {
  const {
    isFromLibrary, shouldDiscard, shouldRemove, rejoin,
    isPageUnload, tabId = getCurrentTabId(),
  } = payload || {};

  const pendingChain = conferenceChain;
  pendingChain?.stop();
  conferenceChain = undefined;
  connectedConferenceCallId = undefined;
  if (!rejoin) lastConferenceRejoinTime = 0;

  const groupCall = selectActiveGroupCall(global);
  if (!groupCall) {
    // A conference call that is still being created: its request leaves it as it comes back
    if (pendingChain) leaveUncreatedConferenceCall(actions);
    return;
  }

  // The messages of a conference call can be read in the call only. They stay while it is joined again with a new key.
  const shouldClearMessages = groupCall.isConference && rejoin?.id !== groupCall.id;
  if (shouldClearMessages) conferenceMessageKeys.clear();

  global = updateActiveGroupCall(global, {
    connectionState: 'disconnected',
    e2eEmoji: undefined,
    messages: shouldClearMessages ? undefined : groupCall.messages,
  }, groupCall.participantsCount - 1);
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
    leaveGroupCall(groupCall.id);
  }

  actions.afterHangUp();

  if (rejoin) {
    actions.requestMasterAndJoinGroupCall({
      ...rejoin,
      tabId,
    });

    // The window of a call that is joined again may never have closed, and then it does not connect by itself
    if (groupCall.isConference && rejoin.id === groupCall.id) {
      global = getGlobal();
      for (let i = 0; i < REJOIN_CHECKS && global.groupCalls.activeGroupCallId !== groupCall.id; i++) {
        await pause(REJOIN_CHECK_INTERVAL);
        global = getGlobal();
      }

      if (global.groupCalls.activeGroupCallId === groupCall.id) {
        actions.connectToActiveGroupCall({ tabId });
      }
    }
  }
});

addActionHandler('toggleGroupCallVideo', async (global, actions): Promise<void> => {
  const groupCall = selectActiveGroupCall(global);
  const user = selectUser(global, global.currentUserId!);
  if (!user || !groupCall) {
    return;
  }

  const wasEnabled = isStreamEnabled(groupCall.id, 'video');
  await toggleStream(groupCall.id, 'video');

  // The camera is missing, busy in another app, or brings no picture
  if (!wasEnabled && !isStreamEnabled(groupCall.id, 'video')) {
    actions.showNotification({ message: { key: 'GroupCallCameraFailed' }, tabId: getCurrentTabId() });
    return;
  }

  await callApi('editGroupCallParticipant', {
    call: groupCall,
    videoStopped: !isStreamEnabled(groupCall.id, 'video'),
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

  setVolume(groupCall.id, participantId, Math.floor(volume / GROUP_CALL_VOLUME_MULTIPLIER) / 100);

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

  const muted = value === undefined ? isStreamEnabled(groupCall.id, 'audio', user.id) : value;

  if (!participantId) {
    await toggleStream(groupCall.id, 'audio');
  } else {
    setVolume(groupCall.id, participantId, muted ? 0 : 1);
  }

  await callApi('editGroupCallParticipant', {
    call: groupCall,
    muted,
    participant: user,
  });
});

// The message shows right away. The server sends it back as every participant gets it, which takes its place. A
// conference call's message is encrypted, and the one that shows stays.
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

  const isSent = groupCall.isConference
    ? await sendConferenceMessage(groupCall, text)
    : await callApi('sendGroupCallMessage', { call: groupCall, text });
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

  const value = payload?.value !== undefined ? payload?.value : !isStreamEnabled(groupCall.id, 'presentation');
  if (value) {
    const params = await startSharingScreen(groupCall.id);
    if (!params) {
      return;
    }

    await callApi('joinGroupCallPresentation', {
      call: groupCall,
      params,
    });
  } else {
    await toggleStream(groupCall.id, 'presentation', false);
    await callApi('leaveGroupCallPresentation', {
      call: groupCall,
    });
  }

  await callApi('editGroupCallParticipant', {
    call: groupCall,
    presentationPaused: !isStreamEnabled(groupCall.id, 'presentation'),
    participant: user,
  });
});

addActionHandler('connectToActiveGroupCall', async (global, actions, payload): Promise<void> => {
  const { tabId = getCurrentTabId() } = payload || {};
  const groupCall = selectActiveGroupCall(global);
  // A conference call that is created is joined by its creation, before it becomes the active call
  if (!groupCall || groupCall.id === connectedConferenceCallId) return;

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

  // Before anything is awaited, so that the call is not connected to twice
  if (groupCall.isConference) connectedConferenceCallId = groupCall.id;
  const e2e = groupCall.isConference ? await import('../../../lib/tde2e/e2eCall') : undefined;
  if (e2e && !e2e.IS_E2E_CALL_SUPPORTED) {
    actions.showNotification({ message: { key: 'ConferenceCallUnsupported' }, tabId });
    actions.leaveGroupCall({ tabId });
    return;
  }

  const params = await joinGroupCall(
    groupCall.id, localParticipantId, audioContext, audioElement, actions.apiUpdate, Boolean(e2e),
  );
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

// Creates a conference call that is joined at once, through the same chain as a join. The call becomes the active one
// as it is created, since the server gives its id only then. Then, as tdesktop goes on
// (`Instance::startedConferenceReady`), the users are invited and a call of two that it takes the place of ends.
addActionHandler('createConferenceCall', async (global, actions, payload): Promise<void> => {
  const { inviteUserIds, upgradedPhoneCallId, tabId = getCurrentTabId() } = payload || {};
  const audioElement = getGroupCallAudioElement();
  const audioContext = getGroupCallAudioContext();
  const { currentUserId } = global;
  if (!audioElement || !audioContext || !currentUserId || global.groupCalls.activeGroupCallId || conferenceChain) {
    return;
  }

  const e2e = await import('../../../lib/tde2e/e2eCall');
  const params = await joinGroupCall(
    UNCREATED_CONFERENCE_CALL_ID, currentUserId, audioContext, audioElement, actions.apiUpdate, true,
  );
  if (!params) {
    actions.showNotification({ message: { key: 'ConferenceCallCreateFailed' }, tabId });
    leaveUncreatedConferenceCall(actions);
    return;
  }

  const isJoined = await joinConferenceCall(actions, undefined, params, e2e, tabId);
  if (!isJoined) return;

  global = getGlobal();
  if (params.ssrc !== undefined) {
    global = updateActiveGroupCall(global, { localSource: params.ssrc });
    setGlobal(global);
  }

  actions.loadMoreGroupCallParticipants();

  const groupCall = selectActiveGroupCall(global);
  // Left meanwhile
  if (!groupCall) return;

  if (inviteUserIds?.length) void inviteUsersToConferenceCall(actions, groupCall, inviteUserIds, tabId);
  if (upgradedPhoneCallId) handOverPhoneCall(upgradedPhoneCallId, groupCall);
});

addActionHandler('inviteToConferenceCall', async (global, actions, payload): Promise<void> => {
  const { userIds, tabId = getCurrentTabId() } = payload;
  const groupCall = selectActiveGroupCall(global);
  if (!groupCall?.isConference) return;

  await inviteUsersToConferenceCall(actions, groupCall, userIds, tabId);
});

// Invites the users to the joined conference call, where the message that invites each of them rings for them, and
// tells how it went. The requests are sent before anything is awaited.
async function inviteUsersToConferenceCall(
  actions: RequiredGlobalActions, groupCall: ApiGroupCall, userIds: string[], tabId: number,
) {
  const global = getGlobal();
  const users = userIds.map((id) => selectUser(global, id)).filter(Boolean);
  const errors = await Promise.all(users.map(async (user) => {
    try {
      const isInvited = await callApi('inviteConferenceCallParticipant', { call: groupCall, user });
      return isInvited ? undefined : INVITE_FAILED_ERROR;
    } catch (err) {
      return (err as ApiError).message;
    }
  }));

  const invitedCount = errors.filter((error) => !error).length;
  const alreadyInCount = errors.filter((error) => error === USER_ALREADY_PARTICIPANT_ERROR).length;
  const failedCount = errors.length - invitedCount - alreadyInCount;
  ([
    ['ConferenceCallInviteSent', invitedCount],
    ['ConferenceCallInviteAlreadyIn', alreadyInCount],
    ['ConferenceCallInviteFailed', failedCount],
  ] as const).forEach(([key, count]) => {
    if (!count) return;

    actions.showNotification({
      message: { key, variables: { count }, options: { pluralValue: count } },
      tabId,
    });
  });
}

// The call of two ends with the slug of the conference call that takes its place, and the other side's app follows it
// there (tdesktop `Call::hangup` with `migrateSlug`, from `Instance::destroyCurrentCall`). One's own media of it stops
// as on hanging up, but no end of a call is shown: the conference call is the call on screen. The call is forgotten
// before it is ended, so the server's update about its end comes while one is in a group call only, and is ignored.
function handOverPhoneCall(phoneCallId: string, groupCall: ApiGroupCall) {
  let global = getGlobal();
  const { phoneCall } = global;
  // Ended meanwhile: the conference call goes on, as in tdesktop
  if (phoneCall?.id !== phoneCallId || phoneCall.state !== 'active') return;

  global = {
    ...global,
    phoneCall: undefined,
  };
  setGlobal(global);

  callApi('destroyPhoneCallState');
  stopPhoneCall();
  callApi('discardCall', {
    call: phoneCall,
    // Without a slug the call ends as hung up, as tdesktop ends it
    conferenceSlug: groupCall.inviteLink ? getConferenceCallLinkSlug(groupCall.inviteLink) : undefined,
    duration: phoneCall.startDate ? getServerTime() - phoneCall.startDate : undefined,
  });
}

// Joins a conference call with a new key, or creates one without `groupCall`, and keeps its chain in step until the
// call is left. A join that fails is told about and left.
async function joinConferenceCall(
  actions: RequiredGlobalActions,
  groupCall: ApiGroupCall | undefined,
  params: JoinGroupCallPayload,
  e2e: E2eCall,
  tabId: number,
) {
  const global = getGlobal();
  // A call that is created is known from its creation on, before the chain needs it
  let call = groupCall;
  const chain = createConferenceChain({
    e2e,
    userId: global.currentUserId!,
    api: {
      fetchBlocks: ({ subChainId, offset, limit }) => callApi('fetchGroupCallChainBlocks', {
        call: call!, subChainId, offset, limit,
      }),
      join: async ({ publicKey, block }) => Boolean(await callApi('joinGroupCall', {
        call: call!, params, publicKey, block,
      })),
      create: async ({ publicKey, block }) => {
        const result = await callApi('createConferenceCall', { params, publicKey, block });
        if (!result) return false;

        // Left while the call was being created
        if (conferenceChain !== chain) {
          void callApi('leaveGroupCall', { call: result.groupCall, source: params.ssrc });
          return false;
        }

        call = result.groupCall;
        activateCreatedConferenceCall(actions, call, tabId);
        // As a join's blocks, they come during the request
        result.chainBlocks.forEach(({ subChainId, blocks, nextOffset }) => {
          chain.handleBlocks(subChainId, { blocks, nextOffset });
        });
        return true;
      },
      sendBroadcast: (block) => callApi('sendConferenceCallBroadcast', { call: call!, block }),
      removeLeftUsers: ({ userIds, block }) => callApi('deleteConferenceCallParticipants', {
        call: call!, ids: userIds, block, isOnlyLeft: true,
      }),
      findLeftUserIds: (userIds) => findLeftConferenceUserIds(call!, userIds),
    },
    onUpdate: (update) => updateConferenceEmoji(call!.id, update),
    onBroken: (error) => handleBroken(error),
    log: logConferenceCall,
  });
  // The library and the chain both tell of a block that removes one. The first to tell joins again.
  const handleBroken = (error: unknown) => {
    if (conferenceChain !== chain || !call) return;

    chain.stop();
    conferenceChain = undefined;
    handleBrokenConferenceChain(actions, call, tabId, error);
  };
  conferenceChain = chain;
  e2e.setE2eCallHandlers({
    onAudioLevels: (levels) => setGroupCallAudioLevels(call?.id ?? UNCREATED_CONFERENCE_CALL_ID, levels),
    onChainFailure: handleBroken,
    onFailure: (error) => {
      if (call) {
        leaveFailedConferenceCall(actions, call.id, tabId, error);
        return;
      }

      // Before the call is created: its creation is not sent, as what it sends would not be encrypted
      logConferenceCall('encryption failed', error);
      if (conferenceChain !== chain) return;

      actions.showNotification({ message: { key: 'ConferenceCallEncryptionFailed' }, tabId });
      leaveUncreatedConferenceCall(actions);
    },
  });

  let failureKey: 'ConferenceCallJoinFailed' | 'ConferenceCallNotAccessible' | 'ConferenceCallCreateFailed' = (
    groupCall ? 'ConferenceCallJoinFailed' : 'ConferenceCallCreateFailed'
  );
  try {
    const isJoined = await (groupCall ? chain.join() : chain.create());
    if (isJoined) return true;
  } catch (err) {
    logConferenceCall(groupCall ? 'join failed' : 'creation failed', err);
    if (groupCall && checkIsConferenceForbiddenError(err)) failureKey = 'ConferenceCallNotAccessible';
  }

  // Left while joining
  if (conferenceChain !== chain) return false;

  actions.showNotification({ message: { key: failureKey }, tabId });
  if (call) {
    actions.leaveGroupCall({ tabId });
  } else {
    leaveUncreatedConferenceCall(actions);
  }
  return false;
}

function activateCreatedConferenceCall(actions: RequiredGlobalActions, groupCall: ApiGroupCall, tabId: number) {
  connectedConferenceCallId = groupCall.id;
  changeGroupCallId(UNCREATED_CONFERENCE_CALL_ID, groupCall.id);
  let global = getGlobal();
  // The connection is set up from before the call is known, so it shows as connecting until it says otherwise
  global = updateGroupCall(global, groupCall.id, {
    ...groupCall,
    connectionState: 'connecting',
  }, undefined, groupCall.participantsCount);
  global = {
    ...global,
    groupCalls: {
      ...global.groupCalls,
      activeGroupCallId: groupCall.id,
    },
  };
  setGlobal(global);

  actions.toggleGroupCallPanel({ force: false, tabId });
}

// Undoes what the creation of a conference call set up before the call was known: nothing of it is in the state
function leaveUncreatedConferenceCall(actions: RequiredGlobalActions) {
  conferenceChain?.stop();
  conferenceChain = undefined;
  leaveGroupCall(UNCREATED_CONFERENCE_CALL_ID);
  removeGroupCallAudioElement();
  actions.afterHangUp();
}

export function handleConferenceChainBlocks({ subChainId, blocks, nextOffset }: ApiUpdateGroupCallChainBlocks) {
  conferenceChain?.handleBlocks(subChainId, { blocks, nextOffset });
}

// The participants of the joined conference call have changed, and some may have left its chain behind
export function scheduleConferenceRemovalCheck() {
  conferenceChain?.scheduleRemovalCheck();
}

// A message of the joined conference call's chat, which only its participants can decrypt. One that cannot be read is
// dropped, and so is one that came already. The server may send one's own message back, which `tde2e` refuses to
// decrypt, so it is not tried: it shows as it was sent.
export async function handleConferenceMessage({
  groupCallId, fromId, encryptedMessage,
}: ApiUpdateGroupCallEncryptedMessage) {
  let global = getGlobal();
  if (!conferenceChain || global.groupCalls.activeGroupCallId !== groupCallId) {
    logConferenceCall('message for a call that is not joined dropped');
    return;
  }
  if (fromId === global.currentUserId) return;

  const e2e = await import('../../../lib/tde2e/e2eCall');
  let data: string;
  try {
    data = await e2e.decryptE2eCallData({ fromUserId: fromId, data: encryptedMessage });
  } catch (err) {
    logConferenceCall('message not decrypted', err);
    return;
  }

  global = getGlobal();
  if (global.groupCalls.activeGroupCallId !== groupCallId) return;

  const maxTextLength = global.appConfig.groupCallMessageLengthLimit ?? DEFAULT_GROUP_CALL_MESSAGE_LENGTH_LIMIT;
  const message = decodeConferenceCallMessage(data, maxTextLength);
  if (!message) {
    logConferenceCall('message ignored');
    return;
  }

  const key = buildConferenceCallMessageKey(fromId, message.randomId);
  if (conferenceMessageKeys.has(key)) return;
  conferenceMessageKeys.add(key);

  lastConferenceMessageId++;
  global = addGroupCallMessage(global, groupCallId, {
    id: lastConferenceMessageId, senderId: fromId, date: getServerTime(), text: { text: message.text },
  });
  setGlobal(global);
}

// The message is encrypted with the call's key, as the official apps send it
async function sendConferenceMessage(groupCall: ApiGroupCall, text: string) {
  const e2e = await import('../../../lib/tde2e/e2eCall');
  try {
    const encryptedMessage = await e2e.encryptE2eCallData({
      data: encodeConferenceCallMessage({ randomId: generateConferenceMessageRandomId(), text }),
    });
    return await callApi('sendGroupCallEncryptedMessage', { call: groupCall, encryptedMessage });
  } catch (err) {
    logConferenceCall('message not sent', err);
    return undefined;
  }
}

// A signed 64-bit integer that is not 0, as the official apps make it
function generateConferenceMessageRandomId(): string {
  const [randomId] = crypto.getRandomValues(new BigInt64Array(1));
  return randomId ? randomId.toString() : generateConferenceMessageRandomId();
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

  const presentIds = new Set(presentParticipants.filter(({ isLeft }) => !isLeft).map(({ id }) => id));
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
