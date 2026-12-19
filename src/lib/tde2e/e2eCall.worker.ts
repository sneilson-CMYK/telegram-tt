// Holds the keys of a conference call and encrypts and decrypts its media frames, as `RTCRtpScriptTransform`s.
// See `e2eCall.ts` for the requests.
import type { E2eCallMediaKind } from './e2eCall';

import { DEBUG } from '../../config';
import tde2eWasmUrl from './prebuilt/tde2e.wasm?url';
import { E2eCallSession } from './e2eCallSession';
import {
  appendAudioTrailer,
  buildAudioLevelByte,
  getVp8PrefixSize,
  isH264PacketValid,
  prepareH264Frame,
  stripAudioTrailer,
} from './mediaFrames';
import { loadTde2e } from './tde2e';

declare const self: DedicatedWorkerGlobalScope;

export interface E2eTransformOptions {
  kind: E2eCallMediaKind;
  isSender: boolean;
}

// Without an `id`, a request gets no response
export interface E2eCallWorkerRequest {
  id?: number;
  name: E2eCallRequestName;
  params: any;
}

export type E2eCallWorkerMessage =
  { type: 'response'; id: number; result?: unknown; error?: string }
  | { type: 'audioLevels'; levels: Record<string, number> }
  | { type: 'failure'; error: string };

export type E2eCallRequestName = keyof typeof requestHandlers;

export type E2eCallStats = ReturnType<typeof requestHandlers.getStats>;

type EncodedFrame = RTCEncodedAudioFrame | RTCEncodedVideoFrame;

class FrameDropError extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

// The official clients send levels every 100 ms
const AUDIO_LEVELS_INTERVAL = 100;
const H264_ENCRYPTION_ATTEMPTS = 4;
const DROP_LOG_INTERVAL = 5000;
const LOG_VERBOSITY_FATAL = 0;
const LOG_VERBOSITY_ERRORS = 1;
const MICROSECONDS_PER_MILLISECOND = 1000;

let sessionPromise: Promise<E2eCallSession> | undefined;
let session: E2eCallSession | undefined;
let senderBySsrc = new Map<number, { userId: string; bigUserId: bigint }>();
let audioLevelByte = buildAudioLevelByte(0, false);
let audioLevelsTimeout: number | undefined;
const pendingAudioLevels = new Map<string, number>();
let reportedAudioLevelUserIds = new Set<string>();
const frameStats: Record<string, { count: number; totalTime: number }> = {};
const dropStats: Record<string, number> = {};
const lastDropLogAt: Record<string, number> = {};

const requestHandlers = {
  prepareJoin: (params: { userId: string; lastBlock?: string }) => session!.prepareJoin(params),
  start: (params: { lastBlock: string }) => session!.start(params),
  applyChainBlocks: (params: { subChainId: number; blocks: string[] }) => session!.applyChainBlocks(params),
  buildRemovalBlock: (params: { userIds: string[] }) => session!.buildRemovalBlock(params),
  encryptData: (params: { data: string }) => session!.encryptData(params),
  decryptData: (params: { fromUserId: string; data: string }) => session!.decryptData(params),
  setSsrcUsers: ({ userIdBySsrc }: { userIdBySsrc: Record<number, string> }) => {
    // Telegram gives SSRCs as signed numbers, frames as unsigned ones
    senderBySsrc = new Map(Object.entries(userIdBySsrc).map(([ssrc, userId]) => (
      [Number(ssrc) >>> 0, { userId, bigUserId: BigInt(userId) }]
    )));
  },
  setAudioLevel: ({ level, isSpeech }: { level: number; isSpeech: boolean }) => {
    audioLevelByte = buildAudioLevelByte(level, isSpeech);
  },
  stop: () => {
    session!.stop();
    senderBySsrc = new Map();
    audioLevelByte = buildAudioLevelByte(0, false);
    pendingAudioLevels.clear();
    reportedAudioLevelUserIds = new Set();
  },
  getStats: () => ({
    frames: Object.fromEntries(Object.entries(frameStats).map(([key, { count, totalTime }]) => (
      [key, { count, averageMicroseconds: Math.round((totalTime / count) * MICROSECONDS_PER_MILLISECOND) }]
    ))),
    drops: { ...dropStats },
  }),
};

self.addEventListener('message', (e: MessageEvent<E2eCallWorkerRequest>) => {
  void handleRequest(e.data);
});

// In the order they come: they wait for the same module
async function handleRequest({ id, name, params }: E2eCallWorkerRequest) {
  try {
    sessionPromise ??= loadSession();
    session = await sessionPromise;
    const result = (requestHandlers[name] as (params: unknown) => unknown)(params);
    if (id !== undefined) post({ type: 'response', id, result });
  } catch (err) {
    if (id !== undefined) post({ type: 'response', id, error: err instanceof Error ? err.message : String(err) });
  }
}

async function loadSession() {
  const tde2e = await loadTde2e(instantiateTde2eWasm, DEBUG ? LOG_VERBOSITY_ERRORS : LOG_VERBOSITY_FATAL);
  return new E2eCallSession(tde2e, (error) => post({ type: 'failure', error }));
}

async function instantiateTde2eWasm(imports: WebAssembly.Imports) {
  try {
    return (await WebAssembly.instantiateStreaming(fetch(tde2eWasmUrl), imports)).instance;
  } catch {
    // Fallback for servers not serving `application/wasm`
    const response = await fetch(tde2eWasmUrl);
    return (await WebAssembly.instantiate(await response.arrayBuffer(), imports)).instance;
  }
}

function post(message: E2eCallWorkerMessage) {
  self.postMessage(message);
}

// Frames that cannot be encrypted or decrypted are dropped, so nothing goes out or plays unencrypted
self.addEventListener('rtctransform', ({ transformer }) => {
  const { kind, isSender } = transformer.options as E2eTransformOptions;
  const transformFrame = isSender
    ? (kind === 'audio' ? encryptAudioFrame : encryptVideoFrame)
    : (kind === 'audio' ? decryptAudioFrame : decryptVideoFrame);
  const statsKey = `${isSender ? 'encrypt' : 'decrypt'} ${kind}`;
  const failureReason = `${isSender ? 'encryption' : 'decryption'} failed`;

  transformer.readable
    .pipeThrough(new TransformStream<EncodedFrame, EncodedFrame>({
      transform(frame, controller) {
        if (!session?.isActive) {
          countDrop('no call');
          return;
        }

        const startedAt = performance.now();
        try {
          frame.data = transformFrame(frame as RTCEncodedAudioFrame & RTCEncodedVideoFrame);
        } catch (err) {
          countDrop(err instanceof FrameDropError ? err.reason : failureReason, err);
          return;
        }

        const stats = frameStats[statsKey] ??= { count: 0, totalTime: 0 };
        stats.count++;
        stats.totalTime += performance.now() - startedAt;
        controller.enqueue(frame);
      },
    }))
    .pipeTo(transformer.writable)
    .catch((err: unknown) => {
      if (DEBUG) {
        // eslint-disable-next-line no-console
        console.warn('[E2E] Frame transform stopped', err);
      }
    });
});

function encryptAudioFrame(frame: RTCEncodedAudioFrame) {
  return toArrayBuffer(session!.encryptFrame(appendAudioTrailer(new Uint8Array(frame.data), audioLevelByte), 0));
}

// VP9 and AV1 are not sent: the official clients drop them
function encryptVideoFrame(frame: RTCEncodedVideoFrame) {
  const data = new Uint8Array(frame.data);
  const mimeType = frame.getMetadata().mimeType?.toLowerCase();

  if (mimeType === 'video/vp8') {
    return toArrayBuffer(session!.encryptFrame(data, getVp8PrefixSize(data)));
  }

  if (mimeType === 'video/h264') {
    const { data: prepared, prefixSize } = prepareH264Frame(data);
    // Each attempt encrypts with other random bytes
    for (let i = 0; i < H264_ENCRYPTION_ATTEMPTS; i++) {
      const packet = session!.encryptFrame(prepared, prefixSize);
      if (isH264PacketValid(packet, prefixSize)) return toArrayBuffer(packet);
    }
    throw new FrameDropError('H264 start code in every encryption');
  }

  throw new FrameDropError(`unsupported codec ${mimeType}`);
}

function decryptAudioFrame(frame: RTCEncodedAudioFrame) {
  const sender = getSender(frame);
  const { frame: data, level } = stripAudioTrailer(session!.decryptFrame(sender.bigUserId, new Uint8Array(frame.data)));
  if (level !== undefined) {
    addAudioLevel(sender.userId, level);
  }
  return toArrayBuffer(data);
}

// The unencrypted prefix needs no codec rules here: its size is in the packet
function decryptVideoFrame(frame: RTCEncodedVideoFrame) {
  const sender = getSender(frame);
  return toArrayBuffer(session!.decryptFrame(sender.bigUserId, new Uint8Array(frame.data)));
}

function getSender(frame: EncodedFrame) {
  const ssrc = frame.getMetadata().synchronizationSource;
  const sender = ssrc !== undefined ? senderBySsrc.get(ssrc) : undefined;
  if (!sender) throw new FrameDropError('unknown SSRC');
  return sender;
}

function addAudioLevel(userId: string, level: number) {
  pendingAudioLevels.set(userId, Math.max(pendingAudioLevels.get(userId) ?? 0, level));
  audioLevelsTimeout ??= self.setTimeout(reportAudioLevels, AUDIO_LEVELS_INTERVAL);
}

// The loudest level of each sender since the last report, and 0 once for those that have sent no sound since
function reportAudioLevels() {
  audioLevelsTimeout = undefined;

  const levels: Record<string, number> = {};
  reportedAudioLevelUserIds.forEach((userId) => {
    levels[userId] = 0;
  });
  pendingAudioLevels.forEach((level, userId) => {
    levels[userId] = level;
  });
  reportedAudioLevelUserIds = new Set(pendingAudioLevels.keys());
  pendingAudioLevels.clear();

  if (Object.keys(levels).length) post({ type: 'audioLevels', levels });
  if (reportedAudioLevelUserIds.size) {
    audioLevelsTimeout = self.setTimeout(reportAudioLevels, AUDIO_LEVELS_INTERVAL);
  }
}

function countDrop(reason: string, err?: unknown) {
  dropStats[reason] = (dropStats[reason] ?? 0) + 1;
  if (!DEBUG) return;

  const now = performance.now();
  if (now - (lastDropLogAt[reason] ?? -Infinity) < DROP_LOG_INTERVAL) return;
  lastDropLogAt[reason] = now;
  const detail = err instanceof Error ? err.message : '';
  // eslint-disable-next-line no-console
  console.debug(`[E2E] Dropped frames (${reason}): ${dropStats[reason]} so far`, detail);
}

// `frame.data` takes the whole buffer of the view
function toArrayBuffer(bytes: Uint8Array) {
  if (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) return bytes.buffer as ArrayBuffer;
  return bytes.slice().buffer;
}
