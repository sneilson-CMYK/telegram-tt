import type { ApiGroupCall, ApiInputGroupCall, ApiMessage } from '../../../api/types';
import type { CallSound } from '../../../types';
import type { RequiredGlobalActions } from '../../index';
import type {
  ActionReturnType, GlobalState, TabArgs,
} from '../../types';

import { requestNextMutation } from '../../../lib/fasterdom/fasterdom';
import { ARE_CALLS_SUPPORTED } from '../../../util/browser/windowEnvironment';
import { copyTextToClipboard } from '../../../util/clipboard';
import { getCurrentTabId } from '../../../util/establishMultitabRole';
import { omit } from '../../../util/iteratees';
import { Bundles, loadBundle } from '../../../util/moduleLoader';
import safePlay from '../../../util/safePlay';
import { getServerTime } from '../../../util/serverTime';
import { callApi } from '../../../api/gramjs';
import { getMainUsername } from '../../helpers';
import { checkCanUpgradePhoneCall } from '../../helpers/calls';
import {
  addActionHandler, getGlobal,
  setGlobal,
} from '../../index';
import { updateGroupCall } from '../../reducers/calls';
import { updateTabState } from '../../reducers/tabs';
import {
  selectChat, selectChatFullInfo, selectIsCurrentUserFrozen,
  selectTabState, selectUser,
} from '../../selectors';
import { selectActiveGroupCall, selectChatGroupCall, selectGroupCall } from '../../selectors/calls';
import { fetchChatByUsername, loadFullChat } from '../api/chats';

// This is a tiny MP3 file that is silent - retrieved from https://bigsoundbank.com and then modified
// eslint-disable-next-line @stylistic/max-len
const silentSound = 'data:audio/mpeg;base64,SUQzBAAAAAABEVRYWFgAAAAtAAADY29tbWVudABCaWdTb3VuZEJhbmsuY29tIC8gTGFTb25vdGhlcXVlLm9yZwBURU5DAAAAHQAAA1N3aXRjaCBQbHVzIMKpIE5DSCBTb2Z0d2FyZQBUSVQyAAAABgAAAzIyMzUAVFNTRQAAAA8AAANMYXZmNTcuODMuMTAwAAAAAAAAAAAAAAD/80DEAAAAA0gAAAAATEFNRTMuMTAwVVVVVVVVVVVVVUxBTUUzLjEwMFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVf/zQsRbAAADSAAAAABVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVf/zQMSkAAADSAAAAABVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV';

const MEDIA_PERMISSION_ERRORS = new Set(['NotAllowedError', 'SecurityError']);

let audioElement: HTMLAudioElement | undefined;
// The page of a call's participants that is being loaded
let loadingParticipantsKey: string | undefined;
let audioContext: AudioContext | undefined;
let sounds: Record<CallSound, HTMLAudioElement>;
// A conference call whose start neither made a call nor failed in this time can be started again
const CONFERENCE_CALL_START_TIMEOUT = 30000;
let conferenceInviteTimeout: number | undefined;
// When the last conference call was started, until it is created or fails
let startingConferenceCallTime: number | undefined;

// Workaround: this function is called once on the first user interaction.
// After that, it will be possible to play the notification on iOS without problems.
// https://rosswintle.uk/2019/01/skirting-the-ios-safari-audio-auto-play-policy-for-ui-sound-effects/
export function initializeSoundsForSafari() {
  initializeSounds();

  return Promise.all(Object.values(sounds).map((sound) => {
    const prevSrc = sound.src;
    sound.src = silentSound;
    sound.muted = true;
    sound.volume = 0.0001;
    return sound.play()
      .then(() => {
        sound.pause();
        sound.volume = 1;
        sound.currentTime = 0;
        sound.muted = false;

        requestNextMutation(() => {
          sound.src = prevSrc;
        });
      });
  }));
}

export function initializeSounds() {
  if (sounds) {
    return;
  }
  const joinAudio = new Audio('./voicechat_join.mp3');
  const connectingAudio = new Audio('./voicechat_connecting.mp3');
  connectingAudio.loop = true;
  const leaveAudio = new Audio('./voicechat_leave.mp3');
  const allowTalkAudio = new Audio('./voicechat_onallowtalk.mp3');
  const busyAudio = new Audio('./call_busy.mp3');
  const connectAudio = new Audio('./call_connect.mp3');
  const endAudio = new Audio('./call_end.mp3');
  const incomingAudio = new Audio('./call_incoming.mp3');
  incomingAudio.loop = true;
  const ringingAudio = new Audio('./call_ringing.mp3');
  ringingAudio.loop = true;

  sounds = {
    join: joinAudio,
    allowTalk: allowTalkAudio,
    leave: leaveAudio,
    connecting: connectingAudio,
    incoming: incomingAudio,
    end: endAudio,
    connect: connectAudio,
    busy: busyAudio,
    ringing: ringingAudio,
  };
}

// Rings for the invitation to a conference call until its ring time is over. The server marks an unanswered invitation
// as missed, which stops the ringing too: the timer is for the case when that edit does not come.
export function startConferenceInviteRinging<T extends GlobalState>(
  global: T, message: ApiMessage, callId: string, ringTimeoutMs: number,
): T {
  initializeSounds();
  window.clearTimeout(conferenceInviteTimeout);
  conferenceInviteTimeout = window.setTimeout(
    endConferenceInviteRinging, message.date * 1000 + ringTimeoutMs - getServerTime() * 1000,
  );

  return {
    ...global,
    conferenceInvite: { chatId: message.chatId, messageId: message.id, callId },
  };
}

function endConferenceInviteRinging() {
  let global = getGlobal();
  global = stopConferenceInviteRinging(global);
  setGlobal(global);
}

export function stopConferenceInviteRinging<T extends GlobalState>(global: T): T {
  if (!global.conferenceInvite) return global;

  window.clearTimeout(conferenceInviteTimeout);
  conferenceInviteTimeout = undefined;
  // The ringing of a call of two goes on
  if (!global.phoneCall) sounds?.incoming.pause();

  return {
    ...global,
    conferenceInvite: undefined,
  };
}

async function fetchGroupCall<T extends GlobalState>(global: T, groupCall: ApiInputGroupCall) {
  if (selectIsCurrentUserFrozen(global)) return undefined;
  const result = await callApi('getGroupCall', {
    call: groupCall,
  });

  if (!result) return undefined;

  global = getGlobal();

  const { id } = result.groupCall;
  const existingGroupCall = selectGroupCall(global, id);

  global = updateGroupCall(
    global,
    id,
    omit(result.groupCall, ['connectionState']),
    undefined,
    existingGroupCall?.isLoaded ? undefined : result.groupCall.participantsCount,
  );

  setGlobal(global);

  return result.groupCall;
}

function requestGroupCallParticipants(
  groupCall: Partial<ApiGroupCall>, nextOffset?: string,
) {
  return callApi('fetchGroupCallParticipants', {
    call: groupCall as ApiGroupCall,
    offset: nextOffset,
  });
}

addActionHandler('toggleGroupCallPanel', (global, actions, payload): ActionReturnType => {
  const { force, tabId = getCurrentTabId() } = payload || {};
  return updateTabState(global, {
    isCallPanelVisible: 'force' in (payload || {}) ? force : !selectTabState(global, tabId).isCallPanelVisible,
  }, tabId);
});

addActionHandler('createGroupCall', async (global, actions, payload): Promise<void> => {
  const { chatId, tabId = getCurrentTabId() } = payload;

  const chat = selectChat(global, chatId);
  if (!chat) {
    return;
  }

  const result = await callApi('createGroupCall', {
    peer: chat,
  });

  if (!result) return;

  global = getGlobal();
  global = updateGroupCall(global, result.id, {
    ...result,
    chatId,
  });
  setGlobal(global);

  actions.requestMasterAndJoinGroupCall({ id: result.id, accessHash: result.accessHash, tabId });
});

addActionHandler('createGroupCallInviteLink', async (global, actions, payload): Promise<void> => {
  const { tabId = getCurrentTabId() } = payload || {};
  const groupCall = selectActiveGroupCall(global);

  // A conference call has a link of its own
  if (groupCall?.isConference) {
    if (!groupCall.inviteLink) return;

    copyTextToClipboard(groupCall.inviteLink);
    actions.showNotification({ message: { key: 'LinkCopied' }, tabId });
    return;
  }

  if (!groupCall || !groupCall.chatId) {
    return;
  }

  const chat = selectChat(global, groupCall.chatId);
  if (!chat) {
    return;
  }

  const hasPublicUsername = Boolean(getMainUsername(chat));

  let inviteLink = selectChatFullInfo(global, chat.id)?.inviteLink;
  if (hasPublicUsername) {
    inviteLink = await callApi('exportGroupCallInvite', {
      call: groupCall,
      canSelfUnmute: false,
    });
  }

  if (!inviteLink) {
    return;
  }

  copyTextToClipboard(inviteLink);
  actions.showNotification({
    message: {
      key: 'LinkCopied',
    },
    tabId,
  });
});

addActionHandler('joinVoiceChatByLink', async (global, actions, payload): Promise<void> => {
  const { username, inviteHash, tabId = getCurrentTabId() } = payload;

  const chat = await fetchChatByUsername(global, username);

  if (!chat) {
    actions.showNotification({ message: {
      key: 'NoUsernameFound',
      options: { withNodes: true, withMarkdown: true, renderTextFilters: ['br', 'links'] },
    }, tabId });
    return;
  }

  global = getGlobal();
  const full = await loadFullChat(global, actions, chat);

  if (full?.groupCall) {
    actions.requestMasterAndJoinGroupCall({
      id: full.groupCall.id,
      accessHash: full.groupCall.accessHash,
      inviteHash,
      tabId,
    });
  }
});

addActionHandler('joinConferenceCallByLink', async (global, actions, payload): Promise<void> => {
  const { slug, tabId = getCurrentTabId() } = payload;

  // The encryption is loaded for a conference call only
  const { IS_E2E_CALL_SUPPORTED } = await import('../../../lib/tde2e/e2eCall');
  if (!IS_E2E_CALL_SUPPORTED) {
    actions.showNotification({ message: { key: 'ConferenceCallUnsupported' }, tabId });
    return;
  }

  global = getGlobal();
  const groupCall = await fetchGroupCall(global, { slug });
  if (!groupCall) return;

  global = getGlobal();
  global = updateGroupCall(global, groupCall.id, { slug });
  setGlobal(global);

  actions.requestMasterAndJoinGroupCall({ id: groupCall.id, accessHash: groupCall.accessHash, tabId });
});

// The invitation is addressed by its message to find the call, which is then joined as by a link. The call that is
// joined already is shown instead.
addActionHandler('joinConferenceCallByMessage', async (global, actions, payload): Promise<void> => {
  const { messageId, callId, tabId = getCurrentTabId() } = payload;

  if (global.conferenceInvite?.callId === callId) {
    global = stopConferenceInviteRinging(global);
    setGlobal(global);
  }

  const activeGroupCall = selectActiveGroupCall(global);
  if (activeGroupCall?.id === callId) {
    actions.requestMasterAndJoinGroupCall({ id: activeGroupCall.id, accessHash: activeGroupCall.accessHash, tabId });
    return;
  }

  // The encryption is loaded for a conference call only
  const { IS_E2E_CALL_SUPPORTED } = await import('../../../lib/tde2e/e2eCall');
  if (!IS_E2E_CALL_SUPPORTED) {
    actions.showNotification({ message: { key: 'ConferenceCallUnsupported' }, tabId });
    return;
  }

  global = getGlobal();
  const groupCall = await fetchGroupCall(global, { inviteMessageId: messageId });
  if (!groupCall) {
    actions.showNotification({ message: { key: 'ConferenceCallNotAccessible' }, tabId });
    return;
  }

  actions.requestMasterAndJoinGroupCall({ id: groupCall.id, accessHash: groupCall.accessHash, tabId });
});

addActionHandler('declineConferenceCallInvite', (global): ActionReturnType => {
  const { conferenceInvite } = global;
  if (!conferenceInvite) return undefined;

  void callApi('declineConferenceCallInvite', { messageId: conferenceInvite.messageId });
  return stopConferenceInviteRinging(global);
});

// Starts a new conference call, which is joined as it is created. A call of two that becomes it goes on until then, so
// that it is not lost if the conference call cannot be created.
addActionHandler('startConferenceCall', async (global, actions, payload): Promise<void> => {
  const { inviteUserIds, isPhoneCallUpgrade, tabId = getCurrentTabId() } = payload || {};

  if (!ARE_CALLS_SUPPORTED) {
    actions.showNotification({ message: { key: 'GroupCallsUnsupported' }, tabId });
    return;
  }

  if (isPhoneCallUpgrade && !checkCanUpgradePhoneCall(global.phoneCall)) return;
  const upgradedPhoneCallId = isPhoneCallUpgrade ? global.phoneCall!.id : undefined;

  // The call that is going on is shown instead
  if ((global.phoneCall && !upgradedPhoneCallId) || global.groupCalls.activeGroupCallId) {
    actions.toggleGroupCallPanel({ force: false, tabId });
    return;
  }

  // One is being started already
  if (startingConferenceCallTime && Date.now() - startingConferenceCallTime < CONFERENCE_CALL_START_TIMEOUT) return;
  startingConferenceCallTime = Date.now();

  // Before anything is awaited, while the click still allows the sound to start
  createAudioElement();
  initializeSounds();

  const { IS_E2E_CALL_SUPPORTED } = await import('../../../lib/tde2e/e2eCall');
  if (!IS_E2E_CALL_SUPPORTED) {
    removeGroupCallAudioElement();
    actions.showNotification({ message: { key: 'ConferenceCallUnsupported' }, tabId });
    return;
  }

  // A call of two has the microphone already, and the camera is not asked for in the middle of it
  if (!upgradedPhoneCallId) {
    global = getGlobal();
    void checkNavigatorUserMediaPermissions(global, actions, true, tabId);
  }

  await loadBundle(Bundles.Calls);
  actions.createConferenceCall({ inviteUserIds, upgradedPhoneCallId, tabId });
});

addActionHandler('requestMasterAndJoinGroupCall', (global, actions, payload): ActionReturnType => {
  actions.requestMasterAndCallAction({
    action: 'joinGroupCall',
    payload,
    tabId: payload.tabId || getCurrentTabId(),
  });
});

addActionHandler('requestMasterAndAcceptCall', (global, actions, payload): ActionReturnType => {
  sounds?.incoming.pause();

  actions.requestMasterAndCallAction({
    action: 'acceptCall',
    payload: undefined,
    tabId: payload?.tabId || getCurrentTabId(),
  });
});

addActionHandler('joinGroupCall', async (global, actions, payload): Promise<void> => {
  const {
    chatId, id, accessHash, inviteHash, tabId = getCurrentTabId(),
  } = payload;

  if (!ARE_CALLS_SUPPORTED) {
    actions.showNotification({
      message: { key: 'GroupCallsUnsupported' },
      tabId,
    });
    return;
  }

  if (global.phoneCall) {
    actions.toggleGroupCallPanel({ tabId });
    return;
  }

  createAudioElement();

  initializeSounds();
  global = getGlobal();
  void checkNavigatorUserMediaPermissions(global, actions, true, tabId);

  const { groupCalls: { activeGroupCallId } } = global;
  let groupCall = id ? selectGroupCall(global, id) : selectChatGroupCall(global, chatId!);

  if (groupCall && groupCall.id === activeGroupCallId) {
    actions.toggleGroupCallPanel({ tabId });
    return;
  }

  if (activeGroupCallId) {
    if ('leaveGroupCall' in actions) {
      actions.leaveGroupCall({
        rejoin: payload,
        tabId,
      });
    }
    return;
  }

  if (groupCall && activeGroupCallId === groupCall.id) {
    actions.toggleGroupCallPanel({ tabId });
    return;
  }

  if (!groupCall && (!id || !accessHash) && chatId) {
    const chat = selectChat(global, chatId);

    if (!chat) return;

    await loadFullChat(global, actions, chat);
    global = getGlobal();
    groupCall = selectChatGroupCall(global, chatId);
  } else if (!groupCall && id && accessHash) {
    groupCall = await fetchGroupCall(global, {
      id,
      accessHash,
    });
  }

  if (!groupCall) return;

  global = getGlobal();
  global = updateGroupCall(
    global,
    groupCall.id,
    {
      ...groupCall,
      inviteHash,
      localJoinAsId: undefined,
    },
    undefined,
    groupCall.participantsCount + 1,
  );
  global = {
    ...global,
    groupCalls: {
      ...global.groupCalls,
      activeGroupCallId: groupCall.id,
    },
  };

  setGlobal(global);

  actions.toggleGroupCallPanel({ force: false, tabId });
});

addActionHandler('playGroupCallSound', (global, actions, payload): ActionReturnType => {
  const { sound } = payload;

  if (!sounds?.[sound]) {
    return;
  }

  const doPlay = () => {
    if (sound !== 'connecting') {
      sounds.connecting.pause();
    }
    if (sound !== 'incoming') {
      sounds.incoming.pause();
    }
    if (sound !== 'ringing') {
      sounds.ringing.pause();
    }
    safePlay(sounds[sound]);
  };

  doPlay();
});

addActionHandler('loadMoreGroupCallParticipants', (global): ActionReturnType => {
  const groupCall = selectActiveGroupCall(global);
  if (!groupCall) {
    return;
  }

  // The same page is not asked for twice at a time, as by the list and by the loading of all pages
  const requestKey = `${groupCall.id}_${groupCall.nextOffset || ''}`;
  if (requestKey === loadingParticipantsKey) return;

  loadingParticipantsKey = requestKey;
  void requestGroupCallParticipants(groupCall, groupCall.nextOffset).finally(() => {
    if (loadingParticipantsKey === requestKey) loadingParticipantsKey = undefined;
  });
});

addActionHandler('requestMasterAndRequestCall', (global, actions, payload): ActionReturnType => {
  actions.requestMasterAndCallAction({
    action: 'requestCall',
    payload,
    tabId: payload.tabId || getCurrentTabId(),
  });
});

addActionHandler('requestCall', (global, actions, payload): ActionReturnType => {
  const { userId, isVideo, tabId = getCurrentTabId() } = payload;

  if (global.phoneCall) {
    actions.toggleGroupCallPanel({ tabId });
    return;
  }

  const user = selectUser(global, userId);

  if (!user) {
    return;
  }

  initializeSounds();
  global = getGlobal();
  void checkNavigatorUserMediaPermissions(global, actions, isVideo, tabId);

  global = getGlobal();
  global = {
    ...global,
    phoneCall: {
      id: '',
      state: 'requesting',
      participantId: userId,
      isVideo,
      adminId: global.currentUserId,
      isKeyExchangeOwner: true,
    },
  };
  setGlobal(global);

  actions.toggleGroupCallPanel({ force: false, tabId });
});

function createAudioContext() {
  return (new (window.AudioContext || (window as any).webkitAudioContext)());
}

const silence = (ctx: AudioContext) => {
  const oscillator = ctx.createOscillator();
  const dst = oscillator.connect(ctx.createMediaStreamDestination());
  oscillator.start();
  return new MediaStream([Object.assign((dst as any).stream.getAudioTracks()[0], { enabled: false })]);
};

function createAudioElement() {
  const ctx = createAudioContext();
  audioElement = new Audio();
  audioContext = ctx;
  audioElement.srcObject = silence(ctx);
  safePlay(audioElement);
}

export function getGroupCallAudioElement() {
  return audioElement;
}

export function getGroupCallAudioContext() {
  return audioContext;
}

export function removeGroupCallAudioElement() {
  audioElement?.pause();
  audioContext = undefined;
  audioElement = undefined;
  startingConferenceCallTime = undefined;
}

// Tells when the page is not allowed to use the camera or the microphone. A device that is missing, or busy in
// another app, is not a missing permission, so it gives no warning here.
export async function checkNavigatorUserMediaPermissions<T extends GlobalState>(
  global: T,
  actions: RequiredGlobalActions, isVideo?: boolean,
  ...[tabId = getCurrentTabId()]: TabArgs<T>
) {
  if (isVideo && !(await checkHasMediaPermission('video'))) {
    showMediaAccessNeeded(actions, 'CallCameraAccessNeeded', tabId);
    return;
  }

  if (!(await checkHasMediaPermission('audio'))) {
    showMediaAccessNeeded(actions, 'CallMicrophoneAccessNeeded', tabId);
  }
}

async function checkHasMediaPermission(kind: 'video' | 'audio') {
  try {
    const { state } = await navigator.permissions.query({ name: kind === 'video' ? 'camera' : 'microphone' });
    if (state !== 'prompt') return state === 'granted';
  } catch {
    // Firefox cannot tell about these permissions, so the device is tried
    // https://github.com/mozilla/standards-positions/issues/19#issuecomment-370158947
  }

  // Asks for the permission that was never answered
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ [kind]: true });
    stream.getTracks().forEach((track) => track.stop());
    return true;
  } catch (err) {
    return !(err instanceof DOMException && MEDIA_PERMISSION_ERRORS.has(err.name));
  }
}

function showMediaAccessNeeded(
  actions: RequiredGlobalActions, key: 'CallCameraAccessNeeded' | 'CallMicrophoneAccessNeeded', tabId: number,
) {
  actions.showNotification({
    message: {
      key,
      options: { withNodes: true, withMarkdown: true, renderTextFilters: ['br', 'links'] },
    },
    tabId,
  });
}
