import { DefaultReconnectPolicy, type ReconnectPolicy } from "livekit-client";

/** Only abandon the old transport after sustained browser-confirmed loss.
 * Signal-only interruptions (including origin handover) retain the SDK policy.
 */
export function sfuReconnectPolicy(
  rebuild: () => void,
  offline = () => navigator.onLine === false,
  standard: ReconnectPolicy = new DefaultReconnectPolicy(),
): ReconnectPolicy {
  let rebuilding = false;
  return {
    nextRetryDelayInMs(context) {
      const { retryCount, elapsedMs } = context;
      if (retryCount === 0) rebuilding = false;
      if (!rebuilding && retryCount >= 2 && elapsedMs >= 18_000 && offline()) {
        rebuilding = true;
        rebuild();
      }
      if (!rebuilding) return standard.nextRetryDelayInMs(context);
      // Keep attempts serialized by LiveKit. Bound the remaining retry tail
      // even when its WebSocket error changed RECONNECTING to DISCONNECTED.
      if (elapsedMs >= 48_000 || retryCount >= 17) return null;
      return 2500 + Math.floor(Math.random() * 501);
    },
  };
}
