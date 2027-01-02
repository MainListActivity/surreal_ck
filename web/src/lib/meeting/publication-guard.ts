import type { Room } from "livekit-client";

export type MuteReason = "speechRevoked" | "speechExpired" | "speechUnconfirmed";

/** Independent of the renewal promise. A late reply cannot erase a missed deadline. */
export class PublicationDeadline {
  #timer?: ReturnType<typeof setTimeout>;
  #until?: number;
  #monotonic = 0;
  constructor(private readonly expired: () => void) {}

  clear() {
    clearTimeout(this.#timer);
    this.#until = undefined;
  }

  check(): boolean {
    if (this.#until === undefined) return false;
    if (Date.now() < this.#until && performance.now() < this.#monotonic) return true;
    this.clear();
    this.expired();
    return false;
  }

  arm(until: number): boolean {
    if (this.#until !== undefined && !this.check()) return false;
    this.clear();
    this.#until = until;
    const remaining = until - Date.now();
    this.#monotonic = performance.now() + remaining;
    if (!Number.isFinite(remaining)) {
      this.clear();
      this.expired();
      return false;
    }
    const tick = () => {
      if (this.check()) this.#timer = setTimeout(tick, Math.min(until - Date.now(), this.#monotonic - performance.now()));
    };
    tick();
    return this.#until !== undefined;
  }
}

/** Stop capture synchronously, including shared-tab sound. Signaling can be unavailable. */
export function silenceLocalAudio(current: Room) {
  const local = current.localParticipant;
  for (const publication of [...local.audioTrackPublications.values()]) {
    const track = publication.track;
    if (!track) continue;
    track.mediaStreamTrack.enabled = false;
    track.stop();
    void local.unpublishTrack(track).catch(() => undefined);
  }
}
