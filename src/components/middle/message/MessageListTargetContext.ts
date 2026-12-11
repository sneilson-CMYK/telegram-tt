import { createContext } from '../../../lib/teact/teact';

import type { MessageList } from '../../../types';

// Set around a message list shown outside the middle column, such as the chat inside a video chat. The message menu
// then drafts replies and starts edits in that list instead of in the chat that is open in the middle column, and
// leaves out what only the middle column can show, such as selecting messages.
const MessageListTargetContext = createContext<MessageList | undefined>(undefined);

export default MessageListTargetContext;
