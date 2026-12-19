import '../../../global/actions/calls';

import { memo, useEffect } from '../../../lib/teact/teact';
import { getActions, withGlobal } from '../../../global';

import type { ApiUser } from '../../../api/types';

import { selectChatMessage, selectTabState, selectUser } from '../../../global/selectors';
import { selectHasActiveGroupCall } from '../../../global/selectors/calls';
import buildClassName from '../../../util/buildClassName';

import useAppLayout from '../../../hooks/useAppLayout';
import useLang from '../../../hooks/useLang';
import useLastCallback from '../../../hooks/useLastCallback';

import Avatar from '../../common/Avatar';
import Modal from '../../ui/Modal';
import PhoneCallButton from './PhoneCallButton';

import styles from './PhoneCall.module.scss';

type StateProps = {
  messageId?: number;
  callId?: string;
  inviter?: ApiUser;
  isVideo?: boolean;
  isInCall: boolean;
};

// An invitation to a conference call, shown as an incoming call from the one who invites
const ConferenceCallInvite = ({
  messageId,
  callId,
  inviter,
  isVideo,
  isInCall,
}: StateProps) => {
  const { joinConferenceCallByMessage, declineConferenceCallInvite, playGroupCallSound } = getActions();
  const lang = useLang();
  const { isMobile } = useAppLayout();

  const isOpen = Boolean(callId);

  useEffect(() => {
    if (isOpen) playGroupCallSound({ sound: 'incoming' });
  }, [isOpen, playGroupCallSound]);

  // The user is busy once in another call
  useEffect(() => {
    if (isOpen && isInCall) declineConferenceCallInvite();
  }, [isOpen, isInCall, declineConferenceCallInvite]);

  const handleAccept = useLastCallback(() => {
    joinConferenceCallByMessage({ messageId: messageId!, callId: callId! });
  });

  return (
    <Modal
      isOpen={isOpen}
      noBackdropClose
      onClose={declineConferenceCallInvite}
      className={buildClassName(styles.root, isMobile && styles.singleColumn)}
    >
      <Avatar peer={inviter} size="jumbo" />
      <div className={styles.userInfo}>
        <h1>{inviter?.firstName}</h1>
        <span className={styles.status}>
          {lang(isVideo ? 'ConferenceCallInviteVideoStatus' : 'ConferenceCallInviteStatus')}
        </span>
      </div>
      <div className={styles.buttons}>
        <PhoneCallButton
          onClick={handleAccept}
          icon="phone-discard"
          label={lang('CallAccept')}
          className={styles.accept}
          iconClassName={styles.acceptIcon}
        />
        <PhoneCallButton
          onClick={declineConferenceCallInvite}
          icon="phone-discard"
          label={lang('CallDecline')}
          className={styles.leave}
        />
      </div>
    </Modal>
  );
};

export default memo(withGlobal(
  (global): Complete<StateProps> => {
    const { conferenceInvite, phoneCall } = global;
    const { isMasterTab } = selectTabState(global);
    // The tab that holds the calls is the one that rings
    const invite = isMasterTab ? conferenceInvite : undefined;
    const action = invite && selectChatMessage(global, invite.chatId, invite.messageId)?.content.action;

    return {
      messageId: invite?.messageId,
      callId: invite?.callId,
      inviter: invite && selectUser(global, invite.chatId),
      isVideo: action?.type === 'conferenceCall' ? action.isVideo : undefined,
      isInCall: Boolean(phoneCall) || selectHasActiveGroupCall(global),
    };
  },
)(ConferenceCallInvite));
