import * as assert from "assert";

import {
  entityStatesColl,
  flushEntityStates,
  subscribeEntityStates,
} from "../dist/states.js";
import { MockConnection, AwaitableEvent } from "./util.ts";

const MOCK_LIGHT = {
  entity_id: "light.kitchen",
  state: "on",
};

const MOCK_SWITCH = {
  entity_id: "switch.ac",
  state: "off",
};

const MOCK_ENTITIES = [MOCK_LIGHT, MOCK_SWITCH];
const MOCK_CONTEXT = {
  id: "abc123",
  parent_id: null,
  user_id: null,
};

const modernEntity = (entity_id: string, state: string, lc: number) => ({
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

describe("subscribeEntityStates legacy", () => {
  let conn: MockConnection;
  let awaitableEvent: AwaitableEvent;

  beforeEach(() => {
    conn = new MockConnection();
    conn.haVersion = "2022.3.0";
    conn.mockResponse("get_states", MOCK_ENTITIES);
    awaitableEvent = new AwaitableEvent();
  });

  it("should load initial entities", async () => {
    awaitableEvent.prime();
    subscribeEntityStates(conn, awaitableEvent.set);

    const entities = await awaitableEvent.wait();
    assert.deepStrictEqual(entities, {
      [MOCK_LIGHT.entity_id]: MOCK_LIGHT,
      [MOCK_SWITCH.entity_id]: MOCK_SWITCH,
    });
  });

  it("should handle state changed with updated state", async () => {
    subscribeEntityStates(conn, awaitableEvent.set);

    await 0;
    await 0;
    await 0;

    awaitableEvent.prime();

    conn.mockEvent("state_changed", {
      data: {
        entity_id: "light.kitchen",
        new_state: {
          entity_id: "light.kitchen",
          state: "off",
        },
      },
    });

    const entities = await awaitableEvent.wait();

    assert.deepEqual(entities, {
      [MOCK_SWITCH.entity_id]: MOCK_SWITCH,
      "light.kitchen": {
        entity_id: "light.kitchen",
        state: "off",
      },
    });
  });

  it("should handle state changed with new state", async () => {
    subscribeEntityStates(conn, awaitableEvent.set);

    await 0;
    await 0;
    await 0;

    awaitableEvent.prime();

    conn.mockEvent("state_changed", {
      data: {
        entity_id: "light.living_room",
        new_state: {
          entity_id: "light.living_room",
          state: "off",
        },
      },
    });

    const entities = await awaitableEvent.wait();

    assert.deepEqual(entities, {
      [MOCK_SWITCH.entity_id]: MOCK_SWITCH,
      [MOCK_LIGHT.entity_id]: MOCK_LIGHT,
      "light.living_room": {
        entity_id: "light.living_room",
        state: "off",
      },
    });
  });

  it("should handle state changed with removed state", async () => {
    subscribeEntityStates(conn, awaitableEvent.set);

    await 0;
    await 0;
    await 0;

    awaitableEvent.prime();

    conn.mockEvent("state_changed", {
      data: {
        entity_id: "light.kitchen",
        new_state: null,
      },
    });

    const entities = await awaitableEvent.wait();

    assert.deepEqual(entities, {
      [MOCK_SWITCH.entity_id]: MOCK_SWITCH,
    });
  });
});

describe("subscribeEntityStates", () => {
  let conn: MockConnection;
  let awaitableEvent: AwaitableEvent;

  beforeEach(() => {
    conn = new MockConnection();
    conn.haVersion = "2022.4.0";
    awaitableEvent = new AwaitableEvent();
  });

  it("should load initial entities", async () => {
    awaitableEvent.prime();
    subscribeEntityStates(conn, awaitableEvent.set);

    conn.mockEvent("subscribe_entities", {
      a: {
        [MOCK_LIGHT.entity_id]: modernEntity(MOCK_LIGHT.entity_id, "on", 1),
        [MOCK_SWITCH.entity_id]: modernEntity(MOCK_SWITCH.entity_id, "off", 2),
      },
      c: {},
    });

    const entities = await awaitableEvent.wait();

    assert.deepStrictEqual(entities, {
      [MOCK_LIGHT.entity_id]: modernState(MOCK_LIGHT.entity_id, "on", 1),
      [MOCK_SWITCH.entity_id]: modernState(MOCK_SWITCH.entity_id, "off", 2),
    });
  });

  it("should publish every message by default", () => {
    const updates: unknown[] = [];
    subscribeEntityStates(conn, (entities) => updates.push(entities));

    conn.mockEvent("subscribe_entities", {
      a: {
        [MOCK_LIGHT.entity_id]: modernEntity(MOCK_LIGHT.entity_id, "on", 1),
      },
    });
    conn.mockEvent("subscribe_entities", {
      c: { [MOCK_LIGHT.entity_id]: { "+": { s: "off", lc: 2 } } },
    });

    assert.deepStrictEqual(updates, [
      { [MOCK_LIGHT.entity_id]: modernState(MOCK_LIGHT.entity_id, "on", 1) },
      { [MOCK_LIGHT.entity_id]: modernState(MOCK_LIGHT.entity_id, "off", 2) },
    ]);
  });

  it("should publish messages from the same task as one update when batching", async () => {
    const updates: unknown[] = [];
    subscribeEntityStates(conn, (entities) => updates.push(entities), {
      batchUpdates: true,
    });

    conn.mockEvent("subscribe_entities", {
      a: {
        [MOCK_LIGHT.entity_id]: modernEntity(MOCK_LIGHT.entity_id, "on", 1),
        [MOCK_SWITCH.entity_id]: modernEntity(MOCK_SWITCH.entity_id, "off", 2),
      },
    });
    conn.mockEvent("subscribe_entities", {
      c: { [MOCK_LIGHT.entity_id]: { "+": { s: "off", lc: 3 } } },
    });
    conn.mockEvent("subscribe_entities", {
      c: { [MOCK_SWITCH.entity_id]: { "+": { s: "on", lc: 4 } } },
    });

    await Promise.resolve();

    assert.deepStrictEqual(updates, [
      {
        [MOCK_LIGHT.entity_id]: modernState(MOCK_LIGHT.entity_id, "off", 3),
        [MOCK_SWITCH.entity_id]: modernState(MOCK_SWITCH.entity_id, "on", 4),
      },
    ]);
  });

  it("should update the store state before batched subscribers are called", async () => {
    const updates: unknown[] = [];
    subscribeEntityStates(conn, (entities) => updates.push(entities), {
      batchUpdates: true,
    });

    conn.mockEvent("subscribe_entities", {
      a: {
        [MOCK_LIGHT.entity_id]: modernEntity(MOCK_LIGHT.entity_id, "on", 1),
      },
    });

    assert.deepStrictEqual(entityStatesColl(conn).state, {
      [MOCK_LIGHT.entity_id]: modernState(MOCK_LIGHT.entity_id, "on", 1),
    });
    assert.strictEqual(updates.length, 0);

    await Promise.resolve();

    assert.strictEqual(updates.length, 1);
  });

  it("should skip no-op batches but publish empty snapshots", async () => {
    const updates: unknown[] = [];
    subscribeEntityStates(conn, (entities) => updates.push(entities), {
      batchUpdates: true,
    });
    const coll = entityStatesColl(conn);

    conn.mockEvent("subscribe_entities", {});
    await Promise.resolve();
    assert.deepStrictEqual(updates, [{}]);
    const initial = coll.state;

    conn.mockEvent("subscribe_entities", {});
    conn.mockEvent("subscribe_entities", { a: {}, r: [], c: {} });
    conn.mockEvent("subscribe_entities", { r: ["sensor.unknown"] });
    await Promise.resolve();
    assert.strictEqual(updates.length, 1);
    assert.strictEqual(coll.state, initial);

    conn.mockEvent("subscribe_entities", {
      a: {
        [MOCK_LIGHT.entity_id]: modernEntity(MOCK_LIGHT.entity_id, "on", 1),
      },
    });
    const pending = coll.state;
    assert.notStrictEqual(pending, initial);
    conn.mockEvent("subscribe_entities", {
      c: { [MOCK_LIGHT.entity_id]: { "+": { s: "off", lc: 2 } } },
    });
    assert.strictEqual(coll.state, pending);
    assert.deepStrictEqual(initial, {});
    await Promise.resolve();
    assert.strictEqual(updates.length, 2);
    assert.deepStrictEqual(coll.state, {
      [MOCK_LIGHT.entity_id]: modernState(MOCK_LIGHT.entity_id, "off", 2),
    });

    conn.fireEvent("ready");
    conn.mockEvent("subscribe_entities", {});
    await Promise.resolve();
    assert.strictEqual(updates.length, 3);
    assert.deepStrictEqual(coll.state, {});
  });

  it("should replace a pending batch with a snapshot after reconnect", async () => {
    const updates: unknown[] = [];
    subscribeEntityStates(conn, (entities) => updates.push(entities), {
      batchUpdates: true,
    });
    conn.mockEvent("subscribe_entities", {
      a: {
        [MOCK_LIGHT.entity_id]: modernEntity(MOCK_LIGHT.entity_id, "on", 1),
      },
    });
    conn.fireEvent("ready");
    conn.mockEvent("subscribe_entities", {});
    await Promise.resolve();

    assert.deepStrictEqual(updates, [{}]);
    assert.deepStrictEqual(entityStatesColl(conn).state, {});
  });

  it("should not restore states torn down during a batch", async () => {
    const unsubscribe = subscribeEntityStates(conn, () => undefined, {
      batchUpdates: true,
    });
    unsubscribe();

    conn.mockEvent("subscribe_entities", {
      a: {
        [MOCK_LIGHT.entity_id]: modernEntity(MOCK_LIGHT.entity_id, "on", 1),
      },
    });
    conn.fireEvent("disconnected");

    await Promise.resolve();

    assert.strictEqual(entityStatesColl(conn).state, undefined);
  });

  it("should not apply a later snapshot on top of a message that failed", () => {
    const updates: unknown[] = [];
    subscribeEntityStates(conn, (entities) => updates.push(entities));

    conn.mockEvent("subscribe_entities", {
      a: {
        [MOCK_LIGHT.entity_id]: modernEntity(MOCK_LIGHT.entity_id, "on", 1),
        [MOCK_SWITCH.entity_id]: modernEntity(MOCK_SWITCH.entity_id, "off", 1),
      },
    });
    assert.throws(() =>
      conn.mockEvent("subscribe_entities", {
        c: { [MOCK_LIGHT.entity_id]: { "-": { a: 5 } } },
      }),
    );
    conn.fireEvent("ready");
    conn.mockEvent("subscribe_entities", {
      a: {
        [MOCK_LIGHT.entity_id]: modernEntity(MOCK_LIGHT.entity_id, "on", 2),
      },
    });

    assert.deepStrictEqual(updates[updates.length - 1], {
      [MOCK_LIGHT.entity_id]: modernState(MOCK_LIGHT.entity_id, "on", 2),
    });
  });

  it("should warn when batchUpdates does not match the existing collection", () => {
    const warn = console.warn;
    const warnings: unknown[][] = [];
    console.warn = (...args: unknown[]) => {
      warnings.push(args);
    };
    try {
      entityStatesColl(conn, { batchUpdates: true });
      entityStatesColl(conn);
      entityStatesColl(conn, { batchUpdates: true });
      assert.strictEqual(warnings.length, 0);
      entityStatesColl(conn, { batchUpdates: false });
      assert.strictEqual(warnings.length, 1);
    } finally {
      console.warn = warn;
    }
  });

  it("should replace state from full snapshot after reconnect", async () => {
    subscribeEntityStates(conn, awaitableEvent.set);

    awaitableEvent.prime();
    conn.mockEvent("subscribe_entities", {
      a: {
        [MOCK_LIGHT.entity_id]: modernEntity(MOCK_LIGHT.entity_id, "on", 1),
        "sensor.ghost_probe": modernEntity("sensor.ghost_probe", "1", 2),
      },
      c: {},
    });

    await awaitableEvent.wait();

    awaitableEvent.prime();
    conn.fireEvent("ready");
    conn.mockEvent("subscribe_entities", {
      a: {
        [MOCK_LIGHT.entity_id]: modernEntity(MOCK_LIGHT.entity_id, "on", 3),
      },
      c: {},
    });

    const entities = await awaitableEvent.wait();

    assert.deepStrictEqual(entities, {
      [MOCK_LIGHT.entity_id]: modernState(MOCK_LIGHT.entity_id, "on", 3),
    });
  });

  const addLight = (s: string, lc: number, extra?: Record<string, any>) =>
    conn.mockEvent("subscribe_entities", {
      a: {
        [MOCK_LIGHT.entity_id]: modernEntity(MOCK_LIGHT.entity_id, s, lc),
        ...extra,
      },
    });
  const changeLight = (s: string, lc: number) =>
    conn.mockEvent("subscribe_entities", {
      c: { [MOCK_LIGHT.entity_id]: { "+": { s, lc } } },
    });

  it("should publish every message by default", () => {
    const updates: unknown[] = [];
    subscribeEntityStates(conn, (entities) => updates.push(entities));
    addLight("on", 1);
    changeLight("off", 2);

    assert.deepStrictEqual(updates, [
      { [MOCK_LIGHT.entity_id]: modernState(MOCK_LIGHT.entity_id, "on", 1) },
      { [MOCK_LIGHT.entity_id]: modernState(MOCK_LIGHT.entity_id, "off", 2) },
    ]);
  });

  describe("throttling", () => {
    let now = 1000;
    let nextId = 0;
    let timers = new Map<number, { fn: () => void; at: number }>();
    const real = {
      now: Date.now,
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
    };

    const advance = (ms: number) => {
      const until = now + ms;
      for (;;) {
        const due = [...timers]
          .filter(([, t]) => t.at <= until)
          .sort(([aId, a], [bId, b]) => a.at - b.at || aId - bId)[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].fn();
      }
      now = until;
    };

    beforeEach(() => {
      now = 1000;
      nextId = 0;
      timers = new Map();
      Date.now = () => now;
      (globalThis as any).setTimeout = (fn: () => void, ms = 0) => {
        timers.set(++nextId, { fn, at: now + ms });
        return nextId;
      };
      (globalThis as any).clearTimeout = (id: number) => timers.delete(id);
    });

    afterEach(() => {
      Date.now = real.now;
      globalThis.setTimeout = real.setTimeout;
      globalThis.clearTimeout = real.clearTimeout;
    });

    it("should batch same-task messages when throttleMs is 0 and keep coll.state fresh", async () => {
      const updates: unknown[] = [];
      subscribeEntityStates(conn, (s) => updates.push(s), { throttleMs: 0 });
      addLight("on", 1);
      changeLight("off", 2);

      const expected = {
        [MOCK_LIGHT.entity_id]: modernState(MOCK_LIGHT.entity_id, "off", 2),
      };
      assert.strictEqual(updates.length, 0);
      assert.deepStrictEqual(entityStatesColl(conn).state, expected);

      await Promise.resolve();
      assert.deepStrictEqual(updates, [expected]);
    });

    it("should skip no-op updates when throttling and let throttleMs override batching", async () => {
      const updates: unknown[] = [];
      subscribeEntityStates(conn, (s) => updates.push(s), {
        batchUpdates: true,
        throttleMs: 100,
      });
      addLight("on", 1);
      await Promise.resolve();
      const initial = entityStatesColl(conn).state;

      conn.mockEvent("subscribe_entities", {});
      conn.mockEvent("subscribe_entities", { r: ["sensor.unknown"] });
      advance(100);
      assert.strictEqual(updates.length, 1);
      assert.strictEqual(entityStatesColl(conn).state, initial);

      changeLight("off", 2);
      await Promise.resolve();
      changeLight("on", 3);
      await Promise.resolve();
      assert.strictEqual(updates.length, 2);
      advance(100);
      assert.strictEqual(updates.length, 3);
    });

    it("should throttle incremental updates on leading and trailing edge", async () => {
      const updates: unknown[] = [];
      subscribeEntityStates(conn, (s) => updates.push(s), {
        throttleMs: 100,
      });
      addLight("on", 1);
      await Promise.resolve();

      advance(100);
      changeLight("off", 2);
      await Promise.resolve();
      assert.strictEqual(updates.length, 2);

      advance(20);
      changeLight("on", 3);
      changeLight("off", 4);
      await Promise.resolve();
      assert.strictEqual(updates.length, 2);

      advance(79);
      assert.strictEqual(updates.length, 2);
      advance(1);
      assert.deepStrictEqual(updates[2], {
        [MOCK_LIGHT.entity_id]: modernState(MOCK_LIGHT.entity_id, "off", 4),
      });
    });

    it("should support dynamic throttleMs including Infinity and flushEntityStates", async () => {
      let delay = Infinity;
      const updates: unknown[] = [];
      subscribeEntityStates(conn, (s) => updates.push(s), {
        throttleMs: () => delay,
      });
      addLight("on", 1);
      await Promise.resolve();
      assert.strictEqual(updates.length, 1);

      changeLight("off", 2);
      advance(1000);
      assert.strictEqual(updates.length, 1);

      flushEntityStates(conn);
      flushEntityStates(conn);
      assert.strictEqual(updates.length, 2);

      delay = 100;
      changeLight("on", 3);
      delay = 500;
      advance(100);
      assert.strictEqual(updates.length, 2);
      assert.strictEqual(timers.size, 1);
      delay = 150;
      changeLight("off", 4);
      advance(50);
      assert.strictEqual(updates.length, 3);

      delay = Infinity;
      changeLight("on", 5);
      advance(500);
      assert.strictEqual(updates.length, 3);

      delay = 0;
      changeLight("off", 6);
      await Promise.resolve();
      assert.deepStrictEqual(updates[3], {
        [MOCK_LIGHT.entity_id]: modernState(MOCK_LIGHT.entity_id, "off", 6),
      });
    });

    it("should not restore states torn down during a pending batch and clear timers", async () => {
      const updates: unknown[] = [];
      const unsub = subscribeEntityStates(conn, (s) => updates.push(s), {
        throttleMs: 100,
      });
      addLight("on", 1);
      await Promise.resolve();
      changeLight("off", 2);
      assert.strictEqual(timers.size, 1);

      unsub();
      conn.fireEvent("disconnected");
      flushEntityStates(conn);
      await Promise.resolve();

      assert.strictEqual(timers.size, 0);
      advance(200);
      assert.strictEqual(entityStatesColl(conn).state, undefined);
      assert.strictEqual(updates.length, 1);
    });

    it("should reset pending batch on reconnect and flush snapshot immediately", async () => {
      const updates: unknown[] = [];
      subscribeEntityStates(conn, (s) => updates.push(s), {
        throttleMs: 500,
      });
      addLight("on", 1, {
        "sensor.ghost_probe": modernEntity("sensor.ghost_probe", "1", 2),
      });
      await Promise.resolve();
      changeLight("off", 3);
      assert.strictEqual(timers.size, 1);

      conn.fireEvent("ready");
      assert.strictEqual(timers.size, 0);
      addLight("on", 4);
      await Promise.resolve();

      assert.strictEqual(updates.length, 2);
      assert.deepStrictEqual(updates[1], {
        [MOCK_LIGHT.entity_id]: modernState(MOCK_LIGHT.entity_id, "on", 4),
      });
    });

    it("should warn when throttleMs does not match the existing collection", () => {
      const warn = console.warn;
      const warnings: unknown[][] = [];
      console.warn = (...args: unknown[]) => warnings.push(args);
      try {
        entityStatesColl(conn, { throttleMs: 100 });
        entityStatesColl(conn);
        entityStatesColl(conn, { throttleMs: 100 });
        assert.strictEqual(warnings.length, 0);
        entityStatesColl(conn, { throttleMs: 200 });
        assert.strictEqual(warnings.length, 1);
      } finally {
        console.warn = warn;
      }
    });
  });

  it("should rebuild attributes on removal, let toRemove win, preserve __proto__, and throw on non-iterable toRemove.a", () => {
    const coll = entityStatesColl(conn);
    const states: any[] = [];
    coll.subscribe((state) => states.push(state));

    const initialAttrs = JSON.parse(
      '{"brightness":100,"color":"red","__proto__":{"safe":true}}',
    );
    conn.mockEvent("subscribe_entities", {
      a: {
        [MOCK_LIGHT.entity_id]: {
          ...modernEntity(MOCK_LIGHT.entity_id, "on", 1),
          a: initialAttrs,
        },
      },
      c: {},
    });

    conn.mockEvent("subscribe_entities", {
      c: {
        [MOCK_LIGHT.entity_id]: {
          "+": { a: { brightness: 200, mode: "warm" } },
          "-": { a: ["color", "brightness"] },
        },
      },
    });

    const attrs = coll.state[MOCK_LIGHT.entity_id].attributes;
    assert.strictEqual(Object.getPrototypeOf(attrs), Object.prototype);
    assert.ok(Object.prototype.hasOwnProperty.call(attrs, "__proto__"));
    assert.deepStrictEqual(attrs["__proto__"], { safe: true });
    assert.deepStrictEqual(Object.keys(attrs).sort(), ["__proto__", "mode"]);
    assert.strictEqual(attrs.mode, "warm");
    assert.strictEqual(initialAttrs.brightness, 100);

    assert.throws(() => {
      conn.mockEvent("subscribe_entities", {
        c: { [MOCK_LIGHT.entity_id]: { "-": { a: 123 as any } } },
      });
    }, TypeError);
    assert.strictEqual(states.length, 2);
  });

  it("should skip no-op incremental updates but publish empty snapshots on replace", () => {
    const coll = entityStatesColl(conn);
    const states: any[] = [];
    coll.subscribe((state) => states.push(state));

    conn.mockEvent("subscribe_entities", {});
    assert.strictEqual(states.length, 1);
    assert.deepStrictEqual(coll.state, {});

    conn.mockEvent("subscribe_entities", {
      a: {
        [MOCK_LIGHT.entity_id]: modernEntity(MOCK_LIGHT.entity_id, "on", 1),
      },
      c: {},
    });
    const prevState = coll.state;

    conn.mockEvent("subscribe_entities", {});
    conn.mockEvent("subscribe_entities", { a: {}, r: [], c: {} });
    conn.mockEvent("subscribe_entities", { r: ["sensor.unknown"] });
    assert.strictEqual(states.length, 2);
    assert.strictEqual(coll.state, prevState);

    const origWarn = console.warn;
    const warnings: any[][] = [];
    console.warn = (...args: any[]) => warnings.push(args);
    try {
      conn.mockEvent("subscribe_entities", {
        c: { "sensor.unknown": { "+": { s: "on" } } },
      });
    } finally {
      console.warn = origWarn;
    }

    assert.deepStrictEqual(warnings, [
      ["Received state update for unknown entity", "sensor.unknown"],
    ]);
    assert.strictEqual(states.length, 2);
    assert.strictEqual(coll.state, prevState);
  });
});
