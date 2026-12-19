import { useRef, useState } from '../../../../lib/teact/teact';
import { getActions } from '../../../../global';

import { vibrateShort } from '../../../../util/vibrate';

import useLastCallback from '../../../../hooks/useLastCallback';

const REQUEST_TO_SPEAK_THROTTLE = 3000;
// A press held longer than this talks until it is let go
const HOLD_TO_SPEAK_TIME = 200;

// What one's own microphone button in the call does: muting and unmuting with a click, talking while it is held down,
// and asking to speak when the admins have muted one. Shared by every microphone button of the call.
export default function useGroupCallMicrophone({
  groupCallId,
  noAudioStream,
  canSelfUnmute,
  isMuted,
}: {
  groupCallId: string;
  noAudioStream: boolean;
  canSelfUnmute?: boolean;
  isMuted?: boolean;
}) {
  const { toggleGroupCallMute, requestToSpeak } = getActions();

  const muteMouseDownStateRef = useRef<'up' | 'down' | 'hold'>('up');
  const [isRequestingToSpeak, setIsRequestingToSpeak] = useState(false);
  const shouldRaiseHand = Boolean(!canSelfUnmute && isMuted);

  const toggleMute = useLastCallback(() => {
    vibrateShort();
    toggleGroupCallMute({ groupCallId });
  });

  const handleMouseDown = useLastCallback(() => {
    if (shouldRaiseHand) {
      if (isRequestingToSpeak) return;
      vibrateShort();
      requestToSpeak({ groupCallId });
      setIsRequestingToSpeak(true);
      setTimeout(() => {
        setIsRequestingToSpeak(false);
      }, REQUEST_TO_SPEAK_THROTTLE);
      return;
    }

    muteMouseDownStateRef.current = 'down';
    if (noAudioStream) {
      setTimeout(() => {
        if (muteMouseDownStateRef.current === 'down') {
          muteMouseDownStateRef.current = 'hold';
          toggleMute();
        }
      }, HOLD_TO_SPEAK_TIME);
    }
  });

  const handleMouseUp = useLastCallback(() => {
    if (shouldRaiseHand) return;

    toggleMute();
    muteMouseDownStateRef.current = 'up';
  });

  return {
    shouldRaiseHand,
    isRequestingToSpeak,
    handleMouseDown,
    handleMouseUp,
  };
}
