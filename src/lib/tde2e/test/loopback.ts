// Loopback test of encrypted media in one page: user A (the worker of `e2eCall.ts`) sends to user B (a second
// instance of the worker) through RTCPeerConnections. The chain goes through a stand-in for the server.
// Open `/src/lib/tde2e/test/loopback.html` on the dev server; the result is in `window.e2eLoopbackResult`.
import type { E2eCallUpdate } from '../e2eCall';
import type { E2eCallStats, E2eCallWorkerMessage, E2eCallWorkerRequest } from '../e2eCall.worker';

import {
  applyE2eChainBlocks,
  attachE2eSender,
  decryptE2eCallData,
  encryptE2eCallData,
  getE2eCallStats,
  prepareE2eJoin,
  setE2eAudioLevel,
  setE2eCallHandlers,
  startE2eCall,
} from '../e2eCall';

const USER_A = '1001';
const USER_B = '1002';
const USER_UNKNOWN = '1003';
const VIDEO_WIDTH = 320;
const VIDEO_HEIGHT = 240;
const FRAME_INTERVAL = 33;
const TONE_FREQUENCY = 440;
const SENT_LEVEL = 0.5;
const PHASE_DURATION = 6000;
// Inaudible: a full-scale tone comes out about 80 dB down
const PLAYBACK_VOLUME = 0.0001;

declare global {
  interface Window {
    e2eLoopbackResult?: unknown;
    e2eLoopbackLog?: string[];
  }
}

class WorkerClient {
  readonly worker = new Worker(new URL('../e2eCall.worker.ts', import.meta.url), { type: 'module' });

  readonly audioLevels: Record<string, number>[] = [];

  readonly failures: string[] = [];

  private lastId = 0;

  private readonly pending = new Map<number, { resolve: (result: any) => void; reject: (err: Error) => void }>();

  constructor() {
    this.worker.addEventListener('message', ({ data }: MessageEvent<E2eCallWorkerMessage>) => {
      if (data.type === 'audioLevels') {
        this.audioLevels.push(data.levels);
      } else if (data.type === 'failure') {
        this.failures.push(data.error);
      } else {
        const request = this.pending.get(data.id)!;
        this.pending.delete(data.id);
        if (data.error !== undefined) request.reject(new Error(data.error));
        else request.resolve(data.result);
      }
    });
  }

  request<T>(name: E2eCallWorkerRequest['name'], params: object) {
    const id = ++this.lastId;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ id, name, params } satisfies E2eCallWorkerRequest);
    });
  }
}

const log: string[] = [];
window.e2eLoopbackLog = log;

void runLoopbackTest().then((result) => {
  window.e2eLoopbackResult = result;
  document.getElementById('result')!.textContent = JSON.stringify(result, undefined, 2);
}, (err: unknown) => {
  window.e2eLoopbackResult = { error: String(err), log };
  document.getElementById('result')!.textContent = String(err);
});

async function runLoopbackTest() {
  const b = new WorkerClient();
  const sniffer = new Worker(new URL('./frameSniffer.worker.ts', import.meta.url), { type: 'module' });
  const audioLevelsOfA: Record<string, number>[] = [];
  const failuresOfA: string[] = [];
  setE2eCallHandlers({
    onAudioLevels: (levels) => audioLevelsOfA.push(levels),
    onFailure: (error) => failuresOfA.push(error),
  });

  const videoTrack = createVideoTrack();
  const { track: audioTrack, context: audioContext } = createAudioTrack();
  note(`audio context: ${audioContext.state}; RTCRtpScriptTransform: ${'RTCRtpScriptTransform' in window}`);

  // 1: VP8 and Opus to B. 2: VP8 to the sniffer. 3: H264 to B.
  const vp8Link = await connectLink({
    tracks: [videoTrack, audioTrack],
    videoMimeType: 'video/VP8',
    attachReceiver: (receiver, kind) => {
      receiver.transform = new RTCRtpScriptTransform(b.worker, { kind, isSender: false });
    },
  });
  const sniffedLink = await connectLink({
    tracks: [videoTrack.clone()],
    videoMimeType: 'video/VP8',
    attachReceiver: (receiver, kind) => {
      receiver.transform = new RTCRtpScriptTransform(sniffer, { kind, isSender: false });
    },
  });
  const h264Link = await connectLink({
    tracks: [videoTrack.clone()],
    videoMimeType: 'video/H264',
    attachReceiver: (receiver, kind) => {
      receiver.transform = new RTCRtpScriptTransform(b.worker, { kind, isSender: false });
    },
  });
  note('connected; media flows before the call starts');
  await sleep(2000);
  const statsBeforeStart = await getE2eCallStats();

  // The chain: A makes the first block, B adds itself, both verify
  const joinA = await prepareE2eJoin({ userId: USER_A });
  const zeroBlock = toServerForm(joinA.block);
  const startA = await startE2eCall({ lastBlock: zeroBlock });
  const joinB = await b.request<{ block: string }>('prepareJoin', { userId: USER_B, lastBlock: zeroBlock });
  const selfAddBlock = toServerForm(joinB.block);
  const updateA = await applyE2eChainBlocks({ subChainId: 0, blocks: [selfAddBlock] });
  const startB = await b.request<E2eCallUpdate>('start', { lastBlock: selfAddBlock });
  const [verifiedA, verifiedB] = await exchangeBroadcasts(b, [updateA, startB]);
  const isEmojiHashEqual = verifiedA.emojiHash !== undefined && verifiedA.emojiHash === verifiedB.emojiHash;
  note(`chain: A ${startA.height} -> ${updateA.height}, B ${startB.height}; emoji equal: ${String(isEmojiHashEqual)}`);

  const message = await encryptE2eCallData({ data: 'hello from A' });
  const messageAtB = await b.request<string>('decryptData', { fromUserId: USER_A, data: message });
  const messageBack = await decryptE2eCallData({
    fromUserId: USER_B,
    data: await b.request<string>('encryptData', { data: 'hello from B' }),
  });

  const ssrcsToB = [...readSsrcs(vp8Link.sender), ...readSsrcs(h264Link.sender)];
  await b.request('setSsrcUsers', { userIdBySsrc: buildSsrcMap(ssrcsToB, USER_A) });
  setE2eAudioLevel({ level: SENT_LEVEL, isSpeech: true });
  const remoteVideo = document.getElementById('remote') as HTMLVideoElement;
  const remoteTracks = vp8Link.receiver.getReceivers().map(({ track }) => track);
  remoteVideo.srcObject = new MediaStream(remoteTracks.filter(({ kind }) => kind === 'video'));
  void remoteVideo.play().catch(() => undefined);
  // The receiver measures the level only of sound that plays, after the volume
  const remoteAudio = new Audio();
  remoteAudio.srcObject = new MediaStream(remoteTracks.filter(({ kind }) => kind === 'audio'));
  remoteAudio.volume = PLAYBACK_VOLUME;
  note(`audio playback: ${await remoteAudio.play().then(() => 'playing', String)}`);

  // a: B decrypts what A sends
  const decodedStart = await readInbound(vp8Link.receiver);
  const h264Start = await readInbound(h264Link.receiver);
  await sleep(PHASE_DURATION);
  const decodedEnd = await readInbound(vp8Link.receiver);
  const h264End = await readInbound(h264Link.receiver);
  note(`video ${remoteVideo.videoWidth}x${remoteVideo.videoHeight}`);

  // b: B takes A's frames for another user's, then for A's again
  const statsBMiddle = await b.request<E2eCallStats>('getStats', {});
  await b.request('setSsrcUsers', { userIdBySsrc: buildSsrcMap(ssrcsToB, USER_UNKNOWN) });
  const wrongStart = await readInbound(vp8Link.receiver);
  await sleep(PHASE_DURATION);
  const wrongEnd = await readInbound(vp8Link.receiver);
  const statsBWrong = await b.request<E2eCallStats>('getStats', {});
  await b.request('setSsrcUsers', { userIdBySsrc: buildSsrcMap(ssrcsToB, USER_A) });
  const backStart = await readInbound(vp8Link.receiver);
  await sleep(PHASE_DURATION);
  const backEnd = await readInbound(vp8Link.receiver);

  const sniffed = await new Promise((resolve) => {
    sniffer.addEventListener('message', (e) => resolve(e.data), { once: true });
    sniffer.postMessage(undefined);
  });
  remoteAudio.pause();
  const statsA = await getE2eCallStats();
  const statsB = await b.request<E2eCallStats>('getStats', {});
  [vp8Link, sniffedLink, h264Link].forEach(({ sender, receiver }) => {
    sender.close();
    receiver.close();
  });
  void audioContext.close();

  return {
    audioContext: audioContext.state,
    chain: {
      startA, updateA, startB, emojiHashLength: verifiedA.emojiHash?.length, isEmojiHashEqual,
    },
    messages: { messageAtB, messageBack },
    ssrcsToB,
    a: { decodedStart, decodedEnd },
    h264: { h264Start, h264End },
    b: { wrongStart, wrongEnd, backStart, backEnd },
    c: { audioLevelsAtB: b.audioLevels.slice(-5), audioLevelReports: b.audioLevels.length, audioLevelsOfA },
    d: {
      statsBeforeStart,
      statsA,
      statsBMiddle,
      statsBWrong,
      statsB,
      sniffed,
    },
    failures: { a: failuresOfA, b: b.failures },
    log,
  };
}

async function connectLink({ tracks, videoMimeType, attachReceiver }: {
  tracks: MediaStreamTrack[];
  videoMimeType: string;
  attachReceiver: (receiver: RTCRtpReceiver, kind: 'audio' | 'video') => void;
}) {
  const sender = new RTCPeerConnection();
  const receiver = new RTCPeerConnection();
  sender.addEventListener('icecandidate', ({ candidate }) => {
    if (candidate) void receiver.addIceCandidate(candidate);
  });
  receiver.addEventListener('icecandidate', ({ candidate }) => {
    if (candidate) void sender.addIceCandidate(candidate);
  });
  receiver.addEventListener('track', ({ receiver: trackReceiver, track }) => {
    attachReceiver(trackReceiver, track.kind as 'audio' | 'video');
  });

  tracks.forEach((track) => {
    const transceiver = sender.addTransceiver(track, { direction: 'sendonly' });
    const kind = track.kind as 'audio' | 'video';
    attachE2eSender(transceiver.sender, kind);
    if (kind === 'video') {
      const codecs = RTCRtpReceiver.getCapabilities('video')!.codecs
        .filter(({ mimeType }) => mimeType === videoMimeType);
      if (!codecs.length) throw new Error(`No ${videoMimeType}`);
      transceiver.setCodecPreferences(codecs);
    }
  });

  await sender.setLocalDescription();
  await receiver.setRemoteDescription(sender.localDescription!);
  await receiver.setLocalDescription();
  await sender.setRemoteDescription(receiver.localDescription!);
  return { sender, receiver };
}

async function exchangeBroadcasts(b: WorkerClient, updates: E2eCallUpdate[]) {
  let pending = updates.flatMap(({ broadcasts }) => broadcasts).map(toServerForm);
  let lastUpdates = updates;
  for (let round = 0; pending.length && round < 10; round++) {
    const blocks = pending;
    lastUpdates = [
      await applyE2eChainBlocks({ subChainId: 1, blocks }),
      await b.request<E2eCallUpdate>('applyChainBlocks', { subChainId: 1, blocks }),
    ];
    pending = lastUpdates.flatMap(({ broadcasts }) => broadcasts).map(toServerForm);
  }
  return lastUpdates;
}

// What the server does to the blocks and broadcasts it returns: their constructor id is incremented
function toServerForm(local: string) {
  const bytes = Uint8Array.from(local, (char) => char.charCodeAt(0));
  const view = new DataView(bytes.buffer);
  view.setInt32(0, view.getInt32(0, true) + 1, true);
  return String.fromCharCode(...bytes);
}

function readSsrcs(connection: RTCPeerConnection) {
  const ssrcs = [...connection.localDescription!.sdp.matchAll(/^a=ssrc:(\d+) /gm)].map(([, ssrc]) => Number(ssrc));
  return [...new Set(ssrcs)];
}

function buildSsrcMap(ssrcs: number[], userId: string) {
  return Object.fromEntries(ssrcs.map((ssrc) => [ssrc, userId]));
}

async function readInbound(connection: RTCPeerConnection) {
  const result: Record<string, unknown> = {};
  (await connection.getStats()).forEach((report: Record<string, any>) => {
    if (report.type !== 'inbound-rtp') return;
    result[report.kind as string] = report.kind === 'video' ? {
      packetsReceived: report.packetsReceived,
      framesReceived: report.framesReceived,
      framesDecoded: report.framesDecoded,
      keyFramesDecoded: report.keyFramesDecoded,
      frameWidth: report.frameWidth,
      frameHeight: report.frameHeight,
      decoderImplementation: report.decoderImplementation,
      pliCount: report.pliCount,
    } : {
      packetsReceived: report.packetsReceived,
      totalSamplesReceived: report.totalSamplesReceived,
      concealedSamples: report.concealedSamples,
      audioLevel: report.audioLevel,
      totalAudioEnergy: report.totalAudioEnergy,
    };
  });
  return result;
}

function createVideoTrack() {
  const canvas = document.createElement('canvas');
  canvas.width = VIDEO_WIDTH;
  canvas.height = VIDEO_HEIGHT;
  const context = canvas.getContext('2d')!;
  let frame = 0;
  setInterval(() => {
    context.fillStyle = `hsl(${(frame * 7) % 360} 80% 50%)`;
    context.fillRect(0, 0, VIDEO_WIDTH, VIDEO_HEIGHT);
    context.fillStyle = '#fff';
    context.font = '48px sans-serif';
    context.fillText(String(frame++), 20, VIDEO_HEIGHT / 2);
  }, FRAME_INTERVAL);
  return canvas.captureStream(1000 / FRAME_INTERVAL).getVideoTracks()[0];
}

function createAudioTrack() {
  const context = new AudioContext();
  const oscillator = context.createOscillator();
  oscillator.frequency.value = TONE_FREQUENCY;
  const destination = context.createMediaStreamDestination();
  oscillator.connect(destination);
  oscillator.start();
  void context.resume();
  return { track: destination.stream.getAudioTracks()[0], context };
}

function note(text: string) {
  log.push(`${Math.round(performance.now())} ms: ${text}`);
}

function sleep(ms: number) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
