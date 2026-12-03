import * as assert from "assert";

import {
  entityStatesColl,
  subscribeEntityState,
  subscribeEntityStates,
  subscribeEntityStatesDelta,
} from "../dist/states.js";
import { applyUpdates } from "../dist/state_updates.js";
import type { HassEntityState, HassEntityStates } from "../dist/types.js";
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

  it("reuses last_changed when lu equals lc or is omitted, and formats distinct lu", () => {
    let latest: HassEntityStates | undefined;
    const unsub = subscribeEntityStates(conn, (states) => {
      latest = states;
    });

    conn.mockEvent("subscribe_entities", {
      a: {
        "sensor.same": {
          s: "1",
          a: {},
          c: "ctx-same",
          lc: 1700000000.123,
          lu: 1700000000.123,
        },
        "sensor.omitted": {
          s: "2",
          a: {},
          c: "ctx-omitted",
          lc: 1700000001.5,
        },
        "sensor.diff": {
          s: "3",
          a: {},
          c: MOCK_CONTEXT,
          lc: 1700000002.25,
          lu: 1700000005.75,
        },
      },
    });

    assert.ok(latest);
    assert.strictEqual(
      latest["sensor.same"].last_updated,
      latest["sensor.same"].last_changed,
    );
    assert.strictEqual(
      latest["sensor.same"].last_changed,
      new Date(1700000000.123 * 1000).toISOString(),
    );
    assert.deepStrictEqual(latest["sensor.same"].context, {
      id: "ctx-same",
      parent_id: null,
      user_id: null,
    });
    assert.strictEqual(
      latest["sensor.omitted"].last_updated,
      latest["sensor.omitted"].last_changed,
    );
    assert.strictEqual(
      latest["sensor.diff"].last_changed,
      new Date(1700000002.25 * 1000).toISOString(),
    );
    assert.strictEqual(
      latest["sensor.diff"].last_updated,
      new Date(1700000005.75 * 1000).toISOString(),
    );
    unsub();
  });

  it("rebuilds attributes on removal and keeps removal precedence over additions", () => {
    let latest: HassEntityStates | undefined;
    const unsub = subscribeEntityStates(conn, (states) => {
      latest = states;
    });

    conn.mockEvent("subscribe_entities", {
      a: {
        "light.kitchen": {
          s: "on",
          a: { a: 1, b: 2, c: 3, d: 4, e: 5 },
          c: "c1",
          lc: 10,
        },
      },
    });

    // Remove 1 key while adding & conflicting with the same key (removal must win)
    conn.mockEvent("subscribe_entities", {
      c: {
        "light.kitchen": {
          "+": { a: { b: 99, f: 6 }, lu: 11 },
          "-": { a: ["b"] },
        },
      },
    });
    assert.deepStrictEqual(latest!["light.kitchen"].attributes, {
      a: 1,
      c: 3,
      d: 4,
      e: 5,
      f: 6,
    });

    // Remove 2 keys while adding & conflicting
    conn.mockEvent("subscribe_entities", {
      c: {
        "light.kitchen": {
          "+": { a: { c: 30, g: 7 } },
          "-": { a: ["a", "c"] },
        },
      },
    });
    assert.deepStrictEqual(latest!["light.kitchen"].attributes, {
      d: 4,
      e: 5,
      f: 6,
      g: 7,
    });

    // Remove 3+ keys (Set path) while adding & conflicting
    conn.mockEvent("subscribe_entities", {
      c: {
        "light.kitchen": {
          "+": { a: { e: 50, h: 8 } },
          "-": { a: ["d", "e", "f"] },
        },
      },
    });
    assert.deepStrictEqual(latest!["light.kitchen"].attributes, {
      g: 7,
      h: 8,
    });

    // Empty remove array still clones cleanly
    const prevAttrs = latest!["light.kitchen"].attributes;
    conn.mockEvent("subscribe_entities", {
      c: {
        "light.kitchen": {
          "-": { a: [] },
        },
      },
    });
    assert.notStrictEqual(latest!["light.kitchen"].attributes, prevAttrs);
    assert.deepStrictEqual(latest!["light.kitchen"].attributes, { g: 7, h: 8 });

    // Own "__proto__" attribute is preserved as an own data property without mutating prototype
    conn.mockEvent("subscribe_entities", {
      a: {
        "sensor.proto": {
          s: "ok",
          a: JSON.parse('{"__proto__":{"injected":true},"other":1}'),
          c: "c1",
          lc: 12,
        },
      },
    });
    conn.mockEvent("subscribe_entities", {
      c: {
        "sensor.proto": {
          "-": { a: ["other"] },
        },
      },
    });
    const protoAttrs = latest!["sensor.proto"].attributes;
    assert.strictEqual(
      Object.prototype.hasOwnProperty.call(protoAttrs, "__proto__"),
      true,
    );
    assert.strictEqual(protoAttrs.injected, undefined);
    assert.deepStrictEqual(Object.keys(protoAttrs), ["__proto__"]);

    // Invalid non-iterable toRemove.a throws TypeError without corrupting store state
    const beforeThrow = entityStatesColl(conn).state;
    assert.throws(() => {
      conn.mockEvent("subscribe_entities", {
        c: {
          "light.kitchen": {
            "-": { a: 5 },
          },
        },
      });
    }, TypeError);
    assert.strictEqual(entityStatesColl(conn).state, beforeThrow);
    unsub();
  });

  it("skips copy and notification for incremental no-op updates while publishing empty initial snapshots", () => {
    const received: HassEntityStates[] = [];
    const unsub = subscribeEntityStates(conn, (states) => {
      received.push(states);
    });

    // Empty initial snapshot still publishes {} and flips replace = false
    conn.mockEvent("subscribe_entities", {});
    assert.strictEqual(received.length, 1);
    assert.deepStrictEqual(received[0], {});

    // Add one entity
    conn.mockEvent("subscribe_entities", {
      a: {
        "light.kitchen": modernEntity("light.kitchen", "on", 1),
      },
    });
    assert.strictEqual(received.length, 2);
    const snapshotRef = entityStatesColl(conn).state;

    // Empty incremental update -> no copy, no notification
    conn.mockEvent("subscribe_entities", {});
    conn.mockEvent("subscribe_entities", { c: {}, a: {}, r: [] });
    assert.strictEqual(received.length, 2);
    assert.strictEqual(entityStatesColl(conn).state, snapshotRef);

    // Removal of unknown entity -> no copy, no notification
    conn.mockEvent("subscribe_entities", { r: ["sensor.unknown"] });
    assert.strictEqual(received.length, 2);
    assert.strictEqual(entityStatesColl(conn).state, snapshotRef);

    // Update of only unknown entity in `c` -> warns, no copy, no notification
    const warned: unknown[][] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => warned.push(args);
    try {
      conn.mockEvent("subscribe_entities", {
        c: { "sensor.unknown": { "+": { s: "1" } } },
      });
    } finally {
      console.warn = origWarn;
    }
    assert.strictEqual(warned.length, 1);
    assert.strictEqual(received.length, 2);
    assert.strictEqual(entityStatesColl(conn).state, snapshotRef);

    unsub();
  });
});

describe("applyUpdates in-batch deduplication", () => {
  it("deduplicates clones across multiple updates without mutating pre-batch or caller objects", () => {
    const callerAttrs = { brightness: 100, color: "red" };
    const callerCtx = { id: "c0", parent_id: "p0", user_id: "u0" };

    const initialState: HassEntityStates = {};
    applyUpdates(initialState, {
      a: {
        "light.kitchen": {
          s: "on",
          a: callerAttrs,
          c: callerCtx,
          lc: 100,
        },
        "light.bedroom": {
          s: "off",
          a: { brightness: 0 },
          c: "c-bed",
          lc: 100,
        },
      },
    });

    const preBatchKitchen = initialState["light.kitchen"];
    const preBatchBedroom = initialState["light.bedroom"];
    const working: HassEntityStates = { ...initialState };
    const changedIds = new Set<string>();
    const clonedMask = new Map<string, number>();

    // Multiple changes to the same entities in a single batch
    applyUpdates(
      working,
      {
        c: {
          "light.kitchen": {
            "+": { s: "dim", a: { brightness: 50 }, c: "c1", lc: 101 },
          },
          "light.bedroom": {
            "+": { s: "on", a: { brightness: 80 }, c: "c-bed-1", lc: 101 },
          },
        },
      },
      changedIds,
      clonedMask,
    );

    const firstClonedKitchen = working["light.kitchen"];
    const firstClonedKitchenAttrs = firstClonedKitchen.attributes;
    const firstClonedKitchenCtx = firstClonedKitchen.context;

    applyUpdates(
      working,
      {
        c: {
          "light.kitchen": {
            "+": {
              s: "off",
              a: { brightness: 0 },
              c: { id: "c2", user_id: "u2" },
              lu: 102,
            },
          },
          "light.bedroom": {
            "+": { a: { extra: 1 } },
            "-": { a: ["brightness"] },
          },
        },
      },
      changedIds,
      clonedMask,
    );

    // Reused the already-cloned entity, attributes, and context on 2nd change in batch
    assert.strictEqual(working["light.kitchen"], firstClonedKitchen);
    assert.strictEqual(
      working["light.kitchen"].attributes,
      firstClonedKitchenAttrs,
    );
    assert.strictEqual(working["light.kitchen"].context, firstClonedKitchenCtx);

    // Pre-batch & caller objects were NEVER mutated
    assert.strictEqual(preBatchKitchen.state, "on");
    assert.deepStrictEqual(callerAttrs, { brightness: 100, color: "red" });
    assert.deepStrictEqual(callerCtx, {
      id: "c0",
      parent_id: "p0",
      user_id: "u0",
    });
    assert.strictEqual(preBatchBedroom.state, "off");

    // Final merged values are exact
    assert.strictEqual(working["light.kitchen"].state, "off");
    assert.deepStrictEqual(working["light.kitchen"].attributes, {
      brightness: 0,
      color: "red",
    });
    assert.deepStrictEqual(working["light.kitchen"].context, {
      id: "c2",
      parent_id: "p0",
      user_id: "u2",
    });
    assert.deepStrictEqual(working["light.bedroom"].attributes, { extra: 1 });
    assert.deepStrictEqual([...changedIds].sort(), [
      "light.bedroom",
      "light.kitchen",
    ]);

    // Caller-owned attributes/context on an entity added and then modified in the same batch are not mutated
    const addedAttrs = { k: 1 };
    const addedCtx = { id: "a1", parent_id: null, user_id: "u1" };
    applyUpdates(
      working,
      {
        a: {
          "sensor.new": { s: "1", a: addedAttrs, c: addedCtx, lc: 200 },
        },
      },
      changedIds,
      clonedMask,
    );
    applyUpdates(
      working,
      {
        c: {
          "sensor.new": {
            "+": { a: { k: 2 }, c: "a2" },
          },
        },
      },
      changedIds,
      clonedMask,
    );
    assert.deepStrictEqual(addedAttrs, { k: 1 });
    assert.deepStrictEqual(addedCtx, {
      id: "a1",
      parent_id: null,
      user_id: "u1",
    });
    assert.deepStrictEqual(working["sensor.new"].attributes, { k: 2 });
    assert.deepStrictEqual(working["sensor.new"].context, {
      id: "a2",
      parent_id: null,
      user_id: "u1",
    });
  });
});

class TrackingMockConnection extends MockConnection {
  subscribeMessageCalls = 0;
  subscribeMessageUnsubs = 0;
  subscribeEventsCalls = 0;
  subscribeEventsUnsubs = 0;

  async subscribeMessage<Result>(
    eventCallback: (result: Result) => void,
    subscribeMessage: { type: string },
  ) {
    this.subscribeMessageCalls++;
    await super.subscribeMessage(eventCallback, subscribeMessage);
    return () => {
      this.subscribeMessageUnsubs++;
      return Promise.resolve();
    };
  }

  async subscribeEvents<EventType>(
    eventCallback: (ev: EventType) => void,
    eventType?: string,
  ) {
    this.subscribeEventsCalls++;
    await super.subscribeEvents(eventCallback, eventType);
    return () => {
      this.subscribeEventsUnsubs++;
      return Promise.resolve();
    };
  }
}

describe("subscribeEntityStatesDelta", () => {
  let conn: TrackingMockConnection;

  beforeEach(() => {
    conn = new TrackingMockConnection();
    conn.haVersion = "2022.4.0";
  });

  it("delivers exact changedIds on initial snapshot, add, change, remove, and reconnect", () => {
    const events: Array<{ states: HassEntityStates; ids: string[] }> = [];
    const unsub = subscribeEntityStatesDelta(conn, (states, changedIds) => {
      events.push({ states, ids: [...changedIds].sort() });
    });

    conn.mockEvent("subscribe_entities", {
      a: {
        "light.kitchen": modernEntity("light.kitchen", "on", 1),
        "switch.ac": modernEntity("switch.ac", "off", 2),
      },
    });
    assert.strictEqual(events.length, 1);
    assert.deepStrictEqual(events[0].ids, ["light.kitchen", "switch.ac"]);

    // Incremental change
    conn.mockEvent("subscribe_entities", {
      c: { "light.kitchen": { "+": { s: "off", lc: 3 } } },
    });
    assert.strictEqual(events.length, 2);
    assert.deepStrictEqual(events[1].ids, ["light.kitchen"]);
    assert.strictEqual(events[1].states["light.kitchen"].state, "off");

    // Incremental add + remove
    conn.mockEvent("subscribe_entities", {
      a: { "sensor.temp": modernEntity("sensor.temp", "21", 4) },
      r: ["switch.ac"],
    });
    assert.strictEqual(events.length, 3);
    assert.deepStrictEqual(events[2].ids, ["sensor.temp", "switch.ac"]);
    assert.strictEqual(events[2].states["switch.ac"], undefined);

    // Reconnect snapshot removes sensor.temp and adds sensor.new
    conn.fireEvent("ready");
    conn.mockEvent("subscribe_entities", {
      a: {
        "light.kitchen": modernEntity("light.kitchen", "on", 5),
        "sensor.new": modernEntity("sensor.new", "ok", 5),
      },
    });
    assert.strictEqual(events.length, 4);
    assert.deepStrictEqual(events[3].ids, [
      "light.kitchen",
      "sensor.new",
      "sensor.temp",
    ]);

    unsub();
    conn.fireEvent("disconnected");
  });

  it("delivers initial state asynchronously to late subscribers and cancels if unsubscribed early", async () => {
    const unsubBase = subscribeEntityStates(conn, () => {});
    conn.mockEvent("subscribe_entities", {
      a: {
        "light.kitchen": modernEntity("light.kitchen", "on", 1),
        "switch.ac": modernEntity("switch.ac", "off", 2),
      },
    });

    // Late subscriber cancelled synchronously before timer fires -> never called
    const cancelledCalls: string[][] = [];
    const unsubCancelled = subscribeEntityStatesDelta(conn, (_, ids) => {
      cancelledCalls.push([...ids]);
    });
    unsubCancelled();

    // Late subscriber stays active -> called asynchronously with all current entity IDs
    const lateCalls: Array<{ states: HassEntityStates; ids: string[] }> = [];
    const unsubLate = subscribeEntityStatesDelta(conn, (states, ids) => {
      lateCalls.push({ states, ids: [...ids].sort() });
    });
    assert.strictEqual(lateCalls.length, 0);

    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.deepStrictEqual(cancelledCalls, []);
    assert.strictEqual(lateCalls.length, 1);
    assert.deepStrictEqual(lateCalls[0].ids, ["light.kitchen", "switch.ac"]);

    // Subsequent update delivers only the changed entity
    conn.mockEvent("subscribe_entities", {
      c: { "switch.ac": { "+": { s: "on", lc: 3 } } },
    });
    assert.strictEqual(lateCalls.length, 2);
    assert.deepStrictEqual(lateCalls[1].ids, ["switch.ac"]);

    // Still only 1 underlying subscribe_entities WS subscription
    assert.strictEqual(conn.subscribeMessageCalls, 1);

    unsubLate();
    unsubBase();
    conn.fireEvent("disconnected");
    await 0;
    assert.strictEqual(conn.subscribeMessageUnsubs, 1);
  });

  it("delivers full keys once when an incremental update arrives before a late subscriber timer fires", async () => {
    const unsubBase = subscribeEntityStates(conn, () => {});
    conn.mockEvent("subscribe_entities", {
      a: {
        "light.kitchen": modernEntity("light.kitchen", "on", 1),
        "switch.ac": modernEntity("switch.ac", "off", 2),
      },
    });

    const lateCalls: string[][] = [];
    const unsubLate = subscribeEntityStatesDelta(conn, (_, ids) => {
      lateCalls.push([...ids].sort());
    });

    // Event arrives synchronously before initial setTimeout(0) fires
    conn.mockEvent("subscribe_entities", {
      c: { "light.kitchen": { "+": { s: "off", lc: 3 } } },
    });
    assert.strictEqual(lateCalls.length, 1);
    assert.deepStrictEqual(lateCalls[0], ["light.kitchen", "switch.ac"]);

    // Timer must not fire a duplicate initial call
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.strictEqual(lateCalls.length, 1);

    unsubLate();
    unsubBase();
    conn.fireEvent("disconnected");
  });

  it("works on legacy Home Assistant (< 2022.4.0)", async () => {
    conn.haVersion = "2022.3.0";
    conn.mockResponse("get_states", MOCK_ENTITIES);

    const calls: string[][] = [];
    const unsub = subscribeEntityStatesDelta(conn, (_, ids) => {
      calls.push([...ids].sort());
    });

    await 0;
    await 0;
    assert.strictEqual(calls.length, 1);
    assert.deepStrictEqual(calls[0], ["light.kitchen", "switch.ac"]);

    conn.mockEvent("state_changed", {
      data: {
        entity_id: "light.kitchen",
        new_state: { entity_id: "light.kitchen", state: "off" },
      },
    });
    assert.strictEqual(calls.length, 2);
    assert.deepStrictEqual(calls[1], ["light.kitchen"]);

    conn.mockEvent("state_changed", {
      data: { entity_id: "light.kitchen", new_state: null },
    });
    assert.strictEqual(calls.length, 3);
    assert.deepStrictEqual(calls[2], ["light.kitchen"]);

    // Legacy reconnect replaces snapshot and includes disappeared switch.ac
    conn.mockResponse("get_states", [
      { entity_id: "sensor.fresh", state: "1" },
    ]);
    conn.fireEvent("ready");
    await 0;
    await 0;
    assert.strictEqual(calls.length, 4);
    assert.deepStrictEqual(calls[3], ["sensor.fresh", "switch.ac"]);

    unsub();
    conn.fireEvent("disconnected");
    await 0;
    assert.strictEqual(conn.subscribeEventsCalls, 1);
    assert.strictEqual(conn.subscribeEventsUnsubs, 1);
  });
});

describe("subscribeEntityState", () => {
  let conn: TrackingMockConnection;

  beforeEach(() => {
    conn = new TrackingMockConnection();
    conn.haVersion = "2022.4.0";
  });

  it("notifies selectively on add, change, and remove without firing on unrelated entities", () => {
    const lightEvents: Array<HassEntityState | undefined> = [];
    const switchEvents: Array<HassEntityState | undefined> = [];
    const missingEvents: Array<HassEntityState | undefined> = [];

    const u1 = subscribeEntityState(conn, "light.kitchen", (s) =>
      lightEvents.push(s),
    );
    const u2 = subscribeEntityState(conn, "switch.ac", (s) =>
      switchEvents.push(s),
    );
    const u3 = subscribeEntityState(conn, "sensor.future", (s) =>
      missingEvents.push(s),
    );

    // Single shared WS subscription for all entity subscribers
    assert.strictEqual(conn.subscribeMessageCalls, 1);

    conn.mockEvent("subscribe_entities", {
      a: {
        "light.kitchen": modernEntity("light.kitchen", "on", 1),
        "switch.ac": modernEntity("switch.ac", "off", 2),
      },
    });

    assert.strictEqual(lightEvents.length, 1);
    assert.strictEqual(lightEvents[0]?.state, "on");
    assert.strictEqual(switchEvents.length, 1);
    assert.strictEqual(switchEvents[0]?.state, "off");
    assert.strictEqual(missingEvents.length, 1);
    assert.strictEqual(missingEvents[0], undefined);

    // Unrelated entity changes -> neither switch nor missing should fire
    conn.mockEvent("subscribe_entities", {
      c: { "light.kitchen": { "+": { s: "off", lc: 3 } } },
    });
    assert.strictEqual(lightEvents.length, 2);
    assert.strictEqual(lightEvents[1]?.state, "off");
    assert.strictEqual(switchEvents.length, 1);
    assert.strictEqual(missingEvents.length, 1);

    // Missing entity gets added
    conn.mockEvent("subscribe_entities", {
      a: { "sensor.future": modernEntity("sensor.future", "42", 4) },
    });
    assert.strictEqual(missingEvents.length, 2);
    assert.strictEqual(missingEvents[1]?.state, "42");
    assert.strictEqual(lightEvents.length, 2);
    assert.strictEqual(switchEvents.length, 1);

    // Entity gets removed -> listener receives undefined
    conn.mockEvent("subscribe_entities", {
      r: ["sensor.future"],
    });
    assert.strictEqual(missingEvents.length, 3);
    assert.strictEqual(missingEvents[2], undefined);

    u1();
    u2();
    u3();
    conn.fireEvent("disconnected");
  });

  it("handles multiple listeners on the same entity and unsubscribing inside callbacks", () => {
    const callsA: Array<string | undefined> = [];
    const callsB: Array<string | undefined> = [];
    const callsC: Array<string | undefined> = [];

    let unsubA!: () => void;
    let unsubB!: () => void;
    let unsubC!: () => void;

    unsubA = subscribeEntityState(conn, "light.kitchen", (s) => {
      callsA.push(s?.state);
      if (s?.state === "off") {
        unsubA();
        unsubB();
      }
    });
    unsubB = subscribeEntityState(conn, "light.kitchen", (s) => {
      callsB.push(s?.state);
    });
    unsubC = subscribeEntityState(conn, "light.kitchen", (s) => {
      callsC.push(s?.state);
    });

    conn.mockEvent("subscribe_entities", {
      a: { "light.kitchen": modernEntity("light.kitchen", "on", 1) },
    });
    assert.deepStrictEqual(callsA, ["on"]);
    assert.deepStrictEqual(callsB, ["on"]);
    assert.deepStrictEqual(callsC, ["on"]);

    // A unsubscribes itself and B during dispatch; B must be skipped, C must still run
    conn.mockEvent("subscribe_entities", {
      c: { "light.kitchen": { "+": { s: "off", lc: 2 } } },
    });
    assert.deepStrictEqual(callsA, ["on", "off"]);
    assert.deepStrictEqual(callsB, ["on"]);
    assert.deepStrictEqual(callsC, ["on", "off"]);

    // Subsequent update only calls C
    conn.mockEvent("subscribe_entities", {
      c: { "light.kitchen": { "+": { s: "on", lc: 3 } } },
    });
    assert.deepStrictEqual(callsA, ["on", "off"]);
    assert.deepStrictEqual(callsB, ["on"]);
    assert.deepStrictEqual(callsC, ["on", "off", "on"]);

    // Double unsubscribe is safe and does not affect C
    unsubA();
    unsubA();
    conn.mockEvent("subscribe_entities", {
      c: { "light.kitchen": { "+": { s: "dim", lc: 4 } } },
    });
    assert.deepStrictEqual(callsC, ["on", "off", "on", "dim"]);

    unsubC();
    conn.fireEvent("disconnected");
  });

  it("handles subscribing a new listener inside a callback asynchronously", async () => {
    const innerCalls: Array<string | undefined> = [];
    let unsubInner: (() => void) | undefined;

    const unsubOuter = subscribeEntityState(conn, "light.kitchen", () => {
      if (!unsubInner) {
        unsubInner = subscribeEntityState(conn, "switch.ac", (s) => {
          innerCalls.push(s?.state);
        });
      }
    });

    conn.mockEvent("subscribe_entities", {
      a: {
        "light.kitchen": modernEntity("light.kitchen", "on", 1),
        "switch.ac": modernEntity("switch.ac", "off", 2),
      },
    });

    // Must not have been called synchronously during the same dispatch
    assert.deepStrictEqual(innerCalls, []);

    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepStrictEqual(innerCalls, ["off"]);

    unsubInner!();
    unsubOuter();
    conn.fireEvent("disconnected");
  });

  it("handles reconnect snapshots cleanly including disappeared and still-absent entities", () => {
    const kept: Array<string | undefined> = [];
    const gone: Array<string | undefined> = [];
    const absent: Array<string | undefined> = [];

    const u1 = subscribeEntityState(conn, "light.kitchen", (s) =>
      kept.push(s?.state),
    );
    const u2 = subscribeEntityState(conn, "sensor.ghost", (s) =>
      gone.push(s?.state),
    );
    const u3 = subscribeEntityState(conn, "sensor.never", (s) =>
      absent.push(s?.state),
    );

    conn.mockEvent("subscribe_entities", {
      a: {
        "light.kitchen": modernEntity("light.kitchen", "on", 1),
        "sensor.ghost": modernEntity("sensor.ghost", "1", 2),
      },
    });
    assert.deepStrictEqual(kept, ["on"]);
    assert.deepStrictEqual(gone, ["1"]);
    assert.deepStrictEqual(absent, [undefined]);

    conn.fireEvent("ready");
    conn.mockEvent("subscribe_entities", {
      a: {
        "light.kitchen": modernEntity("light.kitchen", "on", 3),
        "sensor.other1": modernEntity("sensor.other1", "a", 3),
        "sensor.other2": modernEntity("sensor.other2", "b", 3),
        "sensor.other3": modernEntity("sensor.other3", "c", 3),
      },
    });

    // Fresh object ref notifies kept; disappeared notifies undefined; still-absent stays quiet
    assert.deepStrictEqual(kept, ["on", "on"]);
    assert.deepStrictEqual(gone, ["1", undefined]);
    assert.deepStrictEqual(absent, [undefined]);

    u1();
    u2();
    u3();
    conn.fireEvent("disconnected");
  });

  it("handles late subscribers (async delivery, early cancel, sync update before timer)", async () => {
    const unsubBase = subscribeEntityStates(conn, () => {});
    conn.mockEvent("subscribe_entities", {
      a: {
        "light.kitchen": modernEntity("light.kitchen", "on", 1),
        "switch.ac": modernEntity("switch.ac", "off", 2),
      },
    });

    const cancelled: Array<string | undefined> = [];
    subscribeEntityState(conn, "light.kitchen", (s) =>
      cancelled.push(s?.state),
    )();

    const watchedUpdated: Array<string | undefined> = [];
    const uWatched = subscribeEntityState(conn, "light.kitchen", (s) =>
      watchedUpdated.push(s?.state),
    );

    const unwatched: Array<string | undefined> = [];
    const uUnwatched = subscribeEntityState(conn, "switch.ac", (s) =>
      unwatched.push(s?.state),
    );

    // Update light.kitchen synchronously before initial timers fire
    conn.mockEvent("subscribe_entities", {
      c: { "light.kitchen": { "+": { s: "off", lc: 3 } } },
    });
    assert.deepStrictEqual(watchedUpdated, ["off"]);
    assert.deepStrictEqual(unwatched, []);

    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.deepStrictEqual(cancelled, []);
    // light.kitchen was already delivered by the sync update -> no duplicate
    assert.deepStrictEqual(watchedUpdated, ["off"]);
    // switch.ac was delivered by its initial timer
    assert.deepStrictEqual(unwatched, ["off"]);

    uWatched();
    uUnwatched();
    unsubBase();
    conn.fireEvent("disconnected");
  });

  it("tears down the shared WebSocket subscription only after all subscribers unsubscribe", async () => {
    const uStates = subscribeEntityStates(conn, () => {});
    const uDelta = subscribeEntityStatesDelta(conn, () => {});
    const uEntity = subscribeEntityState(conn, "light.kitchen", () => {});

    conn.mockEvent("subscribe_entities", {
      a: { "light.kitchen": modernEntity("light.kitchen", "on", 1) },
    });
    assert.strictEqual(conn.subscribeMessageCalls, 1);

    // Still active subscribers -> disconnect must NOT tear down
    uStates();
    conn.fireEvent("disconnected");
    await 0;
    assert.strictEqual(conn.subscribeMessageUnsubs, 0);
    assert.notStrictEqual(entityStatesColl(conn).state, undefined);

    uDelta();
    conn.fireEvent("disconnected");
    await 0;
    assert.strictEqual(conn.subscribeMessageUnsubs, 0);
    assert.notStrictEqual(entityStatesColl(conn).state, undefined);

    // Last subscriber unsubscribes -> disconnect immediately tears down
    uEntity();
    conn.fireEvent("disconnected");
    await 0;
    assert.strictEqual(conn.subscribeMessageUnsubs, 1);
    assert.strictEqual(entityStatesColl(conn).state, undefined);

    // Subscribing again starts a fresh WS subscription cleanly
    const freshEvents: Array<string | undefined> = [];
    const uFresh = subscribeEntityState(conn, "light.kitchen", (s) =>
      freshEvents.push(s?.state),
    );
    assert.strictEqual(conn.subscribeMessageCalls, 2);
    conn.mockEvent("subscribe_entities", {
      a: { "light.kitchen": modernEntity("light.kitchen", "on", 9) },
    });
    assert.deepStrictEqual(freshEvents, ["on"]);

    uFresh();
    conn.fireEvent("disconnected");
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.strictEqual(conn.subscribeMessageUnsubs, 2);
  });

  it("handles registering the same callback twice, empty snapshots, and prototype keys safely", async () => {
    const seen: Array<string | undefined> = [];
    const listener = (s: HassEntityState | undefined) => seen.push(s?.state);

    const u1 = subscribeEntityState(conn, "light.kitchen", listener);
    const u2 = subscribeEntityState(conn, "light.kitchen", listener);
    const deltaEmpty: string[][] = [];
    const uDelta = subscribeEntityStatesDelta(conn, (_, ids) =>
      deltaEmpty.push([...ids]),
    );

    // Empty initial snapshot notifies both listeners with undefined and delta with empty Set
    conn.mockEvent("subscribe_entities", {});
    assert.deepStrictEqual(seen, [undefined, undefined]);
    assert.deepStrictEqual(deltaEmpty, [[]]);

    // Unsubscribing first keeps second active; calling u1 twice is a no-op
    u1();
    u1();
    conn.mockEvent("subscribe_entities", {
      a: { "light.kitchen": modernEntity("light.kitchen", "on", 1) },
    });
    assert.deepStrictEqual(seen, [undefined, undefined, "on"]);

    // Prototype property names are never mistaken for existing entities
    const protoEvents: Array<HassEntityState | undefined> = [];
    const uProto = subscribeEntityState(conn, "toString", (s) =>
      protoEvents.push(s),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepStrictEqual(protoEvents, [undefined]);

    const warned: unknown[][] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => warned.push(args);
    try {
      conn.mockEvent("subscribe_entities", {
        c: { toString: { "+": { s: "hacked" } } },
      });
    } finally {
      console.warn = origWarn;
    }
    assert.strictEqual(warned.length, 1);
    assert.deepStrictEqual(protoEvents, [undefined]);

    uProto();
    u2();
    uDelta();
    conn.fireEvent("disconnected");
  });

  it("delivers reentrant synchronous updates in chronological order to all listeners", () => {
    const callsA: Array<string | undefined> = [];
    const callsB: Array<string | undefined> = [];
    const callsDelta: Array<string | undefined> = [];
    let inject = false;

    const uA = subscribeEntityState(conn, "light.kitchen", (s) => {
      callsA.push(s?.state);
      if (inject && s?.state === "off") {
        inject = false;
        conn.mockEvent("subscribe_entities", {
          c: { "light.kitchen": { "+": { s: "dim", lc: 3 } } },
        });
      }
    });
    const uB = subscribeEntityState(conn, "light.kitchen", (s) => {
      callsB.push(s?.state);
    });
    const uD = subscribeEntityStatesDelta(conn, (states) => {
      callsDelta.push(states["light.kitchen"]?.state);
    });

    conn.mockEvent("subscribe_entities", {
      a: { "light.kitchen": modernEntity("light.kitchen", "on", 1) },
    });
    inject = true;
    conn.mockEvent("subscribe_entities", {
      c: { "light.kitchen": { "+": { s: "off", lc: 2 } } },
    });

    assert.deepStrictEqual(callsA, ["on", "off", "dim"]);
    assert.deepStrictEqual(callsB, ["on", "off", "dim"]);
    assert.deepStrictEqual(callsDelta, ["on", "off", "dim"]);

    uA();
    uB();
    uD();
    conn.fireEvent("disconnected");
  });

  it("works on legacy Home Assistant (< 2022.4.0)", async () => {
    conn.haVersion = "2022.3.0";
    conn.mockResponse("get_states", MOCK_ENTITIES);

    const lightCalls: Array<string | undefined> = [];
    const switchCalls: Array<string | undefined> = [];
    const futureCalls: Array<string | undefined> = [];

    const u1 = subscribeEntityState(conn, "light.kitchen", (s) =>
      lightCalls.push(s?.state),
    );
    const u2 = subscribeEntityState(conn, "switch.ac", (s) =>
      switchCalls.push(s?.state),
    );
    const u3 = subscribeEntityState(conn, "light.living_room", (s) =>
      futureCalls.push(s?.state),
    );

    await 0;
    await 0;
    assert.deepStrictEqual(lightCalls, ["on"]);
    assert.deepStrictEqual(switchCalls, ["off"]);
    assert.deepStrictEqual(futureCalls, [undefined]);

    // Update light.kitchen -> switch and future stay quiet
    conn.mockEvent("state_changed", {
      data: {
        entity_id: "light.kitchen",
        new_state: { entity_id: "light.kitchen", state: "off" },
      },
    });
    assert.deepStrictEqual(lightCalls, ["on", "off"]);
    assert.deepStrictEqual(switchCalls, ["off"]);
    assert.deepStrictEqual(futureCalls, [undefined]);

    // Add light.living_room
    conn.mockEvent("state_changed", {
      data: {
        entity_id: "light.living_room",
        new_state: { entity_id: "light.living_room", state: "on" },
      },
    });
    assert.deepStrictEqual(futureCalls, [undefined, "on"]);

    // Remove light.kitchen -> undefined
    conn.mockEvent("state_changed", {
      data: { entity_id: "light.kitchen", new_state: null },
    });
    assert.deepStrictEqual(lightCalls, ["on", "off", undefined]);

    // Reconnect drops light.living_room and replaces switch.ac with a new state object
    conn.mockResponse("get_states", [{ entity_id: "switch.ac", state: "on" }]);
    conn.fireEvent("ready");
    await 0;
    await 0;
    assert.deepStrictEqual(switchCalls, ["off", "on"]);
    assert.deepStrictEqual(futureCalls, [undefined, "on", undefined]);
    // light.kitchen was already undefined before and still undefined after -> no spurious call
    assert.deepStrictEqual(lightCalls, ["on", "off", undefined]);

    u1();
    u2();
    u3();
    conn.fireEvent("disconnected");
    await 0;
    assert.strictEqual(conn.subscribeEventsCalls, 1);
    assert.strictEqual(conn.subscribeEventsUnsubs, 1);
  });
});
