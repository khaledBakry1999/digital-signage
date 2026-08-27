"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useParams } from "next/navigation";
import ScreenPlayer from "@/components/ScreenPlayer";
import { screenApi } from "@/lib/api/screen.api";
import { useScreenSignalR } from "@/lib/hooks/useScreenSignalR";
import { screenSyncService } from "@/lib/services/screenSyncService";
import { presenceService } from "@/lib/services/presenceService";
import type { MediaAsset, MediaType } from "@/lib/types/mediaAsset";

type ScreenState = "DETECTING" | "PLAYING";

type PendingMediaUpdate = {
  mediaAssetId: number;
  source: "signalr";
  selectedSlot?: string;
  /** Wall-clock time the detection arrived; used to expire stale detections. */
  receivedAt: number;
};

/**
 * Slots that represent a real audience. Anything else ("Default", "Unknown", "Mixed")
 * means the AI did not identify a target audience and must NEVER be stored as a
 * pending detection - it is a request to go back to the default ad, not a targeted ad.
 */
const TARGETED_SLOTS = new Set(["Men", "Women", "BoysKids", "GirlsKids"]);

/**
 * A stored detection older than this is considered stale and is discarded at ad end.
 * This is the device-independent safety net for the case where presence data is not
 * available (camera running on another device / browser without BroadcastChannel):
 * if the AI stopped reporting, nobody is in front of the camera anymore.
 */
const DETECTION_TTL_MS = 8000;

/** Two playback errors inside this window mean the media is genuinely broken. */
const PLAYBACK_ERROR_WINDOW_MS = 5000;

const isTargetedSlot = (slot?: string) => Boolean(slot && TARGETED_SLOTS.has(slot));

const isVideoMediaAsset = (asset?: MediaAsset | null) => {
  if (!asset) return false;
  if (asset.type) {
    return asset.type.toLowerCase().includes("video");
  }
  if (asset.url) {
    return /\.(mp4|webm|ogg)$/i.test(asset.url);
  }
  return false;
};

// Helper to infer media type from URL
const inferMediaTypeFromUrl = (url: string): 'Image' | 'Video' => {
  if (!url) return 'Video';
  const lower = url.toLowerCase();
  if (/\.(mp4|webm|ogg)$/i.test(lower)) return 'Video';
  return 'Image';
};

// Helper to create MediaAsset from screen current media data
const createMediaAssetFromSlot = (
  mediaAssetId: number,
  url: string,
  duration: number | null | undefined,
  name?: string,
  type?: string,
  isFallback?: boolean
): MediaAsset => {
  const mediaType: MediaType = (type === 'Image' || type === 'Video') ? type as MediaType : inferMediaTypeFromUrl(url);
  return {
    id: mediaAssetId,
    url: url,
    name: name ?? `Media ${mediaAssetId}`,
    type: mediaType,
    durationSeconds: duration ?? (mediaType === 'Image' ? 10 : 0),
    clientId: 0,
    createdAtUtc: new Date().toISOString(),
    isFallback: isFallback ?? false,
    fileSizeMb: 0,
    resolution: '1920x1080',
    description: '',
  };
};

export default function ScreenPage() {
  const params = useParams();
  const screenId = Number(params.id);

  // State management
  const [advertisement, setAdvertisement] = useState<MediaAsset | null>(null);
  const [fallbackAd, setFallbackAd] = useState<MediaAsset | null>(null);
  const [loading, setLoading] = useState(true);
  const [signalRConnected, setSignalRConnected] = useState(false);
  const [isPlayingTargetedAd, setIsPlayingTargetedAd] = useState(false);

  // State machine
  const [screenState, setScreenState] = useState<ScreenState>("DETECTING");
  const [playerNonce, setPlayerNonce] = useState(0);

  // Refs
  const containerRef = useRef<HTMLDivElement>(null);
  const fallbackTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const screenStateRef = useRef<ScreenState>("DETECTING");
  const tabInstanceIdRef = useRef<string>("");

  /**
   * PLAYBACK LOCK
   * True from the moment a targeted (Men/Women/BoysKids/GirlsKids) ad starts until it
   * ends naturally. While it is true nothing may replace the ad with the default one -
   * not a SignalR refresh, not a "nobody in front of the camera" event, not a re-render.
   * The lock is released only in handleAdEnded (or by an unrecoverable playback error).
   */
  const isTargetedAdRef = useRef(false);
  /** Mirrors of state for use inside stable (identity-frozen) callbacks. */
  const advertisementRef = useRef<MediaAsset | null>(null);
  const fallbackAdRef = useRef<MediaAsset | null>(null);
  /** A refresh that arrived while the lock was held; applied when the ad ends. */
  const pendingRefreshRef = useRef(false);
  /** Camera bound to this screen - the presence feed we listen to. */
  const cameraIdRef = useRef<number | null>(null);
  const playbackErrorRef = useRef<{ adId: number | null; at: number }>({ adId: null, at: 0 });
  /**
   * Generation counter for in-flight getCurrentMedia calls. Only the newest request may
   * touch the player; late responses from superseded requests are dropped.
   */
  const mediaRequestIdRef = useRef(0);

  if (!tabInstanceIdRef.current) {
    const unique = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `screen-tab-${screenId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    tabInstanceIdRef.current = unique;
  }
  const latestDetectionRef = useRef<PendingMediaUpdate | null>(null);

  useEffect(() => {
    screenStateRef.current = screenState;
  }, [screenState]);

  useEffect(() => {
    advertisementRef.current = advertisement;
  }, [advertisement]);

  useEffect(() => {
    fallbackAdRef.current = fallbackAd;
  }, [fallbackAd]);

  /** The single guard every "go back to the default ad" path has to pass through. */
  const isTargetedAdLocked = useCallback(() => {
    return isTargetedAdRef.current && screenStateRef.current === "PLAYING";
  }, []);

  // Load initial fallback ad using new API
  const loadFallbackAd = useCallback(async (options?: { force?: boolean }) => {
    console.log('📡 loadFallbackAd CALLED:', {
      screenState: screenStateRef.current,
      isTargetedAd: isTargetedAdRef.current,
      force: options?.force === true,
      stackTrace: new Error().stack?.split('\n')[1]?.trim()
    });

    // LOCK: a targeted ad owns the screen until it finishes. Remember that a refresh is
    // due and replay it at ad end instead of cutting the ad short.
    if (!options?.force && isTargetedAdLocked()) {
      pendingRefreshRef.current = true;
      console.log('🔒 FALLBACK BLOCKED: targeted ad is playing, refresh deferred to ad end');
      return;
    }

    const requestId = ++mediaRequestIdRef.current;

    try {
      console.log('📡 LOADING FALLBACK AD FROM NEW API...');
      const currentMedia = await screenApi.getCurrentMedia(screenId);

      if (requestId !== mediaRequestIdRef.current) {
        console.log('⏭️ FALLBACK RESPONSE DISCARDED: superseded by a newer request');
        return;
      }

      console.log('📊 NEW API RESPONSE:', {
        screenId: currentMedia.screenId,
        currentCampaignId: currentMedia.currentCampaignId,
        currentDefaultMediaAssetId: currentMedia.currentDefaultMediaAssetId,
        currentDefaultMediaUrl: currentMedia.currentDefaultMediaUrl,
        currentDefaultMediaDuration: currentMedia.currentDefaultMediaDuration,
        currentMenMediaAssetId: currentMedia.currentMenMediaAssetId,
        currentMenMediaDuration: currentMedia.currentMenMediaDuration,
        currentWomenMediaAssetId: currentMedia.currentWomenMediaAssetId,
        currentWomenMediaDuration: currentMedia.currentWomenMediaDuration,
        currentBoysKidsMediaAssetId: currentMedia.currentBoysKidsMediaAssetId,
        currentBoysKidsMediaDuration: currentMedia.currentBoysKidsMediaDuration,
        currentGirlsKidsMediaAssetId: currentMedia.currentGirlsKidsMediaAssetId,
        currentGirlsKidsMediaDuration: currentMedia.currentGirlsKidsMediaDuration,
      });

      // The new API already determines the correct fallback ad
      let fallbackAd: MediaAsset | null = null;

      if (currentMedia.currentDefaultMediaAssetId && currentMedia.currentDefaultMediaUrl) {
        fallbackAd = createMediaAssetFromSlot(
          currentMedia.currentDefaultMediaAssetId,
          currentMedia.currentDefaultMediaUrl,
          currentMedia.currentDefaultMediaDuration ?? null,
          currentMedia.currentDefaultMediaAssetName,
          currentMedia.currentDefaultMediaAssetType,
          true // isFallback: true for default media
        );

        console.log('✅ CREATED FALLBACK AD:', {
          id: fallbackAd.id,
          name: fallbackAd.name,
          type: fallbackAd.type,
          url: fallbackAd.url,
          durationSeconds: fallbackAd.durationSeconds,
        });
      } else {
        console.warn('⚠️ NO FALLBACK AD AVAILABLE - currentDefaultMediaAssetId or currentDefaultMediaUrl is missing');
      }

      // Cache the default ad regardless - it is the recovery target for playback errors.
      fallbackAdRef.current = fallbackAd;
      setFallbackAd(fallbackAd);

      // RE-CHECK THE LOCK AFTER THE AWAIT.
      // A detection can arrive while getCurrentMedia is in flight and start a targeted
      // ad; without this check the resolved fallback would wipe it out a second or two
      // after it started - which is exactly the "switches back after 2s" symptom.
      if (isTargetedAdRef.current) {
        pendingRefreshRef.current = true;
        console.log('🔒 FALLBACK DISCARDED: a targeted ad started while loading, deferred to ad end');
        return;
      }

      // Showing the default ad always means the lock is released.
      isTargetedAdRef.current = false;
      setIsPlayingTargetedAd(false);
      pendingRefreshRef.current = false;

      advertisementRef.current = fallbackAd;
      setAdvertisement(fallbackAd);
    } catch (err) {
      console.error('❌ ERROR LOADING FALLBACK AD:', err);
      if (requestId !== mediaRequestIdRef.current || isTargetedAdRef.current) return;
      fallbackAdRef.current = null;
      setFallbackAd(null);
      advertisementRef.current = null;
      setAdvertisement(null);
    } finally {
      setLoading(false);
    }
  }, [screenId, isTargetedAdLocked]);



  const updateScreenState = useCallback((state: ScreenState) => {
    screenStateRef.current = state;
    setScreenState(state);
  }, []);

  const playMediaAsset = useCallback(async (mediaAssetId: number, source: PendingMediaUpdate["source"], selectedSlot?: string) => {
    let targetAd: MediaAsset | null = null;

    console.log('🎬 PLAY MEDIA ASSET CALLED:', {
      mediaAssetId,
      source,
      selectedSlot,
    });

    const requestId = ++mediaRequestIdRef.current;

    if (source === "signalr") {
      // For AI detections, use the new API to get the correct media with correct duration
      console.log('📡 FETCHING CURRENT MEDIA FROM NEW API FOR DETECTION...');
      const currentMedia = await screenApi.getCurrentMedia(screenId);

      if (requestId !== mediaRequestIdRef.current) {
        console.log('⏭️ DETECTION RESPONSE DISCARDED: superseded by a newer request');
        return false;
      }

      console.log('📊 NEW API RESPONSE FOR DETECTION:', {
        currentMediaAssetId: currentMedia.currentMediaAssetId,
        currentMediaUrl: currentMedia.url,
        currentMediaDuration: currentMedia.currentMediaAssetDuration,
        selectedSlot,
      });

      // Get the correct media based on selectedSlot
      let url: string | undefined;
      let duration: number | null | undefined;
      let assetId: number | undefined;
      let name: string | undefined;
      let type: string | undefined;

      switch (selectedSlot) {
        case 'Men':
          url = currentMedia.currentMenMediaUrl;
          duration = currentMedia.currentMenMediaDuration;
          assetId = currentMedia.currentMenMediaAssetId;
          name = currentMedia.currentMenMediaAssetName;
          type = currentMedia.currentMenMediaAssetType;
          break;
        case 'Women':
          url = currentMedia.currentWomenMediaUrl;
          duration = currentMedia.currentWomenMediaDuration;
          assetId = currentMedia.currentWomenMediaAssetId;
          name = currentMedia.currentWomenMediaAssetName;
          type = currentMedia.currentWomenMediaAssetType;
          break;
        case 'BoysKids':
          url = currentMedia.currentBoysKidsMediaUrl;
          duration = currentMedia.currentBoysKidsMediaDuration;
          assetId = currentMedia.currentBoysKidsMediaAssetId;
          name = currentMedia.currentBoysKidsMediaAssetName;
          type = currentMedia.currentBoysKidsMediaAssetType;
          break;
        case 'GirlsKids':
          url = currentMedia.currentGirlsKidsMediaUrl;
          duration = currentMedia.currentGirlsKidsMediaDuration;
          assetId = currentMedia.currentGirlsKidsMediaAssetId;
          name = currentMedia.currentGirlsKidsMediaAssetName;
          type = currentMedia.currentGirlsKidsMediaAssetType;
          break;
        default:
          url = currentMedia.currentDefaultMediaUrl;
          duration = currentMedia.currentDefaultMediaDuration;
          assetId = currentMedia.currentDefaultMediaAssetId;
          name = currentMedia.currentDefaultMediaAssetName;
          type = currentMedia.currentDefaultMediaAssetType;
      }

      if (url && assetId) {
        targetAd = createMediaAssetFromSlot(assetId, url, duration ?? null, name, type, false); // isFallback: false for targeted ads
        console.log('✅ CREATED TARGET AD FROM NEW API:', {
          id: targetAd.id,
          name: targetAd.name,
          type: targetAd.type,
          url: targetAd.url,
          durationSeconds: targetAd.durationSeconds,
          selectedSlot,
        });
      } else {
        console.error('❌ NO MEDIA FOUND FOR SLOT:', selectedSlot);
        return false;
      }
    } else {
      // For fallback ads, this shouldn't be called with the new API approach
      console.error('playMediaAsset called with non-signalr source, which is unexpected');
      return false;
    }

    if (!targetAd) {
      console.error('Failed to load media asset:', mediaAssetId);
      return false;
    }

    console.log('🎬 PLAYING AD:', {
      mediaAssetId,
      mediaName: targetAd?.name,
      mediaType: targetAd?.type,
      source: source,
      selectedSlot: selectedSlot,
      duration: targetAd?.type?.toLowerCase() === 'image' ? `${targetAd?.durationSeconds}s` : 'video (no duration limit)',
      isTargeted: source === "signalr"
    });

    const targeted = isTargetedSlot(selectedSlot);

    advertisementRef.current = targetAd;
    setAdvertisement(targetAd);
    updateScreenState("PLAYING");

    // ACQUIRE LOCK: from here on nothing may swap in the default ad until this ad ends.
    isTargetedAdRef.current = targeted;
    setIsPlayingTargetedAd(targeted);
    playbackErrorRef.current = { adId: null, at: 0 };

    if (fallbackTimeoutRef.current) {
      clearTimeout(fallbackTimeoutRef.current);
      fallbackTimeoutRef.current = null;
    }

    return true;
  }, [updateScreenState, screenId]);

  /**
   * A stored detection may only be played if it still reflects reality:
   *  1. it must be a real audience slot,
   *  2. live presence decides when it is available (people there -> valid, empty -> dropped),
   *  3. when presence is unknown, the detection's age (DETECTION_TTL_MS) decides.
   */
  const isDetectionStillValid = useCallback((detection: PendingMediaUpdate) => {
    if (!isTargetedSlot(detection.selectedSlot)) {
      console.log('🚫 DETECTION REJECTED: not a targeted slot', detection.selectedSlot);
      return false;
    }

    const cameraId = cameraIdRef.current;
    const hasPeople = cameraId ? presenceService.hasPeople(cameraId) : null;

    // Live presence outranks age: the camera only re-runs the AI when the person count
    // CHANGES, so a detection can be old while the same people are still standing there.
    if (hasPeople === false) {
      console.log('🚫 DETECTION REJECTED: camera reports 0 people in front of the screen');
      return false;
    }

    if (hasPeople === true) {
      console.log('✅ DETECTION ACCEPTED: camera still reports people in front of the screen');
      return true;
    }

    // Presence unknown (camera on another device / no BroadcastChannel): fall back to age.
    // If the AI has gone quiet for this long, assume the audience is gone.
    const age = Date.now() - detection.receivedAt;
    if (age > DETECTION_TTL_MS) {
      console.log(`🚫 DETECTION REJECTED: presence unknown and detection is stale (${age}ms > ${DETECTION_TTL_MS}ms)`);
      return false;
    }

    console.log('ℹ️ PRESENCE UNKNOWN: accepting detection based on TTL');
    return true;
  }, []);

  const playLatestDetectionIfPossible = useCallback(async () => {
    const detection = latestDetectionRef.current;
    if (!detection) return false;

    // Consume it either way: a detection is used once, never queued.
    latestDetectionRef.current = null;

    if (!isDetectionStillValid(detection)) return false;

    return (await playMediaAsset(detection.mediaAssetId, detection.source, detection.selectedSlot)) === true;
  }, [playMediaAsset, isDetectionStillValid]);

  // Initial load - run only once on mount
  useEffect(() => {
    loadFallbackAd({ force: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /**
   * PRESENCE
   * Bind this screen to its camera and follow the live person count.
   * The count NEVER interrupts the ad on screen (that is the lock's job) - it only
   * decides whether a stored detection survives until the ad ends.
   */
  useEffect(() => {
    if (!screenId || !Number.isFinite(screenId)) return;

    let cancelled = false;
    let unsubscribe: (() => void) | null = null;

    screenApi.getById(screenId)
      .then((screen) => {
        if (cancelled) return;

        const cameraId = Number(screen?.cameraId);
        if (!Number.isFinite(cameraId) || cameraId <= 0) {
          console.log('ℹ️ NO CAMERA BOUND TO SCREEN: detections expire by TTL only');
          return;
        }

        cameraIdRef.current = cameraId;
        console.log('👁️ PRESENCE SUBSCRIBED:', { screenId, cameraId });

        unsubscribe = presenceService.subscribe(cameraId, (state) => {
          if (state.count > 0) return;

          if (latestDetectionRef.current) {
            console.log('🧹 PRESENCE 0: dropping stored detection', latestDetectionRef.current);
            latestDetectionRef.current = null;
          }
        });
      })
      .catch(() => {
        // Screen metadata is optional here: without it we simply rely on the TTL.
      });

    return () => {
      cancelled = true;
      unsubscribe?.();
      cameraIdRef.current = null;
    };
  }, [screenId]);

  /**
   * Let the camera runtime throttle its AI calls while an ad is playing.
   * (screenshotService reads `screen_state_<cameraId>` from sessionStorage.)
   */
  useEffect(() => {
    if (typeof window === "undefined") return;
    const cameraId = cameraIdRef.current;
    if (!cameraId) return;

    try {
      window.sessionStorage.setItem(`screen_state_${cameraId}`, screenState);
    } catch {
      // sessionStorage may be unavailable; throttling is a nice-to-have.
    }
  }, [screenState]);

  const handleSignalRMediaUpdated = useCallback(async (event: { currentMediaAssetId: number; selectedSlot: string; usedFallback?: boolean }) => {
    const gender = event.selectedSlot;
    console.log('🤖 AI DETECTION RECEIVED:', {
      currentMediaAssetId: event.currentMediaAssetId,
      selectedSlot: event.selectedSlot,
      usedFallback: event.usedFallback,
      screenState: screenStateRef.current,
      isTargetedAd: isTargetedAdRef.current
    });
    console.log(`👤 GENDER DETECTED: ${gender}`);

    // No media asset, backend fell back, or no real audience identified:
    // this is NOT a targeted detection. Drop whatever we were holding so the screen
    // does not resurrect an audience that is no longer in front of it.
    if (!event.currentMediaAssetId || event.usedFallback === true || !isTargetedSlot(event.selectedSlot)) {
      console.log('⏳ CLEARED: no targeted audience in this event, clearing stored detection');
      latestDetectionRef.current = null;
      return;
    }

    const detection: PendingMediaUpdate = {
      mediaAssetId: event.currentMediaAssetId,
      source: "signalr",
      selectedSlot: event.selectedSlot,
      receivedAt: Date.now(),
    };

    // Only the default ad may be interrupted mid-play. A targeted ad is locked.
    const canInterruptNow =
      !isTargetedAdRef.current &&
      (screenStateRef.current === "DETECTING" || advertisementRef.current?.isFallback === true);

    if (canInterruptNow) {
      console.log('⚡ IMMEDIATE SWITCH: detection received while the default ad was playing');
      latestDetectionRef.current = null;
      await playMediaAsset(detection.mediaAssetId, detection.source, detection.selectedSlot);
      return;
    }

    // LATEST-ONLY: always replace, never queue.
    console.log('⏳ STORED: detection stored for next ad end (targeted ad is playing)');
    latestDetectionRef.current = detection;
  }, [playMediaAsset]);

  const handleSignalRRefreshRequested = useCallback((event: any) => {
    console.log('🔄 REFRESH REQUESTED:', {
      screenId: event?.screenId,
      reason: event?.reason,
      screenState: screenStateRef.current,
      isTargetedAd: isTargetedAdRef.current
    });

    // LOCK: never cut a targeted ad short; defer the refresh to its natural end.
    if (isTargetedAdLocked()) {
      pendingRefreshRef.current = true;
      console.log('🔒 REFRESH DEFERRED: targeted ad is playing');
      return;
    }

    void loadFallbackAd({ force: true });
  }, [loadFallbackAd, isTargetedAdLocked]);

  // SignalR: listen for real-time updates
  const { connected } = useScreenSignalR(
    screenId,
    handleSignalRMediaUpdated,
    handleSignalRRefreshRequested
  );

  useEffect(() => {
    setSignalRConnected(connected);
  }, [connected]);

  // Activate/deactivate screen
  useEffect(() => {
    screenApi.activate(screenId)
      .then(() => {
        // Register open screen tab
        if (typeof window !== "undefined") {
          const stored = localStorage.getItem("openScreenTabs");
          let ids: number[] = [];
          if (stored) {
            try {
              ids = JSON.parse(stored);
            } catch {
              ids = [];
            }
          }
          if (!ids.includes(screenId)) {
            ids.push(screenId);
          }
          localStorage.setItem("openScreenTabs", JSON.stringify(ids));
        }
      })
      .catch((err) => { });

    // Unregister screen tab helper function
    const unregisterScreenTab = () => {
      if (typeof window !== "undefined") {
        const stored = localStorage.getItem("openScreenTabs");
        let ids: number[] = [];
        if (stored) {
          try {
            ids = JSON.parse(stored);
          } catch {
            ids = [];
          }
        }
        ids = ids.filter(id => id !== screenId);
        localStorage.setItem("openScreenTabs", JSON.stringify(ids));
      }
    };

    // Handle tab/window close via beforeunload
    const handleBeforeUnload = () => {
      unregisterScreenTab();
      // Note: We also attempt deactivate, but it may not complete before tab closes
      screenApi.deactivate(screenId).catch(() => { });
    };

    window.addEventListener("beforeunload", handleBeforeUnload);

    return () => {
      window.removeEventListener("beforeunload", handleBeforeUnload);
      unregisterScreenTab();
      screenApi.deactivate(screenId).catch(() => { });
    };
  }, [screenId]);

  /**
   * HEARTBEAT controls screen status
   * + Updates localStorage for other pages (same device)
   * + Updates server directly (different devices)
   */
  useEffect(() => {
    if (!screenId || !Number.isFinite(screenId) || screenId <= 0) return;


    // Send heartbeat immediately when tab opens
    const sendHeartbeat = async () => {
      try {
        await screenApi.sendHeartbeat(screenId);

        // Update localStorage for other pages (same device)
        if (typeof window !== "undefined") {
          const timestamp = Date.now().toString();
          localStorage.setItem(`screen-heartbeat-${screenId}`, timestamp);
        }
      } catch (err) {
      }
    };

    sendHeartbeat();

    const heartbeatInterval = setInterval(() => {
      sendHeartbeat();
    }, 40000); // 40 seconds

    return () => {
      clearInterval(heartbeatInterval);
    };
  }, [screenId]);

  useEffect(() => {
    return () => {
      if (fallbackTimeoutRef.current) {
        clearTimeout(fallbackTimeoutRef.current);
      }
    };
  }, []);

  const handleAdEnded = useCallback(async () => {
    const cameraId = cameraIdRef.current;

    console.log('🏁 AD ENDED:', {
      currentAdId: advertisementRef.current?.id,
      currentAdName: advertisementRef.current?.name,
      currentAdType: advertisementRef.current?.type,
      hasPendingDetection: latestDetectionRef.current !== null,
      pendingDetection: latestDetectionRef.current,
      presence: cameraId ? presenceService.getPresence(cameraId) : null,
      pendingRefresh: pendingRefreshRef.current
    });

    // RELEASE LOCK: the ad finished naturally, this is the only decision point.
    isTargetedAdRef.current = false;
    // Any deferred refresh is satisfied from here on: both branches below re-read
    // getCurrentMedia, so the screen picks up campaign changes either way.
    pendingRefreshRef.current = false;

    // Priority 1: play the latest detection, but only if it is still valid
    // (real audience + not stale + camera does not report an empty frame).
    const applied = await playLatestDetectionIfPossible();
    if (applied) {
      console.log('✅ PENDING DETECTION APPLIED: switching to targeted ad');
      return;
    }

    console.log('🔄 NO VALID DETECTION: returning to the default ad');

    setIsPlayingTargetedAd(false);

    // Reload the default ad to pick up campaign changes (including any refresh that
    // arrived while the lock was held).
    await loadFallbackAd({ force: true });

    updateScreenState("DETECTING");
  }, [playLatestDetectionIfPossible, updateScreenState, loadFallbackAd]);

  // **DISPLAY ENGINE**: Broadcast playback state to Mirror Players
  // This is the MASTER - it broadcasts what's playing
  useEffect(() => {
    if (!advertisement) return;

    const resolvedType = isVideoMediaAsset(advertisement) ? "video" : "image";

    // Broadcast state every 300ms for real-time sync
    const broadcastInterval = setInterval(() => {
      // Get real-time video position for perfect sync
      const videoEl = document.querySelector('video') as HTMLVideoElement | null;
      const currentTime = videoEl?.currentTime ?? 0;

      screenSyncService.broadcastState({
        screenId,
        mediaAssetId: advertisement.id ?? null,
        mediaUrl: advertisement.url ?? null,
        mediaName: advertisement.name ?? null,
        mediaType: resolvedType,
        currentTime: currentTime,
        duration: advertisement.durationSeconds ?? null,
        isPlaying: true,
        timestamp: Date.now()
      });
    }, 300);

    return () => {
      clearInterval(broadcastInterval);
    };
  }, [advertisement, screenId]);

  // Cleanup handled by beforeunload event and deactivate call

  // Listen for close-all-tabs message via BroadcastChannel
  useEffect(() => {
    if (typeof window === "undefined") return;

    const channel = new BroadcastChannel('screen-tabs');

    const handleMessage = (event: MessageEvent) => {
      if (event.data === 'close-all-tabs') {
        window.close();
      }
    };

    channel.addEventListener('message', handleMessage);

    return () => {
      channel.removeEventListener('message', handleMessage);
      channel.close();
    };
  }, []);

  const handleClick = async () => {
    try {
      if (document.documentElement.requestFullscreen) {
        await document.documentElement.requestFullscreen();
      }
    } catch {
      // Ignore
    }
  };

  const lastPlaybackErrorAtRef = useRef(0);
  const handlePlaybackError = useCallback((err: unknown) => {
    const now = Date.now();
    if (now - lastPlaybackErrorAtRef.current < 2000) {
      return;
    }
    lastPlaybackErrorAtRef.current = now;

    const fallbackAd = fallbackAdRef.current;
    const currentAd = advertisementRef.current;
    if (!fallbackAd || !currentAd) {
      return;
    }

    // Same ad already playing: just remount the player.
    if (currentAd.id === fallbackAd.id) {
      setPlayerNonce((prev) => prev + 1);
      return;
    }

    // A targeted ad holds the lock. One transient error must not drop it to the default
    // ad - retry the same media first, and only give up on a second error.
    const previousError = playbackErrorRef.current;
    const isRepeat =
      previousError.adId === currentAd.id &&
      now - previousError.at <= PLAYBACK_ERROR_WINDOW_MS;

    playbackErrorRef.current = { adId: currentAd.id, at: now };

    if (isTargetedAdRef.current && !isRepeat) {
      console.warn('⚠️ TARGETED AD PLAYBACK ERROR: retrying the same media before giving up', err);
      setPlayerNonce((prev) => prev + 1);
      return;
    }

    // Unrecoverable: release the lock and show the default ad.
    console.error('❌ PLAYBACK FAILED: releasing lock and returning to the default ad', err);
    isTargetedAdRef.current = false;
    setIsPlayingTargetedAd(false);
    advertisementRef.current = fallbackAd;
    setAdvertisement(fallbackAd);
    setPlayerNonce((prev) => prev + 1);
    updateScreenState("DETECTING");
  }, [updateScreenState]);

  const shouldLoopFallbackAd = Boolean(
    screenState === "DETECTING" &&
    fallbackAd &&
    advertisement &&
    advertisement.id === fallbackAd.id &&
    isVideoMediaAsset(advertisement)
  );

  if (loading) {
    return (
      <div className="w-full h-screen bg-slate-950 flex flex-col items-center justify-center gap-4">
        <div className="w-12 h-12 rounded-full border-4 border-indigo-500 border-t-transparent animate-spin" />
        <div className="text-indigo-200 text-xl font-medium">جاري تحميل الشاشة </div>

      </div>
    );
  }

  return (
    <div ref={containerRef} onClick={handleClick} className="w-full h-screen relative overflow-hidden select-none">
      <ScreenPlayer
        key={`${advertisement?.id ?? "none"}-${playerNonce}`}
        advertisement={advertisement}
        screenId={screenId}
        onEnded={handleAdEnded}
        shouldLoop={shouldLoopFallbackAd}
        onPlaybackError={handlePlaybackError}
      />

      {/* Diagnostic overlay */}
      <div className="absolute top-4 left-4 right-4 z-50 flex items-center justify-between pointer-events-none opacity-0 hover:opacity-100 transition-opacity duration-300">
        <div className="glass px-4 py-2.5 rounded-2xl text-xs font-semibold flex items-center gap-2" style={{ color: "var(--text-primary)" }}>
          <span className="w-2.5 h-2.5 rounded-full bg-emerald-500 animate-pulse" />
          <span>Screen {screenId} Active</span>
          {signalRConnected && (
            <>
              <span className="mx-1">•</span>
              <span className="w-2 h-2 rounded-full bg-blue-400 animate-pulse" />
              <span className="text-blue-300">SignalR</span>
            </>
          )}
        </div>
        <div className="glass px-4 py-2.5 rounded-2xl text-xs font-semibold flex flex-col gap-1 items-end text-right">
          <span className="text-indigo-400 font-bold">State: {screenState}</span>
          <span className={isPlayingTargetedAd ? "text-amber-400 font-bold" : "text-slate-400"}>
            {isPlayingTargetedAd ? "🔒 Targeted (locked)" : "Default"}
          </span>
        </div>
      </div>
    </div>
  );
}