import { memo } from '../../lib/teact/teact';
import { getActions, withGlobal } from '../../global';

import { selectChat } from '../../global/selectors';
import { selectGroupCall, selectGroupCallParticipant } from '../../global/selectors/calls';
import buildClassName from '../../util/buildClassName';

import useLang from '../../hooks/useLang';
import useLastCallback from '../../hooks/useLastCallback';
import useGroupCallMicrophone from './group/hooks/useGroupCallMicrophone';

import Icon from '../common/icons/Icon';

type OwnProps = {
  groupCallId: string;
  // The call is in a window of its own
  isPoppedOut?: boolean;
};

type StateProps = {
  title?: string;
  isConference?: boolean;
  isConnected?: boolean;
  hasAudioStream?: boolean;
  canSelfUnmute?: boolean;
  isMuted?: boolean;
  hasRequestedToSpeak?: boolean;
};

// The row of the call bar that stands in for a joined group call, with its own microphone and leave buttons
const ActiveGroupCallRow = ({
  groupCallId,
  isPoppedOut,
  title,
  isConference,
  isConnected,
  hasAudioStream,
  canSelfUnmute,
  isMuted,
  hasRequestedToSpeak,
}: OwnProps & StateProps) => {
  const { toggleGroupCallPanel, leaveGroupCall, playGroupCallSound } = getActions();

  const lang = useLang();

  const {
    shouldRaiseHand, isRequestingToSpeak, handleMouseDown, handleMouseUp,
  } = useGroupCallMicrophone({
    groupCallId, noAudioStream: !hasAudioStream, canSelfUnmute, isMuted,
  });

  // A call in its own window comes back to the main page too
  const handleShow = useLastCallback(() => {
    toggleGroupCallPanel({ groupCallId, force: false });
  });

  // The buttons are on the row, which shows the call when clicked
  const stopPropagation = useLastCallback((e: React.SyntheticEvent) => {
    e.stopPropagation();
  });

  const handleBringBack = useLastCallback((e: React.MouseEvent) => {
    e.stopPropagation();
    handleShow();
  });

  const handleLeaveClick = useLastCallback((e: React.MouseEvent) => {
    e.stopPropagation();
    playGroupCallSound({ sound: 'leave', groupCallId });
    leaveGroupCall({ groupCallId });
  });

  const microphoneLabel = shouldRaiseHand
    ? lang(hasRequestedToSpeak ? 'GroupCallHandRaised' : 'GroupCallRaiseHand')
    : lang(hasAudioStream ? 'CallMuteAudio' : 'CallUnmuteAudio');

  return (
    <div className="ActiveCallHeader-row" onClick={handleShow}>
      <span className="title">
        {title || lang(isConference ? 'ActionConferenceCall' : 'VoipGroupVoiceChat')}
      </span>
      <div className="ActiveCallHeader-actions">
        <button
          type="button"
          className={buildClassName(
            'ActiveCallHeader-button',
            !shouldRaiseHand && !hasAudioStream && 'muted',
            shouldRaiseHand && hasRequestedToSpeak && 'raised',
          )}
          disabled={!isConnected}
          aria-label={microphoneLabel}
          title={microphoneLabel}
          onClick={stopPropagation}
          onMouseDown={handleMouseDown}
          onMouseUp={handleMouseUp}
        >
          <Icon
            name={shouldRaiseHand
              ? (hasRequestedToSpeak || isRequestingToSpeak ? 'hand-stop-filled' : 'hand-stop')
              : 'microphone'}
          />
          <span>{microphoneLabel}</span>
        </button>
        {isPoppedOut && (
          <button
            type="button"
            className="ActiveCallHeader-button"
            title={lang('GroupCallPoppedOut')}
            onClick={handleBringBack}
          >
            {lang('GroupCallPopOutCallBack')}
          </button>
        )}
        <button type="button" className="ActiveCallHeader-button leave" onClick={handleLeaveClick}>
          {lang('VoipGroupLeave')}
        </button>
      </div>
    </div>
  );
};

export default memo(withGlobal<OwnProps>(
  (global, { groupCallId }): Complete<StateProps> => {
    const groupCall = selectGroupCall(global, groupCallId);
    const chat = groupCall?.chatId ? selectChat(global, groupCall.chatId) : undefined;
    const meParticipant = selectGroupCallParticipant(global, groupCallId, global.currentUserId!);

    return {
      title: groupCall?.title || chat?.title,
      isConference: groupCall?.isConference,
      isConnected: groupCall?.connectionState === 'connected',
      hasAudioStream: meParticipant?.hasAudioStream,
      canSelfUnmute: meParticipant?.canSelfUnmute,
      isMuted: meParticipant?.isMuted,
      hasRequestedToSpeak: Boolean(meParticipant?.raiseHandRating),
    };
  },
)(ActiveGroupCallRow));
