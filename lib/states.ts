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

function applyUpdates(state: HassEntityStates, updates: StatesUpdates) {
  if (updates.a) {
    for (const entityId in updates.a) {
      const newState = updates.a[entityId];
      let last_changed = new Date(newState.lc * 1000).toISOString();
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
      delete state[entityId];
    }
  }

  if (updates.c) {
    for (const entityId in updates.c) {
      let entityState = state[entityId];

      if (!entityState) {
        console.warn("Received state update for unknown entity", entityId);
        continue;
      }

      entityState = { ...entityState };

      const { "+": toAdd, "-": toRemove } = updates.c[entityId];
      const attributesChanged = toAdd?.a || toRemove?.a;
      const attributes = attributesChanged
        ? { ...entityState.attributes }
        : entityState.attributes;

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
        if (toAdd.a) {
          Object.assign(attributes, toAdd.a);
        }
      }
      if (toRemove?.a) {
        for (const key of toRemove.a) {
          delete attributes[key];
        }
      }
      if (attributesChanged) {
        entityState.attributes = attributes;
      }
      state[entityId] = entityState;
    }
  }
}

export type EntityStatesCollectionOptions = {
  /**
   * Apply all messages that arrive in one websocket frame to one copy of the
   * states and call subscribers once per frame. Subscribers then miss a change
   * that is undone within the frame. The store state is still updated for
   * every message, in place until the frame is published. Applies when the
   * collection is created.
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
        if (!pending) {
          pending = replace ? {} : { ...store.state };
          replace = false;
          store.setState(pending, true, false);
          if (batchUpdates) {
            Promise.resolve().then(flush);
          }
        }
        applyUpdates(pending, ev);
        if (!batchUpdates) {
          flush();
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

export const entityStatesColl = (
  conn: Connection,
  options?: EntityStatesCollectionOptions,
) =>
  atLeastHaVersion(conn.haVersion, 2022, 4, 0)
    ? getCollection<HassEntityStates>(conn, "_ent", undefined, (conn, store) =>
        subscribeUpdates(conn, store, options?.batchUpdates ?? false),
      )
    : getCollection(
        conn,
        "_ent",
        legacyFetchEntityStates,
        legacySubscribeUpdates,
      );

export const subscribeEntityStates = (
  conn: Connection,
  onChange: (state: HassEntityStates) => void,
  options?: EntityStatesCollectionOptions,
): UnsubscribeFunc => entityStatesColl(conn, options).subscribe(onChange);

/** @deprecated Use entityStatesColl */
export const entitiesColl = entityStatesColl;
/** @deprecated Use subscribeEntityStates */
export const subscribeEntities = subscribeEntityStates;
