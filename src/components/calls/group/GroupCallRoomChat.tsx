import {
  memo, useEffect, useLayoutEffect, useRef, useState,
} from '../../../lib/teact/teact';
import { getActions, withGlobal } from '../../../global';

import type { ApiGroupCallMessage } from '../../../api/types';

import { requestMeasure, requestMutation } from '../../../lib/fasterdom/fasterdom';
import { DEFAULT_GROUP_CALL_MESSAGE_LENGTH_LIMIT } from '../../../global/helpers/conferenceCallMessages';
import { selectGroupCall } from '../../../global/selectors/calls';
import buildClassName from '../../../util/buildClassName';
import { getUtf8Length } from '../../../util/text/textFormat';

import useLang from '../../../hooks/useLang';
import useLastCallback from '../../../hooks/useLastCallback';

import Button from '../../ui/Button';
import GroupCallRoomChatMessage from './GroupCallRoomChatMessage';

import styles from './GroupCallChat.module.scss';

const MAX_INPUT_LINES = 5;
// New messages keep the list at its end unless it was scrolled up further than this
const BOTTOM_THRESHOLD = 48;

type OwnProps = {
  groupCallId: string;
  onBack: NoneToVoidFunction;
};

type StateProps = {
  messages?: ApiGroupCallMessage[];
  areMessagesEnabled?: boolean;
  // Who one's own messages come from: oneself, or the channel the call was joined as
  selfId?: string;
  // Set for a conference call: the server cannot see how long its encrypted messages are, and the participants' apps
  // drop longer ones
  maxTextLength?: number;
};

// The call's own chat, which every participant sees. Its messages are gone with the call.
const GroupCallRoomChat = ({
  groupCallId,
  messages,
  areMessagesEnabled,
  selfId,
  maxTextLength,
  onBack,
}: OwnProps & StateProps) => {
  const { sendGroupCallMessage, showNotification } = getActions();

  const lang = useLang();
  const listRef = useRef<HTMLDivElement>();
  const inputRef = useRef<HTMLTextAreaElement>();
  const isAtBottomRef = useRef(true);
  const [text, setText] = useState('');

  const lastMessageId = messages?.[messages.length - 1]?.id;
  useEffect(() => {
    if (!isAtBottomRef.current) return;

    requestMeasure(() => {
      const list = listRef.current;
      if (!list) return;

      const { scrollHeight } = list;
      requestMutation(() => {
        list.scrollTop = scrollHeight;
      });
    });
  }, [lastMessageId]);

  const handleScroll = useLastCallback((e: React.UIEvent<HTMLDivElement>) => {
    const { scrollTop, scrollHeight, clientHeight } = e.currentTarget;
    isAtBottomRef.current = scrollHeight - scrollTop - clientHeight <= BOTTOM_THRESHOLD;
  });

  const resizeInput = useLastCallback(() => {
    const input = inputRef.current;
    if (!input) return;

    const { lineHeight, paddingTop, paddingBottom } = getComputedStyle(input);
    const maxHeight = parseFloat(lineHeight) * MAX_INPUT_LINES + parseFloat(paddingTop) + parseFloat(paddingBottom);
    input.style.height = 'auto';
    input.style.height = `${Math.min(input.scrollHeight, maxHeight)}px`;
  });

  useLayoutEffect(resizeInput, [text, resizeInput]);

  // Opening the chat puts the cursor in the composer
  useEffect(() => {
    if (!areMessagesEnabled) return;

    requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
  }, [areMessagesEnabled]);

  const submit = useLastCallback(() => {
    const trimmedText = text.trim();
    if (!trimmedText) return;

    const extraLength = maxTextLength !== undefined ? getUtf8Length(trimmedText) - maxTextLength : 0;
    if (extraLength > 0) {
      showNotification({
        message: {
          key: 'ErrorMessageTooLong',
          variables: { count: extraLength },
          options: { pluralValue: extraLength },
        },
      });
      return;
    }

    sendGroupCallMessage({ groupCallId, text: trimmedText });
    isAtBottomRef.current = true;
    setText('');
  });

  const handleSubmit = useLastCallback((e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    submit();
  });

  const handleChange = useLastCallback((e: React.ChangeEvent<HTMLTextAreaElement>) => {
    setText(e.currentTarget.value);
  });

  const handleKeyDown = useLastCallback((e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      submit();
    }
  });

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
        <h3 className={styles.roomTitle}>{lang('GroupCallRoomChat')}</h3>
      </div>
      <div className={buildClassName(styles.roomMessages, 'custom-scroll')} ref={listRef} onScroll={handleScroll}>
        {messages?.length ? messages.map((message) => (
          <GroupCallRoomChatMessage key={message.id} message={message} isOwn={message.senderId === selfId} />
        )) : (
          <div className={styles.roomEmpty}>{lang('GroupCallRoomChatEmpty')}</div>
        )}
      </div>
      {areMessagesEnabled ? (
        <form className={styles.composer} onSubmit={handleSubmit}>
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
            disabled={!text.trim()}
            ariaLabel={lang('Send')}
            iconName="send"
          />
        </form>
      ) : (
        <div className={styles.notice}>{lang('GroupCallRoomChatOff')}</div>
      )}
    </div>
  );
};

export default memo(withGlobal<OwnProps>(
  (global, { groupCallId }): Complete<StateProps> => {
    const {
      messages, areMessagesEnabled, localJoinAsId, isConference,
    } = selectGroupCall(global, groupCallId) || {};

    return {
      messages,
      areMessagesEnabled,
      selfId: localJoinAsId ?? global.currentUserId,
      maxTextLength: isConference
        ? global.appConfig.groupCallMessageLengthLimit ?? DEFAULT_GROUP_CALL_MESSAGE_LENGTH_LIMIT
        : undefined,
    };
  },
)(GroupCallRoomChat));
