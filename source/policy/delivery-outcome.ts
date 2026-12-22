import { tl } from '@mtcute/bun';

/**
 * How an outbound Telegram request is allowed to end. Every
 * sending tool classifies its failures here, so "definitive" and
 * "ambiguous" mean exactly one thing in this runtime (DESIGN §5.3).
 */

/** Errors that say the message certainly did not arrive. Anything else is unknown. */
const DEFINITIVE_DELIVERY_ERRORS = new Set([
  'PEER_ID_INVALID',
  'USER_IS_BLOCKED',
  'USER_IS_BOT',
  'USER_PRIVACY_RESTRICTED',
  'INPUT_USER_DEACTIVATED',
  'CHAT_WRITE_FORBIDDEN',
  'MESSAGE_TOO_LONG',
  'YOU_BLOCKED_USER',
  'USER_BANNED_IN_CHANNEL',
  // Telegram looked at the attachment and refused it.
  'FILE_PARTS_INVALID',
  'IMAGE_PROCESS_FAILED',
  'MEDIA_CAPTION_TOO_LONG',
  'MEDIA_EMPTY',
  'MEDIA_INVALID',
  'PHOTO_EXT_INVALID',
  'PHOTO_INVALID',
  'PHOTO_INVALID_DIMENSIONS',
  'PHOTO_SAVE_FILE_INVALID',
  'VOICE_MESSAGES_FORBIDDEN',
]);
/** CHAT_SEND_VOICES_FORBIDDEN and its siblings, FILE_PART_3_MISSING. */
const DEFINITIVE_DELIVERY_PATTERN = /^(?:CHAT_SEND_[A-Z]+_FORBIDDEN|FILE_PART_\S+_MISSING)$/;

export function isDefinitiveDeliveryFailure(error: unknown): boolean {
  return tl.RpcError.is(error) && (DEFINITIVE_DELIVERY_ERRORS.has(error.text) || DEFINITIVE_DELIVERY_PATTERN.test(error.text));
}

/**
 * Errors that say a button press reached the bot and went unanswered, rather
 * than that it failed.
 *
 * `BOT_RESPONSE_TIMEOUT` is Telegram's own wording for exactly that: it took
 * the callback, handed it to the bot, and the bot did not answer synchronously.
 * A bare `TIMEOUT` is the same situation seen from our side — mtcute cancels
 * the RPC on its own deadline and reports it with that text — and cancelling
 * the answer does not un-press the button.
 *
 * Neither means the press can be repeated: the first one happened, so a second
 * would act twice. They mean the confirmation is missing, and the bot's real
 * reply is going to arrive as an ordinary message.
 */
const UNANSWERED_CALLBACK_ERRORS = new Set(['BOT_RESPONSE_TIMEOUT', 'TIMEOUT']);

export function isUnansweredCallback(error: unknown): boolean {
  return tl.RpcError.is(error) && UNANSWERED_CALLBACK_ERRORS.has(error.text);
}

export function publicError(error: unknown): string {
  if (error instanceof Error) return error.message.slice(0, 500);
  return String(error).slice(0, 500);
}

/**
 * Bounds one Telegram request. The timeout rejects with a message that says the
 * outcome is unknown, because that is precisely what a timeout means here: the
 * request may well have been delivered.
 */
export function withTimeout<T>(promise: Promise<T>, milliseconds: number, onTimeout: () => void): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      onTimeout();
      reject(new Error(`Telegram delivery did not finish within ${milliseconds} ms; outcome is unknown`));
    }, milliseconds);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

export const SEND_TIMEOUT_MS = 60_000;
