import { epochSecondsToIso } from "./iso.js";
import { Context, HassEntityStates } from "./types.js";

export interface EntityState {
  /** state */
  s: string;
  /** attributes */
  a: { [key: string]: any };
  /** context */
  c: Context | string;
  /** last_changed; if set, also applies to lu */
  lc: number;
  /** last_updated */
  lu?: number;
}

export interface EntityStateRemove {
  /** attributes */
  a: string[];
}

export interface EntityDiff {
  /** additions */
  "+"?: Partial<EntityState>;
  /** subtractions */
  "-"?: EntityStateRemove;
}

export interface StatesUpdates {
  /** add */
  a?: Record<string, EntityState>;
  /** remove */
  r?: string[];
  /** change */
  c?: Record<string, EntityDiff>;
}

const hasOwn = Object.prototype.hasOwnProperty;

const CLONED_ENTITY = 1;
const CLONED_ATTRIBUTES = 2;
const CLONED_CONTEXT = 4;

function setOwn(target: Record<string, any>, key: string, value: any): void {
  if (key === "__proto__") {
    Object.defineProperty(target, key, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  } else {
    target[key] = value;
  }
}

// Rebuild attributes without `delete` so V8 keeps fast properties mode.
// `removeKeys` takes precedence over `addAttrs`, matching applying additions then removals.
function rebuildAttributes(
  oldAttrs: Record<string, any>,
  removeKeys: string[],
  addAttrs?: Record<string, any>,
): Record<string, any> {
  if (Array.isArray(removeKeys)) {
    const len = removeKeys.length;
    if (len === 0) {
      return addAttrs ? { ...oldAttrs, ...addAttrs } : { ...oldAttrs };
    }
    if (len === 1) {
      const skip0 = removeKeys[0];
      const out: Record<string, any> = {};
      for (const k in oldAttrs) {
        if (k !== skip0 && hasOwn.call(oldAttrs, k)) {
          setOwn(out, k, oldAttrs[k]);
        }
      }
      if (addAttrs) {
        for (const k in addAttrs) {
          if (k !== skip0 && hasOwn.call(addAttrs, k)) {
            setOwn(out, k, addAttrs[k]);
          }
        }
      }
      return out;
    }
    if (len === 2) {
      const skip0 = removeKeys[0];
      const skip1 = removeKeys[1];
      const out: Record<string, any> = {};
      for (const k in oldAttrs) {
        if (k !== skip0 && k !== skip1 && hasOwn.call(oldAttrs, k)) {
          setOwn(out, k, oldAttrs[k]);
        }
      }
      if (addAttrs) {
        for (const k in addAttrs) {
          if (k !== skip0 && k !== skip1 && hasOwn.call(addAttrs, k)) {
            setOwn(out, k, addAttrs[k]);
          }
        }
      }
      return out;
    }
  }

  const skipSet = new Set(removeKeys);
  const out: Record<string, any> = {};
  for (const k in oldAttrs) {
    if (!skipSet.has(k) && hasOwn.call(oldAttrs, k)) {
      setOwn(out, k, oldAttrs[k]);
    }
  }
  if (addAttrs) {
    for (const k in addAttrs) {
      if (!skipSet.has(k) && hasOwn.call(addAttrs, k)) {
        setOwn(out, k, addAttrs[k]);
      }
    }
  }
  return out;
}

export function hasEffectiveUpdates(
  prevState: HassEntityStates | undefined,
  updates: StatesUpdates,
): boolean {
  if (updates.a) {
    for (const entityId in updates.a) {
      if (hasOwn.call(updates.a, entityId)) {
        return true;
      }
    }
  }
  if (updates.r && prevState) {
    for (const entityId of updates.r) {
      if (hasOwn.call(prevState, entityId)) {
        return true;
      }
    }
  }
  if (updates.c && prevState) {
    for (const entityId in updates.c) {
      if (
        hasOwn.call(updates.c, entityId) &&
        hasOwn.call(prevState, entityId) &&
        prevState[entityId]
      ) {
        return true;
      }
    }
  }
  return false;
}

export function applyUpdates(
  state: HassEntityStates,
  updates: StatesUpdates,
  changedIds?: Set<string>,
  clonedMask?: Map<string, number>,
): void {
  if (updates.a) {
    for (const entityId in updates.a) {
      if (!hasOwn.call(updates.a, entityId)) {
        continue;
      }
      const newState = updates.a[entityId];
      const last_changed = epochSecondsToIso(newState.lc);
      const isStringContext = typeof newState.c === "string";
      state[entityId] = {
        entity_id: entityId,
        state: newState.s,
        attributes: newState.a,
        context: isStringContext
          ? { id: newState.c as string, parent_id: null, user_id: null }
          : (newState.c as Context),
        last_changed,
        last_updated:
          newState.lu && newState.lu !== newState.lc
            ? epochSecondsToIso(newState.lu)
            : last_changed,
      };
      changedIds?.add(entityId);
      if (clonedMask) {
        clonedMask.set(
          entityId,
          isStringContext ? CLONED_ENTITY | CLONED_CONTEXT : CLONED_ENTITY,
        );
      }
    }
  }

  if (updates.r) {
    for (const entityId of updates.r) {
      if (hasOwn.call(state, entityId)) {
        delete state[entityId];
        changedIds?.add(entityId);
        clonedMask?.delete(entityId);
      }
    }
  }

  if (updates.c) {
    for (const entityId in updates.c) {
      if (!hasOwn.call(updates.c, entityId)) {
        continue;
      }
      let entityState = hasOwn.call(state, entityId)
        ? state[entityId]
        : undefined;

      if (!entityState) {
        console.warn("Received state update for unknown entity", entityId);
        continue;
      }

      let mask = clonedMask ? (clonedMask.get(entityId) ?? 0) : 0;

      if ((mask & CLONED_ENTITY) === 0) {
        entityState = { ...entityState };
        mask |= CLONED_ENTITY;
      }

      const { "+": toAdd, "-": toRemove } = updates.c[entityId];

      if (toAdd) {
        if (toAdd.s !== undefined) {
          entityState.state = toAdd.s;
        }
        if (toAdd.c) {
          if ((mask & CLONED_CONTEXT) !== 0) {
            if (typeof toAdd.c === "string") {
              entityState.context.id = toAdd.c;
            } else {
              Object.assign(entityState.context, toAdd.c);
            }
          } else {
            if (typeof toAdd.c === "string") {
              entityState.context = { ...entityState.context, id: toAdd.c };
            } else {
              entityState.context = { ...entityState.context, ...toAdd.c };
            }
            mask |= CLONED_CONTEXT;
          }
        }
        if (toAdd.lc) {
          entityState.last_updated = entityState.last_changed =
            epochSecondsToIso(toAdd.lc);
        } else if (toAdd.lu) {
          entityState.last_updated = epochSecondsToIso(toAdd.lu);
        }
      }

      if (toRemove?.a) {
        entityState.attributes = rebuildAttributes(
          entityState.attributes,
          toRemove.a,
          toAdd?.a,
        );
        mask |= CLONED_ATTRIBUTES;
      } else if (toAdd?.a) {
        if ((mask & CLONED_ATTRIBUTES) === 0) {
          entityState.attributes = { ...entityState.attributes, ...toAdd.a };
          mask |= CLONED_ATTRIBUTES;
        } else {
          Object.assign(entityState.attributes, toAdd.a);
        }
      }

      state[entityId] = entityState;
      changedIds?.add(entityId);
      if (clonedMask) {
        clonedMask.set(entityId, mask);
      }
    }
  }
}
