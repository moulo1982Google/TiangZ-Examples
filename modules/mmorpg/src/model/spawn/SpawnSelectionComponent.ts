import { Component, component, lifecycle } from "#tiangz/core";
import type { InteractableComponent } from "../interactable/InteractableComponent";
import type { MonsterComponent } from "../monster/MonsterComponent";
import type { SpawnSelectionEntityCandidateKindValue } from "./SpawnSelectionContentProfileComponent";
import type { SpawnSelectionRuntimeState } from "./SpawnSelectionRuntimeState";

export interface SpawnSelectionComponent {
  Owns(kind: SpawnSelectionEntityCandidateKindValue, spawnId: number): boolean;
  OwnsGroup(groupId: string): boolean;
  /** 显式启用一个受外部条件控制的根组；已启用时保持幂等。 / Explicitly enables a condition-controlled root group; idempotent while enabled. */
  ActivateGroup(groupId: string): boolean;
  /** 显式停用根组并递归移除当前子树；已停用时保持幂等。 / Explicitly disables a root group and recursively removes its selected subtree; idempotent while disabled. */
  DeactivateGroup(groupId: string): boolean;
  /** 活跃候选进入冷却；到期时所在组重新抽取。 / Moves an active candidate into cooldown; its group reselects when due. */
  Release(kind: SpawnSelectionEntityCandidateKindValue, spawnId: number, eligibleAtMs: number): boolean;
}

/** 地图级中立刷点选择运行时。 / Map-level neutral spawn-selection runtime. */
@component()
@lifecycle({ awake: true })
export class SpawnSelectionComponent extends Component<[
  monster: MonsterComponent,
  interactable: InteractableComponent,
]> {
  /** 刷点选择的稳定状态；选择行为在 Hotfix，热更后继续沿用同一实例。 / Stable spawn-selection state; behavior lives in Hotfix and keeps using this instance after a hot reload. */
  protected runtimeState: SpawnSelectionRuntimeState | undefined;
}
