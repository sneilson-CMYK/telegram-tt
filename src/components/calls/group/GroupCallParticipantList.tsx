import { memo, useMemo } from '../../../lib/teact/teact';
import { getActions, withGlobal } from '../../../global';

import type { GroupCallParticipant as TypeGroupCallParticipant } from '../../../lib/vibecalls';

import { selectChatLastMessageId } from '../../../global/selectors';
import { selectActiveGroupCall } from '../../../global/selectors/calls';
import buildClassName from '../../../util/buildClassName';
import { compareFields } from '../../../util/iteratees';

import useInfiniteScroll from '../../../hooks/useInfiniteScroll';
import useLastCallback from '../../../hooks/useLastCallback';

import InfiniteScroll from '../../ui/InfiniteScroll';
import GroupCallParticipant from './GroupCallParticipant';

import styles from './GroupCallParticipantList.module.scss';

type OwnProps = {
  panelOffset: number;
  isLandscape: boolean;
  pinnableCameraIds: Set<string>;
  pinnedCameraIds: Set<string>;
  onTogglePinCamera: (participantId: string) => void;
};

type StateProps = {
  participantsCount: number;
  participants?: Record<string, TypeGroupCallParticipant>;
  // Comma-separated IDs of the participants there is a conversation with
  idsWithMessagesKey: string;
};

const GroupCallParticipantList = ({
  panelOffset,
  participants,
  participantsCount,
  idsWithMessagesKey,
  isLandscape,
  pinnableCameraIds,
  pinnedCameraIds,
  onTogglePinCamera,
}: OwnProps & StateProps) => {
  const {
    loadMoreGroupCallParticipants,
  } = getActions();

  const orderedParticipantIds = useMemo(() => {
    const idsWithMessages = new Set(idsWithMessagesKey ? idsWithMessagesKey.split(',') : []);

    // The participants there is a conversation with come first
    return Object.values(participants || {})
      .sort((a, b) => (
        compareFields(idsWithMessages.has(a.id), idsWithMessages.has(b.id)) || compareParticipants(a, b)
      ))
      .map((participant) => participant.id);
  }, [participants, idsWithMessagesKey]);

  const handleLoadMoreGroupCallParticipants = useLastCallback(() => {
    loadMoreGroupCallParticipants();
  });

  const [viewportIds, getMore] = useInfiniteScroll(
    handleLoadMoreGroupCallParticipants,
    orderedParticipantIds,
    orderedParticipantIds.length >= participantsCount,
  );

  return (
    <InfiniteScroll
      items={viewportIds}
      onLoadMore={getMore}
      style={`transform: translateY(${panelOffset}px);`}
      className={buildClassName(styles.root, !isLandscape && styles.portrait)}
    >
      {participants && viewportIds?.map(
        (participantId) => (
          participants[participantId] && (
            <GroupCallParticipant
              key={participantId}
              teactOrderKey={orderedParticipantIds.indexOf(participantId)}
              participant={participants[participantId]}
              isCompact={isLandscape}
              canPinCamera={pinnableCameraIds.has(participantId)}
              isCameraPinned={pinnedCameraIds.has(participantId)}
              onTogglePinCamera={onTogglePinCamera}
            />
          )
        ),
      )}
    </InfiniteScroll>
  );
};

function compareParticipants(a: TypeGroupCallParticipant, b: TypeGroupCallParticipant) {
  return compareFields(!a.isMuted, !b.isMuted)
    || compareFields(a.presentation, b.presentation)
    || compareFields(a.video, b.video)
    || compareFields(a.raiseHandRating, b.raiseHandRating);
}

export default memo(withGlobal<OwnProps>(
  (global): Complete<StateProps> => {
    const { participantsCount, participants } = selectActiveGroupCall(global) || {};

    const idsWithMessagesKey = Object.values(participants || {})
      .filter(({ id, isUser, isSelf }) => isUser && !isSelf && selectChatLastMessageId(global, id))
      .map(({ id }) => id)
      .join(',');

    return {
      participants,
      participantsCount: participantsCount || 0,
      idsWithMessagesKey,
    };
  },
)(GroupCallParticipantList));
