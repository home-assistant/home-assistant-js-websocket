import * as assert from "assert";

import { callService } from "../dist/commands.js";
import { Connection } from "../dist/connection.js";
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

const modernState = (
  entity_id: string,
  state: string,
  lc: number,
  context = MOCK_CONTEXT,
) => ({
  entity_id,
  state,
  attributes: {},
  context,
  last_changed: new Date(lc * 1000).toISOString(),
  last_updated: new Date(lc * 1000).toISOString(),
});

class FakeSocket {
  OPEN = 1;
  readyState = 1;
  haVersion = "2026.4.0";
  sent: any[] = [];
  listeners: Record<string, ((ev: any) => void)[]> = {};

  addEventListener(type: string, cb: (ev: any) => void) {
    (this.listeners[type] ??= []).push(cb);
  }

  removeEventListener(type: string, cb: (ev: any) => void) {
    this.listeners[type] = (this.listeners[type] ?? []).filter((l) => l !== cb);
  }

  send(msg: string) {
    this.sent.push(JSON.parse(msg));
  }

  close() {
    this.readyState = 3;
    this.listeners.close?.forEach((cb) => cb({}));
  }

  receive(msg: any) {
    this.listeners.message?.forEach((cb) => cb({ data: JSON.stringify(msg) }));
  }

  succeed(type: string) {
    for (let i = this.sent.length - 1; i >= 0; i--) {
      if (this.sent[i].type === type) {
        const id = this.sent[i].id;
        this.receive({ id, type: "result", success: true, result: null });
        return id;
      }
    }
    throw new Error(`No sent message of type ${type}`);
  }
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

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

  it("should publish every message synchronously by default", () => {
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
});

describe("subscribeEntityStates throttleUpdates", () => {
  let conn: MockConnection;

  beforeEach(() => {
    conn = new MockConnection();
    conn.haVersion = "2026.4.0";
  });

  it("should coalesce same-task messages and update store.state immediately", async () => {
    const updates: any[] = [];
    const unsub = subscribeEntityStates(
      conn,
      (entities) => updates.push(entities),
      { throttleUpdates: true },
    );

    conn.mockEvent("subscribe_entities", {
      a: {
        [MOCK_LIGHT.entity_id]: modernEntity(MOCK_LIGHT.entity_id, "on", 1),
        [MOCK_SWITCH.entity_id]: modernEntity(MOCK_SWITCH.entity_id, "off", 2),
      },
    });

    assert.strictEqual(updates.length, 0);
    assert.strictEqual(
      entityStatesColl(conn).state[MOCK_LIGHT.entity_id].state,
      "on",
    );

    conn.mockEvent("subscribe_entities", {
      c: { [MOCK_LIGHT.entity_id]: { "+": { s: "off", lc: 3 } } },
    });
    conn.mockEvent("subscribe_entities", {
      c: { [MOCK_SWITCH.entity_id]: { "+": { s: "on", lc: 4 } } },
    });

    assert.strictEqual(updates.length, 0);
    assert.strictEqual(
      entityStatesColl(conn).state[MOCK_LIGHT.entity_id].state,
      "off",
    );
    assert.strictEqual(
      entityStatesColl(conn).state[MOCK_SWITCH.entity_id].state,
      "on",
    );

    await Promise.resolve();

    assert.deepStrictEqual(updates, [
      {
        [MOCK_LIGHT.entity_id]: modernState(MOCK_LIGHT.entity_id, "off", 3),
        [MOCK_SWITCH.entity_id]: modernState(MOCK_SWITCH.entity_id, "on", 4),
      },
    ]);

    unsub();
    conn.fireEvent("disconnected");
  });

  it("should not restore states torn down during a pending batch", async () => {
    const unsubscribe = subscribeEntityStates(conn, () => undefined, {
      throttleUpdates: true,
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

  it("should coalesce updates across cooldown window with leading and trailing edge", async function () {
    this.timeout(500);
    await withFakeClock(async (clock) => {
      const updates: any[] = [];
      const unsub = subscribeEntityStates(
        conn,
        (entities) => {
          updates.push(entities);
          // Simulate 6ms publish work -> emaCostMs=6 -> 6/0.12 = 50ms cooldown
          clock.advance(6);
        },
        {
          throttleUpdates: {
            targetDutyCycle: 0.12,
            minIntervalMs: 16,
            maxIntervalMs: 1000,
          },
        },
      );

      // Initial snapshot flushes immediately in microtask
      conn.mockEvent("subscribe_entities", {
        a: {
          [MOCK_LIGHT.entity_id]: modernEntity(MOCK_LIGHT.entity_id, "on", 1),
          [MOCK_SWITCH.entity_id]: modernEntity(
            MOCK_SWITCH.entity_id,
            "off",
            1,
          ),
        },
      });
      await Promise.resolve();
      // Let MessageChannel probe complete
      await wait(5);
      assert.strictEqual(updates.length, 1);
      const publishedFirst = updates[0];

      // Within cooldown window (elapsed = 10ms < 50ms)
      clock.advance(10);
      conn.mockEvent("subscribe_entities", {
        c: { [MOCK_LIGHT.entity_id]: { "+": { s: "off", lc: 2 } } },
      });
      clock.advance(10);
      conn.mockEvent("subscribe_entities", {
        c: { [MOCK_SWITCH.entity_id]: { "+": { s: "on", lc: 3 } } },
      });

      await Promise.resolve();
      // Not published yet, but store.state is immediately updated and publishedFirst is untouched
      assert.strictEqual(updates.length, 1);
      assert.strictEqual(publishedFirst[MOCK_LIGHT.entity_id].state, "on");
      assert.strictEqual(
        entityStatesColl(conn).state[MOCK_LIGHT.entity_id].state,
        "off",
      );
      assert.strictEqual(
        entityStatesColl(conn).state[MOCK_SWITCH.entity_id].state,
        "on",
      );

      // Wait for trailing edge (~40ms remaining)
      clock.advance(45);
      await wait(55);
      assert.strictEqual(updates.length, 2);
      assert.strictEqual(updates[1][MOCK_LIGHT.entity_id].state, "off");
      assert.strictEqual(updates[1][MOCK_SWITCH.entity_id].state, "on");

      // After idle period (>= throttleMs), next event flushes on leading edge
      clock.advance(100);
      conn.mockEvent("subscribe_entities", {
        c: { [MOCK_LIGHT.entity_id]: { "+": { s: "on", lc: 4 } } },
      });
      await Promise.resolve();
      assert.strictEqual(updates.length, 3);
      assert.strictEqual(updates[2][MOCK_LIGHT.entity_id].state, "on");

      unsub();
      conn.fireEvent("disconnected");
    });
  });

  it("should fast-path matching userId updates during cooldown", async function () {
    this.timeout(500);
    await withFakeClock(async (clock) => {
      let currentUser: string | undefined = "user-1";
      const updates: any[] = [];
      const unsub = subscribeEntityStates(
        conn,
        (entities) => {
          updates.push(entities);
          clock.advance(12); // -> 100ms cooldown
        },
        {
          throttleUpdates: {
            targetDutyCycle: 0.12,
            userId: () => currentUser,
          },
        },
      );

      conn.mockEvent("subscribe_entities", {
        a: {
          [MOCK_LIGHT.entity_id]: modernEntity(MOCK_LIGHT.entity_id, "on", 1),
          [MOCK_SWITCH.entity_id]: modernEntity(
            MOCK_SWITCH.entity_id,
            "off",
            1,
          ),
        },
      });
      await Promise.resolve();
      await wait(5);
      assert.strictEqual(updates.length, 1);

      // Background update during cooldown stays pending
      clock.advance(5);
      conn.mockEvent("subscribe_entities", {
        c: { [MOCK_SWITCH.entity_id]: { "+": { s: "on", lc: 2 } } },
      });
      await Promise.resolve();
      assert.strictEqual(updates.length, 1);

      // Matching user_id update cancels cooldown timer and flushes immediately in microtask
      clock.advance(5);
      conn.mockEvent("subscribe_entities", {
        c: {
          [MOCK_LIGHT.entity_id]: {
            "+": {
              s: "off",
              lc: 3,
              c: { id: "ctx-user", user_id: "user-1", parent_id: null },
            },
          },
        },
      });
      await Promise.resolve();
      assert.strictEqual(updates.length, 2);
      assert.strictEqual(updates[1][MOCK_LIGHT.entity_id].state, "off");
      assert.strictEqual(updates[1][MOCK_SWITCH.entity_id].state, "on");

      // Compressed string context keeping same user_id also fast-paths
      clock.advance(5);
      conn.mockEvent("subscribe_entities", {
        c: {
          [MOCK_LIGHT.entity_id]: {
            "+": { s: "on", lc: 4, c: "ctx-user-2" },
          },
        },
      });
      await Promise.resolve();
      assert.strictEqual(updates.length, 3);
      assert.strictEqual(updates[2][MOCK_LIGHT.entity_id].state, "on");

      // Same context reused (Core omits `c` from diff) also fast-paths
      clock.advance(5);
      conn.mockEvent("subscribe_entities", {
        c: {
          [MOCK_LIGHT.entity_id]: {
            "+": { a: { brightness: 200 }, lu: 5 },
          },
        },
      });
      await Promise.resolve();
      assert.strictEqual(updates.length, 4);
      assert.strictEqual(
        updates[3][MOCK_LIGHT.entity_id].attributes.brightness,
        200,
      );

      // Update with context cleared to user_id: null does not fast-path
      clock.advance(5);
      conn.mockEvent("subscribe_entities", {
        c: {
          [MOCK_LIGHT.entity_id]: {
            "+": {
              s: "off",
              lc: 6,
              c: { id: "ctx-auto", user_id: null, parent_id: null },
            },
          },
        },
      });
      await Promise.resolve();
      assert.strictEqual(updates.length, 4);

      // Dynamic getter returning undefined userId does not fast-path
      currentUser = undefined;
      clock.advance(5);
      conn.mockEvent("subscribe_entities", {
        c: {
          [MOCK_LIGHT.entity_id]: {
            "+": {
              s: "on",
              lc: 7,
              c: { id: "ctx-other", user_id: "user-1", parent_id: null },
            },
          },
        },
      });
      await Promise.resolve();
      assert.strictEqual(updates.length, 4);

      unsub();
      conn.fireEvent("disconnected");
    });
  });

  it("should fast-path entities targeted by call_service on the connection", async function () {
    this.timeout(500);
    await withFakeClock(async (clock) => {
      const socket = new FakeSocket();
      const realConn = new Connection(socket as any, {
        setupRetry: 0,
        createSocket: async () => new FakeSocket() as any,
      });

      const updates: any[] = [];
      const unsub = subscribeEntityStates(
        realConn,
        (entities) => {
          updates.push(entities);
          clock.advance(12); // -> 100ms cooldown
        },
        { throttleUpdates: true },
      );

      const subId = socket.succeed("subscribe_entities");
      socket.receive({
        id: subId,
        type: "event",
        event: {
          a: {
            [MOCK_LIGHT.entity_id]: modernEntity(
              MOCK_LIGHT.entity_id,
              "off",
              1,
            ),
            [MOCK_SWITCH.entity_id]: modernEntity(
              MOCK_SWITCH.entity_id,
              "off",
              1,
            ),
          },
        },
      });
      await Promise.resolve();
      await wait(5);
      assert.strictEqual(updates.length, 1);

      // Call service targeting light.kitchen via target.entity_id
      const svcProm = callService(realConn, "light", "turn_on", undefined, {
        entity_id: MOCK_LIGHT.entity_id,
      });
      socket.succeed("call_service");
      await svcProm;

      // Unrelated entity stays throttled during cooldown
      clock.advance(10);
      socket.receive({
        id: subId,
        type: "event",
        event: {
          c: { [MOCK_SWITCH.entity_id]: { "+": { s: "on", lc: 2 } } },
        },
      });
      await Promise.resolve();
      assert.strictEqual(updates.length, 1);

      // Targeted entity flushes immediately in current microtask
      clock.advance(10);
      socket.receive({
        id: subId,
        type: "event",
        event: {
          c: { [MOCK_LIGHT.entity_id]: { "+": { s: "on", lc: 3 } } },
        },
      });
      await Promise.resolve();
      assert.strictEqual(updates.length, 2);
      assert.strictEqual(updates[1][MOCK_LIGHT.entity_id].state, "on");

      // Also works with service_data.entity_id array
      const svcProm2 = callService(realConn, "switch", "turn_off", {
        entity_id: [MOCK_SWITCH.entity_id],
      });
      socket.succeed("call_service");
      await svcProm2;

      clock.advance(5);
      socket.receive({
        id: subId,
        type: "event",
        event: {
          c: { [MOCK_SWITCH.entity_id]: { "+": { s: "off", lc: 4 } } },
        },
      });
      await Promise.resolve();
      assert.strictEqual(updates.length, 3);
      assert.strictEqual(updates[2][MOCK_SWITCH.entity_id].state, "off");

      unsub();
      realConn.close();
    });
  });

  it("should defer updates while document is hidden and flush on visibilitychange", async () => {
    await withMockDocument(async (doc) => {
      const updates: any[] = [];
      const unsub = subscribeEntityStates(
        conn,
        (entities) => updates.push(entities),
        { throttleUpdates: true },
      );

      conn.mockEvent("subscribe_entities", {
        a: {
          [MOCK_LIGHT.entity_id]: modernEntity(MOCK_LIGHT.entity_id, "on", 1),
          [MOCK_SWITCH.entity_id]: modernEntity(
            MOCK_SWITCH.entity_id,
            "off",
            1,
          ),
        },
      });
      await Promise.resolve();
      assert.strictEqual(updates.length, 1);

      doc.hidden = true;
      doc.dispatchVisibilityChange();

      conn.mockEvent("subscribe_entities", {
        c: { [MOCK_LIGHT.entity_id]: { "+": { s: "off", lc: 2 } } },
      });
      conn.mockEvent("subscribe_entities", {
        c: { [MOCK_SWITCH.entity_id]: { "+": { s: "on", lc: 3 } } },
      });

      await Promise.resolve();
      assert.strictEqual(updates.length, 1);
      assert.strictEqual(
        entityStatesColl(conn).state[MOCK_LIGHT.entity_id].state,
        "off",
      );
      assert.strictEqual(
        entityStatesColl(conn).state[MOCK_SWITCH.entity_id].state,
        "on",
      );

      doc.hidden = false;
      doc.dispatchVisibilityChange();

      assert.strictEqual(updates.length, 2);
      assert.strictEqual(updates[1][MOCK_LIGHT.entity_id].state, "off");
      assert.strictEqual(updates[1][MOCK_SWITCH.entity_id].state, "on");

      // Becoming visible again with no pending updates does not spuriously publish
      doc.hidden = true;
      doc.dispatchVisibilityChange();
      doc.hidden = false;
      doc.dispatchVisibilityChange();
      assert.strictEqual(updates.length, 2);

      unsub();
      conn.fireEvent("disconnected");
      await Promise.resolve();
      assert.strictEqual(doc.listeners.get("visibilitychange")?.size ?? 0, 0);
    });
  });

  it("should not mutate pending state already delivered to a joining subscriber", async () => {
    await withMockDocument(async (doc) => {
      doc.hidden = true;
      const unsub1 = subscribeEntityStates(conn, () => undefined, {
        throttleUpdates: true,
      });

      conn.mockEvent("subscribe_entities", {
        a: {
          [MOCK_LIGHT.entity_id]: modernEntity(MOCK_LIGHT.entity_id, "off", 1),
        },
      });
      flushEntityStates(conn);

      // First hidden update creates a pending batch
      conn.mockEvent("subscribe_entities", {
        c: { [MOCK_LIGHT.entity_id]: { "+": { s: "on", lc: 2 } } },
      });

      // Second subscriber joins while batch is pending and receives initial state
      const sub2Updates: any[] = [];
      const unsub2 = subscribeEntityStates(conn, (entities) =>
        sub2Updates.push(entities),
      );
      await wait(5);
      assert.strictEqual(sub2Updates.length, 1);
      const initialRef = sub2Updates[0];
      assert.strictEqual(initialRef[MOCK_LIGHT.entity_id].state, "on");

      // Another hidden update arrives: must NOT mutate initialRef
      conn.mockEvent("subscribe_entities", {
        c: { [MOCK_LIGHT.entity_id]: { "+": { s: "off", lc: 3 } } },
      });
      assert.strictEqual(initialRef[MOCK_LIGHT.entity_id].state, "on");

      // Resume flush delivers a new reference with the latest state
      doc.hidden = false;
      doc.dispatchVisibilityChange();
      assert.strictEqual(sub2Updates.length, 2);
      assert.notStrictEqual(sub2Updates[1], initialRef);
      assert.strictEqual(sub2Updates[1][MOCK_LIGHT.entity_id].state, "off");

      unsub2();
      unsub1();
      conn.fireEvent("disconnected");
    });
  });

  it("should clear pending batch on reconnect ready and replace cleanly", async function () {
    this.timeout(500);
    await withFakeClock(async (clock) => {
      const updates: any[] = [];
      const unsub = subscribeEntityStates(
        conn,
        (entities) => {
          updates.push(entities);
          clock.advance(12); // -> 100ms cooldown
        },
        { throttleUpdates: true },
      );

      conn.mockEvent("subscribe_entities", {
        a: {
          [MOCK_LIGHT.entity_id]: modernEntity(MOCK_LIGHT.entity_id, "on", 1),
          "sensor.ghost_probe": modernEntity("sensor.ghost_probe", "1", 1),
        },
      });
      await Promise.resolve();
      await wait(5);
      assert.strictEqual(updates.length, 1);

      // Queue an update inside cooldown
      clock.advance(5);
      conn.mockEvent("subscribe_entities", {
        c: { [MOCK_LIGHT.entity_id]: { "+": { s: "off", lc: 2 } } },
      });
      await Promise.resolve();
      assert.strictEqual(updates.length, 1);

      // Reconnect fires ready: stale pending batch is dropped and timer cancelled
      conn.fireEvent("ready");
      await wait(120);
      assert.strictEqual(updates.length, 1);

      // New snapshot replaces state cleanly and flushes immediately (ignoring cooldown)
      conn.mockEvent("subscribe_entities", {
        a: {
          [MOCK_LIGHT.entity_id]: modernEntity(MOCK_LIGHT.entity_id, "on", 3),
        },
      });
      await Promise.resolve();
      assert.strictEqual(updates.length, 2);
      assert.deepStrictEqual(updates[1], {
        [MOCK_LIGHT.entity_id]: modernState(MOCK_LIGHT.entity_id, "on", 3),
      });

      unsub();
      conn.fireEvent("disconnected");
    });
  });

  it("should support flushEntityStates for explicit synchronous flush", async () => {
    const updates: any[] = [];
    const unsub = subscribeEntityStates(
      conn,
      (entities) => updates.push(entities),
      { throttleUpdates: true },
    );

    conn.mockEvent("subscribe_entities", {
      a: {
        [MOCK_LIGHT.entity_id]: modernEntity(MOCK_LIGHT.entity_id, "on", 1),
      },
    });

    assert.strictEqual(updates.length, 0);
    flushEntityStates(conn);
    assert.strictEqual(updates.length, 1);
    assert.strictEqual(updates[0][MOCK_LIGHT.entity_id].state, "on");

    // Microtask does not double-flush
    await Promise.resolve();
    assert.strictEqual(updates.length, 1);

    unsub();
    conn.fireEvent("disconnected");
    await Promise.resolve();

    // No-op after teardown
    flushEntityStates(conn);
    assert.strictEqual(updates.length, 1);
  });

  it("should warn when throttleUpdates does not match the existing collection", () => {
    const warn = console.warn;
    const warnings: unknown[][] = [];
    console.warn = (...args: unknown[]) => {
      warnings.push(args);
    };
    try {
      entityStatesColl(conn, { throttleUpdates: true });
      entityStatesColl(conn);
      entityStatesColl(conn, { throttleUpdates: true });
      entityStatesColl(conn, { throttleUpdates: {} });
      assert.strictEqual(warnings.length, 0);

      entityStatesColl(conn, { throttleUpdates: false });
      assert.strictEqual(warnings.length, 1);

      entityStatesColl(conn, { throttleUpdates: { maxIntervalMs: 500 } });
      assert.strictEqual(warnings.length, 2);

      const conn2 = new MockConnection();
      conn2.haVersion = "2026.4.0";
      entityStatesColl(conn2);
      entityStatesColl(conn2, { throttleUpdates: false });
      assert.strictEqual(warnings.length, 2);
      entityStatesColl(conn2, { throttleUpdates: true });
      assert.strictEqual(warnings.length, 3);
    } finally {
      console.warn = warn;
    }
  });

  it("should clean up listeners if subscribe_entities fails", async () => {
    await withMockDocument(async (doc) => {
      const socket = new FakeSocket();
      const realConn = new Connection(socket as any, {
        setupRetry: 0,
        createSocket: async () => new FakeSocket() as any,
      });

      const unsub = subscribeEntityStates(realConn, () => undefined, {
        throttleUpdates: true,
      });
      assert.strictEqual(doc.listeners.get("visibilitychange")?.size, 1);
      assert.strictEqual(realConn.eventListeners.get("ready")?.length, 1);

      realConn.close();
      await wait(10);

      assert.strictEqual(doc.listeners.get("visibilitychange")?.size ?? 0, 0);
      assert.strictEqual(realConn.eventListeners.get("ready")?.length ?? 0, 0);
      unsub();
    });
  });
});
