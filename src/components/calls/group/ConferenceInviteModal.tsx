import { memo, useMemo, useState } from '../../../lib/teact/teact';
import { getActions, getGlobal, withGlobal } from '../../../global';

import type { GroupCallParticipant } from '../../../lib/vibecalls';

import { SERVICE_NOTIFICATIONS_USER_ID } from '../../../config';
import { isDeletedUser, isUserBot } from '../../../global/helpers';
import { filterPeersByQuery } from '../../../global/helpers/peers';
import { selectGroupCall } from '../../../global/selectors/calls';
import { unique } from '../../../util/iteratees';
import sortChatIds from '../../common/helpers/sortChatIds';

import useLang from '../../../hooks/useLang';
import useLastCallback from '../../../hooks/useLastCallback';

import PeerPicker from '../../common/pickers/PeerPicker';
import PickerModal from '../../common/pickers/PickerModal';
import Island from '../../gili/layout/Island';
import ListItem from '../../ui/ListItem';

type OwnProps = {
  isOpen?: boolean;
  // The joined conference call that the users are invited to
  groupCallId?: string;
  // The other user of the call of two that becomes a conference call with the users who are invited
  phoneCallUserId?: string;
  onClose: NoneToVoidFunction;
};

type StateProps = {
  currentUserId?: string;
  contactIds?: string[];
  activeListIds?: string[];
  archivedListIds?: string[];
  participants?: Record<string, GroupCallParticipant>;
  participantsCount: number;
  inviteLink?: string;
  sizeLimit: number;
};

// The limit of a conference call when the app config does not tell it, as tdesktop takes it
// (`AppConfig::confcallSizeLimit`)
const DEFAULT_SIZE_LIMIT = 100;
// Oneself and the other user
const PHONE_CALL_PARTICIPANTS_COUNT = 2;

// Users to invite to the joined conference call are picked among the contacts and chats, below the call's link. With
// `phoneCallUserId`, they turn the call of two into a conference call instead.
const ConferenceInviteModal = ({
  isOpen,
  groupCallId,
  phoneCallUserId,
  currentUserId,
  contactIds,
  activeListIds,
  archivedListIds,
  participants,
  participantsCount,
  inviteLink,
  sizeLimit,
  onClose,
}: OwnProps & StateProps) => {
  const {
    inviteToConferenceCall, startConferenceCall, createGroupCallInviteLink, showNotification,
  } = getActions();

  const lang = useLang();

  const [searchQuery, setSearchQuery] = useState<string>('');
  const [selectedIds, setSelectedIds] = useState<string[]>([]);

  const displayedIds = useMemo(() => {
    const usersById = getGlobal().users.byId;
    const ids = filterPeersByQuery({
      ids: unique([...(contactIds || []), ...(activeListIds || []), ...(archivedListIds || [])]),
      query: searchQuery,
      type: 'user',
    });

    return sortChatIds(ids.filter((id) => {
      const user = usersById[id];

      return user && !user.isSupport && !isUserBot(user) && !isDeletedUser(user)
        && id !== currentUserId && id !== SERVICE_NOTIFICATIONS_USER_ID && id !== phoneCallUserId
        && !participants?.[id];
    }));
  }, [contactIds, activeListIds, archivedListIds, searchQuery, currentUserId, phoneCallUserId, participants]);

  const handleSelectedIdsChange = useLastCallback((newSelectedIds: string[]) => {
    const callParticipantsCount = phoneCallUserId ? PHONE_CALL_PARTICIPANTS_COUNT : participantsCount;
    if (newSelectedIds.length > selectedIds.length && callParticipantsCount + newSelectedIds.length > sizeLimit) {
      showNotification({ message: { key: 'ConferenceCallInviteLimit' } });
      return;
    }

    setSelectedIds(newSelectedIds);
  });

  const handleClose = useLastCallback(() => {
    setSelectedIds([]);
    setSearchQuery('');
    onClose();
  });

  const handleInvite = useLastCallback(() => {
    if (!selectedIds.length) return;

    if (phoneCallUserId) {
      startConferenceCall({ inviteUserIds: selectedIds, isPhoneCallUpgrade: true });
    } else if (groupCallId) {
      inviteToConferenceCall({ groupCallId, userIds: selectedIds });
    }
    handleClose();
  });

  const handleCopyLink = useLastCallback(() => {
    if (groupCallId) createGroupCallInviteLink({ groupCallId });
  });

  return (
    <PickerModal
      isOpen={isOpen}
      onClose={handleClose}
      title={lang('VoipGroupInviteMember')}
      hasCloseButton
      withFixedHeight
      confirmButtonText={lang('ConferenceCallInviteButton')}
      isConfirmDisabled={!selectedIds.length}
      onConfirm={handleInvite}
      onEnter={handleInvite}
    >
      <PeerPicker
        withIslands
        itemIds={displayedIds}
        selectedIds={selectedIds}
        filterValue={searchQuery}
        filterPlaceholder={lang('Search')}
        subheader={inviteLink ? (
          <Island>
            <ListItem icon="link" onClick={handleCopyLink}>{lang('CopyLink')}</ListItem>
          </Island>
        ) : undefined}
        onSelectedIdsChange={handleSelectedIdsChange}
        onFilterChange={setSearchQuery}
        isSearchable
        withDefaultPadding
        withStatus
        allowMultiple
        itemInputType="checkbox"
      />
    </PickerModal>
  );
};

export default memo(withGlobal<OwnProps>((global, { groupCallId }): Complete<StateProps> => {
  const groupCall = groupCallId ? selectGroupCall(global, groupCallId) : undefined;

  return {
    currentUserId: global.currentUserId,
    contactIds: global.contactList?.userIds,
    activeListIds: global.chats.listIds.active,
    archivedListIds: global.chats.listIds.archived,
    participants: groupCall?.participants,
    participantsCount: groupCall?.participantsCount || 0,
    inviteLink: groupCall?.inviteLink,
    sizeLimit: global.appConfig.conferenceCallSizeLimit ?? DEFAULT_SIZE_LIMIT,
  };
})(ConferenceInviteModal));
