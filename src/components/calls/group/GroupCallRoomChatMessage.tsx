import { memo } from '../../../lib/teact/teact';
import { withGlobal } from '../../../global';

import type { ApiGroupCallMessage, ApiPeer } from '../../../api/types';

import { selectPeer } from '../../../global/selectors';
import buildClassName from '../../../util/buildClassName';
import { formatDateTime, secondsToDate } from '../../../util/localization/dateFormat';
import renderText from '../../common/helpers/renderText';

import useLang from '../../../hooks/useLang';

import Avatar from '../../common/Avatar';
import FullNameTitle from '../../common/FullNameTitle';

import styles from './GroupCallChat.module.scss';

type OwnProps = {
  message: ApiGroupCallMessage;
  isOwn?: boolean;
};

type StateProps = {
  sender?: ApiPeer;
};

const GroupCallRoomChatMessage = ({ message, isOwn, sender }: OwnProps & StateProps) => {
  const lang = useLang();

  return (
    <div className={buildClassName(styles.roomMessage, isOwn && styles.roomMessageOwn)}>
      {sender && !isOwn && <Avatar peer={sender} size="mini" className={styles.roomAvatar} />}
      <div className={styles.roomBubble}>
        {sender && !isOwn && <FullNameTitle peer={sender} className={styles.roomSender} />}
        <span className={styles.roomText}>{renderText(message.text.text, ['emoji', 'br', 'links'])}</span>
        <span className={styles.roomTime}>{formatDateTime(lang, secondsToDate(message.date), { time: 'short' })}</span>
      </div>
    </div>
  );
};

export default memo(withGlobal<OwnProps>(
  (global, { message }): Complete<StateProps> => {
    return {
      sender: selectPeer(global, message.senderId),
    };
  },
)(GroupCallRoomChatMessage));
