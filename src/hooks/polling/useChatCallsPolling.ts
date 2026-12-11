import { useRef } from '../../lib/teact/teact';
import { getActions } from '../../global';

import { isUserId } from '../../util/entities/ids';
import useInterval from '../schedulers/useInterval';

const POLLING_INTERVAL = 60 * 1000;
const LIMIT_PER_REQUEST = 100;

// Keeps the video chat marks of the listed groups and channels up to date. The server does not always tell when a
// video chat starts or ends in a chat that is quiet otherwise.
export default function useChatCallsPolling(ids: string[] | undefined, isActive: boolean) {
  const offsetRef = useRef(0);

  useInterval(() => {
    const chatIds = ids?.filter((id) => !isUserId(id));
    if (!chatIds?.length) return;

    const { loadChatCallFlags } = getActions();

    // The chats at the top are the ones in sight
    loadChatCallFlags({ chatIds: chatIds.slice(0, LIMIT_PER_REQUEST) });

    // The others are gone through part by part
    const otherChatIds = chatIds.slice(LIMIT_PER_REQUEST);
    if (!otherChatIds.length) return;

    if (offsetRef.current >= otherChatIds.length) offsetRef.current = 0;
    loadChatCallFlags({
      chatIds: otherChatIds.slice(offsetRef.current, offsetRef.current + LIMIT_PER_REQUEST),
    });
    offsetRef.current += LIMIT_PER_REQUEST;
  }, isActive ? POLLING_INTERVAL : undefined);
}
