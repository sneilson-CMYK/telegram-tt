// What is typed to each participant in the call's chat, kept in memory for the call. It outlives the chat panel,
// which comes and goes with the layout, and a rejoin of the same call.
let draftsCallId: string | undefined;
const drafts = new Map<string, string>();

// Drops the drafts of another call
export function keepCallChatDraftsFor(callId: string) {
  if (draftsCallId === callId) return;

  draftsCallId = callId;
  drafts.clear();
}

export function getCallChatDraft(peerId: string) {
  return drafts.get(peerId) || '';
}

export function setCallChatDraft(peerId: string, text: string) {
  if (text) {
    drafts.set(peerId, text);
  } else {
    drafts.delete(peerId);
  }
}
