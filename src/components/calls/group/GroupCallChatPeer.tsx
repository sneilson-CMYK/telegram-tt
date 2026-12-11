import { memo } from '../../../lib/teact/teact';
import { withGlobal } from '../../../global';

import type { ApiUser } from '../../../api/types';

import { selectUser } from '../../../global/selectors';

import useLang from '../../../hooks/useLang';
import useLastCallback from '../../../hooks/useLastCallback';

import Avatar from '../../common/Avatar';
import FullNameTitle from '../../common/FullNameTitle';
import Badge from '../../ui/Badge';
import ListItem from '../../ui/ListItem';

import styles from './GroupCallChat.module.scss';

type OwnProps = {
  peerId: string;
  unreadCount?: number;
  onClick: (peerId: string) => void;
};

type StateProps = {
  user?: ApiUser;
};

const GroupCallChatPeer = ({
  peerId,
  unreadCount,
  user,
  onClick,
}: OwnProps & StateProps) => {
  const lang = useLang();

  const handleClick = useLastCallback(() => {
    onClick(peerId);
  });

  if (!user) {
    return undefined;
  }

  return (
    <ListItem
      leftElement={<Avatar peer={user} size="small" className={styles.avatar} />}
      rightElement={<Badge text={unreadCount ? lang.number(unreadCount) : undefined} />}
      className={styles.peer}
      onClick={handleClick}
      ripple
    >
      <FullNameTitle peer={user} className={styles.peerName} />
    </ListItem>
  );
};

export default memo(withGlobal<OwnProps>(
  (global, { peerId }): Complete<StateProps> => {
    return {
      user: selectUser(global, peerId),
    };
  },
)(GroupCallChatPeer));
