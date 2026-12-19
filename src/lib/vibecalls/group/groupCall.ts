import type { E2eCallMediaKind } from '../../tde2e/e2eCall';
import type { Conference, Ssrc } from '../sdp/buildSdp';
import type {
  GroupCallConnectionData, GroupCallConnectionState, GroupCallParticipant, JoinGroupCallPayload, PayloadType,
  StreamType,
} from '../types';
import type { GroupCallDataChannelMessage } from './dataChannelMessages';

import { DEBUG_CALLS } from '../../../config';
import { logDebugMessage } from '../../../util/debugConsole';
import Deferred from '../../../util/Deferred';
import { omit } from '../../../util/iteratees';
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
// What asking for a device that is not there fails with
const MISSING_DEVICE_ERRORS = new Set(['OverconstrainedError', 'NotFoundError']);
// How long one's own camera is given to bring its first picture
const CAMERA_START_TIMEOUT = 5000;
// The stalled cameras are reported again this often, which gets the info about their owners refreshed
const STALLED_VIDEO_REPORT_INTERVAL = 10000;
const VIDEO_RTP_CLOCK_RATE = 90000;
const VIDEO_CODECS_WITH_FIXED_CLOCK_RATE = new Set(['VP8', 'VP9', 'H264']);
// Telegram's apps drop the encrypted frames of other codecs (tgcalls `encryptGroupVideoFrame`)
const E2E_VIDEO_CODECS = new Set(['VP8', 'H264']);
// Out-of-band H264 parameters make the browser put them into key frames, which then fail to decrypt
const H264_SPROP_PARAMETER = 'sprop-parameter-sets';
// How often one's own volume is given to the encryption, which sends it within the sound
const E2E_AUDIO_LEVEL_INTERVAL = 100;
// The others' volumes in an encrypted call come with their sound. One whose sound stops is not speaking anymore.
const E2E_AUDIO_LEVEL_TIMEOUT = 1000;

type E2eCall = typeof import('../../tde2e/e2eCall');

// The state of one joined call. Each call has its own connections, media, timers and requested videos, so that several
// can run side by side.
type GroupCallState = {
  // The key of the call in `callStates`
  callId: string;
  // Set as the call is left. A step that was waiting on something goes no further then.
  isLeft?: boolean;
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
  // Gets the updates of the call, each with the call's current ID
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
  // The end-to-end encryption of a conference call
  e2e?: E2eCall;
  e2eReceivers?: WeakSet<RTCRtpReceiver>;
  e2eAudioLevelInterval?: number;
  lastE2eAudioLevel?: number;
  // When each participant's volume last came
  e2eAudioLevelTimes?: Record<string, number>;
  // Requested layer height by `${userId}_${type}`; while unset, every remote video is requested at full height
  requestedVideoHeights?: Record<string, number>;
  serializedRequestedVideoHeights?: string;
  // Decoded pictures of each requested remote camera by `mid`, and since when their number has not grown
  videoActivityByMid: Map<string, { frames: number; idleSince: number }>;
  // When each remote camera, by `mid`, has last started to show pictures
  videoStartTimes: Map<string, number>;
  // Started cameras that are still requested on their own, see `VIDEO_HANDOVER_DURATION`
  handoverVideoMids: Set<string>;
  // Requested remote cameras, by `mid`, that show no pictures
  stalledVideoMids: Set<string>;
  isCheckingVideoActivity?: boolean;
  videoActivityCheckTimeout?: number;
  serializedVideoActivity?: string;
  lastVideoActivityReportTime: number;
};

type RequestedVideoHeights = Pick<GroupCallState, 'requestedVideoHeights' | 'serializedRequestedVideoHeights'>;

// The joined calls by their IDs
const callStates = new Map<string, GroupCallState>();
// The video heights the UI asks for before its call is joined, which the call takes as it is joined
const pendingVideoHeights = new Map<string, RequestedVideoHeights>();
// The devices and the processing picked in the call's options. They outlast a call, and unset means the default.
const mediaPreferences: {
  microphoneId?: string;
  cameraId?: string;
  speakerId?: string;
  isNoiseSuppressionOff?: boolean;
} = {};
function logGroupCall<Data extends object>(callId: string, message: string, data?: Data) {
  if (!DEBUG_CALLS) return;

  logDebugMessage('debug', `[GroupCall ${callId}] ${message}`, data || {});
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

// The video codecs of an encrypted call, with their retransmission. VP8 goes first, which makes it the one sent: frames
// of H264 need more care to stay decodable when encrypted. H264 still comes from Telegram's apps, which prefer it.
function filterE2eVideoPayloadTypes(payloadTypes: PayloadType[]) {
  const codecs = payloadTypes.filter(({ name }) => E2E_VIDEO_CODECS.has(name.toUpperCase()))
    .sort((a, b) => Number(b.name.toUpperCase() === 'VP8') - Number(a.name.toUpperCase() === 'VP8'))
    .map((payloadType) => (payloadType.parameters?.[H264_SPROP_PARAMETER] === undefined ? payloadType : {
      ...payloadType,
      parameters: omit(payloadType.parameters, [H264_SPROP_PARAMETER]),
    }));
  const codecIds = new Set(codecs.map(({ id }) => id));
  const retransmissions = payloadTypes.filter(({ name, parameters }) => (
    name.toUpperCase() === 'RTX' && codecIds.has(Number(parameters?.apt))
  ));

  return [...codecs, ...retransmissions];
}

function mungePresentationOfferSdp(state: GroupCallState, sdp: string) {
  const videoPayloadTypes = state.conference?.videoPayloadTypes;
  const videoExtensions = state.conference?.videoExtensions;

  if (!videoPayloadTypes?.length) {
    logGroupCall(state.callId, 'presentation offer munge skipped: missing protocol video params', {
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

export function toggleSpeaker(callId: string) {
  const state = callStates.get(callId);
  if (!state) {
    return;
  }

  state.isSpeakerDisabled = !state.isSpeakerDisabled;
  state.onUpdate?.({
    '@type': 'updateGroupCallConnectionState',
    groupCallId: state.callId,
    connectionState: 'connected',
    isSpeakerDisabled: state.isSpeakerDisabled,
  });
  if (state.participantFunctions) {
    Object.values(state.participantFunctions).forEach((l) => {
      l.toggleMute?.(Boolean(state.isSpeakerDisabled));
    });
  }
}

function leavePresentation(state: GroupCallState, isFromToggle?: boolean) {
  state.screenshareDataChannel?.close();
  state.screenshareConnection?.close();

  if (!isFromToggle) {
    state.onUpdate?.({
      '@type': 'updateGroupCallLeavePresentation',
      groupCallId: state.callId,
    });
  }
}

export function toggleNoiseSuppression(callId: string) {
  const state = callStates.get(callId);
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
async function applySpeakerPreference(state: GroupCallState, isChange?: boolean) {
  const { speakerId } = mediaPreferences;
  if (!CAN_CHOOSE_SPEAKER || !state.audioContext || (!speakerId && !isChange)) return;

  try {
    await (state.audioContext as AudioContextWithSink).setSinkId!(speakerId || '');
  } catch (err) {
    logGroupCall(state.callId, 'speaker change failed', {
      error: summarizeError(err),
    });
  }
}

// The picked devices and processing are one's own, so they apply to every joined call
export async function setGroupCallSpeaker(deviceId?: string) {
  mediaPreferences.speakerId = deviceId;
  await Promise.all(Array.from(callStates.values(), (state) => applySpeakerPreference(state, true)));
}

export function setGroupCallNoiseSuppression(isEnabled: boolean) {
  mediaPreferences.isNoiseSuppressionOff = !isEnabled;

  callStates.forEach((state) => {
    const track = state.audioStream?.getAudioTracks()[0];
    if (!track || !IS_NOISE_SUPPRESSION_SUPPORTED) return;

    track.applyConstraints({ ...track.getConstraints(), noiseSuppression: isEnabled }).catch((err) => {
      logGroupCall(state.callId, 'noise suppression change failed', {
        error: summarizeError(err),
      });
    });
  });
}

// Takes one's own microphone in every call from the picked device. While muted, the next unmute takes it.
export async function switchGroupCallMicrophone(deviceId?: string) {
  mediaPreferences.microphoneId = deviceId;
  await Promise.all(Array.from(callStates.values(), switchMicrophone));
}

async function switchMicrophone(state: GroupCallState) {
  if (!state.myId || !state.connection || !state.streams) return;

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
    const newStream: MediaStream = await getUserStream(state, 'audio');
    if (state.isLeft || state.connection !== connection) {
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
    updateGroupCallStreams(state, myId);
  } catch (err) {
    if (!state.isLeft && !state.audioStream) state.audioStream = oldStream;
    logGroupCall(state.callId, 'microphone change failed', {
      error: summarizeError(err),
    });
  }
}

// Takes one's own camera in every call from the picked device. While the camera is off, the next one turned on is the
// picked one.
export async function switchGroupCallCamera(deviceId?: string) {
  mediaPreferences.cameraId = deviceId;
  await Promise.all(Array.from(callStates.values(), switchCamera));
}

async function switchCamera(state: GroupCallState) {
  if (!state.myId || !state.connection || !state.streams) return;

  const { myId, connection } = state;
  const oldTrack = state.streams[myId]?.video?.getVideoTracks()[0];
  if (!oldTrack?.enabled) return;

  const sender = connection.getSenders().find((l) => l.track?.id === oldTrack.id);
  if (!sender) return;

  try {
    const newStream: MediaStream = await getUserStream(state, 'video');
    if (state.isLeft || state.connection !== connection) {
      newStream.getTracks().forEach((track) => track.stop());
      return;
    }

    await sender.replaceTrack(newStream.getVideoTracks()[0]);
    state.streams[myId].video = newStream;
    state.facingMode = 'user';
    oldTrack.stop();
    updateGroupCallStreams(state, myId);
  } catch (err) {
    logGroupCall(state.callId, 'camera change failed', {
      error: summarizeError(err),
    });
  }
}

export function getUserStreams(callId: string, userId: string) {
  return callStates.get(callId)?.streams?.[userId];
}

export function setVolume(callId: string, userId: string, volume: number) {
  const participantFunctions = callStates.get(callId)?.participantFunctions?.[userId];
  if (!participantFunctions) return;
  participantFunctions.setVolume?.(volume);
}

export function isStreamEnabled(callId: string, streamType: StreamType, userId?: string) {
  const id = userId || callStates.get(callId)?.myId;
  const stream = id && getUserStreams(callId, id)?.[streamType];
  if (!stream) return false;

  return stream.getTracks()[0]?.enabled;
}

function updateGroupCallStreams(state: GroupCallState, userId: string) {
  state.onUpdate?.({
    '@type': 'updateGroupCallStreams',
    groupCallId: state.callId,
    userId,
    hasAudioStream: isStreamEnabled(state.callId, 'audio', userId),
    hasVideoStream: isStreamEnabled(state.callId, 'video', userId),
    hasPresentationStream: isStreamEnabled(state.callId, 'presentation', userId),
    amplitude: state.speaking?.[userId],
  });
}

async function getUserStream(state: GroupCallState, streamType: StreamType, facing: VideoFacingModeEnum = 'user') {
  if (streamType === 'audio' && state.audioStream) {
    return state.audioStream;
  }

  if (streamType === 'presentation') {
    return (navigator.mediaDevices as any).getDisplayMedia({
      audio: false,
      video: true,
    });
  }

  // A picked device is asked for as `exact`: as `ideal`, Chromium takes the system's default device instead.
  // When the picked device is gone, the default one is taken.
  const { microphoneId, cameraId, isNoiseSuppressionOff } = mediaPreferences;
  const deviceId = streamType === 'audio' ? microphoneId : (facing === 'user' ? cameraId : undefined);
  const buildConstraints = (pickedId?: string): MediaStreamConstraints => ({
    audio: streamType === 'audio' ? {
      // @ts-ignore
      ...(IS_ECHO_CANCELLATION_SUPPORTED && { echoCancellation: true }),
      ...(IS_NOISE_SUPPRESSION_SUPPORTED && { noiseSuppression: !isNoiseSuppressionOff }),
      deviceId: pickedId ? { exact: pickedId } : undefined,
    } : false,
    video: streamType === 'video' ? (pickedId ? {
      deviceId: { exact: pickedId },
    } : {
      facingMode: facing,
    }) : false,
  });

  let media: MediaStream;
  try {
    media = await navigator.mediaDevices.getUserMedia(buildConstraints(deviceId));
  } catch (err) {
    if (!deviceId || !(err instanceof DOMException) || !MISSING_DEVICE_ERRORS.has(err.name)) throw err;

    media = await navigator.mediaDevices.getUserMedia(buildConstraints());
  }

  if (!state.isLeft && streamType === 'audio') {
    state.audioStream = media;
  }

  if (streamType === 'video') {
    const vid = document.createElement('video');
    vid.srcObject = media;

    // Some cameras, such as a virtual camera with nothing behind it, open but never bring a picture
    const deferred = new Deferred<boolean>();
    vid.oncanplay = () => deferred.resolve(true);
    const timeout = window.setTimeout(() => deferred.resolve(false), CAMERA_START_TIMEOUT);
    const hasPicture = await deferred.promise;
    window.clearTimeout(timeout);
    if (!hasPicture) {
      media.getTracks().forEach((track) => track.stop());
      throw new Error('The camera brings no picture');
    }
  }

  return media;
}

export async function switchCameraInput(callId: string) {
  const state = callStates.get(callId);
  if (!state?.myId || !state.connection || !state.streams || !state.facingMode) {
    return;
  }

  const stream = getUserStreams(callId, state.myId)?.video;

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
    const newStream = await getUserStream(state, 'video', state.facingMode);

    await sender.replaceTrack(newStream.getTracks()[0]);
    state.streams[state.myId].video = newStream;
  } catch (err) {
    logGroupCall(callId, 'switch camera failed', {
      error: summarizeError(err),
    });
  }
}

export async function toggleStream(callId: string, streamType: StreamType, value: boolean | undefined = undefined) {
  const state = callStates.get(callId);
  if (!state || !state.myId || !state.connection || !state.streams) {
    logGroupCall(callId, 'toggle stream skipped: missing state', {
      streamType,
      hasState: Boolean(state),
    });
    return;
  }

  const stream = getUserStreams(callId, state.myId)?.[streamType];
  if (!stream) {
    logGroupCall(callId, 'toggle stream skipped: missing stream', {
      streamType,
      myId: state.myId,
    });
    return;
  }

  const track = stream.getTracks()[0];

  if (!track) {
    logGroupCall(callId, 'toggle stream skipped: missing track', {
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
    logGroupCall(callId, 'toggle stream skipped: missing sender', {
      streamType,
      track: summarizeTrack(track),
    });
    return;
  }

  value = value === undefined ? !track.enabled : value;

  try {
    if (value && !track.enabled) {
      const newStream = await getUserStream(state, streamType);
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

        Object.assign(state, {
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
        });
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
    updateGroupCallStreams(state, state.myId);
    if (streamType === 'presentation' && !value) leavePresentation(state, true);
  } catch (e) {
    logGroupCall(callId, 'toggle stream failed', {
      streamType,
      shouldEnable: value,
      error: summarizeError(e),
    });
  }
}

function updateConnectionState(state: GroupCallState, connectionState: GroupCallConnectionState) {
  logGroupCall(state.callId, 'connection state update', {
    connectionState,
  });
  state.onUpdate?.({
    '@type': 'updateGroupCallConnectionState',
    groupCallId: state.callId,
    connectionState,
  });
}

export function leaveGroupCall(callId: string) {
  const state = callStates.get(callId);
  if (!state) {
    return;
  }

  logGroupCall(callId, 'leave', {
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
  leavePresentation(state, true);
  state.dataChannel?.close();
  state.connection?.close();
  updateConnectionState(state, 'disconnected');

  if (state.analyserInterval) {
    clearInterval(state.analyserInterval);
  }
  if (state.stalledVideoInterval) {
    clearInterval(state.stalledVideoInterval);
  }
  if (state.e2eAudioLevelInterval) {
    clearInterval(state.e2eAudioLevelInterval);
  }
  // Only the call that has the encryption stops it
  state.e2e?.stopE2eCall().catch((err) => {
    logGroupCall(callId, 'encryption stop failed', {
      error: summarizeError(err),
    });
  });
  if (state.videoActivityCheckTimeout) {
    clearTimeout(state.videoActivityCheckTimeout);
    state.videoActivityCheckTimeout = undefined;
  }
  if (state.participantFunctions) {
    Object.values(state.participantFunctions).forEach(({ dispose }) => {
      dispose?.();
    });
  }

  // A call that is joined again at once goes on asking for the video it showed
  if (state.requestedVideoHeights) {
    pendingVideoHeights.set(state.callId, {
      requestedVideoHeights: state.requestedVideoHeights,
      serializedRequestedVideoHeights: state.serializedRequestedVideoHeights,
    });
  }

  // What is still running for the call tells nothing anymore
  state.isLeft = true;
  state.onUpdate = undefined;
  callStates.delete(callId);
}

function analyzeAmplitudes(state: GroupCallState) {
  if (!state.participantFunctions) return;

  const { e2eAudioLevelTimes } = state;
  if (e2eAudioLevelTimes) {
    const now = Date.now();
    Object.keys(e2eAudioLevelTimes).forEach((id) => {
      if (now - e2eAudioLevelTimes[id] < E2E_AUDIO_LEVEL_TIMEOUT) return;

      delete e2eAudioLevelTimes[id];
      updateAmplitude(state, id, 0);
    });
  }

  Object.keys(state.participantFunctions).forEach((id) => {
    // In an encrypted call the others' volumes come with their sound, see `setGroupCallAudioLevels`
    if (e2eAudioLevelTimes && id !== state.myId) return;

    const participantFunctions = state.participantFunctions![id];
    if (!participantFunctions) return;

    const { getCurrentAmplitude } = participantFunctions;

    if (getCurrentAmplitude) {
      updateAmplitude(state, id, getCurrentAmplitude());
    }
  });
}

function updateAmplitude(state: GroupCallState, userId: string, amplitude: number) {
  const prevAmplitude = state.speaking![userId] || 0;
  state.speaking![userId] = amplitude;
  if ((amplitude > THRESHOLD && prevAmplitude <= THRESHOLD)
    || (amplitude <= THRESHOLD && prevAmplitude > THRESHOLD)) {
    updateGroupCallStreams(state, userId);
  }
}

// The volumes (0..1) of the others in an encrypted call, which come within their sound. Telegram's apps ignore the
// level in the RTP header of such a call, so the speaking indicators follow these. Only the encrypted call has them.
export function setGroupCallAudioLevels(callId: string, levels: Record<string, number>) {
  const state = callStates.get(callId);
  if (!state?.e2eAudioLevelTimes) return;

  const { e2eAudioLevelTimes } = state;

  const now = Date.now();
  Object.keys(levels).forEach((id) => {
    e2eAudioLevelTimes[id] = now;
    updateAmplitude(state, id, levels[id]);
  });
}

// One's own volume goes to the others within the encrypted sound, where their speaking indicators take it from
function sendE2eAudioLevel(state: GroupCallState) {
  if (!state.e2e || !state.myId) return;

  const level = isStreamEnabled(state.callId, 'audio')
    ? state.participantFunctions?.[state.myId]?.getCurrentAmplitude?.() || 0 : 0;
  // Silence is told once
  if (!level && !state.lastE2eAudioLevel) return;

  state.lastE2eAudioLevel = level;
  state.e2e.setE2eAudioLevel({ level, isSpeech: level > THRESHOLD });
}

function getRemoteVideoHeightsByEndpoint(state: GroupCallState) {
  const heights: Record<string, number> = {};
  const videoSsrcs = (state.conference?.ssrcs || [])
    .filter((ssrc) => ssrc.isVideo && !ssrc.isRemoved && ssrc.userId && ssrc.endpoint);
  const {
    requestedVideoHeights, videoStartTimes, handoverVideoMids, stalledVideoMids,
  } = state;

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
    const height = requestedVideoHeights[key];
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

function scheduleVideoActivityCheck(state: GroupCallState) {
  if (state.videoActivityCheckTimeout) return;

  state.videoActivityCheckTimeout = window.setTimeout(() => {
    state.videoActivityCheckTimeout = undefined;
    void checkVideoActivity(state);
  }, VIDEO_START_CHECK_DELAY);
}

// Tells which remote cameras show pictures. A requested one that shows none is reported as stalled: its owner's app
// may not be sending anything, what is known about the participant may be out of date (a restarted video comes
// under another endpoint, and a participant may have left unnoticed), or what arrives cannot be decoded. Data alone
// is not enough: a camera that trickles in a little without a single decodable picture leaves a black tile.
async function checkVideoActivity(state: GroupCallState) {
  const {
    connection, videoActivityByMid, videoStartTimes, handoverVideoMids, stalledVideoMids,
  } = state;
  if (!connection || state.isCheckingVideoActivity) return;

  // No video comes while the call is connecting, which says nothing about the cameras
  if (connection.connectionState !== 'connected') {
    videoActivityByMid.clear();
    return;
  }

  state.isCheckingVideoActivity = true;
  let stats: RTCStatsReport;
  try {
    stats = await connection.getStats();
  } finally {
    state.isCheckingVideoActivity = false;
  }

  const ssrcs = state.conference?.ssrcs;
  if (state.isLeft || state.connection !== connection || !ssrcs) return;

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

  const heightsByEndpoint = getRemoteVideoHeightsByEndpoint(state);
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
    }

    if (!heightsByEndpoint[ssrc.endpoint] || !canTellActivity) {
      // Nothing can be told about a video that is not requested, so it keeps its last state
      videoActivityByMid.delete(mid);
    } else if (!activity || frames > activity.frames) {
      videoActivityByMid.set(mid, { frames, idleSince: now });
      if (activity && stalledVideoMids.delete(mid)) {
        videoStartTimes.set(mid, now);
        handoverVideoMids.add(mid);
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
  const shouldRepeat = stalledUserIds.length > 0
    && now - state.lastVideoActivityReportTime >= STALLED_VIDEO_REPORT_INTERVAL;
  if (serialized !== state.serializedVideoActivity || shouldRepeat) {
    state.serializedVideoActivity = serialized;
    state.lastVideoActivityReportTime = now;
    state.onUpdate?.({
      '@type': 'updateGroupCallVideoActivity',
      groupCallId: state.callId,
      activeUserIds,
      stalledUserIds,
    });
  }

  if (hasRequestChanges) {
    updateRemoteVideoConstraints(state);
  }
}

// Limits each remote video to the simulcast layer its tile needs. `displayHeights` maps `${userId}_${type}`
// (`type` is `video` or `screen`) to the displayed height in device pixels; `0` stops receiving that video.
export function setGroupCallVideoHeights(callId: string, displayHeights: Record<string, number>) {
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
  // The UI may ask before the call is joined, which then takes the heights
  const state = callStates.get(callId);
  const requested: RequestedVideoHeights = state || pendingVideoHeights.get(callId) || {};
  if (serializedHeights === requested.serializedRequestedVideoHeights) return;

  requested.requestedVideoHeights = heights;
  requested.serializedRequestedVideoHeights = serializedHeights;
  if (!state) {
    pendingVideoHeights.set(callId, requested);
    return;
  }

  updateRemoteVideoConstraints(state);
}

function sendDataChannelMessage(state: GroupCallState, message: GroupCallDataChannelMessage) {
  if (!state.dataChannel || state.dataChannel.readyState !== 'open') {
    logGroupCall(state.callId, 'data channel send skipped', {
      colibriClass: message.colibriClass,
      hasDataChannel: Boolean(state.dataChannel),
      readyState: state.dataChannel?.readyState,
    });
    return false;
  }

  const data = JSON.stringify(message);
  state.dataChannel.send(data);

  return true;
}

function updateRemoteVideoConstraints(state: GroupCallState) {
  const heightsByEndpoint = getRemoteVideoHeightsByEndpoint(state);
  const endpoints = Object.keys(heightsByEndpoint);
  const constraints: Record<string, { minHeight: number; maxHeight: number }> = {};

  // `minHeight` is the lowest layer as in Telegram's own apps (tgcalls `maybeUpdateRemoteVideoConstraints`, which
  // Telegram Desktop gives `Thumbnail` as the minimum of every camera). Their apps switch a camera off while the
  // server tells them nobody needs it (`SenderVideoConstraints` below 180). With `minHeight: 0` many cameras never
  // came for this app although the server listed them as forwarded: likely the server only wakes a sender for a
  // request with a minimum (not proven).
  endpoints.forEach((endpoint) => {
    constraints[endpoint] = {
      minHeight: Math.min(GROUP_CALL_VIDEO_HEIGHTS[0], heightsByEndpoint[endpoint]),
      maxHeight: heightsByEndpoint[endpoint],
    };
  });

  sendDataChannelMessage(state, {
    colibriClass: 'ReceiverVideoConstraints',
    defaultConstraints: {
      maxHeight: 0,
    },
    constraints,
    // The server only sends more than the lowest layer of a video that is on stage
    onStageEndpoints: endpoints.filter((endpoint) => heightsByEndpoint[endpoint] > GROUP_CALL_VIDEO_HEIGHTS[0]),
  });
}

function createDataChannel(state: GroupCallState, connection: RTCPeerConnection) {
  const dataChannel = connection.createDataChannel('data', {
    id: 0,
  });

  dataChannel.onopen = () => {
    updateRemoteVideoConstraints(state);
  };

  dataChannel.onmessage = (e) => {
    if (typeof e.data !== 'string') {
      logGroupCall(state.callId, 'data channel non-string message', {
        dataType: typeof e.data,
      });
      return;
    }

    let data: GroupCallDataChannelMessage;
    try {
      data = JSON.parse(e.data) as GroupCallDataChannelMessage;
    } catch (err) {
      logGroupCall(state.callId, 'data channel message parse failed', {
        dataLength: e.data.length,
        error: summarizeError(err),
      });
      return;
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
    logGroupCall(state.callId, 'data channel error', {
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

export async function handleUpdateGroupCallParticipants(callId: string, updatedParticipants: GroupCallParticipant[]) {
  const state = callStates.get(callId);
  if (!state) {
    logGroupCall(callId, 'participants update skipped: missing state', {
      participantCount: updatedParticipants.length,
    });
    return;
  }

  const {
    participants, conference, connection, myId,
  } = state;

  if (!participants || !conference || !connection || !conference.ssrcs || !conference.transport || !myId) {
    logGroupCall(callId, 'participants update skipped: incomplete state', {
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
      !== state.conference?.ssrcs?.find((l) => l.isMain && !l.isVideo)?.sourceGroups[0].sources[0];
  })) {
    logGroupCall(callId, 'participants update detected self source mismatch; leaving', {
      participants: updatedParticipants.map(summarizeParticipant),
      mainAudioSource: state.conference?.ssrcs?.find((l) => l.isMain && !l.isVideo)?.sourceGroups[0].sources[0],
    });
    leaveGroupCall(callId);
    return;
  }

  updatedParticipants.forEach((participant) => {
    if (participant.isSelf) {
      if (participant.isMuted && !participant.canSelfUnmute) {
        // Muted by admin
        toggleStream(callId, 'audio', false);
        toggleStream(callId, 'video', false);
        toggleStream(callId, 'presentation', false);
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
      state.lastMid = state.lastMid + 1;
      logGroupCall(callId, 'participant audio source added', {
        participant: summarizeParticipant(participant),
        mid: state.lastMid.toString(),
      });
      addSsrc(conference.ssrcs!, {
        userId: participant.id,
        isMain: false,
        endpoint: `audio${participant.source}`,
        isVideo: false,
        sourceGroups: [{
          sources: [participant.source],
        }],
        mid: state.lastMid.toString(),
      });
    }

    if (!isVideoLeft && !hasVideo && participant.video) {
      state.lastMid = state.lastMid + 1;

      logGroupCall(callId, 'participant video source added', {
        participant: summarizeParticipant(participant),
        endpoint: participant.video.endpoint,
        mid: state.lastMid.toString(),
        sourceGroups: participant.video.sourceGroups,
      });
      addSsrc(conference.ssrcs!, {
        userId: participant.id,
        isMain: false,
        endpoint: participant.video.endpoint,
        isVideo: true,
        sourceGroups: participant.video.sourceGroups,
        mid: state.lastMid.toString(),
      });
    }

    if (!isPresentationLeft && !hasPresentation && participant.presentation) {
      state.lastMid = state.lastMid + 1;
      logGroupCall(callId, 'participant presentation source added', {
        participant: summarizeParticipant(participant),
        endpoint: participant.presentation.endpoint,
        mid: state.lastMid.toString(),
        sourceGroups: participant.presentation.sourceGroups,
      });
      addSsrc(conference.ssrcs!, {
        isPresentation: true,
        userId: participant.id,
        isMain: false,
        endpoint: participant.presentation.endpoint,
        isVideo: true,
        sourceGroups: participant.presentation.sourceGroups,
        mid: state.lastMid.toString(),
      });
    }
  });

  // Before the negotiation, after which the new sources bring media
  updateE2eSsrcUsers(state);

  if (state.updatingParticipantsQueue) {
    state.updatingParticipantsQueue.push(conference);
    return;
  } else {
    state.updatingParticipantsQueue = [];
  }

  try {
    await negotiateParticipants(connection, conference as Conference);
    updateRemoteVideoConstraints(state);

    updateGroupCallStreams(state, myId);
    if (state.updatingParticipantsQueue.length > 0) {
      for (const newConference of state.updatingParticipantsQueue) {
        await negotiateParticipants(connection, newConference as Conference);
        updateRemoteVideoConstraints(state);
        updateGroupCallStreams(state, myId);
      }
    }
  } catch (e) {
    logGroupCall(callId, 'participants negotiation failed', {
      error: summarizeError(e),
      connection: summarizeConnection(connection),
    });
  } finally {
    state.updatingParticipantsQueue = undefined;
  }
}

// The encryption tells each received frame's sender by its source: every audio, video and screen sharing source of
// every participant
function updateE2eSsrcUsers(state: GroupCallState) {
  if (!state.e2e || !state.conference?.ssrcs) return;

  const userIdBySsrc: Record<number, string> = {};
  state.conference.ssrcs.forEach(({ userId, isMain, sourceGroups }) => {
    if (isMain || !userId) return;

    sourceGroups.forEach(({ sources }) => {
      sources.forEach((source) => {
        userIdBySsrc[fromTelegramSource(source)] = userId;
      });
    });
  });

  state.e2e.setE2eSsrcUsers(userIdBySsrc);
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

export async function handleUpdateGroupCallConnection(
  callId: string, data: GroupCallConnectionData, isPresentation: boolean,
) {
  const state = callStates.get(callId);
  if (!state) {
    logGroupCall(callId, 'connection update skipped: missing state', {
      isPresentation,
      data: summarizeConnectionData(data),
    });
    return;
  }

  const conference = isPresentation ? state.screenshareConference : state.conference;
  const connection = isPresentation ? state.screenshareConnection : state.connection;

  if (!conference || !connection || !conference.ssrcs) {
    logGroupCall(callId, 'connection update skipped: incomplete state', {
      isPresentation,
      hasConference: Boolean(conference),
      hasConnection: Boolean(connection),
      hasSsrcs: Boolean(conference?.ssrcs),
      data: summarizeConnectionData(data),
    });
    return;
  }

  const videoPayloadTypes = data.video['payload-types'];
  const newConference: Conference = {
    ...conference,
    ssrcs: conference.ssrcs,
    transport: data.transport,
    sessionId: Date.now(),
    audioExtensions: data.audio?.['rtp-hdrexts'] || conference.audioExtensions || [],
    audioPayloadTypes: data.audio?.['payload-types'] || conference.audioPayloadTypes || [],
    videoExtensions: data.video['rtp-hdrexts'],
    // These codecs require a 90 kHz RTP clock, even when the server advertises another rate
    videoPayloadTypes: (state.e2e ? filterE2eVideoPayloadTypes(videoPayloadTypes) : videoPayloadTypes)
      .map((payloadType) => ({
        ...payloadType,
        clockrate: VIDEO_CODECS_WITH_FIXED_CLOCK_RATE.has(payloadType.name.toUpperCase())
          ? VIDEO_RTP_CLOCK_RATE : payloadType.clockrate,
        channels: 0,
      })),
  };

  Object.assign(state, !isPresentation ? { conference: newConference } : { screenshareConference: newConference });

  try {
    const sdp = buildSdp(newConference, true, isPresentation);
    await connection.setRemoteDescription({
      type: 'answer',
      sdp,
    });
    // state.resolveTest();
    // state.test = true;
  } catch (e) {
    logGroupCall(callId, 'server answer apply failed', {
      isPresentation,
      error: summarizeError(e),
      connection: summarizeConnection(connection),
    });
  }
}

function handleTrack(state: GroupCallState, e: RTCTrackEvent) {
  // The encryption may already serve another call
  if (state.isLeft) return;

  // A reopened section brings its track again, through the same receiver
  if (state.e2eReceivers && !state.e2eReceivers.has(e.receiver)) {
    state.e2eReceivers.add(e.receiver);
    state.e2e!.attachE2eReceiver(e.receiver, e.track.kind as E2eCallMediaKind);
  }

  if (!state.audioElement || !state.audioContext || !state.mediaStream) {
    logGroupCall(state.callId, 'remote track skipped: incomplete state', {
      track: summarizeTrack(e.track),
      streamCount: e.streams.length,
      hasAudioElement: Boolean(state.audioElement),
      hasAudioContext: Boolean(state.audioContext),
      hasMediaStream: Boolean(state.mediaStream),
    });
    return;
  }
  const ssrc = state.conference?.ssrcs?.find((l) => l.mid === e.transceiver.mid);
  if (!ssrc) {
    logGroupCall(state.callId, 'remote track skipped: no matching ssrc', {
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
    logGroupCall(state.callId, 'remote track ended', {
      userId,
      streamType,
      track: summarizeTrack(e.track),
    });
    if (state.isLeft || state.streams?.[userId]?.[streamType] !== stream) return;

    if (streamType === 'audio') {
      state.participantFunctions?.[userId]?.dispose?.();
      delete state.participantFunctions?.[userId];
    }
    delete state.streams[userId][streamType];
    updateGroupCallStreams(state, userId);
  };
  e.track.onmute = () => undefined;
  // A track is unmuted when its first data comes
  e.track.onunmute = e.track.kind === 'video' ? () => scheduleVideoActivityCheck(state) : () => undefined;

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

    Object.assign(state, {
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
    });
  }

  Object.assign(state, {
    streams: {
      ...state.streams,
      [userId]: {
        ...state.streams?.[userId],
        [streamType]: stream,
      },
    },
  });

  updateGroupCallStreams(state, userId);
}

function initializeConnection(
  state: GroupCallState,
  streams: MediaStream[],
  resolve: (payload?: JoinGroupCallPayload) => void,
  isPresentation = false,
) {
  const connection = new RTCPeerConnection();

  const dataChannel = isPresentation ? undefined : createDataChannel(state, connection);

  streams.forEach((stream) => stream.getTracks().forEach((track) => {
    const sender = connection.addTrack(track, stream);
    // Before the connection is negotiated, so that nothing goes out unencrypted. The microphone and the cameras that
    // are turned on later take the place of these tracks in the same senders.
    state.e2e?.attachE2eSender(sender, track.kind as E2eCallMediaKind);
  }));

  if (!isPresentation) {
    connection.oniceconnectionstatechange = () => {
      const connectionState = connection.iceConnectionState;
      if (connectionState === 'connected' || connectionState === 'completed') {
        updateConnectionState(state, 'connected');
      } else if (connectionState === 'checking' || connectionState === 'new') {
        updateConnectionState(state, 'connecting');
      } else if (connection.iceConnectionState === 'disconnected') {
        updateConnectionState(state, 'reconnecting');
      } else if (connectionState === 'failed') {
        updateConnectionState(state, 'failed');
      }
    };
    // The connection as a whole can fail while its ICE state still says it is reconnecting
    connection.addEventListener('connectionstatechange', () => {
      if (connection.connectionState === 'failed' && state.connection === connection) {
        updateConnectionState(state, 'failed');
      }
    });
  }
  connection.ontrack = (e) => handleTrack(state, e);
  connection.onnegotiationneeded = async () => {
    if (state.isLeft) return;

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
        sdp: mungePresentationOfferSdp(state, offer.sdp),
      };
    }
    logGroupCall(state.callId, 'local offer created', {
      isPresentation,
      sdp: offer.sdp ? summarizeSdp(offer.sdp, true) : undefined,
    });

    await connection.setLocalDescription(offer);
    if (state.isLeft || !offer.sdp) {
      return;
    }

    const sdp = parseSdp(offer);
    if (!sdp) {
      logGroupCall(state.callId, 'local offer parse failed', {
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

    Object.assign(state, {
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
    });

    updateGroupCallStreams(state, myId);

    resolve(sdp);
  };

  return { connection, dataChannel };
}

export async function startSharingScreen(callId: string): Promise<JoinGroupCallPayload | undefined> {
  const state = callStates.get(callId);
  if (!state) {
    logGroupCall(callId, 'start sharing screen skipped: missing state');
    return undefined;
  }

  try {
    const stream: MediaStream | undefined = await getUserStream(state, 'presentation');

    if (!stream) {
      logGroupCall(callId, 'start sharing screen failed: missing stream');
      return undefined;
    }

    // Left while the screen was being picked
    if (state.isLeft) {
      stream.getTracks().forEach((track) => track.stop());
      return undefined;
    }

    stream.getTracks()[0].onended = () => {
      if (!state.isLeft && state.myId) {
        logGroupCall(state.callId, 'screen sharing track ended', {
          myId: state.myId,
          stream: summarizeStream(stream),
        });
        delete state.streams?.[state.myId].presentation;
        updateGroupCallStreams(state, state.myId);
        leavePresentation(state);
      }
    };

    return await new Promise((resolve) => {
      const { connection, dataChannel } = initializeConnection(state, [stream], resolve, true);
      Object.assign(state, {
        screenshareConnection: connection,
        screenshareDataChannel: dataChannel,
      });
    });
  } catch (e) {
    logGroupCall(callId, 'start sharing screen failed', {
      error: summarizeError(e),
    });
    return undefined;
  }
}

// Joins the call with its own connection, media and timers, next to any other joined call. With `isE2e`, every sent
// and received frame goes through the encryption of a conference call. Its module is loaded for such a call only, and
// it serves one call at a time.
export async function joinGroupCall(
  callId: string,
  myId: string,
  audioContext: AudioContext,
  audioElement: HTMLAudioElement,
  onUpdate: (...args: any[]) => void,
  isE2e?: boolean,
): Promise<JoinGroupCallPayload | undefined> {
  const e2e = isE2e ? await import('../../tde2e/e2eCall') : undefined;
  if (callStates.has(callId)) {
    throw Error('Already in call');
  }
  if (e2e && Array.from(callStates.values()).some((callState) => callState.e2e)) {
    throw Error('Already in an encrypted call');
  }

  logGroupCall(callId, 'join', {
    myId,
    audioContextState: audioContext.state,
    isE2e,
  });

  const mediaStream = new MediaStream();
  audioElement.srcObject = mediaStream;
  safePlay(audioElement);

  const state: GroupCallState = {
    callId,
    onUpdate,
    participants: [],
    myId,
    speaking: {},
    silence: silence(audioContext),
    black: black({ width: 640, height: 480 }),
    // @ts-ignore
    analyserInterval: setInterval(() => analyzeAmplitudes(state), 1000),
    stalledVideoInterval: window.setInterval(() => checkVideoActivity(state), VIDEO_ACTIVITY_CHECK_INTERVAL),
    audioElement,
    // destination,
    audioContext,
    mediaStream,
    lastMid: DEFAULT_MID,
    e2e,
    e2eReceivers: e2e && new WeakSet(),
    e2eAudioLevelInterval: e2e && window.setInterval(() => sendE2eAudioLevel(state), E2E_AUDIO_LEVEL_INTERVAL),
    e2eAudioLevelTimes: e2e && {},
    ...pendingVideoHeights.get(callId),
    videoActivityByMid: new Map(),
    videoStartTimes: new Map(),
    handoverVideoMids: new Set(),
    stalledVideoMids: new Set(),
    lastVideoActivityReportTime: 0,
  };
  callStates.set(callId, state);
  pendingVideoHeights.delete(callId);
  void applySpeakerPreference(state);

  // Prepare microphone
  void getUserStream(state, 'audio').catch((err) => {
    logGroupCall(callId, 'initial microphone preparation failed', {
      error: summarizeError(err),
    });
  });

  return new Promise((resolve) => {
    Object.assign(state, initializeConnection(state, [state.silence!, state.black!], resolve));
  });
}

// A conference call that is created is joined before the server gives its ID, and goes by another until then
export function changeGroupCallId(callId: string, newCallId: string) {
  const state = callStates.get(callId);
  if (!state || callStates.has(newCallId)) return;

  logGroupCall(callId, 'ID change', {
    newCallId,
  });
  callStates.delete(callId);
  state.callId = newCallId;
  callStates.set(newCallId, state);
}
