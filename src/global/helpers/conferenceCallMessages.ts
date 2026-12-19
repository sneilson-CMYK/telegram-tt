// The messages of a conference call's chat as Telegram's apps encrypt them: the UTF-8 bytes of a JSON object, as TDLib
// makes it in `GroupCallMessage::encode_to_json` and tdesktop in `SerializeMessage`. The bytes are passed as the
// strings of `serializeBytes`, one character per byte.
import { getUtf8Length } from '../../util/text/textFormat';

export type ConferenceCallMessage = {
  // A signed 64-bit integer in decimal, never 0
  randomId: string;
  text: string;
};

// The longest text, in code points, when the app config does not tell it, as TDLib takes it
export const DEFAULT_GROUP_CALL_MESSAGE_LENGTH_LIMIT = 128;

const MESSAGE_TYPE = 'groupCallMessage';
const TEXT_TYPE = 'textWithEntities';
const RANDOM_ID_REGEX = /^-?\d+$/;
const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: true });

// The random id goes as a string, as both apps write it. The chat shows plain text, so there are no entities, but the
// field is there: tdesktop drops a message without it.
export function encodeConferenceCallMessage({ randomId, text }: ConferenceCallMessage) {
  const json = JSON.stringify({
    _: MESSAGE_TYPE,
    random_id: randomId,
    message: { _: TEXT_TYPE, text, entities: [] },
  });

  return Array.from(textEncoder.encode(json), (byte) => String.fromCharCode(byte)).join('');
}

// Anything but a message with a text is ignored: other types, payloads that are not UTF-8 JSON, and empty texts, which
// TDLib takes as reactions. A text longer than the limit is ignored as TDLib ignores it. The entities are not read,
// as the chat shows plain text.
export function decodeConferenceCallMessage(data: string, maxTextLength: number): ConferenceCallMessage | undefined {
  let payload: unknown;
  try {
    payload = JSON.parse(textDecoder.decode(Uint8Array.from(data, (char) => char.charCodeAt(0))));
  } catch {
    return undefined;
  }

  if (!checkIsObject(payload) || payload._ !== MESSAGE_TYPE) return undefined;

  const randomId = parseRandomId(payload.random_id);
  const { message } = payload;
  if (!randomId || !checkIsObject(message) || message._ !== TEXT_TYPE) return undefined;

  const { text } = message;
  if (typeof text !== 'string' || !text.trim() || getUtf8Length(text) > maxTextLength) return undefined;

  return { randomId, text };
}

// A message is shown once. TDLib keeps the random ids of each sender, so the same id from another sender is new.
export function buildConferenceCallMessageKey(senderId: string, randomId: string) {
  return `${senderId}_${randomId}`;
}

// Both apps take a number or a string. tdesktop ignores a message with the id 0.
function parseRandomId(value: unknown) {
  if (typeof value !== 'number' && typeof value !== 'string') return undefined;
  if (typeof value === 'number' ? !Number.isInteger(value) : !RANDOM_ID_REGEX.test(value)) return undefined;

  const randomId = BigInt(value);
  if (!randomId || randomId < INT64_MIN || randomId > INT64_MAX) return undefined;

  return randomId.toString();
}

function checkIsObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
