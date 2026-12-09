import * as assert from "assert";

import {
  type EntityStatesStoreOptions,
  getEntityStatesStore,
} from "../dist/states.js";
import { MockConnection } from "./util.ts";

const MOCK_LIGHT = {
  entity_id: "light.kitchen",
  state: "on",
};

const MOCK_SWITCH = {
  entity_id: "switch.ac",
  state: "off",
};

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

describe("getEntityStatesStore legacy", () => {
  let conn: MockConnection;

  beforeEach(() => {
    conn = new MockConnection();
    conn.haVersion = "2022.3.0";
    conn.mockResponse("get_states", [MOCK_LIGHT, MOCK_SWITCH]);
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
  });
});

describe("getEntityStatesStore", () => {
  let conn: MockConnection;

  beforeEach(() => {
    conn = new MockConnection();
    conn.haVersion = "2022.4.0";
  });

  it("caches one store per connection", () => {
    assert.strictEqual(getEntityStatesStore(conn), getEntityStatesStore(conn));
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

  it("tears down immediately after the last unsubscribe and ignores late messages", async () => {
    const { store, calls, unsub } = record(conn, { batchUpdates: true });
    conn.mockEvent("subscribe_entities", {
      a: { "light.kitchen": modernEntity("on", 1) },
    });
    await 0;

    conn.mockEvent("subscribe_entities", {
      c: { "light.kitchen": { "+": { s: "off" } } },
    });
    unsub();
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

  it("delivers the initial replace to a late subscriber before any diff", async () => {
    const first = record(conn);
    conn.mockEvent("subscribe_entities", {
      a: { "light.kitchen": modernEntity("on", 1) },
    });
    await 0;

    const late = record(conn);
    conn.mockEvent("subscribe_entities", {
      c: { "light.kitchen": { "+": { s: "off" } } },
    });
    await 0;
    assert.strictEqual(late.calls.length, 0);
    assert.strictEqual(first.calls.length, 2);

    await tick();
    assert.deepStrictEqual(late.calls, [
      { replace: true, changed: new Map(), ids: ["light.kitchen"] },
    ]);
    assert.strictEqual(late.store.states.get("light.kitchen")!.state, "off");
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
});
