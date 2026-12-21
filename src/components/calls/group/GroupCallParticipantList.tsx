import { memo, useMemo, useState } from '../../../lib/teact/teact';
import { getActions, withGlobal } from '../../../global';

import type { GroupCallParticipant as TypeGroupCallParticipant } from '../../../lib/vibecalls';

import { selectChatLastMessageId, selectPeer } from '../../../global/selectors';
import { selectGroupCall } from '../../../global/selectors/calls';
import buildClassName from '../../../util/buildClassName';
import { compareFields } from '../../../util/iteratees';

import useInfiniteScroll from '../../../hooks/useInfiniteScroll';
import useLang from '../../../hooks/useLang';
import useLastCallback from '../../../hooks/useLastCallback';

import Icon from '../../common/icons/Icon';
import Badge from '../../ui/Badge';
import InfiniteScroll from '../../ui/InfiniteScroll';
import ListItem from '../../ui/ListItem';
import SearchInput from '../../ui/SearchInput';
import GroupCallParticipant from './GroupCallParticipant';

import styles from './GroupCallParticipantList.module.scss';

type OwnProps = {
  groupCallId: string;
  panelOffset: number;
  isLandscape: boolean;
  pinnableCameraIds: Set<string>;
  pinnedCameraIds: Set<string>;
  // The unread messages from each participant
  unreadCounts?: Record<string, number>;
  roomChatUnreadCount?: number;
  onTogglePinCamera: (participantId: string) => void;
  // Opens the chat with a participant. Without it, a row opens the participant's menu.
  onOpenChat?: (participantId: string) => void;
  // Opens the call's own chat, which has a row above the participants then
  onOpenRoomChat?: NoneToVoidFunction;
};

type StateProps = {
  participantsCount: number;
  participants?: Record<string, TypeGroupCallParticipant>;
  // Comma-separated IDs of the participants there is a conversation with
  idsWithMessagesKey: string;
  // One `id<Tab>name` per line, for the search. A string stays the same while nobody's name changes.
  namesKey: string;
};

type ParticipantFilter = 'all' | 'camera' | 'hands';

const FILTERS: ParticipantFilter[] = ['all', 'camera', 'hands'];
const FILTER_LABELS = {
  all: 'GroupCallFilterAll', camera: 'GroupCallFilterCamera', hands: 'GroupCallFilterHands',
} as const;

const GroupCallParticipantList = ({
  groupCallId,
  panelOffset,
  participants,
  participantsCount,
  idsWithMessagesKey,
  namesKey,
  isLandscape,
  pinnableCameraIds,
  pinnedCameraIds,
  unreadCounts,
  roomChatUnreadCount,
  onTogglePinCamera,
  onOpenChat,
  onOpenRoomChat,
}: OwnProps & StateProps) => {
  const {
    loadMoreGroupCallParticipants,
  } = getActions();

  const lang = useLang();
  // A big call is searched by name and narrowed down to those with a camera or a raised hand. The compact list of the
  // call with videos has room for that.
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<ParticipantFilter>('all');
  const hasControls = isLandscape;
  const trimmedQuery = hasControls ? query.trim().toLowerCase() : '';
  const activeFilter = hasControls ? filter : 'all';

  const names = useMemo(() => {
    return new Map(namesKey.split('\n').map((line) => {
      const [id, name] = line.split('\t');
      return [id, name?.toLowerCase() || ''];
    }));
  }, [namesKey]);

  const orderedParticipantIds = useMemo(() => {
    const idsWithMessages = new Set(idsWithMessagesKey ? idsWithMessagesKey.split(',') : []);

    // Raised hands come first, the latest on top as the server ranks them, then the participants with unread messages
    // and the ones there is a conversation with. Sorting by the presence of unread messages keeps the order while
    // their count grows.
    return Object.values(participants || {})
      .filter((participant) => (
        (activeFilter !== 'camera' || Boolean(participant.video || participant.presentation))
        && (activeFilter !== 'hands' || Boolean(participant.raiseHandRating))
        && (!trimmedQuery || Boolean(names.get(participant.id)?.includes(trimmedQuery)))
      ))
      .sort((a, b) => (
        Number(b.raiseHandRating || 0) - Number(a.raiseHandRating || 0)
        || compareFields(Boolean(unreadCounts?.[a.id]), Boolean(unreadCounts?.[b.id]))
        || compareFields(idsWithMessages.has(a.id), idsWithMessages.has(b.id)) || compareParticipants(a, b)
      ))
      .map((participant) => participant.id);
  }, [participants, idsWithMessagesKey, unreadCounts, activeFilter, trimmedQuery, names]);

  const handleResetQuery = useLastCallback(() => {
    setQuery('');
  });

  const handleLoadMoreGroupCallParticipants = useLastCallback(() => {
    loadMoreGroupCallParticipants({ groupCallId });
  });

  const [viewportIds, getMore] = useInfiniteScroll(
    handleLoadMoreGroupCallParticipants,
    orderedParticipantIds,
    orderedParticipantIds.length >= participantsCount,
  );

  const list = (
    <InfiniteScroll
      items={viewportIds}
      onLoadMore={getMore}
      style={hasControls ? undefined : `transform: translateY(${panelOffset}px);`}
      className={buildClassName(styles.root, !isLandscape && styles.portrait, hasControls && styles.withControls)}
    >
      {participants && viewportIds?.map(
        (participantId) => (
          participants[participantId] && (
            <GroupCallParticipant
              key={participantId}
              groupCallId={groupCallId}
              teactOrderKey={orderedParticipantIds.indexOf(participantId)}
              participant={participants[participantId]}
              isCompact={isLandscape}
              canPinCamera={pinnableCameraIds.has(participantId)}
              isCameraPinned={pinnedCameraIds.has(participantId)}
              unreadCount={unreadCounts?.[participantId]}
              onTogglePinCamera={onTogglePinCamera}
              onOpenChat={onOpenChat}
            />
          )
        ),
      )}
    </InfiniteScroll>
  );

  if (!hasControls) return list;

  return (
    <>
      <div className={styles.controls}>
        <SearchInput
          className={styles.search}
          value={query}
          placeholder={lang('Search')}
          onChange={setQuery}
          onReset={handleResetQuery}
        />
        <div className={styles.filters} role="radiogroup">
          {FILTERS.map((option) => (
            <button
              key={option}
              type="button"
              role="radio"
              aria-checked={filter === option}
              className={buildClassName(styles.filter, filter === option && styles.filterActive)}
              onClick={() => setFilter(option)}
            >
              {lang(FILTER_LABELS[option])}
            </button>
          ))}
        </div>
      </div>
      {onOpenRoomChat && (
        <ListItem
          leftElement={<Icon name="comments" className={styles.roomChatIcon} />}
          rightElement={(
            <Badge
              text={roomChatUnreadCount ? lang.number(roomChatUnreadCount) : undefined}
              className={styles.roomChatBadge}
            />
          )}
          className={styles.roomChat}
          ripple
          onClick={onOpenRoomChat}
        >
          <span className={styles.roomChatTitle}>{lang('GroupCallRoomChat')}</span>
        </ListItem>
      )}
      {!orderedParticipantIds.length && Boolean(participants) && (
        <div className={styles.noMatches}>{lang('GroupCallNoMatches')}</div>
      )}
      {list}
    </>
  );
};

function compareParticipants(a: TypeGroupCallParticipant, b: TypeGroupCallParticipant) {
  return compareFields(!a.isMuted, !b.isMuted)
    || compareFields(a.presentation, b.presentation)
    || compareFields(a.video, b.video)
    || compareFields(a.raiseHandRating, b.raiseHandRating);
}

export default memo(withGlobal<OwnProps>(
  (global, { groupCallId }): Complete<StateProps> => {
    const { participantsCount, participants } = selectGroupCall(global, groupCallId) || {};

    const idsWithMessagesKey = Object.values(participants || {})
      .filter(({ id, isUser, isSelf }) => isUser && !isSelf && selectChatLastMessageId(global, id))
      .map(({ id }) => id)
      .join(',');

    const namesKey = Object.keys(participants || {}).map((id) => {
      const peer = selectPeer(global, id);
      const name = !peer ? ''
        : 'title' in peer ? peer.title : [peer.firstName, peer.lastName].filter(Boolean).join(' ');
      return `${id}\t${name}`;
    }).join('\n');

    return {
      participants,
      participantsCount: participantsCount || 0,
      idsWithMessagesKey,
      namesKey,
    };
  },
)(GroupCallParticipantList));
