import { memo, useMemo } from '../../../lib/teact/teact';
import { withGlobal } from '../../../global';

import type { GroupCallConnectionState } from '../../../lib/vibecalls';

import { selectGroupCall, selectGroupCallParticipant } from '../../../global/selectors/calls';
import buildClassName from '../../../util/buildClassName';
import { LOCAL_TGS_URLS } from '../../common/helpers/animatedAssets';

import useLang from '../../../hooks/useLang';
import usePreviousDeprecated from '../../../hooks/usePreviousDeprecated';
import useGroupCallMicrophone from './hooks/useGroupCallMicrophone';

import AnimatedIcon from '../../common/AnimatedIcon';
import Button from '../../ui/Button';
import Spinner from '../../ui/Spinner';

import styles from './MicrophoneButton.module.scss';

const CONNECTION_STATE_DEFAULT = 'discarded';

type OwnProps = {
  groupCallId: string;
  className?: string;
};

type StateProps = {
  connectionState?: GroupCallConnectionState;
  hasRequestedToSpeak: boolean;
  isMuted?: boolean;
  canSelfUnmute?: boolean;
  noAudioStream: boolean;
};

const ICON_SIZE = 36;

const MicrophoneButton = ({
  groupCallId,
  className,
  noAudioStream,
  canSelfUnmute,
  isMuted,
  connectionState,
}: OwnProps & StateProps) => {
  const lang = useLang();

  const isConnecting = connectionState !== 'connected';
  // The sound for being allowed to speak plays in the call window, which is there whichever button is shown
  const {
    shouldRaiseHand, isRequestingToSpeak, handleMouseDown, handleMouseUp,
  } = useGroupCallMicrophone({
    groupCallId, noAudioStream, canSelfUnmute, isMuted,
  });
  const prevShouldRaiseHand = usePreviousDeprecated(shouldRaiseHand);

  // Voice mini
  // unmuted -> muted [69, 99]
  // muted -> unmuted [36, 69]
  // raise -> muted [0, 36]
  // muted -> raise [99, 136]
  // unmuted -> raise [136, 172]
  // TODO should probably move to other component
  const playSegment: [number, number] = useMemo(() => {
    if (isRequestingToSpeak) {
      const r = Math.floor(Math.random() * 100);
      return (r < 32 ? [0, 120]
        : (r < 64 ? [120, 240]
          : (r < 97 ? [240, 420]
            : [420, 540]
          )
        )
      );
    }
    if (!prevShouldRaiseHand && shouldRaiseHand) {
      return noAudioStream ? [99, 135] : [136, 172];
    }
    if (prevShouldRaiseHand && !shouldRaiseHand) {
      return [0, 36];
    }
    if (!shouldRaiseHand) {
      return noAudioStream ? [69, 99] : [36, 69];
    }
    return [0, 0];
  }, [prevShouldRaiseHand, isRequestingToSpeak, noAudioStream, shouldRaiseHand]);

  const animatedIconName = isRequestingToSpeak ? 'HandFilled' : 'VoiceMini';

  return (
    <Button
      round
      size="default"
      className={buildClassName(
        styles.root,
        !isConnecting && noAudioStream && styles.canUnmute,
        !isConnecting && shouldRaiseHand && styles.mutedByAdmin,
        className,
      )}
      onMouseDown={handleMouseDown}
      onMouseUp={handleMouseUp}
      ariaLabel={lang(isMuted ? 'VoipUnmute' : 'VoipMute')}
      disabled={isConnecting}
    >
      <AnimatedIcon
        tgsUrl={LOCAL_TGS_URLS[animatedIconName]}
        size={ICON_SIZE}
        play={playSegment.toString()}
        playSegment={playSegment}
        className={styles.icon}
        forceAlways
      />
      <Spinner className={buildClassName(styles.spinner, isConnecting && styles.spinnerVisible)} color="white" />
    </Button>
  );
};

export default memo(withGlobal<OwnProps>(
  (global, { groupCallId }): Complete<StateProps> => {
    const { connectionState } = selectGroupCall(global, groupCallId) || {};
    const meParticipant = selectGroupCallParticipant(global, groupCallId, global.currentUserId!);

    const {
      raiseHandRating, hasAudioStream, canSelfUnmute, isMuted,
    } = meParticipant || {};

    return {
      connectionState: connectionState || CONNECTION_STATE_DEFAULT,
      hasRequestedToSpeak: Boolean(raiseHandRating),
      noAudioStream: !hasAudioStream,
      canSelfUnmute,
      isMuted,
    };
  },
)(MicrophoneButton));
