// What a media frame carries besides the media, and what of it stays unencrypted, as the official clients do it
// (tgcalls `group/GroupFrameTransformer.cpp`): the SFU and the receiving WebRTC read those bytes

// Opus frames get `0x01` and a byte of speech flag and level before the encryption
const AUDIO_TRAILER_HAS_LEVEL = 0x01;
const AUDIO_SPEECH_FLAG = 0x80;
const AUDIO_LEVEL_MASK = 0x7f;
// The level is in -dBov: 0 is the loudest, 127 is silence
const AUDIO_LEVEL_SILENCE = 127;
const DECIBELS_PER_DECADE = 20;

const VP8_KEY_FRAME_PREFIX_SIZE = 10;

const H264_NAL_TYPE_MASK = 0x1f;
const H264_NAL_SLICE = 1;
const H264_NAL_IDR = 5;
const H264_NAL_SEI = 6;
const H264_NAL_SPS = 7;
const H264_NAL_PPS = 8;
const H264_NAL_STAP_A = 24;
const H264_NAL_FU_A = 28;
const H264_FU_A_START_FLAG = 0x80;
const H264_FU_A_HEADER_SIZE = 2;
const H264_STAP_A_HEADER_SIZE = 3;
// Where a fragment or an aggregate starts a slice, this much more stays clear for its `pic_parameter_set_id`
const H264_SLICE_HEADER_GUESS_SIZE = 4;
const H264_SHORT_START_CODE_SIZE = 3;
// The slice header size where it cannot be parsed
const H264_SLICE_HEADER_FALLBACK_SIZE = 4;
const H264_EXP_GOLOMB_MAX_ZEROS = 32;
const BITS_PER_BYTE = 8;

// `level` is the volume 0..1, linear, as the official clients map it: -dBov = trunc(-20 * log10(level)), 127 for 0.
// The receiver maps it back with 10 ^ (-dBov / 20), so levels come back at most 1 dB louder, and a level above 0.1
// (20 dB down) comes back above it, at 0.112 or more, and one at or below it at or below it.
export function buildAudioLevelByte(level: number, isSpeech: boolean) {
  const decibels = level > 0
    ? Math.min(Math.max(Math.trunc(-DECIBELS_PER_DECADE * Math.log10(level)), 0), AUDIO_LEVEL_SILENCE)
    : AUDIO_LEVEL_SILENCE;
  return (isSpeech ? AUDIO_SPEECH_FLAG : 0) | decibels;
}

export function appendAudioTrailer(frame: Uint8Array, levelByte: number) {
  const result = new Uint8Array(frame.length + 2);
  result.set(frame);
  result[frame.length] = AUDIO_TRAILER_HAS_LEVEL;
  result[frame.length + 1] = levelByte;
  return result;
}

// Older senders add a 1-byte trailer without the level. Silence comes back as 0.
export function stripAudioTrailer(data: Uint8Array): { frame: Uint8Array; level?: number } {
  if (data.length < 2) return { frame: data };

  if (data[data.length - 2] & AUDIO_TRAILER_HAS_LEVEL) {
    const decibels = data[data.length - 1] & AUDIO_LEVEL_MASK;
    return {
      frame: data.subarray(0, data.length - 2),
      level: decibels === AUDIO_LEVEL_SILENCE ? 0 : 10 ** (-decibels / DECIBELS_PER_DECADE),
    };
  }

  return { frame: data.subarray(0, data.length - 1) };
}

// The payload header, with the size of the picture on key frames
export function getVp8PrefixSize(frame: Uint8Array) {
  if (!frame.length) return 0;
  const isKeyFrame = (frame[0] & 1) === 0;
  return isKeyFrame ? Math.min(VP8_KEY_FRAME_PREFIX_SIZE, frame.length) : 1;
}

// SPS, PPS and SEI stay clear, and the first slice up to its `pic_parameter_set_id`, which the receiving WebRTC
// checks. It writes 4-byte start codes when it puts a frame together, so the 3-byte ones are made 4 bytes long.
export function prepareH264Frame(frame: Uint8Array) {
  const nalus = findH264Nalus(frame);
  if (!nalus.length) return { data: frame, prefixSize: 0 };

  let clearEnd = 0;
  const shortStartCodeOffsets: number[] = [];
  for (const { startOffset, payloadOffset, payloadSize } of nalus) {
    if (payloadOffset - startOffset === H264_SHORT_START_CODE_SIZE) {
      shortStartCodeOffsets.push(startOffset);
    }

    let headerEnd = payloadOffset + 1;
    if (payloadSize >= 1) {
      const type = frame[payloadOffset] & H264_NAL_TYPE_MASK;
      if (type === H264_NAL_FU_A) {
        if (payloadSize >= H264_FU_A_HEADER_SIZE) {
          headerEnd = payloadOffset + H264_FU_A_HEADER_SIZE;
          const fuHeader = frame[payloadOffset + 1];
          if ((fuHeader & H264_FU_A_START_FLAG) && isH264Slice(fuHeader & H264_NAL_TYPE_MASK)) {
            headerEnd += H264_SLICE_HEADER_GUESS_SIZE;
          }
        }
      } else if (type === H264_NAL_STAP_A) {
        if (payloadSize >= H264_STAP_A_HEADER_SIZE) {
          headerEnd = payloadOffset + H264_STAP_A_HEADER_SIZE;
          if (payloadSize > H264_STAP_A_HEADER_SIZE
            && isH264Slice(frame[payloadOffset + H264_STAP_A_HEADER_SIZE] & H264_NAL_TYPE_MASK)) {
            headerEnd += H264_SLICE_HEADER_GUESS_SIZE;
          }
        }
      } else if (isH264Slice(type)) {
        headerEnd = payloadOffset + getH264SliceHeaderSize(frame.subarray(payloadOffset, payloadOffset + payloadSize));
        clearEnd = Math.max(clearEnd, headerEnd);
        break;
      } else if (type === H264_NAL_SPS || type === H264_NAL_PPS || type === H264_NAL_SEI) {
        headerEnd = payloadOffset + payloadSize;
      }
    }

    clearEnd = Math.max(clearEnd, headerEnd);
  }

  const data = new Uint8Array(frame.length + shortStartCodeOffsets.length);
  let copiedEnd = 0;
  // Each short start code gets a zero byte before it
  shortStartCodeOffsets.forEach((offset, i) => {
    data.set(frame.subarray(copiedEnd, offset), copiedEnd + i);
    copiedEnd = offset;
  });
  data.set(frame.subarray(copiedEnd), copiedEnd + shortStartCodeOffsets.length);

  return { data, prefixSize: Math.min(clearEnd + shortStartCodeOffsets.length, data.length) };
}

// The packetizer splits a frame at every start code, so none may appear in the encrypted part or where it begins
export function isH264PacketValid(packet: Uint8Array, prefixSize: number) {
  if (prefixSize === packet.length) return true;

  const start = prefixSize - Math.min(prefixSize, H264_SHORT_START_CODE_SIZE - 1);
  return !hasH264StartCode(packet.subarray(start));
}

function isH264Slice(type: number) {
  return type === H264_NAL_SLICE || type === H264_NAL_IDR;
}

// WebRTC's `H264::FindNaluIndices`
function findH264Nalus(buffer: Uint8Array) {
  const nalus: { startOffset: number; payloadOffset: number; payloadSize: number }[] = [];
  const end = buffer.length - H264_SHORT_START_CODE_SIZE;
  for (let i = 0; i < end;) {
    if (buffer[i + 2] > 1) {
      i += H264_SHORT_START_CODE_SIZE;
    } else if (buffer[i + 2] === 1) {
      if (buffer[i + 1] === 0 && buffer[i] === 0) {
        const startOffset = i > 0 && buffer[i - 1] === 0 ? i - 1 : i;
        const previous = nalus.at(-1);
        if (previous) previous.payloadSize = startOffset - previous.payloadOffset;
        nalus.push({ startOffset, payloadOffset: i + H264_SHORT_START_CODE_SIZE, payloadSize: 0 });
      }
      i += H264_SHORT_START_CODE_SIZE;
    } else {
      i++;
    }
  }

  const last = nalus.at(-1);
  if (last) last.payloadSize = buffer.length - last.payloadOffset;
  return nalus;
}

// tgcalls' `FindNextH26XNaluIndex`, which skips the same last bytes as the packetizer's search
function hasH264StartCode(buffer: Uint8Array) {
  const end = buffer.length - H264_SHORT_START_CODE_SIZE;
  for (let i = 0; i < end;) {
    if (buffer[i + 2] > 1) {
      i += H264_SHORT_START_CODE_SIZE;
    } else if (buffer[i + 2] === 1) {
      if (buffer[i + 1] === 0 && buffer[i] === 0) return true;
      i += H264_SHORT_START_CODE_SIZE;
    } else {
      i++;
    }
  }
  return false;
}

// The bytes of a slice NAL unit up to its `pic_parameter_set_id` (`first_mb_in_slice`, `slice_type` and it are
// Exp-Golomb codes after the NAL header), and one more. Counted in RBSP bytes, as tgcalls does.
function getH264SliceHeaderSize(nal: Uint8Array) {
  if (nal.length < 2) return 0;

  const rbsp = removeH264EmulationPrevention(nal);
  if (rbsp.length < 2) return 0;

  const bitCount = rbsp.length * BITS_PER_BYTE;
  let bitOffset = BITS_PER_BYTE;
  const readBit = () => {
    if (bitOffset >= bitCount) return undefined;
    const bit = (rbsp[bitOffset >> 3] >> (7 - (bitOffset & 7))) & 1;
    bitOffset++;
    return bit;
  };
  const skipExpGolomb = () => {
    let zeroCount = 0;
    for (let bit = readBit(); bit !== 1; bit = readBit()) {
      if (bit === undefined || ++zeroCount >= H264_EXP_GOLOMB_MAX_ZEROS) return false;
    }
    for (let i = 0; i < zeroCount; i++) {
      if (readBit() === undefined) return false;
    }
    return true;
  };

  if (!skipExpGolomb() || !skipExpGolomb() || !skipExpGolomb()) return H264_SLICE_HEADER_FALLBACK_SIZE;

  return 1 + Math.ceil((bitOffset - BITS_PER_BYTE) / BITS_PER_BYTE) + 1;
}

// WebRTC's `H264::ParseRbsp`: `00 00 03` becomes `00 00`
function removeH264EmulationPrevention(data: Uint8Array) {
  const result = new Uint8Array(data.length);
  let length = 0;
  for (let i = 0; i < data.length;) {
    if (data.length - i >= 3 && !data[i] && !data[i + 1] && data[i + 2] === 3) {
      result[length++] = data[i++];
      result[length++] = data[i++];
      i++;
    } else {
      result[length++] = data[i++];
    }
  }
  return result.subarray(0, length);
}
