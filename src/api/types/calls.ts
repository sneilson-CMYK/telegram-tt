import type {
  ApiCallProtocol, ApiPhoneCallConnection,
  GroupCallConnectionState,
  GroupCallParticipant,
  VideoRotation,
  VideoState,
} from '../../lib/vibecalls';
import type { ApiFormattedText } from './messages';
// A message of a call's own chat, which every participant sees and which is gone with the call
export type ApiGroupCallMessage = {
  // Negative for one's own message until the server numbers it. A conference call's messages are numbered by the app,
  // and one's own stay negative.
  id: number;
  senderId: string;
  date: number;
  text: ApiFormattedText;
  isFromAdmin?: boolean;
};

export type ApiPhoneCallConfig = {
  shouldUseSctp: boolean;
};

export type ApiPhoneCallCustomParameters = ApiPhoneCallConfig;

export interface ApiGroupCall {
  chatId?: string;
  isLoaded?: boolean;
  id: string;
  accessHash: string;
  joinMuted?: true;
  canChangeJoinMuted?: true;
  canStartVideo?: true;
  joinDateAsc?: true;
  scheduleStartSubscribed?: true;
  participantsCount: number;
  areMessagesEnabled?: boolean;
  // The latest messages of the call's chat, received while the call is joined
  messages?: ApiGroupCallMessage[];
  params?: any;
  title?: string;
  streamDcId?: number;
  recordStartDate?: number;
  scheduleDate?: number;
  version: number;
  inviteHash?: string;
  // An end-to-end encrypted call of its participants, with no chat of its own
  isConference?: true;
  isCreator?: true;
  inviteLink?: string;
  // The slug of the link the conference call was opened by
  slug?: string;

  nextOffset?: string;
  localSource?: number;
  localJoinAsId?: string;
  participants: Record<string, GroupCallParticipant>;
  connectionState: GroupCallConnectionState;
  isSpeakerDisabled?: boolean;
  // The emoji of the key of the conference call that is joined, once its participants have proved that they share it
  e2eEmoji?: string;
}

// A call as the server is asked about it: by its id, by the slug of its link or by the message that invites to it
export type ApiInputGroupCall = Pick<ApiGroupCall, 'id' | 'accessHash'> | { slug: string }
  | { inviteMessageId: number };

export interface ApiPhoneCall {
  state?: 'active' | 'waiting' | 'discarded' | 'requested' | 'accepted' | 'requesting';
  isConnected?: boolean;
  id: string;
  accessHash?: string;
  adminId?: string;
  participantId?: string;
  isVideo?: boolean;
  isP2pAllowed?: boolean;
  date?: number;
  startDate?: number;
  receiveDate?: number;
  p2pAllowed?: boolean;
  connections?: ApiPhoneCallConnection[];
  protocol?: ApiCallProtocol;
  needRating?: boolean;
  needDebug?: boolean;
  reason?: 'missed' | 'disconnect' | 'hangup' | 'busy' | 'migrateConferenceCall';
  // The slug of the conference call that the other side turned the call into
  conferenceSlug?: string;
  // The other side's app can follow the call into a conference call
  isConferenceSupported?: boolean;
  duration?: number;
  customParameters?: ApiPhoneCallCustomParameters;
  // Set when this session requested or accepted the call and therefore drives its key exchange
  isKeyExchangeOwner?: boolean;

  emojis?: string;
  gA?: number[];
  gB?: number[];
  pLast?: number[];
  randomLast?: number[];
  gAOrB?: number[];
  gAHash?: number[];
  keyFingerprint?: string;

  isMuted?: boolean;
  videoState?: VideoState;
  videoRotation?: VideoRotation;
  screencastState?: VideoState;
  isBatteryLow?: boolean;
}

export type ApiPhoneCallDiscardReason = 'missed' | 'disconnect' | 'hangup' | 'busy';
