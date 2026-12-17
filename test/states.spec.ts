import * as assert from "assert";

import {
  type EntityStatesStoreOptions,
  entityStatesColl,
  getEntityStatesStore,
  subscribeEntityStates,
} from "../dist/states.js";
import { MockConnection } from "./util.ts";

const MOCK_CONTEXT = {
  id: "abc123",
  parent_id: null,
  user_id: null,
};

const modernEntity = (state: string, lc: number) => ({
  s: state,
  a: {},
  c: MOCK_CONTEXT,
  lc,
  lu: lc,
});

const modernState = (entity_id: string, state: string, lc: number) => ({
  entity_id,
  state,
  attributes: {},
  context: MOCK_CONTEXT,
  last_changed: new Date(lc * 1000).toISOString(),
  last_updated: new Date(lc * 1000).toISOString(),
});

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

const unhandledDuring = async (run: () => Promise<void> | void) => {
  const mochaHandlers = process.listeners("unhandledRejection");
  process.removeAllListeners("unhandledRejection");
  const rejections: unknown[] = [];
  process.on("unhandledRejection", (reason) => rejections.push(reason));
  try {
    await run();
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    process.removeAllListeners("unhandledRejection");
    mochaHandlers.forEach((h) => process.on("unhandledRejection", h));
  }
  return rejections;
};

const record = (conn: MockConnection, options?: EntityStatesStoreOptions) => {
  const calls: {
    replace: boolean;
    changed: Map<string, any>;
    ids: string[];
  }[] = [];
  const store = getEntityStatesStore(conn, options);
  const unsub = store.subscribe((states, change) =>
    calls.push({
      replace: change.replace,
      changed: new Map(change.changed),
      ids: [...states.keys()].sort(),
    }),
  );
  return { store, calls, unsub };
};

describe("getEntityStatesStore legacy (< 2022.4)", () => {
  let conn: MockConnection;
  const MOCK_LIGHT = { entity_id: "light.kitchen", state: "on" };
  const MOCK_SWITCH = { entity_id: "switch.ac", state: "off" };

  beforeEach(() => {
    conn = new MockConnection();
    conn.haVersion = "2022.3.0";
    conn.mockResponse("get_states", [MOCK_LIGHT, MOCK_SWITCH]);
  });

  afterEach(() => {
    conn.fireEvent("disconnected");
  });

  it("loads states and applies state_changed events", async () => {
    const { store, calls } = record(conn);
    await tick();
    assert.strictEqual(store.ready, true);
    assert.deepStrictEqual(calls, [
      {
        replace: true,
        changed: new Map(),
        ids: ["light.kitchen", "switch.ac"],
      },
    ]);

    const newLight = { entity_id: "light.kitchen", state: "off" };
    conn.mockEvent("state_changed", {
      data: { entity_id: "light.kitchen", new_state: newLight },
    });
    conn.mockEvent("state_changed", {
      data: { entity_id: "switch.ac", new_state: null },
    });
    assert.strictEqual(store.states.get("light.kitchen"), newLight);
    assert.deepStrictEqual(calls.slice(1), [
      {
        replace: false,
        changed: new Map<string, any>([["light.kitchen", MOCK_LIGHT]]),
        ids: ["light.kitchen", "switch.ac"],
      },
      {
        replace: false,
        changed: new Map<string, any>([["switch.ac", MOCK_SWITCH]]),
        ids: ["light.kitchen"],
      },
    ]);

    const refreshed = { entity_id: "sensor.fresh", state: "42" };
    conn.mockResponse("get_states", [refreshed]);
    await entityStatesColl(conn).refresh();
    assert.deepStrictEqual(calls[calls.length - 1], {
      replace: true,
      changed: new Map(),
      ids: ["sensor.fresh"],
    });
    assert.strictEqual(store.states.get("sensor.fresh"), refreshed);
  });

  it("ignores a stale legacy refresh() that resolves after teardown", async () => {
    const { store, unsub } = record(conn);
    await tick();
    assert.strictEqual(store.ready, true);

    let resolveFetch!: (val: unknown) => void;
    conn.sendMessagePromise = () =>
      new Promise((resolve) => {
        resolveFetch = resolve;
      });
    const refreshProm = entityStatesColl(conn).refresh();
    unsub();
    conn.fireEvent("disconnected");
    assert.strictEqual(store.ready, false);

    resolveFetch([MOCK_LIGHT]);
    await refreshProm;
    assert.strictEqual(store.ready, false);
    assert.strictEqual(store.states.size, 0);
  });
});

describe("getEntityStatesStore", () => {
  let conn: MockConnection;

  beforeEach(() => {
    conn = new MockConnection();
    conn.haVersion = "2022.4.0";
  });

  afterEach(() => {
    conn.fireEvent("disconnected");
  });

  it("caches one store per connection on the connection object", () => {
    const store = getEntityStatesStore(conn);
    assert.strictEqual(store, getEntityStatesStore(conn));
    assert.ok("_entStore" in conn);
    assert.strictEqual(entityStatesColl(conn), entityStatesColl(conn));
    assert.ok("_ent" in conn);
  });

  it("publishes every message by default, including on -> off -> on in one task", () => {
    const { store, calls } = record(conn);
    assert.strictEqual(store.ready, false);
    conn.mockEvent("subscribe_entities", {
      a: { "light.kitchen": modernEntity("on", 1) },
    });
    assert.strictEqual(store.ready, true);
    const sOn = store.states.get("light.kitchen");

    conn.mockEvent("subscribe_entities", {
      c: { "light.kitchen": { "+": { s: "off", lc: 2 } } },
    });
    const sOff = store.states.get("light.kitchen");

    conn.mockEvent("subscribe_entities", {
      c: { "light.kitchen": { "+": { s: "on", lc: 3 } } },
    });

    assert.deepStrictEqual(calls, [
      { replace: true, changed: new Map(), ids: ["light.kitchen"] },
      {
        replace: false,
        changed: new Map([["light.kitchen", sOn]]),
        ids: ["light.kitchen"],
      },
      {
        replace: false,
        changed: new Map([["light.kitchen", sOff]]),
        ids: ["light.kitchen"],
      },
    ]);
    assert.strictEqual(store.states.get("light.kitchen")!.state, "on");
  });

  it("warns when batchUpdates does not match the existing store", () => {
    const warn = console.warn;
    const warnings: unknown[][] = [];
    console.warn = (...args: unknown[]) => {
      warnings.push(args);
    };
    try {
      getEntityStatesStore(conn, { batchUpdates: true });
      getEntityStatesStore(conn);
      getEntityStatesStore(conn, { batchUpdates: true });
      assert.strictEqual(warnings.length, 0);
      getEntityStatesStore(conn, { batchUpdates: false });
      assert.strictEqual(warnings.length, 1);
    } finally {
      console.warn = warn;
    }
  });

  it("publishes an empty snapshot", () => {
    const { store, calls } = record(conn);
    conn.mockEvent("subscribe_entities", {});
    assert.strictEqual(store.ready, true);
    assert.deepStrictEqual(calls, [
      { replace: true, changed: new Map(), ids: [] },
    ]);
  });

  it("reports previous states for add, remove and change", async () => {
    const { store, calls } = record(conn);
    conn.mockEvent("subscribe_entities", {
      a: {
        "light.kitchen": modernEntity("on", 1),
        "switch.ac": modernEntity("off", 1),
      },
    });
    await 0;
    const statesMap = store.states;
    const light = store.states.get("light.kitchen");
    const sw = store.states.get("switch.ac");

    conn.mockEvent("subscribe_entities", {
      a: { "sensor.new": modernEntity("1", 2) },
      r: ["switch.ac"],
      c: { "light.kitchen": { "+": { s: "off", lc: 3 } } },
    });
    await 0;

    assert.strictEqual(store.states, statesMap);
    assert.deepStrictEqual(calls[1], {
      replace: false,
      changed: new Map<string, any>([
        ["sensor.new", undefined],
        ["switch.ac", sw],
        ["light.kitchen", light],
      ]),
      ids: ["light.kitchen", "sensor.new"],
    });
    assert.deepStrictEqual(
      store.states.get("light.kitchen"),
      modernState("light.kitchen", "off", 3),
    );
    assert.strictEqual(light!.state, "on");
  });

  it("batches messages within a microtask and keeps the oldest previous state when batchUpdates is true", async () => {
    const { store, calls } = record(conn, { batchUpdates: true });
    conn.mockEvent("subscribe_entities", {
      a: { "light.kitchen": modernEntity("v0", 1) },
    });
    assert.strictEqual(store.ready, true);
    assert.strictEqual(calls.length, 0);
    await 0;
    const v0 = store.states.get("light.kitchen");

    conn.mockEvent("subscribe_entities", {
      c: { "light.kitchen": { "+": { s: "v1" } } },
    });
    assert.strictEqual(store.states.get("light.kitchen")!.state, "v1");
    conn.mockEvent("subscribe_entities", {
      c: { "light.kitchen": { "+": { s: "v2" } } },
    });
    assert.strictEqual(store.states.get("light.kitchen")!.state, "v2");
    assert.strictEqual(calls.length, 1);
    await 0;

    assert.strictEqual(calls.length, 2);
    assert.deepStrictEqual(calls[1].changed, new Map([["light.kitchen", v0]]));
  });

  it("skips no-op incremental updates", async () => {
    const { calls } = record(conn);
    conn.mockEvent("subscribe_entities", {
      a: { "light.kitchen": modernEntity("on", 1) },
    });
    await 0;

    const origWarn = console.warn;
    const warnings: any[][] = [];
    console.warn = (...args: any[]) => warnings.push(args);
    try {
      conn.mockEvent("subscribe_entities", {});
      conn.mockEvent("subscribe_entities", { a: {}, r: [], c: {} });
      conn.mockEvent("subscribe_entities", { r: ["sensor.unknown"] });
      conn.mockEvent("subscribe_entities", {
        c: { "sensor.unknown": { "+": { s: "on" } } },
      });
    } finally {
      console.warn = origWarn;
    }
    await 0;

    assert.deepStrictEqual(warnings, [
      ["Received state update for unknown entity", "sensor.unknown"],
    ]);
    assert.strictEqual(calls.length, 1);
  });

  it("replaces states after reconnect, discarding a pending batch", async () => {
    const { store, calls } = record(conn, { batchUpdates: true });
    conn.mockEvent("subscribe_entities", {
      a: {
        "light.kitchen": modernEntity("on", 1),
        "sensor.ghost": modernEntity("1", 1),
      },
    });
    await 0;

    conn.mockEvent("subscribe_entities", {
      c: { "light.kitchen": { "+": { s: "off" } } },
    });
    conn.fireEvent("ready");
    conn.mockEvent("subscribe_entities", {
      a: { "light.kitchen": modernEntity("on", 3) },
    });
    conn.mockEvent("subscribe_entities", {
      a: { "switch.ac": modernEntity("off", 3) },
    });
    await 0;

    assert.strictEqual(calls.length, 2);
    assert.deepStrictEqual(calls[1], {
      replace: true,
      changed: new Map(),
      ids: ["light.kitchen", "switch.ac"],
    });
    assert.deepStrictEqual(
      store.states.get("light.kitchen"),
      modernState("light.kitchen", "on", 3),
    );
  });

  it("tears down after the last unsubscribe and ignores late messages", async () => {
    const { store, calls, unsub } = record(conn, { batchUpdates: true });
    conn.mockEvent("subscribe_entities", {
      a: { "light.kitchen": modernEntity("on", 1) },
    });
    await 0;

    conn.mockEvent("subscribe_entities", {
      c: { "light.kitchen": { "+": { s: "off" } } },
    });
    unsub();
    conn.fireEvent("disconnected");
    assert.strictEqual(store.ready, false);
    assert.strictEqual(store.states.size, 0);

    conn.mockEvent("subscribe_entities", {
      a: { "switch.ac": modernEntity("off", 2) },
    });
    await 0;
    assert.strictEqual(store.states.size, 0);
    assert.strictEqual(calls.length, 1);

    // A later subscriber gets a fresh snapshot.
    const next = record(conn);
    conn.mockEvent("subscribe_entities", {
      a: { "switch.ac": modernEntity("on", 3) },
    });
    await 0;
    assert.strictEqual(store.ready, true);
    assert.deepStrictEqual(next.calls, [
      { replace: true, changed: new Map(), ids: ["switch.ac"] },
    ]);
  });

  it("keeps the subscription when resubscribing within the grace period", () => {
    const { store, unsub } = record(conn);
    conn.mockEvent("subscribe_entities", {
      a: { "light.kitchen": modernEntity("on", 1) },
    });
    unsub();
    const second = record(conn);
    conn.fireEvent("disconnected");
    assert.strictEqual(store.ready, true);
    assert.strictEqual(store.states.size, 1);
    second.unsub();
  });

  it("notifies late subscribers async and not after an early unsubscribe", async () => {
    const first = record(conn);
    conn.mockEvent("subscribe_entities", {
      a: { "light.kitchen": modernEntity("on", 1) },
    });
    await 0;

    const late = record(conn);
    const cancelled = record(conn);
    cancelled.unsub();
    assert.strictEqual(late.calls.length, 0);
    await tick();
    assert.deepStrictEqual(late.calls, [
      { replace: true, changed: new Map(), ids: ["light.kitchen"] },
    ]);
    assert.strictEqual(cancelled.calls.length, 0);
    assert.strictEqual(first.calls.length, 1);
  });

  it("delivers initial replace to a late subscriber on the next message and diffs after", async () => {
    const first = record(conn);
    conn.mockEvent("subscribe_entities", {
      a: { "light.kitchen": modernEntity("on", 1) },
    });

    const late = record(conn);
    conn.mockEvent("subscribe_entities", {
      c: { "light.kitchen": { "+": { s: "off", lc: 2 } } },
    });
    const offState = late.store.states.get("light.kitchen");
    conn.mockEvent("subscribe_entities", {
      c: { "light.kitchen": { "+": { s: "on", lc: 3 } } },
    });

    assert.strictEqual(first.calls.length, 3);
    assert.deepStrictEqual(late.calls, [
      { replace: true, changed: new Map(), ids: ["light.kitchen"] },
      {
        replace: false,
        changed: new Map([["light.kitchen", offState]]),
        ids: ["light.kitchen"],
      },
    ]);

    // The cancelled initialTimer must not deliver a duplicate replace.
    await tick();
    assert.strictEqual(late.calls.length, 2);
  });

  it("does not duplicate replace for a subscriber joining during a pending snapshot", async () => {
    record(conn, { batchUpdates: true });
    conn.mockEvent("subscribe_entities", {
      a: { "light.kitchen": modernEntity("on", 1) },
    });
    const joiner = record(conn);
    await tick();
    assert.deepStrictEqual(joiner.calls, [
      { replace: true, changed: new Map(), ids: ["light.kitchen"] },
    ]);
  });

  it("rebuilds attributes on removal, lets toRemove win, preserves __proto__ and recovers from a throw", async () => {
    const { store, calls } = record(conn, { batchUpdates: true });
    const initialAttrs = JSON.parse(
      '{"brightness":100,"color":"red","__proto__":{"safe":true}}',
    );
    conn.mockEvent("subscribe_entities", {
      a: { "light.kitchen": { ...modernEntity("on", 1), a: initialAttrs } },
    });
    conn.mockEvent("subscribe_entities", {
      c: {
        "light.kitchen": {
          "+": { a: { brightness: 200, mode: "warm" } },
          "-": { a: ["color", "brightness"] },
        },
      },
    });

    const attrs = store.states.get("light.kitchen")!.attributes;
    assert.strictEqual(Object.getPrototypeOf(attrs), Object.prototype);
    assert.ok(Object.prototype.hasOwnProperty.call(attrs, "__proto__"));
    assert.deepStrictEqual(attrs["__proto__"], { safe: true });
    assert.deepStrictEqual(Object.keys(attrs).sort(), ["__proto__", "mode"]);
    assert.strictEqual(initialAttrs.brightness, 100);

    assert.throws(() => {
      conn.mockEvent("subscribe_entities", {
        c: { "light.kitchen": { "-": { a: 123 as any } } },
      });
    }, TypeError);
    await 0;
    assert.deepStrictEqual(
      calls.map((c) => c.replace),
      [true],
    );

    assert.throws(() => {
      conn.mockEvent("subscribe_entities", {
        c: { "light.kitchen": { "-": { a: 123 as any } } },
      });
    }, TypeError);
    conn.fireEvent("ready");
    conn.mockEvent("subscribe_entities", {
      a: { "switch.ac": modernEntity("off", 2) },
    });
    await 0;
    assert.deepStrictEqual(calls[1], {
      replace: true,
      changed: new Map(),
      ids: ["switch.ac"],
    });
  });

  it("drops an entity added and removed in the same batch from changed", async () => {
    const { store, calls } = record(conn, { batchUpdates: true });
    conn.mockEvent("subscribe_entities", {
      a: { "light.kitchen": modernEntity("on", 1) },
    });
    await 0;

    conn.mockEvent("subscribe_entities", {
      a: { "sensor.temp": modernEntity("20", 2) },
    });
    conn.mockEvent("subscribe_entities", { r: ["sensor.temp"] });
    await 0;

    assert.strictEqual(store.states.has("sensor.temp"), false);
    assert.strictEqual(calls.length, 1);

    // Same batch with another change must omit the transient entity.
    conn.mockEvent("subscribe_entities", {
      a: { "sensor.temp": modernEntity("21", 3) },
      c: { "light.kitchen": { "+": { s: "off", lc: 3 } } },
    });
    conn.mockEvent("subscribe_entities", { r: ["sensor.temp"] });
    await 0;

    assert.strictEqual(calls.length, 2);
    assert.deepStrictEqual([...calls[1].changed.keys()], ["light.kitchen"]);
  });

  it("publishes partial updates and clears batchReplace even when a message throws", async () => {
    const { store, calls } = record(conn);
    assert.throws(() => {
      conn.mockEvent("subscribe_entities", {
        a: { "light.kitchen": modernEntity("on", 1) },
        c: { "light.kitchen": { "-": { a: 123 as any } } },
      });
    }, TypeError);

    assert.strictEqual(store.ready, true);
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].replace, true);

    // A late subscriber still receives its initial replace after the partial snapshot.
    const late = record(conn);
    await tick();
    assert.strictEqual(late.calls.length, 1);
    assert.strictEqual(late.calls[0].replace, true);

    // Partial incremental update before a throw is still published.
    assert.throws(() => {
      conn.mockEvent("subscribe_entities", {
        a: { "switch.ac": modernEntity("off", 2) },
        c: { "light.kitchen": { "-": { a: 123 as any } } },
      });
    }, TypeError);
    assert.strictEqual(calls.length, 2);
    assert.deepStrictEqual([...calls[1].changed.keys()], ["switch.ac"]);
  });

  it("isolates throwing store listeners so later listeners still run", async () => {
    const error = new Error("boom");
    const store = getEntityStatesStore(conn);
    store.subscribe(() => {
      throw error;
    });
    const received: number[] = [];
    store.subscribe((states) => received.push(states.size));

    const rejections = await unhandledDuring(() => {
      conn.mockEvent("subscribe_entities", {
        a: { "light.kitchen": modernEntity("on", 1) },
      });
    });

    assert.deepStrictEqual(received, [1]);
    assert.deepStrictEqual(rejections, [error]);
  });
});

describe("subscribeEntityStates (deprecated wrapper)", () => {
  let conn: MockConnection;

  beforeEach(() => {
    conn = new MockConnection();
    conn.haVersion = "2022.4.0";
  });

  afterEach(() => {
    conn.fireEvent("disconnected");
  });

  it("publishes immutable records for snapshot, add, change and remove", () => {
    const snapshots: Record<string, any>[] = [];
    const unsub = subscribeEntityStates(conn, (states) =>
      snapshots.push(states),
    );
    const coll = entityStatesColl(conn);
    assert.throws(() => coll.refresh());

    conn.mockEvent("subscribe_entities", {
      a: { "light.kitchen": modernEntity("on", 1) },
    });
    conn.mockEvent("subscribe_entities", {
      a: { "switch.ac": modernEntity("off", 2) },
    });
    conn.mockEvent("subscribe_entities", {
      c: { "light.kitchen": { "+": { s: "off", lc: 3 } } },
    });
    conn.mockEvent("subscribe_entities", { r: ["switch.ac"] });

    assert.strictEqual(snapshots.length, 4);
    assert.deepStrictEqual(snapshots[0], {
      "light.kitchen": modernState("light.kitchen", "on", 1),
    });
    assert.deepStrictEqual(snapshots[1], {
      "light.kitchen": modernState("light.kitchen", "on", 1),
      "switch.ac": modernState("switch.ac", "off", 2),
    });
    assert.deepStrictEqual(snapshots[2], {
      "light.kitchen": modernState("light.kitchen", "off", 3),
      "switch.ac": modernState("switch.ac", "off", 2),
    });
    assert.deepStrictEqual(snapshots[3], {
      "light.kitchen": modernState("light.kitchen", "off", 3),
    });
    assert.strictEqual(coll.state, snapshots[3]);
    assert.strictEqual(new Set(snapshots).size, 4);

    unsub();
    // During the 5s grace period the store is still ready, so coll.state still reads it.
    assert.deepStrictEqual(coll.state, snapshots[3]);
    conn.fireEvent("disconnected");
    assert.strictEqual(coll.state, undefined);
  });

  it("shares the store without breaking active store listeners on legacy unsubscribe", async () => {
    const storeCalls: number[] = [];
    const store = getEntityStatesStore(conn, { batchUpdates: true });
    store.subscribe((states) => storeCalls.push(states.size));

    conn.mockEvent("subscribe_entities", {
      a: { "light.kitchen": modernEntity("on", 1) },
    });
    await 0;
    assert.deepStrictEqual(storeCalls, [1]);

    // coll.state works even when only store listeners are active, and caches
    // the built record until the next store change.
    const coll = entityStatesColl(conn);
    const cachedBefore = coll.state;
    assert.deepStrictEqual(cachedBefore, {
      "light.kitchen": modernState("light.kitchen", "on", 1),
    });
    assert.strictEqual(coll.state, cachedBefore);

    const legacyCalls: Record<string, any>[] = [];
    const unsubLegacy = subscribeEntityStates(
      conn,
      (states) => legacyCalls.push(states),
      { batchUpdates: true },
    );
    await tick();
    assert.strictEqual(legacyCalls.length, 1);
    assert.strictEqual(legacyCalls[0]["light.kitchen"].state, "on");

    // Late second legacy subscriber gets the current record async.
    const secondCalls: Record<string, any>[] = [];
    const unsubSecond = subscribeEntityStates(conn, (states) =>
      secondCalls.push(states),
    );
    await tick();
    assert.strictEqual(secondCalls.length, 1);
    assert.strictEqual(secondCalls[0], legacyCalls[0]);

    // Unsubscribing all legacy listeners detaches without tearing down the store.
    unsubLegacy();
    unsubSecond();

    conn.mockEvent("subscribe_entities", {
      a: { "switch.ac": modernEntity("off", 2) },
    });
    // coll.state reflects batched updates before the microtask flush too.
    assert.strictEqual(coll.state["switch.ac"].state, "off");
    await 0;
    assert.deepStrictEqual(storeCalls, [1, 2]);
    assert.strictEqual(legacyCalls.length, 1);
    assert.strictEqual(store.states.size, 2);
    const cachedAfter = coll.state;
    assert.strictEqual(cachedAfter["switch.ac"].state, "off");
    assert.notStrictEqual(cachedAfter, cachedBefore);
    assert.strictEqual(coll.state, cachedAfter);
  });

  it("reflects batched updates on coll.state before flush when legacy listener is active", async () => {
    const snapshots: Record<string, any>[] = [];
    subscribeEntityStates(conn, (states) => snapshots.push(states), {
      batchUpdates: true,
    });
    const coll = entityStatesColl(conn);

    conn.mockEvent("subscribe_entities", {
      a: { "light.kitchen": modernEntity("on", 1) },
    });
    await 0;
    assert.strictEqual(snapshots.length, 1);
    assert.strictEqual(coll.state, snapshots[0]);

    conn.mockEvent("subscribe_entities", {
      c: { "light.kitchen": { "+": { s: "off", lc: 2 } } },
    });
    assert.strictEqual(snapshots.length, 1);
    assert.strictEqual(coll.state["light.kitchen"].state, "off");
    await 0;
    assert.strictEqual(snapshots.length, 2);
    assert.strictEqual(coll.state, snapshots[1]);
  });

  it("handles unsubscribe + resubscribe and throwing listeners in legacy wrapper", async () => {
    const error = new Error("legacy boom");
    const resubCalls: unknown[] = [];
    const siblingCalls: unknown[] = [];
    let unsubFirst: (() => void) | undefined;

    unsubFirst = subscribeEntityStates(conn, () => {
      unsubFirst!();
      subscribeEntityStates(conn, (states) => resubCalls.push(states));
      throw error;
    });
    subscribeEntityStates(conn, (states) => siblingCalls.push(states));

    let resubSyncCount = -1;
    const rejections = await unhandledDuring(() => {
      conn.mockEvent("subscribe_entities", {
        a: { "light.kitchen": modernEntity("on", 1) },
      });
      resubSyncCount = resubCalls.length;
    });

    assert.strictEqual(resubSyncCount, 0);
    assert.strictEqual(siblingCalls.length, 1);
    assert.strictEqual((siblingCalls[0] as any)["light.kitchen"].state, "on");
    assert.deepStrictEqual(rejections, [error]);

    await tick();
    assert.strictEqual(resubCalls.length, 1);
    assert.strictEqual((resubCalls[0] as any)["light.kitchen"].state, "on");

    // Single legacy listener unsubscribing (resetting current) and resubscribing
    // must not deliver undefined to the new listener.
    const conn2 = new MockConnection();
    conn2.haVersion = "2022.4.0";
    const soloResubCalls: unknown[] = [];
    let unsubSolo: (() => void) | undefined;
    unsubSolo = subscribeEntityStates(conn2, () => {
      unsubSolo!();
      subscribeEntityStates(conn2, (states) => soloResubCalls.push(states));
    });
    conn2.mockEvent("subscribe_entities", {
      a: { "light.kitchen": modernEntity("on", 1) },
    });
    assert.strictEqual(soloResubCalls.length, 0);
    await tick();
    assert.strictEqual(soloResubCalls.length, 1);
    assert.strictEqual((soloResubCalls[0] as any)["light.kitchen"].state, "on");
    conn2.fireEvent("disconnected");
  });
});
