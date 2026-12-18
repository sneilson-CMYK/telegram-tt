import { memo } from '../../../lib/teact/teact';
import { withGlobal } from '../../../global';

import type { ApiUser } from '../../../api/types';

import { getPeerFullTitle } from '../../../global/helpers/peers';
import { selectUser } from '../../../global/selectors';
import buildClassName from '../../../util/buildClassName';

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
  // Only a participant whose name contains it is listed
  query?: string;
  canPinCamera?: boolean;
  isCameraPinned?: boolean;
  onClick: (peerId: string) => void;
  onTogglePinCamera: (peerId: string) => void;
};

type StateProps = {
  user?: ApiUser;
};

const GroupCallChatPeer = ({
  peerId,
  unreadCount,
  query,
  canPinCamera,
  isCameraPinned,
  user,
  onClick,
  onTogglePinCamera,
}: OwnProps & StateProps) => {
  const lang = useLang();

  const handleClick = useLastCallback(() => {
    onClick(peerId);
  });

  const handleTogglePinCamera = useLastCallback(() => {
    onTogglePinCamera(peerId);
  });

  if (!user) {
    return undefined;
  }

  const trimmedQuery = query?.trim().toLowerCase();
  if (trimmedQuery && !getPeerFullTitle(lang, user)?.toLowerCase().includes(trimmedQuery)) {
    return undefined;
  }

  return (
    <ListItem
      leftElement={<Avatar peer={user} size="small" className={styles.avatar} />}
      secondaryIcon={canPinCamera ? (isCameraPinned ? 'unpin' : 'pin') : undefined}
      secondaryIconClassName={buildClassName(styles.pinButton, isCameraPinned && styles.pinButtonActive)}
      rightElement={<Badge text={unreadCount ? lang.number(unreadCount) : undefined} />}
      className={styles.peer}
      onClick={handleClick}
      onSecondaryIconClick={handleTogglePinCamera}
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
