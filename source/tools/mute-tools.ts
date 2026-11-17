import type { TelegramClient, tl } from '@mtcute/bun';
import type { SettingRequest, TelegramPolicy } from '../policy/telegram-policy.js';
import { chatTargetFromArgument } from '../policy/types.js';
import type { ReadOutcome, ToolInfo, ToolResult } from './index.js';
import { untrustedReadPayload } from './untrusted.js';

/**
 * Mute state of a chat (DESIGN §6.3.2).
 *
 * Muting is a notification setting of the owner's interface: nothing is
 * delivered, nothing is erased, and `chats_unmute` takes it back. That is why it
 * exists while block and leave do not (DESIGN §6.5).
 *
 * Telegram expresses "muted forever" as a mute deadline at the end of 32-bit
 * time, and that is what the owner's own apps write too.
 */
const MUTE_FOREVER = 2_147_483_647;

const DURATION_SECONDS = {
  '1h': 60 * 60,
  '8h': 8 * 60 * 60,
  '1d': 24 * 60 * 60,
  '1w': 7 * 24 * 60 * 60,
} as const;

type MuteDuration = keyof typeof DURATION_SECONDS | 'forever';
const DURATIONS: readonly MuteDuration[] = ['1h', '8h', '1d', '1w', 'forever'];

export const muteTools: ToolInfo[] = [
  {
    name: 'chats_getMuteState',
    description: `Tell whether a chat is muted, and until when.

Answers with "muted", and for a muted chat "mutedUntil" (an ISO time) or "mutedForever". A chat on the owner's stop list is refused.`,
    inputSchema: {
      type: 'object',
      properties: {
        chatId: { type: 'string', description: 'Chat/User ID or @username.' },
      },
      required: ['chatId'],
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  {
    name: 'chats_mute',
    description: `Mute a chat's notifications for an explicit period.

The period is required and there is no default: say "forever" if forever is meant. Nothing is deleted or hidden, the chat keeps receiving messages, and chats_unmute takes the mute back. A chat on the owner's stop list is refused. Counts against a daily budget of its own for folder and mute changes.`,
    inputSchema: {
      type: 'object',
      properties: {
        chatId: { type: 'string', description: 'Chat/User ID or @username.' },
        duration: {
          type: 'string',
          enum: [...DURATIONS],
          description: 'How long to mute: 1h, 8h, 1d, 1w, or forever.',
        },
      },
      required: ['chatId', 'duration'],
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  {
    name: 'chats_unmute',
    description: `Turn a chat's notifications back on. Counts against the daily budget for folder and mute changes. A chat on the owner's stop list is refused.`,
    inputSchema: {
      type: 'object',
      properties: {
        chatId: { type: 'string', description: 'Chat/User ID or @username.' },
      },
      required: ['chatId'],
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
];

export interface MuteOverrides {
  /** Test seam for the one wall-clock wait in a settings write. */
  sleep?: SettingRequest['sleep'];
}

/** Policy layer in, never a client — the same shape as every other handler (DESIGN §4.1). */
export async function handleMuteTools(
  name: string,
  args: any,
  policy: TelegramPolicy,
  overrides: MuteOverrides = {},
): Promise<ToolResult> {
  switch (name) {
    case 'chats_getMuteState':
      return getMuteState(args, policy);
    case 'chats_mute':
      return setMute('chat_mute', args, policy, overrides);
    case 'chats_unmute':
      return setMute('chat_unmute', args, policy, overrides);
    default:
      throw new Error(`Unknown chat tool: ${name}`);
  }
}

function requireChatReference(value: unknown): string | number {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > 128) {
    throw new Error('chatId must be a non-empty string of at most 128 characters');
  }
  const trimmed = value.trim();
  return Number.isSafeInteger(Number(trimmed)) ? Number(trimmed) : trimmed;
}

function requireDuration(value: unknown): MuteDuration {
  if (typeof value !== 'string' || !DURATIONS.includes(value as MuteDuration)) {
    throw new Error(`duration must be one of ${DURATIONS.join(', ')}; there is no default`);
  }
  return value as MuteDuration;
}

async function resolveVisibleChat(
  action: 'mute_state' | 'chat_mute' | 'chat_unmute',
  raw: unknown,
  policy: TelegramPolicy,
) {
  const lookup = requireChatReference(raw);
  // Before Telegram is asked anything, then again on the numeric form the
  // resolution turns an @username into (DESIGN §6.6).
  policy.requireVisibleChat(action, chatTargetFromArgument(raw));
  const resolved = await policy.resolveRecipient(lookup);
  policy.requireVisibleChat(action, resolved.target);
  return resolved;
}

function inputNotifyPeer(peer: tl.TypeInputPeer): tl.TypeInputNotifyPeer {
  return { _: 'inputNotifyPeer', peer };
}

function isMuted(settings: { silent?: boolean | undefined; muteUntil?: number | undefined }, nowSeconds: number): boolean {
  return settings.silent === true || (settings.muteUntil ?? 0) > nowSeconds;
}

/** A mute described the way an agent can repeat it to the owner. */
function describeMute(settings: { silent?: boolean | undefined; muteUntil?: number | undefined }, nowSeconds: number) {
  const until = settings.muteUntil ?? 0;
  const muted = isMuted(settings, nowSeconds);
  return {
    muted,
    mutedForever: muted && (until >= MUTE_FOREVER || until === 0),
    mutedUntil: muted && until > nowSeconds && until < MUTE_FOREVER ? new Date(until * 1000).toISOString() : null,
  };
}

async function currentSettings(client: TelegramClient, peer: tl.TypeInputPeer) {
  return client.call({ _: 'account.getNotifySettings', peer: inputNotifyPeer(peer) });
}

async function getMuteState(args: any, policy: TelegramPolicy): Promise<ToolResult> {
  const chat = await resolveVisibleChat('mute_state', args?.chatId, policy);
  const outcome = await policy.runRead(
    { action: 'mute_state', target: chat.target, stopList: 'blocks' },
    async (client): Promise<ReadOutcome> => {
      const settings = await currentSettings(client, await client.resolvePeer(Number(chat.peerId)));
      const state = describeMute(settings, policy.nowSeconds());
      return {
        result: {
          content: [{
            type: 'text',
            text: untrustedReadPayload({ tool: 'chats_getMuteState', chatId: chat.peerId, ...state }, []),
          }],
        },
        detail: { muteUntil: state.muted ? (settings.muteUntil ?? MUTE_FOREVER) : 0 },
      };
    },
    (value) => value.detail,
  );
  return outcome.result;
}

async function setMute(
  action: 'chat_mute' | 'chat_unmute',
  args: any,
  policy: TelegramPolicy,
  overrides: MuteOverrides,
): Promise<ToolResult> {
  const muting = action === 'chat_mute';
  const duration = muting ? requireDuration(args?.duration) : null;
  const chat = await resolveVisibleChat(action, args?.chatId, policy);
  const now = policy.nowSeconds();
  const muteUntil = !muting
    ? 0
    : duration === 'forever'
      ? MUTE_FOREVER
      : now + DURATION_SECONDS[duration as keyof typeof DURATION_SECONDS];

  await policy.runSetting(
    { action, target: chat.target, detail: { muteUntil }, sleep: overrides.sleep },
    async (client) => {
      const peer = await client.resolvePeer(Number(chat.peerId));
      // Telegram replaces the notification settings of a chat as a whole, and a
      // field left out goes back to the default. So the ones the owner may have
      // set by hand — previews, story muting, the sound — are read and carried
      // over, and only the mute itself changes.
      const current = await currentSettings(client, peer);
      const settings: tl.RawInputPeerNotifySettings = { _: 'inputPeerNotifySettings', muteUntil };
      if (current.showPreviews !== undefined) settings.showPreviews = current.showPreviews;
      if (current.storiesMuted !== undefined) settings.storiesMuted = current.storiesMuted;
      if (current.storiesHideSender !== undefined) settings.storiesHideSender = current.storiesHideSender;
      if (current.otherSound !== undefined) settings.sound = current.otherSound;
      // Unmuting has to override a bare "silent" flag as well as the deadline.
      if (!muting) settings.silent = false;
      const accepted = await client.call({
        _: 'account.updateNotifySettings',
        peer: inputNotifyPeer(peer),
        settings,
      });
      if (accepted !== true) throw new Error('Telegram did not accept the notification settings');
    },
  );

  return {
    content: [{
      type: 'text',
      text: JSON.stringify({
        tool: muting ? 'chats_mute' : 'chats_unmute',
        ok: true,
        chatId: chat.peerId,
        ...(muting
          ? { mutedForever: muteUntil === MUTE_FOREVER, mutedUntil: muteUntil === MUTE_FOREVER ? null : new Date(muteUntil * 1000).toISOString() }
          : { muted: false }),
      }, null, 2),
    }],
  };
}
