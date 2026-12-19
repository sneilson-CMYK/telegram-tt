import {
  memo, useMemo,
} from '../../../lib/teact/teact';
import { getActions, getGlobal, withGlobal } from '../../../global';

import type { ApiGroupCall } from '../../../api/types';

import { selectChat, selectTabState } from '../../../global/selectors';
import { selectChatGroupCall, selectIsGroupCallActive } from '../../../global/selectors/calls';
import buildClassName from '../../../util/buildClassName';

import useFrozenProps from '../../../hooks/useFrozenProps';
import useLang from '../../../hooks/useLang';
import useLastCallback from '../../../hooks/useLastCallback';
import useHeaderPane, { type PaneState } from '../../middle/hooks/useHeaderPane';

import AvatarList from '../../common/AvatarList';
import Button from '../../ui/Button';

import './GroupCallTopPane.scss';

type OwnProps = {
  chatId: string;
  className?: string;
  onPaneStateChange?: (state: PaneState) => void;
};

type StateProps = {
  groupCall?: ApiGroupCall;
  isActive: boolean;
};

const PREVIEW_AVATARS_COUNT = 3;

const GroupCallTopPane = ({
  chatId,
  isActive,
  className,
  groupCall,
  onPaneStateChange,
}: OwnProps & StateProps) => {
  const {
    requestMasterAndJoinGroupCall,
  } = getActions();

  const lang = useLang();

  const participants = groupCall?.participants;

  const fetchedParticipants = useMemo(() => {
    if (!participants) {
      return [];
    }

    // No need for expensive global updates on users and chats, so we avoid them
    const usersById = getGlobal().users.byId;
    const chatsById = getGlobal().chats.byId;

    return Object.values(participants)
      .slice(0, PREVIEW_AVATARS_COUNT)
      .map(({ id }) => usersById[id] || chatsById[id])
      .filter(Boolean);
  }, [participants]);

  const isRendering = Boolean(groupCall && isActive);

  const {
    chatId: renderingChatId,
    participantsCount: renderingParticipantCount,
    fetchedParticipants: renderingFetchedParticipants,
  } = useFrozenProps({
    chatId,
    participantsCount: groupCall?.participantsCount,
    fetchedParticipants,
  }, !isRendering);

  const handleJoinGroupCall = useLastCallback(() => {
    requestMasterAndJoinGroupCall({
      chatId: renderingChatId,
    });
  });

  const { ref, shouldRender } = useHeaderPane({
    isOpen: isRendering,
    measureKey: chatId,
    onStateChange: onPaneStateChange,
  });

  if (!shouldRender) return undefined;

  return (
    <div
      ref={ref}
      className={buildClassName(
        'GroupCallTopPane',
        className,
      )}
      onClick={handleJoinGroupCall}
    >
      <div className="info">
        <span className="title">{lang('VoipGroupVoiceChat')}</span>
        <span className="participants">
          {lang('Participants', {
            count: lang.number(renderingParticipantCount ?? 0),
          }, { pluralValue: renderingParticipantCount ?? 0 })}
        </span>
      </div>
      {Boolean(renderingFetchedParticipants?.length) && (
        <AvatarList size="small" peers={renderingFetchedParticipants} className="avatars" />
      )}
      <Button round className="join">
        {lang('VoipChatJoin')}
      </Button>
    </div>
  );
};

export default memo(withGlobal<OwnProps>(
  (global, { chatId }): Complete<StateProps> => {
    const chat = selectChat(global, chatId)!;
    const groupCall = selectChatGroupCall(global, chatId);
    // The tab that holds the calls has no pane for a call that is joined
    const isJoined = Boolean(groupCall && selectTabState(global).isMasterTab
      && selectIsGroupCallActive(global, groupCall.id));

    return {
      groupCall,
      isActive: !isJoined && Boolean(
        groupCall
          ? groupCall.participantsCount > 0 && groupCall.isLoaded
          : chat && chat.isCallNotEmpty && chat.isCallActive,
      ),
    };
  },
)(GroupCallTopPane));
