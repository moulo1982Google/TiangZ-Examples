import {
  SpawnSelectionCandidateKind,
  type SpawnSelectionCandidate,
  type SpawnSelectionEntityCandidateKindValue,
  type SpawnSelectionGroup,
} from "./SpawnSelectionContentProfileComponent";

export type SpawnSelectionCandidateStatus = "inactive" | "active" | "pending" | "unavailable";

/** 一个候选槽的运行状态；只由 Hotfix 刷点选择行为修改。 / Runtime state of one candidate slot, mutated only by the Hotfix selection behavior. */
export interface SpawnSelectionCandidateRuntime {
  readonly definition: Readonly<SpawnSelectionCandidate>;
  readonly owner: SpawnSelectionGroupRuntime;
  status: SpawnSelectionCandidateStatus;
  eligibleAtMs: number;
}

/** 一个选择组的运行状态。 / Runtime state of one selection group. */
export interface SpawnSelectionGroupRuntime {
  readonly definition: Readonly<SpawnSelectionGroup>;
  readonly candidates: SpawnSelectionCandidateRuntime[];
  selectedCount: number;
  enabled: boolean;
}

/** 子组到父组候选槽的反向链接。 / Back link from a child group to its parent candidate slot. */
export interface SpawnSelectionParentLink {
  readonly group: SpawnSelectionGroupRuntime;
  readonly candidate: SpawnSelectionCandidateRuntime;
}

/**
 * 层级刷点选择的稳定状态与索引。它只保存数据，不持有回调；选择算法在 Hotfix，
 * 因此热更后旧实例仍可被新代码继续使用。
 *
 * Stable state and indexes for hierarchical spawn selection. It stores data only
 * and holds no callbacks; the selection algorithm lives in Hotfix, so new code
 * keeps operating on the existing instance after a hot reload.
 */
export class SpawnSelectionRuntimeState {
  readonly groups = new Map<string, SpawnSelectionGroupRuntime>();
  readonly entityByKey = new Map<string, SpawnSelectionCandidateRuntime>();
  readonly parentByGroupId = new Map<string, SpawnSelectionParentLink>();
  started = false;

  constructor(groups: readonly Readonly<SpawnSelectionGroup>[]) {
    for (const definition of groups) {
      this.groups.set(definition.id, {
        definition,
        candidates: [],
        selectedCount: 0,
        enabled: false,
      });
    }
    for (const group of this.groups.values()) {
      for (const definition of group.definition.candidates) {
        const state: SpawnSelectionCandidateRuntime = {
          definition,
          owner: group,
          status: "inactive",
          eligibleAtMs: 0,
        };
        group.candidates.push(state);
        if (definition.kind === SpawnSelectionCandidateKind.Group) {
          const child = this.groups.get(definition.groupId);
          if (!child) throw new Error(`spawn selection child group is missing: ${definition.groupId}`);
          if (this.parentByGroupId.has(definition.groupId)) {
            throw new Error(`spawn selection child group has multiple parents: ${definition.groupId}`);
          }
          this.parentByGroupId.set(definition.groupId, { group, candidate: state });
        } else {
          const key = SpawnSelectionEntityKey(definition.kind, definition.spawnId);
          if (this.entityByKey.has(key)) throw new Error(`duplicate spawn selection entity: ${key}`);
          this.entityByKey.set(key, state);
        }
      }
    }
  }
}

/** 实体候选在索引中的键。 / Index key of an entity candidate. */
export function SpawnSelectionEntityKey(kind: SpawnSelectionEntityCandidateKindValue, spawnId: number): string {
  return `${kind}:${spawnId}`;
}
