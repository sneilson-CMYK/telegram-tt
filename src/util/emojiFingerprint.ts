const EMOJI_PART_SIZE = 8;

// The emoji that Telegram's apps show for the key of a call: one for each 8 bytes of the hash, read as a big-endian
// number without its top bit, out of the table of `phoneCallEmojiConstants`
export function buildEmojiFingerprint(hash: Uint8Array, emojiData: Uint16Array, emojiOffsets: number[]) {
  const result = [];
  const emojiCount = emojiOffsets.length - 1;
  for (let partOffset = 0; partOffset + EMOJI_PART_SIZE <= hash.byteLength; partOffset += EMOJI_PART_SIZE) {
    const value = computeEmojiIndex(hash.subarray(partOffset, partOffset + EMOJI_PART_SIZE));
    const index = Number(value % BigInt(emojiCount));
    const offset = emojiOffsets[index];
    const size = emojiOffsets[index + 1] - offset;
    result.push(String.fromCharCode(...emojiData.subarray(offset, offset + size)));
  }
  return result.join('');
}

// https://github.com/TelegramV/App/blob/ead52320975362139cabad18cf8346f98c349a22/src/js/MTProto/Calls/Internal.js#L72
function computeEmojiIndex(bytes: Uint8Array) {
  return ((BigInt(bytes[0]) & 0x7Fn) << 56n)
    | ((BigInt(bytes[1]) << 48n))
    | ((BigInt(bytes[2]) << 40n))
    | ((BigInt(bytes[3]) << 32n))
    | ((BigInt(bytes[4]) << 24n))
    | ((BigInt(bytes[5]) << 16n))
    | ((BigInt(bytes[6]) << 8n))
    | ((BigInt(bytes[7])));
}
