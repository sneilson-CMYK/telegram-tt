// A typed binding over Telegram's `tde2e` library, compiled to WebAssembly (see README.md).
// One module instance holds one keychain: key and call ids are valid only within it.
import type { Tde2eWasmModule } from './prebuilt/tde2e.mjs';

import createTde2eModule from './prebuilt/tde2e.mjs';

export interface Tde2eParticipant {
  userId: bigint;
  publicKeyId: bigint;
  permissions: number;
}

export interface Tde2eVerificationState {
  height: number;
  emojiHash?: Uint8Array;
}

// `tde2e_api::ErrorCode`: the call can no longer be used, and every later request about it fails the same way
export const TDE2E_ERROR_CALL_FAILED = 601;
// The participant may add and remove participants, as every joiner of a conference call may
export const TDE2E_PERMISSIONS_ALL = 3;

// The records of `wrapper/tde2e_wasm.cpp`, little-endian
const UINT32_SIZE = 4;
const STATE_HEADER_SIZE = 8;
const PARTICIPANT_RECORD_SIZE = 20;
const PARTICIPANT_PUBLIC_KEY_ID_OFFSET = 8;
const PARTICIPANT_PERMISSIONS_OFFSET = 16;
const VERIFICATION_HAS_HASH_OFFSET = 4;

export class Tde2eError extends Error {
  constructor(readonly code: number, message: string) {
    super(`[${code}] ${message}`);
  }
}

type WasmBytesFunction = (ptr: number, len: number) => number;

// `logVerbosity` is tdlib's: 0 for fatal errors only, 1 with errors, which go to the console
export async function loadTde2e(
  instantiate: (imports: WebAssembly.Imports) => Promise<WebAssembly.Instance>,
  logVerbosity: number,
) {
  const module = await new Promise<Tde2eWasmModule>((resolve, reject) => {
    createTde2eModule({
      instantiateWasm(imports, onReady) {
        instantiate(imports).then(onReady, reject);
        return {};
      },
    }).then(resolve, reject);
  });
  const tde2e = new Tde2e(module);
  tde2e.setLogVerbosity(logVerbosity);
  return tde2e;
}

export class Tde2e {
  constructor(private readonly module: Tde2eWasmModule) {}

  setLogVerbosity(level: number) {
    this.invoke('set_log_verbosity_level', () => this.module._tde2e_set_log_verbosity_level(level));
  }

  generatePrivateKey() {
    this.invoke('key_generate_temporary_private_key', () => this.module._tde2e_key_generate_temporary_private_key());
    return this.module._tde2e_result_int();
  }

  // The 32-byte Ed25519 public key
  getPublicKey(privateKeyId: bigint) {
    this.invoke('key_to_public_key', () => this.module._tde2e_key_to_public_key(privateKeyId));
    return this.readBytes();
  }

  importPublicKey(publicKey: Uint8Array) {
    this.invokeWithBytes('key_from_public_key', publicKey, (ptr, len) => (
      this.module._tde2e_key_from_public_key(ptr, len)
    ));
    return this.module._tde2e_result_int();
  }

  destroyKey(keyId: bigint) {
    this.invoke('key_destroy', () => this.module._tde2e_key_destroy(keyId));
  }

  // Blocks are made in the local form, and the functions that take blocks or broadcasts take them only in the form
  // the server returns them in: with the constructor id at their start incremented by one
  createZeroBlock(privateKeyId: bigint, participants: Tde2eParticipant[]) {
    this.invokeWithBytes('call_create_zero_block', encodeState(participants), (ptr, len) => (
      this.module._tde2e_call_create_zero_block(privateKeyId, ptr, len)
    ));
    return this.readBytes();
  }

  createSelfAddBlock(privateKeyId: bigint, lastServerBlock: Uint8Array, self: Tde2eParticipant) {
    this.invokeWithBytes('call_create_self_add_block', lastServerBlock, (ptr, len) => (
      this.module._tde2e_call_create_self_add_block(
        privateKeyId, ptr, len, self.userId, self.publicKeyId, self.permissions,
      )
    ));
    return this.readBytes();
  }

  // Uses up the key, even when it fails
  createCall(userId: bigint, privateKeyId: bigint, lastServerBlock: Uint8Array) {
    this.invokeWithBytes('call_create', lastServerBlock, (ptr, len) => (
      this.module._tde2e_call_create(userId, privateKeyId, ptr, len)
    ));
    return this.module._tde2e_result_int();
  }

  // Fails the call for good if the block is not the next one or is invalid
  applyBlock(callId: bigint, serverBlock: Uint8Array) {
    this.invokeWithBytes('call_apply_block', serverBlock, (ptr, len) => (
      this.module._tde2e_call_apply_block(callId, ptr, len)
    ));
  }

  getBlockHeight(block: Uint8Array) {
    this.invokeWithBytes('block_height', block, (ptr, len) => this.module._tde2e_block_height(ptr, len));
    return Number(this.module._tde2e_result_int());
  }

  createChangeStateBlock(callId: bigint, participants: Tde2eParticipant[]) {
    this.invokeWithBytes('call_create_change_state_block', encodeState(participants), (ptr, len) => (
      this.module._tde2e_call_create_change_state_block(callId, ptr, len)
    ));
    return this.readBytes();
  }

  getParticipants(callId: bigint) {
    this.invoke('call_get_state', () => this.module._tde2e_call_get_state(callId));
    return decodeParticipants(this.readBytes());
  }

  // The height inside the state that `call_get_state` returns is always 0, so this is the one to use
  getHeight(callId: bigint) {
    this.invoke('call_get_height', () => this.module._tde2e_call_get_height(callId));
    return Number(this.module._tde2e_result_int());
  }

  encrypt(callId: bigint, channelId: number, data: Uint8Array, unencryptedPrefixSize: number) {
    this.invokeWithBytes('call_encrypt', data, (ptr, len) => (
      this.module._tde2e_call_encrypt(callId, channelId, ptr, len, unencryptedPrefixSize)
    ));
    return this.readBytes();
  }

  // The unencrypted prefix comes back too: its size is in the packet
  decrypt(callId: bigint, senderUserId: bigint, channelId: number, packet: Uint8Array) {
    this.invokeWithBytes('call_decrypt', packet, (ptr, len) => (
      this.module._tde2e_call_decrypt(callId, senderUserId, channelId, ptr, len)
    ));
    return this.readBytes();
  }

  pullOutboundMessages(callId: bigint) {
    this.invoke('call_pull_outbound_messages', () => this.module._tde2e_call_pull_outbound_messages(callId));
    return decodeList(this.readBytes());
  }

  receiveInboundMessage(callId: bigint, serverMessage: Uint8Array) {
    this.invokeWithBytes('call_receive_inbound_message', serverMessage, (ptr, len) => (
      this.module._tde2e_call_receive_inbound_message(callId, ptr, len)
    ));
    return decodeVerificationState(this.readBytes());
  }

  getVerificationState(callId: bigint) {
    this.invoke('call_get_verification_state', () => this.module._tde2e_call_get_verification_state(callId));
    return decodeVerificationState(this.readBytes());
  }

  destroyCall(callId: bigint) {
    this.invoke('call_destroy', () => this.module._tde2e_call_destroy(callId));
  }

  private invoke(name: string, run: () => number) {
    const code = run();
    if (code !== 0) {
      throw new Tde2eError(code, `${name}: ${this.module.UTF8ToString(this.module._tde2e_error_message())}`);
    }
  }

  private invokeWithBytes(name: string, bytes: Uint8Array, run: WasmBytesFunction) {
    const ptr = this.module._malloc(bytes.length || 1);
    if (!ptr) throw new Error(`${name}: out of wasm memory`);

    try {
      // `HEAPU8` is replaced when the memory grows, so it is read after the allocation
      this.module.HEAPU8.set(bytes, ptr);
      this.invoke(name, () => run(ptr, bytes.length));
    } finally {
      this.module._free(ptr);
    }
  }

  // A copy: the result is overwritten by the next call
  private readBytes() {
    const ptr = this.module._tde2e_result_ptr();
    return this.module.HEAPU8.slice(ptr, ptr + this.module._tde2e_result_len());
  }
}

// `CallState`: i32 height, u32 count, then per participant i64 user id, i64 public key id, i32 permissions
function encodeState(participants: Tde2eParticipant[]) {
  const bytes = new Uint8Array(STATE_HEADER_SIZE + PARTICIPANT_RECORD_SIZE * participants.length);
  const view = new DataView(bytes.buffer);
  view.setUint32(UINT32_SIZE, participants.length, true);
  participants.forEach(({ userId, publicKeyId, permissions }, i) => {
    const offset = STATE_HEADER_SIZE + PARTICIPANT_RECORD_SIZE * i;
    view.setBigInt64(offset, userId, true);
    view.setBigInt64(offset + PARTICIPANT_PUBLIC_KEY_ID_OFFSET, publicKeyId, true);
    view.setInt32(offset + PARTICIPANT_PERMISSIONS_OFFSET, permissions, true);
  });
  return bytes;
}

function decodeParticipants(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = view.getUint32(UINT32_SIZE, true);
  const participants: Tde2eParticipant[] = [];
  for (let i = 0; i < count; i++) {
    const offset = STATE_HEADER_SIZE + PARTICIPANT_RECORD_SIZE * i;
    participants.push({
      userId: view.getBigInt64(offset, true),
      publicKeyId: view.getBigInt64(offset + PARTICIPANT_PUBLIC_KEY_ID_OFFSET, true),
      permissions: view.getInt32(offset + PARTICIPANT_PERMISSIONS_OFFSET, true),
    });
  }
  return participants;
}

// i32 height, u8 has hash, then the 64-byte emoji hash
function decodeVerificationState(bytes: Uint8Array): Tde2eVerificationState {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return {
    height: view.getInt32(0, true),
    emojiHash: bytes[VERIFICATION_HAS_HASH_OFFSET] ? bytes.slice(VERIFICATION_HAS_HASH_OFFSET + 1) : undefined,
  };
}

// u32 count, then per item u32 length and the bytes
function decodeList(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = view.getUint32(0, true);
  const items: Uint8Array[] = [];
  let offset = UINT32_SIZE;
  for (let i = 0; i < count; i++) {
    const length = view.getUint32(offset, true);
    items.push(bytes.slice(offset + UINT32_SIZE, offset + UINT32_SIZE + length));
    offset += UINT32_SIZE + length;
  }
  return items;
}
