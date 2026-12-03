import type { Connection } from "./connection.js";
import type { Store } from "./store.js";
import type { HassEntityStates, MessageBase } from "./types.js";
import { addServiceCallListener, setStoreStateReadListener } from "./util.js";

export interface StatesUpdateLike {
  a?: Record<string, unknown>;
  r?: string[];
  c?: Record<string, unknown>;
}

export interface ThrottleUpdatesOptions {
  targetDutyCycle?: number;
  minIntervalMs?: number;
  maxIntervalMs?: number;
  snapshotThresholdMsPer1k?: number;
  userId?: string | (() => string | undefined);
  pauseWhenHidden?: boolean;
}

export interface ResolvedThrottleOptions {
  targetDutyCycle: number;
  minIntervalMs: number;
  maxIntervalMs: number;
  snapshotThresholdMsPer1k: number;
  userId: string | (() => string | undefined) | undefined;
  pauseWhenHidden: boolean;
}

export interface StateUpdateThrottler<Update extends StatesUpdateLike> {
  handleEvent(ev: Update): void;
  markReplace(): void;
  flush(): void;
  destroy(): void;
  readonly throttleMs: number;
  readonly emaCostMs: number;
}

const DEFAULT_TARGET_DUTY_CYCLE = 0.12;
const DEFAULT_MIN_INTERVAL_MS = 16;
const DEFAULT_MAX_INTERVAL_MS = 1000;
const DEFAULT_SNAPSHOT_THRESHOLD_MS_PER_1K = 4.0;
const DEFAULT_PAUSE_WHEN_HIDDEN = true;

const EMA_ALPHA = 0.25;
const MAX_SAMPLE_MS = 200;
const SNAPSHOT_SEED_FACTOR = 1.4;
const SERVICE_TARGET_TTL_MS = 2000;

export function resolveThrottleOptions(
  option: boolean | ThrottleUpdatesOptions | undefined,
): ResolvedThrottleOptions | undefined {
  if (!option) {
    return undefined;
  }
  const opts = option === true ? {} : option;
  return {
    targetDutyCycle:
      typeof opts.targetDutyCycle === "number" &&
      Number.isFinite(opts.targetDutyCycle) &&
      opts.targetDutyCycle > 0
        ? opts.targetDutyCycle
        : DEFAULT_TARGET_DUTY_CYCLE,
    minIntervalMs:
      typeof opts.minIntervalMs === "number" &&
      Number.isFinite(opts.minIntervalMs) &&
      opts.minIntervalMs >= 0
        ? opts.minIntervalMs
        : DEFAULT_MIN_INTERVAL_MS,
    maxIntervalMs:
      typeof opts.maxIntervalMs === "number" &&
      Number.isFinite(opts.maxIntervalMs) &&
      opts.maxIntervalMs >= 0
        ? opts.maxIntervalMs
        : DEFAULT_MAX_INTERVAL_MS,
    snapshotThresholdMsPer1k:
      typeof opts.snapshotThresholdMsPer1k === "number" &&
      Number.isFinite(opts.snapshotThresholdMsPer1k) &&
      opts.snapshotThresholdMsPer1k >= 0
        ? opts.snapshotThresholdMsPer1k
        : DEFAULT_SNAPSHOT_THRESHOLD_MS_PER_1K,
    userId: opts.userId,
    pauseWhenHidden: opts.pauseWhenHidden ?? DEFAULT_PAUSE_WHEN_HIDDEN,
  };
}

export function throttleOptionsEqual(
  a: ResolvedThrottleOptions | false,
  b: ResolvedThrottleOptions | false,
): boolean {
  if (a === b) {
    return true;
  }
  if (!a || !b) {
    return false;
  }
  return (
    a.targetDutyCycle === b.targetDutyCycle &&
    a.minIntervalMs === b.minIntervalMs &&
    a.maxIntervalMs === b.maxIntervalMs &&
    a.snapshotThresholdMsPer1k === b.snapshotThresholdMsPer1k &&
    a.userId === b.userId &&
    a.pauseWhenHidden === b.pauseWhenHidden
  );
}

const now = (): number =>
  typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();

const isDocumentHidden = (): boolean =>
  typeof document !== "undefined" && document.hidden === true;

const unrefPort = (port: MessagePort) => {
  (port as unknown as { unref?: () => void }).unref?.();
};

const createUnrefChannel = (): MessageChannel => {
  const channel = new MessageChannel();
  unrefPort(channel.port1);
  unrefPort(channel.port2);
  return channel;
};

const setPortHandler = (
  channel: MessageChannel,
  handler: (ev: MessageEvent) => void,
) => {
  channel.port1.onmessage = handler;
  // Assigning onmessage calls start() in Node.js, which re-refs the port.
  unrefPort(channel.port1);
};

const closeChannel = (channel: MessageChannel | undefined) => {
  if (!channel) {
    return;
  }
  channel.port1.onmessage = null;
  channel.port2.onmessage = null;
  channel.port1.close();
  channel.port2.close();
};

const recordEntityIds = (
  targets: Map<string, number>,
  value: unknown,
  expiresAt: number,
) => {
  if (typeof value === "string") {
    if (value.length > 0) {
      targets.set(value, expiresAt);
    }
  } else if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const item = value[i];
      if (typeof item === "string" && item.length > 0) {
        targets.set(item, expiresAt);
      }
    }
  }
};

export function createStateUpdateThrottler<Update extends StatesUpdateLike>(
  conn: Connection,
  store: Store<HassEntityStates>,
  options: ResolvedThrottleOptions,
  applyUpdates: (state: HassEntityStates, updates: Update) => void,
): StateUpdateThrottler<Update> {
  let replace = true;
  let pending: HassEntityStates | undefined;
  let pendingObserved = false;
  let readingOwnState = false;
  let destroyed = false;

  let emaCostMs = 0;
  let hasSample = false;
  let hasProbeSample = false;
  let throttleMs = 0;
  let lastPublishAt = -Infinity;

  let timerId: ReturnType<typeof setTimeout> | undefined;
  let microtaskScheduled = false;
  let pendingResumeFlush = false;

  let probeInFlight = false;
  let probeToken = 0;
  let rafId: number | undefined;
  let mcA: MessageChannel | undefined;
  let mcB: MessageChannel | undefined;

  const recentTargets = new Map<string, number>();
  let latestTargetExpiry = 0;

  const updateThrottleMs = () => {
    const raw = emaCostMs / options.targetDutyCycle;
    throttleMs =
      raw < options.minIntervalMs
        ? 0
        : Math.min(options.maxIntervalMs, Math.round(raw));
  };

  const recordSample = (sampleMs: number) => {
    const clamped = Math.min(MAX_SAMPLE_MS, Math.max(0, sampleMs));
    emaCostMs = hasSample
      ? EMA_ALPHA * clamped + (1 - EMA_ALPHA) * emaCostMs
      : clamped;
    hasSample = true;
    hasProbeSample = true;
    updateThrottleMs();
  };

  const cancelProbe = () => {
    probeToken++;
    probeInFlight = false;
    if (rafId !== undefined) {
      if (typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafId);
      }
      rafId = undefined;
    }
  };

  const startProbe = (t0: number) => {
    if (typeof MessageChannel !== "function") {
      recordSample(now() - t0);
      return;
    }

    probeInFlight = true;
    const token = ++probeToken;
    mcA ??= createUnrefChannel();

    setPortHandler(mcA, (ev) => {
      if (ev.data !== token) {
        return;
      }
      if (destroyed || token !== probeToken || isDocumentHidden()) {
        if (token === probeToken) {
          probeInFlight = false;
        }
        return;
      }

      const jsMs = Math.max(0, now() - t0);

      if (typeof requestAnimationFrame !== "function") {
        probeInFlight = false;
        recordSample(jsMs);
        return;
      }

      let rafFired = false;
      const id = requestAnimationFrame(() => {
        rafFired = true;
        rafId = undefined;
        if (destroyed || token !== probeToken || isDocumentHidden()) {
          if (token === probeToken) {
            probeInFlight = false;
          }
          return;
        }

        const tRaf = now();
        mcB ??= createUnrefChannel();
        setPortHandler(mcB, (ev2) => {
          if (ev2.data !== token) {
            return;
          }
          if (destroyed || token !== probeToken || isDocumentHidden()) {
            if (token === probeToken) {
              probeInFlight = false;
            }
            return;
          }
          probeInFlight = false;
          const paintMs = Math.max(0, now() - tRaf);
          recordSample(jsMs + paintMs);
        });
        mcB.port2.postMessage(token);
      });
      if (!rafFired) {
        rafId = id;
      }
    });

    mcA.port2.postMessage(token);
  };

  const onServiceCall = (message: MessageBase) => {
    const targetEntityId = message.target?.entity_id;
    const serviceDataEntityId = message.service_data?.entity_id;
    if (targetEntityId === undefined && serviceDataEntityId === undefined) {
      return;
    }

    const currentNow = now();
    if (recentTargets.size > 0) {
      if (
        currentNow >= latestTargetExpiry ||
        latestTargetExpiry > currentNow + SERVICE_TARGET_TTL_MS * 2
      ) {
        recentTargets.clear();
        latestTargetExpiry = 0;
      } else {
        for (const [entityId, exp] of recentTargets) {
          if (
            exp <= currentNow ||
            exp > currentNow + SERVICE_TARGET_TTL_MS * 2
          ) {
            recentTargets.delete(entityId);
          }
        }
      }
    }

    const expiresAt = currentNow + SERVICE_TARGET_TTL_MS;
    recordEntityIds(recentTargets, targetEntityId, expiresAt);
    recordEntityIds(recentTargets, serviceDataEntityId, expiresAt);
    if (recentTargets.size > 0 && expiresAt > latestTargetExpiry) {
      latestTargetExpiry = expiresAt;
    }
  };

  const isRecentTarget = (entityId: string, currentNow: number): boolean => {
    const exp = recentTargets.get(entityId);
    if (exp === undefined) {
      return false;
    }
    if (exp > currentNow && exp <= currentNow + SERVICE_TARGET_TTL_MS * 2) {
      return true;
    }
    recentTargets.delete(entityId);
    return false;
  };

  const hasRecentServiceTarget = (ev: Update, currentNow: number): boolean => {
    if (recentTargets.size === 0) {
      return false;
    }
    if (
      currentNow >= latestTargetExpiry ||
      latestTargetExpiry > currentNow + SERVICE_TARGET_TTL_MS * 2
    ) {
      recentTargets.clear();
      latestTargetExpiry = 0;
      return false;
    }
    if (ev.a) {
      for (const entityId in ev.a) {
        if (isRecentTarget(entityId, currentNow)) {
          return true;
        }
      }
    }
    if (ev.c) {
      for (const entityId in ev.c) {
        if (isRecentTarget(entityId, currentNow)) {
          return true;
        }
      }
    }
    if (ev.r) {
      for (let i = 0; i < ev.r.length; i++) {
        if (isRecentTarget(ev.r[i], currentNow)) {
          return true;
        }
      }
    }
    return false;
  };

  const isUserActionFastPath = (
    ev: Update,
    state: HassEntityStates,
    currentNow: number,
  ): boolean => {
    if (hasRecentServiceTarget(ev, currentNow)) {
      return true;
    }
    if (options.userId === undefined) {
      return false;
    }
    const uid =
      typeof options.userId === "function" ? options.userId() : options.userId;
    if (!uid) {
      return false;
    }
    if (ev.a) {
      for (const entityId in ev.a) {
        if (state[entityId]?.context?.user_id === uid) {
          return true;
        }
      }
    }
    if (ev.c) {
      for (const entityId in ev.c) {
        if (state[entityId]?.context?.user_id === uid) {
          return true;
        }
      }
    }
    return false;
  };

  const readStoreState = () => {
    readingOwnState = true;
    try {
      return store.state;
    } finally {
      readingOwnState = false;
    }
  };

  const flush = (force = false) => {
    if (destroyed || !pending) {
      return;
    }
    if (!force && options.pauseWhenHidden && isDocumentHidden()) {
      return;
    }

    if (timerId !== undefined) {
      clearTimeout(timerId);
      timerId = undefined;
    }

    const state = pending;
    const isResume = pendingResumeFlush;
    pending = undefined;
    pendingObserved = false;
    pendingResumeFlush = false;

    // The collection was torn down meanwhile: don't bring the old states back.
    if (readStoreState() !== state) {
      return;
    }

    const shouldProbe = !probeInFlight && !isResume && !isDocumentHidden();
    const t0 = shouldProbe ? now() : 0;

    try {
      store.setState(state, true);
    } finally {
      lastPublishAt = now();
    }

    if (shouldProbe && !destroyed && !isDocumentHidden()) {
      startProbe(t0);
    }
  };

  const scheduleMicrotaskFlush = () => {
    if (timerId !== undefined) {
      clearTimeout(timerId);
      timerId = undefined;
    }
    if (microtaskScheduled) {
      return;
    }
    microtaskScheduled = true;
    Promise.resolve().then(() => {
      microtaskScheduled = false;
      flush();
    });
  };

  const scheduleTimerFlush = (delayMs: number) => {
    if (microtaskScheduled || timerId !== undefined) {
      return;
    }
    timerId = setTimeout(() => {
      timerId = undefined;
      flush();
    }, delayMs);
  };

  const onVisibilityChange = () => {
    if (destroyed) {
      return;
    }
    if (isDocumentHidden()) {
      cancelProbe();
      if (options.pauseWhenHidden && timerId !== undefined) {
        clearTimeout(timerId);
        timerId = undefined;
      }
    } else if (options.pauseWhenHidden && pending) {
      pendingResumeFlush = true;
      flush();
    }
  };

  const unsubServiceCall = addServiceCallListener(conn, onServiceCall);
  const unsubStoreRead = setStoreStateReadListener(store, () => {
    if (!readingOwnState && pending) {
      pendingObserved = true;
    }
  });
  const visibilityTarget =
    typeof document !== "undefined" &&
    typeof document.addEventListener === "function"
      ? document
      : undefined;
  visibilityTarget?.addEventListener("visibilitychange", onVisibilityChange);

  return {
    get throttleMs() {
      return throttleMs;
    },

    get emaCostMs() {
      return emaCostMs;
    },

    handleEvent(ev: Update) {
      if (destroyed) {
        return;
      }

      const isReplace = replace;
      const shouldCopy = !pending || pendingObserved;
      const target = shouldCopy
        ? isReplace
          ? {}
          : { ...(pending ?? readStoreState()) }
        : pending!;

      const measureSnapshot = isReplace && !hasProbeSample;
      const t0 = measureSnapshot ? now() : 0;
      applyUpdates(target, ev);

      if (shouldCopy) {
        pending = target;
        pendingObserved = false;
        store.setState(pending, true, false);
      }
      replace = false;

      if (measureSnapshot) {
        const snapshotMs = Math.max(0, now() - t0);
        const entityCount = Object.keys(target).length;
        if (entityCount > 0) {
          const msPer1k = (snapshotMs * 1000) / entityCount;
          if (msPer1k > options.snapshotThresholdMsPer1k) {
            emaCostMs = Math.min(MAX_SAMPLE_MS, msPer1k * SNAPSHOT_SEED_FACTOR);
            hasSample = true;
            updateThrottleMs();
          }
        }
      }

      if (options.pauseWhenHidden && isDocumentHidden()) {
        if (timerId !== undefined) {
          clearTimeout(timerId);
          timerId = undefined;
        }
        return;
      }

      if (isReplace) {
        scheduleMicrotaskFlush();
        return;
      }

      const currentNow = now();
      if (isUserActionFastPath(ev, target, currentNow)) {
        scheduleMicrotaskFlush();
        return;
      }

      const elapsed = currentNow - lastPublishAt;
      if (throttleMs === 0 || elapsed >= throttleMs || elapsed < 0) {
        scheduleMicrotaskFlush();
      } else {
        scheduleTimerFlush(throttleMs - elapsed);
      }
    },

    markReplace() {
      replace = true;
      pending = undefined;
      pendingObserved = false;
      pendingResumeFlush = false;
      if (timerId !== undefined) {
        clearTimeout(timerId);
        timerId = undefined;
      }
    },

    flush() {
      flush(true);
    },

    destroy() {
      if (destroyed) {
        return;
      }
      destroyed = true;
      cancelProbe();
      closeChannel(mcA);
      closeChannel(mcB);
      mcA = undefined;
      mcB = undefined;
      if (timerId !== undefined) {
        clearTimeout(timerId);
        timerId = undefined;
      }
      pending = undefined;
      pendingObserved = false;
      pendingResumeFlush = false;
      recentTargets.clear();
      latestTargetExpiry = 0;
      unsubServiceCall();
      unsubStoreRead();
      visibilityTarget?.removeEventListener(
        "visibilitychange",
        onVisibilityChange,
      );
    },
  };
}
