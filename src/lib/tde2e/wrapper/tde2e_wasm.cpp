// tde2e_wasm.cpp - plain C ABI over tde2e_api:: (td/tde2e/td/e2e/e2e_api.h) for Emscripten.
//
// Calling convention (one rule for every function):
//   * Every exported function returns int32_t status: 0 = OK, otherwise the tde2e_api::ErrorCode value
//     (100..602, see e2e_errors.h). The error text is then available via tde2e_error_message() (NUL-terminated
//     UTF-8, valid until the next call).
//   * Inputs: byte buffers are (const uint8_t *ptr, uint32_t len) pairs in wasm memory (caller malloc/free).
//     64-bit ids (key ids, call ids, user ids) are int64_t arguments -> BigInt in JS (-sWASM_BIGINT, default).
//   * Outputs: on success a function stores its result in ONE global "last result":
//       - integer results (ids, height)          -> tde2e_result_int()   (int64_t)
//       - byte / string / structured results     -> tde2e_result_ptr() + tde2e_result_len()
//     The result stays valid until the next call into this module; copy it out immediately.
//   * Structured outputs are little-endian binary records:
//       CallState     : i32 height, u32 n, n x { i64 user_id, i64 public_key_id, i32 permissions }  (20 bytes each)
//       Verification  : i32 height, u8 has_emoji_hash, [emoji_hash bytes (64) if has_emoji_hash]
//       Words / list  : i32 height (words only), u32 n, n x { u32 len, bytes }
//   * Structured inputs (CallState for zero/change-state blocks) use the same CallState layout.
//
// The module holds a single tde2e keychain (all key/call ids live in one wasm instance), like tdlib itself.
#include "td/e2e/e2e_api.h"

#include "td/e2e/Blockchain.h"
#include "td/telegram/e2e_api.h"
#include "td/utils/tl_parsers.h"

#include <emscripten/emscripten.h>

#include <cstdint>
#include <cstring>
#include <string>
#include <vector>

namespace {

std::string g_result;         // last byte result
int64_t g_result_int = 0;     // last integer result
std::string g_error;          // last error message

void put_u32(std::string &s, uint32_t v) {
  s.append(reinterpret_cast<const char *>(&v), 4);
}
void put_i32(std::string &s, int32_t v) {
  s.append(reinterpret_cast<const char *>(&v), 4);
}
void put_i64(std::string &s, int64_t v) {
  s.append(reinterpret_cast<const char *>(&v), 8);
}

template <class T>
int32_t fail(const tde2e_api::Result<T> &r) {
  const auto &e = r.error();
  g_error = e.message;
  if (g_error.empty()) {
    g_error = std::string(tde2e_api::error_string(e.code));
  }
  int32_t code = static_cast<int32_t>(e.code);
  return code == 0 ? static_cast<int32_t>(tde2e_api::ErrorCode::UnknownError) : code;
}

int32_t fail_input(const char *msg) {
  g_error = msg;
  return static_cast<int32_t>(tde2e_api::ErrorCode::InvalidInput);
}

int32_t ok() {
  g_error.clear();
  return 0;
}

template <class T>
int32_t ret_int(const tde2e_api::Result<T> &r) {
  if (r.is_error()) {
    return fail(r);
  }
  g_result_int = static_cast<int64_t>(r.value());
  g_result.clear();
  return ok();
}

template <class T>
int32_t ret_bytes(const tde2e_api::Result<T> &r) {
  if (r.is_error()) {
    return fail(r);
  }
  g_result.assign(r.value().data(), r.value().size());
  return ok();
}

std::string_view as_view(const uint8_t *p, uint32_t n) {
  if (n == 0) {
    return std::string_view();
  }
  return std::string_view(reinterpret_cast<const char *>(p), n);
}

void encode_call_state(const tde2e_api::CallState &st) {
  g_result.clear();
  put_i32(g_result, st.height);
  put_u32(g_result, static_cast<uint32_t>(st.participants.size()));
  for (auto &p : st.participants) {
    put_i64(g_result, p.user_id);
    put_i64(g_result, p.public_key_id);
    put_i32(g_result, p.permissions);
  }
}

bool decode_call_state(const uint8_t *p, uint32_t n, tde2e_api::CallState &st) {
  if (n < 8) {
    return false;
  }
  int32_t height;
  uint32_t count;
  std::memcpy(&height, p, 4);
  std::memcpy(&count, p + 4, 4);
  if (static_cast<uint64_t>(n) != 8 + static_cast<uint64_t>(count) * 20) {
    return false;
  }
  st.height = height;
  st.participants.clear();
  const uint8_t *q = p + 8;
  for (uint32_t i = 0; i < count; i++, q += 20) {
    tde2e_api::CallParticipant part;
    std::memcpy(&part.user_id, q, 8);
    std::memcpy(&part.public_key_id, q + 8, 8);
    std::memcpy(&part.permissions, q + 16, 4);
    st.participants.push_back(part);
  }
  return true;
}

int32_t ret_call_state(const tde2e_api::Result<tde2e_api::CallState> &r) {
  if (r.is_error()) {
    return fail(r);
  }
  encode_call_state(r.value());
  return ok();
}

int32_t ret_verification_state(const tde2e_api::Result<tde2e_api::CallVerificationState> &r) {
  if (r.is_error()) {
    return fail(r);
  }
  const auto &v = r.value();
  g_result.clear();
  put_i32(g_result, v.height);
  g_result.push_back(v.emoji_hash ? 1 : 0);
  if (v.emoji_hash) {
    g_result += *v.emoji_hash;
  }
  return ok();
}

}  // namespace

extern "C" {

// ---- result / error accessors -------------------------------------------------------------------------------------
EMSCRIPTEN_KEEPALIVE const uint8_t *tde2e_result_ptr() {
  return reinterpret_cast<const uint8_t *>(g_result.data());
}
EMSCRIPTEN_KEEPALIVE uint32_t tde2e_result_len() {
  return static_cast<uint32_t>(g_result.size());
}
EMSCRIPTEN_KEEPALIVE int64_t tde2e_result_int() {
  return g_result_int;
}
EMSCRIPTEN_KEEPALIVE const char *tde2e_error_message() {
  return g_error.c_str();
}
// Frees the memory held by the last result (e.g. after a large decrypt); optional.
EMSCRIPTEN_KEEPALIVE void tde2e_result_clear() {
  std::string().swap(g_result);
}

EMSCRIPTEN_KEEPALIVE int32_t tde2e_set_log_verbosity_level(int32_t level) {
  auto r = tde2e_api::set_log_verbosity_level(level);
  if (r.is_error()) {
    return fail(r);
  }
  return ok();
}

// ---- keys -----------------------------------------------------------------------------------------------------------
// -> result_int = PrivateKeyId
EMSCRIPTEN_KEEPALIVE int32_t tde2e_key_generate_temporary_private_key() {
  return ret_int(tde2e_api::key_generate_temporary_private_key());
}
// -> result bytes = 32-byte public key
EMSCRIPTEN_KEEPALIVE int32_t tde2e_key_to_public_key(int64_t key_id) {
  return ret_bytes(tde2e_api::key_to_public_key(key_id));
}
// public key bytes -> result_int = PublicKeyId (needed for CallParticipant.public_key_id)
EMSCRIPTEN_KEEPALIVE int32_t tde2e_key_from_public_key(const uint8_t *pk, uint32_t pk_len) {
  return ret_int(tde2e_api::key_from_public_key(as_view(pk, pk_len)));
}
EMSCRIPTEN_KEEPALIVE int32_t tde2e_key_destroy(int64_t key_id) {
  auto r = tde2e_api::key_destroy(key_id);
  if (r.is_error()) {
    return fail(r);
  }
  return ok();
}

// ---- call blockchain --------------------------------------------------------------------------------------------------
// state = CallState record -> result bytes = block (LOCAL format: must go through the server, see REPORT.md)
EMSCRIPTEN_KEEPALIVE int32_t tde2e_call_create_zero_block(int64_t private_key_id, const uint8_t *state,
                                                          uint32_t state_len) {
  tde2e_api::CallState st;
  if (!decode_call_state(state, state_len, st)) {
    return fail_input("bad CallState record");
  }
  return ret_bytes(tde2e_api::call_create_zero_block(private_key_id, st));
}
// previous_block = last block AS RETURNED BY THE SERVER -> result bytes = new block (local format)
EMSCRIPTEN_KEEPALIVE int32_t tde2e_call_create_self_add_block(int64_t private_key_id, const uint8_t *prev,
                                                              uint32_t prev_len, int64_t self_user_id,
                                                              int64_t self_public_key_id, int32_t self_permissions) {
  tde2e_api::CallParticipant self{self_user_id, self_public_key_id, self_permissions};
  return ret_bytes(tde2e_api::call_create_self_add_block(private_key_id, as_view(prev, prev_len), self));
}
// last_block = server-format block -> result_int = CallId
EMSCRIPTEN_KEEPALIVE int32_t tde2e_call_create(int64_t user_id, int64_t private_key_id, const uint8_t *block,
                                               uint32_t block_len) {
  return ret_int(tde2e_api::call_create(user_id, private_key_id, as_view(block, block_len)));
}
// server-format block -> result = CallState record
EMSCRIPTEN_KEEPALIVE int32_t tde2e_call_apply_block(int64_t call_id, const uint8_t *block, uint32_t block_len) {
  return ret_call_state(tde2e_api::call_apply_block(call_id, as_view(block, block_len)));
}
// CallState record -> result bytes = block (local format)
EMSCRIPTEN_KEEPALIVE int32_t tde2e_call_create_change_state_block(int64_t call_id, const uint8_t *state,
                                                                  uint32_t state_len) {
  tde2e_api::CallState st;
  if (!decode_call_state(state, state_len, st)) {
    return fail_input("bad CallState record");
  }
  return ret_bytes(tde2e_api::call_create_change_state_block(call_id, st));
}
// -> result = CallState record
EMSCRIPTEN_KEEPALIVE int32_t tde2e_call_get_state(int64_t call_id) {
  return ret_call_state(tde2e_api::call_get_state(call_id));
}
// -> result_int = height
EMSCRIPTEN_KEEPALIVE int32_t tde2e_call_get_height(int64_t call_id) {
  return ret_int(tde2e_api::call_get_height(call_id));
}

// ---- media encryption ---------------------------------------------------------------------------------------------
// -> result bytes = packet
EMSCRIPTEN_KEEPALIVE int32_t tde2e_call_encrypt(int64_t call_id, int32_t channel_id, const uint8_t *msg,
                                                uint32_t msg_len, uint32_t unencrypted_prefix_size) {
  return ret_bytes(tde2e_api::call_encrypt(call_id, channel_id, as_view(msg, msg_len), unencrypted_prefix_size));
}
// sender_user_id = user id of the participant who encrypted the packet -> result bytes = plaintext
EMSCRIPTEN_KEEPALIVE int32_t tde2e_call_decrypt(int64_t call_id, int64_t sender_user_id, int32_t channel_id,
                                                const uint8_t *packet, uint32_t packet_len) {
  return ret_bytes(tde2e_api::call_decrypt(call_id, sender_user_id, channel_id, as_view(packet, packet_len)));
}

// ---- emoji verification (blockchain subchain 1 broadcasts) ------------------------------------------------------------
// -> result = list record: u32 n, n x { u32 len, bytes }  (each item = local-format broadcast to send to the server)
EMSCRIPTEN_KEEPALIVE int32_t tde2e_call_pull_outbound_messages(int64_t call_id) {
  auto r = tde2e_api::call_pull_outbound_messages(call_id);
  if (r.is_error()) {
    return fail(r);
  }
  g_result.clear();
  put_u32(g_result, static_cast<uint32_t>(r.value().size()));
  for (auto &m : r.value()) {
    put_u32(g_result, static_cast<uint32_t>(m.size()));
    g_result += m;
  }
  return ok();
}
// server-format broadcast -> result = Verification record
EMSCRIPTEN_KEEPALIVE int32_t tde2e_call_receive_inbound_message(int64_t call_id, const uint8_t *msg,
                                                                uint32_t msg_len) {
  return ret_verification_state(tde2e_api::call_receive_inbound_message(call_id, as_view(msg, msg_len)));
}
// -> result = Verification record
EMSCRIPTEN_KEEPALIVE int32_t tde2e_call_get_verification_state(int64_t call_id) {
  return ret_verification_state(tde2e_api::call_get_verification_state(call_id));
}
// -> result = i32 height, u32 n, n x { u32 len, utf8 }
EMSCRIPTEN_KEEPALIVE int32_t tde2e_call_get_verification_words(int64_t call_id) {
  auto r = tde2e_api::call_get_verification_words(call_id);
  if (r.is_error()) {
    return fail(r);
  }
  g_result.clear();
  put_i32(g_result, r.value().height);
  put_u32(g_result, static_cast<uint32_t>(r.value().words.size()));
  for (auto &w : r.value().words) {
    put_u32(g_result, static_cast<uint32_t>(w.size()));
    g_result += w;
  }
  return ok();
}

// ---- diagnostics / lifetime ---------------------------------------------------------------------------------------------
// -> result bytes = UTF-8 text
EMSCRIPTEN_KEEPALIVE int32_t tde2e_call_describe(int64_t call_id) {
  return ret_bytes(tde2e_api::call_describe(call_id));
}
EMSCRIPTEN_KEEPALIVE int32_t tde2e_call_describe_block(const uint8_t *block, uint32_t block_len) {
  return ret_bytes(tde2e_api::call_describe_block(as_view(block, block_len)));
}
EMSCRIPTEN_KEEPALIVE int32_t tde2e_call_describe_message(const uint8_t *msg, uint32_t msg_len) {
  return ret_bytes(tde2e_api::call_describe_message(as_view(msg, msg_len)));
}
// server- or local-format block -> result_int = the block's height. Parsed as call_describe_block does: a client
// checks it before call_apply_block, which fails the whole call on a block that is not the next one.
EMSCRIPTEN_KEEPALIVE int32_t tde2e_block_height(const uint8_t *block, uint32_t block_len) {
  auto r_local = tde2e_core::Blockchain::from_any_to_local(std::string(as_view(block, block_len)));
  if (r_local.is_error()) {
    return fail_input(r_local.error().message().c_str());
  }
  auto local = r_local.move_as_ok();
  td::TlParser parser(local);
  if (parser.fetch_int() != td::e2e_api::e2e_chain_block::ID) {
    return fail_input("not a block");
  }
  auto parsed = td::e2e_api::e2e_chain_block::fetch(parser);
  parser.fetch_end();
  if (parser.get_status().is_error()) {
    return fail_input("malformed block");
  }
  g_result_int = parsed->height_;
  g_result.clear();
  return ok();
}
EMSCRIPTEN_KEEPALIVE int32_t tde2e_call_destroy(int64_t call_id) {
  auto r = tde2e_api::call_destroy(call_id);
  if (r.is_error()) {
    return fail(r);
  }
  return ok();
}

}  // extern "C"
