import type { Conference, Ssrc } from '../sdp/buildSdp';
import type {
  GroupCallConnectionData, GroupCallConnectionState, GroupCallParticipant, JoinGroupCallPayload, PayloadType,
  StreamType,
} from '../types';
import type { GroupCallDataChannelMessage } from './dataChannelMessages';

import { DEBUG_CALLS } from '../../../config';
import { logDebugMessage } from '../../../util/debugConsole';
import Deferred from '../../../util/Deferred';
import safePlay from '../../../util/safePlay';
import { black, silence } from '../fallbackMedia';
import buildSdp, { addSsrc, setSsrcRemoved } from '../sdp/buildSdp';
import { summarizeSdp } from '../sdp/common';
import parseSdp from '../sdp/groupSdp';
import {
  fromTelegramSource,
  getAmplitude,
  IS_ECHO_CANCELLATION_SUPPORTED,
  IS_NOISE_SUPPRESSION_SUPPORTED,
  THRESHOLD,
  toTelegramSource,
} from '../utils';
// TEMP DEBUG
import {
  debugCallEvent, debugGetCallLayoutInfo, debugGetCallUiInfo, startDebugCallReports, stopDebugCallReports,
} from './debugCallReport';

const DEFAULT_MID = 3;
const GROUP_CALL_VIDEO_MAX_HEIGHT = 720;
// Simulcast layers, ascending
export const GROUP_CALL_VIDEO_HEIGHTS = [180, 360, GROUP_CALL_VIDEO_MAX_HEIGHT];
// A layer may be stretched up to this factor before the next one is requested
const GROUP_CALL_VIDEO_MAX_UPSCALE = 1.5;
const VIDEO_ACTIVITY_CHECK_INTERVAL = 2000;
// Remote videos start one after another, so the check that follows the first of them waits for the rest
const VIDEO_START_CHECK_DELAY = 700;
// A camera that has been playing counts as stalled when no picture of it is decoded for this long
const STALLED_VIDEO_TIMEOUT = 15000;
// A camera that has never shown a picture is given up on sooner
const UNSTARTED_VIDEO_TIMEOUT = 8000;
// A camera that starts to bring data stays requested on its own for this long, so that the UI takes the request
// over without a gap
const VIDEO_HANDOVER_DURATION = 3000;
// The stalled cameras are reported again this often, which gets the info about their owners refreshed
const STALLED_VIDEO_REPORT_INTERVAL = 10000;
const VIDEO_RTP_CLOCK_RATE = 90000;
const VIDEO_CODECS_WITH_FIXED_CLOCK_RATE = new Set(['VP8', 'VP9', 'H264']);

type GroupCallState = {
  connection?: RTCPeerConnection;
  screenshareConnection?: RTCPeerConnection;
  dataChannel?: RTCDataChannel;
  screenshareDataChannel?: RTCDataChannel;
  participants?: GroupCallParticipant[];
  conference?: Partial<Conference>;
  screenshareConference?: Partial<Conference>;
  streams?: Record<string, {
    audio?: MediaStream;
    video?: MediaStream;
    presentation?: MediaStream;
  }>;
  participantFunctions?: Record<string, {
    setVolume?: (volume: number) => void;
    toggleMute?: (muted: boolean) => void;
    getCurrentAmplitude?: () => number;
    dispose?: NoneToVoidFunction;
  }>;
  onUpdate?: (...args: any[]) => void;
  myId?: string;
  black?: MediaStream;
  silence?: MediaStream;
  updatingParticipantsQueue?: any[];
  facingMode?: VideoFacingModeEnum;
  isSpeakerDisabled?: boolean;
  analyserInterval?: number;
  stalledVideoInterval?: number;
  speaking?: Record<string, number>;
  audioElement?: HTMLAudioElement;
  destination?: MediaStreamAudioDestinationNode;
  audioContext?: AudioContext;
  mediaStream?: MediaStream;
  lastMid: number;
  audioStream?: MediaStream;
  audioSource?: MediaStreamAudioSourceNode;
  audioAnalyser?: AnalyserNode;
};

let state: GroupCallState | undefined;
// The devices and the processing picked in the call's options. They outlast a call, and unset means the default.
const mediaPreferences: {
  microphoneId?: string;
  cameraId?: string;
  speakerId?: string;
  isNoiseSuppressionOff?: boolean;
} = {};
// Requested layer height by `${userId}_${type}`; while unset, every remote video is requested at full height
let requestedVideoHeights: Record<string, number> | undefined;
let serializedRequestedVideoHeights: string | undefined;
// Decoded pictures of each requested remote camera by `mid`, and since when their number has not grown
const videoActivityByMid = new Map<string, { frames: number; idleSince: number }>();
// When each remote camera, by `mid`, has last started to show pictures
const videoStartTimes = new Map<string, number>();
// Started cameras that are still requested on their own, see `VIDEO_HANDOVER_DURATION`
const handoverVideoMids = new Set<string>();
// Requested remote cameras, by `mid`, that show no pictures
const stalledVideoMids = new Set<string>();
let isCheckingVideoActivity = false;
let videoActivityCheckTimeout: number | undefined;
let serializedVideoActivity: string | undefined;
let lastVideoActivityReportTime = 0;
// TEMP DEBUG
let debugReusedSections = 0;
let debugLastConstraints: object | undefined;
let debugLastDisplayHeights: object | undefined;
const debugStatsByMid = new Map<string, {
  bytes: number; framesDecoded: number; decoder?: string; freezeCount?: number; framesDropped?: number;
}>();

// TEMP DEBUG
let debugServerMessageCounts: Record<string, number> = {};
let debugServerMessageSamples: Record<string, string> = {};
let debugLastNEndpoints: string[] | undefined;
const debugEndpointActivity = new Map<string, boolean>();
const debugServerLayers = new Map<string, string>();

// TEMP DEBUG
function debugCountValues(values: number[]) {
  const counts: Record<string, number> = {};
  values.forEach((value) => {
    counts[value] = (counts[value] || 0) + 1;
  });
  return counts;
}

// TEMP DEBUG
async function buildDebugCallSnapshot() {
  if (!state) return undefined;

  const { connection, dataChannel, conference } = state;
  const remoteVideoSsrcs = (conference?.ssrcs || []).filter((ssrc) => ssrc.isVideo && !ssrc.isMain);
  const statsByMid = new Map<string, {
    bytes: number;
    framesDecoded: number;
    frameHeight?: number;
    decoder?: string;
    freezeCount?: number;
    framesDropped?: number;
  }>();
  let selectedPair: object | undefined;
  if (connection && connection.connectionState !== 'closed') {
    const stats = await connection.getStats();
    stats.forEach((report) => {
      if (report.type === 'inbound-rtp' && report.kind === 'video') {
        statsByMid.set(String(report.mid), {
          bytes: Number(report.bytesReceived) || 0,
          framesDecoded: Number(report.framesDecoded) || 0,
          frameHeight: report.frameHeight,
          // A decoder working in the graphics hardware is marked with `hw:`
          decoder: report.decoderImplementation
            ? `${report.powerEfficientDecoder ? 'hw' : 'sw'}:${String(report.decoderImplementation).slice(0, 14)}`
            : undefined,
          freezeCount: report.freezeCount,
          framesDropped: report.framesDropped,
        });
      } else if (report.type === 'candidate-pair' && report.nominated && report.state === 'succeeded') {
        selectedPair = {
          bytesReceived: report.bytesReceived,
          bytesSent: report.bytesSent,
          roundTripTime: report.currentRoundTripTime,
          availableIncomingBitrate: report.availableIncomingBitrate,
          availableOutgoingBitrate: report.availableOutgoingBitrate,
        };
      }
    });
  }

  const elementsByTrackId = new Map<string, HTMLVideoElement>();
  document.querySelectorAll('video').forEach((video) => {
    const trackId = video.srcObject instanceof MediaStream ? video.srcObject.getVideoTracks()[0]?.id : undefined;
    if (trackId) elementsByTrackId.set(trackId, video);
  });

  // One row per remote video: mid, removed, requested height, new bytes, new decoded frames, frame height,
  // track muted, tile state (-1 without a tile, otherwise the `readyState` of its video element)
  const tiles: (string | number | undefined)[][] = [];
  const counts = {
    requested: 0,
    receiving: 0,
    decoding: 0,
    requestedWithoutBytes: 0,
    requestedWithoutFrames: 0,
    requestedTilesWithoutPicture: 0,
    stoppedTilesWithoutPicture: 0,
  };
  const decoders: Record<string, number> = {};
  let decoderChanges = 0;
  let newFreezes = 0;
  let newDroppedFrames = 0;
  connection?.getTransceivers().forEach(({ mid, receiver }) => {
    // eslint-disable-next-line no-null/no-null
    if (mid === null || receiver.track.kind !== 'video') return;

    const ssrc = remoteVideoSsrcs.find((item) => item.mid === mid);
    if (!ssrc) return;

    const key = `${ssrc.userId}_${ssrc.isPresentation ? 'screen' : 'video'}`;
    const requested = requestedVideoHeights ? requestedVideoHeights[key] ?? 0 : GROUP_CALL_VIDEO_HEIGHTS[0];
    const stat = statsByMid.get(mid);
    const previous = debugStatsByMid.get(mid);
    const newBytes = (stat?.bytes || 0) - (previous?.bytes || 0);
    const newFrames = (stat?.framesDecoded || 0) - (previous?.framesDecoded || 0);
    if (stat?.decoder) {
      decoders[stat.decoder] = (decoders[stat.decoder] || 0) + 1;
      if (previous?.decoder && previous.decoder !== stat.decoder) decoderChanges++;
    }
    newFreezes += Math.max(0, (stat?.freezeCount || 0) - (previous?.freezeCount || 0));
    newDroppedFrames += Math.max(0, (stat?.framesDropped || 0) - (previous?.framesDropped || 0));
    if (stat) debugStatsByMid.set(mid, stat);

    const element = elementsByTrackId.get(receiver.track.id);
    const hasPicture = Boolean(
      element && element.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && element.videoWidth > 0,
    );
    const isRequested = requested > 0 && !ssrc.isRemoved;
    if (isRequested) counts.requested++;
    if (newBytes > 0) counts.receiving++;
    if (newFrames > 0) counts.decoding++;
    if (isRequested && newBytes <= 0) counts.requestedWithoutBytes++;
    if (isRequested && newBytes > 0 && newFrames <= 0) counts.requestedWithoutFrames++;
    if (element && !hasPicture) {
      if (isRequested) {
        counts.requestedTilesWithoutPicture++;
      } else {
        counts.stoppedTilesWithoutPicture++;
      }
    }

    // The last two: whether the server lists the endpoint among the ones it forwards, and whether it reported
    // the endpoint as connected (-1 when the server has not said)
    const activity = debugEndpointActivity.get(ssrc.endpoint);
    tiles.push([
      mid, ssrc.isRemoved ? 1 : 0, requested, newBytes, newFrames, stat?.frameHeight,
      receiver.track.muted ? 1 : 0, element ? element.readyState : -1, ssrc.userId.slice(-4),
      debugLastNEndpoints ? Number(debugLastNEndpoints.includes(ssrc.endpoint)) : -1,
      activity === undefined ? -1 : Number(activity),
      debugServerLayers.get(ssrc.endpoint),
    ]);
  });

  return {
    ice: connection?.iceConnectionState,
    connection: connection?.connectionState,
    signaling: connection?.signalingState,
    dataChannel: dataChannel?.readyState,
    isNegotiating: Boolean(state.updatingParticipantsQueue),
    remoteVideoSsrcs: remoteVideoSsrcs.length,
    removedVideoSsrcs: remoteVideoSsrcs.filter((ssrc) => ssrc.isRemoved).length,
    videoTransceivers: tiles.length,
    videoElements: elementsByTrackId.size,
    counts,
    requestedHeights: requestedVideoHeights ? debugCountValues(Object.values(requestedVideoHeights)) : 'unset',
    lastConstraints: debugLastConstraints,
    lastDisplayHeights: debugLastDisplayHeights,
    layout: debugGetCallLayoutInfo(),
    ui: debugGetCallUiInfo(),
    cameras: {
      started: videoStartTimes.size,
      stalled: stalledVideoMids.size,
      handover: handoverVideoMids.size,
      tracked: videoActivityByMid.size,
    },
    serverMessages: {
      counts: debugServerMessageCounts,
      samples: debugServerMessageSamples,
      forwardedEndpoints: debugLastNEndpoints?.length,
      inactiveEndpoints: Array.from(debugEndpointActivity.values()).filter((isActive) => !isActive).length,
      activeEndpoints: Array.from(debugEndpointActivity.values()).filter(Boolean).length,
    },
    decoders,
    decoderChanges,
    newFreezes,
    newDroppedFrames,
    sections: conference?.ssrcs?.length,
    selectedPair,
    isPageVisible: document.visibilityState === 'visible',
    tiles,
  };
}

function logGroupCall<Data extends object>(message: string, data?: Data) {
  debugCallEvent(message, data); // TEMP DEBUG
  if (!DEBUG_CALLS) return;

  logDebugMessage('debug', `[GroupCall] ${message}`, data || {});
}

function summarizeError(error: unknown) {
  return error instanceof Error ? {
    name: error.name,
    message: error.message,
  } : String(error);
}

function summarizeTrack(track: MediaStreamTrack | undefined) {
  if (!track) {
    return undefined;
  }

  return {
    id: track.id,
    kind: track.kind,
    enabled: track.enabled,
    muted: track.muted,
    readyState: track.readyState,
    label: track.label,
  };
}

function summarizeStream(stream: MediaStream | undefined) {
  if (!stream) {
    return undefined;
  }

  return {
    id: stream.id,
    active: stream.active,
    tracks: stream.getTracks().map(summarizeTrack),
  };
}

function summarizeTransceiver(transceiver: RTCRtpTransceiver | undefined) {
  if (!transceiver) {
    return undefined;
  }

  return {
    mid: transceiver.mid,
    direction: transceiver.direction,
    currentDirection: transceiver.currentDirection,
    senderTrack: summarizeTrack(transceiver.sender.track || undefined),
    receiverTrack: summarizeTrack(transceiver.receiver.track),
  };
}

function summarizeConnection(connection: RTCPeerConnection | undefined) {
  if (!connection) {
    return undefined;
  }

  return {
    connectionState: connection.connectionState,
    iceConnectionState: connection.iceConnectionState,
    iceGatheringState: connection.iceGatheringState,
    signalingState: connection.signalingState,
    transceivers: connection.getTransceivers().map(summarizeTransceiver),
  };
}

function summarizeSsrc(ssrc: Ssrc) {
  return {
    userId: ssrc.userId,
    endpoint: ssrc.endpoint,
    mid: ssrc.mid,
    isMain: ssrc.isMain,
    isRemoved: ssrc.isRemoved,
    isVideo: ssrc.isVideo,
    isPresentation: ssrc.isPresentation,
    sourceGroups: ssrc.sourceGroups,
  };
}

function summarizeConference(conference: Partial<Conference> | undefined) {
  if (!conference) {
    return undefined;
  }

  return {
    sessionId: conference.sessionId,
    ssrcCount: conference.ssrcs?.length,
    ssrcs: conference.ssrcs?.map(summarizeSsrc),
    transport: conference.transport ? {
      ufrag: conference.transport.ufrag,
      candidateCount: conference.transport.candidates?.length,
      fingerprintCount: conference.transport.fingerprints?.length,
      isRtcpMux: conference.transport['rtcp-mux'],
    } : undefined,
    audioPayloadTypes: conference.audioPayloadTypes?.map((payloadType) => `${payloadType.id}:${payloadType.name}`),
    videoPayloadTypes: conference.videoPayloadTypes?.map((payloadType) => `${payloadType.id}:${payloadType.name}`),
    audioExtensions: conference.audioExtensions?.map((extension) => `${extension.id}:${extension.uri}`),
    videoExtensions: conference.videoExtensions?.map((extension) => `${extension.id}:${extension.uri}`),
  };
}

function summarizeParticipant(participant: GroupCallParticipant) {
  return {
    id: participant.id,
    isSelf: participant.isSelf,
    isMuted: participant.isMuted,
    isMutedByMe: participant.isMutedByMe,
    isLeft: participant.isLeft,
    isVideoJoined: participant.isVideoJoined,
    source: participant.source,
    volume: participant.volume,
    video: participant.video ? {
      endpoint: participant.video.endpoint,
      sourceGroups: participant.video.sourceGroups,
      isPaused: participant.video.isPaused,
    } : undefined,
    presentation: participant.presentation ? {
      endpoint: participant.presentation.endpoint,
      sourceGroups: participant.presentation.sourceGroups,
      isPaused: participant.presentation.isPaused,
    } : undefined,
  };
}

function summarizeConnectionData(data: GroupCallConnectionData) {
  return {
    isStream: data.stream,
    transport: {
      ufrag: data.transport.ufrag,
      candidateCount: data.transport.candidates.length,
      fingerprintCount: data.transport.fingerprints.length,
      isRtcpMux: data.transport['rtcp-mux'],
    },
    audioPayloadTypes: data.audio?.['payload-types'].map((payloadType) => `${payloadType.id}:${payloadType.name}`),
    videoPayloadTypes: data.video['payload-types'].map((payloadType) => `${payloadType.id}:${payloadType.name}`),
    audioExtensions: data.audio?.['rtp-hdrexts'].map((extension) => `${extension.id}:${extension.uri}`),
    videoExtensions: data.video['rtp-hdrexts'].map((extension) => `${extension.id}:${extension.uri}`),
    videoEndpoint: data.video.endpoint,
    serverSources: data.video.server_sources,
  };
}

function getPresentationSourceFromVideoGroups(ssrcGroups: JoinGroupCallPayload['ssrc-groups']) {
  const firstVideoSource = ssrcGroups?.[0]?.sources[0];
  if (!firstVideoSource) {
    return undefined;
  }

  return toTelegramSource(fromTelegramSource(firstVideoSource) - 1);
}

function buildPayloadTypeLines(payloadType: PayloadType) {
  const {
    channels, id, name, clockrate, parameters,
  } = payloadType;

  const lines = [
    `a=rtpmap:${id} ${name}/${clockrate}${channels > 1 ? `/${channels}` : ''}`,
  ];

  const parametersString = Object.entries(parameters || {}).map(([key, value]) => `${key}=${value}`).join('; ');
  if (parametersString) {
    lines.push(`a=fmtp:${id} ${parametersString}`);
  }

  payloadType['rtcp-fbs']?.forEach((fbParam) => {
    lines.push(`a=rtcp-fb:${id} ${fbParam.type}${fbParam.subtype ? ` ${fbParam.subtype}` : ''}`);
  });

  return lines;
}

function mungePresentationOfferSdp(sdp: string) {
  const videoPayloadTypes = state?.conference?.videoPayloadTypes;
  const videoExtensions = state?.conference?.videoExtensions;

  if (!videoPayloadTypes?.length) {
    logGroupCall('presentation offer munge skipped: missing protocol video params', {
      hasVideoPayloadTypes: Boolean(videoPayloadTypes?.length),
      hasVideoExtensions: Boolean(videoExtensions?.length),
    });
    return sdp;
  }

  const additions = videoPayloadTypes.flatMap(buildPayloadTypeLines);
  if (videoExtensions?.length) {
    additions.push(...videoExtensions.map(({ id, uri }) => `a=extmap:${id} ${uri}`));
  }

  const sections = sdp.split(/\r?\nm=/).map((section, index) => index === 0 ? section : `m=${section}`);
  const mungedSections = sections.map((section) => {
    const lines = section.split(/\r?\n/).filter(Boolean);
    if (!lines[0]?.startsWith('m=video ')) {
      return section;
    }

    const mLineParts = lines[0].split(' ');
    const mungedLines: string[] = [
      `${mLineParts.slice(0, 3).join(' ')} ${videoPayloadTypes.map(({ id }) => id).join(' ')}`,
    ];

    let didAddProtocolLines = false;
    lines.slice(1).forEach((line) => {
      if (
        line.startsWith('a=rtpmap:')
        || line.startsWith('a=fmtp:')
        || line.startsWith('a=rtcp-fb:')
        || line.startsWith('a=extmap:')
      ) {
        return;
      }

      mungedLines.push(line);
      if (line === 'a=rtcp-mux') {
        mungedLines.push(...additions);
        didAddProtocolLines = true;
      }
    });

    if (!didAddProtocolLines) {
      mungedLines.splice(1, 0, ...additions);
    }

    return mungedLines.join('\r\n');
  });

  return `${mungedSections.join('\r\n')}\r\n`;
}

export async function getDevices(streamType: StreamType, isInput = true) {
  return (await navigator.mediaDevices.enumerateDevices())
    .filter((l) => l.kind === `${streamType}${isInput ? 'input' : 'output'}`);
}

export function toggleSpeaker() {
  if (!state) {
    return;
  }

  state.isSpeakerDisabled = !state.isSpeakerDisabled;
  state?.onUpdate?.({
    '@type': 'updateGroupCallConnectionState',
    connectionState: 'connected',
    isSpeakerDisabled: state.isSpeakerDisabled,
  });
  if (state.participantFunctions) {
    Object.values(state.participantFunctions).forEach((l) => {
      l.toggleMute?.(Boolean(state?.isSpeakerDisabled));
    });
  }
}

function leavePresentation(isFromToggle?: boolean) {
  if (!state) {
    return;
  }
  state.screenshareDataChannel?.close();
  state.screenshareConnection?.close();

  if (!isFromToggle) {
    state.onUpdate?.({
      '@type': 'updateGroupCallLeavePresentation',
    });
  }
}

export function toggleNoiseSuppression() {
  if (!state || !state.myId || !state.streams) {
    return;
  }

  const audioStream = state.streams[state.myId].audio;
  if (!audioStream) {
    return;
  }

  const track = audioStream.getTracks()[0];

  if (!track) {
    return;
  }

  // @ts-ignore
  const { echoCancellation, noiseSuppression } = track.getConstraints();

  track.applyConstraints({
    echoCancellation: !echoCancellation,
    // @ts-ignore
    noiseSuppression: !noiseSuppression,
  });
}

type AudioContextWithSink = AudioContext & { setSinkId?: (sinkId: string) => Promise<void> };

export const CAN_CHOOSE_SPEAKER = typeof AudioContext !== 'undefined' && 'setSinkId' in AudioContext.prototype;

// The devices and the processing picked in the call's options, for the streams taken from now on
export function setGroupCallMediaPreferences(preferences: Partial<typeof mediaPreferences>) {
  Object.assign(mediaPreferences, preferences);
}

// The others are heard through the call's audio context, which plays on the picked speaker
async function applySpeakerPreference(audioContext: AudioContext, isChange?: boolean) {
  const { speakerId } = mediaPreferences;
  if (!CAN_CHOOSE_SPEAKER || (!speakerId && !isChange)) return;

  try {
    await (audioContext as AudioContextWithSink).setSinkId!(speakerId || '');
  } catch (err) {
    logGroupCall('speaker change failed', {
      error: summarizeError(err),
    });
  }
}

export async function setGroupCallSpeaker(deviceId?: string) {
  mediaPreferences.speakerId = deviceId;
  if (state?.audioContext) await applySpeakerPreference(state.audioContext, true);
}

export function setGroupCallNoiseSuppression(isEnabled: boolean) {
  mediaPreferences.isNoiseSuppressionOff = !isEnabled;

  const track = state?.audioStream?.getAudioTracks()[0];
  if (!track || !IS_NOISE_SUPPRESSION_SUPPORTED) return;

  track.applyConstraints({ ...track.getConstraints(), noiseSuppression: isEnabled }).catch((err) => {
    logGroupCall('noise suppression change failed', {
      error: summarizeError(err),
    });
  });
}

// Takes one's own microphone from the picked device. While muted, the next unmute takes it.
export async function switchGroupCallMicrophone(deviceId?: string) {
  mediaPreferences.microphoneId = deviceId;
  if (!state?.myId || !state.connection || !state.streams) return;

  const { myId, connection } = state;
  const oldStream = state.audioStream;
  const sentStream = state.streams[myId]?.audio;
  const sentTrack = sentStream?.getAudioTracks()[0];
  const isSending = Boolean(oldStream && sentStream === oldStream && sentTrack?.enabled);

  if (!isSending) {
    // The microphone that was held for the next unmute is let go, and so is what measured its level
    oldStream?.getTracks().forEach((track) => track.stop());
    state.audioStream = undefined;
    state.audioSource?.disconnect();
    state.audioSource = undefined;
    return;
  }

  const sender = connection.getSenders().find((l) => l.track?.id === sentTrack!.id);
  if (!sender) return;

  try {
    state.audioStream = undefined;
    const newStream: MediaStream = await getUserStream('audio');
    if (!state || state.connection !== connection) {
      newStream.getTracks().forEach((track) => track.stop());
      return;
    }

    await sender.replaceTrack(newStream.getAudioTracks()[0]);
    state.streams[myId].audio = newStream;

    // One's own speaking level follows the new microphone
    state.audioSource?.disconnect();
    state.audioSource = undefined;
    if (state.audioContext && state.audioAnalyser) {
      const source = state.audioContext.createMediaStreamSource(newStream);
      source.connect(state.audioAnalyser);
      state.audioSource = source;
    }

    oldStream!.getTracks().forEach((track) => track.stop());
    updateGroupCallStreams(myId);
  } catch (err) {
    if (state && !state.audioStream) state.audioStream = oldStream;
    logGroupCall('microphone change failed', {
      error: summarizeError(err),
    });
  }
}

// Takes one's own camera from the picked device. While the camera is off, the next one turned on is the picked one.
export async function switchGroupCallCamera(deviceId?: string) {
  mediaPreferences.cameraId = deviceId;
  if (!state?.myId || !state.connection || !state.streams) return;

  const { myId, connection } = state;
  const oldTrack = state.streams[myId]?.video?.getVideoTracks()[0];
  if (!oldTrack?.enabled) return;

  const sender = connection.getSenders().find((l) => l.track?.id === oldTrack.id);
  if (!sender) return;

  try {
    const newStream: MediaStream = await getUserStream('video');
    if (!state || state.connection !== connection) {
      newStream.getTracks().forEach((track) => track.stop());
      return;
    }

    await sender.replaceTrack(newStream.getVideoTracks()[0]);
    state.streams[myId].video = newStream;
    state.facingMode = 'user';
    oldTrack.stop();
    updateGroupCallStreams(myId);
  } catch (err) {
    logGroupCall('camera change failed', {
      error: summarizeError(err),
    });
  }
}

export function getUserStreams(userId: string) {
  return state?.streams?.[userId];
}

export function setVolume(userId: string, volume: number) {
  const participantFunctions = state?.participantFunctions?.[userId];
  if (!participantFunctions) return;
  participantFunctions.setVolume?.(volume);
}

export function isStreamEnabled(streamType: StreamType, userId?: string) {
  const id = userId || state?.myId;
  const stream = id && getUserStreams(id)?.[streamType];
  if (!stream) return false;

  return stream.getTracks()[0]?.enabled;
}

function updateGroupCallStreams(userId: string) {
  state?.onUpdate?.({
    '@type': 'updateGroupCallStreams',
    userId,
    hasAudioStream: isStreamEnabled('audio', userId),
    hasVideoStream: isStreamEnabled('video', userId),
    hasPresentationStream: isStreamEnabled('presentation', userId),
    amplitude: state.speaking?.[userId],
  });
}

async function getUserStream(streamType: StreamType, facing: VideoFacingModeEnum = 'user') {
  if (streamType === 'audio' && state?.audioStream) {
    return state.audioStream;
  }

  if (streamType === 'presentation') {
    return (navigator.mediaDevices as any).getDisplayMedia({
      audio: false,
      video: true,
    });
  }

  // A picked device is only preferred: when it is gone, the browser takes another one instead of failing
  const { microphoneId, cameraId, isNoiseSuppressionOff } = mediaPreferences;
  const media = await navigator.mediaDevices.getUserMedia({
    audio: streamType === 'audio' ? {
      // @ts-ignore
      ...(IS_ECHO_CANCELLATION_SUPPORTED && { echoCancellation: true }),
      ...(IS_NOISE_SUPPRESSION_SUPPORTED && { noiseSuppression: !isNoiseSuppressionOff }),
      ...(microphoneId && { deviceId: { ideal: microphoneId } }),
    } : false,
    video: streamType === 'video' ? (cameraId && facing === 'user' ? {
      deviceId: { ideal: cameraId },
    } : {
      facingMode: facing,
    }) : false,
  });

  if (state && streamType === 'audio') {
    state.audioStream = media;
  }

  if (streamType === 'video') {
    const vid = document.createElement('video');
    vid.srcObject = media;

    const deferred = new Deferred();
    vid.oncanplay = () => deferred.resolve();
    await deferred.promise;
  }

  return media;
}

export async function switchCameraInput() {
  if (!state?.myId || !state.connection || !state.streams || !state.facingMode) {
    return;
  }

  const stream = getUserStreams(state.myId)?.video;

  if (!stream) return;

  const track = stream.getTracks()[0];

  if (!track) {
    return;
  }

  const sender = state.connection.getSenders().find((l) => track.id === l.track?.id);

  if (!sender) {
    return;
  }

  state.facingMode = state.facingMode === 'environment' ? 'user' : 'environment';
  try {
    const newStream = await getUserStream('video', state.facingMode);

    await sender.replaceTrack(newStream.getTracks()[0]);
    state.streams[state.myId].video = newStream;
  } catch (err) {
    logGroupCall('switch camera failed', {
      error: summarizeError(err),
    });
  }
}

export async function toggleStream(streamType: StreamType, value: boolean | undefined = undefined) {
  if (!state || !state.myId || !state.connection || !state.streams) {
    logGroupCall('toggle stream skipped: missing state', {
      streamType,
      hasState: Boolean(state),
    });
    return;
  }

  const stream = getUserStreams(state.myId)?.[streamType];
  if (!stream) {
    logGroupCall('toggle stream skipped: missing stream', {
      streamType,
      myId: state.myId,
    });
    return;
  }

  const track = stream.getTracks()[0];

  if (!track) {
    logGroupCall('toggle stream skipped: missing track', {
      streamType,
      stream: summarizeStream(stream),
    });
    return;
  }

  const sender = [
    ...state.connection.getSenders(),
    ...(state.screenshareConnection?.getSenders() || []),
  ].find((l) => track.id === l.track?.id);

  if (!sender) {
    logGroupCall('toggle stream skipped: missing sender', {
      streamType,
      track: summarizeTrack(track),
    });
    return;
  }

  value = value === undefined ? !track.enabled : value;

  try {
    if (value && !track.enabled) {
      const newStream = await getUserStream(streamType);
      await sender.replaceTrack(newStream.getTracks()[0]);
      state.streams[state.myId][streamType] = newStream;
      if (streamType === 'video') {
        state.facingMode = 'user';
      } else if (streamType === 'audio') {
        const { audioContext } = state;
        if (!audioContext) return;
        const source = state.audioSource || audioContext.createMediaStreamSource(newStream);

        const analyser = state.audioAnalyser || audioContext.createAnalyser();
        analyser.minDecibels = -100;
        analyser.maxDecibels = -30;
        analyser.smoothingTimeConstant = 0.05;
        analyser.fftSize = 1024;

        source.connect(analyser);

        state = {
          ...state,
          audioSource: source,
          audioAnalyser: analyser,
          participantFunctions: {
            ...state.participantFunctions,
            [state.myId]: {
              ...state.participantFunctions?.[state.myId],
              getCurrentAmplitude: () => {
                const array = new Uint8Array(analyser.frequencyBinCount);
                analyser.getByteFrequencyData(array);
                return getAmplitude(array, 1.5);
              },
            },
          },
        };
      }
    } else if (!value && track.enabled) {
      const newStream = streamType === 'audio' ? state.silence : state.black;
      if (!newStream) return;

      await sender.replaceTrack(newStream.getTracks()[0]);
      state.streams[state.myId][streamType] = newStream;
      if (streamType === 'video') {
        state.facingMode = undefined;
      }

      if (streamType !== 'audio') {
        // We only want to stop video streams
        track.stop();
      } else {
        state.audioSource?.disconnect();
        state.audioAnalyser?.disconnect();
      }
    }
    updateGroupCallStreams(state.myId!);
    if (streamType === 'presentation' && !value) leavePresentation(true);
  } catch (e) {
    logGroupCall('toggle stream failed', {
      streamType,
      shouldEnable: value,
      error: summarizeError(e),
    });
  }
}

function updateConnectionState(connectionState: GroupCallConnectionState) {
  logGroupCall('connection state update', {
    connectionState,
  });
  state?.onUpdate?.({
    '@type': 'updateGroupCallConnectionState',
    connectionState,
  });
}

export function leaveGroupCall() {
  if (!state) {
    return;
  }

  logGroupCall('leave', {
    myId: state.myId,
    connection: summarizeConnection(state.connection),
    screenshareConnection: summarizeConnection(state.screenshareConnection),
    streamUserCount: Object.keys(state.streams || {}).length,
  });

  if (state.myId && state.streams?.[state.myId]) {
    Object.values(state.streams[state.myId] || {}).forEach((stream) => {
      stream?.getTracks().forEach((track) => {
        track.stop();
      });
    });
  }

  state.audioStream?.getTracks().forEach((track) => {
    track.stop();
  });
  leavePresentation(true);
  state.dataChannel?.close();
  state.connection?.close();
  updateConnectionState('disconnected');

  if (state.analyserInterval) {
    clearInterval(state.analyserInterval);
  }
  if (state.stalledVideoInterval) {
    clearInterval(state.stalledVideoInterval);
  }
  if (videoActivityCheckTimeout) {
    clearTimeout(videoActivityCheckTimeout);
    videoActivityCheckTimeout = undefined;
  }
  videoActivityByMid.clear();
  videoStartTimes.clear();
  handoverVideoMids.clear();
  stalledVideoMids.clear();
  serializedVideoActivity = undefined;
  lastVideoActivityReportTime = 0;
  if (state.participantFunctions) {
    Object.values(state.participantFunctions).forEach(({ dispose }) => {
      dispose?.();
    });
  }

  state = undefined;
  requestedVideoHeights = undefined;
  serializedRequestedVideoHeights = undefined;
  // TEMP DEBUG
  stopDebugCallReports();
  debugStatsByMid.clear();
  debugServerMessageCounts = {};
  debugServerMessageSamples = {};
  debugLastNEndpoints = undefined;
  debugEndpointActivity.clear();
  debugServerLayers.clear();
  debugLastConstraints = undefined;
  debugLastDisplayHeights = undefined;
}

function analyzeAmplitudes() {
  if (!state || !state.participantFunctions) return;

  Object.keys(state.participantFunctions).forEach((id) => {
    const participantFunctions = state!.participantFunctions![id];
    if (!participantFunctions) return;

    const { getCurrentAmplitude } = participantFunctions;

    if (getCurrentAmplitude) {
      const amplitude = getCurrentAmplitude();
      const prevAmplitude = state!.speaking![id] || 0;
      state!.speaking![id] = amplitude;
      if ((amplitude > THRESHOLD && prevAmplitude <= THRESHOLD)
        || (amplitude <= THRESHOLD && prevAmplitude > THRESHOLD)) {
        updateGroupCallStreams(id);
      }
    }
  });
}

function getRemoteVideoHeightsByEndpoint() {
  const heights: Record<string, number> = {};
  const videoSsrcs = (state?.conference?.ssrcs || [])
    .filter((ssrc) => ssrc.isVideo && !ssrc.isRemoved && ssrc.userId && ssrc.endpoint);

  // Until the UI says which videos it shows, every video comes in the lowest layer
  if (!requestedVideoHeights) {
    videoSsrcs.forEach((ssrc) => {
      heights[ssrc.endpoint] = GROUP_CALL_VIDEO_HEIGHTS[0];
    });
    return heights;
  }

  const buildKey = (ssrc: Ssrc) => `${ssrc.userId}_${ssrc.isPresentation ? 'screen' : 'video'}`;
  const ssrcByKey = new Map(videoSsrcs.map((ssrc) => [buildKey(ssrc), ssrc]));

  // The server serves the videos in the order they are listed, so the requested order is kept
  Object.keys(requestedVideoHeights).forEach((key) => {
    const ssrc = ssrcByKey.get(key);
    const height = requestedVideoHeights![key];
    if (ssrc && height) {
      heights[ssrc.endpoint] = height;
    }
  });

  // The UI only shows a camera that shows pictures, and many are listed as broadcasting while nothing comes from
  // them. So each camera is tried in the lowest layer until it starts, and a stalled one stays requested, which
  // is the only way to learn that it has recovered. A camera that brings nothing costs nothing.
  videoSsrcs.forEach((ssrc) => {
    if (ssrc.isMain || ssrc.isPresentation || heights[ssrc.endpoint]) return;

    if (!videoStartTimes.has(ssrc.mid) || handoverVideoMids.has(ssrc.mid) || stalledVideoMids.has(ssrc.mid)) {
      heights[ssrc.endpoint] = GROUP_CALL_VIDEO_HEIGHTS[0];
    }
  });

  return heights;
}

function scheduleVideoActivityCheck() {
  if (videoActivityCheckTimeout) return;

  videoActivityCheckTimeout = window.setTimeout(() => {
    videoActivityCheckTimeout = undefined;
    void checkVideoActivity();
  }, VIDEO_START_CHECK_DELAY);
}

// Tells which remote cameras show pictures. A requested one that shows none is reported as stalled: its owner's app
// may not be sending anything, what is known about the participant may be out of date (a restarted video comes
// under another endpoint, and a participant may have left unnoticed), or what arrives cannot be decoded. Data alone
// is not enough: a camera that trickles in a little without a single decodable picture leaves a black tile.
async function checkVideoActivity() {
  const connection = state?.connection;
  if (!connection || isCheckingVideoActivity) return;

  // No video comes while the call is connecting, which says nothing about the cameras
  if (connection.connectionState !== 'connected') {
    videoActivityByMid.clear();
    return;
  }

  isCheckingVideoActivity = true;
  let stats: RTCStatsReport;
  try {
    stats = await connection.getStats();
  } finally {
    isCheckingVideoActivity = false;
  }

  const ssrcs = state?.conference?.ssrcs;
  if (!state || state.connection !== connection || !ssrcs) return;

  const framesByMid = new Map<string, number>();
  let hasVideoReports = false;
  stats.forEach((report) => {
    if (report.type !== 'inbound-rtp' || report.kind !== 'video') return;

    hasVideoReports = true;
    if (report.mid !== undefined) {
      framesByMid.set(String(report.mid), Number(report.framesDecoded) || 0);
    }
  });
  // The videos cannot be told apart when the reports come without `mid`. Every camera counts as playing then.
  const canTellActivity = !hasVideoReports || framesByMid.size > 0;

  const heightsByEndpoint = getRemoteVideoHeightsByEndpoint();
  const now = Date.now();
  const cameraMids = new Set<string>();
  const activeUserIds: string[] = [];
  const stalledUserIds: string[] = [];
  let hasRequestChanges = false;
  ssrcs.forEach((ssrc) => {
    if (!ssrc.isVideo || ssrc.isMain || ssrc.isPresentation || ssrc.isRemoved || !ssrc.userId) return;

    const { mid, userId } = ssrc;
    cameraMids.add(mid);

    const frames = framesByMid.get(mid) || 0;
    const activity = videoActivityByMid.get(mid);
    if (!videoStartTimes.has(mid) && (frames > 0 || !canTellActivity)) {
      videoStartTimes.set(mid, now);
      handoverVideoMids.add(mid);
      // TEMP DEBUG: how long a camera took to show its first picture after it was first requested
      debugCallEvent('camera started', { mid, waitedMs: activity ? now - activity.idleSince : undefined });
    }

    if (!heightsByEndpoint[ssrc.endpoint] || !canTellActivity) {
      // Nothing can be told about a video that is not requested, so it keeps its last state
      videoActivityByMid.delete(mid);
    } else if (!activity || frames > activity.frames) {
      videoActivityByMid.set(mid, { frames, idleSince: now });
      if (activity && stalledVideoMids.delete(mid)) {
        videoStartTimes.set(mid, now);
        handoverVideoMids.add(mid);
        // TEMP DEBUG: a stalled camera that shows pictures again, and how long it showed none
        debugCallEvent('camera woke', { mid, idleMs: now - activity.idleSince });
      }
    } else if (
      !stalledVideoMids.has(mid)
      && now - activity.idleSince >= (videoStartTimes.has(mid) ? STALLED_VIDEO_TIMEOUT : UNSTARTED_VIDEO_TIMEOUT)
    ) {
      stalledVideoMids.add(mid);
    }

    if (handoverVideoMids.has(mid) && now - videoStartTimes.get(mid)! >= VIDEO_HANDOVER_DURATION) {
      handoverVideoMids.delete(mid);
      hasRequestChanges = true;
    }

    if (stalledVideoMids.has(mid)) {
      stalledUserIds.push(userId);
    } else if (videoStartTimes.has(mid)) {
      activeUserIds.push(userId);
    }
  });

  [videoActivityByMid, videoStartTimes, handoverVideoMids, stalledVideoMids].forEach((collection) => {
    Array.from(collection.keys()).forEach((mid) => {
      if (!cameraMids.has(mid)) collection.delete(mid);
    });
  });

  const serialized = JSON.stringify([activeUserIds, stalledUserIds]);
  const shouldRepeat = stalledUserIds.length > 0 && now - lastVideoActivityReportTime >= STALLED_VIDEO_REPORT_INTERVAL;
  if (serialized !== serializedVideoActivity || shouldRepeat) {
    serializedVideoActivity = serialized;
    lastVideoActivityReportTime = now;
    state.onUpdate?.({
      '@type': 'updateGroupCallVideoActivity',
      activeUserIds,
      stalledUserIds,
    });
  }

  if (hasRequestChanges) {
    updateRemoteVideoConstraints();
  }
}

// Limits each remote video to the simulcast layer its tile needs. `displayHeights` maps `${userId}_${type}`
// (`type` is `video` or `screen`) to the displayed height in device pixels; `0` stops receiving that video.
export function setGroupCallVideoHeights(displayHeights: Record<string, number>) {
  // TEMP DEBUG
  const debugDisplayHeights = Object.values(displayHeights);
  debugLastDisplayHeights = {
    at: Date.now(),
    total: debugDisplayHeights.length,
    zero: debugDisplayHeights.filter((height) => !(height > 0)).length,
  };
  const heights: Record<string, number> = {};
  Object.keys(displayHeights).forEach((key) => {
    const displayHeight = displayHeights[key];
    heights[key] = displayHeight > 0
      ? GROUP_CALL_VIDEO_HEIGHTS.find((height) => displayHeight <= height * GROUP_CALL_VIDEO_MAX_UPSCALE)
      ?? GROUP_CALL_VIDEO_MAX_HEIGHT
      : 0;
  });

  // A new request is only worth sending when a video is added, dropped or changes its layer. The order alone
  // changes whenever the tiles move.
  const serializedHeights = JSON.stringify(Object.keys(heights).sort().map((key) => [key, heights[key]]));
  if (serializedHeights === serializedRequestedVideoHeights) return;

  requestedVideoHeights = heights;
  serializedRequestedVideoHeights = serializedHeights;
  updateRemoteVideoConstraints();
}

function sendDataChannelMessage(message: GroupCallDataChannelMessage) {
  if (!state?.dataChannel || state.dataChannel.readyState !== 'open') {
    logGroupCall('data channel send skipped', {
      colibriClass: message.colibriClass,
      hasDataChannel: Boolean(state?.dataChannel),
      readyState: state?.dataChannel?.readyState,
    });
    return false;
  }

  const data = JSON.stringify(message);
  state.dataChannel.send(data);

  return true;
}

function updateRemoteVideoConstraints() {
  const heightsByEndpoint = getRemoteVideoHeightsByEndpoint();
  const endpoints = Object.keys(heightsByEndpoint);
  const constraints: Record<string, { minHeight: number; maxHeight: number }> = {};

  // `minHeight` is the lowest layer as in Telegram's own apps (tgcalls `maybeUpdateRemoteVideoConstraints`, which
  // Telegram Desktop gives `Thumbnail` as the minimum of every camera). Their apps switch a camera off while the
  // server tells them nobody needs it (`SenderVideoConstraints` below 180). With `minHeight: 0` many cameras never
  // came for this app although the server listed them as forwarded: likely the server only wakes a sender for a
  // request with a minimum (not proven; the recorder's `camera started` / `camera woke` events tell).
  endpoints.forEach((endpoint) => {
    constraints[endpoint] = {
      minHeight: Math.min(GROUP_CALL_VIDEO_HEIGHTS[0], heightsByEndpoint[endpoint]),
      maxHeight: heightsByEndpoint[endpoint],
    };
  });

  const isSent = sendDataChannelMessage({
    colibriClass: 'ReceiverVideoConstraints',
    defaultConstraints: {
      maxHeight: 0,
    },
    constraints,
    // The server only sends more than the lowest layer of a video that is on stage
    onStageEndpoints: endpoints.filter((endpoint) => heightsByEndpoint[endpoint] > GROUP_CALL_VIDEO_HEIGHTS[0]),
  });
  // TEMP DEBUG
  debugLastConstraints = {
    at: Date.now(),
    isSent,
    // Marks the snapshots of the build that asks with a minimum, to compare with the ones before
    minHeight: GROUP_CALL_VIDEO_HEIGHTS[0],
    endpoints: endpoints.length,
    heights: debugCountValues(Object.values(heightsByEndpoint)),
  };
}

function createDataChannel(connection: RTCPeerConnection) {
  const dataChannel = connection.createDataChannel('data', {
    id: 0,
  });

  dataChannel.onopen = () => {
    debugCallEvent('data channel open'); // TEMP DEBUG
    updateRemoteVideoConstraints();
  };
  // TEMP DEBUG
  dataChannel.onclose = () => {
    debugCallEvent('data channel close');
  };

  dataChannel.onmessage = (e) => {
    if (typeof e.data !== 'string') {
      logGroupCall('data channel non-string message', {
        dataType: typeof e.data,
      });
      return;
    }

    let data: GroupCallDataChannelMessage;
    try {
      data = JSON.parse(e.data) as GroupCallDataChannelMessage;
    } catch (err) {
      logGroupCall('data channel message parse failed', {
        dataLength: e.data.length,
        error: summarizeError(err),
      });
      return;
    }

    // TEMP DEBUG: what the server says over the data channel about the videos it forwards
    debugServerMessageCounts[data.colibriClass] = (debugServerMessageCounts[data.colibriClass] || 0) + 1;
    debugServerMessageSamples[data.colibriClass] = e.data.slice(0, 260);
    if (data.colibriClass === 'LastNEndpointsChangeEvent') {
      debugLastNEndpoints = data.lastNEndpoints;
    } else if (data.colibriClass === 'EndpointConnectivityStatusChangeEvent') {
      debugEndpointActivity.set(data.endpoint, String(data.active) === 'true');
    } else if (data.colibriClass === 'DebugMessage') {
      // One line per endpoint: the layer the server sends (`target`) and the one it would like to send (`ideal`)
      debugServerLayers.clear();
      for (const match of data.message.matchAll(/ssrc=([0-9a-f]+)target=(\S+) ideal=(\S+)/g)) {
        debugServerLayers.set(match[1], `${match[2]}|${match[3]}`);
      }
      debugServerMessageSamples.DebugMessageTail = data.message.slice(-200);
    }

    switch (data.colibriClass) {
      case 'DominantSpeakerEndpointChangeEvent':
        break;
      case 'SenderVideoConstraints':

        break;
      case 'EndpointConnectivityStatusChangeEvent':

        break;
    }
  };

  dataChannel.onerror = (e) => {
    logGroupCall('data channel error', {
      id: dataChannel.id,
      label: dataChannel.label,
      readyState: dataChannel.readyState,
      error: e instanceof ErrorEvent ? e.message : summarizeError(e),
    });
  };

  return dataChannel;
}

async function negotiateParticipants(connection: RTCPeerConnection, conference: Conference) {
  // The sections this offer closes may give their place to new ones once the connection has agreed to it
  const closedSsrcs = conference.ssrcs.filter((ssrc) => ssrc.isRemoved && !ssrc.isRejected);

  await connection.setRemoteDescription({
    type: 'offer',
    sdp: buildSdp(conference),
  });
  const answer = await connection.createAnswer();
  await connection.setLocalDescription(answer);

  closedSsrcs.forEach((ssrc) => {
    // It may have been reopened in the meantime
    if (ssrc.isRemoved) {
      ssrc.isRejected = true;
    }
  });
}

export async function handleUpdateGroupCallParticipants(updatedParticipants: GroupCallParticipant[]) {
  if (!state) {
    logGroupCall('participants update skipped: missing state', {
      participantCount: updatedParticipants.length,
    });
    return;
  }

  const {
    participants, conference, connection, myId,
  } = state;

  debugCallEvent('participants update', { // TEMP DEBUG
    total: updatedParticipants.length,
    withVideo: updatedParticipants.filter((participant) => participant.video && !participant.isLeft).length,
    videoJoined: updatedParticipants.filter((participant) => participant.isVideoJoined).length,
    left: updatedParticipants.filter((participant) => participant.isLeft).length,
    hasTransport: Boolean(conference?.transport),
  });

  if (!participants || !conference || !connection || !conference.ssrcs || !conference.transport || !myId) {
    logGroupCall('participants update skipped: incomplete state', {
      participantCount: updatedParticipants.length,
      hasParticipants: Boolean(participants),
      hasConference: Boolean(conference),
      hasConnection: Boolean(connection),
      hasSsrcs: Boolean(conference?.ssrcs),
      hasTransport: Boolean(conference?.transport),
      myId,
    });
    return;
  }

  // Joined from another client
  if (updatedParticipants.find((participant) => {
    return participant.isSelf
      && participant.source
      !== state?.conference?.ssrcs?.find((l) => l.isMain && !l.isVideo)?.sourceGroups[0].sources[0];
  })) {
    logGroupCall('participants update detected self source mismatch; leaving', {
      participants: updatedParticipants.map(summarizeParticipant),
      mainAudioSource: state?.conference?.ssrcs?.find((l) => l.isMain && !l.isVideo)?.sourceGroups[0].sources[0],
    });
    leaveGroupCall();
    return;
  }

  updatedParticipants.forEach((participant) => {
    if (participant.isSelf) {
      if (participant.isMuted && !participant.canSelfUnmute) {
        // Muted by admin
        toggleStream('audio', false);
        toggleStream('video', false);
        toggleStream('presentation', false);
      }
      return;
    }

    const { isLeft } = participant;
    const isAudioLeft = participant.isMuted || participant.isMutedByMe || isLeft;
    const isVideoLeft = !participant.isVideoJoined || !participant.video || isLeft;
    const isPresentationLeft = !participant.presentation || isLeft;

    let hasVideo = false;
    let hasAudio = false;
    let hasPresentation = false;

    conference.ssrcs!.filter((l) => l.userId === participant.id).forEach((ssrc) => {
      // A participant who joins again gets a new audio source. The previous one brings nothing anymore.
      if (!ssrc.isVideo) {
        const isCurrent = ssrc.sourceGroups[0].sources[0] === participant.source;
        if (isCurrent) {
          hasAudio = true;
        }
        setSsrcRemoved(ssrc, Boolean(isAudioLeft || !isCurrent));
      }

      // A participant who restarts a video gets a new endpoint for it. The previous one brings nothing anymore.
      if (ssrc.isVideo) {
        if (!ssrc.isPresentation) {
          const isCurrent = Boolean(participant.video) && ssrc.endpoint === participant.video.endpoint;
          if (isCurrent) {
            hasVideo = true;
          }
          setSsrcRemoved(ssrc, Boolean(isVideoLeft || !isCurrent));
        }

        if (ssrc.isPresentation) {
          const isCurrent = Boolean(participant.presentation) && ssrc.endpoint === participant.presentation.endpoint;
          if (isCurrent) {
            hasPresentation = true;
          }
          setSsrcRemoved(ssrc, Boolean(isPresentationLeft || !isCurrent));
        }
      }
    });

    if (!isAudioLeft && !hasAudio) {
      state!.lastMid = state!.lastMid + 1;
      logGroupCall('participant audio source added', {
        participant: summarizeParticipant(participant),
        mid: state!.lastMid.toString(),
      });
      debugReusedSections += Number(addSsrc(conference.ssrcs!, {
        userId: participant.id,
        isMain: false,
        endpoint: `audio${participant.source}`,
        isVideo: false,
        sourceGroups: [{
          sources: [participant.source],
        }],
        mid: state!.lastMid.toString(),
      }));
    }

    if (!isVideoLeft && !hasVideo && participant.video) {
      state!.lastMid = state!.lastMid + 1;

      logGroupCall('participant video source added', {
        participant: summarizeParticipant(participant),
        endpoint: participant.video.endpoint,
        mid: state!.lastMid.toString(),
        sourceGroups: participant.video.sourceGroups,
      });
      debugReusedSections += Number(addSsrc(conference.ssrcs!, {
        userId: participant.id,
        isMain: false,
        endpoint: participant.video.endpoint,
        isVideo: true,
        sourceGroups: participant.video.sourceGroups,
        mid: state!.lastMid.toString(),
      }));
    }

    if (!isPresentationLeft && !hasPresentation && participant.presentation) {
      state!.lastMid = state!.lastMid + 1;
      logGroupCall('participant presentation source added', {
        participant: summarizeParticipant(participant),
        endpoint: participant.presentation.endpoint,
        mid: state!.lastMid.toString(),
        sourceGroups: participant.presentation.sourceGroups,
      });
      debugReusedSections += Number(addSsrc(conference.ssrcs!, {
        isPresentation: true,
        userId: participant.id,
        isMain: false,
        endpoint: participant.presentation.endpoint,
        isVideo: true,
        sourceGroups: participant.presentation.sourceGroups,
        mid: state!.lastMid.toString(),
      }));
    }
  });

  if (state.updatingParticipantsQueue) {
    state.updatingParticipantsQueue.push(conference);
    return;
  } else {
    state.updatingParticipantsQueue = [];
  }

  const debugNegotiationStart = performance.now(); // TEMP DEBUG

  try {
    await negotiateParticipants(connection, conference as Conference);
    debugCallEvent('negotiated', { // TEMP DEBUG
      ms: Math.round(performance.now() - debugNegotiationStart),
      participants: updatedParticipants.length,
      sections: conference.ssrcs.length,
      closed: conference.ssrcs.filter((ssrc) => ssrc.isRemoved).length,
      reused: debugReusedSections,
    });
    debugReusedSections = 0;
    updateRemoteVideoConstraints();

    updateGroupCallStreams(myId);
    if (state.updatingParticipantsQueue.length > 0) {
      for (const newConference of state.updatingParticipantsQueue) {
        await negotiateParticipants(connection, newConference as Conference);
        updateRemoteVideoConstraints();
        updateGroupCallStreams(myId);
      }
    }
  } catch (e) {
    logGroupCall('participants negotiation failed', {
      error: summarizeError(e),
      connection: summarizeConnection(connection),
    });
  } finally {
    if (state) {
      state.updatingParticipantsQueue = undefined;
    }
  }
}
//
// function sendDataChannelMessage(message: GroupCallDataChannelMessage) {
//   if (!state || !state.dataChannel || state.dataChannel.readyState !== 'open') {
//     return;
//   }
//
//   // console.log('SEND!', message);
//   state.dataChannel.send(JSON.stringify(message));
// }

export async function handleUpdateGroupCallConnection(data: GroupCallConnectionData, isPresentation: boolean) {
  if (!state) {
    logGroupCall('connection update skipped: missing state', {
      isPresentation,
      data: summarizeConnectionData(data),
    });
    return;
  }

  const conference = isPresentation ? state.screenshareConference : state.conference;
  const connection = isPresentation ? state.screenshareConnection : state.connection;

  if (!conference || !connection || !conference.ssrcs) {
    logGroupCall('connection update skipped: incomplete state', {
      isPresentation,
      hasConference: Boolean(conference),
      hasConnection: Boolean(connection),
      hasSsrcs: Boolean(conference?.ssrcs),
      data: summarizeConnectionData(data),
    });
    return;
  }

  const newConference: Conference = {
    ...conference,
    ssrcs: conference.ssrcs,
    transport: data.transport,
    sessionId: Date.now(),
    audioExtensions: data.audio?.['rtp-hdrexts'] || conference.audioExtensions || [],
    audioPayloadTypes: data.audio?.['payload-types'] || conference.audioPayloadTypes || [],
    videoExtensions: data.video['rtp-hdrexts'],
    // These codecs require a 90 kHz RTP clock, even when the server advertises another rate
    videoPayloadTypes: data.video['payload-types'].map((payloadType) => ({
      ...payloadType,
      clockrate: VIDEO_CODECS_WITH_FIXED_CLOCK_RATE.has(payloadType.name.toUpperCase())
        ? VIDEO_RTP_CLOCK_RATE : payloadType.clockrate,
      channels: 0,
    })),
  };

  state = {
    ...state,
    ...(!isPresentation ? { conference: newConference } : { screenshareConference: newConference }),
  };

  try {
    const sdp = buildSdp(newConference, true, isPresentation);
    await connection.setRemoteDescription({
      type: 'answer',
      sdp,
    });
    // state.resolveTest();
    // state.test = true;
  } catch (e) {
    logGroupCall('server answer apply failed', {
      isPresentation,
      error: summarizeError(e),
      connection: summarizeConnection(connection),
    });
  }
}

function handleTrack(e: RTCTrackEvent) {
  if (!state || !state.audioElement || !state.audioContext || !state.mediaStream) {
    logGroupCall('remote track skipped: incomplete state', {
      track: summarizeTrack(e.track),
      streamCount: e.streams.length,
      hasState: Boolean(state),
      hasAudioElement: Boolean(state?.audioElement),
      hasAudioContext: Boolean(state?.audioContext),
      hasMediaStream: Boolean(state?.mediaStream),
    });
    return;
  }
  const ssrc = state.conference?.ssrcs?.find((l) => l.mid === e.transceiver.mid);
  if (!ssrc) {
    logGroupCall('remote track skipped: no matching ssrc', {
      track: summarizeTrack(e.track),
      mid: e.transceiver.mid,
      endpoint: e.track.id,
      conference: summarizeConference(state.conference),
    });
    return;
  }
  if (!ssrc.userId) return;

  const { userId, isPresentation } = ssrc;
  const participant = state.participants?.find((p) => p.id === userId);

  const streamType = (e.track.kind === 'video' ? (isPresentation ? 'presentation' : 'video') : 'audio');
  // Keep each participant isolated even when remote tracks share a default stream
  const stream = new MediaStream([e.track]);

  e.track.onended = () => {
    logGroupCall('remote track ended', {
      userId,
      streamType,
      track: summarizeTrack(e.track),
    });
    if (state?.streams?.[userId]?.[streamType] !== stream) return;

    if (streamType === 'audio') {
      state.participantFunctions?.[userId]?.dispose?.();
      delete state.participantFunctions?.[userId];
    }
    delete state?.streams?.[userId][streamType];
    updateGroupCallStreams(userId);
  };
  e.track.onmute = () => undefined;
  // A track is unmuted when its first data comes
  e.track.onunmute = e.track.kind === 'video' ? scheduleVideoActivityCheck : () => undefined;

  if (e.track.kind === 'audio') {
    const { audioContext } = state;
    state.participantFunctions?.[userId]?.dispose?.();
    const source = audioContext.createMediaStreamSource(stream);

    const gainNode = audioContext.createGain();
    gainNode.gain.value = (participant?.volume || 10000) / 10000;

    const muteNode = audioContext.createGain();
    muteNode.gain.value = state.isSpeakerDisabled ? 0 : 1;

    const analyser = audioContext.createAnalyser();
    analyser.minDecibels = -100;
    analyser.maxDecibels = -30;
    analyser.smoothingTimeConstant = 0.05;
    analyser.fftSize = 1024;

    source.connect(analyser).connect(muteNode).connect(gainNode).connect(audioContext.destination);

    // https://stackoverflow.com/questions/41784137/webrtc-doesnt-work-with-audiocontext#comment117600018_41784241
    const test = new Audio();
    test.srcObject = stream;
    // test.srcObject = source.mediaStream;
    test.muted = true;
    test.remove();

    state = {
      ...state,
      participantFunctions: {
        ...state.participantFunctions,
        [userId]: {
          ...state.participantFunctions?.[userId],
          setVolume: (volume: number) => {
            gainNode.gain.value = volume > 1 ? volume * 2 : volume;
          },
          toggleMute: (muted?: boolean) => {
            muteNode.gain.value = muted ? 0 : 1;
          },
          getCurrentAmplitude: () => {
            const array = new Uint8Array(analyser.frequencyBinCount);
            analyser.getByteFrequencyData(array);
            return getAmplitude(array, 1.5);
          },
          dispose: () => {
            source.disconnect();
            analyser.disconnect();
            muteNode.disconnect();
            gainNode.disconnect();
          },
        },
      },
    };
  }

  state = {
    ...state,
    streams: {
      ...state.streams,
      [userId]: {
        ...state.streams?.[userId],
        [streamType]: stream,
      },
    },
  };

  updateGroupCallStreams(userId);
}

function initializeConnection(
  streams: MediaStream[],
  resolve: (payload?: JoinGroupCallPayload) => void,
  isPresentation = false,
) {
  const connection = new RTCPeerConnection();

  const dataChannel = isPresentation ? undefined : createDataChannel(connection);

  streams.forEach((stream) => stream.getTracks().forEach((track) => {
    connection.addTrack(track, stream);
  }));

  if (!isPresentation) {
    // TEMP DEBUG
    connection.onconnectionstatechange = () => {
      debugCallEvent('connection state', { state: connection.connectionState });
    };
    connection.oniceconnectionstatechange = () => {
      const connectionState = connection.iceConnectionState;
      debugCallEvent('ice state', { state: connectionState }); // TEMP DEBUG
      if (connectionState === 'connected' || connectionState === 'completed') {
        updateConnectionState('connected');
      } else if (connectionState === 'checking' || connectionState === 'new') {
        updateConnectionState('connecting');
      } else if (connection.iceConnectionState === 'disconnected') {
        updateConnectionState('reconnecting');
      } else if (connectionState === 'failed') {
        updateConnectionState('failed');
      }
    };
    // The connection as a whole can fail while its ICE state still says it is reconnecting
    connection.addEventListener('connectionstatechange', () => {
      if (connection.connectionState === 'failed' && state?.connection === connection) {
        updateConnectionState('failed');
      }
    });
  }
  connection.ontrack = handleTrack;
  connection.onnegotiationneeded = async () => {
    if (!state) return;

    const { myId } = state;

    if (!myId) {
      return;
    }
    let offer = await connection.createOffer({
      offerToReceiveVideo: true,
      offerToReceiveAudio: !isPresentation,
    });
    if (isPresentation && offer.sdp) {
      offer = {
        ...offer,
        sdp: mungePresentationOfferSdp(offer.sdp),
      };
    }
    logGroupCall('local offer created', {
      isPresentation,
      sdp: offer.sdp ? summarizeSdp(offer.sdp, true) : undefined,
    });

    await connection.setLocalDescription(offer);
    if (!offer.sdp) {
      return;
    }

    const sdp = parseSdp(offer);
    if (!sdp) {
      logGroupCall('local offer parse failed', {
        isPresentation,
      });
      resolve(undefined);
      return;
    }

    if (isPresentation && !sdp.ssrc) {
      sdp.ssrc = getPresentationSourceFromVideoGroups(sdp['ssrc-groups']);
    }

    const audioSsrc: Ssrc | undefined = !isPresentation ? {
      userId: '',
      sourceGroups: [
        {
          sources: [sdp.ssrc || 0],
        },
      ],
      isRemoved: isPresentation,
      isMain: true,
      isVideo: false,
      isPresentation,
      endpoint: isPresentation ? '1' : '0',
      mid: isPresentation ? '1' : '0',
    } : undefined;

    const videoSsrc: Ssrc | undefined = sdp['ssrc-groups'] && {
      isPresentation,
      userId: '',
      sourceGroups: sdp['ssrc-groups'],
      isMain: true,
      isVideo: true,
      endpoint: isPresentation ? '0' : '1',
      mid: isPresentation ? '0' : '1',
    };

    const conference = isPresentation ? state.screenshareConference : state.conference;

    const ssrcs: Ssrc[] = [];
    if (isPresentation) {
      if (videoSsrc) ssrcs.push(videoSsrc);
      if (audioSsrc) ssrcs.push(audioSsrc);
    } else {
      if (audioSsrc) ssrcs.push(audioSsrc);
      if (videoSsrc) ssrcs.push(videoSsrc);
    }

    const audioStream = streams.find((l) => l.getTracks()[0].kind === 'audio');
    const videoStream = streams.find((l) => l.getTracks()[0].kind === 'video');

    state = {
      ...state,
      ...(!isPresentation ? {
        conference: {
          ...conference,
          ssrcs,
        },
      } : {
        screenshareConference: {
          ...conference,
          ssrcs,
        },
      }),
      streams: {
        ...state.streams,
        [myId]: {
          ...state.streams?.[myId],
          ...(audioStream && { audio: audioStream }),
          ...(!isPresentation && videoStream ? { video: videoStream } : { presentation: videoStream }),
        },
      },
    };

    updateGroupCallStreams(myId);

    resolve(sdp);
  };

  return { connection, dataChannel };
}

export async function startSharingScreen(): Promise<JoinGroupCallPayload | undefined> {
  if (!state) {
    logGroupCall('start sharing screen skipped: missing state');
    return undefined;
  }

  try {
    const stream: MediaStream | undefined = await getUserStream('presentation');

    if (!stream) {
      logGroupCall('start sharing screen failed: missing stream');
      return undefined;
    }

    stream.getTracks()[0].onended = () => {
      if (state && state.myId) {
        logGroupCall('screen sharing track ended', {
          myId: state.myId,
          stream: summarizeStream(stream),
        });
        delete state.streams?.[state.myId].presentation;
        updateGroupCallStreams(state.myId);
        leavePresentation();
      }
    };

    return await new Promise((resolve) => {
      const { connection, dataChannel } = initializeConnection([stream], resolve, true);
      state = {
        ...state!,
        screenshareConnection: connection,
        screenshareDataChannel: dataChannel,
      };
    });
  } catch (e) {
    logGroupCall('start sharing screen failed', {
      error: summarizeError(e),
    });
    return undefined;
  }
}

export function joinGroupCall(
  myId: string,
  audioContext: AudioContext,
  audioElement: HTMLAudioElement,
  onUpdate: (...args: any[]) => void,
): Promise<JoinGroupCallPayload | undefined> {
  if (state) {
    throw Error('Already in call');
  }

  logGroupCall('join', {
    myId,
    audioContextState: audioContext.state,
  });
  updateConnectionState('connecting');

  const mediaStream = new MediaStream();
  audioElement.srcObject = mediaStream;
  safePlay(audioElement);

  state = {
    onUpdate,
    participants: [],
    myId,
    speaking: {},
    silence: silence(audioContext),
    black: black({ width: 640, height: 480 }),
    // @ts-ignore
    analyserInterval: setInterval(analyzeAmplitudes, 1000),
    stalledVideoInterval: window.setInterval(checkVideoActivity, VIDEO_ACTIVITY_CHECK_INTERVAL),
    audioElement,
    // destination,
    audioContext,
    mediaStream,
    lastMid: DEFAULT_MID,
  };
  startDebugCallReports(buildDebugCallSnapshot); // TEMP DEBUG
  void applySpeakerPreference(audioContext);

  // Prepare microphone
  void getUserStream('audio').catch((err) => {
    logGroupCall('initial microphone preparation failed', {
      error: summarizeError(err),
    });
  });

  return new Promise((resolve) => {
    state = {
      ...state!,
      ...initializeConnection([state!.silence!, state!.black!], resolve),
    };
  });
}
