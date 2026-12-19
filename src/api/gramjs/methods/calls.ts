import { Api as GramJs } from '../../../lib/gramjs';
import { generateRandomBigInt, generateRandomInt32 } from '../../../lib/gramjs/Helpers';

import type { GroupCallConnectionData, JoinGroupCallPayload } from '../../../lib/vibecalls';
import type {
  ApiChat, ApiGroupCall, ApiInputGroupCall, ApiPeer, ApiPhoneCall, ApiUser,
} from '../../types';

import { GROUP_CALL_PARTICIPANTS_LIMIT } from '../../../limits';
import {
  buildApiGroupCall,
  buildApiGroupCallParticipant, buildApiPhoneCallConfig, buildCallProtocol,
  buildPhoneCall,
} from '../apiBuilders/calls';
import {
  buildInputGroupCall, buildInputPeer, buildInputPhoneCall, buildInputUser, buildMtpInt256, DEFAULT_PRIMITIVES,
} from '../gramjsBuilders';
import { deserializeBytes, serializeBytes } from '../helpers/misc';
import { sendApiUpdate } from '../updates/apiUpdateEmitter';
import {
  abortRequestGroup, handleGramJsUpdate, invokeRequest, invokeRequestBeacon,
} from './client';

const MAX_SIGNED_INT64 = (1n << 63n) - 1n;
const UINT64_MOD = 1n << 64n;

type DhConfig = {
  g: number;
  p: number[];
  random: number[];
};

function buildSignedLong(value: string) {
  const parsed = BigInt(value);
  return parsed > MAX_SIGNED_INT64 ? parsed - UINT64_MOD : parsed;
}

// The requests of a call that leaving it aborts. Each call has its own, so that leaving one aborts nothing of another.
function buildGroupCallRequestGroup(callId: string) {
  return `groupCall${callId}`;
}

export function abortGroupCallRequests({ call }: { call: ApiGroupCall }) {
  abortRequestGroup(buildGroupCallRequestGroup(call.id));
}

// The answer to a join brings the transport of the join's connection in an update that does not tell its call. It is
// taken out of the answer and sent tagged with the call that was joined, and the rest goes through the updates.
function handleJoinGroupCallResult(result: GramJs.TypeUpdates, callId: string) {
  const connectionUpdate = takeGroupCallConnectionUpdate(result);
  if (!(result instanceof GramJs.UpdateShort) || !connectionUpdate) {
    handleGramJsUpdate(result);
  }

  if (!connectionUpdate) return;

  sendApiUpdate({
    '@type': 'updateGroupCallConnection',
    groupCallId: callId,
    ...buildGroupCallConnection(connectionUpdate),
  });
}

function takeGroupCallConnectionUpdate(result: GramJs.TypeUpdates) {
  if (result instanceof GramJs.UpdateShort) {
    return result.update instanceof GramJs.UpdateGroupCallConnection ? result.update : undefined;
  }

  if (!('updates' in result)) return undefined;

  const connectionUpdate = result.updates.find((update): update is GramJs.UpdateGroupCallConnection => (
    update instanceof GramJs.UpdateGroupCallConnection
  ));
  result.updates = result.updates.filter((update) => update !== connectionUpdate);
  return connectionUpdate;
}

function buildGroupCallConnection(update: GramJs.UpdateGroupCallConnection) {
  return {
    data: JSON.parse(update.params.data) as GroupCallConnectionData,
    presentation: Boolean(update.presentation),
  };
}

export async function getGroupCall({
  call,
}: {
  call: ApiInputGroupCall;
}) {
  const result = await invokeRequest(new GramJs.phone.GetGroupCall({
    call: buildInputGroupCall(call),
    limit: DEFAULT_PRIMITIVES.INT,
  }));

  if (!result) {
    return undefined;
  }

  return {
    groupCall: buildApiGroupCall(result.call),
  };
}

// Sends a message to the call's own chat. The server answers with the message as every participant gets it.
export function sendGroupCallMessage({
  call, text,
}: {
  call: ApiGroupCall;
  text: string;
}) {
  return invokeRequest(new GramJs.phone.SendGroupCallMessage({
    call: buildInputGroupCall(call),
    randomId: generateRandomBigInt(),
    message: new GramJs.TextWithEntities({ text, entities: [] }),
  }), {
    shouldReturnTrue: true,
  });
}

export function discardGroupCall({
  call,
}: {
  call: ApiGroupCall;
}) {
  return invokeRequest(new GramJs.phone.DiscardGroupCall({
    call: buildInputGroupCall(call),
  }), {
    shouldReturnTrue: true,
  });
}

export function editGroupCallParticipant({
  call, participant, muted, presentationPaused, videoStopped, videoPaused, volume,
  raiseHand,
}: {
  call: ApiGroupCall; participant: ApiUser; muted?: boolean; presentationPaused?: boolean;
  videoStopped?: boolean; videoPaused?: boolean; raiseHand?: boolean; volume?: number;
}) {
  return invokeRequest(new GramJs.phone.EditGroupCallParticipant({
    call: buildInputGroupCall(call),
    participant: buildInputPeer(participant.id, participant.accessHash),
    ...(videoStopped !== undefined && { videoStopped }),
    ...(videoPaused !== undefined && { videoPaused }),
    ...(muted !== undefined && { muted }),
    ...(presentationPaused !== undefined && { presentationPaused }),
    ...(raiseHand !== undefined && { raiseHand }),
    ...(volume !== undefined && { volume }),
  }), {
    shouldReturnTrue: true,
  });
}

export function editGroupCallTitle({
  groupCall, title,
}: {
  groupCall: ApiGroupCall; title: string;
}) {
  return invokeRequest(new GramJs.phone.EditGroupCallTitle({
    title,
    call: buildInputGroupCall(groupCall),
  }), {
    shouldReturnTrue: true,
  });
}

export async function exportGroupCallInvite({
  call, canSelfUnmute,
}: {
  call: ApiGroupCall; canSelfUnmute: boolean;
}) {
  const result = await invokeRequest(new GramJs.phone.ExportGroupCallInvite({
    canSelfUnmute: canSelfUnmute || undefined,
    call: buildInputGroupCall(call),
  }));

  if (!result) {
    return undefined;
  }

  return result.link;
}

export async function fetchGroupCallParticipants({
  call,
  offset = DEFAULT_PRIMITIVES.STRING,
}: {
  call: ApiGroupCall; offset?: string;
}) {
  const result = await invokeRequest(new GramJs.phone.GetGroupParticipants({
    call: buildInputGroupCall(call),
    ids: [],
    sources: [],
    offset,
    limit: GROUP_CALL_PARTICIPANTS_LIMIT,
  }));

  if (!result) {
    return;
  }

  sendApiUpdate({
    '@type': 'updateGroupCallParticipants',
    groupCallId: call.id,
    participants: result.participants.map(buildApiGroupCallParticipant),
    nextOffset: result.nextOffset,
  });
}

// Returns the current state of the given participants. The ones that have left the call are not returned.
export async function fetchGroupCallParticipantsByPeers({
  call, peers,
}: {
  call: ApiGroupCall; peers: ApiPeer[];
}) {
  const result = await invokeRequest(new GramJs.phone.GetGroupParticipants({
    call: buildInputGroupCall(call),
    ids: peers.map((peer) => buildInputPeer(peer.id, peer.accessHash)),
    sources: [],
    offset: DEFAULT_PRIMITIVES.STRING,
    limit: peers.length,
  }));

  if (!result) {
    return undefined;
  }

  return result.participants.map(buildApiGroupCallParticipant);
}

// Returns the ones of the given audio sources that the call server currently receives
export function checkGroupCall({
  call, sources,
}: {
  call: ApiGroupCall; sources: number[];
}) {
  return invokeRequest(new GramJs.phone.CheckGroupCall({
    call: buildInputGroupCall(call),
    sources,
  }));
}

export function leaveGroupCall({
  call, isPageUnload, source,
}: {
  call: ApiGroupCall; isPageUnload?: boolean; source?: number;
}) {
  const request = new GramJs.phone.LeaveGroupCall({
    call: buildInputGroupCall(call),
    source: source ?? DEFAULT_PRIMITIVES.INT,
  });

  if (isPageUnload) {
    invokeRequestBeacon(request);
    return;
  }

  return invokeRequest(request, {
    shouldReturnTrue: true,
  });
}

// A conference call is joined with one's public key and the chain block that adds one, as serialized bytes: the server
// takes both or neither. Such a join throws the server error, so that it can be retried with a newer block.
export async function joinGroupCall({
  call, inviteHash, params, joinAs, publicKey, block,
}: {
  call: ApiGroupCall; inviteHash?: string; params: JoinGroupCallPayload; joinAs?: ApiPeer;
  publicKey?: string; block?: string;
}) {
  const result = await invokeRequest(new GramJs.phone.JoinGroupCall({
    call: buildInputGroupCall(call),
    joinAs: joinAs ? buildInputPeer(joinAs.id, joinAs.accessHash) : new GramJs.InputPeerSelf(),
    muted: true,
    videoStopped: true,
    params: new GramJs.DataJSON({
      data: JSON.stringify(params),
    }),
    inviteHash,
    publicKey: publicKey !== undefined ? buildMtpInt256(publicKey) : undefined,
    block: block !== undefined ? deserializeBytes(block) : undefined,
  }), {
    shouldRetryOnTimeout: true,
    abortControllerGroup: buildGroupCallRequestGroup(call.id),
    shouldThrow: block !== undefined,
    shouldIgnoreUpdates: true,
  });

  if (!result) return undefined;

  handleJoinGroupCallResult(result, call.id);

  if (result instanceof GramJs.Updates) {
    const update = result.updates.find((u) => u instanceof GramJs.UpdateGroupCall);
    if (!(update instanceof GramJs.UpdateGroupCall)) return undefined;

    return buildApiGroupCall(update.call);
  }

  return undefined;
}

export async function createGroupCall({
  peer,
}: {
  peer: ApiChat;
}) {
  const randomId = generateRandomInt32();
  const result = await invokeRequest(new GramJs.phone.CreateGroupCall({
    peer: buildInputPeer(peer.id, peer.accessHash),
    randomId,
  }));

  if (!result) return undefined;

  if (result instanceof GramJs.Updates) {
    const update = result.updates[0];
    if (update instanceof GramJs.UpdateGroupCall) {
      return buildApiGroupCall(update.call);
    }
  }

  return undefined;
}

// Creates a conference call and joins it at once, as `joinGroupCall` joins one, with one's public key and the block that
// starts its chain. The blocks of the chain that come with the call are returned instead of going through the updates,
// which drop the blocks of a call that is not joined yet. The server error is thrown.
export async function createConferenceCall({
  params, publicKey, block,
}: {
  params: JoinGroupCallPayload; publicKey: string; block: string;
}) {
  const result = await invokeRequest(new GramJs.phone.CreateConferenceCall({
    randomId: generateRandomInt32(),
    join: true,
    muted: true,
    videoStopped: true,
    publicKey: buildMtpInt256(publicKey),
    block: deserializeBytes(block),
    params: new GramJs.DataJSON({ data: JSON.stringify(params) }),
  }), {
    shouldThrow: true,
    shouldIgnoreUpdates: true,
  });

  if (!result) return undefined;

  if (!(result instanceof GramJs.Updates)) {
    handleGramJsUpdate(result);
    return undefined;
  }

  const chainBlocksUpdates = result.updates.filter((update): update is GramJs.UpdateGroupCallChainBlocks => (
    update instanceof GramJs.UpdateGroupCallChainBlocks
  ));
  result.updates = result.updates.filter((update) => !(update instanceof GramJs.UpdateGroupCallChainBlocks));
  const connectionUpdate = takeGroupCallConnectionUpdate(result);
  handleGramJsUpdate(result);

  const callUpdate = result.updates.find((update): update is GramJs.UpdateGroupCall => (
    update instanceof GramJs.UpdateGroupCall
  ));
  if (!callUpdate) return undefined;

  return {
    groupCall: buildApiGroupCall(callUpdate.call),
    // The call is known by its ID only from here on, so its connection is applied by the one who created it
    connection: connectionUpdate ? buildGroupCallConnection(connectionUpdate) : undefined,
    chainBlocks: chainBlocksUpdates.map(({ subChainId, blocks, nextOffset }) => ({
      subChainId,
      blocks: blocks.map(serializeBytes),
      nextOffset,
    })),
  };
}

// Returns the serialized blocks of a conference call's chain from `offset`, and the offset that follows them. The
// server error, such as `GROUPCALL_FORBIDDEN` for one who is no longer in the call, is thrown.
export async function fetchGroupCallChainBlocks({
  call, subChainId, offset, limit,
}: {
  call: ApiGroupCall; subChainId: number; offset: number; limit: number;
}) {
  const result = await invokeRequest(new GramJs.phone.GetGroupCallChainBlocks({
    call: buildInputGroupCall(call),
    subChainId,
    offset,
    limit,
  }), {
    shouldThrow: true,
    shouldIgnoreUpdates: true,
  });

  if (!result) return undefined;

  let chainBlocksUpdate: GramJs.UpdateGroupCallChainBlocks | undefined;
  if (result instanceof GramJs.UpdateShort) {
    if (result.update instanceof GramJs.UpdateGroupCallChainBlocks) chainBlocksUpdate = result.update;
  } else if ('updates' in result) {
    chainBlocksUpdate = result.updates.find((update): update is GramJs.UpdateGroupCallChainBlocks => (
      update instanceof GramJs.UpdateGroupCallChainBlocks
    ));
    result.updates = result.updates.filter((update) => update !== chainBlocksUpdate);
  }

  // The requested blocks are returned instead of going through the updates, as the rest of the result does
  if (!chainBlocksUpdate || 'updates' in result) {
    handleGramJsUpdate(result);
  }

  if (!chainBlocksUpdate) return undefined;

  return {
    blocks: chainBlocksUpdate.blocks.map(serializeBytes),
    nextOffset: chainBlocksUpdate.nextOffset,
  };
}

// Adds a serialized block to a conference call's chain. The server error, such as `CONF_WRITE_CHAIN_INVALID` for a block
// that does not follow the last one, is thrown.
export function sendConferenceCallBroadcast({
  call, block,
}: {
  call: ApiGroupCall; block: string;
}) {
  return invokeRequest(new GramJs.phone.SendConferenceCallBroadcast({
    call: buildInputGroupCall(call),
    block: deserializeBytes(block),
  }), {
    shouldReturnTrue: true,
    shouldThrow: true,
  });
}

// Removes users from a conference call with the serialized chain block that removes them: with `isOnlyLeft`, the ones
// who have left it, with `isKick`, the ones still in it. The server error is thrown, as for `sendConferenceCallBroadcast`.
export function deleteConferenceCallParticipants({
  call, ids, block, isOnlyLeft, isKick,
}: {
  call: ApiGroupCall; ids: string[]; block: string; isOnlyLeft?: boolean; isKick?: boolean;
}) {
  return invokeRequest(new GramJs.phone.DeleteConferenceCallParticipants({
    call: buildInputGroupCall(call),
    ids: ids.map((id) => BigInt(id)),
    block: deserializeBytes(block),
    onlyLeft: isOnlyLeft || undefined,
    kick: isKick || undefined,
  }), {
    shouldReturnTrue: true,
    shouldThrow: true,
  });
}

// The server error, such as `USER_PRIVACY_RESTRICTED`, is thrown, so that each invited user's result can be told
export function inviteConferenceCallParticipant({
  call, user, isVideo,
}: {
  call: ApiGroupCall; user: ApiUser; isVideo?: boolean;
}) {
  return invokeRequest(new GramJs.phone.InviteConferenceCallParticipant({
    call: buildInputGroupCall(call),
    userId: buildInputUser(user.id, user.accessHash),
    video: isVideo || undefined,
  }), {
    shouldReturnTrue: true,
    shouldThrow: true,
  });
}

export function declineConferenceCallInvite({
  messageId,
}: {
  messageId: number;
}) {
  return invokeRequest(new GramJs.phone.DeclineConferenceCallInvite({
    msgId: messageId,
  }), {
    shouldReturnTrue: true,
  });
}

// Sends a serialized message, encrypted for the participants of a conference call, to each of them
export function sendGroupCallEncryptedMessage({
  call, encryptedMessage,
}: {
  call: ApiGroupCall; encryptedMessage: string;
}) {
  return invokeRequest(new GramJs.phone.SendGroupCallEncryptedMessage({
    call: buildInputGroupCall(call),
    encryptedMessage: deserializeBytes(encryptedMessage),
  }), {
    shouldReturnTrue: true,
  });
}

export async function joinGroupCallPresentation({
  call, params,
}: {
  call: ApiGroupCall; params: JoinGroupCallPayload;
}) {
  const result = await invokeRequest(new GramJs.phone.JoinGroupCallPresentation({
    call: buildInputGroupCall(call),
    params: new GramJs.DataJSON({
      data: JSON.stringify(params),
    }),
  }), {
    shouldIgnoreUpdates: true,
  });

  if (!result) return undefined;

  handleJoinGroupCallResult(result, call.id);
  return true;
}

export function toggleGroupCallStartSubscription({
  call, subscribed,
}: {
  call: ApiGroupCall; subscribed: boolean;
}) {
  return invokeRequest(new GramJs.phone.ToggleGroupCallStartSubscription({
    call: buildInputGroupCall(call),
    subscribed,
  }), {
    shouldReturnTrue: true,
    shouldIgnoreErrors: true,
  });
}

export function leaveGroupCallPresentation({
  call,
}: {
  call: ApiGroupCall;
}) {
  return invokeRequest(new GramJs.phone.LeaveGroupCallPresentation({
    call: buildInputGroupCall(call),
  }), {
    shouldReturnTrue: true,
  });
}

export async function fetchDhConfig(): Promise<DhConfig | undefined> {
  const dhConfig = await invokeRequest(new GramJs.messages.GetDhConfig({
    version: DEFAULT_PRIMITIVES.INT,
    randomLength: DEFAULT_PRIMITIVES.INT,
  }));

  if (!dhConfig || dhConfig instanceof GramJs.messages.DhConfigNotModified) return undefined;

  return {
    g: dhConfig.g,
    p: Array.from(dhConfig.p),
    random: Array.from(dhConfig.random),
  };
}

// With `conferenceSlug`, the call ends as turned into that conference call, which the other side's app follows it into
export function discardCall({
  call, isBusy, isPageUnload, conferenceSlug, duration,
}: {
  call: ApiPhoneCall; isBusy?: boolean; isPageUnload?: boolean; conferenceSlug?: string;
  // In seconds
  duration?: number;
}) {
  const request = new GramJs.phone.DiscardCall({
    peer: buildInputPhoneCall(call),
    reason: buildPhoneCallDiscardReason(isBusy, conferenceSlug),
    duration: duration ?? DEFAULT_PRIMITIVES.INT,
    connectionId: DEFAULT_PRIMITIVES.BIGINT,
  });

  if (isPageUnload) {
    invokeRequestBeacon(request);
    return;
  }

  invokeRequest(request, {
    shouldReturnTrue: true,
  });
}

function buildPhoneCallDiscardReason(isBusy?: boolean, conferenceSlug?: string) {
  if (conferenceSlug) return new GramJs.PhoneCallDiscardReasonMigrateConferenceCall({ slug: conferenceSlug });

  return isBusy ? new GramJs.PhoneCallDiscardReasonBusy() : new GramJs.PhoneCallDiscardReasonHangup();
}

export async function requestCall({
  user, gAHash, isVideo,
}: {
  user: ApiUser; gAHash: number[]; isVideo?: boolean;
}) {
  const result = await invokeRequest(new GramJs.phone.RequestCall({
    randomId: generateRandomInt32(),
    userId: buildInputUser(user.id, user.accessHash),
    gAHash: Uint8Array.from(gAHash),
    video: isVideo ? true : undefined,
    protocol: buildCallProtocol(),
  }));

  if (!result) {
    return undefined;
  }

  const call = buildPhoneCall(result.phoneCall);

  sendApiUpdate({
    '@type': 'updatePhoneCall',
    call,
  });

  return true;
}

export function setCallRating({
  call, rating, comment,
}: {
  call: ApiPhoneCall; rating: number; comment: string;
}) {
  return invokeRequest(new GramJs.phone.SetCallRating({
    rating,
    peer: buildInputPhoneCall(call),
    comment,
  }), {
    shouldReturnTrue: true,
  });
}

export function receivedCall({
  call,
}: {
  call: ApiPhoneCall;
}) {
  return invokeRequest(new GramJs.phone.ReceivedCall({
    peer: buildInputPhoneCall(call),
  }));
}

export async function acceptCall({
  call, gB,
}: {
  call: ApiPhoneCall; gB: number[];
}) {
  const result = await invokeRequest(new GramJs.phone.AcceptCall({
    peer: buildInputPhoneCall(call),
    gB: Uint8Array.from(gB),
    protocol: buildCallProtocol(),
  }));

  if (!result) {
    return undefined;
  }

  call = buildPhoneCall(result.phoneCall);

  sendApiUpdate({
    '@type': 'updatePhoneCall',
    call,
  });

  return true;
}

export async function confirmCall({
  call, gA, keyFingerprint,
}: {
  call: ApiPhoneCall; gA: number[]; keyFingerprint: string;
}) {
  const result = await invokeRequest(new GramJs.phone.ConfirmCall({
    peer: buildInputPhoneCall(call),
    gA: Uint8Array.from(gA),
    keyFingerprint: buildSignedLong(keyFingerprint),
    protocol: buildCallProtocol(),
  }));

  if (!result) {
    return undefined;
  }

  call = buildPhoneCall(result.phoneCall);

  sendApiUpdate({
    '@type': 'updatePhoneCall',
    call,
  });

  return true;
}

export function sendSignalingData({
  data, call,
}: {
  data: number[]; call: ApiPhoneCall;
}) {
  return invokeRequest(new GramJs.phone.SendSignalingData({
    data: Uint8Array.from(data),
    peer: buildInputPhoneCall(call),
  }));
}

export async function fetchCallConfig() {
  const result = await invokeRequest(new GramJs.phone.GetCallConfig());
  if (!result) {
    return undefined;
  }

  return buildApiPhoneCallConfig(result);
}
