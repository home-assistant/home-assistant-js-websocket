import { Collection } from "./collection.js";
import {
  Context,
  HassEntityState,
  HassEntityStates,
  StateChangedEvent,
  UnsubscribeFunc,
} from "./types.js";
import { Connection } from "./connection.js";
import { isConnectionLost } from "./errors.js";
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

export interface EntityStatesChange {
  /** Initial snapshot or reconnect: all entries were replaced. */
  replace: boolean;
  /**
   * Entities touched in this batch, mapped to their previous HassEntityState
   * (or undefined if newly added). Empty when replace is true.
   * For removals, states.has(id) is false and the value is the last HassEntityState.
   */
  changed: ReadonlyMap<string, HassEntityState | undefined>;
}

export type EntityStatesListener = (
  states: ReadonlyMap<string, HassEntityState>,
  change: EntityStatesChange,
) => void;

export type EntityStatesStoreOptions = {
  /**
   * Apply all messages handled before the next microtask (in browsers, one
   * websocket frame) and notify listeners once for them. Listeners can then
   * miss a change that is undone within that batch. `store.states` is still
   * updated for every message. Applies when the store is created.
   */
  batchUpdates?: boolean;
};

export interface EntityStatesStore {
  /** Single persistent Map mutated in place. Values are immutable HassEntityState objects. */
  readonly states: ReadonlyMap<string, HassEntityState>;
  /** True after the initial snapshot has arrived. */
  readonly ready: boolean;
  subscribe(listener: EntityStatesListener): UnsubscribeFunc;
}

const UNSUB_GRACE_PERIOD = 5000;

const EMPTY_MAP: ReadonlyMap<string, HassEntityState | undefined> = new Map();

const toState = (entityId: string, newState: EntityState): HassEntityState => {
  const last_changed = new Date(newState.lc * 1000).toISOString();
  return {
    entity_id: entityId,
    state: newState.s,
    attributes: newState.a,
    context:
      typeof newState.c === "string"
        ? { id: newState.c, parent_id: null, user_id: null }
        : newState.c,
    last_changed: last_changed,
    last_updated:
      newState.lu && newState.lu !== newState.lc
        ? new Date(newState.lu * 1000).toISOString()
        : last_changed,
  };
};

const applyDiff = (
  current: HassEntityState,
  diff: EntityDiff,
): HassEntityState => {
  const entityState = { ...current };
  const { "+": toAdd, "-": toRemove } = diff;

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
  return entityState;
};

interface ListenerEntry {
  listener: EntityStatesListener;
  initialized: boolean;
  initialTimer?: ReturnType<typeof setTimeout>;
}

interface InternalStoreEntry {
  store: EntityStatesStore;
  batchUpdates: boolean;
  getVersion: () => number;
  refreshLegacy: () => Promise<void>;
}

const STORE_KEY = "_entStore";
const LEGACY_COLL_KEY = "_ent";

const createEntityStatesStore = (
  conn: Connection,
  batchUpdates: boolean,
): InternalStoreEntry => {
  const states = new Map<string, HassEntityState>();
  const listeners = new Set<ListenerEntry>();
  let ready = false;
  let version = 0;
  let generation = 0;
  let replaceNext = true;
  let batchReplace = false;
  let batchChanged = new Map<string, HassEntityState | undefined>();
  let flushScheduled = false;
  let unsubProm: Promise<() => Promise<void> | void> | undefined;
  let unsubTimer: ReturnType<typeof setTimeout> | undefined;

  const flush = () => {
    flushScheduled = false;
    if (!batchReplace && !batchChanged.size) return;
    const change: EntityStatesChange = batchReplace
      ? { replace: true, changed: EMPTY_MAP }
      : { replace: false, changed: batchChanged };
    if (!batchReplace) batchChanged = new Map();
    batchReplace = false;
    for (const entry of [...listeners]) {
      if (!listeners.has(entry)) continue;
      let entryChange = change;
      if (!entry.initialized) {
        clearTimeout(entry.initialTimer);
        entry.initialTimer = undefined;
        entry.initialized = true;
        entryChange = { replace: true, changed: EMPTY_MAP };
      }
      try {
        entry.listener(states, entryChange);
      } catch (err) {
        Promise.reject(err);
      }
    }
  };

  const publish = () => {
    if (!batchReplace && !batchChanged.size) return;
    if (!batchUpdates) {
      flush();
      return;
    }
    if (flushScheduled) return;
    flushScheduled = true;
    Promise.resolve().then(flush);
  };

  const beginReplace = () => {
    replaceNext = false;
    states.clear();
    ready = true;
    version++;
    batchReplace = true;
    if (batchChanged.size) batchChanged = new Map();
  };

  const set = (entityId: string, next: HassEntityState) => {
    if (!batchReplace && !batchChanged.has(entityId)) {
      batchChanged.set(entityId, states.get(entityId));
    }
    states.set(entityId, next);
    version++;
  };

  const remove = (entityId: string) => {
    if (!states.has(entityId)) return;
    if (!batchReplace) {
      if (!batchChanged.has(entityId)) {
        batchChanged.set(entityId, states.get(entityId));
      } else if (batchChanged.get(entityId) === undefined) {
        batchChanged.delete(entityId);
      }
    }
    states.delete(entityId);
    version++;
  };

  const applyUpdates = (updates: StatesUpdates) => {
    try {
      if (replaceNext) beginReplace();
      if (updates.a) {
        for (const entityId in updates.a) {
          if (!hasOwn.call(updates.a, entityId)) continue;
          set(entityId, toState(entityId, updates.a[entityId]));
        }
      }
      if (updates.r) {
        for (const entityId of updates.r) {
          remove(entityId);
        }
      }
      if (updates.c) {
        for (const entityId in updates.c) {
          if (!hasOwn.call(updates.c, entityId)) continue;
          const current = states.get(entityId);
          if (!current) {
            console.warn("Received state update for unknown entity", entityId);
            continue;
          }
          set(entityId, applyDiff(current, updates.c[entityId]));
        }
      }
    } finally {
      publish();
    }
  };

  const markReplace = () => {
    replaceNext = true;
  };

  const refreshLegacy = () => {
    const gen = generation;
    return getStates(conn).then((result) => {
      if (gen !== generation) return;
      beginReplace();
      for (const state of result) {
        states.set(state.entity_id, state);
      }
      publish();
    });
  };

  const legacySubscribeUpdates = async (gen: number) => {
    const fetchStates = () =>
      getStates(conn).then(
        (result) => {
          if (gen !== generation) return;
          beginReplace();
          for (const state of result) {
            states.set(state.entity_id, state);
          }
          publish();
        },
        (err: unknown) => {
          if (conn.connected) throw err;
        },
      );
    const unsub = await conn.subscribeEvents<StateChangedEvent>((ev) => {
      if (gen !== generation || !ready) return;
      const { entity_id, new_state } = ev.data;
      if (new_state) {
        set(new_state.entity_id, new_state);
      } else {
        remove(entity_id);
      }
      publish();
    }, "state_changed");
    if (gen !== generation) {
      void unsub();
      return () => undefined;
    }
    conn.addEventListener("ready", fetchStates);
    fetchStates();
    return () => {
      conn.removeEventListener("ready", fetchStates);
      return unsub();
    };
  };

  const setup = () => {
    const gen = ++generation;
    replaceNext = true;
    conn.addEventListener("disconnected", handleDisconnect);
    if (atLeastHaVersion(conn.haVersion, 2022, 4, 0)) {
      conn.addEventListener("ready", markReplace);
      unsubProm = conn.subscribeMessage<StatesUpdates>(
        (updates) => {
          if (gen === generation) applyUpdates(updates);
        },
        { type: "subscribe_entities" },
      );
    } else {
      unsubProm = legacySubscribeUpdates(gen);
    }
    unsubProm.catch((err: unknown) => {
      if (!isConnectionLost(err)) throw err;
    });
  };

  const teardown = () => {
    unsubTimer = undefined;
    generation++;
    unsubProm?.then((unsub) => unsub()).catch(() => undefined);
    unsubProm = undefined;
    conn.removeEventListener("ready", markReplace);
    conn.removeEventListener("disconnected", handleDisconnect);
    states.clear();
    ready = false;
    version++;
    batchReplace = false;
    if (batchChanged.size) batchChanged = new Map();
  };

  const handleDisconnect = () => {
    if (unsubTimer !== undefined) {
      clearTimeout(unsubTimer);
      teardown();
    }
  };

  const store: EntityStatesStore = {
    states,
    get ready() {
      return ready;
    },
    subscribe(listener) {
      const entry: ListenerEntry = {
        listener,
        initialized: !ready || batchReplace,
      };
      listeners.add(entry);
      if (listeners.size === 1) {
        if (unsubTimer !== undefined) {
          clearTimeout(unsubTimer);
          unsubTimer = undefined;
        } else {
          setup();
        }
      }

      if (!entry.initialized) {
        entry.initialTimer = setTimeout(() => {
          entry.initialTimer = undefined;
          if (ready && listeners.has(entry)) {
            entry.initialized = true;
            listener(states, { replace: true, changed: EMPTY_MAP });
          }
        }, 0);
      }

      return () => {
        if (!listeners.delete(entry)) return;
        clearTimeout(entry.initialTimer);
        if (!listeners.size) {
          unsubTimer = setTimeout(teardown, UNSUB_GRACE_PERIOD);
        }
      };
    },
  };

  return {
    store,
    batchUpdates,
    getVersion: () => version,
    refreshLegacy,
  };
};

const getInternalEntityStatesStore = (
  conn: Connection,
  options?: EntityStatesStoreOptions,
): InternalStoreEntry => {
  const connRecord = conn as unknown as Record<string, unknown>;
  let entry = connRecord[STORE_KEY] as InternalStoreEntry | undefined;
  if (!entry) {
    const batchUpdates = options?.batchUpdates ?? false;
    entry = createEntityStatesStore(conn, batchUpdates);
    connRecord[STORE_KEY] = entry;
  } else if (
    options?.batchUpdates !== undefined &&
    entry.batchUpdates !== options.batchUpdates
  ) {
    console.warn(
      `Entity states store already exists with batchUpdates: ${entry.batchUpdates}, ignoring batchUpdates: ${options.batchUpdates}`,
    );
  }
  return entry;
};

export const getEntityStatesStore = (
  conn: Connection,
  options?: EntityStatesStoreOptions,
): EntityStatesStore => getInternalEntityStatesStore(conn, options).store;

// Above V8's fast-properties limit (1,020 keys), plain objects drop into
// dictionary mode where rebuilding from the Map beats spreading the old record.
const FAST_PROPS_LIMIT = 1020;

const mapToRecord = (
  states: ReadonlyMap<string, HassEntityState>,
): HassEntityStates => {
  const record: HassEntityStates = {};
  for (const [id, state] of states) {
    record[id] = state;
  }
  return record;
};

const toRecord = (
  states: ReadonlyMap<string, HassEntityState>,
  current: HassEntityStates | undefined,
  change: EntityStatesChange,
): HassEntityStates => {
  if (change.replace || !current || states.size > FAST_PROPS_LIMIT) {
    return mapToRecord(states);
  }
  for (const id of change.changed.keys()) {
    if (!states.has(id)) {
      return mapToRecord(states);
    }
  }
  const next = { ...current };
  for (const id of change.changed.keys()) {
    next[id] = states.get(id)!;
  }
  return next;
};

interface LegacyListenerEntry {
  listener: (state: HassEntityStates) => void;
  initialTimer?: ReturnType<typeof setTimeout>;
}

const createLegacyEntityStatesColl = (
  conn: Connection,
  entry: InternalStoreEntry,
): Collection<HassEntityStates> => {
  const { store } = entry;
  const listeners = new Set<LegacyListenerEntry>();
  let current: HassEntityStates | undefined;
  let currentVersion = -1;
  let cached: HassEntityStates | undefined;
  let cachedVersion = -1;
  let unsubStore: UnsubscribeFunc | undefined;

  return {
    get state() {
      if (!store.ready) {
        cached = undefined;
        return undefined as unknown as HassEntityStates;
      }
      const ver = entry.getVersion();
      if (current !== undefined && currentVersion === ver) {
        return current;
      }
      if (cached === undefined || cachedVersion !== ver) {
        cached = mapToRecord(store.states);
        cachedVersion = ver;
      }
      return cached;
    },
    refresh() {
      if (atLeastHaVersion(conn.haVersion, 2022, 4, 0)) {
        throw new Error("Collection does not support refresh");
      }
      return entry.refreshLegacy();
    },
    subscribe(listener) {
      const listenerEntry: LegacyListenerEntry = { listener };
      listeners.add(listenerEntry);
      if (listeners.size === 1) {
        unsubStore = store.subscribe((states, change) => {
          cached = undefined;
          const record = (current = toRecord(states, current, change));
          currentVersion = entry.getVersion();
          for (const item of [...listeners]) {
            if (!listeners.has(item)) continue;
            clearTimeout(item.initialTimer);
            item.initialTimer = undefined;
            try {
              item.listener(record);
            } catch (err) {
              Promise.reject(err);
            }
          }
        });
      } else if (current !== undefined) {
        listenerEntry.initialTimer = setTimeout(() => {
          listenerEntry.initialTimer = undefined;
          if (current !== undefined && listeners.has(listenerEntry)) {
            listener(current);
          }
        }, 0);
      }
      return () => {
        if (!listeners.delete(listenerEntry)) return;
        clearTimeout(listenerEntry.initialTimer);
        if (!listeners.size) {
          unsubStore?.();
          unsubStore = undefined;
          current = undefined;
          currentVersion = -1;
          cached = undefined;
        }
      };
    },
  };
};

/** @deprecated Use EntityStatesStoreOptions */
export type EntityStatesCollectionOptions = EntityStatesStoreOptions;

/** @deprecated Use getEntityStatesStore */
export const entityStatesColl = (
  conn: Connection,
  options?: EntityStatesCollectionOptions,
): Collection<HassEntityStates> => {
  const entry = getInternalEntityStatesStore(conn, options);
  const connRecord = conn as unknown as Record<string, unknown>;
  let coll = connRecord[LEGACY_COLL_KEY] as
    Collection<HassEntityStates> | undefined;
  if (!coll) {
    coll = createLegacyEntityStatesColl(conn, entry);
    connRecord[LEGACY_COLL_KEY] = coll;
  }
  return coll;
};

/** @deprecated Use getEntityStatesStore */
export const subscribeEntityStates = (
  conn: Connection,
  onChange: (state: HassEntityStates) => void,
  options?: EntityStatesCollectionOptions,
): UnsubscribeFunc => entityStatesColl(conn, options).subscribe(onChange);

/** @deprecated Use getEntityStatesStore */
export const entitiesColl = entityStatesColl;
/** @deprecated Use getEntityStatesStore */
export const subscribeEntities = subscribeEntityStates;
