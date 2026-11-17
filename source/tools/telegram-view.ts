import type { Dialog, Message } from '@mtcute/bun';
import type { ChatTarget } from '../policy/types.js';
import {
  renderUntrustedDialog,
  renderUntrustedMessage,
  type UntrustedButton,
  type UntrustedDialogView,
  type UntrustedMessageView,
} from './untrusted.js';

/**
 * The one place that decides which fields of a Telegram object an agent gets
 * to see, and which of them were written by somebody else. Every read tool
 * renders through here, so "the wrapper covers message text, button captions
 * and sender names" (DESIGN §4.3) is a single fact about this file instead of a
 * habit spread across the tools.
 *
 * Message bodies are never copied anywhere else: the journal is fed the counts
 * these functions do not produce (DESIGN §9).
 */

function isoDate(value: unknown): string | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (typeof value === 'number' && Number.isFinite(value)) {
    // mtcute hands out a Date; a bare number can only come from a raw payload,
    // where Telegram counts seconds.
    return new Date(value < 1e12 ? value * 1000 : value).toISOString();
  }
  if (typeof value === 'string' && value.length > 0) return value;
  return null;
}

/** How the stop list addresses a dialog: by id and by username, never by title. */
export function dialogTarget(dialog: Dialog): ChatTarget {
  return {
    id: dialog.peer.id,
    username: dialog.peer.username ?? null,
    label: dialog.peer.displayName ?? null,
  };
}

/** Same, for a message that arrived from a search and names its own chat. */
export function messageChatTarget(message: Message): ChatTarget {
  const chat = (message as any).chat;
  return {
    id: chat?.id ?? null,
    username: chat?.username ?? null,
    label: chat?.displayName ?? null,
  };
}

/**
 * One inline button as both halves of the codebase need it: the reading side
 * shows its caption, the clicking side needs its callback payload.
 *
 * `index` is the flat, row-major position an agent addresses it by — the same
 * order the `row`/`column` attributes of `<telegram-button>` spell out.
 */
export interface InlineKeyboardButton {
  index: number;
  row: number;
  column: number;
  text: string;
  /** `callback`, `url`, `url_auth`, `web_view`, … — see `buttonKind`. */
  kind: string;
  /** Callback payload; only a callback button has one, and only it is clickable. */
  data: Uint8Array | null;
  /**
   * Where the button leads, for the kinds that say so in the schema —
   * `keyboardButtonUrl`, `keyboardButtonUrlAuth` and both mini-app buttons all
   * carry a plain `url` field. Nothing in this process follows it.
   */
  url: string | null;
}

/**
 * The TL discriminator as an agent should read it: `keyboardButtonUrlAuth`
 * becomes `url_auth`.
 *
 * Derived rather than looked up in a table, so a constructor Telegram adds
 * tomorrow names itself correctly instead of arriving as `unknown` — the
 * vocabulary of this attribute is Telegram's, and it is not ours to curate.
 */
function buttonKind(discriminator: unknown): string {
  if (typeof discriminator !== 'string' || !discriminator.startsWith('keyboardButton')) return 'unknown';
  const suffix = discriminator.slice('keyboardButton'.length);
  // Bare `keyboardButton` is the plain text button of a reply keyboard.
  if (suffix.length === 0) return 'text';
  return suffix.replace(/(?<=[a-z0-9])(?=[A-Z])/g, '_').toLowerCase();
}

export function inlineKeyboard(message: Message): InlineKeyboardButton[] {
  const markup = (message as any).markup;
  if (!markup || markup.type !== 'inline' || !Array.isArray(markup.buttons)) return [];
  const buttons: InlineKeyboardButton[] = [];
  markup.buttons.forEach((row: unknown, rowIndex: number) => {
    if (!Array.isArray(row)) return;
    row.forEach((button: any, columnIndex: number) => {
      if (typeof button?.text !== 'string') return;
      buttons.push({
        index: buttons.length,
        row: rowIndex,
        column: columnIndex,
        text: button.text,
        kind: buttonKind(button._),
        data: button.data instanceof Uint8Array ? button.data : null,
        url: typeof button.url === 'string' && button.url.length > 0 ? button.url : null,
      });
    });
  });
  return buttons;
}

function inlineButtons(message: Message): UntrustedButton[] {
  return inlineKeyboard(message).map(({ row, column, text, kind, url }) => ({ row, column, text, kind, url }));
}

export function messageView(message: Message, fallbackChat?: ChatTarget): UntrustedMessageView {
  const chat = (message as any).chat;
  const sender = (message as any).sender;
  return {
    id: message.id,
    date: isoDate(message.date),
    chatId: chat?.id ?? fallbackChat?.id ?? null,
    chatLabel: chat?.displayName ?? chat?.username ?? fallbackChat?.label ?? null,
    senderId: sender?.id ?? null,
    senderLabel: sender?.displayName ?? sender?.username ?? null,
    outgoing: message.isOutgoing === true,
    text: message.text,
    mediaType: (message as any).media?.type ?? null,
    buttons: inlineButtons(message),
  };
}

export function messageBlock(message: Message, fallbackChat?: ChatTarget): string {
  return renderUntrustedMessage(messageView(message, fallbackChat));
}

function dialogView(dialog: Dialog): UntrustedDialogView {
  return {
    id: dialog.peer.id,
    name: dialog.peer.displayName || `Chat ${dialog.peer.id}`,
    username: dialog.peer.username ?? null,
    type: dialog.peer.type,
    unreadCount: dialog.unreadCount ?? null,
    isPinned: dialog.isPinned === true,
    isMuted: dialog.isMuted === true,
  };
}

/** A dialog plus its last message, which is what a listing shows. */
export function dialogBlock(dialog: Dialog, about: string | null = null): string {
  const last = dialog.lastMessage;
  const children = last ? [messageBlock(last, dialogTarget(dialog))] : [];
  return renderUntrustedDialog({ ...dialogView(dialog), about }, children);
}

/** A dialog plus an explicit slice of its history. */
export function dialogWithMessages(dialog: Dialog, messages: readonly Message[]): string {
  const target = dialogTarget(dialog);
  return renderUntrustedDialog(
    dialogView(dialog),
    messages.map((message) => messageBlock(message, target)),
  );
}
