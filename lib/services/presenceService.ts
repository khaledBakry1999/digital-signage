/**
 * Presence Service
 *
 * Single source of truth for "how many people are in front of camera X right now".
 *
 * The camera runtime (screenshotService / cameraScreenshotService) is the publisher.
 * The screen page (`/screens/[id]`) is the subscriber and uses it to decide whether a
 * stored AI detection is still worth playing.
 *
 * Transport: BroadcastChannel (cross-tab, same browser/origin) + an in-window fan-out
 * so publisher and subscriber also work inside the same tab.
 *
 * IMPORTANT: presence is only trusted while it is FRESH. The publisher sends a heartbeat
 * every HEARTBEAT_MS; if nothing arrives for STALE_AFTER_MS (camera tab closed, camera on
 * another device, browser without BroadcastChannel) presence becomes `unknown` and the
 * consumer must fall back to its own time-based rules instead of assuming "nobody there".
 */

export interface PresenceState {
  cameraId: number;
  count: number;
  at: number;
}

const CHANNEL_NAME = "camera-presence-channel";
const HEARTBEAT_MS = 2000;
const STALE_AFTER_MS = 8000;

class PresenceService {
  private channel: BroadcastChannel | null = null;
  private latest: Map<number, PresenceState> = new Map();
  private listeners: Map<number, Set<(state: PresenceState) => void>> = new Map();
  private heartbeats: Map<number, ReturnType<typeof setInterval>> = new Map();
  private publishedCounts: Map<number, number> = new Map();

  constructor() {
    if (typeof window === "undefined") return;

    try {
      this.channel = new BroadcastChannel(CHANNEL_NAME);
      this.channel.onmessage = (event: MessageEvent<PresenceState>) => {
        this.ingest(event.data);
      };
    } catch {
      // BroadcastChannel unsupported: same-tab fan-out still works.
      this.channel = null;
    }
  }

  private ingest(state: PresenceState | null | undefined): void {
    if (!state || !Number.isFinite(state.cameraId)) return;

    const previous = this.latest.get(state.cameraId);
    // Never let an out-of-order message overwrite a newer one.
    if (previous && previous.at > state.at) return;

    this.latest.set(state.cameraId, state);

    const listeners = this.listeners.get(state.cameraId);
    if (!listeners) return;

    listeners.forEach((listener) => {
      try {
        listener(state);
      } catch {
        // A broken listener must not stop the others.
      }
    });
  }

  /** Publish the current person count for a camera (publisher side). */
  publish(cameraId: number, count: number): void {
    if (!Number.isFinite(cameraId) || cameraId <= 0) return;

    const state: PresenceState = {
      cameraId: Number(cameraId),
      count: Math.max(0, count),
      at: Date.now(),
    };

    this.publishedCounts.set(state.cameraId, state.count);
    this.ingest(state);

    try {
      this.channel?.postMessage(state);
    } catch {
      // ignore transport errors
    }
  }

  /**
   * Keep publishing the last known count so subscribers can tell
   * "camera says 0" apart from "camera is gone".
   */
  startHeartbeat(cameraId: number): void {
    if (typeof window === "undefined") return;
    if (!Number.isFinite(cameraId) || cameraId <= 0) return;
    if (this.heartbeats.has(cameraId)) return;

    const interval = setInterval(() => {
      this.publish(cameraId, this.publishedCounts.get(cameraId) ?? 0);
    }, HEARTBEAT_MS);

    this.heartbeats.set(cameraId, interval);
  }

  stopHeartbeat(cameraId: number): void {
    const interval = this.heartbeats.get(cameraId);
    if (interval) {
      clearInterval(interval);
      this.heartbeats.delete(cameraId);
    }
    this.publishedCounts.delete(cameraId);
  }

  subscribe(cameraId: number, callback: (state: PresenceState) => void): () => void {
    if (!this.listeners.has(cameraId)) {
      this.listeners.set(cameraId, new Set());
    }
    this.listeners.get(cameraId)!.add(callback);

    return () => {
      const listeners = this.listeners.get(cameraId);
      if (!listeners) return;
      listeners.delete(callback);
      if (listeners.size === 0) {
        this.listeners.delete(cameraId);
      }
    };
  }

  getPresence(cameraId: number): PresenceState | null {
    const state = this.latest.get(cameraId);
    if (!state) return null;
    return Date.now() - state.at <= STALE_AFTER_MS ? state : null;
  }

  /**
   * `true`  → camera reports people in front of it.
   * `false` → camera reports an empty frame.
   * `null`  → unknown (no fresh presence data); caller must not treat this as "empty".
   */
  hasPeople(cameraId: number): boolean | null {
    const state = this.getPresence(cameraId);
    if (!state) return null;
    return state.count > 0;
  }
}

export const presenceService = new PresenceService();
export const PRESENCE_STALE_AFTER_MS = STALE_AFTER_MS;
