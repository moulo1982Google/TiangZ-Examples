import {
  SpawnSelectionCandidateKind,
  SpawnSelectionEntityKey,
  type SpawnSelectionCandidate,
  type SpawnSelectionCandidateRuntime,
  type SpawnSelectionEntityCandidate,
  type SpawnSelectionEntityCandidateKindValue,
  type SpawnSelectionGroupRuntime,
  type SpawnSelectionRuntimeState,
} from "#tiangz/module";

/** 实体候选的激活/停用出口；每次调用传入，不保存在状态里。 / Entity activation sink, passed per call and never stored in state. */
export interface SpawnSelectionSink {
  activate(candidate: Readonly<SpawnSelectionEntityCandidate>): void;
  deactivate(candidate: Readonly<SpawnSelectionEntityCandidate>): void;
}

type Roll = () => number;

/**
 * 层级刷点选择行为；候选槽在冷却到期前仍占容量，到期时只重抽该槽。状态全部在 Model 的
 * SpawnSelectionRuntimeState 中。
 *
 * Hierarchical spawn-selection behavior. A cooling slot keeps its capacity and only
 * that slot is rerolled when its deadline arrives. All state lives in the Model's
 * SpawnSelectionRuntimeState.
 */
export function StartSpawnSelection(state: SpawnSelectionRuntimeState, sink: SpawnSelectionSink, roll: Roll = Math.random): void {
  if (state.started) throw new Error("spawn selection runtime already started");
  state.started = true;
  for (const group of state.groups.values()) {
    if (state.parentByGroupId.has(group.definition.id)) continue;
    group.enabled = group.definition.initialActive !== false;
    if (group.enabled) Fill(state, group, sink, roll);
  }
}

export function AdvanceSpawnSelection(
  state: SpawnSelectionRuntimeState,
  nowMs: number,
  sink: SpawnSelectionSink,
  roll: Roll = Math.random,
): void {
  if (!state.started) return;
  const due = Array.from(state.groups.values())
    .flatMap((group) => group.candidates)
    .filter((candidate) => candidate.status === "pending" && candidate.eligibleAtMs <= nowMs)
    .sort((left, right) => left.eligibleAtMs - right.eligibleAtMs
      || left.owner.definition.id.localeCompare(right.owner.definition.id, "en")
      || candidateIdentity(left.definition).localeCompare(candidateIdentity(right.definition), "en"));
  for (const trigger of due) {
    if (trigger.status !== "pending" || trigger.eligibleAtMs > nowMs) continue;
    Reroll(state, trigger, sink, roll);
  }
}

export function SpawnSelectionOwns(
  state: SpawnSelectionRuntimeState,
  kind: SpawnSelectionEntityCandidateKindValue,
  spawnId: number,
): boolean {
  return state.entityByKey.has(SpawnSelectionEntityKey(kind, spawnId));
}

export function SpawnSelectionOwnsGroup(state: SpawnSelectionRuntimeState, groupId: string): boolean {
  return state.groups.has(groupId);
}

export function ActivateSpawnSelectionGroup(
  state: SpawnSelectionRuntimeState,
  groupId: string,
  sink: SpawnSelectionSink,
  roll: Roll = Math.random,
): boolean {
  const group = RequireRootGroup(state, groupId);
  if (!state.started) throw new Error("spawn selection runtime is not started");
  if (group.enabled) return false;
  group.enabled = true;
  Fill(state, group, sink, roll);
  return true;
}

export function DeactivateSpawnSelectionGroup(
  state: SpawnSelectionRuntimeState,
  groupId: string,
  sink: SpawnSelectionSink,
): boolean {
  const group = RequireRootGroup(state, groupId);
  if (!state.started) throw new Error("spawn selection runtime is not started");
  if (!group.enabled) return false;
  for (const selected of group.candidates.filter((candidate) => candidate.status !== "inactive")) {
    DeactivateCandidate(state, selected, sink);
  }
  group.selectedCount = 0;
  group.enabled = false;
  return true;
}

export function IsSpawnSelectionActive(
  state: SpawnSelectionRuntimeState,
  kind: SpawnSelectionEntityCandidateKindValue,
  spawnId: number,
): boolean {
  return state.entityByKey.get(SpawnSelectionEntityKey(kind, spawnId))?.status === "active";
}

export function SpawnSelectionActiveCount(state: SpawnSelectionRuntimeState, groupId: string): number {
  return state.groups.get(groupId)?.selectedCount ?? 0;
}

export function ReleaseSpawnSelectionCandidate(
  state: SpawnSelectionRuntimeState,
  kind: SpawnSelectionEntityCandidateKindValue,
  spawnId: number,
  eligibleAtMs: number,
): boolean {
  if (!Number.isFinite(eligibleAtMs) || eligibleAtMs < 0) {
    throw new Error("spawn selection eligibility deadline must be finite and non-negative");
  }
  const leaf = state.entityByKey.get(SpawnSelectionEntityKey(kind, spawnId));
  if (!leaf || leaf.status !== "active") return false;
  const parent = state.parentByGroupId.get(leaf.owner.definition.id);
  if (!parent) {
    leaf.status = "pending";
    leaf.eligibleAtMs = eligibleAtMs;
    return true;
  }
  leaf.status = "unavailable";
  leaf.eligibleAtMs = eligibleAtMs;
  if (parent.candidate.status === "active") {
    parent.candidate.status = "pending";
    parent.candidate.eligibleAtMs = eligibleAtMs;
  } else if (parent.candidate.status === "pending") {
    parent.candidate.eligibleAtMs = Math.min(parent.candidate.eligibleAtMs, eligibleAtMs);
  } else {
    throw new Error(`spawn selection parent is not active for child ${leaf.owner.definition.id}`);
  }
  return true;
}

function Reroll(
  state: SpawnSelectionRuntimeState,
  trigger: SpawnSelectionCandidateRuntime,
  sink: SpawnSelectionSink,
  roll: Roll,
): void {
  if (!RootOf(state, trigger.owner).enabled) return;
  const eligible = trigger.owner.candidates.filter(
    (candidate) => candidate === trigger || candidate.status === "inactive",
  );
  if (eligible.length === 0) throw new Error("spawn selection reroll has no eligible candidate");
  const selected = eligible[weightedIndex(eligible, roll())];
  if (!selected) throw new Error("spawn selection reroll did not select a candidate");
  if (selected === trigger) {
    DeactivateCandidate(state, trigger, sink);
    ActivateCandidate(state, trigger, sink, roll);
    return;
  }
  ActivateCandidate(state, selected, sink, roll);
  DeactivateCandidate(state, trigger, sink);
}

function Fill(state: SpawnSelectionRuntimeState, group: SpawnSelectionGroupRuntime, sink: SpawnSelectionSink, roll: Roll): void {
  const eligible = group.candidates.filter((candidate) => candidate.status === "inactive");
  while (group.selectedCount < group.definition.maximumActive && eligible.length > 0) {
    const selectedIndex = weightedIndex(eligible, roll());
    const [selected] = eligible.splice(selectedIndex, 1);
    if (!selected) break;
    ActivateCandidate(state, selected, sink, roll);
  }
}

function ActivateCandidate(
  state: SpawnSelectionRuntimeState,
  candidate: SpawnSelectionCandidateRuntime,
  sink: SpawnSelectionSink,
  roll: Roll,
): void {
  if (candidate.status !== "inactive") {
    throw new Error(`spawn selection candidate is not inactive: ${candidateIdentity(candidate.definition)}`);
  }
  if (candidate.definition.kind === SpawnSelectionCandidateKind.Group) {
    const child = state.groups.get(candidate.definition.groupId);
    if (!child) throw new Error(`spawn selection child group is missing: ${candidate.definition.groupId}`);
    candidate.status = "active";
    candidate.eligibleAtMs = 0;
    candidate.owner.selectedCount += 1;
    Fill(state, child, sink, roll);
    return;
  }
  sink.activate(candidate.definition);
  candidate.status = "active";
  candidate.eligibleAtMs = 0;
  candidate.owner.selectedCount += 1;
}

function DeactivateCandidate(
  state: SpawnSelectionRuntimeState,
  candidate: SpawnSelectionCandidateRuntime,
  sink: SpawnSelectionSink,
): void {
  if (candidate.status === "inactive") return;
  if (candidate.definition.kind === SpawnSelectionCandidateKind.Group) {
    const child = state.groups.get(candidate.definition.groupId);
    if (!child) throw new Error(`spawn selection child group is missing: ${candidate.definition.groupId}`);
    for (const selected of child.candidates.filter((member) => member.status !== "inactive")) {
      DeactivateCandidate(state, selected, sink);
    }
    child.selectedCount = 0;
  } else {
    sink.deactivate(candidate.definition);
  }
  candidate.status = "inactive";
  candidate.eligibleAtMs = 0;
  candidate.owner.selectedCount = Math.max(0, candidate.owner.selectedCount - 1);
}

function RequireRootGroup(state: SpawnSelectionRuntimeState, groupId: string): SpawnSelectionGroupRuntime {
  const group = state.groups.get(groupId);
  if (!group) throw new Error(`spawn selection group is missing: ${groupId}`);
  if (state.parentByGroupId.has(groupId)) {
    throw new Error(`spawn selection child group cannot be controlled directly: ${groupId}`);
  }
  return group;
}

function RootOf(state: SpawnSelectionRuntimeState, group: SpawnSelectionGroupRuntime): SpawnSelectionGroupRuntime {
  let current = group;
  while (true) {
    const parent = state.parentByGroupId.get(current.definition.id);
    if (!parent) return current;
    current = parent.group;
  }
}

function weightedIndex(candidates: readonly SpawnSelectionCandidateRuntime[], rawRoll: number): number {
  const total = candidates.reduce((sum, candidate) => sum + candidate.definition.weight, 0);
  const roll = Number.isFinite(rawRoll) ? Math.min(Math.max(rawRoll, 0), 0.999_999_999_999) : 0;
  const target = roll * total;
  let cumulative = 0;
  for (let index = 0; index < candidates.length; index += 1) {
    cumulative += candidates[index]?.definition.weight ?? 0;
    if (target < cumulative) return index;
  }
  return candidates.length - 1;
}

function candidateIdentity(candidate: Readonly<SpawnSelectionCandidate>): string {
  return candidate.kind === SpawnSelectionCandidateKind.Group
    ? `group:${candidate.groupId}`
    : `entity:${candidate.kind}:${candidate.spawnId}`;
}
