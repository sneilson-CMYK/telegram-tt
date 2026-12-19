// @vitest-environment node
import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import type { E2eCallUpdate } from '../e2eCall';

import { E2eCallSession } from '../e2eCallSession';
import {
  appendAudioTrailer,
  buildAudioLevelByte,
  getVp8PrefixSize,
  isH264PacketValid,
  prepareH264Frame,
  stripAudioTrailer,
} from '../mediaFrames';
import { loadTde2e, type Tde2e } from '../tde2e';

const USER_A = '1001';
const USER_B = '1002';
const WASM = readFileSync(new URL('../prebuilt/tde2e.wasm', import.meta.url));

let tde2e: Tde2e;

beforeAll(async () => {
  tde2e = await loadTde2e(async (imports) => (await WebAssembly.instantiate(WASM, imports)).instance, 0);
});

// What Telegram's server does to the blocks and broadcasts it returns: their constructor id is incremented
function toServerForm(local: string) {
  const bytes = toBytes(local);
  const view = new DataView(bytes.buffer);
  view.setInt32(0, view.getInt32(0, true) + 1, true);
  return toBinaryString(bytes);
}

function toBytes(value: string) {
  return Uint8Array.from(value, (char) => char.charCodeAt(0));
}

function toBinaryString(bytes: Uint8Array) {
  return String.fromCharCode(...bytes);
}

function readPrefixSize(packet: Uint8Array) {
  return new DataView(packet.buffer, packet.byteOffset, packet.byteLength).getUint32(packet.length - 4, true);
}

// Sends the broadcasts of every update to every member, the sender too, until none come
function exchangeBroadcasts(sessions: E2eCallSession[], updates: E2eCallUpdate[]) {
  let pending = updates.flatMap((update) => update.broadcasts).map(toServerForm);
  let lastUpdates = updates;
  for (let round = 0; pending.length && round < 10; round++) {
    const blocks = pending;
    lastUpdates = sessions.map((session) => session.applyChainBlocks({ subChainId: 1, blocks }));
    pending = lastUpdates.flatMap((update) => update.broadcasts).map(toServerForm);
  }
  return lastUpdates;
}

function setUpCall() {
  const onFailureA = vi.fn();
  const onFailureB = vi.fn();
  const a = new E2eCallSession(tde2e, onFailureA);
  const b = new E2eCallSession(tde2e, onFailureB);

  const joinA = a.prepareJoin({ userId: USER_A });
  const zeroBlock = toServerForm(joinA.block);
  const startA = a.start({ lastBlock: zeroBlock });

  const joinB = b.prepareJoin({ userId: USER_B, lastBlock: zeroBlock });
  const selfAddBlock = toServerForm(joinB.block);
  const updateA = a.applyChainBlocks({ subChainId: 0, blocks: [selfAddBlock] });
  const startB = b.start({ lastBlock: selfAddBlock });

  return {
    a, b, onFailureA, onFailureB, joinA, joinB, startA, updateA, startB, zeroBlock, selfAddBlock,
  };
}

describe('E2eCallSession', () => {
  it('builds a chain of two and verifies it with equal emoji hashes', () => {
    const { a, b, joinA, startA, updateA, startB } = setUpCall();

    expect(toBytes(joinA.publicKey).length).toBe(32);
    expect(startA).toMatchObject({ height: 0, participantIds: [USER_A] });
    expect(updateA.height).toBe(1);
    expect(updateA.participantIds.sort()).toEqual([USER_A, USER_B]);
    expect(startB.height).toBe(1);
    expect(startB.participantIds.sort()).toEqual([USER_A, USER_B]);

    const [verifiedA, verifiedB] = exchangeBroadcasts([a, b], [updateA, startB]);
    expect(verifiedA.emojiHash).toBeDefined();
    expect(toBytes(verifiedA.emojiHash!).length).toBe(64);
    expect(verifiedA.emojiHash).toBe(verifiedB.emojiHash);
  });

  it('skips blocks it has and stops at a gap, instead of failing the call', () => {
    const { a, b, onFailureA, zeroBlock, selfAddBlock } = setUpCall();

    expect(a.applyChainBlocks({ subChainId: 0, blocks: [] }).height).toBe(1);
    expect(a.applyChainBlocks({ subChainId: 0, blocks: [zeroBlock, selfAddBlock] }).height).toBe(1);

    // Height 2 and 3 from A; B is given only height 3
    const block2 = toServerForm(a.buildRemovalBlock({ userIds: [] }));
    expect(a.applyChainBlocks({ subChainId: 0, blocks: [block2] }).height).toBe(2);
    const block3 = toServerForm(a.buildRemovalBlock({ userIds: [] }));
    expect(b.applyChainBlocks({ subChainId: 0, blocks: [block3] }).height).toBe(1);
    expect(b.applyChainBlocks({ subChainId: 0, blocks: [block2, block3] }).height).toBe(2 + 1);
    // Repeated broadcasts are skipped too
    expect(() => b.applyChainBlocks({ subChainId: 1, blocks: [block3] })).not.toThrow();
    expect(onFailureA).not.toHaveBeenCalled();
  });

  it('encrypts messages and frames for the other participant only', () => {
    const { a, b } = setUpCall();

    const message = '{"_":"groupCallMessage"}';
    const encrypted = a.encryptData({ data: message });
    expect(encrypted).not.toContain('groupCallMessage');
    expect(b.decryptData({ fromUserId: USER_A, data: encrypted })).toBe(message);
    // Replayed, from someone else, or changed
    expect(() => b.decryptData({ fromUserId: USER_A, data: encrypted })).toThrow(/already processed/);
    expect(() => b.decryptData({ fromUserId: USER_B, data: a.encryptData({ data: message }) })).toThrow();
    const changed = toBytes(a.encryptData({ data: message }));
    changed[changed.length - 20] ^= 1;
    expect(() => b.decryptData({ fromUserId: USER_A, data: toBinaryString(changed) })).toThrow();

    const keyFrame = Uint8Array.from({ length: 1200 }, (_, i) => (i === 0 ? 0x10 : i % 251));
    const packet = a.encryptFrame(keyFrame, getVp8PrefixSize(keyFrame));
    expect(readPrefixSize(packet)).toBe(10);
    expect(packet.subarray(0, 10)).toEqual(keyFrame.subarray(0, 10));
    expect(b.decryptFrame(BigInt(USER_A), packet)).toEqual(keyFrame);

    const deltaFrame = Uint8Array.from({ length: 300 }, (_, i) => (i === 0 ? 0x11 : i % 7));
    expect(readPrefixSize(a.encryptFrame(deltaFrame, getVp8PrefixSize(deltaFrame)))).toBe(1);
  });

  it('carries the audio level in the encrypted sound', () => {
    const { a, b } = setUpCall();
    const opus = Uint8Array.from({ length: 60 }, (_, i) => i);

    const levelByte = buildAudioLevelByte(0.5, true);
    expect(levelByte).toBe(0x80 | 6);
    expect(buildAudioLevelByte(0, false)).toBe(127);
    expect(buildAudioLevelByte(1, false)).toBe(0);

    const decrypted = b.decryptFrame(BigInt(USER_A), a.encryptFrame(appendAudioTrailer(opus, levelByte), 0));
    const { frame, level } = stripAudioTrailer(decrypted);
    expect(frame).toEqual(opus);
    expect(level).toBeCloseTo(0.501, 3);
    // A 1-byte trailer has no level
    expect(stripAudioTrailer(Uint8Array.of(1, 2, 0))).toEqual({ frame: Uint8Array.of(1, 2) });
  });

  it('keeps levels on their side of 0.1 through the trailer, and silence at 0', () => {
    const roundTrip = (level: number) => (
      stripAudioTrailer(appendAudioTrailer(Uint8Array.of(9), buildAudioLevelByte(level, false))).level!
    );

    expect(roundTrip(0)).toBe(0);
    expect(roundTrip(0.1)).toBeCloseTo(0.1, 6);
    expect(roundTrip(0.1001)).toBeCloseTo(0.112, 3);
    // Steps that never land on 0.1 itself, where floating point decides
    for (let level = 0.00123; level <= 1; level += 0.00071) {
      const result = roundTrip(level);
      expect(result > 0.1).toBe(level > 0.1);
      expect(result).toBeGreaterThanOrEqual(level);
      // 1 dB
      expect(result).toBeLessThanOrEqual(level * 1.123);
    }
  });

  it('fails the call of a removed participant once, through `onFailure`', () => {
    const { a, b, onFailureA, onFailureB } = setUpCall();

    expect(() => a.buildRemovalBlock({ userIds: [USER_A] })).toThrow();
    const removal = toServerForm(a.buildRemovalBlock({ userIds: [USER_B] }));
    expect(a.applyChainBlocks({ subChainId: 0, blocks: [removal] }).participantIds).toEqual([USER_A]);

    expect(() => b.applyChainBlocks({ subChainId: 0, blocks: [removal] })).toThrow(/601/);
    expect(onFailureB).toHaveBeenCalledTimes(1);
    expect(onFailureB.mock.calls[0][0]).toMatch(/CALL_FAILED/);
    expect(b.isActive).toBe(false);
    expect(() => b.encryptFrame(Uint8Array.of(1), 0)).toThrow();
    expect(onFailureB).toHaveBeenCalledTimes(1);
    expect(onFailureA).not.toHaveBeenCalled();
  });

  it('takes a key once: a failed start needs a new join', () => {
    const session = new E2eCallSession(tde2e, vi.fn());
    const { block } = session.prepareJoin({ userId: USER_A });

    // The local form of a block, not the server's
    expect(() => session.start({ lastBlock: block })).toThrow(/not from server/);
    expect(() => session.start({ lastBlock: toServerForm(block) })).toThrow(/602|ALREADY_USED/);

    const { block: newBlock } = session.prepareJoin({ userId: USER_A });
    expect(session.start({ lastBlock: toServerForm(newBlock) }).height).toBe(0);
    session.stop();
    expect(session.isActive).toBe(false);
  });
});

describe('H264 frames', () => {
  const SPS = [0x67, 0x42, 0xc0, 0x1f, 0xda, 0x01, 0x40, 0x16, 0xe8];
  const PPS = [0x68, 0xce, 0x3c, 0x80];
  // `first_mb_in_slice` 0, `slice_type` 7 (I), `pic_parameter_set_id` 0: `1 0001000 1`, then slice data
  const IDR = [0x65, 0x88, 0x84, 0x00, 0x33, 0xff, 0xee, 0x12];

  it('keeps SPS, PPS and the slice header up to its PPS id clear', () => {
    const frame = Uint8Array.of(0, 0, 0, 1, ...SPS, 0, 0, 0, 1, ...PPS, 0, 0, 0, 1, ...IDR);
    const { data, prefixSize } = prepareH264Frame(frame);

    expect(data).toEqual(frame);
    // 3 start codes, SPS, PPS, the NAL header, 2 bytes of slice header and one more
    expect(prefixSize).toBe(4 + SPS.length + 4 + PPS.length + 4 + 1 + 2 + 1);
  });

  it('makes 3-byte start codes 4 bytes long', () => {
    const frame = Uint8Array.of(0, 0, 1, ...SPS, 0, 0, 1, ...PPS, 0, 0, 0, 1, ...IDR);
    const { data, prefixSize } = prepareH264Frame(frame);

    expect(data).toEqual(Uint8Array.of(0, 0, 0, 1, ...SPS, 0, 0, 0, 1, ...PPS, 0, 0, 0, 1, ...IDR));
    expect(prefixSize).toBe(4 + SPS.length + 4 + PPS.length + 4 + 1 + 2 + 1);
  });

  it('refuses a start code in the encrypted part, also across its start', () => {
    expect(isH264PacketValid(Uint8Array.of(9, 9, 9, 9, 5, 6, 7, 8, 9, 10), 4)).toBe(true);
    expect(isH264PacketValid(Uint8Array.of(9, 9, 9, 9, 0, 0, 1, 8, 9, 10), 4)).toBe(false);
    expect(isH264PacketValid(Uint8Array.of(9, 9, 0, 0, 1, 6, 7, 8, 9, 10), 4)).toBe(false);
    // Within the clear part it is fine
    expect(isH264PacketValid(Uint8Array.of(0, 0, 1, 9, 9, 6, 7, 8, 9, 10), 4)).toBe(true);
  });
});
