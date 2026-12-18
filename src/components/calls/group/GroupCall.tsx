import '../../../global/actions/calls';

import {
  memo, useCallback, useEffect, useMemo, useRef, useState,
} from '../../../lib/teact/teact';
import { getActions, withGlobal } from '../../../global';

import type { GlobalState } from '../../../global/types';
import type {
  GroupCallConnectionState, GroupCallParticipant as TypeGroupCallParticipant,
} from '../../../lib/vibecalls';
import type { IconName } from '../../../types/icons';
import type { CallPanelPlace, CallTileSize } from './helpers/callLayoutPrefs';
import type { GalleryAutoScrollMode } from './hooks/useGalleryAutoScroll';
import type {
  VideoGalleryMode, VideoLayout, VideoParticipant, VideoSplit,
} from './hooks/useGroupCallVideoLayout';
import { MAIN_THREAD_ID } from '../../../api/types';

import { getUserStreams, IS_SCREENSHARE_SUPPORTED, THRESHOLD } from '../../../lib/vibecalls';
import { debugCallCount, debugSetCallUiInfo } from '../../../lib/vibecalls/group/debugCallReport'; // TEMP DEBUG
import {
  selectChat,
  selectChatLastMessageId,
  selectCurrentMessageList,
  selectIsMediaViewerOpen,
  selectIsRightColumnShown,
  selectIsStoryViewerOpen,
  selectTabState,
} from '../../../global/selectors';
import {
  selectCanInviteToActiveGroupCall,
  selectGroupCall,
  selectGroupCallParticipant,
  selectIsAdminInActiveGroupCall,
} from '../../../global/selectors/calls';
import { selectThreadReadState } from '../../../global/selectors/threads';
import { IS_DOCUMENT_PICTURE_IN_PICTURE_SUPPORTED } from '../../../util/browser/windowEnvironment';
import buildClassName from '../../../util/buildClassName';
import { compact } from '../../../util/iteratees';
import { getCallLayoutPrefs, updateCallLayoutPrefs } from './helpers/callLayoutPrefs';

import { useShallowSelector } from '../../../hooks/data/useSelector';
import useAppLayout from '../../../hooks/useAppLayout';
import useDocumentPictureInPicture from '../../../hooks/useDocumentPictureInPicture';
import useEffectWithPrevDeps from '../../../hooks/useEffectWithPrevDeps';
import useFlag from '../../../hooks/useFlag';
import { useIntersectionObserver, useIsIntersecting } from '../../../hooks/useIntersectionObserver';
import useLang from '../../../hooks/useLang';
import useLastCallback from '../../../hooks/useLastCallback';
import { useFullscreenStatus } from '../../../hooks/window/useFullscreen';
import useGalleryAutoScroll from './hooks/useGalleryAutoScroll';
import useGroupCallVideoLayout, { buildVideoKey, isSameVideo } from './hooks/useGroupCallVideoLayout';

import Button from '../../ui/Button';
import Checkbox from '../../ui/Checkbox';
import DropdownMenu from '../../ui/DropdownMenu';
import FloatingActionButton from '../../ui/FloatingActionButton';
import MenuItem from '../../ui/MenuItem';
import MenuSeparator from '../../ui/MenuSeparator';
import Modal from '../../ui/Modal';
import Portal from '../../ui/Portal';
import TabList from '../../ui/TabList';
import GroupCallChat from './GroupCallChat';
import GroupCallChatToast from './GroupCallChatToast';
import GroupCallFloatingWindow from './GroupCallFloatingWindow';
import GroupCallMagnifiedVideo from './GroupCallMagnifiedVideo';
import GroupCallParticipantList from './GroupCallParticipantList';
import GroupCallParticipantVideo from './GroupCallParticipantVideo';
import GroupCallStalledCameras from './GroupCallStalledCameras';
import MicrophoneButton from './MicrophoneButton';

import styles from './GroupCall.module.scss';

const INTERSECTION_THROTTLE = 200;
const ASPECT_RATIO_TOLERANCE = 0.03;
const PARTICIPANTS_TAB_INDEX = 0;
const CHAT_TAB_INDEX = 1;
// The speaker view keeps showing a speaker for at least this long after they stop talking
const SPEAKER_HOLD_DURATION = 2000;
// How large the floating windows are until they are resized
const PARTICIPANTS_WINDOW_WIDTH = 280;
const PARTICIPANTS_WINDOW_HEIGHT = 420;
const CHAT_WINDOW_WIDTH = 360;
const CHAT_WINDOW_HEIGHT = 480;
const CHAT_WINDOW_MIN_WIDTH = 260;
const CHAT_WINDOW_MIN_HEIGHT = 240;
const GALLERY_WINDOW_WIDTH = 520;
const GALLERY_WINDOW_HEIGHT = 340;
// The participants and the chat start one above the other
const PANEL_WINDOW_MAX_HEIGHT_SHARE = 0.49;
// How long a new direct message shows at the bottom of the call window
const CHAT_TOAST_DURATION = 6000;
// How long a camera pinned by its owner's message stays after the conversation goes quiet and out of sight
const CHAT_CAMERA_PIN_HOLD = 30000;
// The call's own always-on-top window, until it is resized
const POP_OUT_WINDOW_OPTIONS: DocumentPictureInPictureOptions = { width: 960, height: 600 };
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
  isCallPanelVisible: boolean;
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
};

const GroupCall = ({
  groupCallId,
  isCallPanelVisible,
  connectionState,
  participantsCount = 0,
  title,
  meParticipant,
  isAdmin,
  participants,
  canInvite,
  isViewerOpen,
  mainViewKey,
}: OwnProps & StateProps) => {
  const {
    toggleGroupCallVideo,
    toggleGroupCallPresentation,
    toggleGroupCallMute,
    requestToSpeak,
    leaveGroupCall,
    toggleGroupCallPanel,
    connectToActiveGroupCall,
    playGroupCallSound,
    createGroupCallInviteLink,
  } = getActions();

  const lang = useLang();
  const containerRef = useRef<HTMLDivElement>();

  const primaryVideoContainerRef = useRef<HTMLDivElement>();
  const gridVideoContainerRef = useRef<HTMLDivElement>();
  const secondaryVideoContainerRef = useRef<HTMLDivElement>();

  const panelScrollTriggerRef = useRef<HTMLDivElement>();
  const panelRef = useRef<HTMLDivElement>();

  const [isLeaving, setIsLeaving] = useState(false);
  // The call can move to an always-on-top window of its own, which stays in sight over other apps
  const {
    pictureInPictureWindow, requestPictureInPicture, closePictureInPicture,
  } = useDocumentPictureInPicture('groupCall', POP_OUT_WINDOW_OPTIONS);
  const isPoppedOut = Boolean(pictureInPictureWindow);
  const isOpen = (!isCallPanelVisible || isPoppedOut) && !isLeaving;

  const { observe } = useIntersectionObserver({
    rootRef: panelRef,
    throttleMs: INTERSECTION_THROTTLE,
    isDisabled: !isOpen,
  });

  const hasScrolled = !useIsIntersecting(panelScrollTriggerRef, isOpen ? observe : undefined);

  const { isMobile, isLandscape } = useAppLayout();

  const [isFullscreen, openFullscreen, closeFullscreen] = useFlag();
  const [isSidebarOpen, openSidebar, closeSidebar] = useFlag(getCallLayoutPrefs().isSidebarOpen ?? true);
  const [isSpeakerView, enableSpeakerView, disableSpeakerView] = useFlag(getCallLayoutPrefs().isSpeakerView);
  // Cameras listed as on that bring no video can have no tiles
  const [shouldHideStalledCameras, setShouldHideStalledCameras] = useState(
    () => Boolean(getCallLayoutPrefs().shouldHideStalledCameras),
  );
  const isLandscapeLayout = Boolean(isFullscreen && isLandscape);
  const isAppFullscreen = useFullscreenStatus();

  const firstPresentation = useMemo(() => {
    return Object.values(participants).find(({ presentation }) => presentation);
  }, [participants]);
  const currentVideoParticipants = useMemo(() => {
    const videos: VideoParticipant[] = Object.values(participants)
      .filter(({ video, presentation }) => video || presentation)
      .flatMap(({
        id, isSelf, isVideoJoined, isVideoActive, isVideoStalled, video, presentation,
      }) => compact([
        // Someone else's camera gets a tile once data comes for it. Many participants are listed as broadcasting
        // while their app sends nothing, and their tiles would stay empty.
        video && (isSelf || (isVideoJoined && isVideoActive && !(shouldHideStalledCameras && isVideoStalled))) ? {
          id,
          type: 'video' as const,
        } : undefined,
        presentation ? {
          id,
          type: 'screen' as const,
        } : undefined,
      ]));

    return videos;
  }, [participants, shouldHideStalledCameras]);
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

  // TEMP DEBUG
  useEffect(() => {
    const list = Object.values(participants);
    debugSetCallUiInfo({
      participants: list.length,
      serverCount: participantsCount,
      camerasWaiting: list.filter(({
        video, isSelf, isVideoJoined, isVideoActive, isVideoStalled,
      }) => video && !isSelf && isVideoJoined && !isVideoActive && !isVideoStalled).length,
      camerasStalled: stalledCamerasCount,
      withVideo: list.filter(({ video }) => video).length,
      videoNotJoined: list.filter(({ video, isVideoJoined, isSelf }) => video && !isVideoJoined && !isSelf).length,
      videoPaused: list.filter(({ video }) => video?.isPaused).length,
      withPresentation: list.filter(({ presentation }) => presentation).length,
      tiles: videoParticipants.length,
      tilesWithoutStream: videoParticipants.filter(({ id, type }) => {
        const streams = getUserStreams(id);
        return !(type === 'video' ? streams?.video : streams?.presentation);
      }).map(({ id }) => id.slice(-4)),
    });
  }, [participants, videoParticipants, participantsCount, stalledCamerasCount]);

  const groupCallTitle = title || lang('VoipGroupVoiceChat');
  const membersString = lang('Participants', {
    count: lang.number(shownParticipantsCount),
  }, { pluralValue: shownParticipantsCount });

  const [isConfirmLeaveModalOpen, openConfirmLeaveModal, closeConfirmLeaveModal] = useFlag();
  const [isEndGroupCallModal, setIsEndGroupCallModal] = useState(false);
  const [shouldEndGroupCall, setShouldEndGroupCall] = useState(false);

  const hasVideo = meParticipant?.hasVideoStream;
  const hasPresentation = meParticipant?.hasPresentationStream;
  const hasAudioStream = meParticipant?.hasAudioStream;
  const isConnecting = connectionState !== 'connected';
  const canSelfUnmute = meParticipant?.canSelfUnmute;
  const canRequestToSpeak = !canSelfUnmute && !hasAudioStream;

  useEffect(() => {
    if (connectionState === 'connected') {
      playGroupCallSound({ sound: 'join' });
    } else if (connectionState === 'reconnecting') {
      playGroupCallSound({ sound: 'connecting' });
    }
  }, [connectionState]);

  const handleCloseConfirmLeaveModal = useLastCallback(() => {
    closeConfirmLeaveModal();
    setIsEndGroupCallModal(false);
  });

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
    toggleGroupCallPanel();
  });

  const handleInviteMember = useLastCallback(() => {
    createGroupCallInviteLink();
  });

  const handleClickVideo = useLastCallback(() => {
    toggleGroupCallVideo();
  });

  const handleToggleMute = useLastCallback(() => {
    if (canRequestToSpeak) {
      requestToSpeak();
      return;
    }

    toggleGroupCallMute();
  });

  const handleToggleView = useLastCallback(() => {
    if (isSpeakerView) {
      disableSpeakerView();
    } else {
      enableSpeakerView();
    }
  });

  useEffect(() => {
    connectToActiveGroupCall();
  }, [connectToActiveGroupCall, groupCallId]);

  const handleLeaveGroupCall = useLastCallback(() => {
    if (isAdmin && !isConfirmLeaveModalOpen) {
      openConfirmLeaveModal();
      return;
    }
    playGroupCallSound({ sound: 'leave' });
    setIsLeaving(true);
    closeConfirmLeaveModal();

    // The window of its own has no closing animation to wait for
    if (isPoppedOut) {
      closePictureInPicture();
      leaveGroupCall({ shouldDiscard: shouldEndGroupCall });
    }
  });

  const handleTogglePopOut = useLastCallback(() => {
    if (isPoppedOut) {
      closePictureInPicture();
      return;
    }

    // The window must be asked for right away, within the click
    requestPictureInPicture();
    if (!isFullscreen) openFullscreen();
  });

  // While the call is in its own window, the main window shows the call's bar at the top. Clicking that bar brings the
  // call back, and so does closing the window.
  const popOutStateRef = useRef<'none' | 'opening' | 'out'>('none');
  useEffect(() => {
    const state = popOutStateRef.current;
    if (isPoppedOut) {
      if (state === 'none') {
        popOutStateRef.current = 'opening';
        toggleGroupCallPanel({ force: true });
      } else if (state === 'opening' && isCallPanelVisible) {
        popOutStateRef.current = 'out';
      } else if (state === 'out' && !isCallPanelVisible) {
        closePictureInPicture();
      }
      return;
    }

    if (state === 'none') return;
    popOutStateRef.current = 'none';
    if (!isLeaving && isCallPanelVisible) toggleGroupCallPanel({ force: false });
  }, [isPoppedOut, isCallPanelVisible, isLeaving, closePictureInPicture]);

  const handleCloseAnimationEnd = useLastCallback(() => {
    if (!isLeaving) return;

    leaveGroupCall({
      shouldDiscard: shouldEndGroupCall,
    });
  });

  const handleToggleGroupCallPresentation = useLastCallback(() => {
    toggleGroupCallPresentation();
  });

  const canPinVideo = videoParticipants.length > 1 && !isMobile;
  const isLandscapeWithVideos = isLandscapeLayout && hasVideoParticipants;

  // TEMP DEBUG: how often the whole video area or the window is taken down and put back
  useEffect(() => {
    debugCallCount(isLandscapeWithVideos ? 'videoAreaShown' : 'videoAreaHidden');
  }, [isLandscapeWithVideos]);
  useEffect(() => {
    debugCallCount(isOpen ? 'windowOpened' : 'windowClosed');
  }, [isOpen]);
  useEffect(() => {
    debugCallCount('callWindowMount');
    return () => {
      debugCallCount('callWindowUnmount');
    };
  }, []);
  const canMagnifyVideo = isLandscapeLayout && videoParticipants.length > 1;
  const [activePanelTab, setActivePanelTab] = useState(PARTICIPANTS_TAB_INDEX);
  const [chatPeerId, setChatPeerId] = useState<string | undefined>();

  // The participants, the chat and the gallery of videos each sit in their place or float as a window of their own
  const [participantsPlace, setParticipantsPlace] = useState<CallPanelPlace>(
    () => getCallLayoutPrefs().participantsPlace || 'docked',
  );
  const [chatPlace, setChatPlace] = useState<CallPanelPlace>(() => getCallLayoutPrefs().chatPlace || 'docked');
  const [galleryPlace, setGalleryPlace] = useState<CallPanelPlace>(
    () => getCallLayoutPrefs().galleryPlace || 'docked',
  );
  const [isParticipantsWindowOpen, openParticipantsWindow, closeParticipantsWindow] = useFlag(
    getCallLayoutPrefs().isParticipantsWindowOpen ?? true,
  );
  const [isChatWindowOpen, openChatWindow, closeChatWindow] = useFlag(getCallLayoutPrefs().isChatWindowOpen);
  // Every call starts with its gallery shown
  const [isGalleryShown, showGallery, hideGallery] = useFlag(true);

  useEffect(() => {
    updateCallLayoutPrefs({
      participantsPlace, chatPlace, galleryPlace, isParticipantsWindowOpen, isChatWindowOpen, isSidebarOpen,
    });
  }, [participantsPlace, chatPlace, galleryPlace, isParticipantsWindowOpen, isChatWindowOpen, isSidebarOpen]);

  // The windows only float over the videos
  const isParticipantsFloating = isLandscapeWithVideos && participantsPlace === 'floating';
  const isChatFloating = isLandscapeWithVideos && chatPlace === 'floating';
  const isGalleryFloating = isLandscapeWithVideos && galleryPlace === 'floating';
  const galleryMode: VideoGalleryMode = !isGalleryShown ? 'hidden' : isGalleryFloating ? 'floating' : 'docked';

  // The side panel shows what has not left it
  const dockedTab = isParticipantsFloating
    ? (isChatFloating ? undefined : CHAT_TAB_INDEX)
    : (isChatFloating ? PARTICIPANTS_TAB_INDEX : activePanelTab);
  const hasPanelTabs = isLandscapeWithVideos && !isParticipantsFloating && !isChatFloating;
  const isSidePanelShown = isSidebarOpen && dockedTab !== undefined;
  const isChatShown = isLandscapeWithVideos && dockedTab === CHAT_TAB_INDEX;
  // Whether each is in sight, wherever it is
  const isParticipantsShown = isParticipantsFloating
    ? isParticipantsWindowOpen : (isSidePanelShown && dockedTab === PARTICIPANTS_TAB_INDEX);
  const isChatPanelShown = isChatFloating ? isChatWindowOpen : (isSidePanelShown && dockedTab === CHAT_TAB_INDEX);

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
  // Whether there is a conversation with each participant
  const selectPeersWithMessages = useCallback((global: GlobalState) => {
    const peersWithMessages: Record<string, boolean> = {};
    chatPeerIds.forEach((id) => {
      peersWithMessages[id] = Boolean(selectChatLastMessageId(global, id));
    });
    return peersWithMessages;
  }, [chatPeerIds]);
  const chatPeersWithMessages = useShallowSelector(selectPeersWithMessages);
  const chatUnreadTotal = useMemo(() => {
    return Object.values(chatUnreadCounts).reduce((total, count) => total + count, 0);
  }, [chatUnreadCounts]);

  const panelTabs = useMemo(() => [
    { title: lang('GroupMembers') },
    {
      title: (
        <span>
          {lang('GroupCallChat')}
          {Boolean(chatUnreadTotal) && <span className={styles.panelTabBadge}>{lang.number(chatUnreadTotal)}</span>}
        </span>
      ),
    },
  ], [lang, chatUnreadTotal]);
  const [pinnedVideos, setPinnedVideos] = useState<VideoParticipant[]>([]);
  const pinnedVideoKeys = useMemo(() => {
    return new Set(pinnedVideos.map(({ id, type }) => buildVideoKey(id, type)));
  }, [pinnedVideos]);
  // In the speaker view the stage follows whoever talks, unless videos are pinned
  const [speakerId, setSpeakerId] = useState<string | undefined>();
  const speakerSwitchTimeRef = useRef(0);
  const speakingCameraIdsKey = videoParticipants
    .filter(({ id, type }) => type === 'video' && checkIsSpeaking(participants[id]))
    .map(({ id }) => id)
    .join(',');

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
    if (pinnedVideos.length || !isSpeakerView || !speakerId) return pinnedVideos;

    return [{ id: speakerId, type: 'video' }];
  }, [pinnedVideos, isSpeakerView, speakerId]);

  const [magnifiedVideo, setMagnifiedVideo] = useState<VideoParticipant | undefined>();
  const [magnifiedVideoOriginStyle, setMagnifiedVideoOriginStyle] = useState<string | undefined>();
  const [videoAspectRatios, setVideoAspectRatios] = useState<Record<string, number>>({});
  const [videoSplit, setVideoSplit] = useState<VideoSplit | undefined>(() => getCallLayoutPrefs().videoSplit);
  const [tileSize, setTileSize] = useState<CallTileSize>(() => getCallLayoutPrefs().tileSize || 'medium');
  const [autoScrollMode, setAutoScrollMode] = useState<GalleryAutoScrollMode>(
    () => getCallLayoutPrefs().autoScroll || 'slow',
  );
  const [isDataSaver, setIsDataSaver] = useState(() => Boolean(getCallLayoutPrefs().isDataSaver));
  const [shouldPinChatCameras, setShouldPinChatCameras] = useState(
    () => getCallLayoutPrefs().shouldPinChatCameras ?? true,
  );

  // The divider's place is saved when it is let go, see `handleSplitterPointerDown`
  useEffect(() => {
    updateCallLayoutPrefs({
      isSpeakerView, tileSize, autoScroll: autoScrollMode, isDataSaver, shouldHideStalledCameras, shouldPinChatCameras,
    });
  }, [isSpeakerView, tileSize, autoScrollMode, isDataSaver, shouldHideStalledCameras, shouldPinChatCameras]);
  const {
    videoLayout,
    panelOffset,
    regions: videoRegions,
    handleGridScroll,
  } = useGroupCallVideoLayout({
    primaryContainerRef: primaryVideoContainerRef,
    gridContainerRef: gridVideoContainerRef,
    secondaryContainerRef: secondaryVideoContainerRef,
    videoParticipants,
    isLandscapeLayout,
    pinnedVideos: stageVideos,
    magnifiedVideo,
    videoAspectRatios,
    split: videoSplit,
    galleryMode,
    tileScale: TILE_SCALES[tileSize],
    isDataSaver,
  });

  // The gallery moves by itself while nobody touches it, except under a magnified video, which hides it
  useGalleryAutoScroll(
    gridVideoContainerRef,
    !isOpen || !isLandscapeWithVideos || !isGalleryShown || Boolean(magnifiedVideo),
    autoScrollMode,
    // The gallery is a new element in the call's own window
    pictureInPictureWindow,
  );

  // Mouse, pen or touch. The moves are followed in the document the call window is in, which may be a pop-out window.
  const handleSplitterPointerDown = useLastCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const container = primaryVideoContainerRef.current;
    const { orientation } = videoRegions;
    if (!container || !orientation || e.button !== 0) return;

    e.preventDefault();

    const { ownerDocument } = container;
    let lastSplit: VideoSplit | undefined;

    const handlePointerMove = (moveEvent: PointerEvent) => {
      const rect = container.getBoundingClientRect();
      const ratio = orientation === 'bottom'
        ? (rect.bottom - moveEvent.clientY) / rect.height
        : (rect.right - moveEvent.clientX) / rect.width;
      lastSplit = { orientation, ratio: Math.min(Math.max(ratio, 0), 1) };
      setVideoSplit(lastSplit);
    };

    const handlePointerUp = () => {
      ownerDocument.removeEventListener('pointermove', handlePointerMove);
      ownerDocument.removeEventListener('pointerup', handlePointerUp);
      ownerDocument.removeEventListener('pointercancel', handlePointerUp);
      if (lastSplit) updateCallLayoutPrefs({ videoSplit: lastSplit });
    };

    ownerDocument.addEventListener('pointermove', handlePointerMove);
    ownerDocument.addEventListener('pointerup', handlePointerUp);
    ownerDocument.addEventListener('pointercancel', handlePointerUp);
  });

  const handleSplitterReset = useLastCallback(() => {
    setVideoSplit(undefined);
    updateCallLayoutPrefs({ videoSplit: undefined });
  });

  const handleOpenChat = useLastCallback((peerId: string) => {
    setChatPeerId(peerId);
    if (isChatFloating) {
      openChatWindow();
      return;
    }

    setActivePanelTab(CHAT_TAB_INDEX);
    openSidebar();
  });

  // A toolbar button opens the side panel on its tab, and closes the panel when that tab is already shown
  const togglePanelTab = useLastCallback((tabIndex: number) => {
    if (isSidebarOpen && dockedTab === tabIndex) {
      closeSidebar();
      return;
    }

    setActivePanelTab(tabIndex);
    openSidebar();
  });

  const handleToggleParticipantsPanel = useLastCallback(() => {
    if (!isParticipantsFloating) {
      togglePanelTab(PARTICIPANTS_TAB_INDEX);
    } else if (isParticipantsWindowOpen) {
      closeParticipantsWindow();
    } else {
      openParticipantsWindow();
    }
  });

  const handleToggleChatPanel = useLastCallback(() => {
    if (!isChatFloating) {
      togglePanelTab(CHAT_TAB_INDEX);
    } else if (isChatWindowOpen) {
      closeChatWindow();
    } else {
      openChatWindow();
    }
  });

  // Something in the call window opened a profile or another chat in the main window. The call window makes way for it
  // and stays in reach as the bar at the top, where one click brings it back.
  const handleStepAside = useLastCallback(() => {
    toggleGroupCallPanel({ force: true });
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
  // Cameras pinned for a message, with when their conversation was last active
  const [chatPinTimes, setChatPinTimes] = useState<Record<string, number>>({});
  const checkNewDirectMessages = useLastCallback(() => {
    const prevCounts = prevChatUnreadCountsRef.current;
    prevChatUnreadCountsRef.current = chatUnreadCounts;
    if (!isOpen || !isLandscapeWithVideos) return;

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
    if (toastId) setToastPeerId(toastId);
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

  const handleToggleHideStalledCameras = useLastCallback(() => {
    setShouldHideStalledCameras(!shouldHideStalledCameras);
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
    if (dockedTab === CHAT_TAB_INDEX) {
      setChatPlace('floating');
      openChatWindow();
    } else {
      setParticipantsPlace('floating');
      openParticipantsWindow();
    }
  });

  const handleDockParticipants = useLastCallback(() => {
    setParticipantsPlace('docked');
    setActivePanelTab(PARTICIPANTS_TAB_INDEX);
    openSidebar();
  });

  const handleDockChat = useLastCallback(() => {
    setChatPlace('docked');
    setActivePanelTab(CHAT_TAB_INDEX);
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

  const handleOpenFirstPresentation = useLastCallback(() => {
    if (!firstPresentation) return;

    const video: VideoParticipant = { id: firstPresentation.id, type: 'screen' };
    if (pinnedVideos.some((pinned) => isSameVideo(pinned, video))) return;

    setPinnedVideos([...pinnedVideos, video]);
  });

  useEffect(handleOpenFirstPresentation, [handleOpenFirstPresentation, Boolean(firstPresentation)]);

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

  useEffect(() => {
    const activePinnedVideos = pinnedVideos.filter((pinned) => (
      videoParticipants.some((video) => isSameVideo(pinned, video))
    ));
    if (activePinnedVideos.length !== pinnedVideos.length) {
      setPinnedVideos(activePinnedVideos);
    }

    if (magnifiedVideo && !videoParticipants.some((video) => isSameVideo(magnifiedVideo, video))) {
      setMagnifiedVideo(undefined);
    }
  }, [pinnedVideos, magnifiedVideo, videoParticipants]);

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
          layout={layout}
          canPin={canPinVideo}
          canChat={isLandscapeWithVideos && Boolean(participant.isUser) && !participant.isSelf}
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
    return (
      <GroupCallChat
        peerIds={chatPeerIds}
        cameraPeerIds={chatCameraPeerIds}
        unreadCounts={chatUnreadCounts}
        peersWithMessages={chatPeersWithMessages}
        selectedPeerId={chatPeerId}
        onSelectPeer={setChatPeerId}
        onStepAside={handleStepAside}
      />
    );
  }

  function renderToolbarButton({
    iconName, label, badge, badgeClassName, className, isDisabled, onClick,
  }: {
    iconName: IconName;
    label: string;
    badge?: string;
    badgeClassName?: string;
    className?: string;
    isDisabled?: boolean;
    onClick: NoneToVoidFunction;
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
      >
        <span className={styles.toolbarLabel}>{label}</span>
        {badge !== undefined && (
          <span className={buildClassName(styles.toolbarBadge, badgeClassName)}>{badge}</span>
        )}
      </Button>
    );
  }

  const rootClassName = buildClassName(
    styles.root,
    (isFullscreen || isMobile || isPoppedOut) && styles.fullscreen,
    isAppFullscreen && styles.appFullscreen,
    isLandscapeLayout && styles.landscape,
    !hasVideoParticipants && styles.noVideoParticipants,
    !isLandscapeLayout && styles.portrait,
    !isSidePanelShown && isLandscapeWithVideos && styles.noSidebar,
    isChatShown && styles.withChat,
    isViewerOpen && styles.belowViewers,
    isPoppedOut && styles.poppedOut,
  );

  const content = (
    <>
      {isLandscapeWithVideos && (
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
              onDock={handleDockGallery}
              onClose={handleHideGallery}
            >
              <div
                className={buildClassName(
                  styles.gridVideos,
                  'custom-scroll',
                  videoRegions.isGridScrollable && styles.gridVideosScrollable,
                  videoRegions.isGridWrapped && styles.gridVideosWrapped,
                )}
                ref={gridVideoContainerRef}
                teactFastList
                onScroll={handleGridScroll}
              >
                {renderVideos(checkIsGridVideo)}
              </div>
            </GroupCallFloatingWindow>
            {!isGalleryShown && !stageVideos.length && (
              <div className={styles.videosHint}>{lang('GroupCallGalleryHidden')}</div>
            )}
            {videoRegions.splitterStyle && (
              <div
                className={buildClassName(
                  styles.videosSplitter,
                  videoRegions.orientation === 'right' && styles.videosSplitterVertical,
                )}
                style={videoRegions.splitterStyle}
                onPointerDown={handleSplitterPointerDown}
                onDoubleClick={handleSplitterReset}
              />
            )}
            <GroupCallMagnifiedVideo
              participant={magnifiedVideo && participants[magnifiedVideo.id]}
              type={magnifiedVideo?.type}
              originStyle={magnifiedVideoOriginStyle}
              onClose={handleCloseMagnifiedVideo}
            />
          </div>

          <div className={styles.toolbar}>
            <div className={styles.toolbarGroup}>
              {!isMobile && (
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
                {title || lang('VoipGroupVoiceChat')}
              </h3>
            </div>
            <div className={buildClassName(styles.toolbarGroup, styles.toolbarGroupCenter)}>
              {renderToolbarButton({
                iconName: 'microphone',
                label: lang(hasAudioStream ? 'CallMuteAudio' : 'CallUnmuteAudio'),
                className: !hasAudioStream ? styles.toolbarButtonOff : undefined,
                isDisabled: isConnecting,
                onClick: handleToggleMute,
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
                badge: lang.number(shownParticipantsCount),
                className: isParticipantsShown ? styles.toolbarButtonActive : undefined,
                onClick: handleToggleParticipantsPanel,
              })}
              {renderToolbarButton({
                iconName: 'message',
                label: lang('GroupCallChat'),
                badge: chatUnreadTotal ? lang.number(chatUnreadTotal) : undefined,
                badgeClassName: styles.toolbarBadgeUnread,
                className: isChatPanelShown ? styles.toolbarButtonActive : undefined,
                onClick: handleToggleChatPanel,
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
              {IS_DOCUMENT_PICTURE_IN_PICTURE_SUPPORTED && (
                <Button
                  round
                  size="tiny"
                  color="translucent"
                  className={buildClassName(styles.headerButton, isPoppedOut && 'active')}
                  ariaLabel={lang(isPoppedOut ? 'GroupCallPopOutCallBack' : 'GroupCallPopOutCall')}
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
                <MenuItem
                  icon={isDataSaver ? 'check' : undefined}
                  customIcon={isDataSaver ? undefined : <span className={styles.menuIconSpace} />}
                  onClick={handleToggleDataSaver}
                >
                  {lang('GroupCallDataSaver')}
                </MenuItem>
                <MenuItem
                  icon={shouldHideStalledCameras ? 'check' : undefined}
                  customIcon={shouldHideStalledCameras ? undefined : <span className={styles.menuIconSpace} />}
                  onClick={handleToggleHideStalledCameras}
                >
                  {lang('GroupCallHideStalledCameras')}
                </MenuItem>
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
            {!isLandscapeWithVideos && !isMobile && (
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

            {isLandscapeWithVideos && (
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
                {!isLandscapeWithVideos ? groupCallTitle : hasPanelTabs || !isChatShown
                  ? membersString : lang('GroupCallChat')}
              </h3>
              {!isLandscapeWithVideos && (
                <span className={styles.subtitle}>
                  {membersString}
                </span>
              )}
              {isLandscapeWithVideos && stalledCamerasCount > 0 && (
                <GroupCallStalledCameras
                  participantIds={stalledCameraIds}
                  isHidingTiles={shouldHideStalledCameras}
                  onToggleHiding={handleToggleHideStalledCameras}
                />
              )}
            </div>

            {!isLandscapeWithVideos && canInvite && (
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

            {isLandscapeWithVideos && (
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

            {hasPanelTabs && (
              <TabList
                tabs={panelTabs}
                activeTab={activePanelTab}
                className={styles.panelTabs}
                tabClassName={styles.panelTab}
                indicatorClassName={styles.panelTabsIndicator}
                stretched
                onSwitchTab={setActivePanelTab}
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
            {!isParticipantsFloating && (
              <GroupCallParticipantList
                panelOffset={panelOffset}
                isLandscape={isLandscapeWithVideos}
              />
            )}
          </div>
        </div>

        <FloatingActionButton
          key="add-participant"
          isShown={isLandscapeWithVideos && canInvite && !isChatShown}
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
          onDock={handleDockParticipants}
          onClose={closeParticipantsWindow}
        >
          <div className={buildClassName(styles.windowBody, styles.windowBodyScrollable, 'custom-scroll')}>
            <div className={styles.participants}>
              <GroupCallParticipantList panelOffset={0} isLandscape />
            </div>
          </div>
        </GroupCallFloatingWindow>
      )}

      {isChatFloating && isChatWindowOpen && (
        <GroupCallFloatingWindow
          id="chat"
          title={lang('GroupCallChat')}
          isFloating
          defaultWidth={CHAT_WINDOW_WIDTH}
          defaultHeight={CHAT_WINDOW_HEIGHT}
          defaultCorner="bottomRight"
          maxHeightShare={PANEL_WINDOW_MAX_HEIGHT_SHARE}
          getDefaultInsetRight={getSidePanelWidth}
          minWidth={CHAT_WINDOW_MIN_WIDTH}
          minHeight={CHAT_WINDOW_MIN_HEIGHT}
          onDock={handleDockChat}
          onClose={closeChatWindow}
        >
          <div className={styles.windowBody}>
            {renderChat()}
          </div>
        </GroupCallFloatingWindow>
      )}

      {toastPeerId && isLandscapeWithVideos && (
        <GroupCallChatToast
          key={toastPeerId}
          peerId={toastPeerId}
          onOpen={handleOpenToast}
          onClose={handleCloseToast}
        />
      )}

      {!isLandscapeWithVideos && (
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

          <MicrophoneButton className={styles.actionButton} />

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
        isOpen={isConfirmLeaveModalOpen}
        onClose={handleCloseConfirmLeaveModal}
        className="error"
        title={lang(isEndGroupCallModal ? 'VoipGroupEndAlertTitle' : 'VoipGroupLeaveAlertTitle')}
      >
        <p>{lang(isEndGroupCallModal ? 'VoipGroupEndAlertText' : 'VoipGroupLeaveAlertText')}</p>
        {!isEndGroupCallModal && (
          <Checkbox
            className="dialog-checkbox"
            label={lang('VoipGroupEndChat')}
            checked={shouldEndGroupCall}
            onCheck={setShouldEndGroupCall}
          />
        )}
        <div className="dialog-buttons">
          <Button isText className="confirm-dialog-button" onClick={handleLeaveGroupCall}>
            {lang(isEndGroupCallModal ? 'VoipGroupEnd' : 'VoipGroupLeave')}
          </Button>
          <Button isText className="confirm-dialog-button" onClick={handleCloseConfirmLeaveModal}>
            {lang('Cancel')}
          </Button>
        </div>
      </Modal>
    </>
  );

  if (pictureInPictureWindow) {
    // The markup of an open Modal, so that the call looks the same in its own window
    return (
      <Portal pictureInPictureWindow={pictureInPictureWindow}>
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
      onClose={toggleGroupCallPanel}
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
      connectionState, title, participants, participantsCount, chatId,
    } = selectGroupCall(global, groupCallId) || {};

    const chat = chatId ? selectChat(global, chatId) : undefined;
    const currentMessageList = selectCurrentMessageList(global);

    return {
      connectionState,
      title: title || chat?.title,
      participantsCount,
      meParticipant: selectGroupCallParticipant(global, groupCallId, global.currentUserId!),
      isCallPanelVisible: Boolean(selectTabState(global).isCallPanelVisible),
      isAdmin: selectIsAdminInActiveGroupCall(global),
      participants,
      canInvite: selectCanInviteToActiveGroupCall(global),
      isViewerOpen: selectIsMediaViewerOpen(global) || selectIsStoryViewerOpen(global),
      mainViewKey: [
        currentMessageList?.chatId, currentMessageList?.threadId, currentMessageList?.type,
        selectIsRightColumnShown(global),
      ].join('_'),
    };
  },
)(GroupCall));
