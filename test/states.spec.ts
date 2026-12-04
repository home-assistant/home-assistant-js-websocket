import * as assert from "assert";

import { entityStatesColl, subscribeEntityStates } from "../dist/states.js";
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
});
