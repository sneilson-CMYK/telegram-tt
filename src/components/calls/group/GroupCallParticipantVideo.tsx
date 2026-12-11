import {
  memo, useCallback, useEffect, useMemo, useRef, useState,
} from '../../../lib/teact/teact';
import { withGlobal } from '../../../global';

import type { ApiChat, ApiUser } from '../../../api/types';
import type { GroupCallParticipant as TypeGroupCallParticipant } from '../../../lib/vibecalls';
import type { VideoLayout, VideoParticipant } from './hooks/useGroupCallVideoLayout';

import { GROUP_CALL_DEFAULT_VOLUME } from '../../../config';
import fastBlur from '../../../lib/fastBlur';
import { requestMutation } from '../../../lib/fasterdom/fasterdom';
import { getUserStreams, THRESHOLD } from '../../../lib/vibecalls';
import { debugCallCount } from '../../../lib/vibecalls/group/debugCallReport'; // TEMP DEBUG
import { selectChat, selectUser } from '../../../global/selectors';
import { IS_CANVAS_FILTER_SUPPORTED } from '../../../util/browser/windowEnvironment';
import buildClassName from '../../../util/buildClassName';
import formatGroupCallVolume from './helpers/formatGroupCallVolume';

import useInterval from '../../../hooks/schedulers/useInterval';
import useContextMenuHandlers from '../../../hooks/useContextMenuHandlers';
import useLang from '../../../hooks/useLang';
import useLastCallback from '../../../hooks/useLastCallback';

import FullNameTitle from '../../common/FullNameTitle';
import Button from '../../ui/Button';
import Skeleton from '../../ui/placeholder/Skeleton';
import GroupCallParticipantMenu from './GroupCallParticipantMenu';
import OutlinedMicrophoneIcon from './OutlinedMicrophoneIcon';

import styles from './GroupCallParticipantVideo.module.scss';

const BLUR_RADIUS = 2;
const BLUR_ITERATIONS = 2;
const VIDEO_FALLBACK_UPDATE_INTERVAL = 1000;
const THUMBNAIL_UPDATE_INTERVAL = 500;
const COMPACT_MAX_WIDTH = 160;

type OwnProps = {
  layout: VideoLayout;
  isPinned: boolean;
  canPin: boolean;
  canChat: boolean;
  canMagnify: boolean;
  participant: TypeGroupCallParticipant;
  className?: string;
  onTogglePin: (video: VideoParticipant) => void;
  onOpenChat: (peerId: string) => void;
  onMagnify: (video: VideoParticipant, element: HTMLElement) => void;
  onAspectRatioChange: (video: VideoParticipant, aspectRatio: number) => void;
};

type StateProps = {
  user?: ApiUser;
  chat?: ApiChat;
};

const GroupCallParticipantVideo = ({
  layout,
  isPinned,
  canPin,
  canChat,
  canMagnify,
  className,
  participant,
  user,
  chat,
  onTogglePin,
  onOpenChat,
  onMagnify,
  onAspectRatioChange,
}: OwnProps & StateProps) => {
  const lang = useLang();

  const thumbnailRef = useRef<HTMLCanvasElement>();
  const videoRef = useRef<HTMLVideoElement>();
  const videoFallbackRef = useRef<HTMLCanvasElement>();

  const {
    x, y, width, height, noAnimate, isRemoved,
    type,
  } = layout;
  const {
    isSelf, isMutedByMe, isMuted,
  } = participant;
  const isSpeaking = (participant.amplitude || 0) > THRESHOLD;
  const isRaiseHand = Boolean(participant.raiseHandRating);
  const shouldFlipVideo = type === 'video' && participant.isSelf;

  const status = useMemo(() => {
    if (isSelf) {
      return lang('ThisIsYou');
    }

    if (isMutedByMe) {
      return lang('VoipGroupMutedForMe');
    }

    if (isRaiseHand) {
      return lang('WantsToSpeak');
    }

    if (isMuted || !isSpeaking) {
      return lang('Listening');
    }

    if (participant.volume && participant.volume !== GROUP_CALL_DEFAULT_VOLUME) {
      return lang('SpeakingWithVolume', { volume: formatGroupCallVolume(participant) });
    }

    return lang('Speaking');
  }, [isSelf, isMutedByMe, isRaiseHand, isMuted, isSpeaking, participant, lang]);

  const prevLayoutRef = useRef<VideoLayout>();
  if (!isRemoved) {
    prevLayoutRef.current = layout;
  }
  const {
    x: prevX, y: prevY, width: prevWidth, height: prevHeight,
  } = prevLayoutRef.current || {};

  const [currentX, currentY, currentWidth, currentHeight] = isRemoved
    ? [prevX, prevY, prevWidth, prevHeight] : [x, y, width, height];

  const [isHidden, setIsHidden] = useState(!noAnimate);

  const streams = getUserStreams(user?.id || chat!.id);
  const actualStream = type === 'video' ? streams?.video : streams?.presentation;
  const streamRef = useRef(actualStream);
  if (actualStream?.active && actualStream?.getVideoTracks()[0].enabled) {
    streamRef.current = actualStream;
  }
  const stream = streamRef.current;

  const handleInactive = useLastCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    // eslint-disable-next-line no-null/no-null
    video.srcObject = null;
  });

  useEffect(() => {
    stream?.addEventListener('inactive', handleInactive);
    return () => {
      stream?.removeEventListener('inactive', handleInactive);
    };
  }, [handleInactive, stream]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !stream) return undefined;

    const reportAspectRatio = () => {
      if (!video.videoWidth || !video.videoHeight) return;
      onAspectRatioChange({ id: participant.id, type }, video.videoWidth / video.videoHeight);
    };

    reportAspectRatio();
    // Fires when the intrinsic video size changes, including the first decoded frame
    video.addEventListener('resize', reportAspectRatio);
    return () => {
      video.removeEventListener('resize', reportAspectRatio);
    };
  }, [onAspectRatioChange, participant.id, stream, type]);

  useEffect(() => {
    setIsHidden(false);
  }, []);

  // TEMP DEBUG
  useEffect(() => {
    debugCallCount('tileMount');
    return () => {
      debugCallCount('tileUnmount');
    };
  }, []);

  const [isLoading, setIsLoading] = useState(true);

  const handleCanPlay = useLastCallback(() => {
    setIsLoading(false);
  });

  // When video stream is removed, the video element starts showing empty black screen.
  // To avoid that, we hide the video element and show the fallback frame instead, which is constantly updated
  // every VIDEO_FALLBACK_UPDATE_INTERVAL milliseconds.
  useInterval(() => {
    if (!stream?.active) return;
    const video = videoRef.current!;
    const canvas = videoFallbackRef.current!;

    requestMutation(() => {
      // Setting a size allocates the canvas again, even when it is the same size
      if (canvas.width !== video.videoWidth) canvas.width = video.videoWidth;
      if (canvas.height !== video.videoHeight) canvas.height = video.videoHeight;
      canvas.getContext('2d')!.drawImage(video, 0, 0, canvas.width, canvas.height);
    });
  }, VIDEO_FALLBACK_UPDATE_INTERVAL);

  useEffect(() => {
    const video = videoRef.current;
    const thumbnail = thumbnailRef.current;
    if (!video || !thumbnail || !stream) return undefined;

    const ctx = thumbnail.getContext('2d', { alpha: false });
    if (!ctx) return undefined;

    let isDrawing = true;
    let intervalId: number | undefined;
    requestMutation(() => {
      if (!isDrawing) return;
      thumbnail.width = 16;
      thumbnail.height = 16;
      ctx.filter = 'blur(2px)';

      const draw = () => {
        if (!isDrawing) return false;
        if (!stream.active) {
          return false;
        }
        ctx.drawImage(video, 0, 0, video.videoWidth, video.videoHeight, 0, 0, thumbnail.width, thumbnail.height);
        if (!IS_CANVAS_FILTER_SUPPORTED) {
          fastBlur(ctx, 0, 0, thumbnail.width, thumbnail.height, BLUR_RADIUS, BLUR_ITERATIONS);
        }
        return true;
      };

      // The blurred backdrop only shows beside the video, so it follows the video a few times a second.
      // Copying a frame from every video on every screen refresh loads the graphics hardware for nothing.
      draw();
      intervalId = window.setInterval(() => {
        requestMutation(draw);
      }, THUMBNAIL_UPDATE_INTERVAL);
    });

    return () => {
      isDrawing = false;
      window.clearInterval(intervalId);
    };
  }, [stream]);

  const ref = useRef<HTMLDivElement>();
  const menuRef = useRef<HTMLDivElement>();

  const {
    isContextMenuOpen,
    contextMenuAnchor,
    handleContextMenu,
    handleContextMenuClose,
    handleContextMenuHide,
  } = useContextMenuHandlers(ref, isSelf);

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

  const handleClickPin = useCallback(() => {
    onTogglePin({
      id: user?.id || chat!.id,
      type,
    });
  }, [chat, onTogglePin, type, user?.id]);

  const handleClickChat = useLastCallback(() => {
    onOpenChat(participant.id);
  });

  const handleClickMagnify = useLastCallback(() => {
    onMagnify({ id: participant.id, type }, ref.current!);
  });

  return (
    <div
      className={buildClassName(
        styles.wrapper,
        (isHidden || isRemoved) && styles.hidden,
        noAnimate && styles.noAnimate,
        className,
        width < COMPACT_MAX_WIDTH && styles.compact,
      )}
      style={`--x: ${currentX}px; --y: ${currentY}px; --width: ${currentWidth}px; --height: ${currentHeight}px;`}
      ref={ref}
      onContextMenu={handleContextMenu}
      onDoubleClick={canPin ? handleClickPin : undefined}
    >
      <div
        className={buildClassName(
          styles.root,
          isSpeaking && styles.speaking,
        )}
      >
        {isLoading && (
          <Skeleton className={buildClassName(styles.video, styles.loader)} animation="wave" />
        )}
        {stream && (
          <video
            className={buildClassName(styles.video, shouldFlipVideo && styles.flipped)}
            muted
            autoPlay
            playsInline
            srcObject={stream}
            ref={videoRef}
            onCanPlay={handleCanPlay}
          />
        )}
        <canvas
          className={buildClassName(styles.videoFallback, shouldFlipVideo && styles.flipped)}
          ref={videoFallbackRef}
        />
        <div className={styles.thumbnailWrapper}>
          <canvas
            className={buildClassName(styles.thumbnail, shouldFlipVideo && styles.flipped)}
            ref={thumbnailRef}
          />
        </div>
        <div className={styles.buttons}>
          {canChat && (
            <Button
              round
              size="smaller"
              ripple
              color="translucent"
              className={styles.button}
              ariaLabel={lang('SendMessage')}
              onClick={handleClickChat}
              iconName="message"
            />
          )}
          {canMagnify && (
            <Button
              round
              size="smaller"
              ripple
              color="translucent"
              className={styles.button}
              ariaLabel={lang('MediaZoomIn')}
              onClick={handleClickMagnify}
              iconName="zoom-in"
            />
          )}
          {canPin && (
            <Button
              round
              size="smaller"
              ripple
              color="translucent"
              className={styles.button}
              ariaLabel={lang(isPinned ? 'GroupCallContextUnpinCamera' : 'GroupCallContextPinCamera')}
              onClick={handleClickPin}
              iconName={isPinned ? 'unpin' : 'pin'}
            />
          )}
        </div>
        <div className={styles.bottomPanel}>
          <div className={styles.info}>
            <FullNameTitle peer={user || chat!} className={styles.name} />
            <div className={styles.status}>{status}</div>
          </div>
          <OutlinedMicrophoneIcon participant={participant} className={styles.icon} noColor />
        </div>
      </div>

      <GroupCallParticipantMenu
        participant={participant}
        isDropdownOpen={isContextMenuOpen}
        anchor={contextMenuAnchor}
        getTriggerElement={getTriggerElement}
        getRootElement={getRootElement}
        getMenuElement={getMenuElement}
        getLayout={getLayout}
        onClose={handleContextMenuClose}
        onCloseAnimationEnd={handleContextMenuHide}
        menuRef={menuRef}
      />
    </div>
  );
};

export default memo(withGlobal<OwnProps>(
  (global, { participant }): Complete<StateProps> => {
    return {
      user: participant.isUser ? selectUser(global, participant.id) : undefined,
      chat: !participant.isUser ? selectChat(global, participant.id) : undefined,
    };
  },
)(GroupCallParticipantVideo));
