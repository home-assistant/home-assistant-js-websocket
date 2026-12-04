import { getCollection } from "./collection.js";
import {
  Context,
  HassEntityStates,
  StateChangedEvent,
  UnsubscribeFunc,
} from "./types.js";
import { Connection } from "./connection.js";
import { Store } from "./store.js";
import { getStates } from "./commands.js";
import { atLeastHaVersion } from "./util.js";

interface EntityState {
  /** state */
  s: string;
  /** attributes */
  a: { [key: string]: any };
  /** context */
  c: Context | string;
  /** last_changed; if set, also applies to lu */
  lc: number;
  /** last_updated */
  lu: number;
}

interface EntityStateRemove {
  /** attributes */
  a: string[];
}

interface EntityDiff {
  /** additions */
  "+"?: Partial<EntityState>;
  /** subtractions */
  "-"?: EntityStateRemove;
}

interface StatesUpdates {
  /** add */
  a?: Record<string, EntityState>;
  /** remove */
  r?: string[]; // remove
  /** change */
  c: Record<string, EntityDiff>;
}

const hasOwn = Object.prototype.hasOwnProperty;

function copyAttributes(
  target: Record<string, any>,
  source: Record<string, any> | undefined,
  removed: Set<string>,
) {
  if (!source) return;
  for (const key in source) {
    if (!hasOwn.call(source, key) || removed.has(key)) continue;
    if (key === "__proto__") {
      Object.defineProperty(target, key, {
        value: source[key],
        enumerable: true,
        configurable: true,
        writable: true,
      });
    } else {
      target[key] = source[key];
    }
  }
}

function updateAttributes(
  current: Record<string, any>,
  toAdd?: Record<string, any>,
  toRemove?: string[],
): Record<string, any> {
  if (!toRemove) {
    return toAdd ? { ...current, ...toAdd } : current;
  }

  const removed = new Set<string>();
  for (const key of toRemove) {
    removed.add(String(key));
  }

  const next: Record<string, any> = {};
  copyAttributes(next, current, removed);
  copyAttributes(next, toAdd, removed);
  return next;
}

function applyUpdates(
  currentState: HassEntityStates | undefined,
  updates: StatesUpdates,
  state?: HassEntityStates,
) {
  if (updates.a) {
    for (const entityId in updates.a) {
      if (!hasOwn.call(updates.a, entityId)) continue;
      if (!state) state = { ...currentState };
      const newState = updates.a[entityId];
      const last_changed = new Date(newState.lc * 1000).toISOString();
      state[entityId] = {
        entity_id: entityId,
        state: newState.s,
        attributes: newState.a,
        context:
          typeof newState.c === "string"
            ? { id: newState.c, parent_id: null, user_id: null }
            : newState.c,
        last_changed: last_changed,
        last_updated: newState.lu
          ? new Date(newState.lu * 1000).toISOString()
          : last_changed,
      };
    }
  }

  if (updates.r) {
    for (const entityId of updates.r) {
      const target = state || currentState;
      if (target && hasOwn.call(target, entityId)) {
        if (!state) state = { ...currentState };
        delete state[entityId];
      }
    }
  }

  if (updates.c) {
    for (const entityId in updates.c) {
      if (!hasOwn.call(updates.c, entityId)) continue;
      const target = state || currentState;
      let entityState =
        target && hasOwn.call(target, entityId) ? target[entityId] : undefined;

      if (!entityState) {
        console.warn("Received state update for unknown entity", entityId);
        continue;
      }

      entityState = { ...entityState };

      const { "+": toAdd, "-": toRemove } = updates.c[entityId];

      if (toAdd) {
        if (toAdd.s !== undefined) {
          entityState.state = toAdd.s;
        }
        if (toAdd.c) {
          if (typeof toAdd.c === "string") {
            entityState.context = { ...entityState.context, id: toAdd.c };
          } else {
            entityState.context = { ...entityState.context, ...toAdd.c };
          }
        }
        if (toAdd.lc) {
          entityState.last_updated = entityState.last_changed = new Date(
            toAdd.lc * 1000,
          ).toISOString();
        } else if (toAdd.lu) {
          entityState.last_updated = new Date(toAdd.lu * 1000).toISOString();
        }
      }
      const addedAttrs = toAdd?.a;
      const removedAttrs = toRemove?.a;
      if (addedAttrs || removedAttrs) {
        entityState.attributes = updateAttributes(
          entityState.attributes,
          addedAttrs,
          removedAttrs,
        );
      }
      if (!state) state = { ...currentState };
      state[entityId] = entityState;
    }
  }
  return state;
}

export type EntityStatesCollectionOptions = {
  /**
   * Apply messages handled before the next microtask as one update.
   * The store state is still updated for every message.
   * Applies when the collection is created.
   */
  batchUpdates?: boolean;
  /**
   * Minimum interval in ms between subscriber notifications, or a getter
   * returning it. `0` batches same-task messages into one microtask; `Infinity`
   * holds notifications until `flushEntityStates` is called or a later message
   * sees a finite interval. `coll.state` still updates on every message.
   * Applies on Home Assistant 2022.4+ when the collection is created.
   */
  throttleMs?: number | (() => number);
};

const flushers = new WeakMap<Connection, () => void>();

export const flushEntityStates = (conn: Connection): void => {
  flushers.get(conn)?.();
};

const subscribeUpdates = async (
  conn: Connection,
  store: Store<HassEntityStates>,
  throttleMs?: number | (() => number),
) => {
  let replace = true;
  let pending: HassEntityStates | undefined;
  let timer: number | undefined;
  let timerDueAt = 0;
  let microtask: HassEntityStates | undefined;
  let lastPublishAt = -Infinity;

  const resetPending = () => {
    clearTimeout(timer);
    timer = undefined;
    microtask = undefined;
    pending = undefined;
  };

  const flush = () => {
    const state = pending;
    resetPending();
    // The collection was torn down meanwhile: don't bring the old states back.
    if (!state || store.state !== state) return;
    lastPublishAt = Date.now();
    store.setState(state, true);
  };

  const onTimer = () => {
    timer = undefined;
    if (!pending) return;
    if (typeof throttleMs === "function") {
      const delay = throttleMs();
      if (delay === Infinity) return;
      const elapsed = Date.now() - lastPublishAt;
      if (delay > 0 && elapsed >= 0 && elapsed < delay) {
        timerDueAt = lastPublishAt + delay;
        timer = setTimeout(onTimer, delay - elapsed);
        return;
      }
    }
    flush();
  };

  const scheduleMicrotask = (state: HassEntityStates) => {
    clearTimeout(timer);
    timer = undefined;
    if (microtask === state) return;
    microtask = state;
    Promise.resolve().then(() => {
      if (microtask === state) flush();
    });
  };

  const markReplace = () => {
    replace = true;
    resetPending();
  };

  const cleanup = () => {
    resetPending();
    conn.removeEventListener("ready", markReplace);
    if (flushers.get(conn) === flush) flushers.delete(conn);
  };
  conn.addEventListener("ready", markReplace);
  if (throttleMs !== undefined) flushers.set(conn, flush);

  try {
    const unsub = await conn.subscribeMessage<StatesUpdates>(
      (ev) => {
        const isReplace = replace;
        const state = applyUpdates(
          isReplace ? undefined : store.state,
          ev,
          isReplace ? {} : pending,
        );
        replace = false;
        if (!state) return;
        if (throttleMs === undefined) {
          store.setState(state, true);
          return;
        }

        if (state !== pending) {
          pending = state;
          store.setState(pending, true, false);
        }

        if (isReplace) {
          scheduleMicrotask(pending);
          return;
        }

        const delay =
          typeof throttleMs === "function" ? throttleMs() : throttleMs;
        const elapsed = Date.now() - lastPublishAt;
        if (delay === Infinity) {
          clearTimeout(timer);
          timer = undefined;
        } else if (!(delay > 0) || elapsed < 0 || elapsed >= delay) {
          scheduleMicrotask(pending);
        } else if (
          microtask === undefined &&
          (timer === undefined || lastPublishAt + delay < timerDueAt)
        ) {
          clearTimeout(timer);
          timerDueAt = lastPublishAt + delay;
          timer = setTimeout(onTimer, delay - elapsed);
        }
      },
      {
        type: "subscribe_entities",
      },
    );

    return () => {
      cleanup();
      void unsub();
    };
  } catch (err) {
    cleanup();
    throw err;
  }
};

function legacyProcessEvent(
  store: Store<HassEntityStates>,
  event: StateChangedEvent,
) {
  const state = store.state;
  if (state === undefined) return;

  const { entity_id, new_state } = event.data;
  if (new_state) {
    store.setState({ [new_state.entity_id]: new_state });
  } else {
    const newStates = { ...state };
    delete newStates[entity_id];
    store.setState(newStates, true);
  }
}

async function legacyFetchEntityStates(
  conn: Connection,
): Promise<HassEntityStates> {
  const states = await getStates(conn);
  const entityStates: HassEntityStates = {};
  for (let i = 0; i < states.length; i++) {
    const state = states[i];
    entityStates[state.entity_id] = state;
  }
  return entityStates;
}

const legacySubscribeUpdates = (
  conn: Connection,
  store: Store<HassEntityStates>,
) =>
  conn.subscribeEvents<StateChangedEvent>(
    (ev) => legacyProcessEvent(store, ev as StateChangedEvent),
    "state_changed",
  );

const createdWithThrottleMs = new WeakMap<
  object,
  EntityStatesCollectionOptions["throttleMs"]
>();
const createdWithBatchUpdates = new WeakMap<object, boolean>();

export const entityStatesColl = (
  conn: Connection,
  options?: EntityStatesCollectionOptions,
) => {
  if (!atLeastHaVersion(conn.haVersion, 2022, 4, 0)) {
    return getCollection(
      conn,
      "_ent",
      legacyFetchEntityStates,
      legacySubscribeUpdates,
    );
  }
  const throttleMs = options?.throttleMs;
  const batchUpdates = options?.batchUpdates ?? false;
  const exists = "_ent" in conn;
  const coll = getCollection<HassEntityStates>(
    conn,
    "_ent",
    undefined,
    (conn, store) =>
      subscribeUpdates(
        conn,
        store,
        throttleMs ?? (batchUpdates ? 0 : undefined),
      ),
  );
  if (!exists) {
    createdWithThrottleMs.set(coll, throttleMs);
    createdWithBatchUpdates.set(coll, batchUpdates);
  } else if (
    throttleMs !== undefined &&
    createdWithThrottleMs.has(coll) &&
    createdWithThrottleMs.get(coll) !== throttleMs
  ) {
    console.warn(
      "Entity states collection already exists with a different throttleMs option, ignoring new throttleMs",
    );
  }
  if (
    exists &&
    options?.batchUpdates !== undefined &&
    createdWithBatchUpdates.has(coll) &&
    createdWithBatchUpdates.get(coll) !== batchUpdates
  ) {
    console.warn(
      `Entity states collection already exists with batchUpdates: ${createdWithBatchUpdates.get(coll)}, ignoring batchUpdates: ${batchUpdates}`,
    );
  }
  return coll;
};

export const subscribeEntityStates = (
  conn: Connection,
  onChange: (state: HassEntityStates) => void,
  options?: EntityStatesCollectionOptions,
): UnsubscribeFunc => entityStatesColl(conn, options).subscribe(onChange);

/** @deprecated Use entityStatesColl */
export const entitiesColl = entityStatesColl;
/** @deprecated Use subscribeEntityStates */
export const subscribeEntities = subscribeEntityStates;
