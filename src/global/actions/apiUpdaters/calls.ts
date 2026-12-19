import type { ActionReturnType } from '../../types';

import { ARE_CALLS_SUPPORTED } from '../../../util/browser/windowEnvironment';
import { getCurrentTabId } from '../../../util/establishMultitabRole';
import { omit } from '../../../util/iteratees';
import { notifyAboutCall } from '../../../util/notifications';
import { onTickEnd } from '../../../util/schedulers';
import { callApi } from '../../../api/gramjs';
import { addActionHandler, getGlobal, setGlobal } from '../../index';
import { updateChat, updateChatFullInfo } from '../../reducers';
import {
  addGroupCallMessage, deleteGroupCallMessages, removeGroupCall, updateGroupCall, updateGroupCallParticipant,
} from '../../reducers/calls';
import { updateTabState } from '../../reducers/tabs';
import { selectChat } from '../../selectors';
import { selectGroupCall, selectPhoneCallUser } from '../../selectors/calls';
import { checkNavigatorUserMediaPermissions, initializeSounds } from '../ui/calls';

// Bigger calls load the rest of their participants as the list is scrolled
const GROUP_CALL_PARTICIPANTS_AUTOLOAD_LIMIT = 2000;

addActionHandler('apiUpdate', (global, actions, update): ActionReturnType => {
  switch (update['@type']) {
    case 'updateGroupCall': {
      const { call } = update;
      const isDiscarded = call.connectionState === 'discarded';
      const chatId = update.chatId || selectGroupCall(global, call.id)?.chatId;
      if (chatId) {
        global = updateChat(global, chatId, {
          isCallActive: !isDiscarded,
          isCallNotEmpty: !isDiscarded && call.participantsCount > 0,
        }, true);
      }

      if (isDiscarded) {
        if (call.id !== global.groupCalls.activeGroupCallId) {
          return removeGroupCall(global, call.id);
        }

        // Leaving updates the global state on its own, so the chat flags are saved first
        setGlobal(global);
        if ('leaveGroupCall' in actions) actions.leaveGroupCall({ shouldRemove: true, tabId: getCurrentTabId() });
        return undefined;
      }

      return updateGroupCall(
        global,
        call.id,
        omit(call, ['connectionState']),
        undefined,
        call.participantsCount,
      );
    }
    case 'updateGroupCallChatId': {
      const chat = selectChat(global, update.chatId);
      if (chat) {
        global = updateChatFullInfo(global, update.chatId, {
          groupCallId: update.call.id,
        });
      }
      return global;
    }
    case 'updateGroupCallParticipants': {
      const { groupCallId, participants, nextOffset } = update;
      const { currentUserId } = global;

      // `vibecalls` should disconnect if the participant is us but from another device
      global = getGlobal();
      const prevNextOffset = selectGroupCall(global, groupCallId)?.nextOffset;
      participants.forEach((participant) => {
        if (participant.id) {
          global = updateGroupCallParticipant(
            global, groupCallId, participant.id, participant, Boolean(nextOffset) || currentUserId === participant.id,
          );
        }
      });
      if (nextOffset) {
        global = updateGroupCall(global, groupCallId, {
          nextOffset,
        });
      }

      const groupCall = selectGroupCall(global, groupCallId);
      const chatId = groupCall?.chatId;
      const hasPresentParticipant = participants.some(({ isLeft }) => !isLeft);
      // The local participants count is not reliable for a call that is not joined, so it never marks the call
      // as empty. Someone present always means an active call that is not empty.
      if (chatId && hasPresentParticipant) {
        global = updateChat(global, chatId, {
          isCallActive: true,
          isCallNotEmpty: true,
        }, true);
      }

      // The call that is joined loads all of its participants, a page after another: the ones with a camera can be
      // on any page, and the list that loads more as it is scrolled may be out of sight. The last page names no
      // next one.
      const loadedCount = Object.keys(groupCall?.participants || {}).length;
      const shouldLoadMore = Boolean(nextOffset) && nextOffset !== prevNextOffset
        && groupCallId === global.groupCalls.activeGroupCallId && loadedCount < GROUP_CALL_PARTICIPANTS_AUTOLOAD_LIMIT;
      if (!shouldLoadMore) return global;

      setGlobal(global);
      actions.loadMoreGroupCallParticipants();
      return undefined;
    }
    case 'updateGroupCallMessage': {
      return addGroupCallMessage(global, update.groupCallId, update.message);
    }
    case 'deleteGroupCallMessages': {
      return deleteGroupCallMessages(global, update.groupCallId, update.messageIds);
    }
    case 'updateGroupCallChainBlocks':
    case 'updateGroupCallEncryptedMessage': {
      // TODO(e2e): Pass the update to the encryption worker of the joined conference call. Until encrypted group calls
      // are supported, conference calls are never joined, and the update is dropped.
      return undefined;
    }
    case 'updatePhoneCall': {
      if (!ARE_CALLS_SUPPORTED) return undefined;

      const {
        phoneCall,
        currentUserId,
      } = global;

      const { call } = update;

      // Another call (P2P or group) is already active: auto-discard the new incoming call as busy.
      const isInOtherPhoneCall = Boolean(phoneCall?.id) && call.id !== phoneCall.id;
      const isInGroupCall = Boolean(global.groupCalls.activeGroupCallId) && !phoneCall;
      if (isInOtherPhoneCall || isInGroupCall) {
        if (call.state !== 'discarded') {
          callApi('discardCall', {
            call,
            isBusy: true,
          });
        }
        return undefined;
      }

      if (phoneCall) {
        if (call.state === 'discarded') {
          actions.playGroupCallSound({ sound: 'end' });
          if ('hangUp' in actions) actions.hangUp({ tabId: getCurrentTabId() });

          return {
            ...global,
            ...(call.needRating && { ratingPhoneCall: call }),
          };
        }

        return undefined;
      }

      const isOutgoing = call?.adminId === currentUserId;

      if (!isOutgoing && call.state === 'requested') {
        onTickEnd(() => {
          global = getGlobal();
          const user = selectPhoneCallUser(global);
          if (!user) return;
          notifyAboutCall({
            call,
            user,
          });
        });

        initializeSounds();
        void checkNavigatorUserMediaPermissions(global, actions, call.isVideo, getCurrentTabId());
        global = {
          ...global,
          phoneCall: call,
        };

        return updateTabState(global, {
          isCallPanelVisible: false,
        }, getCurrentTabId());
      }
    }
  }

  return undefined;
});
