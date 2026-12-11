import { memo, useEffect, useState } from '../../../lib/teact/teact';
import { getActions, withGlobal } from '../../../global';

import type { ApiUser } from '../../../api/types';
import { MAIN_THREAD_ID } from '../../../api/types';

import { getCanPostInChat } from '../../../global/helpers';
import { getPeerTitle } from '../../../global/helpers/peers';
import {
  selectChat,
  selectChatWallpaperSettings,
  selectPeerPaidMessagesStars,
  selectUser,
  selectUserFullInfo,
} from '../../../global/selectors';
import { selectThreadReadState } from '../../../global/selectors/threads';
import { formatStarsAsText } from '../../../util/localization/format';

import useLang from '../../../hooks/useLang';
import useLastCallback from '../../../hooks/useLastCallback';

import Avatar from '../../common/Avatar';
import FullNameTitle from '../../common/FullNameTitle';
import Wallpaper from '../../common/Wallpaper';
import MessageList from '../../middle/MessageList';
import Button from '../../ui/Button';

import styles from './GroupCallChat.module.scss';

type OwnProps = {
  peerId: string;
  onBack: NoneToVoidFunction;
};

type StateProps = {
  user?: ApiUser;
  hasChat: boolean;
  canPost: boolean;
  // The full info tells whether this user charges for messages or requires Premium
  isInfoLoaded: boolean;
  isPremiumRequired?: boolean;
  paidMessagesStars?: number;
  unreadCount?: number;
  // Only used to tell `MessageList` whether the default background is active
  customBackground?: string;
  backgroundColor?: string;
};

const GroupCallChatConversation = ({
  peerId,
  user,
  hasChat,
  canPost,
  isInfoLoaded,
  isPremiumRequired,
  paidMessagesStars,
  unreadCount,
  customBackground,
  backgroundColor,
  onBack,
}: OwnProps & StateProps) => {
  const {
    sendMessage, fetchChat, loadFullUser, markChatMessagesRead, openChat, toggleGroupCallPanel,
  } = getActions();

  const lang = useLang();
  const [text, setText] = useState('');

  useEffect(() => {
    fetchChat({ chatId: peerId });
    loadFullUser({ userId: peerId });
  }, [peerId]);

  useEffect(() => {
    if (hasChat && unreadCount) {
      markChatMessagesRead({ id: peerId });
    }
  }, [hasChat, peerId, unreadCount]);

  const handleChange = useLastCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    setText(e.currentTarget.value);
  });

  const handleSubmit = useLastCallback((e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();

    const trimmedText = text.trim();
    if (!trimmedText) return;

    sendMessage({
      text: trimmedText,
      messageList: { chatId: peerId, threadId: MAIN_THREAD_ID, type: 'thread' },
    });
    setText('');
  });

  // The full chat can do what this panel cannot, such as paying for a message. The call keeps running behind it.
  const handleOpenFullChat = useLastCallback(() => {
    openChat({ id: peerId });
    toggleGroupCallPanel({ force: true });
  });

  function renderNoticeText() {
    if (!isInfoLoaded) return lang('Loading');

    const peer = user ? getPeerTitle(lang, user) : '';
    if (paidMessagesStars) {
      return lang('MessagesPlaceholderPaidUser', {
        peer,
        amount: formatStarsAsText(lang, paidMessagesStars),
      }, { withNodes: true, withMarkdown: true });
    }

    if (isPremiumRequired) {
      return lang('MessageLockedPremium', { peer }, { withNodes: true, withMarkdown: true });
    }

    return lang('ErrorChatWriteForbidden');
  }

  return (
    <div className={styles.conversation}>
      <div className={styles.header}>
        <Button
          round
          size="smaller"
          color="translucent"
          className={styles.backButton}
          onClick={onBack}
          ariaLabel={lang('Back')}
          iconName="arrow-left"
        />
        {user && <Avatar peer={user} size="mini" />}
        {user && <FullNameTitle peer={user} className={styles.peerName} />}
      </div>
      <Wallpaper className={styles.column} isStatic>
        <div className={styles.messagesLayout}>
          {hasChat && (
            <MessageList
              chatId={peerId}
              threadId={MAIN_THREAD_ID}
              type="thread"
              canPost={false}
              hasFooter={false}
              isReady
              withDefaultBg={Boolean(!customBackground && !backgroundColor)}
              isQuickPreview
            />
          )}
        </div>
      </Wallpaper>
      {!canPost && (
        <div className={styles.notice}>
          <span>{renderNoticeText()}</span>
          {isInfoLoaded && (
            <Button
              pill
              fluid
              size="tiny"
              color="translucent-primary"
              onClick={handleOpenFullChat}
            >
              {lang('SavedOpenChat')}
            </Button>
          )}
        </div>
      )}
      {canPost && (
        <form className={styles.composer} onSubmit={handleSubmit}>
          <input
            className={styles.input}
            type="text"
            value={text}
            placeholder={lang('ComposerPlaceholder')}
            aria-label={lang('ComposerPlaceholder')}
            autoComplete="off"
            onChange={handleChange}
          />
          <Button
            round
            size="smaller"
            type="submit"
            className={styles.sendButton}
            disabled={!text.trim()}
            ariaLabel={lang('Send')}
            iconName="send"
          />
        </form>
      )}
    </div>
  );
};

export default memo(withGlobal<OwnProps>(
  (global, { peerId }): Complete<StateProps> => {
    const chat = selectChat(global, peerId);
    const userFullInfo = selectUserFullInfo(global, peerId);
    const paidMessagesStars = selectPeerPaidMessagesStars(global, peerId);
    const { background: customBackground, backgroundColor } = selectChatWallpaperSettings(global) || {};

    return {
      user: selectUser(global, peerId),
      hasChat: Boolean(chat),
      canPost: Boolean(
        chat
        && userFullInfo
        && !userFullInfo.isContactRequirePremium
        && !paidMessagesStars
        && getCanPostInChat(chat),
      ),
      isInfoLoaded: Boolean(chat && userFullInfo),
      isPremiumRequired: userFullInfo?.isContactRequirePremium,
      paidMessagesStars,
      unreadCount: selectThreadReadState(global, peerId, MAIN_THREAD_ID)?.unreadCount,
      customBackground,
      backgroundColor,
    };
  },
)(GroupCallChatConversation));
