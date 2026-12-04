import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InitializeGameSingletons } from "../../../TiangZ/app/core/runtime/Game";
import { SingletonRegistry } from "../../../TiangZ/app/core/runtime/Singleton";
import { LocalMovementPredictor } from "../../clients/cocos_client2D_3.8.6/assets/scripts/Demo/Map/Movement/LocalMovementPredictor";
import {
  DecodeLoginToken,
  EncodeLoginToken,
  GameErrCode,
  GateScene,
  PlayerPersistenceComponent,
  WorldTopologyRegistry,
  WorldZoneTopology,
} from "../../modules/mmorpg/src/model/public";
import { GatePlayerRoute } from "../../modules/mmorpg/src/model/gate/GatePlayerRoute";
import { GateSession } from "../../modules/mmorpg/src/model/gate/GateSession";
import { ClientMessages, GateMessages } from "../../modules/mmorpg/src/model/generated/server/demo/protocol/messageDescriptors";
import { MapProtocol, PublicMapHostProtocol, PublicMapProtocol } from "../../modules/mmorpg/src/model/generated/server/demo/protocol/rpcs";
import { RpcError } from "../../../TiangZ/app/core/public";

beforeEach(() => {
  InitializeGameSingletons();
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
  SingletonRegistry.DestroyAll();
});

function createGateHandoffFixture(options?: {
  supportsSeamless?: boolean;
  transferBehavior?: "succeed" | "deferBusy" | "disconnectMidFlight";
}) {
  const gate = Object.create(GateScene.prototype) as any;
  const routesByAccount = new Map<string, GatePlayerRoute>();
  const routesByConnection = new Map<number, GatePlayerRoute>();
  const routesByUnitId = new Map<number, GatePlayerRoute>();
  const connectionIdsByUnitId = new Map<number, number>();
  const sentClientMessages: Array<{ connId: number; descriptor: unknown; payload: any }> = [];
  const sentClientFrames: Array<{ connIds: number[]; frame: Uint8Array }> = [];
  const releasedReservations: Array<{ instanceId: bigint; characterId: bigint; reservationId: string }> = [];

  const lockHeld = new Set<string>();
  const Locks = {
    RunExclusive: vi.fn(async (_group: string, key: string, fn: () => any, opts?: { timeoutMs?: number }) => {
      if (lockHeld.has(key)) {
        if (opts?.timeoutMs === 0) throw new Error("lock busy");
        while (lockHeld.has(key)) await Promise.resolve();
      }
      lockHeld.add(key);
      try {
        return await fn();
      } finally {
        lockHeld.delete(key);
      }
    }),
  };

  const srcHost = { name: "map_1", sceneType: "MapHost", innerIp: "127.0.0.1", port: 7301 };
  const dstHost = { name: "map_2", sceneType: "MapHost", innerIp: "127.0.0.1", port: 7302 };
  const dstEndpoint = { name: "map_2", ip: "127.0.0.1", port: 7302, protocol: "tcp", audience: "inner" };

  const route = new GatePlayerRoute("hero_1", 101n, 1, "gate_1", 7, 1_000, "Hero");
  route.supportsSeamlessHandoff = options?.supportsSeamless ?? true;
  route.BindMap({
    mapService: "map_1",
    mapHost: srcHost,
    mapId: 1,
    mapInstanceId: 1n,
    unitId: 1001,
    actorInstanceId: 5001,
    revision: 3n,
    gateEpoch: 1n,
  });
  routesByAccount.set("hero_1", route);
  routesByConnection.set(7, route);
  routesByUnitId.set(1001, route);
  connectionIdsByUnitId.set(1001, 7);

  const session = new GateSession();
  Object.defineProperty(session, "ConnectionId", { value: 7 });
  session.BindLogin("hero_1", "tok", route, route.supportsSeamlessHandoff);

  const actorLocations = {
    bound: new Map<number, any>(),
    resolveConnection(connId: number) { return this.bound.get(connId); },
    bindConnection(connId: number, target: any) { this.bound.set(connId, target); },
    unbindConnection(connId: number) { this.bound.delete(connId); },
  };
  actorLocations.bindConnection(7, { instanceId: 5001, scene: srcHost, fenceToken: 1n });

  const callActor = vi.fn(async (_target: any, protocol: unknown, req: any) => {
    if (protocol !== MapProtocol.TransferPlayer) throw new Error("unexpected actor protocol");
    if (options?.transferBehavior === "deferBusy") {
      throw new RpcError(GameErrCode.SeamlessHandoffDeferredBusy, "committing trade defers seamless handoff");
    }
    if (options?.transferBehavior === "disconnectMidFlight") {
      // Simulate physical socket drop arriving while GATE_PLAYER_LOCK is held!
      await gate.onDisconnect(7);
    }
    return {
      account: "hero_1",
      characterId: 101n,
      mapHostName: "map_2",
      mapId: 2,
      mapInstanceId: 90002n,
      unitId: 1001,
      actorInstanceId: 6002,
      locationRevision: 4n,
      x: -38,
      y: 0,
      z: 10,
      yaw: 0,
      serverTick: 42,
      movementSequence: 215,
      deltaCellX: -90,
      deltaCellZ: 0,
      channelId: 2,
      seamless: true,
      entities: [],
      fixedUpdateMs: 50,
      items: [],
      quests: [],
      completedQuestConfigIds: [],
      gold: 0n,
      knownSkillIds: [],
      proficiencies: [],
      numerics: [],
      starterDungeonCooldownEndAtMs: 0n,
      mapHost: dstEndpoint,
    };
  });

  const initialSnapshotCalls: any[] = [];
  const call = vi.fn(async (_scene: any, protocol: unknown, req: any) => {
    if (protocol === MapProtocol.InitialSnapshot) {
      initialSnapshotCalls.push(req);
      return { error: 0, message: "", demoDoorClosed: false };
    }
    throw new Error(`unexpected scene call: ${String(protocol)}`);
  });

  const props: Record<string, unknown> = {
    self: { name: "gate_1" },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    Locks,
    routesByAccount,
    routesByConnection,
    routesByUnitId,
    connectionIdsByUnitId,
    disconnecting: new Set<number>(),
    finalOfflinePending: new Set<string>(),
    actorLocations,
    location: {
      Resolve: vi.fn(async () => ({
        found: true,
        location: {
          gateName: "gate_1",
          state: "active",
          mapHostName: "map_1",
          mapHost: { name: "map_1", ip: "127.0.0.1", port: 7301, protocol: "tcp", audience: "inner" },
          mapId: 1,
          mapInstanceId: 1n,
          unitId: 1001,
          actorInstanceId: 5001,
          revision: 3n,
          gateEpoch: 1n,
        },
      })),
    },
    publicMaps: {
      Acquire: vi.fn(async () => ({
        instance: { mapInstanceId: 90002n, mapConfigId: 2, mapHostName: "map_2", dynamic: true, mapHost: dstEndpoint },
        channelId: 2,
        expiresAtMs: BigInt(Date.now() + 30_000),
        reservationId: "res:999",
      })),
      ReleaseReservation: vi.fn(async (_host: any, instanceId: bigint, characterId: bigint, reservationId: string) => {
        releasedReservations.push({ instanceId, characterId, reservationId });
        return { released: true };
      }),
      RecordZoneCrossing: vi.fn(),
    },
    scenes: {
      many: (kind: string) => (kind === "MapManager" ? [{ name: "map_mgr_1" }] : []),
      callActor,
      call,
    },
    TryGetComponent: () => ({
      Seal: () => undefined,
      Resolve: () => ({
        spatial: {
          spatialMode: 1,
          navigationVersion: "",
          navigationHash: "",
          widthCells: 150,
          depthCells: 150,
          cellSizeMeters: 1,
        },
      }),
    }),
    beginActorTransfer: vi.fn(),
    finishActorTransfer: vi.fn(),
    cancelActorTransfer: vi.fn(),
    disconnectClient: vi.fn(),
    getSession: vi.fn(() => undefined),
    sendClient: vi.fn((connId: number, descriptor: unknown, payload: any) => {
      sentClientMessages.push({ connId, descriptor, payload });
    }),
    sendClientFrameMany: vi.fn((connIds: number[], frame: Uint8Array) => {
      if (connIds.length > 0) sentClientFrames.push({ connIds, frame });
    }),
  };
  for (const [key, value] of Object.entries(props)) {
    Object.defineProperty(gate, key, { value, configurable: true, writable: true });
  }

  return {
    gate,
    route,
    session,
    sentClientMessages,
    sentClientFrames,
    releasedReservations,
    initialSnapshotCalls,
    callActor,
  };
}

describe("B1 Seamless Handoff Pipeline & P0/P1/P2 Hardening (L2/L4)", () => {
  it("pauses downstream broadcasts across handoff until C2G_MapSnapshotReady(expectedMapInstanceId) and emits G2C_SeamlessZoneHandoff", async () => {
    const f = createGateHandoffFixture({ supportsSeamless: true, transferBehavior: "succeed" });

    await f.gate.HandleSeamlessHandoffRequest({
      characterId: 101n,
      unitId: 1001,
      sourceMapInstanceId: 1n,
      sourceActorInstanceId: 5001,
      gateEpoch: 1n,
      worldId: 1,
      targetZoneMapId: 2,
    });

    // Route bound to Dst and G2C_SeamlessZoneHandoff sent with dstServerTick & sequence
    expect(f.route.map?.mapInstanceId).toBe(90002n);
    expect(f.route.map?.mapService).toBe("map_2");
    expect(f.sentClientMessages).toHaveLength(1);
    expect(f.sentClientMessages[0].descriptor).toBe(ClientMessages.SeamlessZoneHandoff);
    expect(f.sentClientMessages[0].payload).toMatchObject({
      worldId: 1,
      mapId: 2,
      mapInstanceId: 90002n,
      channelId: 2,
      zoneOriginX: 90,
      deltaCellX: -90,
      serverTick: 42,
      movementSequence: 215,
    });

    // Late Src or early Dst ClientBroadcast frames are strictly fenced until C2G_MapSnapshotReady
    f.gate.ClientBroadcast({ targetUnitIds: [1001], frame: new Uint8Array([1, 2, 3]), deliveryClass: 1 });
    expect(f.sentClientFrames).toHaveLength(0);

    // Mismatched expectedMapInstanceId is rejected
    await expect(
      f.gate.MapSnapshotReady(f.session, { unitId: 1001, expectedMapInstanceId: 1n }),
    ).rejects.toThrow(/map instance mismatch/);

    // Matching C2G_MapSnapshotReady releases broadcast pause and calls InitialSnapshot(seamless: true)
    await f.gate.MapSnapshotReady(f.session, { unitId: 1001, expectedMapInstanceId: 90002n });
    expect(f.initialSnapshotCalls).toHaveLength(1);
    expect(f.initialSnapshotCalls[0]).toMatchObject({
      unitId: 1001,
      expectedMapInstanceId: 90002n,
      seamless: true,
    });

    // Downstream broadcasts now flow cleanly to client
    f.gate.ClientBroadcast({ targetUnitIds: [1001], frame: new Uint8Array([4, 5, 6]), deliveryClass: 1 });
    expect(f.sentClientFrames).toHaveLength(1);
    expect(f.sentClientFrames[0].connIds).toEqual([7]);
  });

  it("skips server-initiated seamless handoff for legacy clients without supportsSeamlessHandoff (P0-3)", async () => {
    const f = createGateHandoffFixture({ supportsSeamless: false, transferBehavior: "succeed" });

    await f.gate.HandleSeamlessHandoffRequest({
      characterId: 101n,
      unitId: 1001,
      sourceMapInstanceId: 1n,
      sourceActorInstanceId: 5001,
      gateEpoch: 1n,
      worldId: 1,
      targetZoneMapId: 2,
    });

    // Legacy client cannot process G2C_SeamlessZoneHandoff, so Gate safely skips without switching or stranding broadcasts.
    expect(f.callActor).not.toHaveBeenCalled();
    expect(f.sentClientMessages).toHaveLength(0);
    expect(f.route.map?.mapInstanceId).toBe(1n);
    f.gate.ClientBroadcast({ targetUnitIds: [1001], frame: new Uint8Array([9]), deliveryClass: 1 });
    expect(f.sentClientFrames).toHaveLength(1);
  });

  it("clears SeamlessPausedUnits and pending disconnects across ReplaceConnection and SecondEnterMap (P0-2)", async () => {
    const f = createGateHandoffFixture({ supportsSeamless: true, transferBehavior: "succeed" });
    await f.gate.HandleSeamlessHandoffRequest({
      characterId: 101n,
      unitId: 1001,
      sourceMapInstanceId: 1n,
      sourceActorInstanceId: 5001,
      gateEpoch: 1n,
      worldId: 1,
      targetZoneMapId: 2,
    });
    // Broadcasts are currently paused awaiting MapSnapshotReady
    expect(f.gate.SeamlessPausedUnits().has(1001)).toBe(true);
    // Simulate a pending disconnect queued on the old connection before ReplaceConnection arrives
    f.gate.PendingDisconnects().add(7);
    f.gate.PendingDisconnectsByAccount().set("hero_1", new Set([7]));

    const newSession = new GateSession();
    Object.defineProperty(newSession, "ConnectionId", { value: 19 });
    f.route.Attach(19, Date.now());
    newSession.BindLogin("hero_1", "tok-new", f.route, true);
    f.gate.routesByConnection.set(19, f.route);
    f.gate.ReplaceConnection(f.route, 7, 19);
    expect(f.gate.SeamlessPausedUnits().has(1001)).toBe(false);
    expect(f.gate.PendingDisconnects().has(7)).toBe(false);
    expect(f.gate.PendingDisconnectsByAccount().has("hero_1")).toBe(false);

    // Re-pause and verify SecondEnterMap also clears pause state
    f.gate.SeamlessPausedUnits().add(1001);
    f.callActor.mockResolvedValueOnce({
      account: "hero_1",
      characterId: 101n,
      mapId: 2,
      mapInstanceId: 90002n,
      unitId: 1001,
      x: -38,
      y: 0,
      z: 10,
      yaw: 0,
      entities: [],
      fixedUpdateMs: 50,
      items: [],
      quests: [],
      completedQuestConfigIds: [],
      gold: 0n,
      knownSkillIds: [],
      proficiencies: [],
      numerics: [],
      starterDungeonCooldownEndAtMs: 0n,
    });
    const enterMap = await f.gate.SecondEnterMap(newSession, f.route);
    expect(f.gate.SeamlessPausedUnits().has(1001)).toBe(false);
    expect(enterMap.worldId).toBe(1);
    expect(enterMap.zoneOriginX).toBe(90);
  });

  it("acquires public shard admission on cross-zone re-login even when old shard is alive and releases reservation on error (P0-1)", async () => {
    const f = createGateHandoffFixture({ supportsSeamless: true, transferBehavior: "succeed" });
    // Fresh login route with lastMapId=2, lastMapInstanceId=90002n (different zone in same World 1)
    const freshRoute = new GatePlayerRoute("hero_2", 202n, 1, "gate_1", 11, 2_000, "Hero2");
    const freshSession = new GateSession();
    Object.defineProperty(freshSession, "ConnectionId", { value: 11 });
    freshSession.BindLogin("hero_2", "tok2", freshRoute, true);
    freshSession.lastMapId = 2;
    freshSession.lastMapInstanceId = 90002n;
    f.gate.routesByAccount.set("hero_2", freshRoute);
    f.gate.routesByConnection.set(11, freshRoute);
    f.gate.location.Resolve = vi.fn(async () => ({ found: false }));
    f.gate.location.ResolveMapInstance = vi.fn(async () => ({
      found: true,
      instance: { mapInstanceId: 90002n, mapConfigId: 2, mapHostName: "map_2", dynamic: true, mapHost: { name: "map_2", ip: "127.0.0.1", port: 7302, protocol: "tcp", audience: "inner" } },
    }));
    f.gate.scenes.call = vi.fn(async () => {
      throw new Error("simulated MapHost EnterMap failure");
    });

    await expect(
      f.gate.EnterMapCore(freshSession, { mapId: 1, mapInstanceId: 0n }),
    ).rejects.toThrow(/simulated MapHost EnterMap failure/);

    // Must have acquired public shard for persisted Zone 2 (preferring 90002n), NOT bypassed admission
    expect(f.gate.publicMaps.Acquire).toHaveBeenCalledWith(2, 202n, {
      preferredInstanceId: 90002n,
    });
    // Must have released exact reservationId on failure
    expect(f.releasedReservations).toEqual([
      { instanceId: 90002n, characterId: 202n, reservationId: "res:999" },
    ]);
  });

  it("drains mid-handoff physical disconnect deterministically while unconditionally binding committed Dst route (P0-5)", async () => {
    const f = createGateHandoffFixture({ supportsSeamless: true, transferBehavior: "disconnectMidFlight" });

    await f.gate.HandleSeamlessHandoffRequest({
      characterId: 101n,
      unitId: 1001,
      sourceMapInstanceId: 1n,
      sourceActorInstanceId: 5001,
      gateEpoch: 1n,
      worldId: 1,
      targetZoneMapId: 2,
    });

    // Committed Dst route MUST be preserved (never rolled back to destroyed Src)
    expect(f.route.map?.mapInstanceId).toBe(90002n);
    expect(f.route.map?.mapService).toBe("map_2");
    expect(f.route.actorState).toBe("active");
    // Mid-flight physical disconnect was NOT dropped by timeoutMs:0 — drained in finally!
    expect(f.route.state).toBe("disconnected");
    expect(f.route.connectionId).toBeUndefined();
    expect(f.sentClientMessages).toHaveLength(0);
  });

  it("releases exact reservationId and restores route when handoff is deferred by committing trade/persistence (P0-4)", async () => {
    const f = createGateHandoffFixture({ supportsSeamless: true, transferBehavior: "deferBusy" });

    await expect(
      f.gate.HandleSeamlessHandoffRequest({
        characterId: 101n,
        unitId: 1001,
        sourceMapInstanceId: 1n,
        sourceActorInstanceId: 5001,
        gateEpoch: 1n,
        worldId: 1,
        targetZoneMapId: 2,
      }),
    ).rejects.toThrow(/committing trade/);

    expect(f.route.actorState).toBe("active");
    expect(f.route.map?.mapInstanceId).toBe(1n);
    expect(f.releasedReservations).toEqual([
      { instanceId: 90002n, characterId: 101n, reservationId: "res:999" },
    ]);
    // Broadcast pause cleaned up on abort
    f.gate.ClientBroadcast({ targetUnitIds: [1001], frame: new Uint8Array([7]), deliveryClass: 1 });
    expect(f.sentClientFrames).toHaveLength(1);
  });

  it("round-trips LoginToken lastMapId/lastMapInstanceId while preserving legacy 6-part tokens (P0-6)", () => {
    const withLastMap = EncodeLoginToken({
      processId: "login_1",
      account: "alice",
      loginCount: 3,
      characterId: 42n,
      playerConfigId: 1,
      displayName: "Alice.01",
      lastMapId: 2,
      lastMapInstanceId: 90002n,
    });
    expect(DecodeLoginToken(withLastMap)).toMatchObject({
      account: "alice",
      characterId: 42n,
      displayName: "Alice.01",
      lastMapId: 2,
      lastMapInstanceId: 90002n,
    });

    const legacy = EncodeLoginToken({
      processId: "login_1",
      account: "bob",
      loginCount: 1,
      characterId: 43n,
      playerConfigId: 1,
      displayName: "Bob",
    });
    expect(DecodeLoginToken(legacy).lastMapId).toBeUndefined();
  });

  it("enforces reject on all 12 map-local-entity RPCs during transfer while keeping UseItem queued (P2-1)", () => {
    expect(MapProtocol.UseItem.duringTransfer).toBe("queue");
    for (const rpc of [
      MapProtocol.AttackMonster,
      MapProtocol.LootMonster,
      MapProtocol.InspectLootMonster,
      MapProtocol.OpenNpcShop,
      MapProtocol.BuyNpcShopItem,
      MapProtocol.SellItem,
      MapProtocol.RepairItems,
      MapProtocol.UseInteractable,
      MapProtocol.AcceptQuest,
      MapProtocol.CompleteQuest,
      MapProtocol.TriggerNpcInteraction,
      MapProtocol.TriggerMonsterSignal,
    ]) {
      expect(rpc.duringTransfer).toBe("reject");
    }
    expect(PublicMapHostProtocol.ReleaseReservation).toBeDefined();
    expect(PublicMapProtocol.Acquire).toBeDefined();
    expect(GateMessages.RequestSeamlessHandoff).toBeDefined();
  });

  it("rebases LocalMovementPredictor zone origin in-place preserving sub-cell phase and high monotonic sequence (P0-3 & P1-1a)", () => {
    const emitted: Array<{ x: number; z: number; sequence: number }> = [];
    const predictor = new LocalMovementPredictor(
      50,
      0,
      1,
      (state) => emitted.push(state),
      { fixedUpdateMs: 50, heartbeatSeconds: 0.5, mapWidthCells: 150, mapDepthCells: 150, moveSpeedCellsPerSecond: 10 },
    );
    // Advance sequence well past 200
    for (let i = 0; i < 205; i += 1) {
      predictor.setInput({ x: i % 2 === 0 ? 1 : 0, z: 0 });
    }
    predictor.setInput({ x: 1, z: 0 });
    // Advance halfway through a 0.1s cell step (cellToWorld uses 12px/cell: 50*12=600, 51*12=612)
    const before = predictor.update(0.05);
    expect(before.x).toBeGreaterThan(50 * 12);
    expect(before.x).toBeLessThan(51 * 12);

    // Seamless Zone 1 -> Zone 2 rebase (deltaCellX = -90)
    const seqBefore = emitted[emitted.length - 1].sequence;
    predictor.rebaseZoneOrigin(-90, 0, 150, 150, seqBefore);
    expect(emitted[emitted.length - 1].sequence).toBe(seqBefore + 1);
    expect(emitted[emitted.length - 1].x).toBe(1);

    // Remaining 0.05s finishes step cleanly at local cell -39 (-39 * 12 = -468px) without snapping back
    const after = predictor.update(0.05);
    expect(after.x).toBeCloseTo(-39 * 12, 3);
  });

  it("tracks uncertain persistence operations, clears them on authoritative DBProxy miss, and preserves periodicSaveRemainingMs (P0-4 & P1-6a)", async () => {
    const comp = new PlayerPersistenceComponent();
    const uncertain = (comp as any).uncertainOperations as Set<string>;
    expect(comp.HasPendingOrUncertainWork()).toBe(false);
    uncertain.add("op-trade-1");
    expect(comp.HasPendingOrUncertainWork()).toBe(true);

    // Authoritative undefined from DBProxy LoadTransaction clears uncertainOperations (P0-4)
    vi.spyOn(comp, "GetParent").mockReturnValue({
      CharacterId: 101n,
      Account: "hero_1",
    } as any);
    (comp as any).repository = {
      LoadTransaction: vi.fn(async () => undefined),
    };
    const loaded = await comp.LoadTransaction("op-trade-1", ["inventory", "wallet"]);
    expect(loaded).toBeUndefined();
    expect(comp.HasPendingOrUncertainWork()).toBe(false);

    // Explicit ClearUncertainOperation helper works for closed/aborted trades
    uncertain.add("op-trade-2");
    expect(comp.HasPendingOrUncertainWork()).toBe(true);
    comp.ClearUncertainOperation("op-trade-2");
    expect(comp.HasPendingOrUncertainWork()).toBe(false);

    comp.RestoreTransfer({
      inventory: 1n,
      progression: 1n,
      quest: 1n,
      runtime: 1n,
      wallet: 1n,
      periodicSaveRemainingMs: 4_000,
    });
    const remaining = comp.PeriodicSaveRemainingMs(Date.now());
    expect(remaining).toBeGreaterThan(2_500);
    expect(remaining).toBeLessThanOrEqual(4_000);
  });

  it("restores SeamlessPausedUnits when MapSnapshotReady InitialSnapshot fails so retries keep seamless mode (P1-2)", async () => {
    const f = createGateHandoffFixture({ supportsSeamless: true, transferBehavior: "succeed" });
    await f.gate.HandleSeamlessHandoffRequest({
      characterId: 101n,
      unitId: 1001,
      sourceMapInstanceId: 1n,
      sourceActorInstanceId: 5001,
      gateEpoch: 1n,
      worldId: 1,
      targetZoneMapId: 2,
    });
    expect(f.gate.SeamlessPausedUnits().has(1001)).toBe(true);

    // First InitialSnapshot fails transiently -> SeamlessPausedUnits MUST be restored
    f.gate.scenes.call.mockRejectedValueOnce(new Error("transient dst map busy"));
    await expect(
      f.gate.MapSnapshotReady(f.session, { unitId: 1001, expectedMapInstanceId: 90002n }),
    ).rejects.toThrow(/transient dst map busy/);
    expect(f.gate.SeamlessPausedUnits().has(1001)).toBe(true);
    f.gate.ClientBroadcast({ targetUnitIds: [1001], frame: new Uint8Array([8]), deliveryClass: 1 });
    expect(f.sentClientFrames).toHaveLength(0);

    // Retry succeeds with seamless: true and unpauses broadcasts
    await f.gate.MapSnapshotReady(f.session, { unitId: 1001, expectedMapInstanceId: 90002n });
    expect(f.initialSnapshotCalls).toHaveLength(1);
    expect(f.initialSnapshotCalls[0].seamless).toBe(true);
    expect(f.gate.SeamlessPausedUnits().has(1001)).toBe(false);
    f.gate.ClientBroadcast({ targetUnitIds: [1001], frame: new Uint8Array([9]), deliveryClass: 1 });
    expect(f.sentClientFrames).toHaveLength(1);
  });

  it("preserves safeFallback, handles missing MapManager, releases reservation on ResolveMapInstance/EnterPublicMap failures, and forwards channelId/serverTick (P1-1 & P1-4)", async () => {
    // 1. ResolveMapInstance failure releases acquired recovery reservation
    const f1 = createGateHandoffFixture({ supportsSeamless: true });
    const s1 = new GateSession();
    Object.defineProperty(s1, "ConnectionId", { value: 21 });
    const r1 = new GatePlayerRoute("hero_r1", 301n, 1, "gate_1", 21, 1_000, "R1");
    s1.BindLogin("hero_r1", "tok", r1, true);
    s1.lastMapId = 2;
    s1.lastMapInstanceId = 90002n;
    f1.gate.routesByAccount.set("hero_r1", r1);
    f1.gate.routesByConnection.set(21, r1);
    f1.gate.location.Resolve = vi.fn(async () => ({ found: false }));
    f1.gate.location.ResolveMapInstance = vi.fn(async () => {
      throw new Error("location timeout");
    });
    await expect(f1.gate.EnterMapCore(s1, { mapId: 1, mapInstanceId: 0n })).rejects.toThrow(/location timeout/);
    expect(f1.releasedReservations).toEqual([
      { instanceId: 90002n, characterId: 301n, reservationId: "res:999" },
    ]);

    // 2. Missing MapManager falls back directly to static BigInt(session.lastMapId)
    const f2 = createGateHandoffFixture({ supportsSeamless: true });
    f2.gate.scenes.many = () => [];
    const s2 = new GateSession();
    Object.defineProperty(s2, "ConnectionId", { value: 22 });
    const r2 = new GatePlayerRoute("hero_r2", 302n, 1, "gate_1", 22, 1_000, "R2");
    s2.BindLogin("hero_r2", "tok", r2, true);
    s2.lastMapId = 2;
    f2.gate.routesByAccount.set("hero_r2", r2);
    f2.gate.routesByConnection.set(22, r2);
    f2.gate.location.Resolve = vi.fn(async () => ({ found: false }));
    const resolvedIds: bigint[] = [];
    f2.gate.location.ResolveMapInstance = vi.fn(async (req: { mapInstanceId: bigint }) => {
      resolvedIds.push(req.mapInstanceId);
      return { found: false };
    });
    await expect(f2.gate.EnterMapCore(s2, { mapId: 1, mapInstanceId: 0n })).rejects.toThrow(/map instance not found/);
    expect(f2.gate.publicMaps.Acquire).not.toHaveBeenCalled();
    expect(resolvedIds).toEqual([2n]);

    // 3. EnterPublicMap releases admission.reservationId when EnterMapCore fails OR recovers a different instance
    const f3 = createGateHandoffFixture({ supportsSeamless: true });
    f3.gate.EnterMapCore = vi.fn(async () => {
      throw new Error("enter failed");
    });
    await expect(
      f3.gate.EnterPublicMap(f3.session, { mapConfigId: 2, preferredInstanceId: 0n }),
    ).rejects.toThrow(/enter failed/);
    expect(f3.releasedReservations).toEqual([
      { instanceId: 90002n, characterId: 101n, reservationId: "res:999" },
    ]);

    const f3b = createGateHandoffFixture({ supportsSeamless: true });
    f3b.gate.EnterMapCore = vi.fn(async () => ({ mapId: 1, mapInstanceId: 1n }));
    await expect(
      f3b.gate.EnterPublicMap(f3b.session, { mapConfigId: 2, preferredInstanceId: 0n }),
    ).rejects.toMatchObject({ code: GameErrCode.PublicMapUnavailable });
    expect(f3b.releasedReservations).toEqual([
      { instanceId: 90002n, characterId: 101n, reservationId: "res:999" },
    ]);

    // 3c. safeFallback === true prevents session.lastMapId from overriding the safe recovery target
    const fSafe = createGateHandoffFixture({ supportsSeamless: true });
    fSafe.session.needsSecondEnter = true;
    fSafe.session.lastMapId = 2;
    fSafe.session.lastMapInstanceId = 90002n;
    fSafe.gate.ResumeOrRecoverMapHost = vi.fn(async () => {
      fSafe.route.ClearMap();
      return { routeLost: true };
    });
    fSafe.gate.ResolveRecoveryMapInstance = vi.fn(async () => 1n);
    const safeResolved: bigint[] = [];
    fSafe.gate.location.ResolveMapInstance = vi.fn(async (req: { mapInstanceId: bigint }) => {
      safeResolved.push(req.mapInstanceId);
      return { found: false };
    });
    fSafe.gate.dynamicFallbackMetrics = { attempted: 0, succeeded: 0, failed: 0 };
    await expect(
      fSafe.gate.EnterMapCore(fSafe.session, { mapId: 1, mapInstanceId: 0n }),
    ).rejects.toThrow(/map instance not found: 1/);
    expect(fSafe.gate.publicMaps.Acquire).not.toHaveBeenCalled();
    expect(safeResolved).toEqual([1n]);

    // 4. SecondEnterMap forwards channelId & serverTick into G2C_EnterMap (P1-4)
    const f4 = createGateHandoffFixture({ supportsSeamless: true });
    f4.callActor.mockResolvedValueOnce({
      account: "hero_1",
      characterId: 101n,
      mapId: 2,
      mapInstanceId: 90002n,
      unitId: 1001,
      x: -38,
      y: 0,
      z: 10,
      yaw: 0,
      entities: [],
      fixedUpdateMs: 50,
      items: [],
      quests: [],
      completedQuestConfigIds: [],
      gold: 0n,
      knownSkillIds: [],
      proficiencies: [],
      numerics: [],
      starterDungeonCooldownEndAtMs: 0n,
      channelId: 3,
      serverTick: 777,
    });
    const reconnected = await f4.gate.SecondEnterMap(f4.session, f4.route);
    expect(reconnected.worldId).toBe(1);
    expect(reconnected.zoneOriginX).toBe(90);
    expect(reconnected.channelId).toBe(3);
    expect(reconnected.serverTick).toBe(777);
  });

  it("handles SyncPartyShard happy path, legacy client skip, same-shard no-op release, and in-combat rejection", async () => {
    // Legacy client -> rejected before Acquire
    const legacy = createGateHandoffFixture({ supportsSeamless: false });
    await expect(legacy.gate.SyncPartyShard(legacy.session, { rpcId: 1 })).rejects.toMatchObject({
      code: GameErrCode.GateSessionRequired,
    });
    expect(legacy.gate.publicMaps.Acquire).not.toHaveBeenCalled();

    // Same-shard no-op -> releases acquired reservation cleanly
    const sameShard = createGateHandoffFixture({ supportsSeamless: true });
    sameShard.gate.publicMaps.Acquire = vi.fn(async () => ({
      instance: { mapInstanceId: 1n, mapConfigId: 1, mapHostName: "map_1", dynamic: true, mapHost: { name: "map_1", ip: "127.0.0.1", port: 7301, protocol: "tcp", audience: "inner" } },
      channelId: 1,
      expiresAtMs: BigInt(Date.now() + 30_000),
      reservationId: "res:same",
    }));
    const sameRes = await sameShard.gate.SyncPartyShard(sameShard.session, { rpcId: 2 });
    expect(sameRes.switched).toBe(false);
    expect(sameShard.releasedReservations).toEqual([
      { instanceId: 1n, characterId: 101n, reservationId: "res:same" },
    ]);

    // Happy path -> inPlaceShardSwitch triggers SeamlessZoneHandoff
    const happy = createGateHandoffFixture({ supportsSeamless: true, transferBehavior: "succeed" });
    const happyRes = await happy.gate.SyncPartyShard(happy.session, { rpcId: 3 });
    expect(happyRes.switched).toBe(true);
    expect(happyRes.mapInstanceId).toBe(90002n);
    expect(happyRes.channelId).toBe(2);
    expect(happy.sentClientMessages).toHaveLength(1);
    expect(happy.sentClientMessages[0].descriptor).toBe(ClientMessages.SeamlessZoneHandoff);

    // In-combat rejection -> propagates SeamlessHandoffInCombat and releases admission reservation
    const inCombat = createGateHandoffFixture({ supportsSeamless: true });
    inCombat.callActor.mockRejectedValueOnce(
      new RpcError(GameErrCode.SeamlessHandoffInCombat, "cannot switch shard while in combat"),
    );
    await expect(inCombat.gate.SyncPartyShard(inCombat.session, { rpcId: 4 })).rejects.toMatchObject({
      code: GameErrCode.SeamlessHandoffInCombat,
    });
    expect(inCombat.releasedReservations).toEqual([
      { instanceId: 90002n, characterId: 101n, reservationId: "res:999" },
    ]);
  });
});
