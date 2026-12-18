import {
  memo, useCallback, useMemo, useRef,
} from '../../../lib/teact/teact';
import { withGlobal } from '../../../global';

import type { ApiPeer } from '../../../api/types';
import type { GroupCallParticipant as TypeGroupCallParticipant } from '../../../lib/vibecalls';

import { GROUP_CALL_DEFAULT_VOLUME } from '../../../config';
import { THRESHOLD } from '../../../lib/vibecalls';
import { selectChat, selectUser } from '../../../global/selectors';
import buildClassName from '../../../util/buildClassName';
import renderText from '../../common/helpers/renderText';
import formatGroupCallVolume from './helpers/formatGroupCallVolume';

import useContextMenuHandlers from '../../../hooks/useContextMenuHandlers';
import useLang from '../../../hooks/useLang';

import Avatar from '../../common/Avatar';
import FullNameTitle from '../../common/FullNameTitle';
import Icon from '../../common/icons/Icon';
import ListItem from '../../ui/ListItem';
import GroupCallParticipantMenu from './GroupCallParticipantMenu';
import OutlinedMicrophoneIcon from './OutlinedMicrophoneIcon';

import styles from './GroupCallParticipant.module.scss';

type OwnProps = {
  participant: TypeGroupCallParticipant;
  isCompact?: boolean;
  canPinCamera?: boolean;
  isCameraPinned?: boolean;
  onTogglePinCamera: (participantId: string) => void;
};

type StateProps = {
  peer?: ApiPeer;
};

const GroupCallParticipant = ({
  participant,
  isCompact,
  canPinCamera,
  isCameraPinned,
  peer,
  onTogglePinCamera,
}: OwnProps & StateProps) => {
  const lang = useLang();
  const ref = useRef<HTMLDivElement>();
  const menuRef = useRef<HTMLDivElement>();

  const {
    isSelf, isMutedByMe, isMuted, hasVideoStream, hasPresentationStream,
  } = participant;
  const isSpeaking = (participant.amplitude || 0) > THRESHOLD;
  const isRaiseHand = Boolean(participant.raiseHandRating);

  const {
    isContextMenuOpen,
    contextMenuAnchor,
    handleContextMenu,
    handleBeforeContextMenu,
    handleContextMenuClose,
    handleContextMenuHide,
  // One's own row has a menu only when there is something in it: cancelling a raised hand, or pinning one's camera
  } = useContextMenuHandlers(ref, isSelf && !isRaiseHand && !canPinCamera);

  const getTriggerElement = useCallback(() => ref.current, []);

  const getRootElement = useCallback(
    () => ref.current!.closest('.custom-scroll, .no-scrollbar'),
    [],
  );

  const getMenuElement = useCallback(
    () => menuRef.current!,
    [],
  );

  const getLayout = useCallback(
    () => ({ withPortal: true }),
    [],
  );

  const hasCustomVolume = Boolean(
    !isMuted && isSpeaking && participant.volume && participant.volume !== GROUP_CALL_DEFAULT_VOLUME,
  );

  const [aboutText, aboutColor] = useMemo(() => {
    if (isMutedByMe) {
      return [lang('VoipGroupMutedForMe'), styles.subtitleRed];
    }

    if (isRaiseHand) {
      return [lang('WantsToSpeak'), styles.subtitleBlue];
    }

    if (hasCustomVolume) {
      return [
        lang('SpeakingWithVolume', { volume: formatGroupCallVolume(participant) }),
        styles.subtitleGreen,
      ];
    }

    if (!isMuted && isSpeaking) {
      return [
        lang('Speaking'),
        styles.subtitleGreen,
      ];
    }

    if (isSelf) {
      return [lang('ThisIsYou'), styles.subtitleBlue];
    }

    return participant.about ? [participant.about, ''] : [lang('Listening'), styles.subtitleBlue];
  }, [isMutedByMe, isRaiseHand, hasCustomVolume, isMuted, isSpeaking, isSelf, participant, lang]);

  if (!peer) {
    return undefined;
  }

  // The compact row has no room for the status line, so what sets the participant apart shows as small icons
  const hasCompactVolume = !isMutedByMe && Boolean(participant.volume)
    && participant.volume !== GROUP_CALL_DEFAULT_VOLUME;
  const compactIndicators = isCompact && (isRaiseHand || isMutedByMe || hasCompactVolume) ? (
    <span className={styles.compactIndicators}>
      {isRaiseHand && (
        <span className={styles.compactIndicatorBlue} title={lang('WantsToSpeak')}>
          <Icon name="hand-stop" ariaLabel={lang('WantsToSpeak')} />
        </span>
      )}
      {isMutedByMe && (
        <span className={styles.compactIndicatorRed} title={lang('VoipGroupMutedForMe')}>
          <Icon name="speaker-muted-story" ariaLabel={lang('VoipGroupMutedForMe')} />
        </span>
      )}
      {hasCompactVolume && (
        <span className={styles.compactVolume}>
          <Icon name="speaker" />
          {formatGroupCallVolume(participant)}
          %
        </span>
      )}
    </span>
  ) : undefined;

  return (
    <ListItem
      leftElement={<Avatar peer={peer} size={isCompact ? 'mini' : undefined} className={styles.avatar} />}
      rightElement={(
        <>
          {compactIndicators}
          <OutlinedMicrophoneIcon participant={participant} className={styles.icon} />
        </>
      )}
      className={buildClassName(styles.root, isCompact && styles.compact)}
      onClick={handleContextMenu}
      onMouseDown={handleBeforeContextMenu}
      onContextMenu={handleContextMenu}
      multiline
      ripple
      ref={ref}
    >
      <FullNameTitle peer={peer} withEmojiStatus className={styles.title} />
      {!isCompact && (
        <span className={buildClassName(styles.subtitle, 'subtitle', aboutColor)}>
          {hasPresentationStream && <Icon name="share-screen" />}
          {hasVideoStream && <Icon name="video" />}
          {hasCustomVolume && <Icon name="speaker" />}
          <span className={styles.subtitleText}>{renderText(aboutText)}</span>
        </span>
      )}
      <GroupCallParticipantMenu
        participant={participant}
        canPinCamera={canPinCamera}
        isCameraPinned={isCameraPinned}
        isDropdownOpen={isContextMenuOpen}
        anchor={contextMenuAnchor}
        getTriggerElement={getTriggerElement}
        getRootElement={getRootElement}
        getMenuElement={getMenuElement}
        getLayout={getLayout}
        onClose={handleContextMenuClose}
        onCloseAnimationEnd={handleContextMenuHide}
        onTogglePinCamera={onTogglePinCamera}
        menuRef={menuRef}
      />
    </ListItem>
  );
};

export default memo(withGlobal<OwnProps>(
  (global, { participant }): Complete<StateProps> => {
    return {
      peer: selectUser(global, participant.id) || selectChat(global, participant.id),
    };
  },
)(GroupCallParticipant));
