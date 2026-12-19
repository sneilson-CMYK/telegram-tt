import {
  memo, useEffect, useLayoutEffect, useMemo, useRef, useState,
} from '../../../lib/teact/teact';
import { getActions, withGlobal } from '../../../global';

import type {
  ApiMessage, ApiPeer, ApiSticker, ApiUser,
} from '../../../api/types';
import type { MessageList as MessageListType } from '../../../types';
import { ApiMessageEntityTypes, MAIN_THREAD_ID } from '../../../api/types';

import { getCanPostInChat } from '../../../global/helpers';
import { getMessageSummaryText } from '../../../global/helpers/messageSummary';
import { getPeerTitle } from '../../../global/helpers/peers';
import {
  selectChat,
  selectChatMessage,
  selectChatWallpaperSettings,
  selectEditingMessage,
  selectPeerPaidMessagesStars,
  selectSender,
  selectUser,
  selectUserFullInfo,
} from '../../../global/selectors';
import { selectDraft, selectThreadReadState } from '../../../global/selectors/threads';
import buildClassName from '../../../util/buildClassName';
import captureEscKeyListener from '../../../util/captureEscKeyListener';
import { formatStarsAsText } from '../../../util/localization/format';
import { getCallChatDraft, setCallChatDraft } from './helpers/callChatDrafts';

import useFlag from '../../../hooks/useFlag';
import useLang from '../../../hooks/useLang';
import useLastCallback from '../../../hooks/useLastCallback';
import useWindow from '../../../hooks/useWindow';

import Avatar from '../../common/Avatar';
import FullNameTitle from '../../common/FullNameTitle';
import Icon from '../../common/icons/Icon';
import Wallpaper from '../../common/Wallpaper';
import EmojiPicker from '../../middle/composer/EmojiPicker';
import MessageListTargetContext from '../../middle/message/MessageListTargetContext';
import MessageList from '../../middle/MessageList';
import Button from '../../ui/Button';

import styles from './GroupCallChat.module.scss';

// The composer grows with its text up to this many lines, then scrolls
const MAX_INPUT_LINES = 5;
const SUMMARY_LENGTH = 80;
// Entities the server finds in plain text by itself. Any other entity is formatting the plain composer here would drop.
const DETECTED_ENTITY_TYPES = new Set<string>([
  ApiMessageEntityTypes.Url,
  ApiMessageEntityTypes.Email,
  ApiMessageEntityTypes.Hashtag,
  ApiMessageEntityTypes.Mention,
  ApiMessageEntityTypes.BotCommand,
  ApiMessageEntityTypes.Phone,
  ApiMessageEntityTypes.Cashtag,
]);

type OwnProps = {
  // The call whose window has the chat, which keeps what is typed
  groupCallId: string;
  peerId: string;
  canPinCamera?: boolean;
  isCameraPinned?: boolean;
  onBack: NoneToVoidFunction;
  // Called when something here needs the main window, which the call window then makes way for
  onStepAside: NoneToVoidFunction;
  onTogglePinCamera: (peerId: string) => void;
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
  // Chosen with Reply in a message's menu, kept in the chat's draft like in the main composer
  replyMessage?: ApiMessage;
  replySender?: ApiPeer;
  // Chosen with Edit in a message's menu
  editingMessage?: ApiMessage;
};

const GroupCallChatConversation = ({
  groupCallId,
  peerId,
  canPinCamera,
  isCameraPinned,
  user,
  hasChat,
  canPost,
  isInfoLoaded,
  isPremiumRequired,
  paidMessagesStars,
  unreadCount,
  customBackground,
  backgroundColor,
  replyMessage,
  replySender,
  editingMessage,
  onBack,
  onStepAside,
  onTogglePinCamera,
}: OwnProps & StateProps) => {
  const {
    sendMessage, editMessage, fetchChat, loadFullUser, markChatMessagesRead, openChat, openChatWithInfo,
    resetDraftReplyInfo, setEditingId,
  } = getActions();

  const lang = useLang();
  const inputRef = useRef<HTMLTextAreaElement>();
  // What was typed here stays for the call, see `callChatDrafts`
  const [text, setText] = useState(() => getCallChatDraft(groupCallId, peerId));
  const [isEmojiPickerOpen, openEmojiPicker, closeEmojiPicker] = useFlag();

  // The message menu drafts replies and starts edits in this chat, not in the one open in the main window
  const messageList = useMemo<MessageListType>(() => ({ chatId: peerId, threadId: MAIN_THREAD_ID, type: 'thread' }), [
    peerId,
  ]);

  useEffect(() => {
    fetchChat({ chatId: peerId });
    loadFullUser({ userId: peerId });
  }, [peerId]);

  useEffect(() => {
    if (hasChat && unreadCount) {
      markChatMessagesRead({ id: peerId });
    }
  }, [hasChat, peerId, unreadCount]);

  const focusInput = useLastCallback(() => {
    requestAnimationFrame(() => {
      const input = inputRef.current;
      if (!input) return;

      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    });
  });

  const resizeInput = useLastCallback(() => {
    const input = inputRef.current;
    if (!input) return;

    const lineHeight = parseFloat(getComputedStyle(input).lineHeight) || 20;
    const { paddingTop, paddingBottom } = getComputedStyle(input);
    const maxHeight = lineHeight * MAX_INPUT_LINES + parseFloat(paddingTop) + parseFloat(paddingBottom);
    input.style.height = 'auto';
    input.style.height = `${Math.min(input.scrollHeight, maxHeight)}px`;
  });

  useLayoutEffect(resizeInput, [text, resizeInput]);

  // An edit starts here with the message's text. Formatting would be lost in this plain composer, so a formatted
  // message is edited in the main window's composer instead, which shows the same edit.
  const editingMessageId = editingMessage?.id;
  const startEdit = useLastCallback(() => {
    if (!editingMessage) return;

    if (checkHasFormatting(editingMessage)) {
      openChat({ id: peerId });
      onStepAside();
      return;
    }

    setText(editingMessage.content.text?.text || '');
    focusInput();
  });
  useEffect(startEdit, [editingMessageId, startEdit]);

  // Replying puts the cursor where the reply is written
  const replyMessageId = replyMessage?.id;
  useEffect(() => {
    if (replyMessageId) focusInput();
  }, [replyMessageId, focusInput]);

  // Opening the conversation puts the cursor in the composer, once there is one
  useEffect(() => {
    if (canPost) focusInput();
  }, [canPost, focusInput]);

  // What is typed is kept as the draft, except during an edit, which shows the message's text instead
  const updateText = useLastCallback((newText: string) => {
    setText(newText);
    if (!editingMessage) setCallChatDraft(groupCallId, peerId, newText);
  });

  const handleChange = useLastCallback((e: React.ChangeEvent<HTMLTextAreaElement>) => {
    updateText(e.currentTarget.value);
  });

  // The draft that was put aside for the edit comes back
  const cancelEdit = useLastCallback(() => {
    setEditingId({ messageId: undefined, messageList });
    setText(getCallChatDraft(groupCallId, peerId));
  });

  const cancelReply = useLastCallback(() => {
    resetDraftReplyInfo({ messageList });
  });

  const submit = useLastCallback(() => {
    const trimmedText = text.trim();

    if (editingMessage) {
      if (trimmedText && trimmedText !== editingMessage.content.text?.text) {
        editMessage({ messageList, text: trimmedText });
      }
      cancelEdit();
      return;
    }

    if (!trimmedText) return;

    // The reply in the chat's draft goes with the message
    sendMessage({ text: trimmedText, messageList });
    if (replyMessage) resetDraftReplyInfo({ messageList });
    updateText('');
  });

  const handleSubmit = useLastCallback((e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    submit();
  });

  const handleKeyDown = useLastCallback((e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      submit();
    }
  });

  // Esc drops what the composer is doing, one thing at a time, wherever the focus is in the call window. The call
  // window may be in its own window, so the key is listened for in the document this chat is in.
  const targetDocument = useWindow().document;
  const hasComposerState = Boolean(isEmojiPickerOpen || editingMessage || replyMessage);
  const handleEsc = useLastCallback(() => {
    if (isEmojiPickerOpen) {
      closeEmojiPicker();
    } else if (editingMessage) {
      cancelEdit();
    } else if (replyMessage) {
      cancelReply();
    } else {
      return false;
    }
    return undefined;
  });
  useEffect(() => (
    hasComposerState ? captureEscKeyListener(handleEsc, targetDocument) : undefined
  ), [hasComposerState, handleEsc, targetDocument]);

  const handleEmojiSelect = useLastCallback((emoji: string) => {
    const input = inputRef.current;
    const start = input?.selectionStart ?? text.length;
    const end = input?.selectionEnd ?? text.length;
    const newText = text.slice(0, start) + emoji + text.slice(end);
    updateText(newText);
    requestAnimationFrame(() => {
      if (!input) return;
      input.focus();
      input.setSelectionRange(start + emoji.length, start + emoji.length);
    });
  });

  // Custom emoji need the main composer, which keeps them as entities. Here they go as the emoji they stand for.
  const handleCustomEmojiSelect = useLastCallback((sticker: ApiSticker) => {
    if (sticker.emoji) handleEmojiSelect(sticker.emoji);
  });

  const toggleEmojiPicker = useLastCallback(() => {
    if (isEmojiPickerOpen) {
      closeEmojiPicker();
    } else {
      openEmojiPicker();
    }
  });

  const handleOpenProfile = useLastCallback(() => {
    openChatWithInfo({ id: peerId });
    onStepAside();
  });

  const handleTogglePinCamera = useLastCallback(() => {
    onTogglePinCamera(peerId);
  });

  // The full chat can do what this panel cannot, such as paying for a message. The call keeps running behind it.
  const handleOpenFullChat = useLastCallback(() => {
    openChat({ id: peerId });
    onStepAside();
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

  function renderComposerBar() {
    const message = editingMessage || replyMessage;
    if (!message) return undefined;

    const title = editingMessage
      ? lang('GroupCallChatEditing')
      : lang('GroupCallChatReplyTo', { user: replySender ? getPeerTitle(lang, replySender) || '' : '' });

    return (
      <div className={styles.composerBar}>
        <Icon name={editingMessage ? 'edit' : 'reply'} className={styles.composerBarIcon} />
        <div className={styles.composerBarText}>
          <div className={styles.composerBarTitle}>{title}</div>
          <div className={styles.composerBarSummary}>
            {getMessageSummaryText(lang, message, undefined, false, SUMMARY_LENGTH)}
          </div>
        </div>
        <Button
          round
          size="tiny"
          color="translucent"
          ariaLabel={lang('Cancel')}
          iconName="close"
          onClick={editingMessage ? cancelEdit : cancelReply}
        />
      </div>
    );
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
        {user && (
          <button
            type="button"
            className={styles.profileButton}
            title={lang('VoipGroupOpenProfile')}
            onClick={handleOpenProfile}
          >
            <Avatar peer={user} size="mini" />
            <FullNameTitle peer={user} className={styles.peerName} />
          </button>
        )}
        {canPinCamera && (
          <Button
            round
            size="smaller"
            color="translucent"
            className={buildClassName(styles.backButton, isCameraPinned && styles.pinButtonActive)}
            onClick={handleTogglePinCamera}
            ariaLabel={lang(isCameraPinned ? 'GroupCallContextUnpinCamera' : 'GroupCallContextPinCamera')}
            iconName={isCameraPinned ? 'unpin' : 'pin'}
          />
        )}
        <Button
          round
          size="smaller"
          color="translucent"
          className={styles.backButton}
          onClick={handleOpenFullChat}
          ariaLabel={lang('SavedOpenChat')}
          iconName="open-in-new-tab"
        />
      </div>
      <Wallpaper className={styles.column} isStatic>
        <div className={styles.messagesLayout}>
          {hasChat && (
            <MessageListTargetContext.Provider value={messageList}>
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
            </MessageListTargetContext.Provider>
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
      {canPost && renderComposerBar()}
      {canPost && isEmojiPickerOpen && (
        <div className={styles.emojiPicker}>
          <EmojiPicker
            chatId={peerId}
            className={styles.emojiPickerContent}
            loadAndPlay
            onEmojiSelect={handleEmojiSelect}
            onCustomEmojiSelect={handleCustomEmojiSelect}
          />
        </div>
      )}
      {canPost && (
        <form className={styles.composer} onSubmit={handleSubmit}>
          <Button
            round
            size="smaller"
            color="translucent"
            className={buildClassName(styles.emojiButton, isEmojiPickerOpen && styles.emojiButtonActive)}
            ariaLabel={lang('GroupCallEmoji')}
            iconName="smile"
            onClick={toggleEmojiPicker}
          />
          <textarea
            ref={inputRef}
            className={buildClassName(styles.input, 'custom-scroll')}
            rows={1}
            value={text}
            placeholder={lang('ComposerPlaceholder')}
            aria-label={lang('ComposerPlaceholder')}
            autoComplete="off"
            onChange={handleChange}
            onKeyDown={handleKeyDown}
          />
          <Button
            round
            size="smaller"
            type="submit"
            className={styles.sendButton}
            disabled={!text.trim() && !editingMessage}
            ariaLabel={lang(editingMessage ? 'Save' : 'Send')}
            iconName={editingMessage ? 'check' : 'send'}
          />
        </form>
      )}
    </div>
  );
};

function checkHasFormatting(message: ApiMessage) {
  return Boolean(message.content.text?.entities?.some(({ type }) => !DETECTED_ENTITY_TYPES.has(type)));
}

export default memo(withGlobal<OwnProps>(
  (global, { peerId }): Complete<StateProps> => {
    const chat = selectChat(global, peerId);
    const userFullInfo = selectUserFullInfo(global, peerId);
    const paidMessagesStars = selectPeerPaidMessagesStars(global, peerId);
    const { background: customBackground, backgroundColor } = selectChatWallpaperSettings(global) || {};
    const replyInfo = selectDraft(global, peerId, MAIN_THREAD_ID)?.replyInfo;
    const replyMessage = replyInfo?.type === 'message' && replyInfo.replyToMsgId
      ? selectChatMessage(global, peerId, replyInfo.replyToMsgId) : undefined;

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
      replyMessage,
      replySender: replyMessage ? selectSender(global, replyMessage) : undefined,
      editingMessage: selectEditingMessage(global, peerId, MAIN_THREAD_ID, 'thread'),
    };
  },
)(GroupCallChatConversation));
