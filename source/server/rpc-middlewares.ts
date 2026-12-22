import { networkMiddlewares, type RpcCallMiddleware } from '@mtcute/bun';

export type RpcFloodObserver = (errorCode: number, errorMessage: string) => void;

/**
 * Preserve mtcute's media throttle while ensuring every Telegram RPC outcome
 * is returned to our own durable delivery policy after exactly one call.
 */
export function hardenedRpcMiddlewares(onFloodWait?: RpcFloodObserver) {
  const observeFloodWait: RpcCallMiddleware = async (context, next) => {
    const result = await next(context);
    if (
      typeof result === 'object' &&
      result !== null &&
      '_' in result &&
      result._ === 'mt_rpc_error' &&
      'errorCode' in result &&
      result.errorCode === 420 &&
      'errorMessage' in result &&
      typeof result.errorMessage === 'string'
    ) {
      onFloodWait?.(result.errorCode, result.errorMessage);
    }
    return result;
  };
  return [observeFloodWait, ...networkMiddlewares.basic({
    floodWaiter: { maxWait: 0, maxRetries: 0, store: false },
    internalErrors: { maxRetries: 0, waitTime: 0 },
  })];
}

export function hardenedTelegramClientPolicy(onFloodWait?: RpcFloodObserver) {
  return {
    disableUpdates: true as const,
    network: { middlewares: hardenedRpcMiddlewares(onFloodWait) },
  };
}
