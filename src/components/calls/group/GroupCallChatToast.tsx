import { memo } from '../../../lib/teact/teact';
import { withGlobal } from '../../../global';

import type { ApiMessage, ApiUser } from '../../../api/types';

import { getMessageSummaryText } from '../../../global/helpers/messageSummary';
import { selectChatLastMessage, selectUser } from '../../../global/selectors';

import useLang from '../../../hooks/useLang';
import useLastCallback from '../../../hooks/useLastCallback';

import Avatar from '../../common/Avatar';
import FullNameTitle from '../../common/FullNameTitle';
import Button from '../../ui/Button';

import styles from './GroupCallChatToast.module.scss';

const SUMMARY_LENGTH = 100;

type OwnProps = {
  peerId: string;
  onOpen: (peerId: string) => void;
  onClose: NoneToVoidFunction;
};

type StateProps = {
  user?: ApiUser;
  lastMessage?: ApiMessage;
};

// A new direct message from a participant while the chat is out of sight. A click opens the conversation.
const GroupCallChatToast = ({
  peerId, user, lastMessage, onOpen, onClose,
}: OwnProps & StateProps) => {
  const lang = useLang();

  const handleClick = useLastCallback(() => {
    onOpen(peerId);
  });

  const handleClose = useLastCallback((e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    onClose();
  });

  if (!user) return undefined;

  return (
    <div className={styles.root} role="status" onClick={handleClick}>
      <Avatar peer={user} size="small" />
      <div className={styles.text}>
        <FullNameTitle peer={user} className={styles.name} />
        {lastMessage && (
          <div className={styles.summary}>
            {getMessageSummaryText(lang, lastMessage, undefined, false, SUMMARY_LENGTH)}
          </div>
        )}
      </div>
      <Button
        round
        size="tiny"
        color="translucent"
        ariaLabel={lang('Close')}
        iconName="close"
        onClick={handleClose}
      />
    </div>
  );
};

export default memo(withGlobal<OwnProps>(
  (global, { peerId }): Complete<StateProps> => ({
    user: selectUser(global, peerId),
    lastMessage: selectChatLastMessage(global, peerId),
  }),
)(GroupCallChatToast));
