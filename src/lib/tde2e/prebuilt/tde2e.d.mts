// The Emscripten module that `tde2e.mjs` makes: the C ABI of `wrapper/tde2e_wasm.cpp`.
// Pointers are numbers, 64-bit ids are BigInt, and every `_tde2e_*` function but the result accessors returns a status.
export interface Tde2eWasmModule {
  HEAPU8: Uint8Array;
  UTF8ToString(ptr: number): string;
  _malloc(size: number): number;
  _free(ptr: number): void;

  _tde2e_result_ptr(): number;
  _tde2e_result_len(): number;
  _tde2e_result_int(): bigint;
  _tde2e_error_message(): number;
  _tde2e_result_clear(): void;
  _tde2e_set_log_verbosity_level(level: number): number;

  _tde2e_key_generate_temporary_private_key(): number;
  _tde2e_key_to_public_key(keyId: bigint): number;
  _tde2e_key_from_public_key(ptr: number, len: number): number;
  _tde2e_key_destroy(keyId: bigint): number;

  _tde2e_call_create_zero_block(privateKeyId: bigint, statePtr: number, stateLen: number): number;
  _tde2e_call_create_self_add_block(
    privateKeyId: bigint, blockPtr: number, blockLen: number, userId: bigint, publicKeyId: bigint, permissions: number,
  ): number;
  _tde2e_call_create(userId: bigint, privateKeyId: bigint, blockPtr: number, blockLen: number): number;
  _tde2e_call_apply_block(callId: bigint, blockPtr: number, blockLen: number): number;
  _tde2e_call_create_change_state_block(callId: bigint, statePtr: number, stateLen: number): number;
  _tde2e_call_get_state(callId: bigint): number;
  _tde2e_call_get_height(callId: bigint): number;
  _tde2e_call_encrypt(
    callId: bigint, channelId: number, dataPtr: number, dataLen: number, unencryptedPrefixSize: number,
  ): number;
  _tde2e_call_decrypt(callId: bigint, senderUserId: bigint, channelId: number, dataPtr: number, dataLen: number): number;
  _tde2e_call_pull_outbound_messages(callId: bigint): number;
  _tde2e_call_receive_inbound_message(callId: bigint, messagePtr: number, messageLen: number): number;
  _tde2e_call_get_verification_state(callId: bigint): number;
  _tde2e_call_get_verification_words(callId: bigint): number;
  _tde2e_call_describe(callId: bigint): number;
  _tde2e_call_describe_block(blockPtr: number, blockLen: number): number;
  _tde2e_call_describe_message(messagePtr: number, messageLen: number): number;
  _tde2e_block_height(blockPtr: number, blockLen: number): number;
  _tde2e_call_destroy(callId: bigint): number;
}

export interface Tde2eModuleOptions {
  // Called with the imports of the module; `onReady` takes the instance. The module never loads if it is not called.
  instantiateWasm(imports: WebAssembly.Imports, onReady: (instance: WebAssembly.Instance) => void): object;
}

export default function createTde2eModule(options: Tde2eModuleOptions): Promise<Tde2eWasmModule>;
