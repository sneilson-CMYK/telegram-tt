import { memo, useCallback, useMemo, useState } from '../../../lib/teact/teact';
import { getActions, withGlobal } from '../../../global';

import type { ApiUser, ApiUserStatus } from '../../../api/types';
import { StoryViewerOrigin } from '../../../types';

import { isUserOnline, sortUserIds } from '../../../global/helpers';
import { filterPeersByQuery } from '../../../global/helpers/peers';

import useAppLayout from '../../../hooks/useAppLayout';
import useHistoryBack from '../../../hooks/useHistoryBack';
import useInfiniteScroll from '../../../hooks/useInfiniteScroll';
import useLang from '../../../hooks/useLang';
import useLastCallback from '../../../hooks/useLastCallback';

import PrivateChatInfo from '../../common/PrivateChatInfo';
import Checkbox from '../../ui/Checkbox';
import FloatingActionButton from '../../ui/FloatingActionButton';
import InfiniteScroll from '../../ui/InfiniteScroll';
import ListItem from '../../ui/ListItem';
import Loading from '../../ui/Loading';

export type OwnProps = {
  filter: string;
  isActive: boolean;
  onReset: () => void;
};

// The choice to see only the contacts who are online stays between visits
const ONLINE_ONLY_STORAGE_KEY = 'tt-contacts-online-only';

type StateProps = {
  usersById: Record<string, ApiUser>;
  userStatusesById: Record<string, ApiUserStatus>;
  contactIds?: string[];
};

const ContactList = ({
  isActive,
  filter,
  usersById,
  userStatusesById,
  contactIds,
  onReset,
}: OwnProps & StateProps) => {
  const {
    openChat,
    openNewContactDialog,
  } = getActions();

  const lang = useLang();
  const { isMobile } = useAppLayout();
  const [isOnlineOnly, setIsOnlineOnly] = useState(() => localStorage.getItem(ONLINE_ONLY_STORAGE_KEY) === '1');

  const handleOnlineOnlyChange = useLastCallback((isChecked: boolean) => {
    setIsOnlineOnly(isChecked);
    if (isChecked) {
      localStorage.setItem(ONLINE_ONLY_STORAGE_KEY, '1');
    } else {
      localStorage.removeItem(ONLINE_ONLY_STORAGE_KEY);
    }
  });

  useHistoryBack({
    isActive,
    onBack: onReset,
  });

  const handleClick = useCallback((id: string) => {
    openChat({ id, shouldReplaceHistory: true });
  }, [openChat]);

  const listIds = useMemo(() => {
    if (!contactIds) {
      return undefined;
    }

    const filteredIds = filterPeersByQuery({ ids: contactIds, query: filter, type: 'user' });
    // The same contacts that show the green dot
    const shownIds = isOnlineOnly
      ? filteredIds.filter((id) => usersById[id] && isUserOnline(usersById[id], userStatusesById[id]))
      : filteredIds;

    return sortUserIds(shownIds, usersById, userStatusesById);
  }, [contactIds, filter, isOnlineOnly, usersById, userStatusesById]);

  const [viewportIds, getMore] = useInfiniteScroll(undefined, listIds, Boolean(filter));

  return (
    <InfiniteScroll items={viewportIds} onLoadMore={getMore} className="chat-list custom-scroll">
      {contactIds && (
        <Checkbox
          key="online-only"
          className="contact-list-online-only"
          label={lang('ContactListOnlineOnly')}
          checked={isOnlineOnly}
          onCheck={handleOnlineOnlyChange}
        />
      )}
      {viewportIds?.length ? (
        viewportIds.map((id) => (
          <ListItem
            key={id}
            className="chat-item-clickable contact-list-item"
            onClick={() => handleClick(id)}
          >
            <PrivateChatInfo
              userId={id}
              forceShowSelf
              avatarSize="large"
              withStory
              storyViewerOrigin={StoryViewerOrigin.ChatList}
              ripple={!isMobile}
            />
          </ListItem>
        ))
      ) : viewportIds && !viewportIds.length ? (
        <p className="no-results" key="no-results" dir="auto">
          {lang(filter.length ? 'NoContactsFound' : isOnlineOnly ? 'ContactListNoneOnline' : 'ContactListEmpty')}
        </p>
      ) : (
        <Loading key="loading" />
      )}
      <FloatingActionButton
        key="create-new-contact"
        isShown
        onClick={openNewContactDialog}
        ariaLabel={lang('CreateNewContact')}
        iconName="add-user-filled"
      />
    </InfiniteScroll>
  );
};

export default memo(withGlobal<OwnProps>(
  (global): Complete<StateProps> => {
    const { userIds: contactIds } = global.contactList || {};
    const { byId: usersById, statusesById: userStatusesById } = global.users;

    return {
      usersById,
      userStatusesById,
      contactIds,
    };
  },
)(ContactList));
