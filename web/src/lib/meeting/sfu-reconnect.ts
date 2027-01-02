import { DefaultReconnectPolicy, type ReconnectPolicy, type Room } from "livekit-client";

export function mediaLost(states: RTCIceConnectionState[]): boolean {
  return states.some(s => s === "disconnected" || s === "failed")
    && states.every(s => s === "disconnected" || s === "failed" || s === "closed" || s === "new");
}

// LiveKit 2.15.6 can still be waiting for a WebSocket close or a retry timer.
// Measure continuous browser offline time independently of its retry clock.
export function retireLostMedia(room: Room): boolean {
  const engine = room.engine;
  const manager = engine?.pcManager;
  if (!manager || engine.isClosed || !mediaLost([
    manager.publisher.getICEConnectionState(), manager.subscriber.getICEConnectionState(),
  ])) return false;
  // Leave the Room, local tracks and retry serialization owned by the SDK.
  engine.fullReconnectOnNext = true;
  void manager.close().catch(() => { /* SDK retries cleanup on full reconnect. */ });
  return true;
}

export function sfuReconnectPolicy(
  rebuilding: () => boolean,
  standard: ReconnectPolicy = new DefaultReconnectPolicy(),
): ReconnectPolicy {
  return {
    nextRetryDelayInMs(context) {
      if (!rebuilding()) return standard.nextRetryDelayInMs(context);
      if (context.elapsedMs >= 48_000 || context.retryCount >= 17) return null;
      return 2500 + Math.floor(Math.random() * 501);
    },
  };
}
