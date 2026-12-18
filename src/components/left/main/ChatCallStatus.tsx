import { memo } from '../../../lib/teact/teact';
import { getActions } from '../../../global';

import buildClassName from '../../../util/buildClassName';

import { useFastClick } from '../../../hooks/useFastClick';
import useLang from '../../../hooks/useLang';

import styles from './ChatCallStatus.module.scss';

type OwnProps = {
  chatId: string;
  isSelected?: boolean;
  isActive?: boolean;
  isMobile?: boolean;
};

const ChatCallStatus = ({
  chatId,
  isSelected,
  isActive,
  isMobile,
}: OwnProps) => {
  const { requestMasterAndJoinGroupCall } = getActions();

  const lang = useLang();

  // The chat's row opens the chat on the same fast click, which must not get this one
  const { handleClick, handleMouseDown } = useFastClick((e: React.MouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    requestMasterAndJoinGroupCall({ chatId });
  });

  const label = lang('VoipGroupJoinCall');

  return (
    <div
      className={buildClassName(
        styles.root,
        isActive && styles.active,
        isSelected && !isMobile && styles.selected,
      )}
      role="button"
      tabIndex={0}
      aria-label={label}
      title={label}
      onClick={handleClick}
      onMouseDown={handleMouseDown}
    >
      <div className={styles.indicator}>
        <div className={styles.indicatorInner} />
        <div className={styles.indicatorInner} />
        <div className={styles.indicatorInner} />
      </div>
    </div>
  );
};

export default memo(ChatCallStatus);
