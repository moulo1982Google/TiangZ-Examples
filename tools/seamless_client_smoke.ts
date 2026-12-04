import assert from "node:assert/strict";
import "../client_sdk/typescript/Core/Net/BrowserWebSocketTransport";
import { LoginFlow } from "../client_sdk/typescript/Demo/LoginFlow";
import { CreateOperationId } from "../client_sdk/typescript/Core/Protocol/OperationId";
import { RpcError } from "../client_sdk/typescript/Core/Protocol/RpcError";
import { GateClient, MapClient } from "../client_sdk/typescript/Generated/Model/demo/protocol/clients";
import { ClientMessages } from "../client_sdk/typescript/Generated/Model/demo/protocol/messageDescriptors";
import type { G2C_SeamlessZoneHandoff } from "../client_sdk/typescript/Generated/Model/demo/protocol/messages";
import { SpatialMode } from "../client_sdk/typescript/Generated/Config";

const MAP_NOT_FOUND_ERROR = 10_006;
const PUBLIC_MAP_UNAVAILABLE_ERROR = 10_073;

interface SmokeSummary {
  grid2dRoundTrip: {
    initialHost: string;
    zone2Host: string;
    returnHost: string;
    handoffEpochs: number[];
    zone2WorldX: number;
    returnWorldX: number;
    zone2Monsters: number;
  };
  navMesh3dRoundTrip: {
    zone101InstanceId: string;
    handoffEpochs: number[];
    zone101WorldX: number;
    returnMapId: number;
  };
  legacyFallback: {
    mapReadyMapId: number;
  };
  dynamicSharding: {
    playerChannels: number[];
    activeChannels: number;
    recoveredMapId: number;
    recoveredChannelId: number;
    recoveredWorldX: number;
  };
}

async function enterWithStartupGrace(
  flow: LoginFlow,
  account: string,
  password: string,
  mapId: number,
  characterId: bigint,
  supportsSeamlessHandoff: boolean,
  graceMs = 10_000,
) {
  const deadline = Date.now() + graceMs;
  while (true) {
    try {
      return await flow.enterGame(account, password, mapId, undefined, characterId, {
        supportsSeamlessHandoff,
      });
    } catch (error) {
      if (!(error instanceof RpcError) || error.code !== MAP_NOT_FOUND_ERROR || Date.now() >= deadline) {
        throw error;
      }
      await sleep(100);
    }
  }
}

async function createAndEnter(
  host: string,
  port: number,
  accountPrefix: string,
  mapId: number,
  supportsSeamlessHandoff: boolean,
) {
  const flow = new LoginFlow({ transport: "websocket", host, port });
  const account = `${accountPrefix}_${Date.now()}_${Math.floor(Math.random() * 10_000)}`;
  const password = "seamless_smoke_password";
  const timer = setInterval(() => flow.update(), 5);
  try {
    const registered = await flow.register(account, password);
    assert.ok(registered.character, "registration must return initial character");
    const entered = await enterWithStartupGrace(
      flow,
      account,
      password,
      mapId,
      registered.character.characterId,
      supportsSeamlessHandoff,
    );
    const gate = new GateClient(entered.gateSocket);
    const map = new MapClient(entered.gateSocket);
    if (entered.enterMap.entities.length === 0) {
      const aoiPromise = entered.gateSocket.waitForMessage(ClientMessages.AoiDelta, { timeoutMs: 5_000 });
      await gate.mapSnapshotReady({ unitId: entered.enterMap.unitId });
      await aoiPromise;
    }
    return {
      flow,
      timer,
      account,
      password,
      characterId: registered.character.characterId,
      entered,
      gate,
      map,
      close() {
        clearInterval(timer);
        flow.close();
      },
    };
  } catch (error) {
    clearInterval(timer);
    flow.close();
    throw error;
  }
}

async function waitForHandoffWhileMoving2D(
  session: Awaited<ReturnType<typeof createAndEnter>>,
  inputX: number,
  startSequence: number,
  timeoutMs = 15_000,
): Promise<{ handoff: G2C_SeamlessZoneHandoff; nextSequence: number }> {
  let seq = startSequence;
  let resolved: G2C_SeamlessZoneHandoff | undefined;
  const off = session.entered.gateSocket.on(ClientMessages.SeamlessZoneHandoff, (msg) => {
    resolved = msg;
  });
  try {
    await session.map.move({ inputX, inputZ: 0, sequence: seq++ });
    const deadline = Date.now() + timeoutMs;
    let lastHeartbeat = Date.now();
    while (!resolved) {
      if (Date.now() > deadline) {
        throw new Error(`timed out waiting for 2D SeamlessZoneHandoff (inputX=${inputX})`);
      }
      if (Date.now() - lastHeartbeat >= 350) {
        lastHeartbeat = Date.now();
        await session.map.move({ inputX, inputZ: 0, sequence: seq++ }).catch(() => undefined);
      }
      await sleep(30);
    }
    await session.map.move({ inputX: 0, inputZ: 0, sequence: seq++ }).catch(() => undefined);
    return { handoff: resolved, nextSequence: seq };
  } finally {
    off();
  }
}

async function waitForHandoffWhileNavigating3D(
  session: Awaited<ReturnType<typeof createAndEnter>>,
  yaw: number,
  startSequence: number,
  timeoutMs = 15_000,
): Promise<{ handoff: G2C_SeamlessZoneHandoff; nextSequence: number }> {
  let seq = startSequence;
  let resolved: G2C_SeamlessZoneHandoff | undefined;
  const off = session.entered.gateSocket.on(ClientMessages.SeamlessZoneHandoff, (msg) => {
    resolved = msg;
  });
  const base = { hasPositionSnapshot: false, positionX: 0, positionY: 0, positionZ: 0 };
  try {
    await session.map.navigateInput({ ...base, forward: 1, strafe: 0, yaw, sequence: seq++ });
    const deadline = Date.now() + timeoutMs;
    let lastHeartbeat = Date.now();
    while (!resolved) {
      if (Date.now() > deadline) {
        throw new Error(`timed out waiting for 3D SeamlessZoneHandoff (yaw=${yaw})`);
      }
      if (Date.now() - lastHeartbeat >= 350) {
        lastHeartbeat = Date.now();
        await session.map.navigateInput({ ...base, forward: 1, strafe: 0, yaw, sequence: seq++ }).catch(() => undefined);
      }
      await sleep(30);
    }
    await session.map.navigateInput({ ...base, forward: 0, strafe: 0, yaw, sequence: seq++ }).catch(() => undefined);
    return { handoff: resolved, nextSequence: seq };
  } finally {
    off();
  }
}

async function main(): Promise<void> {
  const host = process.argv[2] ?? "127.0.0.1";
  const port = Number(process.argv[3] ?? 7000);
  const verbose = process.argv.includes("--verbose");

  // 1A. 2D Grid Seamless Round-Trip (Map 1 <-> Map 2) + Post-handoff Item Use
  const s2d = await createAndEnter(host, port, "s2d", 1, true);
  let grid2dSummary!: SmokeSummary["grid2dRoundTrip"];
  try {
    assert.equal(s2d.entered.enterMap.worldId, 1);
    assert.equal(s2d.entered.enterMap.zoneOriginX ?? 0, 0);
    const initialHost = s2d.entered.enterMap.mapService;

    const first = await waitForHandoffWhileMoving2D(s2d, 1, 1);
    assert.equal(first.handoff.worldId, 1);
    assert.equal(first.handoff.mapId, 2);
    assert.equal(first.handoff.zoneOriginX, 104);
    const zone2WorldX = first.handoff.zoneOriginX + first.handoff.x;
    assert.ok(zone2WorldX > 55 && zone2WorldX < 70, `unexpected Zone 2 entry worldX=${zone2WorldX}`);

    const aoiZone2Promise = s2d.entered.gateSocket.waitForMessage(ClientMessages.AoiDelta, { timeoutMs: 5_000 });
    await s2d.gate.mapSnapshotReady({
      unitId: s2d.entered.enterMap.unitId,
      expectedMapInstanceId: first.handoff.mapInstanceId,
    });
    const aoiZone2 = await aoiZone2Promise;
    assert.equal(
      aoiZone2.enters.some((e) => e.unitId === s2d.entered.enterMap.unitId),
      false,
      "seamless initial AOI delta must exclude self to prevent coordinate snapback",
    );
    // Monster 10003 is at local (24, 22), ~73m east of entry (-48, 7) outside initial AOI radius; record count if any.
    const zone2Monsters = aoiZone2.enters.filter((e) => e.entityType === 2).length;

    // Verify business RPC (UseItem) works cleanly after seamless transfer
    if (s2d.entered.enterMap.items.length > 0) {
      const used = await s2d.map.useItem({
        itemId: s2d.entered.enterMap.items[0].itemId,
        operationId: CreateOperationId("seamless-item"),
      });
      assert.ok(used.item.count >= 0);
    }

    // Walk back West across worldX < 48 into Zone 1 with monotonic sequence
    const second = await waitForHandoffWhileMoving2D(s2d, -1, first.nextSequence);
    assert.equal(second.handoff.mapId, 1);
    assert.equal(second.handoff.zoneOriginX, 0);
    assert.ok(second.handoff.handoffEpoch > first.handoff.handoffEpoch);
    const returnWorldX = second.handoff.zoneOriginX + second.handoff.x;
    assert.ok(returnWorldX < 49 && returnWorldX > 35, `unexpected Zone 1 return worldX=${returnWorldX}`);
    await s2d.gate.mapSnapshotReady({
      unitId: s2d.entered.enterMap.unitId,
      expectedMapInstanceId: second.handoff.mapInstanceId,
    });
    await s2d.gate.logoutCharacter({ characterId: s2d.characterId });

    grid2dSummary = {
      initialHost,
      zone2Host: first.handoff.mapService,
      returnHost: second.handoff.mapService,
      handoffEpochs: [first.handoff.handoffEpoch, second.handoff.handoffEpoch],
      zone2WorldX,
      returnWorldX,
      zone2Monsters,
    };
    if (verbose) console.log("[seamless-smoke] 2D round-trip passed", grid2dSummary);
  } finally {
    s2d.close();
  }

  // 1B. 3D NavMesh Seamless Round-Trip (Map 100 <-> Map 101)
  const s3d = await createAndEnter(host, port, "s3d", 100, true);
  let navMesh3dSummary!: SmokeSummary["navMesh3dRoundTrip"];
  try {
    assert.equal(s3d.entered.enterMap.spatialMode, SpatialMode.NavMesh3D);
    assert.equal(s3d.entered.enterMap.worldId, 2);
    // Player spawns at (-3, 1, -18), where z=-18 clears central obstacle [-3..3]x[-5..5]. Walk +X (yaw = PI/2)!
    const first3d = await waitForHandoffWhileNavigating3D(s3d, Math.PI / 2, 1);
    assert.equal(first3d.handoff.worldId, 2);
    assert.equal(first3d.handoff.mapId, 101);
    assert.equal(first3d.handoff.zoneOriginX, 38);
    const zone101WorldX = first3d.handoff.zoneOriginX + first3d.handoff.x;
    assert.ok(zone101WorldX > 20.5 && zone101WorldX < 25, `unexpected Zone 101 entry worldX=${zone101WorldX}`);

    const aoiZone101Promise = s3d.entered.gateSocket.waitForMessage(ClientMessages.AoiDelta, { timeoutMs: 5_000 });
    await s3d.gate.mapSnapshotReady({
      unitId: s3d.entered.enterMap.unitId,
      expectedMapInstanceId: first3d.handoff.mapInstanceId,
    });
    const aoiZone101 = await aoiZone101Promise;
    assert.equal(
      aoiZone101.enters.some((e) => e.unitId === s3d.entered.enterMap.unitId),
      false,
      "3D seamless initial AOI delta must exclude self to prevent coordinate snapback",
    );

    const second3d = await waitForHandoffWhileNavigating3D(s3d, -Math.PI / 2, first3d.nextSequence);
    assert.equal(second3d.handoff.mapId, 100);
    assert.equal(second3d.handoff.zoneOriginX, 0);
    assert.ok(second3d.handoff.handoffEpoch > first3d.handoff.handoffEpoch);
    await s3d.gate.mapSnapshotReady({
      unitId: s3d.entered.enterMap.unitId,
      expectedMapInstanceId: second3d.handoff.mapInstanceId,
    });
    await s3d.gate.logoutCharacter({ characterId: s3d.characterId });

    navMesh3dSummary = {
      zone101InstanceId: first3d.handoff.mapInstanceId.toString(),
      handoffEpochs: [first3d.handoff.handoffEpoch, second3d.handoff.handoffEpoch],
      zone101WorldX,
      returnMapId: second3d.handoff.mapId,
    };
    if (verbose) console.log("[seamless-smoke] 3D round-trip passed", navMesh3dSummary);
  } finally {
    s3d.close();
  }

  // 1C. Legacy Client Compatibility (supportsSeamlessHandoff = false) -> skips SeamlessZoneHandoff without hanging
  const legacy = await createAndEnter(host, port, "slegacy", 1, false);
  let legacySummary!: SmokeSummary["legacyFallback"];
  try {
    let unexpectedSeamless = false;
    const offSeamless = legacy.entered.gateSocket.on(ClientMessages.SeamlessZoneHandoff, () => {
      unexpectedSeamless = true;
    });
    for (let seq = 1; seq <= 18; seq += 1) {
      await legacy.map.move({ inputX: 1, inputZ: 0, sequence: seq });
      await sleep(350);
    }
    await legacy.map.move({ inputX: 0, inputZ: 0, sequence: 19 });
    offSeamless();
    assert.equal(unexpectedSeamless, false, "legacy client without supportsSeamlessHandoff must never receive G2C_SeamlessZoneHandoff");
    await legacy.gate.logoutCharacter({ characterId: legacy.characterId });
    legacySummary = { mapReadyMapId: legacy.entered.enterMap.mapId };
  } finally {
    legacy.close();
  }

  // 2. Dynamic Public Sharding Scale-Out (softMaxPlayers=2 -> Shard #1 + Shard #2) & Cross-Zone Re-login Recovery
  const watcher = await createAndEnter(host, port, "swatcher", 1, true);
  try {
    const recoveryDeadline = Date.now() + 20_000;
    while (true) {
      try {
        const listed = await watcher.gate.listPublicMaps({ mapConfigId: 1 });
        if (listed.channels.length >= 1) break;
      } catch (error) {
        if (!(error instanceof RpcError) || error.code !== PUBLIC_MAP_UNAVAILABLE_ERROR) throw error;
      }
      if (Date.now() > recoveryDeadline) {
        throw new Error("timed out waiting for MapManager public shard directory readiness");
      }
      await sleep(300);
    }
    await watcher.gate.logoutCharacter({ characterId: watcher.characterId });
  } finally {
    watcher.close();
  }

  const p1 = await createAndEnter(host, port, "shard_p1", 1, true);
  const p2 = await createAndEnter(host, port, "shard_p2", 1, true);
  const p3 = await createAndEnter(host, port, "shard_p3", 1, true);
  let dynamicSummary!: SmokeSummary["dynamicSharding"];
  try {
    const channels = [
      p1.entered.enterMap.channelId ?? 0,
      p2.entered.enterMap.channelId ?? 0,
      p3.entered.enterMap.channelId ?? 0,
    ];
    assert.ok(channels.every((c) => c >= 1), `expected dynamic public shards, got ${channels.join(",")}`);
    assert.equal(channels[0], channels[1], "first two players within softMaxPlayers=2 should share Shard #1");
    assert.notEqual(channels[2], channels[0], "third player exceeding softMaxPlayers=2 must split into Shard #2");

    const listed = await p1.gate.listPublicMaps({ mapConfigId: 1 });
    assert.ok(listed.channels.length >= 2, `expected >= 2 active public shards, got ${listed.channels.length}`);

    // Cross p1 into Zone 2 dynamic shard, logout there, and re-login passing default mapId=1
    const p1Cross = await waitForHandoffWhileMoving2D(p1, 1, 1);
    assert.equal(p1Cross.handoff.mapId, 2);
    assert.ok(p1Cross.handoff.channelId >= 1, "Zone 2 crossing should enter a dynamic shard");
    await p1.gate.mapSnapshotReady({
      unitId: p1.entered.enterMap.unitId,
      expectedMapInstanceId: p1Cross.handoff.mapInstanceId,
    });
    const savedWorldX = p1Cross.handoff.zoneOriginX + p1Cross.handoff.x;
    await p1.gate.logoutCharacter({ characterId: p1.characterId });
    p1.close();

    // Re-login same character requesting default mapId=1 -> must recover into Zone 2 at saved coordinates!
    const reloginFlow = new LoginFlow({ transport: "websocket", host, port });
    const reloginTimer = setInterval(() => reloginFlow.update(), 5);
    try {
      const recovered = await enterWithStartupGrace(
        reloginFlow,
        p1.account,
        p1.password,
        1,
        p1.characterId,
        true,
      );
      assert.equal(recovered.enterMap.mapId, 2, "re-login within same World must recover into saved Zone 2");
      assert.ok((recovered.enterMap.channelId ?? 0) >= 1, "re-login must acquire an active Zone 2 shard");
      const recoveredWorldX = (recovered.enterMap.zoneOriginX ?? 0) + recovered.enterMap.x;
      assert.ok(
        Math.abs(recoveredWorldX - savedWorldX) <= 3,
        `re-login worldX=${recoveredWorldX} drifted from saved worldX=${savedWorldX}`,
      );
      if (recovered.enterMap.entities.length === 0) {
        await new GateClient(recovered.gateSocket).mapSnapshotReady({ unitId: recovered.enterMap.unitId });
      }
      await new GateClient(recovered.gateSocket).logoutCharacter({ characterId: p1.characterId });

      dynamicSummary = {
        playerChannels: channels,
        activeChannels: listed.channels.length,
        recoveredMapId: recovered.enterMap.mapId,
        recoveredChannelId: recovered.enterMap.channelId ?? 0,
        recoveredWorldX,
      };
    } finally {
      clearInterval(reloginTimer);
      reloginFlow.close();
    }

    await p2.gate.logoutCharacter({ characterId: p2.characterId });
    await p3.gate.logoutCharacter({ characterId: p3.characterId });
  } finally {
    p1.close();
    p2.close();
    p3.close();
  }

  const summary: SmokeSummary = {
    grid2dRoundTrip: grid2dSummary,
    navMesh3dRoundTrip: navMesh3dSummary,
    legacyFallback: legacySummary,
    dynamicSharding: dynamicSummary,
  };
  console.log(`SEAMLESS_SMOKE_RESULT ${JSON.stringify(summary)}`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

void main().catch((error) => {
  console.error("[seamless-smoke] FAILED:", error);
  process.exit(1);
});
