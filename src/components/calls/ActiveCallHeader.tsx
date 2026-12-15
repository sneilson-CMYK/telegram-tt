import { memo, useEffect } from '../../lib/teact/teact';
import { getActions, withGlobal } from '../../global';

import type { ApiGroupCall, ApiUser } from '../../api/types';

import { selectTabState } from '../../global/selectors';
import { selectActiveGroupCall, selectGroupCallParticipant, selectPhoneCallUser } from '../../global/selectors/calls';
import buildClassName from '../../util/buildClassName';
import { getIsCallPoppedOut } from './group/helpers/callPopOut';

import useDerivedState from '../../hooks/useDerivedState';
import useFlag from '../../hooks/useFlag';
import useLang from '../../hooks/useLang';
import useLastCallback from '../../hooks/useLastCallback';
import useGroupCallMicrophone from './group/hooks/useGroupCallMicrophone';

import Icon from '../common/icons/Icon';
import ConfirmDialog from '../ui/ConfirmDialog';

import './ActiveCallHeader.scss';

type StateProps = {
  isCallPanelVisible?: boolean;
  groupCall?: ApiGroupCall;
  phoneCallUser?: ApiUser;
  isConnected?: boolean;
  hasAudioStream?: boolean;
  canSelfUnmute?: boolean;
  isMuted?: boolean;
  hasRequestedToSpeak?: boolean;
};

const ActiveCallHeader = ({
  groupCall,
  phoneCallUser,
  isCallPanelVisible,
  isConnected,
  hasAudioStream,
  canSelfUnmute,
  isMuted,
  hasRequestedToSpeak,
}: StateProps) => {
  const { toggleGroupCallPanel, leaveGroupCall, playGroupCallSound } = getActions();

  const lang = useLang();
  // While the call is in its own window, this bar stands in for it in the main window
  const isPoppedOut = useDerivedState(getIsCallPoppedOut);
  const [isLeaveConfirmOpen, openLeaveConfirm, closeLeaveConfirm] = useFlag();

  const {
    shouldRaiseHand, isRequestingToSpeak, handleMouseDown, handleMouseUp,
  } = useGroupCallMicrophone({ noAudioStream: !hasAudioStream, canSelfUnmute, isMuted });

  useEffect(() => {
    document.body.classList.toggle('has-call-header', Boolean(isCallPanelVisible));
    window.tauri?.markTitleBarOverlay(!isCallPanelVisible);

    return () => {
      document.body.classList.toggle('has-call-header', false);
      window.tauri?.markTitleBarOverlay(true);
    };
  }, [isCallPanelVisible]);

  function handleToggleGroupCallPanel() {
    toggleGroupCallPanel();
  }

  // The buttons are on the bar, which brings the call back when clicked
  const stopPropagation = useLastCallback((e: React.SyntheticEvent) => {
    e.stopPropagation();
  });

  const handleBringBack = useLastCallback((e: React.MouseEvent) => {
    e.stopPropagation();
    toggleGroupCallPanel();
  });

  const handleLeaveClick = useLastCallback((e: React.MouseEvent) => {
    e.stopPropagation();
    openLeaveConfirm();
  });

  const handleLeave = useLastCallback(() => {
    closeLeaveConfirm();
    playGroupCallSound({ sound: 'leave' });
    leaveGroupCall();
  });

  if (!groupCall && !phoneCallUser) return undefined;

  const microphoneLabel = shouldRaiseHand
    ? lang(hasRequestedToSpeak ? 'GroupCallHandRaised' : 'GroupCallRaiseHand')
    : lang(hasAudioStream ? 'CallMuteAudio' : 'CallUnmuteAudio');

  return (
    <>
      <div
        className={buildClassName(
          'ActiveCallHeader',
          isCallPanelVisible && 'open',
        )}
        onClick={handleToggleGroupCallPanel}
      >
        <span className="title">
          {groupCall && isPoppedOut
            ? lang('GroupCallPoppedOut')
            : phoneCallUser?.firstName || groupCall?.title || lang('VoipGroupVoiceChat')}
        </span>
        {groupCall && (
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
              <button type="button" className="ActiveCallHeader-button" onClick={handleBringBack}>
                {lang('GroupCallPopOutCallBack')}
              </button>
            )}
            <button type="button" className="ActiveCallHeader-button leave" onClick={handleLeaveClick}>
              {lang('VoipGroupLeave')}
            </button>
          </div>
        )}
      </div>
      {groupCall && (
        <ConfirmDialog
          isOpen={isLeaveConfirmOpen}
          title={lang('VoipGroupLeaveAlertTitle')}
          text={lang('VoipGroupLeaveAlertText')}
          confirmLabel={lang('VoipGroupLeave')}
          confirmIsDestructive
          confirmHandler={handleLeave}
          onClose={closeLeaveConfirm}
        />
      )}
    </>
  );
};

export default memo(withGlobal(
  (global): Complete<StateProps> => {
    const tabState = selectTabState(global);
    const groupCall = tabState.isMasterTab ? selectActiveGroupCall(global) : undefined;
    const meParticipant = groupCall && selectGroupCallParticipant(global, groupCall.id, global.currentUserId!);

    return {
      groupCall,
      isCallPanelVisible: tabState.isCallPanelVisible,
      phoneCallUser: tabState.isMasterTab ? selectPhoneCallUser(global) : undefined,
      isConnected: groupCall?.connectionState === 'connected',
      hasAudioStream: meParticipant?.hasAudioStream,
      canSelfUnmute: meParticipant?.canSelfUnmute,
      isMuted: meParticipant?.isMuted,
      hasRequestedToSpeak: Boolean(meParticipant?.raiseHandRating),
    };
  },
)(ActiveCallHeader));
