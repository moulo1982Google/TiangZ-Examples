import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { HotfixSystem } from "../../../TiangZ/app/core/hotReload/HotfixSystem";
import type { HotfixManifest } from "../../../TiangZ/app/core/hotReload/contracts";
import { InitializeGameSingletons } from "../../../TiangZ/app/core/runtime/Game";
import { ProcessHost } from "../../../TiangZ/app/core/runtime/host";
import { Scene } from "../../../TiangZ/app/core/runtime/entities";
import { SingletonRegistry } from "../../../TiangZ/app/core/runtime/Singleton";
import { UnitComponent } from "../../../TiangZ/app/core/runtime/Unit";
import { scene } from "../../../TiangZ/app/core/runtime/metadata";
import {
  BuffComponent,
  CombatComponent,
  CombatStateComponent,
  CurrencyComponent,
  DamageSchool,
  GameErrCode,
  ItemComponent,
  MapComponent,
  MapHostComponent,
  NativeUnitRef,
  NpcRepairComponent,
  NpcShopComponent,
  NumericComponent,
  NumericType,
  OwnedUnitCommand,
  OwnedUnitReaction,
  PlayerPersistenceComponent,
  PlayerTradeComponent,
  PlayerTradePhase,
  PlayerUnit,
  PositionComponent,
  SkillComponent,
  SpatialMode,
  SummonComponent,
  TrainerComponent,
  UnitGateComponent,
  WorldTopologyRegistry,
  WorldZoneTopology,
} from "../../modules/mmorpg/src/model/public";
import {
  EncodePlayerTradeReceipt,
} from "../../modules/mmorpg/src/hotfix/trade/PlayerTradeTransaction";
import { SystemErrCode } from "../../../TiangZ/app/core/public";
import { IsDerivedNumericType } from "../../modules/mmorpg/src/model/numeric/NumericType";
import type { NativeHostOpsApi } from "../../modules/mmorpg/src/model/generated/native/NativeOps";
import type { AoiVisibilityDelta, MapAoiComponent } from "../../modules/mmorpg/src/model/map/MapAoiComponent";

const NATIVE_OPS_GLOBAL_KEY =
  "__etsModuleNative_1daec00d71cba725a25be43a8a06fc02d4b2d5b2d13641289e2a60521900ed95";

@scene({ sceneType: "SeamlessIntegrationTest" })
class SeamlessIntegrationScene extends Scene {}

function installNativeHostOps(): void {
  let nextHandle = 1;
  const entities = new Map<number, Float64Array>();
  const numerics = new Map<number, Map<number, bigint>>();
  const ops = {
    entityCreate: (_type: number, values: Float64Array) => {
      const handle = nextHandle++;
      entities.set(handle, values.slice());
      return handle;
    },
    entityDestroy: (handle: number) => {
      entities.delete(handle);
      numerics.delete(handle);
    },
    entityGetNumber: (handle: number, field: number) => entities.get(handle)![field - 1]!,
    entitySetNumber: (handle: number, field: number, value: number) => {
      entities.get(handle)![field - 1] = value;
    },
    numericAttach: (handle: number) => {
      numerics.set(handle, new Map());
    },
    numericDetach: (handle: number) => {
      numerics.delete(handle);
    },
    numericGet: (handle: number, type: number) => numerics.get(handle)?.get(type) ?? 0n,
    numericSet: (handle: number, type: number, value: bigint) => {
      const values = numerics.get(handle)!;
      if (IsDerivedNumericType(type)) throw new Error("derived Numeric is read-only");
      if (values.get(type) === value) return false;
      values.set(type, value);
      const target = Math.trunc(type / 10);
      const suffix = type % 10;
      if (IsDerivedNumericType(target) && suffix >= 1 && suffix <= 3) {
        const base = values.get(target * 10 + 1) ?? 0n;
        const addition = values.get(target * 10 + 2) ?? 0n;
        const pct = values.get(target * 10 + 3) ?? 0n;
        values.set(target, (base + addition) * (100n + pct) / 100n);
      }
      return true;
    },
    unitSetMovementInput: () => true,
    unitSetGridMovementTarget: () => true,
    unitResetMovement: () => {},
  } as unknown as NativeHostOpsApi;

  (globalThis as Record<string, unknown>)[NATIVE_OPS_GLOBAL_KEY] = ops;
}

function testHotfixManifest(): HotfixManifest {
  return {
    formatVersion: 1,
    bundleVersion: "seamless-integration-test",
    modelFingerprint: "seamless-integration-test",
    modelSourceHash: "seamless-integration-test",
    protocolFingerprint: "seamless-integration-test",
    stableCoreApiHash: "seamless-integration-test",
    nativeSchemaHash: "seamless-integration-test",
    hotfixHash: "seamless-integration-test",
    buildMode: "demo",
  };
}

function createRealMapHarness(options: {
  mapId: number;
  mapInstanceId: bigint;
  serverTick: number;
  widthCells?: number;
  depthCells?: number;
}) {
  const host = new ProcessHost(`seamless-test-${options.mapId}`);
  const testScene = host.spawnScene(`map-${options.mapId}`, SeamlessIntegrationScene);
  const units = testScene.AddComponent(UnitComponent);
  const attached = new Set<number>();
  const aoi = {
    Attach(unit: { UnitId: number }): readonly AoiVisibilityDelta[] {
      attached.add(unit.UnitId);
      return [{ observerId: unit.UnitId, subjectId: unit.UnitId, visible: true }];
    },
    Detach(unit: { UnitId: number }): readonly AoiVisibilityDelta[] {
      attached.delete(unit.UnitId);
      return [{ observerId: unit.UnitId, subjectId: unit.UnitId, visible: false }];
    },
    IsAttached(unit: { UnitId: number }): boolean {
      return attached.has(unit.UnitId);
    },
    VisibleUnitIds(): readonly number[] {
      return [...attached];
    },
  } as unknown as MapAoiComponent;

  const map = Object.create(MapComponent.prototype) as any;
  const publishedAoiDeltas: Array<{ audience: unknown; payload: any; tick: number }> = [];
  const publishedClientRoutes = new Map<number, string>();
  const playersByChar = new Map<bigint, PlayerUnit>();

  const props: Record<string, unknown> = {
    owner: testScene,
    mapId: options.mapId,
    mapInstanceId: options.mapInstanceId,
    serverTick: options.serverTick,
    spatialProfile: {
      spatialMode: SpatialMode.Grid2D,
      widthCells: options.widthCells ?? 150,
      depthCells: options.depthCells ?? 150,
      cellSizeMeters: 1,
      spawnX: 0,
      spawnY: 0,
      spawnZ: 0,
      spawnYaw: 0,
    },
    units,
    aoi,
    players: {
      Get: (charId: bigint) => playersByChar.get(charId),
      Remove: (unit: PlayerUnit) => playersByChar.delete(unit.CharacterId),
    },
    gateNamesByUnitId: publishedClientRoutes,
    retiredObserverIds: new Set<number>(),
    unsynchronizedClientViewUnitIds: new Set<number>(),
    pendingInitialSnapshots: new Map(),
    pendingPlayerEntries: [],
    pendingPlayerEnterChanges: [],
    pendingSpatialChanges: new Map(),
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    clientBroadcast: {
      Publish: vi.fn(async (audience: unknown, _desc: unknown, payload: any, tick: number) => {
        publishedAoiDeltas.push({ audience, payload, tick });
      }),
    },
    DomainScene: () => testScene,
    PublishVisibilityChanges: vi.fn(async () => undefined),
    PublishOwnedUnitResources: vi.fn(async () => true),
  };
  for (const [key, value] of Object.entries(props)) {
    Object.defineProperty(map, key, { value, configurable: true, writable: true });
  }

  // Wire MapComponent into scene lookup
  const origTryGet = testScene.TryGetComponent.bind(testScene);
  const origGet = testScene.GetComponent.bind(testScene);
  vi.spyOn(testScene, "TryGetComponent").mockImplementation((ctor: any) => {
    if (ctor === MapComponent) return map;
    return origTryGet(ctor);
  });
  vi.spyOn(testScene, "GetComponent").mockImplementation((ctor: any) => {
    if (ctor === MapComponent) return map;
    return origGet(ctor);
  });

  const summons = testScene.AddComponent(SummonComponent, map as MapComponent, aoi);
  const trades = testScene.AddComponent(PlayerTradeComponent);

  function spawnPlayer(unitId: number, characterId: bigint, account: string, cellX: number, cellZ: number): PlayerUnit {
    const player = units.Create(unitId, PlayerUnit, {
      account,
      characterId,
      playerConfigId: 1,
      mapId: options.mapId,
      mapInstanceId: options.mapInstanceId,
    });
    const native = player.AddComponent(NativeUnitRef, {
      id: unitId,
      instanceId: player.InstanceId,
      mapId: options.mapId,
    });
    const pos = player.AddComponent(PositionComponent, native, 150, 150, 1);
    pos.SetGridCell(cellX, cellZ, 0, 0);
    player.AddComponent(NumericComponent, {
      [NumericType.CurrentHp]: 100n,
      [NumericType.MaxHpBase]: 100n,
      [NumericType.CurrentMp]: 100n,
      [NumericType.MaxMpBase]: 100n,
      [NumericType.Level]: 5n,
      [NumericType.MoveSpeedBase]: 7_000n,
      [NumericType.AttackSpeedBase]: 1_500n,
    });
    player.AddComponent(CurrencyComponent);
    player.AddComponent(ItemComponent);
    player.AddComponent(CombatComponent);
    player.AddComponent(CombatStateComponent);
    player.AddComponent(BuffComponent);
    player.AddComponent(SkillComponent);
    player.AddComponent(PlayerPersistenceComponent, {} as any, {
      inventory: 0n,
      progression: 0n,
      quest: 0n,
      runtime: 0n,
      wallet: 0n,
    });
    player.AddComponent(UnitGateComponent, "gate_1", 1n);
    publishedClientRoutes.set(unitId, "gate_1");
    return player;
  }

  return {
    scene: testScene,
    map: map as MapComponent & Record<string, any>,
    units,
    aoi,
    attached,
    summons,
    trades,
    playersByChar,
    publishedAoiDeltas,
    spawnPlayer,
  };
}

beforeAll(async () => {
  InitializeGameSingletons(
    { fixedUpdateMs: 50, maxCatchUpSteps: 2 },
    { originServerId: 41, workerId: 2 },
  );
  installNativeHostOps();
  HotfixSystem.Begin(testHotfixManifest());
  await import("../../modules/mmorpg/src/hotfix/numeric/NumericComponentSystem");
  await import("../../modules/mmorpg/src/hotfix/numeric/NumericRegenerationComponentSystem");
  await import("../../modules/mmorpg/src/hotfix/currency/CurrencyComponentSystem");
  await import("../../modules/mmorpg/src/hotfix/item/ItemComponentSystem");
  await import("../../modules/mmorpg/src/hotfix/combat/CombatComponentSystem");
  await import("../../modules/mmorpg/src/hotfix/buff/BuffSystem");
  await import("../../modules/mmorpg/src/hotfix/buff/BuffComponentSystem");
  await import("../../modules/mmorpg/src/hotfix/map/PlayerUnitSystem");
  await import("../../modules/mmorpg/src/hotfix/skill/SkillComponentSystem");
  await import("../../modules/mmorpg/src/hotfix/summon/SummonedUnitSystem");
  await import("../../modules/mmorpg/src/hotfix/summon/SummonComponentSystem");
  await import("../../modules/mmorpg/src/hotfix/trade/PlayerTradeComponentSystem");
  await import("../../modules/mmorpg/src/hotfix/shop/NpcShopComponentSystem");
  await import("../../modules/mmorpg/src/hotfix/repair/NpcRepairComponentSystem");
  await import("../../modules/mmorpg/src/hotfix/trainer/TrainerComponentSystem");
  HotfixSystem.Commit();
});

beforeEach(() => {
  installNativeHostOps();
  WorldTopologyRegistry.Configure(
    new WorldZoneTopology([
      {
        worldId: 1,
        mapConfigId: 1,
        worldOriginX: 0,
        worldOriginZ: 0,
        coreBounds: { minX: -74, maxX: 45, minZ: -74, maxZ: 73 },
      },
      {
        worldId: 1,
        mapConfigId: 2,
        worldOriginX: 90,
        worldOriginZ: 0,
        coreBounds: { minX: 45, maxX: 163, minZ: -74, maxZ: 73 },
      },
    ]),
  );
});

afterEach(() => {
  WorldTopologyRegistry.Reset();
  vi.restoreAllMocks();
});

afterAll(() => {
  delete (globalThis as Record<string, unknown>)[NATIVE_OPS_GLOBAL_KEY];
  SingletonRegistry.DestroyAll();
});

describe("Real MapComponent + MapHostComponent B1 Seamless Integration", () => {
  it("preserves monotonic movementSequence, Grid2D sub-cell phase, young-shard moveStartTick clamp, and u32::MAX sentinel (P0-6)", () => {
    const src = createRealMapHarness({ mapId: 1, mapInstanceId: 1n, serverTick: 100 });
    const dst = createRealMapHarness({ mapId: 2, mapInstanceId: 90002n, serverTick: 2 });

    const srcPlayer = src.spawnPlayer(1001, 101n, "alice", 50, 4);
    const dstPlayer = dst.spawnPlayer(1001, 101n, "alice", -40, 4);

    // 1. Active normal Grid2D sub-cell step: elapsed=5 ticks, remaining=3 ticks, dst serverTick=2 (< elapsed!)
    const srcNative = srcPlayer.GetComponent(NativeUnitRef);
    srcNative.sequence = 250;
    srcNative.inputX = 1;
    srcNative.inputZ = 0;
    srcNative.moving = 1;
    srcNative.moveStartTick = 95;
    srcNative.moveEndTick = 103;
    srcNative.targetCellX = 51;
    srcNative.targetCellZ = 4;
    srcNative.gridGoalActive = 1;
    srcNative.gridGoalCellX = 55;
    srcNative.gridGoalCellZ = 4;

    const continuation = src.map.CaptureMovementContinuation(srcPlayer, -90, 0);
    expect(continuation).toMatchObject({
      movementSequence: 250,
      inputX: 1,
      inputZ: 0,
      moving: true,
      targetCellX: -39,
      targetCellZ: 4,
      elapsedStepTicks: 5,
      remainingStepTicks: 3,
      gridGoalActive: true,
      gridGoalCellX: -35,
      gridGoalCellZ: 4,
    });

    dst.map.ApplyMovementContinuation(dstPlayer, continuation);
    const dstNative = dstPlayer.GetComponent(NativeUnitRef);
    expect(dstNative.sequence).toBe(250);
    expect(dstNative.moving).toBe(1);
    expect(dstNative.targetCellX).toBe(-39);
    // Young shard serverTick=2 < elapsedStepTicks=5 -> clamped cleanly to 0 (no underflow!)
    expect(dstNative.moveStartTick).toBe(0);
    expect(dstNative.moveEndTick).toBe(5);
    expect(dstNative.gridGoalCellX).toBe(-35);

    // 2. External-snapshot sentinel moveEndTick === 0xffff_ffff must round-trip without u32 overflow!
    srcNative.moveStartTick = 0;
    srcNative.moveEndTick = 0xffff_ffff;
    const sentinelContinuation = src.map.CaptureMovementContinuation(srcPlayer, -90, 0);
    expect(sentinelContinuation.remainingStepTicks).toBe(0xffff_ffff);
    expect(sentinelContinuation.elapsedStepTicks).toBe(0);

    dst.map.ApplyMovementContinuation(dstPlayer, sentinelContinuation);
    expect(dstNative.moveStartTick).toBe(0);
    expect(dstNative.moveEndTick).toBe(0xffff_ffff);
    expect(dstNative.moving).toBe(1);
  });

  it("enforces RequireClientViewSynchronized across map-local RPC systems until PublishInitialSnapshot(seamless) succeeds with live entities (P0-5 & P1-3)", async () => {
    const dst = createRealMapHarness({ mapId: 2, mapInstanceId: 90002n, serverTick: 50 });
    const player = dst.spawnPlayer(1001, 101n, "alice", -38, 0);
    const lateNpcOrPlayer = dst.spawnPlayer(2002, 202n, "bob_entered_during_handoff", -36, 0);
    dst.playersByChar.set(101n, player);
    dst.playersByChar.set(202n, lateNpcOrPlayer);

    // Mark unsynchronized just like PrepareLocal/PrepareRemote in seamless mode
    dst.map.MarkClientViewUnsynchronized(player);

    // Direct guard + real Systems all reject with SystemErrCode.ActorTransferring before snapshot ack
    expect(() => dst.map.RequireClientViewSynchronized(player)).toThrowError(
      expect.objectContaining({ code: SystemErrCode.ActorTransferring }),
    );
    expect(() => player.ToggleAutoAttack(2002, true)).toThrowError(
      expect.objectContaining({ code: SystemErrCode.ActorTransferring }),
    );
    expect(() => dst.trades.Request(player, 2002)).toThrowError(
      expect.objectContaining({ code: SystemErrCode.ActorTransferring }),
    );
    expect(() =>
      dst.summons.CommandOwnedUnit(player, 9999, OwnedUnitCommand.Attack, 2002),
    ).toThrowError(
      expect.objectContaining({ code: SystemErrCode.ActorTransferring }),
    );

    const shop = dst.scene.AddComponent(NpcShopComponent, {} as any);
    await expect(
      shop.Sell(player, { npcUnitId: 500, itemId: 1n, count: 1, operationId: "op-1" }),
    ).rejects.toMatchObject({ code: SystemErrCode.ActorTransferring });

    const repair = dst.scene.AddComponent(NpcRepairComponent, {} as any);
    await expect(
      repair.Repair(player, { npcUnitId: 500, itemId: 0n, operationId: "op-2" }),
    ).rejects.toMatchObject({ code: SystemErrCode.ActorTransferring });

    const trainer = dst.scene.AddComponent(TrainerComponent, {} as any, {} as any, {} as any);
    await expect(
      trainer.Learn(player, { npcUnitId: 500, skillConfigId: 101, operationId: "op-3" }),
    ).rejects.toMatchObject({ code: SystemErrCode.ActorTransferring });

    // Even if Publish fails transiently, client view remains locked so retry still protects interactions
    dst.map.EntitySnapshots = vi.fn(() => [
      { unitId: 1001, account: "alice" },
      { unitId: 2002, account: "bob_entered_during_handoff" },
    ]);
    dst.map.clientBroadcast.Publish.mockRejectedValueOnce(new Error("transient gate drop"));
    await expect(dst.map.PublishInitialSnapshot(player, { seamless: true })).rejects.toThrow(/transient/);
    expect(() => dst.map.RequireClientViewSynchronized(player)).toThrowError(
      expect.objectContaining({ code: SystemErrCode.ActorTransferring }),
    );

    // Retry succeeds even if Gate passes seamless: false while unit is still unsynchronized (P1-2):
    // live entities computed (including late bob_entered_during_handoff, excluding self 1001) and view unlocks!
    await dst.map.PublishInitialSnapshot(player, { seamless: false });
    expect(dst.publishedAoiDeltas).toHaveLength(1);
    expect(dst.publishedAoiDeltas[0].payload.enters.map((e: any) => e.unitId)).toEqual([2002]);
    expect(() => dst.map.RequireClientViewSynchronized(player)).not.toThrow();
  });

  it("defers summon AOI attach during Prepare, activates on Commit, cleans up on DiscardPreparedPlayer, and blocks retired source observers (P1-2 & P1-3)", () => {
    const dst = createRealMapHarness({ mapId: 2, mapInstanceId: 90002n, serverTick: 50 });
    const player = dst.spawnPlayer(1001, 101n, "alice", -38, 0);
    dst.map.MarkClientViewUnsynchronized(player);

    const def = {
      id: 7001,
      name: "Wolf",
      modelId: "42",
      maxHp: 50,
      maxMp: 25,
      attackDamage: 8,
      moveSpeed: 7,
      attackRange: 5,
      attackIntervalMs: 2_000,
      attackDamageSchool: DamageSchool.Fire,
      attackAbilityId: 7002,
      followDistance: 3,
      teleportDistance: 40,
      assistOwner: true,
      initialReaction: OwnedUnitReaction.Defensive,
      aggressiveAcquireRange: 20,
      abilities: [{ abilityId: 7003, autoCastByDefault: false }],
      resourceRegenAmount: 3,
      resourceRegenIntervalMs: 2_000,
      resourceRegenDelayAfterSpendMs: 5_000,
    };
    const restored = dst.summons.RestoreOwnedState(
      player,
      [{
        ownershipSlot: 0,
        createdByAbilityId: 7000,
        definition: def,
        reaction: OwnedUnitReaction.Defensive,
        autoCastAbilityIds: [],
      }],
      true,
    );
    expect(restored).toHaveLength(1);
    // Deferred: summon exists in SummonComponent but is NOT attached to AOI before Commit!
    expect(dst.aoi.IsAttached(restored[0])).toBe(false);

    // ActivatePreparedOwnedUnits attaches summon on Commit
    const commitDeltas = dst.summons.ActivatePreparedOwnedUnits(player);
    expect(commitDeltas.length).toBeGreaterThan(0);
    expect(dst.aoi.IsAttached(restored[0])).toBe(true);

    // Now test DiscardPreparedPlayer cleans BOTH temporary summons AND unsynchronizedClientViewUnitIds (P1-2)
    const candidate = dst.spawnPlayer(1002, 102n, "charlie", -37, 0);
    dst.map.MarkClientViewUnsynchronized(candidate);
    const tempSummons = dst.summons.RestoreOwnedState(
      candidate,
      [{
        ownershipSlot: 0,
        createdByAbilityId: 7000,
        definition: def,
        reaction: OwnedUnitReaction.Defensive,
        autoCastAbilityIds: [],
      }],
      true,
    );
    expect(dst.summons.Get(tempSummons[0].UnitId)).toBeDefined();
    dst.map.DiscardPreparedPlayer(candidate);
    expect(dst.summons.Get(tempSummons[0].UnitId)).toBeUndefined();
    expect(dst.map.unsynchronizedClientViewUnitIds.has(1002)).toBe(false);

    // RetireTransferredSourceObserver immediately removes player from AudienceForRecipients
    dst.map.RetireTransferredSourceObserver(player);
    const audience = dst.map.AudienceForRecipients([1001], "test-key");
    expect(audience.routes).toHaveLength(0);
  });

  it("keeps ValidateSourceForSeamlessTransfer strictly read-only before location.Lock and applies side effects only after lock (P1-5)", () => {
    const src = createRealMapHarness({ mapId: 1, mapInstanceId: 1n, serverTick: 50 });
    const p1 = src.spawnPlayer(1001, 101n, "alice", 50, 0);
    const p2 = src.spawnPlayer(1002, 102n, "bob", 50, 1);

    const mapHost = Object.create(MapHostComponent.prototype) as any;
    mapHost.mapOf = () => src.map;

    // Open trade present + uncertain persistence op -> ValidateSourceForSeamlessTransfer throws WITHOUT cancelling the open trade!
    const tradeSession = {
      tradeId: "trade:1",
      operationId: "player-trade:1",
      requesterUnitId: p1.UnitId,
      requesterCharacterId: p1.CharacterId,
      targetUnitId: p2.UnitId,
      targetCharacterId: p2.CharacterId,
      phase: PlayerTradePhase.Open,
      expireAtMs: Date.now() + 60_000,
      requesterOffer: { gold: 0n, items: [], confirmed: false },
      targetOffer: { gold: 0n, items: [], confirmed: false },
    };
    (src.trades as any).sessions.set("trade:1", tradeSession);
    (src.trades as any).tradeIdByCharacterId.set(p1.CharacterId, "trade:1");
    (src.trades as any).tradeIdByCharacterId.set(p2.CharacterId, "trade:1");

    const persistence = p1.GetComponent(PlayerPersistenceComponent);
    ((persistence as any).uncertainOperations as Set<string>).add("op-in-flight");

    const request = { seamless: true, targetMapInstanceId: 90002n } as any;
    const targetInstance = { mapConfigId: 2, mapInstanceId: 90002n } as any;

    expect(() =>
      mapHost.ValidateSourceForSeamlessTransfer(p1, request, targetInstance),
    ).toThrowError(expect.objectContaining({ code: GameErrCode.SeamlessHandoffDeferredBusy }));
    // Open trade MUST still be untouched because pre-lock validation is strictly read-only!
    expect((src.trades as any).sessions.has("trade:1")).toBe(true);

    // Clear uncertain op; now put trade into Committing -> still rejected read-only
    persistence.ClearUncertainOperation("op-in-flight");
    tradeSession.phase = PlayerTradePhase.Committing;
    expect(() =>
      mapHost.ValidateSourceForSeamlessTransfer(p1, request, targetInstance),
    ).toThrowError(expect.objectContaining({ code: GameErrCode.SeamlessHandoffDeferredBusy }));
    expect((src.trades as any).sessions.has("trade:1")).toBe(true);

    // Back to Open trade: Validate passes without mutating trade; FinalizeSourceEffectsForSeamlessTransfer cancels it cleanly after lock!
    tradeSession.phase = PlayerTradePhase.Open;
    expect(() =>
      mapHost.ValidateSourceForSeamlessTransfer(p1, request, targetInstance),
    ).not.toThrow();
    expect((src.trades as any).sessions.has("trade:1")).toBe(true);

    mapHost.FinalizeSourceEffectsForSeamlessTransfer(p1);
    expect((src.trades as any).sessions.has("trade:1")).toBe(false);
  });

  it("recovers a frozen Committing trade without permanent lockup after the partner leaves the map (P1-3)", async () => {
    const mapHarness = createRealMapHarness({ mapId: 1, mapInstanceId: 1n, serverTick: 50 });
    const p1 = mapHarness.spawnPlayer(1001, 101n, "alice", 10, 10);
    // Partner 102 is NOT on the map anymore (already left after Committing started)
    const persistence = p1.GetComponent(PlayerPersistenceComponent);
    ((persistence as any).uncertainOperations as Set<string>).add("player-trade:88");
    const session = {
      tradeId: "trade:88",
      operationId: "player-trade:88",
      requesterUnitId: p1.UnitId,
      requesterCharacterId: p1.CharacterId,
      targetUnitId: 2002,
      targetCharacterId: 202n,
      phase: PlayerTradePhase.Committing,
      expireAtMs: Date.now() + 60_000,
      requesterOffer: { gold: 10n, items: [], confirmed: true },
      targetOffer: { gold: 0n, items: [], confirmed: true },
      commitPayload: new Uint8Array([1, 2, 3]),
    };
    (mapHarness.trades as any).sessions.set("trade:88", session);
    (mapHarness.trades as any).tradeIdByCharacterId.set(p1.CharacterId, "trade:88");
    (mapHarness.trades as any).tradeIdByCharacterId.set(202n, "trade:88");

    // Case 1: DBProxy authoritatively reports receipt not found -> clears uncertainOperations & closes session
    vi.spyOn(persistence, "ReadHistoricalMultiTransaction").mockResolvedValueOnce(undefined);
    await expect(mapHarness.trades.Confirm(p1, "trade:88")).rejects.toMatchObject({
      code: GameErrCode.TradeInventoryChanged,
    });
    expect(persistence.HasPendingOrUncertainWork()).toBe(false);
    expect((mapHarness.trades as any).sessions.has("trade:88")).toBe(false);

    // Case 2: DBProxy returns committed receipt after partner left -> ApplyRecoveredMultiTransactionReceipt advances revisions, updates gold, clears uncertainOperations, and returns committed=true
    p1.GetComponent(CurrencyComponent).ApplyCommittedGold(100n, 0n);
    ((persistence as any).uncertainOperations as Set<string>).add("player-trade:89");
    const committedSession = {
      tradeId: "trade:89",
      operationId: "player-trade:89",
      requesterUnitId: p1.UnitId,
      requesterCharacterId: p1.CharacterId,
      targetUnitId: 2002,
      targetCharacterId: 202n,
      phase: PlayerTradePhase.Committing,
      expireAtMs: Date.now() + 60_000,
      requesterOffer: { gold: 25n, items: [], confirmed: true },
      targetOffer: { gold: 0n, items: [], confirmed: true },
      commitPayload: new Uint8Array([1, 2, 3]),
    };
    (mapHarness.trades as any).sessions.set("trade:89", committedSession);
    (mapHarness.trades as any).tradeIdByCharacterId.set(p1.CharacterId, "trade:89");
    (mapHarness.trades as any).tradeIdByCharacterId.set(202n, "trade:89");

    const encodedReceipt = EncodePlayerTradeReceipt({
      version: 1,
      tradeId: "trade:89",
      requester: {
        characterId: p1.CharacterId,
        baseGold: 100n,
        gold: 75n,
        baseItems: [],
        nextItems: [],
        changedItems: [],
      },
      target: {
        characterId: 202n,
        baseGold: 0n,
        gold: 25n,
        baseItems: [],
        nextItems: [],
        changedItems: [],
      },
    });
    vi.spyOn(persistence, "ReadHistoricalMultiTransaction").mockResolvedValueOnce({
      operationId: "player-trade:89",
      result: encodedReceipt,
      revisions: [
        { characterId: p1.CharacterId, domain: "inventory", revision: 3n },
        { characterId: p1.CharacterId, domain: "wallet", revision: 4n },
      ],
    });

    const recovered = await mapHarness.trades.Confirm(p1, "trade:89");
    expect(recovered.committed).toBe(true);
    expect(p1.GetComponent(CurrencyComponent).Gold).toBe(75n);
    expect(persistence.Revision("inventory")).toBe(3n);
    expect(persistence.Revision("wallet")).toBe(4n);
    expect(persistence.HasPendingOrUncertainWork()).toBe(false);
    expect((mapHarness.trades as any).sessions.has("trade:89")).toBe(false);
  });
});
