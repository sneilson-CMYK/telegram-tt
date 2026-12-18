import { memo, useMemo, useState } from '../../../lib/teact/teact';

import buildClassName from '../../../util/buildClassName';

import useLang from '../../../hooks/useLang';
import useLastCallback from '../../../hooks/useLastCallback';

import SearchInput from '../../ui/SearchInput';
import GroupCallChatConversation from './GroupCallChatConversation';
import GroupCallChatPeer from './GroupCallChatPeer';

import styles from './GroupCallChat.module.scss';

type OwnProps = {
  peerIds: string[];
  cameraPeerIds: Set<string>;
  unreadCounts: Record<string, number>;
  // Whether there is a conversation with each peer
  peersWithMessages: Record<string, boolean>;
  pinnableCameraIds: Set<string>;
  pinnedCameraIds: Set<string>;
  selectedPeerId?: string;
  onSelectPeer: (peerId?: string) => void;
  onStepAside: NoneToVoidFunction;
  onTogglePinCamera: (peerId: string) => void;
};

const GroupCallChat = ({
  peerIds,
  cameraPeerIds,
  unreadCounts,
  peersWithMessages,
  pinnableCameraIds,
  pinnedCameraIds,
  selectedPeerId,
  onSelectPeer,
  onStepAside,
  onTogglePinCamera,
}: OwnProps) => {
  const lang = useLang();
  // Finds a participant by name in a big call
  const [query, setQuery] = useState('');

  const orderedPeerIds = useMemo(() => {
    // The peers with a conversation come first, the ones with unread messages leading.
    // Sorting by presence of unread messages keeps the order stable while counts grow.
    return [...peerIds].sort((a, b) => (
      Number(Boolean(peersWithMessages[b])) - Number(Boolean(peersWithMessages[a]))
      || Number(Boolean(unreadCounts[b])) - Number(Boolean(unreadCounts[a]))
      || Number(cameraPeerIds.has(b)) - Number(cameraPeerIds.has(a))
    ));
  }, [peerIds, cameraPeerIds, unreadCounts, peersWithMessages]);

  const handleResetQuery = useLastCallback(() => {
    setQuery('');
  });

  const handleBack = useLastCallback(() => {
    onSelectPeer(undefined);
  });

  if (selectedPeerId) {
    return (
      <GroupCallChatConversation
        key={selectedPeerId}
        peerId={selectedPeerId}
        canPinCamera={pinnableCameraIds.has(selectedPeerId)}
        isCameraPinned={pinnedCameraIds.has(selectedPeerId)}
        onBack={handleBack}
        onStepAside={onStepAside}
        onTogglePinCamera={onTogglePinCamera}
      />
    );
  }

  return (
    <div className={styles.peers}>
      <SearchInput
        className={styles.search}
        value={query}
        placeholder={lang('Search')}
        onChange={setQuery}
        onReset={handleResetQuery}
      />
      <div className={buildClassName(styles.list, 'custom-scroll')}>
        {orderedPeerIds.map((peerId) => (
          <GroupCallChatPeer
            key={peerId}
            peerId={peerId}
            unreadCount={unreadCounts[peerId]}
            query={query}
            canPinCamera={pinnableCameraIds.has(peerId)}
            isCameraPinned={pinnedCameraIds.has(peerId)}
            onClick={onSelectPeer}
            onTogglePinCamera={onTogglePinCamera}
          />
        ))}
      </div>
    </div>
  );
};

export default memo(GroupCallChat);
