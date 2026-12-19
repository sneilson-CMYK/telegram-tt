// The key chain of one conference call at a time and the encryption with its key, on one `tde2e` instance.
// Bytes come and go as the strings of `serializeBytes` in `src/api/gramjs/helpers/misc.ts`.
import type { E2eCallUpdate } from './e2eCall';
import type { Tde2e, Tde2eParticipant } from './tde2e';

import { TDE2E_ERROR_CALL_FAILED, TDE2E_PERMISSIONS_ALL, Tde2eError } from './tde2e';

// The sub-chains of `phone.getGroupCallChainBlocks`: blocks, and the proofs of the emoji verification
const SUB_CHAIN_BLOCKS = 0;
const SUB_CHAIN_BROADCASTS = 1;
// The official clients encrypt all media and messages of a call on one channel
const CHANNEL_ID = 0;
const SERIALIZE_BYTES_CHUNK_SIZE = 0x8000;

export class E2eCallSession {
  private userId?: bigint;

  private privateKeyId?: bigint;

  private publicKeyId?: bigint;

  private callId?: bigint;

  private failure?: string;

  constructor(private readonly tde2e: Tde2e, private readonly onFailure: (error: string) => void) {}

  get isActive() {
    return this.callId !== undefined && !this.failure;
  }

  // A new key for every join: `call_create` takes a key once only, even when it fails
  prepareJoin({ userId, lastBlock }: { userId: string; lastBlock?: string }) {
    this.stop();

    const { tde2e } = this;
    const privateKeyId = tde2e.generatePrivateKey();
    const publicKey = tde2e.getPublicKey(privateKeyId);
    const publicKeyId = tde2e.importPublicKey(publicKey);
    const self: Tde2eParticipant = { userId: BigInt(userId), publicKeyId, permissions: TDE2E_PERMISSIONS_ALL };
    this.userId = self.userId;
    this.privateKeyId = privateKeyId;
    this.publicKeyId = publicKeyId;

    const block = lastBlock
      ? tde2e.createSelfAddBlock(privateKeyId, deserializeBytes(lastBlock), self)
      : tde2e.createZeroBlock(privateKeyId, [self]);

    return { publicKey: serializeBytes(publicKey), block: serializeBytes(block) };
  }

  start({ lastBlock }: { lastBlock: string }) {
    if (this.privateKeyId === undefined || this.userId === undefined) throw new Error('No key: prepare the join first');
    if (this.callId !== undefined) throw new Error('The call is started already');

    this.callId = this.tde2e.createCall(this.userId, this.privateKeyId, deserializeBytes(lastBlock));
    return this.buildUpdate();
  }

  // Blocks the call has already are skipped, and a block past the next one stops the application, since applying a
  // block other than the next one fails the call: the height that comes back tells how far it got.
  // Broadcasts that are outdated or repeated are skipped.
  applyChainBlocks({ subChainId, blocks }: { subChainId: number; blocks: string[] }) {
    const callId = this.getCallId();

    if (subChainId === SUB_CHAIN_BLOCKS) {
      for (const block of blocks) {
        const bytes = deserializeBytes(block);
        const blockHeight = this.tde2e.getBlockHeight(bytes);
        const height = this.runCallRequest(() => this.tde2e.getHeight(callId));
        if (blockHeight <= height) continue;
        if (blockHeight > height + 1) break;

        this.runCallRequest(() => this.tde2e.applyBlock(callId, bytes));
      }
    } else if (subChainId === SUB_CHAIN_BROADCASTS) {
      blocks.forEach((block) => {
        try {
          this.runCallRequest(() => this.tde2e.receiveInboundMessage(callId, deserializeBytes(block)));
        } catch (err) {
          if (this.failure) throw err;
        }
      });
    } else {
      throw new Error(`Unknown sub-chain ${subChainId}`);
    }

    return this.buildUpdate();
  }

  buildRemovalBlock({ userIds }: { userIds: string[] }) {
    const callId = this.getCallId();
    const removedIds = new Set(userIds.map((id) => BigInt(id)));
    if (removedIds.has(this.userId!)) throw new Error('The block would remove oneself');

    const participants = this.runCallRequest(() => this.tde2e.getParticipants(callId))
      .filter(({ userId }) => !removedIds.has(userId));
    return serializeBytes(this.runCallRequest(() => this.tde2e.createChangeStateBlock(callId, participants)));
  }

  encryptData({ data }: { data: string }) {
    return serializeBytes(this.encryptFrame(deserializeBytes(data), 0));
  }

  decryptData({ fromUserId, data }: { fromUserId: string; data: string }) {
    return serializeBytes(this.decryptFrame(BigInt(fromUserId), deserializeBytes(data)));
  }

  encryptFrame(data: Uint8Array, unencryptedPrefixSize: number) {
    const callId = this.getCallId();
    return this.runCallRequest(() => this.tde2e.encrypt(callId, CHANNEL_ID, data, unencryptedPrefixSize));
  }

  decryptFrame(senderUserId: bigint, packet: Uint8Array) {
    const callId = this.getCallId();
    return this.runCallRequest(() => this.tde2e.decrypt(callId, senderUserId, CHANNEL_ID, packet));
  }

  stop() {
    const { tde2e, callId, privateKeyId, publicKeyId } = this;
    // These only fail for ids that are gone already
    if (callId !== undefined) ignoreError(() => tde2e.destroyCall(callId));
    if (privateKeyId !== undefined) ignoreError(() => tde2e.destroyKey(privateKeyId));
    if (publicKeyId !== undefined) ignoreError(() => tde2e.destroyKey(publicKeyId));

    this.userId = undefined;
    this.privateKeyId = undefined;
    this.publicKeyId = undefined;
    this.callId = undefined;
    this.failure = undefined;
  }

  private getCallId() {
    if (this.failure) throw new Error(this.failure);
    if (this.callId === undefined) throw new Error('The call is not started');
    return this.callId;
  }

  private buildUpdate(): E2eCallUpdate {
    const callId = this.getCallId();
    const { tde2e } = this;
    return this.runCallRequest(() => {
      const { emojiHash } = tde2e.getVerificationState(callId);
      return {
        height: tde2e.getHeight(callId),
        participantIds: tde2e.getParticipants(callId).map(({ userId }) => userId.toString()),
        broadcasts: tde2e.pullOutboundMessages(callId).map(serializeBytes),
        emojiHash: emojiHash && serializeBytes(emojiHash),
      };
    });
  }

  // The library fails the call for good when a block cannot be applied, one of them removes oneself, and the like
  private runCallRequest<T>(run: () => T) {
    try {
      return run();
    } catch (err) {
      if (err instanceof Tde2eError && err.code === TDE2E_ERROR_CALL_FAILED && !this.failure) {
        this.failure = err.message;
        this.onFailure(err.message);
      }
      throw err;
    }
  }
}

function ignoreError(run: () => void) {
  try {
    run();
  } catch {
    // Nothing to do
  }
}

function serializeBytes(value: Uint8Array) {
  let result = '';
  for (let i = 0; i < value.length; i += SERIALIZE_BYTES_CHUNK_SIZE) {
    result += String.fromCharCode(...value.subarray(i, i + SERIALIZE_BYTES_CHUNK_SIZE));
  }
  return result;
}

function deserializeBytes(value: string) {
  return Uint8Array.from(value, (char) => char.charCodeAt(0));
}
