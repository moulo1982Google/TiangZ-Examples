import { InteractableComponent, InteractableContentProfileComponent, MonsterComponent, MonsterContentProfileComponent, SpawnSelectionCandidateKind, SpawnSelectionComponent, SpawnSelectionContentProfileComponent, SpawnSelectionRuntimeState, type SpawnSelectionEntityCandidateKindValue } from "#tiangz/module";
import { systemFor } from "#tiangz/model";
import {
  ActivateSpawnSelectionGroup,
  AdvanceSpawnSelection,
  DeactivateSpawnSelectionGroup,
  ReleaseSpawnSelectionCandidate,
  SpawnSelectionOwns,
  SpawnSelectionOwnsGroup,
  StartSpawnSelection,
  type SpawnSelectionSink,
} from "./SpawnSelection";

const SPAWN_SELECTION_SWEEP_MS = 1_000;

@systemFor(SpawnSelectionComponent)
export class SpawnSelectionComponentSystem extends SpawnSelectionComponent {
  protected override Awake(_monster: MonsterComponent, _interactable: InteractableComponent): void {
    const profile = this.DomainScene().GetComponent(SpawnSelectionContentProfileComponent);
    this.ValidateCandidateCatalogs(profile);
    const runtime = new SpawnSelectionRuntimeState(profile.GetGroups());
    StartSpawnSelection(runtime, this.Sink());
    this.runtimeState = runtime;
    this.NewRepeatedTimer(SPAWN_SELECTION_SWEEP_MS, "Update1Hz");
    this.DomainScene().logger.info("spawn selection component ready", {
      groups: profile.GroupCount,
      candidates: profile.GetGroups().reduce((total, group) => total + group.candidates.length, 0),
    });
  }

  Owns(kind: SpawnSelectionEntityCandidateKindValue, spawnId: number): boolean {
    return SpawnSelectionOwns(this.Runtime(), kind, spawnId);
  }

  OwnsGroup(groupId: string): boolean {
    return SpawnSelectionOwnsGroup(this.Runtime(), groupId);
  }

  ActivateGroup(groupId: string): boolean {
    const activated = ActivateSpawnSelectionGroup(this.Runtime(), groupId, this.Sink());
    if (activated) this.DomainScene().logger.info("spawn selection group activated", { groupId });
    return activated;
  }

  DeactivateGroup(groupId: string): boolean {
    const deactivated = DeactivateSpawnSelectionGroup(this.Runtime(), groupId, this.Sink());
    if (deactivated) this.DomainScene().logger.info("spawn selection group deactivated", { groupId });
    return deactivated;
  }

  Release(kind: SpawnSelectionEntityCandidateKindValue, spawnId: number, eligibleAtMs: number): boolean {
    const released = ReleaseSpawnSelectionCandidate(this.Runtime(), kind, spawnId, eligibleAtMs);
    if (released) {
      this.DomainScene().logger.info("spawn selection candidate cooling", {
        kind,
        spawnId,
        eligibleAtMs,
      });
    }
    return released;
  }

  Update1Hz(): void {
    AdvanceSpawnSelection(this.Runtime(), Date.now(), this.Sink());
  }

  private Runtime(): SpawnSelectionRuntimeState {
    if (!this.runtimeState) throw new Error("spawn selection runtime is not initialized");
    return this.runtimeState;
  }

  /** 每次调用现取当前 Hotfix 行为，状态里不保存回调。 / Builds the sink from current Hotfix behavior per call; state never stores callbacks. */
  private Sink(): SpawnSelectionSink {
    const scene = this.DomainScene();
    return {
      activate: (candidate) => {
        if (candidate.kind === SpawnSelectionCandidateKind.Monster) {
          scene.GetComponent(MonsterComponent).ActivateSpawn(candidate.spawnId);
        } else {
          scene.GetComponent(InteractableComponent).ActivateSpawn(candidate.spawnId);
        }
        scene.logger.info("spawn selection candidate activated", {
          kind: candidate.kind,
          spawnId: candidate.spawnId,
        });
      },
      deactivate: (candidate) => {
        if (candidate.kind === SpawnSelectionCandidateKind.Monster) {
          scene.GetComponent(MonsterComponent).DeactivateSpawn(candidate.spawnId);
        } else {
          scene.GetComponent(InteractableComponent).DeactivateSpawn(candidate.spawnId);
        }
        scene.logger.info("spawn selection candidate deactivated", {
          kind: candidate.kind,
          spawnId: candidate.spawnId,
        });
      },
    };
  }

  private ValidateCandidateCatalogs(profile: SpawnSelectionContentProfileComponent): void {
    const monsters = new Map(
      this.DomainScene().GetComponent(MonsterContentProfileComponent).GetSpawns()
        .map((spawn) => [spawn.id, spawn]),
    );
    const interactables = new Map(
      this.DomainScene().GetComponent(InteractableContentProfileComponent).GetSpawns()
        .map((spawn) => [spawn.id, spawn]),
    );
    for (const group of profile.GetGroups()) {
      for (const candidate of group.candidates) {
        if (candidate.kind === SpawnSelectionCandidateKind.Group) continue;
        const spawn = candidate.kind === SpawnSelectionCandidateKind.Monster
          ? monsters.get(candidate.spawnId)
          : interactables.get(candidate.spawnId);
        if (!spawn) {
          throw new Error(
            `spawn selection group ${group.id} references missing candidate ${candidate.kind}:${candidate.spawnId}`,
          );
        }
        if (spawn.initialSpawn) {
          throw new Error(
            `spawn selection candidate ${candidate.kind}:${candidate.spawnId} must not set initialSpawn`,
          );
        }
      }
    }
  }
}
