import * as assert from "assert";

import { createStore } from "../dist/store.js";
import {
  createStateUpdateThrottler,
  resolveThrottleOptions,
  throttleOptionsEqual,
} from "../dist/throttle.js";
import { notifyServiceCall } from "../dist/util.js";
import { MockConnection } from "./util.ts";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const makeEntity = (
  entity_id: string,
  state: string,
  userId: string | null = null,
) => ({
  entity_id,
  state,
  attributes: {},
  context: { id: "c1", parent_id: null, user_id: userId },
  last_changed: "2026-01-01T00:00:00.000Z",
  last_updated: "2026-01-01T00:00:00.000Z",
});

const simpleApply = (state: Record<string, any>, ev: any) => {
  if (ev.a) {
    Object.assign(state, ev.a);
  }
  if (ev.r) {
    for (const id of ev.r) {
      delete state[id];
    }
  }
  if (ev.c) {
    for (const id in ev.c) {
      if (state[id]) {
        state[id] = {
          ...state[id],
          state: ev.c[id]["+"]?.s ?? state[id].state,
          context: ev.c[id]["+"]?.c
            ? typeof ev.c[id]["+"]?.c === "string"
              ? { ...state[id].context, id: ev.c[id]["+"]?.c }
              : { ...state[id].context, ...ev.c[id]["+"]?.c }
            : state[id].context,
        };
      }
    }
  }
};

const withFakeClock = async (
  run: (clock: { now: number; advance: (ms: number) => void }) => Promise<void>,
) => {
  const originalPerf = globalThis.performance;
  const clock = {
    now: 1000,
    advance(ms: number) {
      clock.now += ms;
    },
  };
  Object.defineProperty(globalThis, "performance", {
    configurable: true,
    value: { now: () => clock.now },
  });
  try {
    await run(clock);
  } finally {
    Object.defineProperty(globalThis, "performance", {
      configurable: true,
      value: originalPerf,
    });
  }
};

const withNoMessageChannel = async (run: () => Promise<void>) => {
  const originalMC = globalThis.MessageChannel;
  Object.defineProperty(globalThis, "MessageChannel", {
    configurable: true,
    value: undefined,
  });
  try {
    await run();
  } finally {
    Object.defineProperty(globalThis, "MessageChannel", {
      configurable: true,
      value: originalMC,
    });
  }
};

const withMockRaf = async (
  run: (raf: {
    pending: Map<number, () => void>;
    cancelled: number[];
    flushOne: () => void;
  }) => Promise<void>,
) => {
  const hadRaf = "requestAnimationFrame" in globalThis;
  const hadCancel = "cancelAnimationFrame" in globalThis;
  const originalRaf = (globalThis as any).requestAnimationFrame;
  const originalCancel = (globalThis as any).cancelAnimationFrame;

  let nextId = 1;
  const pending = new Map<number, () => void>();
  const cancelled: number[] = [];

  Object.defineProperty(globalThis, "requestAnimationFrame", {
    configurable: true,
    value: (cb: () => void) => {
      const id = nextId++;
      pending.set(id, cb);
      return id;
    },
  });
  Object.defineProperty(globalThis, "cancelAnimationFrame", {
    configurable: true,
    value: (id: number) => {
      cancelled.push(id);
      pending.delete(id);
    },
  });

  try {
    await run({
      pending,
      cancelled,
      flushOne() {
        const first = pending.entries().next().value;
        if (!first) {
          return;
        }
        const [id, cb] = first;
        pending.delete(id);
        cb();
      },
    });
  } finally {
    if (hadRaf) {
      Object.defineProperty(globalThis, "requestAnimationFrame", {
        configurable: true,
        value: originalRaf,
      });
    } else {
      delete (globalThis as any).requestAnimationFrame;
    }
    if (hadCancel) {
      Object.defineProperty(globalThis, "cancelAnimationFrame", {
        configurable: true,
        value: originalCancel,
      });
    } else {
      delete (globalThis as any).cancelAnimationFrame;
    }
  }
};

const withMockDocument = async (
  run: (doc: {
    hidden: boolean;
    listeners: Map<string, Set<() => void>>;
    dispatchVisibilityChange: () => void;
  }) => Promise<void>,
) => {
  const hadDoc = "document" in globalThis;
  const originalDoc = (globalThis as any).document;
  const listeners = new Map<string, Set<() => void>>();
  const doc = {
    hidden: false,
    listeners,
    addEventListener(type: string, cb: () => void) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(cb);
    },
    removeEventListener(type: string, cb: () => void) {
      listeners.get(type)?.delete(cb);
    },
    dispatchVisibilityChange() {
      for (const cb of [...(listeners.get("visibilitychange") ?? [])]) {
        cb();
      }
    },
  };
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: doc,
  });
  try {
    await run(doc);
  } finally {
    if (hadDoc) {
      Object.defineProperty(globalThis, "document", {
        configurable: true,
        value: originalDoc,
      });
    } else {
      delete (globalThis as any).document;
    }
  }
};

describe("throttle options resolution", () => {
  it("resolves defaults and falls back on invalid numbers", () => {
    assert.strictEqual(resolveThrottleOptions(undefined), undefined);
    assert.strictEqual(resolveThrottleOptions(false), undefined);
    assert.deepStrictEqual(resolveThrottleOptions(true), {
      targetDutyCycle: 0.12,
      minIntervalMs: 16,
      maxIntervalMs: 1000,
      snapshotThresholdMsPer1k: 4.0,
      userId: undefined,
      pauseWhenHidden: true,
    });
    assert.deepStrictEqual(
      resolveThrottleOptions({
        targetDutyCycle: -1,
        minIntervalMs: Number.NaN,
        maxIntervalMs: Number.POSITIVE_INFINITY,
        snapshotThresholdMsPer1k: -5,
        pauseWhenHidden: false,
      }),
      {
        targetDutyCycle: 0.12,
        minIntervalMs: 16,
        maxIntervalMs: 1000,
        snapshotThresholdMsPer1k: 4.0,
        userId: undefined,
        pauseWhenHidden: false,
      },
    );
  });

  it("compares normalized options accurately", () => {
    const defA = resolveThrottleOptions(true)!;
    const defB = resolveThrottleOptions({})!;
    const custom = resolveThrottleOptions({ maxIntervalMs: 500 })!;
    assert.strictEqual(throttleOptionsEqual(false, false), true);
    assert.strictEqual(throttleOptionsEqual(defA, defB), true);
    assert.strictEqual(throttleOptionsEqual(defA, false), false);
    assert.strictEqual(throttleOptionsEqual(defA, custom), false);
  });
});

describe("createStateUpdateThrottler", () => {
  it("seeds EMA from slow Day-0 snapshot while publishing initial snapshot immediately", async () => {
    await withFakeClock(async (clock) => {
      await withNoMessageChannel(async () => {
        const conn = new MockConnection();
        const store = createStore<Record<string, any>>();
        const published: any[] = [];
        store.subscribe((s) => published.push(s));

        const throttler = createStateUpdateThrottler(
          conn,
          store,
          resolveThrottleOptions(true)!,
          (state, ev) => {
            simpleApply(state, ev);
            // Simulate 10ms processing for 1000 entities -> msPer1k = 10 > 4.0
            if (ev.a && Object.keys(ev.a).length === 1000) {
              clock.advance(10);
            }
          },
        );

        const initial: Record<string, any> = {};
        for (let i = 0; i < 1000; i++) {
          initial[`sensor.s${i}`] = makeEntity(`sensor.s${i}`, "0");
        }

        throttler.handleEvent({ a: initial });

        // Day-0 seed: emaCostMs = 10 * 1.4 = 14 -> raw = 14 / 0.12 = 116.67 -> 117ms
        assert.strictEqual(throttler.emaCostMs, 14);
        assert.strictEqual(throttler.throttleMs, 117);

        // Initial snapshot itself still flushes immediately in microtask
        await Promise.resolve();
        assert.strictEqual(published.length, 1);

        // First incremental update right after snapshot is already protected by cooldown
        clock.advance(5);
        throttler.handleEvent({ c: { "sensor.s0": { "+": { s: "1" } } } });
        await Promise.resolve();
        assert.strictEqual(published.length, 1);

        throttler.destroy();
      });
    });
  });

  it("does not seed Day-0 when snapshot is fast", async () => {
    await withFakeClock(async (clock) => {
      await withNoMessageChannel(async () => {
        const conn = new MockConnection();
        const store = createStore<Record<string, any>>();
        const published: any[] = [];
        store.subscribe((s) => published.push(s));

        const throttler = createStateUpdateThrottler(
          conn,
          store,
          resolveThrottleOptions(true)!,
          (state, ev) => {
            simpleApply(state, ev);
            clock.advance(1); // 1ms for 1000 entities -> msPer1k = 1 <= 4.0
          },
        );

        const initial: Record<string, any> = {};
        for (let i = 0; i < 1000; i++) {
          initial[`sensor.s${i}`] = makeEntity(`sensor.s${i}`, "0");
        }

        throttler.handleEvent({ a: initial });
        assert.strictEqual(throttler.emaCostMs, 0);
        assert.strictEqual(throttler.throttleMs, 0);

        await Promise.resolve();
        assert.strictEqual(published.length, 1);
        assert.strictEqual(throttler.throttleMs, 0);

        throttler.destroy();
      });
    });
  });

  it("scales EMA with alpha=0.25 and winsorizes outlier samples at 200ms", async () => {
    await withFakeClock(async (clock) => {
      await withNoMessageChannel(async () => {
        const conn = new MockConnection();
        const store = createStore<Record<string, any>>();
        let publishCost = 20;
        store.subscribe(() => {
          clock.advance(publishCost);
        });

        const throttler = createStateUpdateThrottler(
          conn,
          store,
          resolveThrottleOptions({
            targetDutyCycle: 0.12,
            minIntervalMs: 16,
            maxIntervalMs: 1000,
          })!,
          simpleApply,
        );

        // Sample 1: 20ms -> ema = 20, throttle = Math.round(20 / 0.12) = 167
        throttler.handleEvent({
          a: { "light.a": makeEntity("light.a", "on") },
        });
        await Promise.resolve();
        assert.strictEqual(throttler.emaCostMs, 20);
        assert.strictEqual(throttler.throttleMs, 167);

        // Sample 2: 5000ms outlier -> winsorized to 200ms -> ema = 0.25*200 + 0.75*20 = 65
        // throttle = Math.round(65 / 0.12) = 542
        publishCost = 5000;
        clock.advance(200);
        throttler.handleEvent({ c: { "light.a": { "+": { s: "off" } } } });
        await Promise.resolve();
        assert.strictEqual(throttler.emaCostMs, 65);
        assert.strictEqual(throttler.throttleMs, 542);

        // Sample 3: 200ms -> ema = 0.25*200 + 0.75*65 = 98.75 -> 823ms
        // Sample 4: 200ms -> ema = 0.25*200 + 0.75*98.75 = 124.0625 -> capped at maxIntervalMs (1000)
        publishCost = 200;
        clock.advance(600);
        throttler.handleEvent({ c: { "light.a": { "+": { s: "on" } } } });
        await Promise.resolve();
        assert.strictEqual(throttler.throttleMs, 823);

        clock.advance(900);
        throttler.handleEvent({ c: { "light.a": { "+": { s: "off" } } } });
        await Promise.resolve();
        assert.strictEqual(throttler.throttleMs, 1000);

        // Fast publishes decay EMA back toward 0ms throttle
        publishCost = 0.5;
        for (let i = 0; i < 20; i++) {
          clock.advance(1100);
          throttler.handleEvent({
            c: { "light.a": { "+": { s: i % 2 === 0 ? "on" : "off" } } },
          });
          await Promise.resolve();
        }
        assert.strictEqual(throttler.throttleMs, 0);

        throttler.destroy();
      });
    });
  });

  it("measures jsMs + paintMs via Split MessageChannel + rAF without vsync-wait bias", async () => {
    await withFakeClock(async (clock) => {
      await withMockRaf(async (raf) => {
        const conn = new MockConnection();
        const store = createStore<Record<string, any>>();
        store.subscribe(() => {
          // 4ms synchronous work
          clock.advance(4);
          // 2ms microtask Lit render work
          Promise.resolve().then(() => {
            clock.advance(2);
          });
        });

        const throttler = createStateUpdateThrottler(
          conn,
          store,
          resolveThrottleOptions(true)!,
          simpleApply,
        );

        throttler.handleEvent({
          a: { "light.a": makeEntity("light.a", "on") },
        });
        await Promise.resolve();

        // Let mcA fire after microtasks (jsMs = 4 + 2 = 6ms), scheduling rAF
        await wait(5);
        assert.strictEqual(raf.pending.size, 1);
        assert.strictEqual(throttler.emaCostMs, 0);

        // Simulate 14ms idle vsync wait before rAF fires (must NOT be counted!)
        clock.advance(14);
        raf.flushOne();

        // Simulate 3ms browser style/layout/paint work before mcB completes
        clock.advance(3);
        await wait(5);

        // Total sample should be jsMs (6) + paintMs (3) = 9ms, NOT 6 + 14 + 3 = 23ms
        assert.strictEqual(throttler.emaCostMs, 9);
        assert.strictEqual(throttler.throttleMs, Math.round(9 / 0.12));

        throttler.destroy();
      });
    });
  });

  it("skips EMA measurement on hidden-tab resume flush and cancels in-flight rAF on hide", async () => {
    await withFakeClock(async (clock) => {
      await withMockDocument(async (doc) => {
        await withMockRaf(async (raf) => {
          const conn = new MockConnection();
          const store = createStore<Record<string, any>>();
          let publishCost = 10;
          store.subscribe(() => {
            clock.advance(publishCost);
          });

          const throttler = createStateUpdateThrottler(
            conn,
            store,
            resolveThrottleOptions(true)!,
            simpleApply,
          );

          // First publish starts probe -> mcA fires -> rAF is pending
          throttler.handleEvent({
            a: { "light.a": makeEntity("light.a", "on") },
          });
          await Promise.resolve();
          await wait(5);
          assert.strictEqual(raf.pending.size, 1);

          // Tab hides while probe is in flight -> rAF cancelled
          doc.hidden = true;
          doc.dispatchVisibilityChange();
          assert.strictEqual(raf.pending.size, 0);
          assert.strictEqual(raf.cancelled.length, 1);
          assert.strictEqual(throttler.emaCostMs, 0);

          // Update arrives while hidden, then resume flush takes 80ms -> must NOT pollute EMA
          publishCost = 80;
          throttler.handleEvent({ c: { "light.a": { "+": { s: "off" } } } });
          doc.hidden = false;
          doc.dispatchVisibilityChange();
          await wait(5);
          assert.strictEqual(raf.pending.size, 0);
          assert.strictEqual(throttler.emaCostMs, 0);

          // Next normal visible publish runs probe cleanly (probeInFlight was properly reset)
          publishCost = 12;
          clock.advance(10);
          throttler.handleEvent({ c: { "light.a": { "+": { s: "on" } } } });
          await Promise.resolve();
          await wait(5);
          assert.strictEqual(raf.pending.size, 1);
          raf.flushOne();
          await wait(5);
          assert.strictEqual(throttler.emaCostMs, 12);

          throttler.destroy();
        });
      });
    });
  });

  it("expires tracked call_service entity targets after 2000ms TTL and fast-paths removals", async () => {
    await withFakeClock(async (clock) => {
      await withNoMessageChannel(async () => {
        const conn = new MockConnection();
        const store = createStore<Record<string, any>>();
        const published: any[] = [];
        store.subscribe((s) => {
          published.push(s);
          clock.advance(18); // -> 150ms cooldown
        });

        const throttler = createStateUpdateThrottler(
          conn,
          store,
          resolveThrottleOptions(true)!,
          simpleApply,
        );

        throttler.handleEvent({
          a: {
            "light.a": makeEntity("light.a", "on"),
            "light.b": makeEntity("light.b", "on"),
          },
        });
        await Promise.resolve();
        assert.strictEqual(published.length, 1);
        assert.strictEqual(throttler.throttleMs, 150);

        // Record service call targeting light.a and light.b
        notifyServiceCall(conn, {
          type: "call_service",
          domain: "light",
          service: "turn_off",
          target: { entity_id: ["light.a", "light.b"] },
        });

        // Removal of targeted entity within 2000ms fast-paths during cooldown
        clock.advance(10);
        throttler.handleEvent({ r: ["light.b"] });
        await Promise.resolve();
        assert.strictEqual(published.length, 2);
        assert.strictEqual(published[1]["light.b"], undefined);

        // Advance past 2000ms TTL, publish once on leading edge to start a fresh cooldown
        clock.advance(2005);
        throttler.handleEvent({ c: { "light.a": { "+": { s: "off" } } } });
        await Promise.resolve();
        assert.strictEqual(published.length, 3);

        // Now light.a target is expired -> does NOT fast-path during cooldown
        clock.advance(10);
        throttler.handleEvent({ c: { "light.a": { "+": { s: "on" } } } });
        await Promise.resolve();
        assert.strictEqual(published.length, 3);

        throttler.destroy();
      });
    });
  });

  it("publishes while hidden when pauseWhenHidden is false without running EMA probe", async () => {
    await withFakeClock(async (clock) => {
      await withMockDocument(async (doc) => {
        await withNoMessageChannel(async () => {
          const conn = new MockConnection();
          const store = createStore<Record<string, any>>();
          const published: any[] = [];
          store.subscribe((s) => {
            published.push(s);
            clock.advance(30);
          });

          const throttler = createStateUpdateThrottler(
            conn,
            store,
            resolveThrottleOptions({ pauseWhenHidden: false })!,
            simpleApply,
          );

          doc.hidden = true;
          throttler.handleEvent({
            a: { "light.a": makeEntity("light.a", "on") },
          });
          await Promise.resolve();

          assert.strictEqual(published.length, 1);
          assert.strictEqual(throttler.emaCostMs, 0);

          throttler.destroy();
        });
      });
    });
  });

  it("cleans up timers, rAF, MessageChannel ports, and listeners on destroy", async function () {
    this.timeout(500);
    await withFakeClock(async (clock) => {
      await withMockDocument(async (doc) => {
        await withMockRaf(async (raf) => {
          const originalMC = globalThis.MessageChannel;
          let closedPorts = 0;

          class TrackingMessageChannel {
            port1: MessagePort;
            port2: MessagePort;
            constructor() {
              const real = new originalMC();
              this.port1 = real.port1;
              this.port2 = real.port2;
              const close1 = real.port1.close.bind(real.port1);
              const close2 = real.port2.close.bind(real.port2);
              real.port1.close = () => {
                closedPorts++;
                close1();
              };
              real.port2.close = () => {
                closedPorts++;
                close2();
              };
            }
          }

          Object.defineProperty(globalThis, "MessageChannel", {
            configurable: true,
            value: TrackingMessageChannel,
          });

          try {
            const conn = new MockConnection();
            const store = createStore<Record<string, any>>();
            const published: any[] = [];
            store.subscribe((s) => {
              published.push(s);
              clock.advance(12);
            });

            const throttler = createStateUpdateThrottler(
              conn,
              store,
              resolveThrottleOptions(true)!,
              simpleApply,
            );

            assert.strictEqual(doc.listeners.get("visibilitychange")?.size, 1);

            // Publish #1 -> starts mcA + rAF + mcB
            throttler.handleEvent({
              a: { "light.a": makeEntity("light.a", "on") },
            });
            await Promise.resolve();
            await wait(5);
            raf.flushOne();
            await wait(5);
            assert.strictEqual(throttler.throttleMs, 100);

            // Publish #2 after cooldown -> starts probe with pending rAF
            clock.advance(120);
            throttler.handleEvent({ c: { "light.a": { "+": { s: "off" } } } });
            await Promise.resolve();
            await wait(5);
            assert.strictEqual(raf.pending.size, 1);

            // Arm cooldown timer too
            clock.advance(10);
            throttler.handleEvent({ c: { "light.a": { "+": { s: "on" } } } });

            throttler.destroy();

            // Verify rAF cancelled, all 4 ports (mcA + mcB) closed, visibility listener removed
            assert.strictEqual(raf.pending.size, 0);
            assert.strictEqual(raf.cancelled.length, 1);
            assert.strictEqual(closedPorts, 4);
            assert.strictEqual(doc.listeners.get("visibilitychange")?.size, 0);

            // Cooldown timer must NOT fire after destroy
            await wait(120);
            assert.strictEqual(published.length, 2);
          } finally {
            Object.defineProperty(globalThis, "MessageChannel", {
              configurable: true,
              value: originalMC,
            });
          }
        });
      });
    });
  });

  it("recovers cleanly if a subscriber throws during flush", async () => {
    await withFakeClock(async (clock) => {
      await withNoMessageChannel(async () => {
        const conn = new MockConnection();
        const store = createStore<Record<string, any>>();
        let shouldThrow = true;
        const received: any[] = [];

        store.subscribe((s) => {
          if (shouldThrow) {
            shouldThrow = false;
            throw new Error("subscriber boom");
          }
          received.push(s);
          clock.advance(12);
        });

        const throttler = createStateUpdateThrottler(
          conn,
          store,
          resolveThrottleOptions(true)!,
          simpleApply,
        );

        throttler.handleEvent({
          a: { "light.a": makeEntity("light.a", "on") },
        });
        assert.throws(() => throttler.flush(), /subscriber boom/);
        assert.strictEqual(throttler.emaCostMs, 0);

        // Next update publishes and probes normally
        clock.advance(10);
        throttler.handleEvent({ c: { "light.a": { "+": { s: "off" } } } });
        await Promise.resolve();
        assert.strictEqual(received.length, 1);
        assert.strictEqual(throttler.emaCostMs, 12);

        throttler.destroy();
      });
    });
  });
});
