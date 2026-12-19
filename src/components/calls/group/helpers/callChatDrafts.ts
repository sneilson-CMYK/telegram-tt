// What is typed to each participant in a call's chat, by the call, kept in memory. It outlives the chat panel, which
// comes and goes with the layout, and a rejoin of the same call. Another call does not show it.
const draftsByCallId = new Map<string, Map<string, string>>();

export function getCallChatDraft(callId: string, peerId: string) {
  return draftsByCallId.get(callId)?.get(peerId) || '';
}

export function setCallChatDraft(callId: string, peerId: string, text: string) {
  let drafts = draftsByCallId.get(callId);
  if (!drafts) {
    if (!text) return;

    drafts = new Map();
    draftsByCallId.set(callId, drafts);
  }

  if (text) {
    drafts.set(peerId, text);
  } else {
    drafts.delete(peerId);
  }
}
