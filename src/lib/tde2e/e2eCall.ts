// The end-to-end encryption of a conference call: its key chain, and the encryption of its media frames.
// It all runs in one worker, which holds the keys. Only one call is encrypted at a time.
// Bytes are passed as the API layer passes them: as strings made by `serializeBytes`.
import type {
  E2eCallRequestName, E2eCallStats, E2eCallWorkerMessage, E2eCallWorkerRequest, E2eTransformOptions,
} from './e2eCall.worker';

export const CHAIN_BLOCKS = 0;
export const CHAIN_BROADCASTS = 1;

export type E2eCallMediaKind = 'audio' | 'video';

export interface E2eCallUpdate {
  // The height of the last applied block of the chain
  height: number;
  participantIds: string[];
  // To be sent with `sendConferenceCallBroadcast`, in this order
  broadcasts: string[];
  // Set once the participants have exchanged their proofs for the current height
  emojiHash?: string;
}

export interface E2eCallHandlers {
  // The volumes (0..1) that the participants send within their encrypted sound, by user id
  onAudioLevels?: (levels: Record<string, number>) => void;
  // The chain cannot be followed with this join's key: one was removed from the call, or a block was refused. The call
  // can be joined again with a new key. Without this handler, `onFailure` is told.
  onChainFailure?: (error: string) => void;
  // The call cannot be encrypted here: it must be left, as what is sent would not be encrypted
  onFailure?: (error: string) => void;
}

export const IS_E2E_CALL_SUPPORTED = typeof Worker !== 'undefined' && typeof WebAssembly !== 'undefined'
  && 'RTCRtpScriptTransform' in globalThis;

// Makes a new key, which is good for one join only, and the block that adds its owner to the chain:
// the first block of the chain if there is no `lastBlock`, a block upon the last one otherwise
export function prepareE2eJoin(params: { userId: string; lastBlock?: string }) {
  return request<{ publicKey: string; block: string }>('prepareJoin', params);
}

// Starts the call from the last block of the chain, as the server returned it after the join
export function startE2eCall(params: { lastBlock: string }) {
  return request<E2eCallUpdate>('start', params);
}

// Applies what the server returned for a chain: the blocks of `CHAIN_BLOCKS`, the proofs of `CHAIN_BROADCASTS`
export function applyE2eChainBlocks(params: { subChainId: number; blocks: string[] }) {
  return request<E2eCallUpdate>('applyChainBlocks', params);
}

// Makes the block that removes the users from the chain, for `deleteConferenceCallParticipants`
export function buildE2eRemovalBlock(params: { userIds: string[] }) {
  return request<string>('buildRemovalBlock', params);
}

// For the messages of the call, sent with `sendGroupCallEncryptedMessage`
export function encryptE2eCallData(params: { data: string }) {
  return request<string>('encryptData', params);
}

export function decryptE2eCallData(params: { fromUserId: string; data: string }) {
  return request<string>('decryptData', params);
}

// Makes all that the sender sends encrypted. To be called once per sender, before it sends.
export function attachE2eSender(sender: RTCRtpSender, kind: E2eCallMediaKind) {
  attach(sender, kind, true);
}

// Makes all that the receiver receives decrypted. To be called once per receiver, as its track arrives.
export function attachE2eReceiver(receiver: RTCRtpReceiver, kind: E2eCallMediaKind) {
  attach(receiver, kind, false);
}

// Tells whose streams are received: all the audio, video and screen sharing sources of each participant
export function setE2eSsrcUsers(userIdBySsrc: Record<number, string>) {
  notify('setSsrcUsers', { userIdBySsrc });
}

// One's own volume (0..1), which the others get only within the encrypted sound
export function setE2eAudioLevel(params: { level: number; isSpeech: boolean }) {
  notify('setAudioLevel', params);
}

export function setE2eCallHandlers(handlers: E2eCallHandlers) {
  currentHandlers = handlers;

  // A sender may fail to get its encryption before the handlers are set
  if (pendingFailure !== undefined && handlers.onFailure) {
    const error = pendingFailure;
    pendingFailure = undefined;
    handlers.onFailure(error);
  }
}

// For diagnostics: the frames encrypted and decrypted with the average time per frame, and the dropped frames by reason
export function getE2eCallStats() {
  return request<E2eCallStats>('getStats', {});
}

// Forgets the keys and the call. A new join needs `prepareE2eJoin` again.
export function stopE2eCall() {
  currentHandlers = {};
  pendingFailure = undefined;
  if (!worker) return Promise.resolve();
  return request<void>('stop', {});
}

// The worker stays once made: transforms that are attached to it keep working for the next call
let worker: Worker | undefined;
let currentHandlers: E2eCallHandlers = {};
let pendingFailure: string | undefined;
let lastRequestId = 0;
const pendingRequests = new Map<number, { resolve: (result: any) => void; reject: (error: Error) => void }>();

function request<T>(name: E2eCallRequestName, params: object) {
  const id = ++lastRequestId;
  return new Promise<T>((resolve, reject) => {
    pendingRequests.set(id, { resolve, reject });
    getWorker().postMessage({ id, name, params } satisfies E2eCallWorkerRequest);
  });
}

function notify(name: E2eCallRequestName, params: object) {
  getWorker().postMessage({ name, params } satisfies E2eCallWorkerRequest);
}

// A sender or receiver left without its transform would send or play the media as it is, so the call cannot go on
function attach(target: RTCRtpSender | RTCRtpReceiver, kind: E2eCallMediaKind, isSender: boolean) {
  try {
    target.transform = new RTCRtpScriptTransform(getWorker(), { kind, isSender } satisfies E2eTransformOptions);
  } catch (err) {
    const error = `The ${kind} ${isSender ? 'sender' : 'receiver'} cannot be encrypted: ${String(err)}`;
    if (currentHandlers.onFailure) {
      currentHandlers.onFailure(error);
    } else {
      pendingFailure = error;
    }
  }
}

function getWorker() {
  if (!worker) {
    worker = new Worker(new URL('./e2eCall.worker.ts', import.meta.url), { type: 'module' });
    worker.addEventListener('message', handleWorkerMessage);
    worker.addEventListener('error', handleWorkerError);
  }
  return worker;
}

function handleWorkerMessage(e: MessageEvent<E2eCallWorkerMessage>) {
  const message = e.data;
  switch (message.type) {
    case 'response': {
      const pendingRequest = pendingRequests.get(message.id);
      if (!pendingRequest) return;
      pendingRequests.delete(message.id);
      if (message.error !== undefined) {
        pendingRequest.reject(new Error(message.error));
      } else {
        pendingRequest.resolve(message.result);
      }
      break;
    }
    case 'audioLevels':
      currentHandlers.onAudioLevels?.(message.levels);
      break;
    case 'failure':
      (currentHandlers.onChainFailure || currentHandlers.onFailure)?.(message.error);
      break;
  }
}

// The worker handles its errors itself, so this is a worker that could not load: it is dropped with its requests
function handleWorkerError(e: ErrorEvent) {
  const error = `The encryption worker failed: ${e.message}`;
  worker?.terminate();
  worker = undefined;
  pendingRequests.forEach(({ reject }) => reject(new Error(error)));
  pendingRequests.clear();
  currentHandlers.onFailure?.(error);
}
