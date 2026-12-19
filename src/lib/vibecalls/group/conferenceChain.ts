import type { E2eCallUpdate } from '../../tde2e/e2eCall';

// What the chain takes of the call's encryption
export type ConferenceChainE2e = Pick<typeof import('../../tde2e/e2eCall'),
  'CHAIN_BLOCKS' | 'CHAIN_BROADCASTS' | 'prepareE2eJoin' | 'startE2eCall' | 'applyE2eChainBlocks'
  | 'buildE2eRemovalBlock'>;

// Blocks of a sub-chain, as serialized bytes, that end before `nextOffset`
export type ChainBlocks = {
  blocks: string[];
  nextOffset: number;
};

// The requests about the call. The ones that the server refuses throw its error.
export type ConferenceChainApi = {
  fetchBlocks: (params: { subChainId: number; offset: number; limit: number }) => Promise<ChainBlocks | undefined>;
  // Resolves to whether the call is joined
  join: (params: { publicKey: string; block: string }) => Promise<boolean>;
  // Creates the call, joined with the key and the block that starts its chain. Resolves to whether it is created.
  create: (params: { publicKey: string; block: string }) => Promise<boolean>;
  sendBroadcast: (block: string) => Promise<unknown>;
  // Removes the users who have left the call, with the block that removes them from the chain
  removeLeftUsers: (params: { userIds: string[]; block: string }) => Promise<unknown>;
  // The ones of the users who are no longer in the call, as far as the server tells
  findLeftUserIds: (userIds: string[]) => Promise<string[]>;
};

export type ConferenceChain = ReturnType<typeof createConferenceChain>;

// The offset that asks for the last block of a sub-chain
const LAST_BLOCK_OFFSET = -1;
// A poll that brings as many blocks as it asked for is followed by another one
const POLL_LIMIT = 50;
const POLL_INTERVAL = 5000;
// While the emoji of the current state are not known, the proofs that make them are polled for more often
const VERIFICATION_POLL_INTERVAL = 1000;
// A join whose block someone else's has outdated is made again upon the newer last block, with a new key
const MAX_JOIN_ATTEMPTS = 5;
// The others remove those who left too. Waiting a little gives them the chance to do it first.
const REMOVAL_CHECK_DELAY = 3000;
const MAX_REMOVAL_ATTEMPTS = 3;
const MAX_BROADCAST_ATTEMPTS = 3;
const CHAIN_INVALID_ERROR = 'CONF_WRITE_CHAIN_INVALID';
const FORBIDDEN_ERROR = 'GROUPCALL_FORBIDDEN';

// Keeps the key chain of a conference call in step with the server, from the join on: its blocks (who is in the call)
// and its broadcasts (the proofs that make the emoji). All that reads or changes the chain runs one task after another,
// so blocks are never applied out of order or while joining.
export function createConferenceChain({
  e2e, api, userId, onUpdate, onBroken, log,
}: {
  e2e: ConferenceChainE2e;
  api: ConferenceChainApi;
  userId: string;
  onUpdate: (update: E2eCallUpdate) => void;
  // The chain cannot be followed with this join's key: one is no longer in the call, or a block could not be applied
  onBroken: (error: unknown) => void;
  log: (message: string, error?: unknown) => void;
}) {
  let queue = Promise.resolve();
  let isStopped = false;
  // The blocks that come from the join request on are of the chain one joins
  let isJoinSent = false;
  // The blocks that come during a join that the server refuses are of a chain one is not in either
  let joinAttempt = 0;
  let joinedAttempt: number | undefined;
  let isStarted = false;
  // Where each sub-chain goes on. Unknown until the first blocks of the sub-chain that come after the join.
  const nextOffsets = new Map<number, number>();
  // The proofs that come before the call starts
  let pendingBroadcasts: ChainBlocks[] = [];
  let participantIds: string[] = [];
  let hasEmojiHash = false;
  let pollTimeout: ReturnType<typeof setTimeout> | undefined;
  let removalTimeout: ReturnType<typeof setTimeout> | undefined;

  // Fetches the last block, makes a new key with the block that adds one upon it, and joins with both. Resolves to
  // whether the call is joined, or throws the server's error.
  function join() {
    return enqueue(async () => {
      for (let attempt = 1; ; attempt++) {
        const lastBlocks = await api.fetchBlocks({
          subChainId: e2e.CHAIN_BLOCKS, offset: LAST_BLOCK_OFFSET, limit: 1,
        });
        // There is none in a call that nobody has joined yet, and the join starts the chain
        const lastBlock = lastBlocks?.blocks[lastBlocks.blocks.length - 1];
        const { publicKey, block } = await e2e.prepareE2eJoin({ userId, lastBlock });
        if (isStopped) return false;

        try {
          return await sendJoin(() => api.join({ publicKey, block }));
        } catch (err) {
          if (!checkIsChainInvalidError(err) || attempt >= MAX_JOIN_ATTEMPTS) throw err;

          log('join outdated by another block', err);
        }
      }
    });
  }

  // Makes a new key with the block that starts the chain, and creates the call with both, which joins it. The blocks
  // that the creation brings are those of a join. Resolves to whether the call is created, or throws the server's error.
  function create() {
    return enqueue(async () => {
      const { publicKey, block } = await e2e.prepareE2eJoin({ userId });
      if (isStopped) return false;

      return sendJoin(() => api.create({ publicKey, block }));
    });
  }

  // The blocks that come from the request on are of the chain one joins
  async function sendJoin(request: () => Promise<boolean>) {
    isJoinSent = true;
    joinAttempt++;
    try {
      const isJoined = await request();
      if (isJoined) {
        joinedAttempt = joinAttempt;
        schedulePoll();
      }
      return isJoined;
    } catch (err) {
      isJoinSent = false;
      throw err;
    }
  }

  // The blocks that the server sends on its own
  function handleBlocks(subChainId: number, update: ChainBlocks) {
    // The ones that come before the join are of a chain one is not in
    if (!isJoinSent) return;

    const attempt = joinAttempt;
    run('applying blocks', async () => {
      if (attempt === joinedAttempt) await applyUpdate(subChainId, update);
    });
  }

  // Removes from the chain those who have left the call, a while after it is first called. The calls meanwhile are
  // taken care of by the same check, so a busy call cannot keep putting it off.
  function scheduleRemovalCheck() {
    if (isStopped || !isStarted || removalTimeout) return;

    removalTimeout = setTimeout(() => {
      removalTimeout = undefined;
      run('removing those who left', removeLeftUsers);
    }, REMOVAL_CHECK_DELAY);
  }

  function stop() {
    isStopped = true;
    clearTimeout(pollTimeout);
    clearTimeout(removalTimeout);
  }

  // Runs a task after the ones before it. A failed task does not hold up the next ones.
  function enqueue<T>(task: () => Promise<T>) {
    const result = queue.then(() => (isStopped ? undefined : task()));
    queue = result.then(() => undefined, () => undefined);
    return result;
  }

  function run(name: string, task: () => Promise<void>) {
    enqueue(task).catch((err) => log(`${name} failed`, err));
  }

  function fail(error: unknown) {
    if (isStopped) return;

    stop();
    onBroken(error);
  }

  async function applyUpdate(subChainId: number, update: ChainBlocks, isPolled?: boolean) {
    if (isStopped || update.nextOffset < 0) return;
    if (subChainId !== e2e.CHAIN_BLOCKS && subChainId !== e2e.CHAIN_BROADCASTS) return;

    if (!isStarted) {
      // The call starts from the first blocks that come after the join, and the proofs wait for it
      if (subChainId === e2e.CHAIN_BROADCASTS) {
        pendingBroadcasts.push(update);
      } else if (update.blocks.length) {
        await start(update);
      }
      return;
    }

    const { blocks, hasGap } = pickNewChainBlocks(nextOffsets.get(subChainId), update);
    if (hasGap) {
      // A poll brings the missed blocks in order. What a poll brings is not polled for again.
      if (!isPolled) await poll(subChainId);
      return;
    }

    if (blocks.length) await apply(subChainId, blocks);
    if (!isStopped && update.nextOffset > (nextOffsets.get(subChainId) ?? -1)) {
      nextOffsets.set(subChainId, update.nextOffset);
    }
  }

  async function start({ blocks: [firstBlock, ...restBlocks], nextOffset }: ChainBlocks) {
    let update: E2eCallUpdate;
    try {
      update = await e2e.startE2eCall({ lastBlock: firstBlock });
    } catch (err) {
      fail(err);
      return;
    }

    if (isStopped) return;

    isStarted = true;
    await handleCallUpdate(update);
    if (restBlocks.length) await apply(e2e.CHAIN_BLOCKS, restBlocks);
    if (isStopped) return;

    nextOffsets.set(e2e.CHAIN_BLOCKS, nextOffset);

    const broadcasts = pendingBroadcasts;
    pendingBroadcasts = [];
    for (const broadcastUpdate of broadcasts) {
      await applyUpdate(e2e.CHAIN_BROADCASTS, broadcastUpdate);
    }
  }

  async function apply(subChainId: number, blocks: string[]) {
    let update: E2eCallUpdate;
    try {
      update = await e2e.applyE2eChainBlocks({ subChainId, blocks });
    } catch (err) {
      // A block of the state that cannot be applied ends the call. A proof that cannot be taken does not.
      if (subChainId === e2e.CHAIN_BLOCKS) {
        fail(err);
      } else {
        log('proofs not applied', err);
      }
      return;
    }

    if (!isStopped) await handleCallUpdate(update);
  }

  async function handleCallUpdate(update: E2eCallUpdate) {
    const hadEmojiHash = hasEmojiHash;
    const haveParticipantsChanged = participantIds.length !== update.participantIds.length
      || update.participantIds.some((id) => !participantIds.includes(id));
    participantIds = update.participantIds;
    hasEmojiHash = Boolean(update.emojiHash);
    onUpdate(update);

    // A new state is verified anew, which is polled for more often
    if (hadEmojiHash && !hasEmojiHash) schedulePoll();
    if (haveParticipantsChanged) scheduleRemovalCheck();

    for (const block of update.broadcasts) {
      if (isStopped) return;
      await sendBroadcast(block);
    }
  }

  async function sendBroadcast(block: string) {
    for (let attempt = 1; attempt <= MAX_BROADCAST_ATTEMPTS && !isStopped; attempt++) {
      try {
        await api.sendBroadcast(block);
        return;
      } catch (err) {
        if (checkIsForbiddenError(err)) {
          fail(err);
          return;
        }

        log('proof not sent', err);
        // A proof of an outdated state is dropped. The newer state brings its own.
        if (checkIsChainInvalidError(err)) return;
      }
    }
  }

  function schedulePoll() {
    if (isStopped) return;

    clearTimeout(pollTimeout);
    pollTimeout = setTimeout(() => {
      run('polling', pollAll);
    }, hasEmojiHash ? POLL_INTERVAL : VERIFICATION_POLL_INTERVAL);
  }

  async function pollAll() {
    try {
      await poll(e2e.CHAIN_BLOCKS);
      await poll(e2e.CHAIN_BROADCASTS);
    } finally {
      schedulePoll();
    }
  }

  async function poll(subChainId: number) {
    if (!isStarted) {
      // The blocks that the join brings have not come. The call starts from the chain's last block, which has one in it.
      if (subChainId !== e2e.CHAIN_BLOCKS) return;

      const lastBlocks = await fetchBlocks(subChainId, LAST_BLOCK_OFFSET, 1);
      if (lastBlocks) await applyUpdate(subChainId, lastBlocks, true);
      return;
    }

    let offset = nextOffsets.get(subChainId);
    if (offset === undefined) {
      // Nothing has told where the sub-chain goes on. The proofs of the current state are among its last ones.
      const last = await fetchBlocks(subChainId, LAST_BLOCK_OFFSET, 1);
      if (!last || last.nextOffset < 0) return;

      offset = Math.max(0, last.nextOffset - POLL_LIMIT);
    }

    while (offset !== undefined && !isStopped) {
      const result = await fetchBlocks(subChainId, offset, POLL_LIMIT);
      if (!result) return;

      await applyUpdate(subChainId, result, true);
      const newOffset = nextOffsets.get(subChainId);
      if (result.blocks.length < POLL_LIMIT || newOffset === offset) return;

      offset = newOffset;
    }
  }

  async function fetchBlocks(subChainId: number, offset: number, limit: number) {
    try {
      return await api.fetchBlocks({ subChainId, offset, limit });
    } catch (err) {
      if (checkIsForbiddenError(err)) {
        fail(err);
      } else {
        log('blocks not fetched', err);
      }
      return undefined;
    }
  }

  async function removeLeftUsers() {
    for (let attempt = 1; attempt <= MAX_REMOVAL_ATTEMPTS && !isStopped; attempt++) {
      const otherIds = participantIds.filter((id) => id !== userId);
      const leftIds = otherIds.length ? await api.findLeftUserIds(otherIds) : [];
      if (!leftIds.length || isStopped) return;

      const block = await e2e.buildE2eRemovalBlock({ userIds: leftIds });
      if (isStopped) return;

      try {
        await api.removeLeftUsers({ userIds: leftIds, block });
        return;
      } catch (err) {
        if (checkIsForbiddenError(err)) {
          fail(err);
          return;
        }

        if (!checkIsChainInvalidError(err)) {
          log('removal failed', err);
          return;
        }

        // The chain changed first, likely as someone else removed the same users. It is brought up to date, and those
        // still in it are checked again.
        await poll(e2e.CHAIN_BLOCKS);
      }
    }
  }

  return {
    join, create, handleBlocks, scheduleRemovalCheck, stop,
  };
}

// The blocks of an update that follow the applied ones. Without a known offset, as for the blocks that a join brings,
// all of them are. More new blocks than the update has means that some were missed.
function pickNewChainBlocks(nextOffset: number | undefined, update: ChainBlocks) {
  if (nextOffset === undefined) return { blocks: update.blocks, hasGap: false };

  const newCount = update.nextOffset - nextOffset;
  if (newCount <= 0) return { blocks: [], hasGap: false };
  if (newCount > update.blocks.length) return { blocks: [], hasGap: true };

  return { blocks: update.blocks.slice(update.blocks.length - newCount), hasGap: false };
}

function checkIsChainInvalidError(error: unknown) {
  return Boolean(getErrorMessage(error)?.startsWith(CHAIN_INVALID_ERROR));
}

function checkIsForbiddenError(error: unknown) {
  return getErrorMessage(error) === FORBIDDEN_ERROR;
}

// The API passes the server's errors as plain objects with a message
function getErrorMessage(error: unknown) {
  return (error as { message?: string } | undefined)?.message;
}
