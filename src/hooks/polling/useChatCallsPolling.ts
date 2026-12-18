import { useMemo, useRef } from '../../lib/teact/teact';
import { getActions } from '../../global';

import { isUserId } from '../../util/entities/ids';
import { unique } from '../../util/iteratees';
import useInterval from '../schedulers/useInterval';

const POLLING_INTERVAL = 60 * 1000;
const LIMIT_PER_REQUEST = 100;

// Keeps the video chat marks of the listed groups and channels up to date. The server does not always tell when a
// video chat starts or ends in a chat that is quiet otherwise.
export default function useChatCallsPolling(
  ids: string[] | undefined, visibleIds: string[] | undefined, isActive: boolean,
) {
  const offsetRef = useRef(0);
  const chatIds = useMemo(() => ids?.filter((id) => !isUserId(id)), [ids]);

  useInterval(() => {
    if (!chatIds?.length) return;

    const { loadChatCallFlags } = getActions();

    // The chats in sight, wherever the list is scrolled to, and then the ones at the top
    const visibleChatIds = visibleIds?.filter((id) => !isUserId(id)) || [];
    const firstChatIds = unique([...visibleChatIds, ...chatIds]).slice(0, LIMIT_PER_REQUEST);
    loadChatCallFlags({ chatIds: firstChatIds });

    // The others are gone through part by part
    const firstChatIdsSet = new Set(firstChatIds);
    const otherChatIds = chatIds.filter((id) => !firstChatIdsSet.has(id));
    if (!otherChatIds.length) return;

    if (offsetRef.current >= otherChatIds.length) offsetRef.current = 0;
    loadChatCallFlags({
      chatIds: otherChatIds.slice(offsetRef.current, offsetRef.current + LIMIT_PER_REQUEST),
    });
    offsetRef.current += LIMIT_PER_REQUEST;
    // Starts as soon as the list is there
  }, isActive && chatIds?.length ? POLLING_INTERVAL : undefined);
}
