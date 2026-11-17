import { MtPeerNotFoundError, tl } from '@mtcute/bun';

/**
 * What a phone-number check may answer, and why there are only two values.
 *
 * `not_found_or_hidden` is one status on purpose. Telegram has a privacy
 * setting — "who can find me by my phone number" — and when it excludes us,
 * `contacts.resolvePhone` answers `PHONE_NOT_OCCUPIED`: exactly what it answers
 * for a number nobody ever registered. The response carries nothing that tells
 * the two apart, and mtcute collapses both into the same `MtPeerNotFoundError`.
 *
 * So the honest answer is one status that does not claim absence. Reporting
 * "this person has no Telegram" would be wrong precisely for the people who
 * guarded their number, and a caller deciding whether to reach out would drop
 * every one of them on the strength of an answer this API never gave.
 */
export type PhoneLookupStatus = 'found' | 'not_found_or_hidden';

/**
 * True when Telegram declined to hand over an account for this number. It
 * covers `PHONE_NOT_OCCUPIED` in both the shapes it can arrive in — mtcute's
 * translated error, and the raw RPC error — and the rarer case of a peer
 * resolved without an access hash, which is equally unusable to us.
 */
export function isPhoneUnresolvable(error: unknown): boolean {
  if (error instanceof MtPeerNotFoundError) return true;
  return tl.RpcError.is(error, 'PHONE_NOT_OCCUPIED');
}

// E.164: fifteen digits at most, and nothing shorter than a five-digit national
// number is a number anybody can be reached at.
const MIN_PHONE_DIGITS = 5;
const MAX_PHONE_DIGITS = 15;
/**
 * Separators a human or a spreadsheet puts in a number: brackets, the plus, the
 * ASCII hyphen, and the typographic dashes a copied cell tends to carry.
 */
const PHONE_SEPARATORS = /[\s()+.\-‐-―−]/g;

/**
 * Turns "+7 (999) 123-45-67" into the digits Telegram wants. Rejecting a
 * malformed argument here, before the reservation, is deliberate: nothing was
 * asked of Telegram, so nothing of the day's budget may be spent on it.
 */
export function normalizePhoneNumber(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new Error('phone must be a string of digits, optionally with +, spaces, brackets or dashes');
  }
  const digits = raw.replace(PHONE_SEPARATORS, '');
  if (!/^\d+$/.test(digits) || digits.length < MIN_PHONE_DIGITS || digits.length > MAX_PHONE_DIGITS) {
    throw new Error(
      `phone must contain ${MIN_PHONE_DIGITS}-${MAX_PHONE_DIGITS} digits in international form, for example "+79991234567"`,
    );
  }
  return digits;
}
