import { Collection, getCollection } from "./collection.js";
import {
  HassEntityState,
  HassEntityStates,
  StateChangedEvent,
  UnsubscribeFunc,
} from "./types.js";
import { Connection } from "./connection.js";
import { Store } from "./store.js";
import { getStates } from "./commands.js";
import { atLeastHaVersion } from "./util.js";
import {
  applyUpdates,
  hasEffectiveUpdates,
  StatesUpdates,
} from "./state_updates.js";

const hasOwn = Object.prototype.hasOwnProperty;

export type EntityStatesDeltaListener = (
  states: HassEntityStates,
  changedIds: ReadonlySet<string>,
) => void;

export type EntityStateListener = (state: HassEntityState | undefined) => void;

interface DeltaEntry {
  listener: EntityStatesDeltaListener;
  initialized: boolean;
  unsubscribed: boolean;
  createdGen: number;
  initialTimer: number | undefined;
}

interface EntityEntry {
  listener: EntityStateListener;
  initialized: boolean;
  unsubscribed: boolean;
  createdGen: number;
  lastValue: HassEntityState | undefined;
  initialTimer: number | undefined;
}

function allKeysSet(
  states: HassEntityStates,
  prevStates?: HassEntityStates,
): Set<string> {
  const ids = new Set<string>();
  for (const entityId in states) {
    if (hasOwn.call(states, entityId)) {
      ids.add(entityId);
    }
  }
  if (prevStates) {
    for (const entityId in prevStates) {
      if (hasOwn.call(prevStates, entityId)) {
        ids.add(entityId);
      }
    }
  }
  return ids;
}

class EntityStatesTracker {
  deltaListeners = new Set<DeltaEntry>();
  entityListeners = new Map<string, Set<EntityEntry>>();
  activeCount = 0;
  collUnsub: UnsubscribeFunc | undefined;
  hasLoaded = false;
  prevStates: HassEntityStates | undefined;
  pendingChangedIds: Set<string> | undefined;
  pendingUpdate = false;
  dispatchGen = 0;
  private _dispatching = false;
  private _pendingQueue:
    | Array<{
        states: HassEntityStates;
        changedIds: ReadonlySet<string>;
        wasLoaded: boolean;
      }>
    | undefined;

  attach(coll: Collection<HassEntityStates>): void {
    this.activeCount++;
    if (this.activeCount === 1) {
      if (coll.state !== undefined) {
        this.hasLoaded = true;
        this.prevStates = coll.state;
      }
      this.collUnsub = coll.subscribe(this._onCollectionState);
    }
  }

  detach(): void {
    this.activeCount--;
    if (this.activeCount === 0) {
      const unsub = this.collUnsub;
      this.collUnsub = undefined;
      this.hasLoaded = false;
      this.prevStates = undefined;
      this.pendingChangedIds = undefined;
      this.pendingUpdate = false;
      this._pendingQueue = undefined;
      if (unsub) {
        unsub();
      }
    }
  }

  private _onCollectionState = (states: HassEntityStates): void => {
    if (this.activeCount === 0) {
      this.pendingUpdate = false;
      this.pendingChangedIds = undefined;
      return;
    }

    const pendingUpdate = this.pendingUpdate;
    const pendingChangedIds = this.pendingChangedIds;
    this.pendingUpdate = false;
    this.pendingChangedIds = undefined;

    // Ignore collection.subscribe's async initial echo when attached to already-loaded state.
    if (!pendingUpdate && states === this.prevStates) {
      return;
    }

    const wasLoaded = this.hasLoaded;
    const prevStates = this.prevStates;
    this.hasLoaded = true;
    this.prevStates = states;

    const changedIds = pendingChangedIds ?? allKeysSet(states, prevStates);

    if (this._dispatching) {
      if (!this._pendingQueue) {
        this._pendingQueue = [];
      }
      this._pendingQueue.push({ states, changedIds, wasLoaded });
      return;
    }

    this._dispatching = true;
    try {
      this._runDispatch(states, changedIds, wasLoaded);
      while (this._pendingQueue && this._pendingQueue.length > 0) {
        const next = this._pendingQueue.shift()!;
        if (this.activeCount === 0) {
          break;
        }
        this._runDispatch(next.states, next.changedIds, next.wasLoaded);
      }
    } finally {
      this._dispatching = false;
      this._pendingQueue = undefined;
    }
  };

  private _runDispatch(
    states: HassEntityStates,
    changedIds: ReadonlySet<string>,
    wasLoaded: boolean,
  ): void {
    const gen = ++this.dispatchGen;
    this._dispatchEntities(states, changedIds, wasLoaded, gen);
    this._dispatchDelta(states, changedIds, gen);
  }

  private _dispatchDelta(
    states: HassEntityStates,
    changedIds: ReadonlySet<string>,
    gen: number,
  ): void {
    const count = this.deltaListeners.size;
    if (count === 0) {
      return;
    }

    let fullKeys: Set<string> | undefined;
    const notifyEntry = (entry: DeltaEntry) => {
      if (entry.unsubscribed || entry.createdGen >= gen) {
        return;
      }
      let ids = changedIds;
      if (!entry.initialized) {
        if (entry.initialTimer !== undefined) {
          clearTimeout(entry.initialTimer);
          entry.initialTimer = undefined;
          if (!fullKeys) {
            fullKeys = allKeysSet(states);
          }
          ids = fullKeys;
        }
        entry.initialized = true;
      }
      entry.listener(states, ids);
    };

    if (count === 1) {
      notifyEntry(this.deltaListeners.values().next().value!);
      return;
    }

    const snapshot = Array.from(this.deltaListeners);
    for (let i = 0; i < snapshot.length; i++) {
      notifyEntry(snapshot[i]);
    }
  }

  private _dispatchEntities(
    states: HassEntityStates,
    changedIds: ReadonlySet<string>,
    wasLoaded: boolean,
    gen: number,
  ): void {
    const subscribedCount = this.entityListeners.size;
    if (subscribedCount === 0) {
      return;
    }

    if (!wasLoaded) {
      const entityIds = Array.from(this.entityListeners.keys());
      for (let i = 0; i < entityIds.length; i++) {
        this._notifyEntity(entityIds[i], states, gen, true);
      }
    } else if (changedIds.size <= subscribedCount) {
      for (const entityId of changedIds) {
        this._notifyEntity(entityId, states, gen, false);
      }
    } else {
      const entityIds = Array.from(this.entityListeners.keys());
      for (let i = 0; i < entityIds.length; i++) {
        const entityId = entityIds[i];
        if (changedIds.has(entityId)) {
          this._notifyEntity(entityId, states, gen, false);
        }
      }
    }
  }

  private _notifyEntity(
    entityId: string,
    states: HassEntityStates,
    gen: number,
    forceInitial: boolean,
  ): void {
    const entries = this.entityListeners.get(entityId);
    if (!entries || entries.size === 0) {
      return;
    }

    const nextValue = hasOwn.call(states, entityId)
      ? states[entityId]
      : undefined;

    const notifyEntry = (entry: EntityEntry) => {
      if (entry.unsubscribed || entry.createdGen >= gen) {
        return;
      }
      if (!forceInitial && entry.initialized && entry.lastValue === nextValue) {
        return;
      }
      if (entry.initialTimer !== undefined) {
        clearTimeout(entry.initialTimer);
        entry.initialTimer = undefined;
      }
      entry.initialized = true;
      entry.lastValue = nextValue;
      entry.listener(nextValue);
    };

    if (entries.size === 1) {
      notifyEntry(entries.values().next().value!);
      return;
    }

    const snapshot = Array.from(entries);
    for (let i = 0; i < snapshot.length; i++) {
      notifyEntry(snapshot[i]);
    }
  }
}

const trackers = new WeakMap<Connection, EntityStatesTracker>();

function getTracker(conn: Connection): EntityStatesTracker {
  let tracker = trackers.get(conn);
  if (!tracker) {
    tracker = new EntityStatesTracker();
    trackers.set(conn, tracker);
  }
  return tracker;
}

function commitWithChangedIds(
  tracker: EntityStatesTracker,
  changedIds: Set<string>,
  commit: () => void,
): void {
  const prevPendingChangedIds = tracker.pendingChangedIds;
  const prevPendingUpdate = tracker.pendingUpdate;
  tracker.pendingChangedIds = changedIds;
  tracker.pendingUpdate = true;
  try {
    commit();
  } finally {
    tracker.pendingChangedIds = prevPendingChangedIds;
    tracker.pendingUpdate = prevPendingUpdate;
  }
}

function processEvent(
  conn: Connection,
  store: Store<HassEntityStates>,
  updates: StatesUpdates,
  replace: boolean,
  onBeforeCommit?: () => void,
) {
  const prevState = store.state;
  if (!replace && !hasEffectiveUpdates(prevState, updates)) {
    if (updates.c) {
      for (const entityId in updates.c) {
        if (hasOwn.call(updates.c, entityId)) {
          console.warn("Received state update for unknown entity", entityId);
        }
      }
    }
    return;
  }

  const state: HassEntityStates = replace ? {} : { ...prevState };
  const tracker = trackers.get(conn);
  const trackDelta = tracker !== undefined && tracker.activeCount > 0;
  const changedIds = trackDelta && !replace ? new Set<string>() : undefined;

  applyUpdates(state, updates, changedIds);

  onBeforeCommit?.();

  if (trackDelta) {
    const finalChangedIds = replace
      ? allKeysSet(state, prevState)
      : changedIds!;
    commitWithChangedIds(tracker, finalChangedIds, () =>
      store.setState(state, true),
    );
  } else {
    store.setState(state, true);
  }
}

const subscribeUpdates = async (
  conn: Connection,
  store: Store<HassEntityStates>,
) => {
  let replace = true;
  let disposed = false;
  const markReplace = () => {
    replace = true;
  };

  conn.addEventListener("ready", markReplace);

  try {
    const unsub = await conn.subscribeMessage<StatesUpdates>(
      (ev) => {
        if (disposed) {
          return;
        }
        const isReplace = replace;
        processEvent(conn, store, ev, isReplace, () => {
          replace = false;
        });
      },
      {
        type: "subscribe_entities",
      },
    );

    return () => {
      disposed = true;
      conn.removeEventListener("ready", markReplace);
      void unsub();
    };
  } catch (err) {
    conn.removeEventListener("ready", markReplace);
    throw err;
  }
};

function legacyProcessEvent(
  conn: Connection,
  store: Store<HassEntityStates>,
  event: StateChangedEvent,
) {
  const state = store.state;
  if (state === undefined) return;

  const { entity_id, new_state } = event.data;
  const tracker = trackers.get(conn);
  const trackDelta = tracker !== undefined && tracker.activeCount > 0;

  if (new_state) {
    if (trackDelta) {
      commitWithChangedIds(tracker, new Set([new_state.entity_id]), () =>
        store.setState({ [new_state.entity_id]: new_state }),
      );
    } else {
      store.setState({ [new_state.entity_id]: new_state });
    }
  } else {
    if (!hasOwn.call(state, entity_id)) {
      return;
    }
    const newStates = { ...state };
    delete newStates[entity_id];
    if (trackDelta) {
      commitWithChangedIds(tracker, new Set([entity_id]), () =>
        store.setState(newStates, true),
      );
    } else {
      store.setState(newStates, true);
    }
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

const legacySubscribeUpdates = async (
  conn: Connection,
  store: Store<HassEntityStates>,
) => {
  let disposed = false;
  const unsub = await conn.subscribeEvents<StateChangedEvent>((ev) => {
    if (disposed) {
      return;
    }
    legacyProcessEvent(conn, store, ev as StateChangedEvent);
  }, "state_changed");

  return () => {
    disposed = true;
    void unsub();
  };
};

export const entityStatesColl = (conn: Connection) =>
  atLeastHaVersion(conn.haVersion, 2022, 4, 0)
    ? getCollection(conn, "_ent", undefined, subscribeUpdates)
    : getCollection(
        conn,
        "_ent",
        legacyFetchEntityStates,
        legacySubscribeUpdates,
      );

export const subscribeEntityStates = (
  conn: Connection,
  onChange: (state: HassEntityStates) => void,
): UnsubscribeFunc => entityStatesColl(conn).subscribe(onChange);

export const subscribeEntityStatesDelta = (
  conn: Connection,
  onChange: EntityStatesDeltaListener,
): UnsubscribeFunc => {
  const coll = entityStatesColl(conn);
  const tracker = getTracker(conn);
  const hasInitialState = coll.state !== undefined;

  const entry: DeltaEntry = {
    listener: onChange,
    initialized: false,
    unsubscribed: false,
    createdGen: tracker.dispatchGen,
    initialTimer: undefined,
  };

  tracker.deltaListeners.add(entry);
  tracker.attach(coll);

  if (hasInitialState) {
    entry.initialTimer = setTimeout(() => {
      entry.initialTimer = undefined;
      if (entry.unsubscribed || entry.initialized || coll.state === undefined) {
        return;
      }
      entry.initialized = true;
      const currentStates = coll.state;
      entry.listener(currentStates, allKeysSet(currentStates));
    }, 0);
  }

  return () => {
    if (entry.unsubscribed) {
      return;
    }
    entry.unsubscribed = true;
    clearTimeout(entry.initialTimer);
    entry.initialTimer = undefined;
    tracker.deltaListeners.delete(entry);
    tracker.detach();
  };
};

export const subscribeEntityState = (
  conn: Connection,
  entityId: string,
  onChange: EntityStateListener,
): UnsubscribeFunc => {
  const coll = entityStatesColl(conn);
  const tracker = getTracker(conn);
  const hasInitialState = coll.state !== undefined;

  const entry: EntityEntry = {
    listener: onChange,
    initialized: false,
    unsubscribed: false,
    createdGen: tracker.dispatchGen,
    lastValue: undefined,
    initialTimer: undefined,
  };

  let entries = tracker.entityListeners.get(entityId);
  if (!entries) {
    entries = new Set();
    tracker.entityListeners.set(entityId, entries);
  }
  entries.add(entry);
  tracker.attach(coll);

  if (hasInitialState) {
    entry.initialTimer = setTimeout(() => {
      entry.initialTimer = undefined;
      if (entry.unsubscribed || entry.initialized || coll.state === undefined) {
        return;
      }
      const currentStates = coll.state;
      const value = hasOwn.call(currentStates, entityId)
        ? currentStates[entityId]
        : undefined;
      entry.initialized = true;
      entry.lastValue = value;
      entry.listener(value);
    }, 0);
  }

  return () => {
    if (entry.unsubscribed) {
      return;
    }
    entry.unsubscribed = true;
    clearTimeout(entry.initialTimer);
    entry.initialTimer = undefined;
    const set = tracker.entityListeners.get(entityId);
    if (set) {
      set.delete(entry);
      if (set.size === 0) {
        tracker.entityListeners.delete(entityId);
      }
    }
    tracker.detach();
  };
};

/** @deprecated Use entityStatesColl */
export const entitiesColl = entityStatesColl;
/** @deprecated Use subscribeEntityStates */
export const subscribeEntities = subscribeEntityStates;
