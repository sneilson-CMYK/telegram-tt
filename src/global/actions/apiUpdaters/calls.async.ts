import type {
  ApiPhoneCall, ApiPhoneCallConfig, ApiPhoneCallCustomParameters,
} from '../../../api/types';
import type { ApiCallProtocol, GroupCallParticipant } from '../../../lib/vibecalls';
import type { RequiredGlobalActions } from '../../index';
import type { ActionReturnType } from '../../types';

import { CALL_PROTOCOL_LIBRARY_VERSIONS, DEBUG_CALLS } from '../../../config';
import {
  handleUpdateGroupCallConnection,
  handleUpdateGroupCallParticipants,
  joinPhoneCall, processSignalingMessage,
} from '../../../lib/vibecalls';
import { ARE_CALLS_SUPPORTED } from '../../../util/browser/windowEnvironment';
import { logDebugMessage } from '../../../util/debugConsole';
import { getCurrentTabId } from '../../../util/establishMultitabRole';
import { omit } from '../../../util/iteratees';
import { EMOJI_DATA, EMOJI_OFFSETS } from '../../../util/phoneCallEmojiConstants';
import { callApi } from '../../../api/gramjs';
import { runForAllTabs } from '../../helpers';
import { addActionHandler, getGlobal, setGlobal } from '../../index';
import { updateGroupCall, updateGroupCallParticipant } from '../../reducers/calls';
import { updateTabState } from '../../reducers/tabs';
import { selectPeer } from '../../selectors';
import {
  selectActiveConferenceCall, selectGroupCall, selectGroupCallParticipant, selectHasActiveGroupCall,
  selectIsGroupCallActive, selectPhoneCallUser,
} from '../../selectors/calls';
import {
  handleConferenceChainBlocks, handleConferenceMessage, scheduleConferenceRemovalCheck,
} from '../api/calls.async';

// What is done with the updates of each joined call, by the call, so that a call's negotiation or its end never holds
// up or drops another's
type GroupCallUpdateQueue = {
  negotiation: Promise<void>;
  // Participant changes waiting for the running negotiation to finish
  pendingParticipants?: GroupCallParticipant[];
  // When a participant with a stalled video was last asked about
  stalledParticipantRefreshTimes: Map<string, number>;
};

let phoneCallSignalingDataPromise = Promise.resolve();
const groupCallUpdateQueues = new Map<string, GroupCallUpdateQueue>();
// A participant with a stalled video is asked about again no sooner than this
const STALLED_PARTICIPANT_REFRESH_INTERVAL = 60000;
let confirmedPhoneCallId: string | undefined;
let startedPhoneCallId: string | undefined;

const DEFAULT_PHONE_CALL_CONFIG: ApiPhoneCallConfig = {
  shouldUseSctp: true,
};

type QueuedPhoneCallSignalingData = {
  callId?: string;
  data: number[];
};

function getGroupCallUpdateQueue(groupCallId: string) {
  let queue = groupCallUpdateQueues.get(groupCallId);
  if (!queue) {
    queue = { negotiation: Promise.resolve(), stalledParticipantRefreshTimes: new Map() };
    groupCallUpdateQueues.set(groupCallId, queue);
  }

  return queue;
}

function enqueueGroupCallNegotiation(groupCallId: string, callback: () => Promise<void>) {
  const queue = getGroupCallUpdateQueue(groupCallId);
  queue.negotiation = queue.negotiation
    .catch(() => undefined)
    // A step queued for a call that has ended must not run against the call joined next
    .then(() => (groupCallUpdateQueues.get(groupCallId) === queue ? callback() : undefined))
    .catch((err) => {
      logPhoneCallDebug('Failed to process group call negotiation update', {
        error: err instanceof Error ? err.message : String(err),
      });
    });
}

// A negotiation step waiting on a closed connection never settles, which would keep every later step waiting.
// Starting a new queue when a call ends lets the call negotiate when it is joined again.
function resetGroupCallUpdateQueue(groupCallId: string) {
  groupCallUpdateQueues.delete(groupCallId);
}

// In a big call participants change faster than a negotiation takes. The changes that arrive while one is running
// are applied together by the next one, so the queue never grows.
function queueGroupCallParticipants(groupCallId: string, participants: GroupCallParticipant[]) {
  const queue = getGroupCallUpdateQueue(groupCallId);
  if (queue.pendingParticipants) {
    queue.pendingParticipants.push(...participants);
    return;
  }

  queue.pendingParticipants = [...participants];
  enqueueGroupCallNegotiation(groupCallId, () => {
    const pending = queue.pendingParticipants!;
    queue.pendingParticipants = undefined;

    // Only the latest state of each participant matters
    const latestById = new Map(pending.map((participant) => [participant.id, participant]));
    return handleUpdateGroupCallParticipants(groupCallId, Array.from(latestById.values()));
  });
}

// Asks the server about the participants whose video brings no data, since what is known about them may be
// out of date. A restarted video is found under its new endpoint, and those who have left are removed.
async function refreshStalledGroupCallParticipants(
  actions: RequiredGlobalActions, groupCallId: string, userIds: string[],
) {
  let global = getGlobal();
  const groupCall = selectGroupCall(global, groupCallId);
  if (!groupCall || !selectIsGroupCallActive(global, groupCallId)) return;

  const { stalledParticipantRefreshTimes } = getGroupCallUpdateQueue(groupCallId);
  const now = Date.now();
  const peers = userIds
    .filter((id) => now - (stalledParticipantRefreshTimes.get(id) || 0) >= STALLED_PARTICIPANT_REFRESH_INTERVAL)
    .map((id) => selectPeer(global, id))
    .filter(Boolean);
  if (!peers.length) return;

  peers.forEach(({ id }) => {
    stalledParticipantRefreshTimes.set(id, now);
  });

  const participants = await callApi('fetchGroupCallParticipantsByPeers', { call: groupCall, peers });

  global = getGlobal();
  const currentGroupCall = selectGroupCall(global, groupCallId);
  if (!participants || !currentGroupCall || !selectIsGroupCallActive(global, groupCallId)) return;

  const returnedIds = new Set(participants.map(({ id }) => id));
  const leftParticipants = peers
    .map(({ id }) => currentGroupCall.participants[id])
    .filter((participant) => participant && !returnedIds.has(participant.id))
    // Marked as muted so that no audio is set up for them
    .map((participant) => ({ ...participant, isLeft: true, isMuted: true }));

  actions.apiUpdate({
    '@type': 'updateGroupCallParticipants',
    groupCallId,
    participants: [...participants, ...leftParticipants],
  });
}

addActionHandler('apiUpdate', (global, actions, update): ActionReturnType => {
  switch (update['@type']) {
    case 'updateGroupCallLeavePresentation': {
      actions.toggleGroupCallPresentation({ groupCallId: update.groupCallId, value: false });
      break;
    }
    case 'updateGroupCallStreams': {
      const { groupCallId, userId } = update;
      if (!userId || !selectIsGroupCallActive(global, groupCallId)) break;
      if (!selectGroupCallParticipant(global, groupCallId, userId)) break;

      return updateGroupCallParticipant(global, groupCallId, userId, omit(update, ['@type', 'groupCallId', 'userId']));
    }
    case 'updateGroupCallConnectionState': {
      const { groupCallId, connectionState, isSpeakerDisabled } = update;
      if (connectionState === 'disconnected') {
        resetGroupCallUpdateQueue(groupCallId);
      }

      if (!selectIsGroupCallActive(global, groupCallId)) break;

      if (connectionState === 'disconnected') {
        if ('leaveGroupCall' in actions) {
          actions.leaveGroupCall({ groupCallId, isFromLibrary: true, tabId: getCurrentTabId() });
        }
        break;
      }

      return updateGroupCall(global, groupCallId, {
        connectionState,
        isSpeakerDisabled,
      });
    }
    case 'updateGroupCallVideoActivity': {
      const { groupCallId } = update;
      const groupCall = selectGroupCall(global, groupCallId);
      if (!groupCall || !selectIsGroupCallActive(global, groupCallId)) break;

      const activeUserIds = new Set(update.activeUserIds);
      const stalledUserIds = new Set(update.stalledUserIds);
      Object.values(groupCall.participants).forEach(({ id, isVideoActive, isVideoStalled }) => {
        const isActive = activeUserIds.has(id);
        const isStalled = stalledUserIds.has(id);
        if (Boolean(isVideoActive) !== isActive || Boolean(isVideoStalled) !== isStalled) {
          global = updateGroupCallParticipant(global, groupCallId, id, {
            isVideoActive: isActive,
            isVideoStalled: isStalled,
          }, true);
        }
      });

      if (update.stalledUserIds.length) {
        void refreshStalledGroupCallParticipants(actions, groupCallId, update.stalledUserIds);
      }

      return global;
    }
    case 'updateGroupCallParticipants': {
      const { groupCallId, participants } = update;
      if (selectIsGroupCallActive(global, groupCallId)) {
        queueGroupCallParticipants(groupCallId, participants);
        if (selectGroupCall(global, groupCallId)?.isConference) scheduleConferenceRemovalCheck();
      }
      break;
    }
    case 'updateGroupCallChainBlocks': {
      if (selectActiveConferenceCall(global)?.id === update.groupCallId) {
        handleConferenceChainBlocks(update);
      }
      break;
    }
    case 'updateGroupCallEncryptedMessage': {
      void handleConferenceMessage(update);
      break;
    }
    case 'updateGroupCallConnection': {
      const { activeGroupCallIds } = global.groupCalls;
      // One that does not tell its call is for the only call there is
      const groupCallId = update.groupCallId ?? (activeGroupCallIds.length === 1 ? activeGroupCallIds[0] : undefined);
      // The answer to a join of a call that was left meanwhile
      if (!groupCallId || !selectIsGroupCallActive(global, groupCallId)) break;

      if (update.data.stream) {
        actions.showNotification({ message: { key: 'LiveStreamUnsupported' }, tabId: getCurrentTabId() });
        if ('leaveGroupCall' in actions) actions.leaveGroupCall({ groupCallId, tabId: getCurrentTabId() });
        break;
      }
      enqueueGroupCallNegotiation(groupCallId, async () => {
        await handleUpdateGroupCallConnection(groupCallId, update.data, update.presentation);

        global = getGlobal();
        const groupCall = selectGroupCall(global, groupCallId);
        if (groupCall?.participants && Object.keys(groupCall.participants).length > 0
          && selectIsGroupCallActive(global, groupCallId)) {
          await handleUpdateGroupCallParticipants(groupCallId, Object.values(groupCall.participants));
        }
      });
      break;
    }
    case 'updatePhoneCallMediaState':
      return {
        ...global,
        phoneCall: {
          ...global.phoneCall,
          ...omit(update, ['@type']),
        } as ApiPhoneCall,
      };
    case 'updatePhoneCall': {
      if (!ARE_CALLS_SUPPORTED) return undefined;
      const { phoneCall, currentUserId } = global;

      // Another call (P2P or group) is already active - ignore here so we don't show the popup;
      // the non-async handler discards the new call as busy.
      const isInOtherPhoneCall = Boolean(phoneCall?.id) && update.call.id !== phoneCall?.id;
      const isInGroupCall = selectHasActiveGroupCall(global) && !phoneCall;
      if (isInOtherPhoneCall || isInGroupCall) {
        return undefined;
      }

      // Keys and media are set up once per call, so later updates may only end it
      if (update.call.id === startedPhoneCallId && update.call.state !== 'discarded') {
        return undefined;
      }

      const isCallSetupUpdate = update.call.state === 'accepted' || update.call.state === 'active';
      if (isCallSetupUpdate && !phoneCall?.isKeyExchangeOwner) {
        if (!phoneCall) return undefined;

        global = {
          ...global,
          phoneCall: undefined,
        };
        setGlobal(global);
        runForAllTabs(global, (tabId) => {
          actions.toggleGroupCallPanel({ force: undefined, tabId });
        });
        actions.afterHangUp();
        return undefined;
      }

      const call: ApiPhoneCall = {
        ...phoneCall,
        ...update.call,
      };

      const isOutgoing = phoneCall?.adminId === currentUserId;
      const isKeyExchangeOwner = Boolean(phoneCall?.isKeyExchangeOwner);

      global = {
        ...global,
        phoneCall: call,
      };
      setGlobal(global);
      global = getGlobal();

      const {
        accessHash, state, connections, gB,
      } = call;

      if (state === 'active' || state === 'accepted') {
        if (!verifyPhoneCallProtocol(call.protocol)) {
          const user = selectPhoneCallUser(global);
          if ('hangUp' in actions) actions.hangUp({ tabId: getCurrentTabId() });
          actions.showNotification({
            message: {
              key: 'VoipPeerIncompatible',
              variables: {
                user: user?.firstName,
              },
              options: { withNodes: true, withMarkdown: true, renderTextFilters: ['br', 'links'] },
            },
            tabId: getCurrentTabId(),
          });
          return undefined;
        }
      }

      if (state === 'discarded') {
        // Discarded from other device
        if (!phoneCall) return undefined;

        return updateTabState(global, {
          ...(call.needRating && { ratingPhoneCall: call }),
          isCallPanelVisible: undefined,
        }, getCurrentTabId());
      } else if (
        state === 'accepted' && isOutgoing && isKeyExchangeOwner && accessHash && gB && confirmedPhoneCallId !== call.id
      ) {
        confirmedPhoneCallId = call.id;
        const activeCallId = call.id;
        (async () => {
          try {
            const result = await callApi('confirmPhoneCall', {
              gAOrB: gB,
              emojiData: EMOJI_DATA,
              emojiOffsets: EMOJI_OFFSETS,
            });
            if (!result) {
              throw new Error('Missing phone call confirmation result');
            }
            const { gA, keyFingerprint, emojis } = result;

            global = getGlobal();
            if (global.phoneCall?.id !== activeCallId) {
              return;
            }

            const isConfirmed = await callApi('confirmCall', {
              call, gA, keyFingerprint,
            });
            if (!isConfirmed) {
              throw new Error('Server rejected phone call confirmation');
            }

            global = getGlobal();
            if (global.phoneCall?.id !== activeCallId) {
              return;
            }

            const newCall = {
              ...global.phoneCall,
              emojis,
            };

            global = {
              ...global,
              phoneCall: newCall,
            };
            setGlobal(global);
          } catch (err) {
            hangUpFailedPhoneCall(actions, activeCallId, 'Failed to confirm accepted phone call', err);
          }
        })();
      } else if (state === 'active' && connections && isKeyExchangeOwner) {
        startedPhoneCallId = call.id;
        const activeCallId = call.id;
        (async () => {
          try {
            let callConfig = DEFAULT_PHONE_CALL_CONFIG;
            try {
              callConfig = await callApi('fetchCallConfig') || DEFAULT_PHONE_CALL_CONFIG;
            } catch (err) {
              logPhoneCallDebug('Failed to fetch phone call config', {
                error: err instanceof Error ? err.message : String(err),
              });
            }

            const customParameters: ApiPhoneCallCustomParameters = {
              shouldUseSctp: call.customParameters?.shouldUseSctp ?? callConfig.shouldUseSctp,
            };
            call.customParameters = customParameters;
            global = getGlobal();
            if (global.phoneCall?.id === call.id) {
              global = {
                ...global,
                phoneCall: {
                  ...global.phoneCall,
                  customParameters,
                },
              };
              setGlobal(global);
            }

            global = getGlobal();
            if (global.phoneCall?.id === call.id) {
              await callApi('setPhoneCallSctpEnabled', customParameters.shouldUseSctp);
            }

            if (isOutgoing) {
              if (!call.keyFingerprint) {
                throw new Error('Missing phone call key fingerprint');
              }

              await callApi('verifyPhoneCallKeyFingerprint', {
                expectedKeyFingerprint: call.keyFingerprint,
              });
            }

            if (!isOutgoing) {
              await callApi('receivedCall', { call });
              global = getGlobal();
              if (global.phoneCall?.id !== activeCallId) {
                return;
              }

              if (!call.keyFingerprint) {
                throw new Error('Missing phone call key fingerprint');
              }

              const result = await callApi(
                'confirmPhoneCall',
                {
                  gAOrB: call.gAOrB!,
                  emojiData: EMOJI_DATA,
                  emojiOffsets: EMOJI_OFFSETS,
                  expectedKeyFingerprint: call.keyFingerprint,
                },
              );
              if (!result) {
                throw new Error('Missing phone call confirmation result');
              }
              const { emojis } = result;

              global = getGlobal();
              if (global.phoneCall?.id !== activeCallId) {
                return;
              }

              const newCall = {
                ...global.phoneCall,
                emojis,
              };

              global = {
                ...global,
                phoneCall: newCall,
              };
              setGlobal(global);
            }

            global = getGlobal();
            if (global.phoneCall?.id !== activeCallId) {
              return;
            }

            await joinPhoneCall(
              connections,
              actions.sendSignalingData,
              isOutgoing,
              Boolean(call?.isVideo),
              Boolean(call.isP2pAllowed),
              actions.apiUpdate,
            );
          } catch (err) {
            hangUpFailedPhoneCall(actions, activeCallId, 'Failed to start phone call', err);
          }
        })();
      }

      return global;
    }
    case 'updatePhoneCallConnectionState': {
      const { connectionState } = update;

      if (!global.phoneCall) return global;

      if (connectionState === 'closed' || connectionState === 'failed') {
        if ('hangUp' in actions) actions.hangUp({ tabId: getCurrentTabId() });
        return undefined;
      }

      return {
        ...global,
        phoneCall: {
          ...global.phoneCall,
          isConnected: connectionState === 'connected',
        },
      };
    }
    case 'updatePhoneCallSignalingData': {
      const { phoneCall } = global;

      if (!phoneCall) {
        break;
      }

      const queued: QueuedPhoneCallSignalingData = {
        callId: phoneCall.id,
        data: update.data,
      };

      phoneCallSignalingDataPromise = phoneCallSignalingDataPromise
        .then(() => processPhoneCallSignalingData(queued))
        .catch((err) => {
          logPhoneCallDebug('Failed to process phone call signaling data', {
            error: err instanceof Error ? err.message : String(err),
            isSctp: isSctpSignalingData(queued.data),
            length: queued.data.length,
          });
        });
      break;
    }
  }

  return undefined;
});

function verifyPhoneCallProtocol(protocol?: ApiCallProtocol) {
  return Boolean(
    protocol
    && CALL_PROTOCOL_LIBRARY_VERSIONS.some((version) => protocol.libraryVersions.includes(version)),
  );
}

function hangUpFailedPhoneCall(actions: RequiredGlobalActions, callId: string, message: string, err: unknown) {
  logPhoneCallDebug(message, {
    callId,
    error: err instanceof Error ? err.message : String(err),
  });

  const global = getGlobal();
  if (global.phoneCall?.id !== callId) return;

  if ('hangUp' in actions) actions.hangUp({ tabId: getCurrentTabId() });
}

async function processPhoneCallSignalingData(queued: QueuedPhoneCallSignalingData) {
  const { data } = queued;
  let global = getGlobal();
  if (global.phoneCall?.id !== queued.callId) {
    return;
  }

  let message;
  try {
    message = await callApi('decodePhoneCallData', { data });
  } catch (err) {
    logPhoneCallDebug('Failed to decode phone call signaling data', {
      error: err instanceof Error ? err.message : String(err),
      isSctp: isSctpSignalingData(data),
      length: data.length,
    });
    return;
  }

  global = getGlobal();
  const activeCall = global.phoneCall;
  if (activeCall?.id !== queued.callId) {
    return;
  }

  let packetCount = 0;
  if (activeCall) {
    try {
      const packets = await callApi('drainPhoneCallSignalingData');
      packetCount = packets?.length || 0;
      if (packets) {
        for (const packetData of packets) {
          await callApi('sendSignalingData', { data: packetData, call: activeCall });
        }
      }
    } catch (err) {
      logPhoneCallDebug('Failed to drain phone call signaling data', {
        error: err instanceof Error ? err.message : String(err),
        isSctp: isSctpSignalingData(data),
        length: data.length,
      });
    }
  }

  if (Array.isArray(message)) {
    for (const item of message) {
      await processSignalingMessage(item);
    }
  } else if (message) {
    await processSignalingMessage(message);
  } else if (!packetCount && !isSctpSignalingData(data)) {
    logPhoneCallDebug('Failed to decode phone call signaling data', {
      length: data.length,
    });
  }
}

function logPhoneCallDebug<Data extends object>(message: string, data: Data) {
  if (!DEBUG_CALLS) return;

  logDebugMessage('warn', `[PhoneCall] ${message}`, data);
}

function isSctpSignalingData(data: number[]) {
  return data.length >= 12
    && data[0] === 0x13
    && data[1] === 0x88
    && data[2] === 0x13
    && data[3] === 0x88;
}
