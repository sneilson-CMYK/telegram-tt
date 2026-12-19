import { memo, useCallback, useEffect } from '../../../lib/teact/teact';

import type { GlobalState } from '../../../global/types';
import type { GroupCallParticipant as TypeGroupCallParticipant } from '../../../lib/vibecalls';
import type { VideoParticipant } from './hooks/useGroupCallVideoLayout';

import { getUserStreams } from '../../../lib/vibecalls';
import { selectPeer } from '../../../global/selectors';
import buildClassName from '../../../util/buildClassName';
import captureEscKeyListener from '../../../util/captureEscKeyListener';

import useSelector from '../../../hooks/data/useSelector';
import useCurrentOrPrev from '../../../hooks/useCurrentOrPrev';
import useLang from '../../../hooks/useLang';
import useShowTransition from '../../../hooks/useShowTransition';
import useWindow from '../../../hooks/useWindow';

import FullNameTitle from '../../common/FullNameTitle';
import Button from '../../ui/Button';

import styles from './GroupCallMagnifiedVideo.module.scss';

const CLOSE_DURATION = 250;

type OwnProps = {
  groupCallId: string;
  participant?: TypeGroupCallParticipant;
  type?: VideoParticipant['type'];
  // Shift and scale that put the video over the tile it flies out of, as `--origin-*` variables
  originStyle?: string;
  onClose: NoneToVoidFunction;
};

const GroupCallMagnifiedVideo = ({
  groupCallId,
  participant,
  type,
  originStyle,
  onClose,
}: OwnProps) => {
  const lang = useLang();

  const isOpen = Boolean(participant && type);
  // The last video stays rendered while the closing transition runs
  const renderedParticipant = useCurrentOrPrev(participant, true);
  const renderedType = useCurrentOrPrev(type, true);
  const peerId = renderedParticipant?.id;

  const selectRenderedPeer = useCallback((global: GlobalState) => {
    return peerId ? selectPeer(global, peerId) : undefined;
  }, [peerId]);
  const peer = useSelector(selectRenderedPeer);

  const { ref, shouldRender } = useShowTransition({
    isOpen,
    withShouldRender: true,
    className: false,
    closeDuration: CLOSE_DURATION,
  });

  // The call may be in its own window
  const targetDocument = useWindow().document;
  useEffect(() => (
    isOpen ? captureEscKeyListener(onClose, targetDocument) : undefined
  ), [isOpen, onClose, targetDocument]);

  if (!shouldRender || !renderedParticipant || !renderedType) return undefined;

  const streams = getUserStreams(groupCallId, renderedParticipant.id);
  const stream = renderedType === 'video' ? streams?.video : streams?.presentation;
  const shouldFlipVideo = renderedType === 'video' && renderedParticipant.isSelf;

  return (
    <div className={styles.root} style={originStyle} ref={ref} onClick={onClose}>
      {stream && (
        <video
          className={buildClassName(styles.video, shouldFlipVideo && styles.flipped)}
          muted
          autoPlay
          playsInline
          srcObject={stream}
        />
      )}
      <Button
        round
        size="smaller"
        color="dark"
        className={styles.closeButton}
        ariaLabel={lang('MediaZoomOut')}
        iconName="zoom-out"
      />
      {peer && <FullNameTitle peer={peer} className={styles.name} />}
    </div>
  );
};

export default memo(GroupCallMagnifiedVideo);
