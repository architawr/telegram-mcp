import { tl } from '@mtcute/bun';

const MAX_FLOOD_WAIT_SECONDS = 31_536_000;
const UNKNOWN_FLOOD_WAIT_SECONDS = 3600;

export function floodWaitSeconds(error: unknown): number | null {
  if (!tl.RpcError.is(error) || error.code !== tl.RpcError.FLOOD) return null;
  const reportedSeconds = 'seconds' in error ? Number(error.seconds) : Number.NaN;
  if (!Number.isSafeInteger(reportedSeconds)) return UNKNOWN_FLOOD_WAIT_SECONDS;
  return Math.max(1, Math.min(reportedSeconds, MAX_FLOOD_WAIT_SECONDS));
}

export function floodWaitDeadline(error: unknown, now = Date.now()): number | null {
  const seconds = floodWaitSeconds(error);
  return seconds === null ? null : now + seconds * 1000 + 1000;
}

export function rawFloodWaitDeadline(
  errorCode: number,
  errorMessage: string,
  now = Date.now(),
): number | null {
  if (errorCode !== tl.RpcError.FLOOD) return null;
  const match = errorMessage.match(/_(\d+)$/);
  const reportedSeconds = match ? Number(match[1]) : Number.NaN;
  const seconds = Number.isSafeInteger(reportedSeconds)
    ? Math.max(1, Math.min(reportedSeconds, MAX_FLOOD_WAIT_SECONDS))
    : UNKNOWN_FLOOD_WAIT_SECONDS;
  return now + seconds * 1000 + 1000;
}
