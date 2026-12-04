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
   * Apply all messages handled before the next microtask (in browsers, one
   * websocket frame) to one copy of the states and call subscribers once for
   * them. Subscribers then miss a change that is undone within that batch. The
   * store state is still updated for every message, in place until the batch
   * is published. Applies when the collection is created.
   */
  batchUpdates?: boolean;
};

const subscribeUpdates = async (
  conn: Connection,
  store: Store<HassEntityStates>,
  batchUpdates: boolean,
) => {
  let replace = true;
  let pending: HassEntityStates | undefined;
  const markReplace = () => {
    replace = true;
  };
  const flush = () => {
    const state = pending!;
    pending = undefined;
    // The collection was torn down meanwhile: don't bring the old states back.
    if (store.state === state) {
      store.setState(state, true);
    }
  };

  conn.addEventListener("ready", markReplace);

  try {
    const unsub = await conn.subscribeMessage<StatesUpdates>(
      (ev) => {
        // The collection was torn down, but the subscription is still being
        // removed: don't bring the states back.
        if (!replace && store.state === undefined) return;
        const state = applyUpdates(
          replace ? undefined : store.state,
          ev,
          replace ? {} : pending,
        );
        replace = false;
        if (!state) return;
        if (!batchUpdates) {
          store.setState(state, true);
          return;
        }
        if (state !== pending) {
          const scheduleFlush = !pending;
          pending = state;
          store.setState(pending, true, false);
          if (scheduleFlush) {
            Promise.resolve().then(flush);
          }
        }
      },
      {
        type: "subscribe_entities",
      },
    );

    return () => {
      conn.removeEventListener("ready", markReplace);
      void unsub();
    };
  } catch (err) {
    conn.removeEventListener("ready", markReplace);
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
  const batchUpdates = options?.batchUpdates ?? false;
  const exists = "_ent" in conn;
  const coll = getCollection<HassEntityStates>(
    conn,
    "_ent",
    undefined,
    (conn, store) => subscribeUpdates(conn, store, batchUpdates),
  );
  if (!exists) {
    createdWithBatchUpdates.set(coll, batchUpdates);
  } else if (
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
