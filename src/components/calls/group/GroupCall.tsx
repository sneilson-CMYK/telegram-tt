import '../../../global/actions/calls';

import {
  memo, useCallback, useEffect, useMemo, useRef, useState,
} from '../../../lib/teact/teact';
import { getActions, getGlobal, withGlobal } from '../../../global';

import type { GlobalState } from '../../../global/types';
import type {
  GroupCallConnectionState, GroupCallParticipant as TypeGroupCallParticipant,
} from '../../../lib/vibecalls';
import type { IconName } from '../../../types/icons';
import type { RegularLangKey } from '../../../types/language';
import type { CallPanelPlace, CallTileSize } from './helpers/callLayoutPrefs';
import type { GalleryAutoScrollMode } from './hooks/useGalleryAutoScroll';
import type {
  VideoGalleryMode, VideoLayout, VideoParticipant,
} from './hooks/useGroupCallVideoLayout';
import { MAIN_THREAD_ID } from '../../../api/types';

import { IS_SCREENSHARE_SUPPORTED, setGroupCallMediaPreferences, THRESHOLD } from '../../../lib/vibecalls';
import {
  selectChat,
  selectCurrentMessageList,
  selectIsMediaViewerOpen,
  selectIsRightColumnShown,
  selectIsStoryViewerOpen,
  selectTabState,
} from '../../../global/selectors';
import {
  selectCanInviteToGroupCall,
  selectGroupCall,
  selectGroupCallParticipant,
  selectIsAdminInGroupCall,
  selectIsGroupCallActive,
} from '../../../global/selectors/calls';
import { selectThreadReadState } from '../../../global/selectors/threads';
import { IS_DOCUMENT_PICTURE_IN_PICTURE_SUPPORTED } from '../../../util/browser/windowEnvironment';
import buildClassName from '../../../util/buildClassName';
import { compact } from '../../../util/iteratees';
import { playNotifySound } from '../../../util/notifications';
import renderText from '../../common/helpers/renderText';
import { getCallLayoutPrefs, updateCallLayoutPrefs } from './helpers/callLayoutPrefs';
import { markGroupCallActive } from './helpers/callPageGuard';
import { loadCallPins, saveCallPins } from './helpers/callPins';
import { setIsCallPoppedOut } from './helpers/callPopOut';
import {
  canAutoRejoin, checkIsCallRejoining, clearCallRejoining, markCallRejoining,
} from './helpers/callRejoin';
import { openOwnWindow, type OwnWindow } from './helpers/ownWindow';

import { useShallowSelector } from '../../../hooks/data/useSelector';
import useInterval from '../../../hooks/schedulers/useInterval';
import useAppLayout from '../../../hooks/useAppLayout';
import useDocumentPictureInPicture from '../../../hooks/useDocumentPictureInPicture';
import useEffectWithPrevDeps from '../../../hooks/useEffectWithPrevDeps';
import useFlag from '../../../hooks/useFlag';
import { useIntersectionObserver, useIsIntersecting } from '../../../hooks/useIntersectionObserver';
import useLang from '../../../hooks/useLang';
import useLastCallback from '../../../hooks/useLastCallback';
import usePreviousDeprecated from '../../../hooks/usePreviousDeprecated';
import useThrottledCallback from '../../../hooks/useThrottledCallback';
import { useFullscreenStatus } from '../../../hooks/window/useFullscreen';
import useGalleryAutoScroll from './hooks/useGalleryAutoScroll';
import useGroupCallMicrophone from './hooks/useGroupCallMicrophone';
import useGroupCallVideoLayout, { buildVideoKey, isSameVideo } from './hooks/useGroupCallVideoLayout';

import Icon from '../../common/icons/Icon';
import Button from '../../ui/Button';
import DropdownMenu from '../../ui/DropdownMenu';
import FloatingActionButton from '../../ui/FloatingActionButton';
import MenuItem from '../../ui/MenuItem';
import MenuSeparator from '../../ui/MenuSeparator';
import Modal from '../../ui/Modal';
import Portal from '../../ui/Portal';
import Spinner from '../../ui/Spinner';
import ConferenceInviteModal from './ConferenceInviteModal';
import GroupCallChatConversation from './GroupCallChatConversation';
import GroupCallChatToast from './GroupCallChatToast';
import GroupCallDeviceOptions from './GroupCallDeviceOptions';
import GroupCallFloatingWindow from './GroupCallFloatingWindow';
import GroupCallMagnifiedVideo from './GroupCallMagnifiedVideo';
import GroupCallParticipantList from './GroupCallParticipantList';
import GroupCallParticipantVideo from './GroupCallParticipantVideo';
import GroupCallRoomChat from './GroupCallRoomChat';
import GroupCallStalledCameras from './GroupCallStalledCameras';
import MicrophoneButton from './MicrophoneButton';

import styles from './GroupCall.module.scss';

const INTERSECTION_THROTTLE = 200;
// Stands for the call's own chat where a participant's chat is named by the participant's ID
const ROOM_CHAT_ID = 'room';
const ASPECT_RATIO_TOLERANCE = 0.03;
// The speaker view keeps showing a speaker for at least this long after they stop talking
const SPEAKER_HOLD_DURATION = 2000;
// How large the floating windows are until they are resized
// The window of the participants, which also shows the chat with one of them
const PARTICIPANTS_WINDOW_WIDTH = 360;
const PARTICIPANTS_WINDOW_HEIGHT = 480;
const PARTICIPANTS_WINDOW_MIN_WIDTH = 260;
const PARTICIPANTS_WINDOW_MIN_HEIGHT = 240;
const GALLERY_WINDOW_WIDTH = 520;
const GALLERY_WINDOW_HEIGHT = 340;
// The participants and the chat start one above the other
const PANEL_WINDOW_MAX_HEIGHT_SHARE = 0.49;
// How long a new direct message shows at the bottom of the call window
const CHAT_TOAST_DURATION = 6000;
// How long a camera pinned by its owner's message stays after the conversation goes quiet and out of sight
const CHAT_CAMERA_PIN_HOLD = 30000;
// The call's own always-on-top window, until it is resized
const POP_OUT_WINDOW_OPTIONS = { width: 960, height: 600 };
const POP_OUT_SIZE_SAVE_THROTTLE = 500;
// How far apart the ordinary windows of several calls open
const DETACHED_WINDOW_OFFSET = 32;
// A connection that stays reconnecting this long is taken as lost, and the call is joined again
const RECONNECT_TIMEOUT = 15000;
// Long enough to read why the call goes away for a moment
const AUTO_REJOIN_DELAY = 1500;
// With the recent speakers first, the gallery is put in order again at most this often
const SPEAKER_ORDER_UPDATE_INTERVAL = 3000;
// Keeps the participants with no rank after the ranked ones
const UNRANKED = Number.MAX_SAFE_INTEGER;
const TILE_SIZES: CallTileSize[] = ['small', 'medium', 'large'];
const TILE_SCALES: Record<CallTileSize, number> = { small: 0.65, medium: 1, large: 1.5 };
const AUTO_SCROLL_MODES: GalleryAutoScrollMode[] = ['off', 'slow', 'fast', 'pages'];
const TILE_SIZE_LABELS = {
  small: 'GroupCallTileSmall', medium: 'GroupCallTileMedium', large: 'GroupCallTileLarge',
} as const;
const AUTO_SCROLL_LABELS = {
  off: 'GroupCallAutoScrollOff', slow: 'GroupCallAutoScrollSlow', fast: 'GroupCallAutoScrollFast',
  pages: 'GroupCallAutoScrollPages',
} as const;

export type OwnProps = {
  groupCallId: string;
};

type StateProps = {
  // The main page shows this call's window, see `shownGroupCallId`
  isShownInPage: boolean;
  // The main page shows the window of another joined call
  isOtherCallShownInPage: boolean;
  connectionState: GroupCallConnectionState;
  title?: string;
  meParticipant?: TypeGroupCallParticipant;
  participantsCount?: number;
  isAdmin: boolean;
  participants: Record<string, TypeGroupCallParticipant>;
  canInvite: boolean;
  // The media viewer or the story viewer, which come in front of the call window
  isViewerOpen: boolean;
  // Changes when the main window shows another chat or opens a profile
  mainViewKey: string;
  // What joining the call again takes
  accessHash?: string;
  inviteHash?: string;
  chatId?: string;
  // The latest message of the call's own chat
  lastRoomMessageId?: number;
  isLastRoomMessageOwn: boolean;
  // An encrypted call with no chat behind it
  isConference?: boolean;
  e2eEmoji?: string;
};

// How many calls are in ordinary windows of their own
let detachedWindowsCount = 0;

const GroupCall = ({
  groupCallId,
  isShownInPage,
  isOtherCallShownInPage,
  connectionState,
  participantsCount = 0,
  title,
  meParticipant,
  isAdmin,
  participants,
  canInvite,
  isViewerOpen,
  mainViewKey,
  accessHash,
  inviteHash,
  chatId,
  lastRoomMessageId,
  isLastRoomMessageOwn,
  isConference,
  e2eEmoji,
}: OwnProps & StateProps) => {
  const {
    toggleGroupCallVideo,
    toggleGroupCallPresentation,
    leaveGroupCall,
    toggleGroupCallPanel,
    connectToGroupCall,
    showNotification,
    playGroupCallSound,
    createGroupCallInviteLink,
    openChatWithInfo,
  } = getActions();

  const lang = useLang();
  const containerRef = useRef<HTMLDivElement>();

  const primaryVideoContainerRef = useRef<HTMLDivElement>();
  const gridVideoContainerRef = useRef<HTMLDivElement>();
  const secondaryVideoContainerRef = useRef<HTMLDivElement>();

  const panelScrollTriggerRef = useRef<HTMLDivElement>();
  const panelRef = useRef<HTMLDivElement>();

  const [isLeaving, setIsLeaving] = useState(false);
  // A reload would drop the call, see `markGroupCallActive`
  useEffect(() => markGroupCallActive(groupCallId), [groupCallId]);

  // The call can move to an always-on-top window of its own, which stays in sight over other apps. It opens at the size
  // it was last left at. The browser has one such window: another call that asks for it takes it from this one.
  const {
    pictureInPictureWindow, requestPictureInPicture, closePictureInPicture,
  } = useDocumentPictureInPicture(`groupCall${groupCallId}`, getCallLayoutPrefs().popOutSize || POP_OUT_WINDOW_OPTIONS);
  // The call can also move to an ordinary window of the system, which goes anywhere on the screen or to another screen
  // and is not kept on top: `detachedWindowRef` from the moment it opens, `detachedWindow` once it has the app's styles.
  const detachedWindowRef = useRef<OwnWindow>();
  const [detachedWindow, setDetachedWindow] = useState<OwnWindow>();
  const callWindow = pictureInPictureWindow || detachedWindow?.window;
  const isPoppedOut = Boolean(callWindow);
  const isOpen = (isShownInPage || isPoppedOut) && !isLeaving;

  // The ordinary window is also put back where it was
  const saveCallWindowRect = useLastCallback((popOutWindow: Window, isOnTop: boolean) => {
    if (popOutWindow.closed || !popOutWindow.innerWidth || !popOutWindow.innerHeight) return;

    const size = { width: popOutWindow.innerWidth, height: popOutWindow.innerHeight };
    updateCallLayoutPrefs(isOnTop
      ? { popOutSize: size }
      : { detachedRect: { x: popOutWindow.screenX, y: popOutWindow.screenY, ...size } });
  });
  const saveCallWindowRectThrottled = useThrottledCallback(
    saveCallWindowRect, [saveCallWindowRect], POP_OUT_SIZE_SAVE_THROTTLE,
  );

  useEffect(() => {
    if (!callWindow) return undefined;

    const isOnTop = callWindow === pictureInPictureWindow;
    const handleResize = () => saveCallWindowRectThrottled(callWindow, isOnTop);
    // Where the window was moved to is known as it closes
    const handlePageHide = () => saveCallWindowRect(callWindow, isOnTop);
    callWindow.addEventListener('resize', handleResize);
    callWindow.addEventListener('pagehide', handlePageHide);
    return () => {
      callWindow.removeEventListener('resize', handleResize);
      callWindow.removeEventListener('pagehide', handlePageHide);
    };
  }, [callWindow, pictureInPictureWindow, saveCallWindowRect, saveCallWindowRectThrottled]);

  const closeCallWindow = useLastCallback(() => {
    closePictureInPicture();
    const ownWindow = detachedWindowRef.current;
    if (!ownWindow) return;

    saveCallWindowRect(ownWindow.window, false);
    ownWindow.close();
  });

  // The main window's call bar shows the call's controls while the call is in its own window
  useEffect(() => {
    setIsCallPoppedOut(groupCallId, isPoppedOut);
  }, [groupCallId, isPoppedOut]);
  useEffect(() => () => {
    setIsCallPoppedOut(groupCallId, false);
    detachedWindowRef.current?.close();
  }, [groupCallId]);

  const { observe } = useIntersectionObserver({
    rootRef: panelRef,
    throttleMs: INTERSECTION_THROTTLE,
    isDisabled: !isOpen,
  });

  const hasScrolled = !useIsIntersecting(panelScrollTriggerRef, isOpen ? observe : undefined);

  const { isMobile, isLandscape } = useAppLayout();

  // The call opens expanded, with the videos, the toolbar and the panels, unless it was last collapsed
  const [isFullscreen, openFullscreen, closeFullscreen] = useFlag(
    !isMobile && getCallLayoutPrefs().isExpanded !== false,
  );
  const [isSidebarOpen, openSidebar, closeSidebar] = useFlag(getCallLayoutPrefs().isSidebarOpen ?? true);
  const [isSpeakerView, enableSpeakerView, disableSpeakerView] = useFlag(getCallLayoutPrefs().isSpeakerView);
  const [isSelfVideoHidden, setIsSelfVideoHidden] = useState(() => Boolean(getCallLayoutPrefs().isSelfVideoHidden));
  const [shouldSortBySpeakers, setShouldSortBySpeakers] = useState(
    () => Boolean(getCallLayoutPrefs().shouldSortBySpeakers),
  );
  const [isToastSoundOn, setIsToastSoundOn] = useState(() => !getCallLayoutPrefs().isToastSoundOff);
  const isLandscapeLayout = Boolean(isFullscreen && isLandscape);
  // The videos, the toolbar and the panels, also while no camera is on
  const isVideoLayout = isLandscapeLayout;
  const isAppFullscreen = useFullscreenStatus();

  useEffect(() => {
    if (!isMobile) updateCallLayoutPrefs({ isExpanded: isFullscreen });
  }, [isFullscreen, isMobile]);

  // The gallery keeps the order in which the videos first came, so that nothing moves when a camera stalls or starts
  // again. With the recent speakers first, those who spoke last lead.
  const videoOrderRef = useRef(new Map<string, number>());
  const [speakerOrder, setSpeakerOrder] = useState<string[]>([]);

  const firstPresentation = useMemo(() => {
    return Object.values(participants).find(({ presentation }) => presentation);
  }, [participants]);
  const currentVideoParticipants = useMemo(() => {
    const videos: VideoParticipant[] = Object.values(participants)
      .filter(({ video, presentation }) => video || presentation)
      .flatMap(({
        id, isSelf, isVideoJoined, isVideoActive, video, presentation,
      }) => compact([
        // Someone else's camera gets a tile once it shows pictures. Many participants are listed as broadcasting
        // while their app sends nothing, and their tiles would stay empty. A camera that stops showing pictures
        // (`isVideoStalled`) is no longer active either.
        video && (isSelf ? !isSelfVideoHidden : (isVideoJoined && isVideoActive)) ? {
          id,
          type: 'video' as const,
        } : undefined,
        presentation ? {
          id,
          type: 'screen' as const,
        } : undefined,
      ]));

    const order = videoOrderRef.current;
    videos.forEach(({ id, type }) => {
      const key = buildVideoKey(id, type);
      if (!order.has(key)) order.set(key, order.size);
    });
    const speakerRanks = shouldSortBySpeakers ? new Map(speakerOrder.map((id, i) => [id, i])) : undefined;

    return videos.sort((a, b) => (
      (speakerRanks ? (speakerRanks.get(a.id) ?? UNRANKED) - (speakerRanks.get(b.id) ?? UNRANKED) : 0)
      || order.get(buildVideoKey(a.id, a.type))! - order.get(buildVideoKey(b.id, b.type))!
    ));
  }, [participants, isSelfVideoHidden, shouldSortBySpeakers, speakerOrder]);
  // Participants update on every amplitude change. Keeping the same list until a video is added or removed
  // spares the layout from being recalculated each time.
  const videoParticipantsRef = useRef<VideoParticipant[]>(currentVideoParticipants);
  if (
    videoParticipantsRef.current.length !== currentVideoParticipants.length
    || videoParticipantsRef.current.some((video, i) => !isSameVideo(video, currentVideoParticipants[i]))
  ) {
    videoParticipantsRef.current = currentVideoParticipants;
  }
  const videoParticipants = videoParticipantsRef.current;
  const hasVideoParticipants = videoParticipants.length > 0;
  // Joining the IDs keeps the list stable while participants update on every amplitude change
  const stalledCameraIdsKey = Object.values(participants).filter(({
    video, isSelf, isVideoJoined, isVideoStalled,
  }) => video && !isSelf && isVideoJoined && isVideoStalled).map(({ id }) => id).join(',');
  const stalledCameraIds = useMemo(() => (stalledCameraIdsKey ? stalledCameraIdsKey.split(',') : []), [
    stalledCameraIdsKey,
  ]);
  const stalledCamerasCount = stalledCameraIds.length;
  // The server's count runs behind in a busy call, and it never is less than the participants that are listed
  const shownParticipantsCount = Math.max(participantsCount, Object.keys(participants).length);

  const groupCallTitle = title || lang(isConference ? 'ActionConferenceCall' : 'VoipGroupVoiceChat');
  const membersString = lang('Participants', {
    count: lang.number(shownParticipantsCount),
  }, { pluralValue: shownParticipantsCount });

  const [isEndCallModalOpen, openEndCallModal, closeEndCallModal] = useFlag();
  const [isInviteModalOpen, openInviteModal, closeInviteModal] = useFlag();
  const [shouldEndGroupCall, setShouldEndGroupCall] = useState(false);

  const hasVideo = meParticipant?.hasVideoStream;
  const hasPresentation = meParticipant?.hasPresentationStream;
  const hasAudioStream = meParticipant?.hasAudioStream;
  const isConnecting = connectionState !== 'connected';
  const hasRequestedToSpeak = Boolean(meParticipant?.raiseHandRating);
  const canRequestToSpeak = !meParticipant?.canSelfUnmute && !hasAudioStream;

  // The toolbar's microphone works like the round one of the compact layout
  const {
    shouldRaiseHand,
    isRequestingToSpeak,
    handleMouseDown: handleMicrophoneMouseDown,
    handleMouseUp: handleMicrophoneMouseUp,
  } = useGroupCallMicrophone({
    groupCallId,
    noAudioStream: !hasAudioStream,
    canSelfUnmute: meParticipant?.canSelfUnmute,
    isMuted: meParticipant?.isMuted,
  });

  // Here rather than in a microphone button: one is always on screen, sometimes two
  const prevShouldRaiseHand = usePreviousDeprecated(shouldRaiseHand);
  useEffect(() => {
    if (prevShouldRaiseHand && !shouldRaiseHand) {
      playGroupCallSound({ sound: 'allowTalk' });
    }
  }, [prevShouldRaiseHand, shouldRaiseHand]);

  useEffect(() => {
    if (connectionState === 'connected') {
      playGroupCallSound({ sound: 'join', groupCallId });
    } else if (connectionState === 'reconnecting') {
      playGroupCallSound({ sound: 'connecting', groupCallId });
    }
  }, [connectionState, groupCallId]);

  // A lost connection is joined again: when it has failed, or has been reconnecting for too long. The call window
  // stays as it is meanwhile. A window that does open anew tells from `checkIsCallRejoining` that it is a rejoin.
  const [isConnectionLost, setIsConnectionLost] = useState(false);
  const [isRejoining, setIsRejoining] = useState(() => checkIsCallRejoining(groupCallId));
  const [canRejoinByItself, setCanRejoinByItself] = useState(true);

  // The connection still shows as failed for a moment after it is asked to be joined again
  const isRejoinPendingRef = useRef(false);

  const rejoin = useLastCallback((isAuto?: boolean) => {
    markCallRejoining(groupCallId, Boolean(isAuto));
    isRejoinPendingRef.current = true;
    // The window may stay as it is, and then nothing else takes the notice and its timer away
    setIsConnectionLost(false);
    setIsRejoining(true);
    leaveGroupCall({
      groupCallId,
      rejoin: accessHash ? { id: groupCallId, accessHash, inviteHash } : { chatId, inviteHash },
    });
  });

  const handleRejoin = useLastCallback(() => {
    rejoin();
  });

  useEffect(() => {
    if (connectionState === 'connected') {
      setIsConnectionLost(false);
      setCanRejoinByItself(true);
      if (isRejoining) {
        clearCallRejoining(groupCallId);
        setIsRejoining(false);
      }
      return undefined;
    }

    if (connectionState === 'failed') {
      if (!isRejoinPendingRef.current) setIsConnectionLost(true);
      return undefined;
    }

    isRejoinPendingRef.current = false;

    // A rejoin that does not get through is given up on like a reconnection
    if (connectionState !== 'reconnecting' && !(connectionState === 'connecting' && isRejoining)) return undefined;

    const timeout = window.setTimeout(() => setIsConnectionLost(true), RECONNECT_TIMEOUT);
    return () => {
      window.clearTimeout(timeout);
    };
  }, [connectionState, groupCallId, isRejoining]);

  // Only a few times in a row by itself, after that it waits for the Rejoin button
  useEffect(() => {
    if (!isConnectionLost) return undefined;

    if (!canAutoRejoin(groupCallId)) {
      // The rejoins by themselves are over, so the notice asks for the Rejoin button
      setCanRejoinByItself(false);
      setIsRejoining(false);
      clearCallRejoining(groupCallId);
      return undefined;
    }

    const timeout = window.setTimeout(() => rejoin(true), AUTO_REJOIN_DELAY);
    return () => {
      window.clearTimeout(timeout);
    };
  }, [groupCallId, isConnectionLost, rejoin]);

  const handleToggleFullscreen = useLastCallback(() => {
    if (!containerRef.current || isMobile) return;

    if (isFullscreen) {
      closeFullscreen();
      setMagnifiedVideo(undefined);
    } else {
      openFullscreen();
    }
  });

  const handleToggleSidebar = useLastCallback(() => {
    if (isSidebarOpen) {
      closeSidebar();
    } else {
      openSidebar();
    }
  });

  const handleToggleGroupCallPanel = useLastCallback(() => {
    toggleGroupCallPanel({ groupCallId });
  });

  // A conference call invites people by themselves, with its link among the choices
  const handleInviteMember = useLastCallback(() => {
    if (isConference) {
      openInviteModal();
    } else {
      createGroupCallInviteLink({ groupCallId });
    }
  });

  const handleClickVideo = useLastCallback(() => {
    toggleGroupCallVideo({ groupCallId });
  });

  const handleToggleView = useLastCallback(() => {
    if (isSpeakerView) {
      disableSpeakerView();
    } else {
      enableSpeakerView();
    }
  });

  // The devices picked in the video options, for the microphone the call takes as it connects
  useEffect(() => {
    const {
      microphoneId, cameraId, speakerId, isNoiseSuppressionOff,
    } = getCallLayoutPrefs();
    setGroupCallMediaPreferences({
      microphoneId, cameraId, speakerId, isNoiseSuppressionOff,
    });
  }, []);

  useEffect(() => {
    connectToGroupCall({ groupCallId });
  }, [connectToGroupCall, groupCallId]);

  const leave = useLastCallback((shouldDiscard: boolean) => {
    if (isLeaving) return;

    playGroupCallSound({ sound: 'leave', groupCallId });
    setShouldEndGroupCall(shouldDiscard);
    setIsLeaving(true);

    // The window of its own has no closing animation to wait for, and neither has a call that the main page does not
    // show
    if (isPoppedOut || !isShownInPage) {
      closeCallWindow();
      leaveGroupCall({ groupCallId, shouldDiscard });
    }
  });

  const handleLeaveGroupCall = useLastCallback(() => {
    leave(false);
  });

  // Admins can end the call for everyone, which is asked about first
  const handleEndGroupCall = useLastCallback(() => {
    closeEndCallModal();
    leave(true);
  });

  const handleTogglePopOut = useLastCallback(() => {
    if (pictureInPictureWindow) {
      closePictureInPicture();
      return;
    }

    // The window must be asked for right away, within the click
    requestPictureInPicture();
    closeCallWindow();
    if (!isFullscreen) openFullscreen();
  });

  // Opens the call's ordinary window of the system. A window that the browser blocks gives `false`.
  const openDetachedWindow = useLastCallback(() => {
    const { detachedRect } = getCallLayoutPrefs();
    const { width, height } = detachedRect || POP_OUT_WINDOW_OPTIONS;
    // Each further window opens a little down and to the right of where the last one was left
    const offset = detachedWindowsCount * DETACHED_WINDOW_OFFSET;
    // The window must be asked for right away, within the click
    const newWindow = openOwnWindow(
      groupCallTitle,
      detachedRect && detachedRect.x + offset,
      detachedRect && detachedRect.y + offset,
      width,
      height,
      undefined,
      () => {
        detachedWindowsCount--;
        if (detachedWindowRef.current === newWindow) detachedWindowRef.current = undefined;
        setDetachedWindow((current) => (current === newWindow ? undefined : current));
      },
    );
    if (!newWindow) return false;

    detachedWindowsCount++;
    closePictureInPicture();
    detachedWindowRef.current = newWindow;
    newWindow.ready.then(() => {
      if (detachedWindowRef.current === newWindow) setDetachedWindow(newWindow);
    }, newWindow.close);
    if (!isFullscreen) openFullscreen();
    return true;
  });

  const handleToggleDetach = useLastCallback(() => {
    if (detachedWindowRef.current) {
      closeCallWindow();
      return;
    }

    if (!openDetachedWindow()) showNotification({ message: { key: 'GroupCallDetachBlocked' } });
  });

  // A call opens in a window of its own when it is joined, unless that is turned off, and so does a call that is
  // joined while the main page shows another one. The browser allows the window shortly after the click that joined
  // the call. Otherwise the call takes the main page. A call that is joined again by itself has no click, and stays
  // where it is: in the main page or in its bar.
  useEffect(() => {
    if (checkIsCallRejoining(groupCallId)) return;

    const shouldDetach = isShownInPage
      ? getCallLayoutPrefs().shouldOpenDetached ?? true
      : getGlobal().groupCalls.activeGroupCallIds.length > 1;
    if (shouldDetach && !isMobile && navigator.userActivation?.isActive && openDetachedWindow()) return;

    if (!isShownInPage) toggleGroupCallPanel({ groupCallId, force: false });
    // eslint-disable-next-line react-hooks-static-deps/exhaustive-deps
  }, []);

  useEffect(() => {
    if (detachedWindow) detachedWindow.window.document.title = groupCallTitle;
  }, [detachedWindow, groupCallTitle]);

  // While the call is in its own window, the main window shows the call's bar at the top. Clicking that bar brings the
  // call back to the main page, and so does closing the window. Another call shown in the main page leaves it there.
  const popOutStateRef = useRef<'none' | 'opening' | 'out'>('none');
  useEffect(() => {
    const state = popOutStateRef.current;
    if (isPoppedOut) {
      // The main page's window of the call is collapsed, if the main page shows the call
      if (state === 'none') {
        popOutStateRef.current = isShownInPage ? 'opening' : 'out';
        if (isShownInPage) toggleGroupCallPanel({ groupCallId, force: true });
      } else if (state === 'opening' && !isShownInPage) {
        popOutStateRef.current = 'out';
      } else if (state === 'out' && isShownInPage) {
        closeCallWindow();
      }
      return;
    }

    if (state === 'none') return;
    popOutStateRef.current = 'none';
    // Its window was closed: it comes back to the main page, unless that shows another call, and then it has its bar
    if (!isLeaving && !isShownInPage && !isOtherCallShownInPage) toggleGroupCallPanel({ groupCallId, force: false });
  }, [groupCallId, isPoppedOut, isShownInPage, isOtherCallShownInPage, isLeaving, closeCallWindow]);

  const handleCloseAnimationEnd = useLastCallback(() => {
    if (!isLeaving) return;

    leaveGroupCall({
      groupCallId,
      shouldDiscard: shouldEndGroupCall,
    });
  });

  const handleToggleGroupCallPresentation = useLastCallback(() => {
    toggleGroupCallPresentation({ groupCallId });
  });

  const canPinVideo = videoParticipants.length > 1 && !isMobile;

  const canMagnifyVideo = isLandscapeLayout && videoParticipants.length > 1;
  // The participant whose chat takes the place of the participants list, or `ROOM_CHAT_ID` for the call's own chat
  const [chatPeerId, setChatPeerId] = useState<string | undefined>();

  // The participants and the gallery of videos each sit in their place or float as a window of their own
  const [participantsPlace, setParticipantsPlace] = useState<CallPanelPlace>(
    () => getCallLayoutPrefs().participantsPlace || 'docked',
  );
  const [galleryPlace, setGalleryPlace] = useState<CallPanelPlace>(
    () => getCallLayoutPrefs().galleryPlace || 'docked',
  );
  const [isParticipantsWindowOpen, openParticipantsWindow, closeParticipantsWindow] = useFlag(
    getCallLayoutPrefs().isParticipantsWindowOpen ?? true,
  );
  // Every call starts with its gallery shown
  const [isGalleryShown, showGallery, hideGallery] = useFlag(true);

  useEffect(() => {
    updateCallLayoutPrefs({
      participantsPlace, galleryPlace, isParticipantsWindowOpen, isSidebarOpen,
    });
  }, [participantsPlace, galleryPlace, isParticipantsWindowOpen, isSidebarOpen]);

  // The windows only float over the videos
  const isParticipantsFloating = isVideoLayout && participantsPlace === 'floating';
  const isGalleryFloating = isVideoLayout && galleryPlace === 'floating';
  // A floating window dragged out of the browser window goes on in a window of its own
  const [galleryWindow, setGalleryWindow] = useState<Window>();
  const galleryMode: VideoGalleryMode = !isGalleryShown ? 'hidden' : isGalleryFloating ? 'floating' : 'docked';

  // The side panel shows the participants unless they float. The chat with one of them takes their place there.
  const isSidePanelShown = isSidebarOpen && !isParticipantsFloating;
  const isChatShown = isVideoLayout && !isParticipantsFloating && Boolean(chatPeerId);
  // Whether each is in sight, wherever it is
  const isParticipantsShown = isParticipantsFloating ? isParticipantsWindowOpen : isSidePanelShown;
  const isChatPanelShown = isVideoLayout && isParticipantsShown && Boolean(chatPeerId);

  // The messages of the call's own chat that came while it was out of sight
  const isRoomChatShown = isChatPanelShown && chatPeerId === ROOM_CHAT_ID;
  const [roomChatUnreadCount, setRoomChatUnreadCount] = useState(0);
  const countRoomMessage = useLastCallback((prevLastRoomMessageId?: number) => {
    if (isRoomChatShown) {
      setRoomChatUnreadCount(0);
      return;
    }

    const isNew = lastRoomMessageId !== undefined && lastRoomMessageId !== prevLastRoomMessageId;
    if (isNew && !isLastRoomMessageOwn) setRoomChatUnreadCount(roomChatUnreadCount + 1);
  });
  useEffectWithPrevDeps(([prevLastRoomMessageId]) => {
    countRoomMessage(prevLastRoomMessageId);
  }, [lastRoomMessageId, isRoomChatShown, countRoomMessage]);

  // Joining the IDs keeps the list stable while participants update on every amplitude change
  const chatParticipants = Object.values(participants).filter(({ isUser, isSelf }) => isUser && !isSelf);
  const chatPeerIdsKey = chatParticipants.map(({ id }) => id).join(',');
  const chatPeerIds = useMemo(() => (chatPeerIdsKey ? chatPeerIdsKey.split(',') : []), [chatPeerIdsKey]);
  const chatCameraPeerIdsKey = chatParticipants.filter(({ video }) => video).map(({ id }) => id).join(',');
  const chatCameraPeerIds = useMemo(() => {
    return new Set(chatCameraPeerIdsKey ? chatCameraPeerIdsKey.split(',') : []);
  }, [chatCameraPeerIdsKey]);
  const selectUnreadCounts = useCallback((global: GlobalState) => {
    const counts: Record<string, number> = {};
    chatPeerIds.forEach((id) => {
      counts[id] = selectThreadReadState(global, id, MAIN_THREAD_ID)?.unreadCount || 0;
    });
    return counts;
  }, [chatPeerIds]);
  const chatUnreadCounts = useShallowSelector(selectUnreadCounts);
  const chatUnreadTotal = useMemo(() => {
    return Object.values(chatUnreadCounts).reduce((total, count) => total + count, 0);
  }, [chatUnreadCounts]);

  // The videos wanted on the stage. A pinned video whose tile is gone (a camera that stalls, restarts or is turned
  // off) stays wanted, takes no room meanwhile and comes back to the stage with its tile. Kept for a reload or a rejoin
  // of the same call.
  const [pinnedVideos, setPinnedVideos] = useState<VideoParticipant[]>(() => loadCallPins(groupCallId));
  // Cameras pinned for a message, with when their conversation was last active. They are not kept.
  const [chatPinTimes, setChatPinTimes] = useState<Record<string, number>>({});
  useEffect(() => {
    saveCallPins(groupCallId, pinnedVideos.filter(({ id, type }) => type !== 'video' || !chatPinTimes[id]));
  }, [groupCallId, pinnedVideos, chatPinTimes]);
  const presentPinnedVideos = useMemo(() => {
    return pinnedVideos.filter((pinned) => videoParticipants.some((video) => isSameVideo(pinned, video)));
  }, [pinnedVideos, videoParticipants]);
  const pinnedVideoKeys = useMemo(() => {
    return new Set(pinnedVideos.map(({ id, type }) => buildVideoKey(id, type)));
  }, [pinnedVideos]);
  const pinnedCameraIds = useMemo(() => {
    return new Set(pinnedVideos.filter(({ type }) => type === 'video').map(({ id }) => id));
  }, [pinnedVideos]);
  // A camera with a tile can also be pinned from the participants and the chat, and a pinned one unpinned
  const pinnableCameraIds = useMemo(() => {
    const cameraIds = canPinVideo ? videoParticipants.filter(({ type }) => type === 'video').map(({ id }) => id) : [];
    return new Set([...cameraIds, ...pinnedCameraIds]);
  }, [canPinVideo, videoParticipants, pinnedCameraIds]);
  // In the speaker view the stage follows whoever talks, unless videos are pinned
  const [speakerId, setSpeakerId] = useState<string | undefined>();
  const speakerSwitchTimeRef = useRef(0);
  const speakingCameraIdsKey = videoParticipants
    .filter(({ id, type }) => type === 'video' && checkIsSpeaking(participants[id]))
    .map(({ id }) => id)
    .join(',');

  // When each participant with a camera last started to speak, for the gallery with the recent speakers first
  const lastSpeakTimesRef = useRef(new Map<string, number>());
  useEffect(() => {
    if (!speakingCameraIdsKey) return;

    const now = Date.now();
    speakingCameraIdsKey.split(',').forEach((id) => {
      lastSpeakTimesRef.current.set(id, now);
    });
  }, [speakingCameraIdsKey]);

  const updateSpeakerOrder = useLastCallback(() => {
    const order = Array.from(lastSpeakTimesRef.current.entries())
      .sort(([, a], [, b]) => b - a)
      .map(([id]) => id);
    setSpeakerOrder((current) => (current.join(',') === order.join(',') ? current : order));
  });
  useInterval(updateSpeakerOrder, shouldSortBySpeakers && isOpen ? SPEAKER_ORDER_UPDATE_INTERVAL : undefined);

  // Picks the camera for the stage. Returns the time left to wait when the current speaker cannot be replaced yet.
  const updateSpeaker = useLastCallback(() => {
    const cameraIds = videoParticipants.filter(({ type }) => type === 'video').map(({ id }) => id);
    // One's own camera only takes the stage when nobody else has one
    const otherCameraIds = cameraIds.filter((id) => !participants[id]?.isSelf);
    const speakingId = otherCameraIds.find((id) => id !== speakerId && checkIsSpeaking(participants[id]));
    const switchSpeaker = (id?: string) => {
      speakerSwitchTimeRef.current = Date.now();
      setSpeakerId(id);
    };

    if (speakerId === undefined || !cameraIds.includes(speakerId)) {
      switchSpeaker(speakingId ?? otherCameraIds[0] ?? cameraIds[0]);
      return undefined;
    }

    if (!speakingId || checkIsSpeaking(participants[speakerId])) return undefined;

    const timeLeft = SPEAKER_HOLD_DURATION - (Date.now() - speakerSwitchTimeRef.current);
    if (timeLeft > 0) return timeLeft;

    switchSpeaker(speakingId);
    return undefined;
  });

  useEffect(() => {
    if (!isSpeakerView) return undefined;

    const timeLeft = updateSpeaker();
    if (timeLeft === undefined) return undefined;

    const timeout = window.setTimeout(updateSpeaker, timeLeft);
    return () => {
      window.clearTimeout(timeout);
    };
  }, [isSpeakerView, updateSpeaker, videoParticipants, speakingCameraIdsKey, speakerId]);

  const stageVideos = useMemo<VideoParticipant[]>(() => {
    if (presentPinnedVideos.length || !isSpeakerView || !speakerId) return presentPinnedVideos;

    return [{ id: speakerId, type: 'video' }];
  }, [presentPinnedVideos, isSpeakerView, speakerId]);

  const [magnifiedVideo, setMagnifiedVideo] = useState<VideoParticipant | undefined>();
  const [magnifiedVideoOriginStyle, setMagnifiedVideoOriginStyle] = useState<string | undefined>();
  const [videoAspectRatios, setVideoAspectRatios] = useState<Record<string, number>>({});
  const [galleryHeight, setGalleryHeight] = useState<number | undefined>(() => getCallLayoutPrefs().galleryHeight);
  const [tileSize, setTileSize] = useState<CallTileSize>(() => getCallLayoutPrefs().tileSize || 'medium');
  const [autoScrollMode, setAutoScrollMode] = useState<GalleryAutoScrollMode>(
    () => getCallLayoutPrefs().autoScroll || 'off',
  );
  const [isDataSaver, setIsDataSaver] = useState(() => Boolean(getCallLayoutPrefs().isDataSaver));
  const [shouldPinChatCameras, setShouldPinChatCameras] = useState(
    () => getCallLayoutPrefs().shouldPinChatCameras ?? true,
  );
  const [shouldOpenDetached, setShouldOpenDetached] = useState(
    () => getCallLayoutPrefs().shouldOpenDetached ?? true,
  );

  // The divider's place is saved when it is let go, see `handleSplitterPointerDown`
  useEffect(() => {
    updateCallLayoutPrefs({
      isSpeakerView,
      tileSize,
      autoScroll: autoScrollMode,
      isDataSaver,
      shouldSortBySpeakers,
      isSelfVideoHidden,
      isToastSoundOff: !isToastSoundOn,
      shouldPinChatCameras,
      shouldOpenDetached,
    });
  }, [
    isSpeakerView, tileSize, autoScrollMode, isDataSaver, shouldSortBySpeakers, isSelfVideoHidden, isToastSoundOn,
    shouldPinChatCameras, shouldOpenDetached,
  ]);
  const {
    videoLayout,
    panelOffset,
    regions: videoRegions,
    handleGridScroll,
    handleGridWheel,
  } = useGroupCallVideoLayout({
    groupCallId,
    isHidden: !isOpen,
    primaryContainerRef: primaryVideoContainerRef,
    gridContainerRef: gridVideoContainerRef,
    secondaryContainerRef: secondaryVideoContainerRef,
    videoParticipants,
    isLandscapeLayout,
    pinnedVideos: stageVideos,
    magnifiedVideo,
    videoAspectRatios,
    galleryHeight,
    galleryMode,
    gridWindow: galleryWindow,
    tileScale: TILE_SCALES[tileSize],
    isDataSaver,
  });

  // The gallery moves by itself while nobody touches it, except under a magnified video, which hides it
  useGalleryAutoScroll(
    gridVideoContainerRef,
    !isOpen || !isVideoLayout || !isGalleryShown || Boolean(magnifiedVideo),
    autoScrollMode,
    // The gallery is a new element in the call's own window, and moves into a window of its own when dragged out
    galleryWindow || callWindow,
  );

  // Mouse, pen or touch. The moves are followed in the document the call window is in, which may be a pop-out window.
  const handleSplitterPointerDown = useLastCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const container = primaryVideoContainerRef.current;
    if (!container || e.button !== 0) return;

    e.preventDefault();

    const { ownerDocument } = container;
    let lastHeight: number | undefined;

    const handlePointerMove = (moveEvent: PointerEvent) => {
      lastHeight = Math.max(0, Math.round(container.getBoundingClientRect().bottom - moveEvent.clientY));
      setGalleryHeight(lastHeight);
    };

    const handlePointerUp = () => {
      ownerDocument.removeEventListener('pointermove', handlePointerMove);
      ownerDocument.removeEventListener('pointerup', handlePointerUp);
      ownerDocument.removeEventListener('pointercancel', handlePointerUp);
      if (lastHeight !== undefined) updateCallLayoutPrefs({ galleryHeight: lastHeight });
    };

    ownerDocument.addEventListener('pointermove', handlePointerMove);
    ownerDocument.addEventListener('pointerup', handlePointerUp);
    ownerDocument.addEventListener('pointercancel', handlePointerUp);
  });

  const handleSplitterReset = useLastCallback(() => {
    setGalleryHeight(undefined);
    updateCallLayoutPrefs({ galleryHeight: undefined });
  });

  const handleOpenChat = useLastCallback((peerId: string) => {
    setChatPeerId(peerId);
    if (isParticipantsFloating) {
      openParticipantsWindow();
    } else {
      openSidebar();
    }
  });

  const handleCloseChat = useLastCallback(() => {
    setChatPeerId(undefined);
  });

  const handleOpenRoomChat = useLastCallback(() => {
    handleOpenChat(ROOM_CHAT_ID);
  });

  const handleToggleParticipantsPanel = useLastCallback(() => {
    if (isParticipantsFloating) {
      if (isParticipantsWindowOpen) {
        closeParticipantsWindow();
      } else {
        openParticipantsWindow();
      }
    } else if (isSidebarOpen) {
      closeSidebar();
    } else {
      openSidebar();
    }
  });

  // Something in the call window opened a profile or another chat in the main window. The call window makes way for it
  // and stays in reach as the bar at the top, where one click brings it back.
  const handleStepAside = useLastCallback(() => {
    toggleGroupCallPanel({ groupCallId, force: true });
  });

  // While the call window is open nothing else can change the main window, so a change there came from in here:
  // a profile, a mention or a link in the chat, or a forwarded message's origin
  const mainViewKeyRef = useRef(mainViewKey);
  useEffect(() => {
    const hasChanged = mainViewKeyRef.current !== mainViewKey;
    mainViewKeyRef.current = mainViewKey;
    if (isOpen && hasChanged) handleStepAside();
  }, [isOpen, mainViewKey, handleStepAside]);

  // A new direct message from a participant shows for a moment when its conversation is out of sight.
  // With `shouldPinChatCameras`, a sender with a camera on is also pinned, and one without a camera shows no notice.
  const [toastPeerId, setToastPeerId] = useState<string | undefined>();
  const prevChatUnreadCountsRef = useRef(chatUnreadCounts);
  const shownChatPeerId = isChatPanelShown ? chatPeerId : undefined;
  const checkNewDirectMessages = useLastCallback(() => {
    const prevCounts = prevChatUnreadCountsRef.current;
    prevChatUnreadCountsRef.current = chatUnreadCounts;
    if (!isOpen || !isVideoLayout) return;

    const senderIds = Object.keys(chatUnreadCounts).filter((id) => (
      (chatUnreadCounts[id] || 0) > (prevCounts[id] || 0)
    ));
    if (!senderIds.length) return;

    if (shouldPinChatCameras) {
      pinChatCameras(senderIds.filter((id) => chatCameraPeerIds.has(id)));
    }

    const toastId = senderIds.find((id) => (
      id !== shownChatPeerId && (!shouldPinChatCameras || chatCameraPeerIds.has(id))
    ));
    if (!toastId) return;

    setToastPeerId(toastId);
    // The app plays its own sound for a message that comes while it is not in front
    if (isToastSoundOn && document.hasFocus()) void playNotifySound();
  });
  useEffect(checkNewDirectMessages, [chatUnreadCounts, checkNewDirectMessages]);

  function pinChatCameras(peerIds: string[]) {
    const cameras = peerIds
      .map((id): VideoParticipant => ({ id, type: 'video' }))
      .filter((camera) => videoParticipants.some((video) => isSameVideo(video, camera)));
    if (!cameras.length) return;

    // A camera pinned by hand stays the user's, so only cameras pinned here are released later
    const newCameras = cameras.filter((camera) => !pinnedVideos.some((pinned) => isSameVideo(pinned, camera)));
    const now = Date.now();
    const updatedTimes = { ...chatPinTimes };
    cameras.forEach(({ id }) => {
      if (chatPinTimes[id] || newCameras.some((camera) => camera.id === id)) updatedTimes[id] = now;
    });

    if (newCameras.length) setPinnedVideos([...pinnedVideos, ...newCameras]);
    setChatPinTimes(updatedTimes);
  }

  // Leaving a conversation starts the wait before its camera is released
  useEffectWithPrevDeps(([prevShownChatPeerId]) => {
    if (!prevShownChatPeerId || prevShownChatPeerId === shownChatPeerId) return;

    setChatPinTimes((times) => (
      times[prevShownChatPeerId] ? { ...times, [prevShownChatPeerId]: Date.now() } : times
    ));
  }, [shownChatPeerId]);

  const releaseChatCameras = useLastCallback(() => {
    const now = Date.now();
    const releasedIds = Object.keys(chatPinTimes).filter((id) => (
      !pinnedVideos.some((pinned) => isSameVideo(pinned, { id, type: 'video' }))
      || (id !== shownChatPeerId && now - chatPinTimes[id] >= CHAT_CAMERA_PIN_HOLD)
    ));
    if (!releasedIds.length) return;

    setPinnedVideos(pinnedVideos.filter(({ id, type }) => type !== 'video' || !releasedIds.includes(id)));
    setChatPinTimes(Object.fromEntries(
      Object.entries(chatPinTimes).filter(([id]) => !releasedIds.includes(id)),
    ));
  });

  useEffect(() => {
    releaseChatCameras();

    const waitingTimes = Object.entries(chatPinTimes)
      .filter(([id]) => id !== shownChatPeerId)
      .map(([, time]) => time);
    if (!waitingTimes.length) return undefined;

    const delay = Math.max(0, Math.min(...waitingTimes) + CHAT_CAMERA_PIN_HOLD - Date.now());
    const timeout = window.setTimeout(releaseChatCameras, delay);
    return () => {
      window.clearTimeout(timeout);
    };
  }, [chatPinTimes, pinnedVideos, shownChatPeerId, releaseChatCameras]);

  useEffect(() => {
    if (!toastPeerId) return undefined;

    const timeout = window.setTimeout(() => setToastPeerId(undefined), CHAT_TOAST_DURATION);
    return () => {
      window.clearTimeout(timeout);
    };
  }, [toastPeerId]);

  const handleCloseToast = useLastCallback(() => {
    setToastPeerId(undefined);
  });

  const handleOpenToast = useLastCallback((peerId: string) => {
    setToastPeerId(undefined);
    handleOpenChat(peerId);
  });

  const handleToggleDataSaver = useLastCallback(() => {
    setIsDataSaver(!isDataSaver);
  });

  const handleTogglePinChatCameras = useLastCallback(() => {
    setShouldPinChatCameras(!shouldPinChatCameras);
  });

  const handleToggleSortBySpeakers = useLastCallback(() => {
    setShouldSortBySpeakers(!shouldSortBySpeakers);
  });

  const handleToggleSelfVideoHidden = useLastCallback(() => {
    setIsSelfVideoHidden(!isSelfVideoHidden);
  });

  const handleToggleToastSound = useLastCallback(() => {
    setIsToastSoundOn(!isToastSoundOn);
  });

  const handleToggleOpenDetached = useLastCallback(() => {
    setShouldOpenDetached(!shouldOpenDetached);
  });

  const handleUnpinAll = useLastCallback(() => {
    setPinnedVideos([]);
  });

  // Esc closes what is open inside the call window, such as the magnified video or a reply being written, which
  // handle it themselves. It never closes the call window itself.
  const handleEsc = useLastCallback(() => undefined);

  // The participant whose camera sends nothing is shown in the main window, which the call window makes way for
  const handleOpenStalledParticipant = useLastCallback((participantId: string) => {
    toggleGroupCallPanel({ groupCallId, force: true });
    openChatWithInfo({ id: participantId });
  });

  const VideoOptionsButton = useMemo(() => {
    return ({ onTrigger, isOpen: isMenuOpen }: { onTrigger: () => void; isOpen?: boolean }) => (
      <Button
        round
        size="tiny"
        color="translucent"
        className={buildClassName(styles.headerButton, isMenuOpen && 'active')}
        ariaLabel={lang('GroupCallVideoOptions')}
        iconName="settings"
        onClick={onTrigger}
      />
    );
  }, [lang]);

  // How much of the call window the side panel covers at the right. It is moved out of sight when closed.
  const getSidePanelWidth = useLastCallback(() => {
    const panel = panelRef.current;
    const container = containerRef.current;
    if (!panel || !container) return 0;

    return Math.max(0, container.getBoundingClientRect().right - panel.getBoundingClientRect().left);
  });

  // Takes what the side panel shows out of it, into a window of its own
  const handlePopOutPanel = useLastCallback(() => {
    setParticipantsPlace('floating');
    openParticipantsWindow();
  });

  const handleDockParticipants = useLastCallback(() => {
    setParticipantsPlace('docked');
    openSidebar();
  });

  const handlePopOutGallery = useLastCallback(() => {
    setGalleryPlace('floating');
  });

  const handleDockGallery = useLastCallback(() => {
    setGalleryPlace('docked');
  });

  const handleHideGallery = useLastCallback(() => {
    hideGallery();
    // The magnified video may be one of those that stop coming
    setMagnifiedVideo(undefined);
  });

  const handleToggleGallery = useLastCallback(() => {
    if (isGalleryShown) {
      handleHideGallery();
    } else {
      showGallery();
    }
  });

  const handleVideoAspectRatioChange = useLastCallback(({ id, type }: VideoParticipant, aspectRatio: number) => {
    const key = buildVideoKey(id, type);
    setVideoAspectRatios((current) => {
      const knownAspectRatio = current[key];
      // Simulcast layers differ slightly in shape. Ignoring that keeps layer switches from triggering a new layout.
      if (knownAspectRatio && Math.abs(aspectRatio / knownAspectRatio - 1) < ASPECT_RATIO_TOLERANCE) {
        return current;
      }

      return { ...current, [key]: aspectRatio };
    });
  });

  const handleTogglePinnedVideo = useLastCallback((video: VideoParticipant) => {
    const isPinned = pinnedVideos.some((pinned) => isSameVideo(pinned, video));
    if (isPinned) {
      setPinnedVideos(pinnedVideos.filter((pinned) => !isSameVideo(pinned, video)));
      return;
    }

    setPinnedVideos([...pinnedVideos, video]);
    if (!isFullscreen) {
      openFullscreen();
    }
  });

  const handleTogglePinnedCamera = useLastCallback((participantId: string) => {
    handleTogglePinnedVideo({ id: participantId, type: 'video' });
  });

  const handleOpenFirstPresentation = useLastCallback(() => {
    if (!firstPresentation) return;

    const video: VideoParticipant = { id: firstPresentation.id, type: 'screen' };
    if (pinnedVideos.some((pinned) => isSameVideo(pinned, video))) return;

    setPinnedVideos([...pinnedVideos, video]);
  });

  useEffect(handleOpenFirstPresentation, [handleOpenFirstPresentation, Boolean(firstPresentation)]);

  // A screen share that has ended is not waited for, unlike a camera: the next one is pinned by itself again
  useEffect(() => {
    const keptVideos = pinnedVideos.filter(({ id, type }) => (
      type !== 'screen' || !participants[id] || Boolean(participants[id].presentation)
    ));
    if (keptVideos.length !== pinnedVideos.length) setPinnedVideos(keptVideos);
  }, [pinnedVideos, participants]);

  const handleMagnifyVideo = useLastCallback((video: VideoParticipant, element: HTMLElement) => {
    const containerRect = primaryVideoContainerRef.current!.getBoundingClientRect();
    const rect = element.getBoundingClientRect();

    // The magnified video fits the container. Scaled down and shifted, its picture starts exactly over the tile.
    const pictureHeight = Math.min(containerRect.height, containerRect.width * rect.height / rect.width);
    const pictureWidth = pictureHeight * rect.width / rect.height;
    const scale = rect.height / pictureHeight;
    const x = rect.left - containerRect.left - scale * (containerRect.width - pictureWidth) / 2;
    const y = rect.top - containerRect.top - scale * (containerRect.height - pictureHeight) / 2;

    setMagnifiedVideoOriginStyle(`--origin-x: ${x}px; --origin-y: ${y}px; --origin-scale: ${scale};`);
    setMagnifiedVideo(video);
  });

  const handleCloseMagnifiedVideo = useLastCallback(() => {
    setMagnifiedVideo(undefined);
  });

  // A pinned video that is gone stays pinned, see `pinnedVideos`
  useEffect(() => {
    if (magnifiedVideo && !videoParticipants.some((video) => isSameVideo(magnifiedVideo, video))) {
      setMagnifiedVideo(undefined);
    }
  }, [magnifiedVideo, videoParticipants]);

  function renderVideos(checkIsShown: (layout: VideoLayout) => boolean | undefined) {
    return videoLayout.map((layout) => {
      const participant = participants[layout.participantId];
      const key = buildVideoKey(layout.participantId, layout.type);
      if (!participant || !checkIsShown(layout)) {
        return <div teactOrderKey={layout.orderKey} key={key} />;
      }

      return (
        <GroupCallParticipantVideo
          teactOrderKey={layout.orderKey}
          key={key}
          groupCallId={groupCallId}
          layout={layout}
          canPin={canPinVideo || pinnedVideoKeys.has(key)}
          canChat={isVideoLayout && Boolean(participant.isUser) && !participant.isSelf}
          canMagnify={canMagnifyVideo}
          isPinned={pinnedVideoKeys.has(key)}
          participant={participant}
          onTogglePin={handleTogglePinnedVideo}
          onOpenChat={handleOpenChat}
          onMagnify={handleMagnifyVideo}
          onAspectRatioChange={handleVideoAspectRatioChange}
        />
      );
    });
  }

  function renderChat() {
    if (chatPeerId === ROOM_CHAT_ID) {
      return <GroupCallRoomChat groupCallId={groupCallId} onBack={handleCloseChat} />;
    }

    return (
      <GroupCallChatConversation
        key={chatPeerId}
        groupCallId={groupCallId}
        peerId={chatPeerId!}
        canPinCamera={pinnableCameraIds.has(chatPeerId!)}
        isCameraPinned={pinnedCameraIds.has(chatPeerId!)}
        onBack={handleCloseChat}
        onStepAside={handleStepAside}
        onTogglePinCamera={handleTogglePinnedCamera}
      />
    );
  }

  function renderParticipantList(listPanelOffset: number) {
    return (
      <GroupCallParticipantList
        groupCallId={groupCallId}
        panelOffset={listPanelOffset}
        isLandscape={isVideoLayout}
        pinnableCameraIds={pinnableCameraIds}
        pinnedCameraIds={pinnedCameraIds}
        unreadCounts={chatUnreadCounts}
        roomChatUnreadCount={roomChatUnreadCount}
        onTogglePinCamera={handleTogglePinnedCamera}
        // The chats are part of the call window with videos
        onOpenChat={isVideoLayout ? handleOpenChat : undefined}
        onOpenRoomChat={isVideoLayout ? handleOpenRoomChat : undefined}
      />
    );
  }

  function renderToolbarButton({
    iconName, label, badge, badgeClassName, roomBadge, className, isDisabled, isLoading, onClick, onMouseDown,
    onMouseUp,
  }: {
    iconName: IconName;
    label: string;
    badge?: string;
    badgeClassName?: string;
    // The unread messages of the call's own chat, counted apart
    roomBadge?: string;
    className?: string;
    isDisabled?: boolean;
    // Shows a spinner over the icon
    isLoading?: boolean;
    onClick?: NoneToVoidFunction;
    onMouseDown?: NoneToVoidFunction;
    onMouseUp?: NoneToVoidFunction;
  }) {
    return (
      <Button
        color="translucent"
        iconName={iconName}
        iconAlignment="top"
        noForcedUpperCase
        className={buildClassName(styles.toolbarButton, className)}
        disabled={isDisabled}
        ariaLabel={label}
        onClick={onClick}
        onMouseDown={onMouseDown}
        onMouseUp={onMouseUp}
      >
        <span className={styles.toolbarLabel}>{label}</span>
        {badge !== undefined && (
          <span className={buildClassName(styles.toolbarBadge, badgeClassName)}>{badge}</span>
        )}
        {roomBadge !== undefined && (
          <span className={buildClassName(styles.toolbarBadge, styles.toolbarBadgeRoom)}>{roomBadge}</span>
        )}
        {isLoading && <Spinner className={styles.toolbarSpinner} color="white" />}
      </Button>
    );
  }

  // The emoji of the call's encryption key, which everyone in the call compares
  function renderE2eEmoji() {
    if (!e2eEmoji) return undefined;

    return (
      <span className={styles.e2eEmoji} title={lang('ConferenceCallEmojiHint')}>
        {renderText(e2eEmoji, ['emoji'])}
      </span>
    );
  }

  function renderOptionItem(labelKey: RegularLangKey, isChecked: boolean, onClick: NoneToVoidFunction) {
    return (
      <MenuItem
        icon={isChecked ? 'check' : undefined}
        customIcon={isChecked ? undefined : <span className={styles.menuIconSpace} />}
        onClick={onClick}
      >
        {lang(labelKey)}
      </MenuItem>
    );
  }

  function renderConnectionBanner() {
    const isLost = isConnectionLost || isRejoining;
    if (!isLost && connectionState !== 'reconnecting') return undefined;

    const isWaitingForRejoin = isConnectionLost && !isRejoining && !canRejoinByItself;

    return (
      <div className={buildClassName(styles.connectionBanner, isLost && styles.connectionBannerLost)} role="status">
        {isWaitingForRejoin ? (
          <Icon name="warning" className={styles.connectionBannerIcon} />
        ) : (
          <Spinner className={styles.connectionBannerSpinner} color="white" />
        )}
        <span>
          {lang(!isLost ? 'GroupCallReconnecting'
            : isWaitingForRejoin ? 'GroupCallConnectionLostTitle' : 'GroupCallConnectionLost')}
        </span>
        {isLost && (
          <Button
            size="tiny"
            pill
            fluid
            color="translucent"
            noForcedUpperCase
            className={styles.connectionBannerButton}
            onClick={handleRejoin}
          >
            {lang('GroupCallRejoin')}
          </Button>
        )}
      </div>
    );
  }

  function renderStalledCameras(isInToolbar?: boolean) {
    return (
      <GroupCallStalledCameras
        participantIds={stalledCameraIds}
        isMenuAbove={isInToolbar}
        onSelectParticipant={handleOpenStalledParticipant}
      />
    );
  }

  const rootClassName = buildClassName(
    styles.root,
    (isFullscreen || isMobile || isPoppedOut) && styles.fullscreen,
    isAppFullscreen && styles.appFullscreen,
    isLandscapeLayout && styles.landscape,
    !isLandscapeLayout && styles.portrait,
    !isSidePanelShown && isVideoLayout && styles.noSidebar,
    isChatShown && styles.withChat,
    isViewerOpen && styles.belowViewers,
    isPoppedOut && styles.poppedOut,
  );

  const content = (
    <>
      {renderConnectionBanner()}
      {isVideoLayout && (
        <div className={styles.videos}>
          <div className={styles.videosContent} ref={primaryVideoContainerRef}>
            <div className={styles.stageVideos} style={videoRegions.stageStyle} teactFastList>
              {renderVideos(checkIsStageVideo)}
            </div>
            <GroupCallFloatingWindow
              id="gallery"
              title={lang('GroupCallGallery')}
              isFloating={isGalleryFloating}
              isHidden={!isGalleryShown}
              dockedStyle={videoRegions.gridStyle}
              defaultWidth={GALLERY_WINDOW_WIDTH}
              defaultHeight={GALLERY_WINDOW_HEIGHT}
              defaultCorner="bottomLeft"
              className={isGalleryFloating ? styles.galleryWindow : undefined}
              ownWindowClassName={rootClassName}
              onDock={handleDockGallery}
              onClose={handleHideGallery}
              onOwnWindowChange={setGalleryWindow}
            >
              <div
                className={buildClassName(
                  styles.gridVideos,
                  'custom-scroll',
                  videoRegions.isGridScrollable && styles.gridVideosScrollable,
                )}
                ref={gridVideoContainerRef}
                teactFastList
                onScroll={handleGridScroll}
                onWheel={handleGridWheel}
              >
                {renderVideos(checkIsGridVideo)}
              </div>
            </GroupCallFloatingWindow>
            {!hasVideoParticipants ? (
              <div className={styles.videosHint}>{lang('GroupCallNoCameras')}</div>
            ) : !isGalleryShown && !stageVideos.length && (
              <div className={styles.videosHint}>{lang('GroupCallGalleryHidden')}</div>
            )}
            {videoRegions.splitterStyle && (
              <div
                className={styles.videosSplitter}
                style={videoRegions.splitterStyle}
                onPointerDown={handleSplitterPointerDown}
                onDoubleClick={handleSplitterReset}
              />
            )}
            <GroupCallMagnifiedVideo
              groupCallId={groupCallId}
              participant={magnifiedVideo && participants[magnifiedVideo.id]}
              type={magnifiedVideo?.type}
              originStyle={magnifiedVideoOriginStyle}
              onClose={handleCloseMagnifiedVideo}
            />
          </div>

          <div className={styles.toolbar}>
            <div className={buildClassName(styles.toolbarGroup, styles.toolbarGroupStart)}>
              {/* Its own window is always expanded */}
              {!isMobile && !isPoppedOut && (
                <Button
                  round
                  size="smaller"
                  color="translucent"
                  onClick={handleToggleFullscreen}
                  className={styles.headerButton}
                  ariaLabel={lang(isFullscreen ? 'AccExitFullscreen' : 'AccSwitchToFullscreen')}
                  iconName={isFullscreen ? 'smallscreen' : 'fullscreen'}
                />
              )}

              <h3 className={buildClassName(styles.title, styles.toolbarTitle)}>
                {groupCallTitle}
              </h3>
              {renderE2eEmoji()}

              {isDataSaver && (
                <span className={styles.headerBadge} title={lang('GroupCallDataSaver')}>
                  {lang('GroupCallDataSaverBadge')}
                </span>
              )}
              {/* Shown in the side panel's header while that is in sight */}
              {!isSidePanelShown && stalledCamerasCount > 0 && (
                <div className={styles.headerStalledCameras}>{renderStalledCameras(true)}</div>
              )}
            </div>
            <div className={buildClassName(styles.toolbarGroup, styles.toolbarGroupCenter)}>
              {shouldRaiseHand ? renderToolbarButton({
                iconName: hasRequestedToSpeak || isRequestingToSpeak ? 'hand-stop-filled' : 'hand-stop',
                label: lang(hasRequestedToSpeak ? 'GroupCallHandRaised' : 'GroupCallRaiseHand'),
                className: hasRequestedToSpeak ? styles.toolbarButtonRaised : undefined,
                isDisabled: isConnecting,
                isLoading: isConnecting,
                onMouseDown: handleMicrophoneMouseDown,
                onMouseUp: handleMicrophoneMouseUp,
              }) : renderToolbarButton({
                iconName: 'microphone',
                label: lang(hasAudioStream ? 'CallMuteAudio' : 'CallUnmuteAudio'),
                className: !hasAudioStream ? styles.toolbarButtonOff : undefined,
                isDisabled: isConnecting,
                isLoading: isConnecting,
                onMouseDown: handleMicrophoneMouseDown,
                onMouseUp: handleMicrophoneMouseUp,
              })}
              {renderToolbarButton({
                iconName: hasVideo ? 'video' : 'video-stop',
                label: lang(hasVideo ? 'CallStopVideo' : 'CallStartVideo'),
                className: !hasVideo ? styles.toolbarButtonOff : undefined,
                isDisabled: isConnecting,
                onClick: handleClickVideo,
              })}
              {renderToolbarButton({
                iconName: 'group',
                label: lang('GroupCallParticipants'),
                // Counts the unread private messages while there are any
                badge: lang.number(chatUnreadTotal || shownParticipantsCount),
                badgeClassName: chatUnreadTotal ? styles.toolbarBadgeUnread : undefined,
                roomBadge: roomChatUnreadCount ? lang.number(roomChatUnreadCount) : undefined,
                className: isParticipantsShown ? styles.toolbarButtonActive : undefined,
                onClick: handleToggleParticipantsPanel,
              })}
              {renderToolbarButton({
                iconName: isGalleryShown ? 'eye' : 'eye-crossed',
                label: lang('GroupCallGallery'),
                className: isGalleryShown ? styles.toolbarButtonActive : undefined,
                onClick: handleToggleGallery,
              })}
              {renderToolbarButton({
                iconName: shouldPinChatCameras ? 'pin' : 'unpin',
                label: lang('GroupCallPinChatCameras'),
                className: shouldPinChatCameras ? styles.toolbarButtonActive : undefined,
                onClick: handleTogglePinChatCameras,
              })}
              {renderToolbarButton({
                iconName: hasPresentation ? 'share-screen-stop' : 'share-screen',
                label: lang(hasPresentation ? 'GroupCallScreenShareStop' : 'VoipChatStartScreenCapture'),
                className: hasPresentation ? styles.toolbarButtonOff : styles.toolbarButtonShare,
                isDisabled: isConnecting || !IS_SCREENSHARE_SUPPORTED,
                onClick: handleToggleGroupCallPresentation,
              })}
            </div>
            <div className={buildClassName(styles.toolbarGroup, styles.toolbarGroupEnd)}>
              {pinnedVideos.length > 0 && (
                <Button
                  pill
                  fluid
                  size="tiny"
                  color="translucent"
                  noForcedUpperCase
                  className={buildClassName(styles.headerButton, styles.toolbarUnpinAll)}
                  onClick={handleUnpinAll}
                >
                  {lang('GroupCallUnpinAll')}
                </Button>
              )}
              {isGalleryShown && !isGalleryFloating && (
                <Button
                  round
                  size="tiny"
                  color="translucent"
                  className={styles.headerButton}
                  ariaLabel={lang('GroupCallPopOutGallery')}
                  iconName="open-in-new-tab"
                  onClick={handlePopOutGallery}
                />
              )}
              <Button
                pill
                fluid
                size="tiny"
                color="translucent"
                className={styles.headerButton}
                ariaLabel={lang(isSpeakerView ? 'GroupCallViewSpeaker' : 'GroupCallViewGallery')}
                onClick={handleToggleView}
              >
                {lang(isSpeakerView ? 'GroupCallViewSpeaker' : 'GroupCallViewGallery')}
              </Button>
              {!isMobile && (
                <Button
                  round
                  size="tiny"
                  color="translucent"
                  className={buildClassName(styles.headerButton, detachedWindow && 'active')}
                  ariaLabel={lang(detachedWindow ? 'GroupCallPopOutCallBack' : 'GroupCallDetach')}
                  iconName="open-in-new-tab"
                  onClick={handleToggleDetach}
                />
              )}
              {IS_DOCUMENT_PICTURE_IN_PICTURE_SUPPORTED && (
                <Button
                  round
                  size="tiny"
                  color="translucent"
                  className={buildClassName(styles.headerButton, pictureInPictureWindow && 'active')}
                  ariaLabel={lang(pictureInPictureWindow ? 'GroupCallPopOutCallBack' : 'GroupCallPopOutCall')}
                  iconName="pip"
                  onClick={handleTogglePopOut}
                />
              )}
              <DropdownMenu
                trigger={VideoOptionsButton}
                positionX="right"
                positionY="bottom"
                className={styles.optionsMenu}
              >
                <div className={styles.menuHeading}>{lang('GroupCallTileSize')}</div>
                {TILE_SIZES.map((size) => (
                  <MenuItem
                    key={size}
                    icon={tileSize === size ? 'check' : undefined}
                    customIcon={tileSize === size ? undefined : <span className={styles.menuIconSpace} />}
                    onClick={() => setTileSize(size)}
                  >
                    {lang(TILE_SIZE_LABELS[size])}
                  </MenuItem>
                ))}
                <MenuSeparator />
                <div className={styles.menuHeading}>{lang('GroupCallAutoScroll')}</div>
                {AUTO_SCROLL_MODES.map((mode) => (
                  <MenuItem
                    key={mode}
                    icon={autoScrollMode === mode ? 'check' : undefined}
                    customIcon={autoScrollMode === mode ? undefined : <span className={styles.menuIconSpace} />}
                    onClick={() => setAutoScrollMode(mode)}
                  >
                    {lang(AUTO_SCROLL_LABELS[mode])}
                  </MenuItem>
                ))}
                <MenuSeparator />
                {renderOptionItem('GroupCallSortBySpeakers', shouldSortBySpeakers, handleToggleSortBySpeakers)}
                {renderOptionItem('GroupCallDataSaver', isDataSaver, handleToggleDataSaver)}
                {renderOptionItem('GroupCallHideSelfVideo', isSelfVideoHidden, handleToggleSelfVideoHidden)}
                {renderOptionItem('GroupCallToastSound', isToastSoundOn, handleToggleToastSound)}
                {!isMobile && renderOptionItem('GroupCallAutoDetach', shouldOpenDetached, handleToggleOpenDetached)}
                {pinnedVideos.length > 0 && (
                  <MenuItem icon="unpin" onClick={handleUnpinAll}>{lang('GroupCallUnpinAll')}</MenuItem>
                )}
                <MenuSeparator />
                <GroupCallDeviceOptions />
                {isAdmin && (
                  <>
                    <MenuSeparator />
                    <MenuItem icon="phone-discard" destructive onClick={openEndCallModal}>
                      {lang('VoipGroupEndChat')}
                    </MenuItem>
                  </>
                )}
              </DropdownMenu>
              <Button
                fluid
                size="smaller"
                noForcedUpperCase
                className={styles.leaveButton}
                onClick={handleLeaveGroupCall}
              >
                {lang('VoipGroupLeave')}
              </Button>
            </div>
          </div>
        </div>
      )}

      <div className={styles.panelWrapper} ref={panelRef}>
        <div className={buildClassName(styles.panel, 'custom-scroll')}>
          <div className={styles.panelScrollTrigger} ref={panelScrollTriggerRef} />

          <div className={buildClassName(styles.panelHeader, hasScrolled && styles.scrolled)}>
            {!isVideoLayout && !isMobile && !isPoppedOut && (
              <Button
                round
                size="smaller"
                color="translucent"
                ripple={!isMobile}
                className={buildClassName(
                  styles.firstButton,
                  styles.headerButton,
                )}
                onClick={handleToggleFullscreen}
                ariaLabel={lang('AccSwitchToFullscreen')}
                iconName="fullscreen"
              />
            )}

            {isMobile && (
              <Button
                round
                size="smaller"
                color="translucent"
                onClick={handleToggleGroupCallPanel}
                className={buildClassName(styles.headerButton, styles.firstButton)}
                ariaLabel={lang('Close')}
                iconName="close"
              />
            )}

            {isVideoLayout && (
              <Button
                round
                size="smaller"
                ripple={!isMobile}
                className={buildClassName(
                  styles.firstButton,
                  styles.headerButton,
                )}
                color="translucent"
                onClick={handleToggleSidebar}
                ariaLabel={lang('AccDescrCollapsePanel')}
                iconName="sidebar"
              />
            )}

            <div className={styles.panelHeaderText}>
              <h3 className={styles.title}>
                {isVideoLayout ? membersString : groupCallTitle}
              </h3>
              {!isVideoLayout && (
                <span className={styles.subtitle}>
                  {membersString}
                  {renderE2eEmoji()}
                </span>
              )}
              {isVideoLayout && stalledCamerasCount > 0 && renderStalledCameras()}
            </div>

            {!isVideoLayout && canInvite && (
              <Button
                round
                size="smaller"
                ripple={!isMobile}
                className={buildClassName(
                  styles.lastButton,
                  styles.headerButton,
                )}
                color="translucent"
                onClick={handleInviteMember}
                ariaLabel={lang('VoipGroupInviteMember')}
                iconName="add-user"
              />
            )}

            {isVideoLayout && (
              <Button
                round
                size="tiny"
                color="translucent"
                className={buildClassName(styles.lastButton, styles.headerButton)}
                ariaLabel={lang('GroupCallPopOut')}
                iconName="open-in-new-tab"
                onClick={handlePopOutPanel}
              />
            )}

          </div>

          {isChatShown && renderChat()}

          <div
            className={buildClassName(
              styles.participants,
              (isChatShown || isParticipantsFloating) && styles.hidden,
            )}
          >
            {/* Stays here even when the list floats: the video layout keeps measuring this element */}
            <div
              className={styles.participantVideos}
              ref={secondaryVideoContainerRef}
              style={`height: ${panelOffset}px;`}
              teactFastList
            >
              {renderVideos(checkIsPanelVideo)}
            </div>
            {!isParticipantsFloating && renderParticipantList(panelOffset)}
          </div>
        </div>

        <FloatingActionButton
          key="add-participant"
          isShown={isVideoLayout && canInvite && !isChatShown}
          onClick={handleInviteMember}
          className={styles.addParticipantButton}
          ariaLabel={lang('VoipGroupInviteMember')}
          iconName="add-user-filled"
        />
      </div>

      {isParticipantsFloating && (
        <GroupCallFloatingWindow
          id="participants"
          title={membersString}
          isFloating
          isHidden={!isParticipantsWindowOpen}
          defaultWidth={PARTICIPANTS_WINDOW_WIDTH}
          defaultHeight={PARTICIPANTS_WINDOW_HEIGHT}
          defaultCorner="topRight"
          maxHeightShare={PANEL_WINDOW_MAX_HEIGHT_SHARE}
          getDefaultInsetRight={getSidePanelWidth}
          minWidth={PARTICIPANTS_WINDOW_MIN_WIDTH}
          minHeight={PARTICIPANTS_WINDOW_MIN_HEIGHT}
          headerActions={canInvite && (
            <Button
              round
              size="tiny"
              color="translucent"
              className={styles.headerButton}
              ariaLabel={lang('VoipGroupInviteMember')}
              iconName="add-user"
              onClick={handleInviteMember}
            />
          )}
          ownWindowClassName={rootClassName}
          onDock={handleDockParticipants}
          onClose={closeParticipantsWindow}
        >
          {chatPeerId ? (
            <div className={styles.windowBody}>
              {renderChat()}
            </div>
          ) : (
            <div className={buildClassName(styles.windowBody, styles.windowBodyScrollable, 'custom-scroll')}>
              <div className={styles.participants}>
                {renderParticipantList(0)}
              </div>
            </div>
          )}
        </GroupCallFloatingWindow>
      )}

      {toastPeerId && isVideoLayout && (
        <GroupCallChatToast
          key={toastPeerId}
          peerId={toastPeerId}
          onOpen={handleOpenToast}
          onClose={handleCloseToast}
        />
      )}

      {!isVideoLayout && (
        <div className={styles.actions}>
          <Button
            round
            size="default"
            ripple
            className={buildClassName(
              styles.actionButton,
              !hasAudioStream && styles.muted,
              canRequestToSpeak && styles.canRequestToSpeak,
            )}
            onClick={handleClickVideo}
            ariaLabel={lang(hasVideo ? 'CallStopVideo' : 'CallStartVideo')}
            disabled={isConnecting}
            iconName={!hasVideo ? 'video-stop' : 'video'}
          />

          <Button
            round
            size="default"
            ripple
            className={buildClassName(
              styles.actionButton,
              !hasAudioStream && styles.muted,
              canRequestToSpeak && styles.canRequestToSpeak,
            )}
            onClick={handleToggleGroupCallPresentation}
            ariaLabel={lang(hasPresentation ? 'GroupCallScreenShareStop' : 'VoipChatStartScreenCapture')}
            disabled={isConnecting || !IS_SCREENSHARE_SUPPORTED}
            iconName={!hasPresentation ? 'share-screen-stop' : 'share-screen'}
          />

          <MicrophoneButton groupCallId={groupCallId} className={styles.actionButton} />

          <Button
            round
            size="default"
            ripple
            className={buildClassName(
              styles.actionButton,
              !hasAudioStream && styles.muted,
              canRequestToSpeak && styles.canRequestToSpeak,
            )}
            ariaLabel={lang('Settings')}
            disabled
            iconName="settings-filled"
          />

          <Button
            round
            size="default"
            ripple
            className={buildClassName(
              styles.actionButton,
              styles.destructive,
            )}
            onClick={handleLeaveGroupCall}
            ariaLabel={lang('VoipGroupLeave')}
            iconName="close"
          />
        </div>
      )}

      <Modal
        isOpen={isEndCallModalOpen}
        onClose={closeEndCallModal}
        className="error"
        title={lang('VoipGroupEndAlertTitle')}
      >
        <p>{lang('VoipGroupEndAlertText')}</p>
        <div className="dialog-buttons">
          <Button isText className="confirm-dialog-button" onClick={handleEndGroupCall}>
            {lang('VoipGroupEnd')}
          </Button>
          <Button isText className="confirm-dialog-button" onClick={closeEndCallModal}>
            {lang('Cancel')}
          </Button>
        </div>
      </Modal>
      {isConference && (
        <ConferenceInviteModal groupCallId={groupCallId} isOpen={isInviteModalOpen} onClose={closeInviteModal} />
      )}
    </>
  );

  if (callWindow) {
    // The markup of an open Modal, so that the call looks the same in its own window
    return (
      <Portal pictureInPictureWindow={callWindow}>
        <div
          className={buildClassName('Modal', 'opacity-transition', 'fast', 'shown', 'open', rootClassName)}
          data-call-window
        >
          <div className="modal-container">
            <div className="modal-dialog" ref={containerRef}>
              <div className="modal-content custom-scroll">
                {content}
              </div>
            </div>
          </div>
        </div>
      </Portal>
    );
  }

  return (
    <Modal
      isOpen={isOpen}
      onClose={handleToggleGroupCallPanel}
      onEsc={handleEsc}
      className={rootClassName}
      dialogRef={containerRef}
      onCloseAnimationEnd={handleCloseAnimationEnd}
    >
      {content}
    </Modal>
  );
};

function checkIsSpeaking(participant?: TypeGroupCallParticipant) {
  return (participant?.amplitude || 0) > THRESHOLD;
}

function checkIsStageVideo(layout: VideoLayout) {
  return layout.isOnStage;
}

function checkIsGridVideo(layout: VideoLayout) {
  return !layout.isOnStage && !layout.isRemounted;
}

function checkIsPanelVideo(layout: VideoLayout) {
  return layout.isRemounted;
}

export default memo(withGlobal<OwnProps>(
  (global, { groupCallId }): Complete<StateProps> => {
    const {
      connectionState, title, participants, participantsCount, chatId, accessHash, inviteHash, messages, localJoinAsId,
      isConference, e2eEmoji,
    } = selectGroupCall(global, groupCallId) || {};
    const lastRoomMessage = messages?.[messages.length - 1];

    const chat = chatId ? selectChat(global, chatId) : undefined;
    const currentMessageList = selectCurrentMessageList(global);
    const { shownGroupCallId, isCallPanelVisible } = selectTabState(global);

    return {
      connectionState,
      title: title || chat?.title,
      participantsCount,
      meParticipant: selectGroupCallParticipant(global, groupCallId, global.currentUserId!),
      isShownInPage: shownGroupCallId === groupCallId && !isCallPanelVisible,
      isOtherCallShownInPage: Boolean(shownGroupCallId) && shownGroupCallId !== groupCallId && !isCallPanelVisible
        && selectIsGroupCallActive(global, shownGroupCallId),
      isAdmin: selectIsAdminInGroupCall(global, groupCallId),
      participants,
      canInvite: selectCanInviteToGroupCall(global, groupCallId),
      isViewerOpen: selectIsMediaViewerOpen(global) || selectIsStoryViewerOpen(global),
      mainViewKey: [
        currentMessageList?.chatId, currentMessageList?.threadId, currentMessageList?.type,
        selectIsRightColumnShown(global),
      ].join('_'),
      accessHash,
      inviteHash,
      chatId,
      lastRoomMessageId: lastRoomMessage?.id,
      isLastRoomMessageOwn: lastRoomMessage?.senderId === (localJoinAsId ?? global.currentUserId),
      isConference,
      e2eEmoji,
    };
  },
)(GroupCall));
