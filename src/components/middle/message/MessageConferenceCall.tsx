import { memo, useCallback } from '../../../lib/teact/teact';
import { getActions } from '../../../global';

import type { ApiMessage } from '../../../api/types';
import type { ApiMessageActionConferenceCall } from '../../../api/types/messageActions';
import type { GlobalState } from '../../../global/types';

import { getConferenceCallMessageState } from '../../../global/helpers/calls';
import { selectIsGroupCallActive } from '../../../global/selectors/calls';
import { ARE_CALLS_SUPPORTED } from '../../../util/browser/windowEnvironment';
import buildClassName from '../../../util/buildClassName';
import { formatTimeDuration } from '../../../util/dates/duration';
import { formatDateTime, secondsToDate } from '../../../util/localization/dateFormat';
import { getConferenceCallMessageKey } from './helpers/messageActions';

import useSelector from '../../../hooks/data/useSelector';
import useLang from '../../../hooks/useLang';
import useLastCallback from '../../../hooks/useLastCallback';

import Icon from '../../common/icons/Icon';
import Button from '../../ui/Button';

import styles from './MessagePhoneCall.module.scss';

type OwnProps = {
  conferenceCall: ApiMessageActionConferenceCall;
  message: ApiMessage;
};

// The message that invites to a conference call, which can be joined from it while the call goes on
const MessageConferenceCall = ({
  conferenceCall,
  message,
}: OwnProps) => {
  const { joinConferenceCallByMessage } = getActions();

  const lang = useLang();

  const { isVideo, duration, callId } = conferenceCall;
  const selectIsJoined = useCallback((global: GlobalState) => selectIsGroupCallActive(global, callId), [callId]);
  const isJoined = useSelector(selectIsJoined);
  const { isOutgoing } = message;
  const state = getConferenceCallMessageState(conferenceCall);
  const canJoin = state === 'invitation' || state === 'active' || isJoined;

  const handleJoin = useLastCallback(() => {
    joinConferenceCallByMessage({ messageId: message.id, callId });
  });

  const timeFormatted = formatDateTime(lang, secondsToDate(message.date), { time: 'short' });
  return (
    <div className={styles.root}>
      {canJoin && (
        <Button
          size="smaller"
          color="translucent"
          round
          ripple
          onClick={handleJoin}
          className={styles.button}
          disabled={!ARE_CALLS_SUPPORTED}
          ariaLabel={lang('VoipChatJoin')}
          iconName={isVideo ? 'video-outlined' : 'phone'}
        />
      )}
      <div className={styles.info}>
        <div className={styles.reason}>{lang(getConferenceCallMessageKey(state, isOutgoing))}</div>
        <div className={styles.meta}>
          <Icon
            name="arrow-right"
            className={buildClassName(
              styles.arrow,
              state === 'missed' && styles.missed,
              !isOutgoing && styles.incoming,
            )}
          />
          <span className={styles.duration}>
            {duration ? lang('CallMessageWithDuration', {
              time: timeFormatted, duration: formatTimeDuration(lang, duration),
            }) : timeFormatted}
          </span>
        </div>
      </div>
    </div>
  );
};

export default memo(MessageConferenceCall);
