import "../../client_sdk/typescript/Core/Net/BrowserWebSocketTransport";
import { LoginFlow } from "../../client_sdk/typescript/Demo/LoginFlow";
import { CreateOperationId } from "../../client_sdk/typescript/Core/Protocol/OperationId";
import { RpcError } from "../../client_sdk/typescript/Core/Protocol/RpcError";
import { GateClient, MapClient } from "../../client_sdk/typescript/Generated/Model/demo/protocol/clients";
import { ClientMessages } from "../../client_sdk/typescript/Generated/Model/demo/protocol/messageDescriptors";
import type { G2C_SeamlessZoneHandoff } from "../../client_sdk/typescript/Generated/Model/demo/protocol/messages";

const MAP_NOT_FOUND_ERROR = 10_006;
const ACCOUNT_ALREADY_EXISTS_ERROR = 10_037;
const MAP_HOST_CAPACITY_ERROR = 10_071;
const PUBLIC_MAP_UNAVAILABLE_ERROR = 10_073;
const SYSTEM_ACTOR_TRANSFERRING_ERROR = 1_014;

interface WorkloadOptions {
  mode: "workload" | "scale-down-probe";
  zonePreset: "2x2" | "12z";
  host: string;
  port: number;
  players: number;
  totalPlayers: number;
  offset2d: number;
  offset3d: number;
  globalOffset: number;
  durationSeconds: number;
  epoch: number;
  accountPrefix: string;
  enableReloginPersistenceCheck: boolean;
  includeLegacy: boolean;
  staggerMs: number;
  inZoneDwellMs: number;
  inZoneMoveMs: number;
  crossMoveMs: number;
  patrolPauseMs: number;
}

interface EpochMetrics {
  epoch: number;
  players: number;
  durationMs: number;
  handoffs2d: number;
  handoffs3d: number;
  seamTraverseMs: number[];
  snapshotReadyRttMs: number[];
  initialAoiMs: number[];
  maxSequenceReached: number;
  maxActiveShardsObserved: number;
  unsyncGuardRejectionsVerified: number;
  syncPartyShardChecksSucceeded: number;
  itemUsesSucceeded: number;
  midHandoffReconnectsSucceeded: number;
  crossZoneReloginsSucceeded: number;
  legacyCoexistenceCycles: number;
  invariantViolations: string[];
}

function parseArgs(argv: readonly string[]): WorkloadOptions {
  const map = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    if (!key.startsWith("--")) continue;
    const next = argv[i + 1];
    if (next && !next.startsWith("--")) {
      map.set(key, next);
      i += 1;
    } else {
      map.set(key, "true");
    }
  }
  const modeRaw = map.get("--mode") ?? "workload";
  if (modeRaw !== "workload" && modeRaw !== "scale-down-probe") {
    throw new Error(`Invalid --mode: ${modeRaw}`);
  }
  const zonePresetRaw = map.get("--zone-preset") ?? "2x2";
  if (zonePresetRaw !== "2x2" && zonePresetRaw !== "12z") {
    throw new Error(`Invalid --zone-preset: ${zonePresetRaw}`);
  }
  const players = Math.max(2, Number(map.get("--players") ?? 6));
  const is12z = zonePresetRaw === "12z";
  return {
    mode: modeRaw,
    zonePreset: zonePresetRaw,
    host: map.get("--host") ?? "127.0.0.1",
    port: Number(map.get("--port") ?? 7000),
    players,
    totalPlayers: Math.max(players, Number(map.get("--total-players") ?? players)),
    offset2d: Math.max(0, Math.floor(Number(map.get("--offset-2d") ?? 0))),
    offset3d: Math.max(0, Math.floor(Number(map.get("--offset-3d") ?? 0))),
    globalOffset: Math.max(0, Math.floor(Number(map.get("--global-offset") ?? 0))),
    durationSeconds: Math.max(5, Number(map.get("--duration") ?? 20)),
    epoch: Number(map.get("--epoch") ?? 1),
    accountPrefix: map.get("--account-prefix") ?? "b1soak",
    enableReloginPersistenceCheck: map.get("--relogin-check") !== "false",
    includeLegacy: map.get("--include-legacy") !== "false",
    staggerMs: Math.max(0, Math.min(300, Math.floor(Number(map.get("--stagger-ms") ?? (is12z ? 35 : 120))))),
    inZoneDwellMs: Math.max(0, Math.floor(Number(map.get("--in-zone-dwell-ms") ?? (is12z ? 36_000 : 0)))),
    inZoneMoveMs: Math.max(150, Math.floor(Number(map.get("--in-zone-move-ms") ?? (is12z ? 2_000 : 350)))),
    crossMoveMs: Math.max(150, Math.floor(Number(map.get("--cross-move-ms") ?? (is12z ? 600 : 350)))),
    patrolPauseMs: Math.max(200, Math.floor(Number(map.get("--patrol-pause-ms") ?? (is12z ? 6_000 : 1_200)))),
  };
}

interface ZoneGridMeta {
  readonly mapId: number;
  readonly col: number;
  readonly row: number;
  readonly originX: number;
  readonly originZ: number;
  readonly minWorldX: number;
  readonly maxWorldX: number;
  readonly minWorldZ: number;
  readonly maxWorldZ: number;
}

const ZONES_2D_12Z: readonly ZoneGridMeta[] = [
  ...[1, 2, 11, 12, 13, 14, 15, 16].map((mapId, idx) => {
    const col = idx % 4;
    const row = Math.floor(idx / 4);
    return {
      mapId,
      col,
      row,
      originX: col * 104,
      originZ: row * 104,
      minWorldX: col === 0 ? -74 : col * 104 - 52,
      maxWorldX: col === 3 ? 385 : col * 104 + 52,
      minWorldZ: row === 0 ? -74 : row * 104 - 52,
      maxWorldZ: row === 1 ? 177 : row * 104 + 52,
    };
  }),
];

const ZONES_3D_12Z: readonly ZoneGridMeta[] = [
  ...[100, 101, 102, 103].map((mapId, idx) => {
    const col = idx % 2;
    const row = Math.floor(idx / 2);
    return {
      mapId,
      col,
      row,
      originX: col * 38,
      originZ: row * 38,
      minWorldX: col === 0 ? -30 : col * 38 - 19,
      maxWorldX: col === 1 ? 68 : col * 38 + 19,
      minWorldZ: row === 0 ? -30 : row * 38 - 19,
      maxWorldZ: row === 1 ? 68 : row * 38 + 19,
    };
  }),
];

const ZONES_2D_BY_ID = new Map(ZONES_2D_12Z.map((z) => [z.mapId, z]));
const ZONES_3D_BY_ID = new Map(ZONES_3D_12Z.map((z) => [z.mapId, z]));

function pickAdjacentEdge(zones: readonly ZoneGridMeta[], mapId: number, cols: number, rows: number, rng: number) {
  const cur = zones.find((z) => z.mapId === mapId) ?? zones[0];
  const edges: Array<{ axis: "x" | "z"; dir: -1 | 1; targetMapId: number }> = [];
  if (cur.col > 0) edges.push({ axis: "x", dir: -1, targetMapId: zones[cur.row * cols + (cur.col - 1)].mapId });
  if (cur.col + 1 < cols) edges.push({ axis: "x", dir: 1, targetMapId: zones[cur.row * cols + (cur.col + 1)].mapId });
  if (cur.row > 0) edges.push({ axis: "z", dir: -1, targetMapId: zones[(cur.row - 1) * cols + cur.col].mapId });
  if (cur.row + 1 < rows) edges.push({ axis: "z", dir: 1, targetMapId: zones[(cur.row + 1) * cols + cur.col].mapId });
  return edges[Math.floor(rng * edges.length) % edges.length];
}

function goldenFrac(idx: number, mult: number): number {
  const x = (idx + 1) * mult;
  return x - Math.floor(x);
}

async function registerOrEnter(
  host: string,
  port: number,
  account: string,
  password: string,
  mapId: number,
  supportsSeamlessHandoff: boolean,
  existingCharacterId?: bigint,
) {
  const flow = new LoginFlow({ transport: "websocket", host, port });
  const timer = setInterval(() => flow.update(), 5);
  try {
    let characterId = existingCharacterId ?? 0n;
    if (characterId === 0n) {
      try {
        const reg = await flow.register(account, password);
        characterId = reg.character?.characterId ?? 0n;
      } catch (error) {
        // Account may already exist from previous epoch; enterGame will select existing character.
        if (!(error instanceof RpcError) || error.code !== ACCOUNT_ALREADY_EXISTS_ERROR) throw error;
      }
    }
    const deadline = Date.now() + 30_000;
    let entered!: Awaited<ReturnType<LoginFlow["enterGame"]>>;
    while (true) {
      try {
        entered = await flow.enterGame(
          account,
          password,
          mapId,
          undefined,
          characterId > 0n ? characterId : undefined,
          { supportsSeamlessHandoff },
        );
        break;
      } catch (error) {
        const transient =
          error instanceof RpcError &&
          (error.code === MAP_NOT_FOUND_ERROR ||
            error.code === PUBLIC_MAP_UNAVAILABLE_ERROR ||
            error.code === MAP_HOST_CAPACITY_ERROR);
        if (!transient || Date.now() >= deadline) {
          throw error;
        }
        await sleep(120);
      }
    }
    characterId = entered.login.selectedCharacterId;
    const gate = new GateClient(entered.gateSocket);
    const map = new MapClient(entered.gateSocket);
    if (entered.enterMap.entities.length === 0) {
      const aoiWait = entered.gateSocket.waitForMessage(ClientMessages.AoiDelta, { timeoutMs: 5_000 }).catch(() => undefined);
      await gate.mapSnapshotReady({ unitId: entered.enterMap.unitId });
      await aoiWait;
    }
    return {
      flow,
      timer,
      characterId,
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

async function run2DSeamlessWorker(
  workerIndex: number,
  opts: WorkloadOptions,
  deadlineAt: number,
  metrics: EpochMetrics,
  initialDelayMs = 0,
): Promise<void> {
  if (initialDelayMs > 0) await sleep(initialDelayMs);
  const global2dIdx = opts.offset2d + workerIndex;
  const is12z = opts.zonePreset === "12z";
  const defaultEntryMapId = is12z ? ZONES_2D_12Z[global2dIdx % ZONES_2D_12Z.length].mapId : 1;
  const account = `${opts.accountPrefix}_2d_${workerIndex}`;
  const password = "b1_soak_password";
  let session = await registerOrEnter(opts.host, opts.port, account, password, defaultEntryMapId, true);
  let seq = 1;
  let lastEpoch = 0;
  let currentMapId = session.entered.enterMap.mapId;
  let estX = session.entered.enterMap.x;
  let estZ = session.entered.enterMap.z;
  let direction = currentMapId === 2 ? -1 : 1;
  let crossPhaseSeed = goldenFrac(global2dIdx, 0.7548776662);
  let hasPriorHandoff = false;

  const move2d = async (vx: number, vz: number, durationMs: number, intervalMs: number, waitStopCheck?: () => boolean): Promise<void> => {
    const endAt = Math.min(deadlineAt, Date.now() + durationMs);
    await session.map.move({ inputX: vx, inputZ: vz, sequence: seq++ }).catch(() => undefined);
    metrics.maxSequenceReached = Math.max(metrics.maxSequenceReached, seq);
    let lastAt = Date.now();
    while (Date.now() < endAt && !(waitStopCheck && waitStopCheck())) {
      const waitMs = Math.min(intervalMs, Math.max(20, endAt - Date.now()));
      await sleep(waitMs);
      const dtSec = Math.max(0, (Date.now() - lastAt) / 1_000);
      lastAt = Date.now();
      estX = Math.max(-72, Math.min(72, estX + vx * 10 * dtSec));
      estZ = Math.max(-72, Math.min(72, estZ + vz * 10 * dtSec));
      if (Date.now() < endAt && !(waitStopCheck && waitStopCheck())) {
        await session.map.move({ inputX: vx, inputZ: vz, sequence: seq++ }).catch(() => undefined);
        metrics.maxSequenceReached = Math.max(metrics.maxSequenceReached, seq);
      }
    }
    await session.map.move({ inputX: 0, inputZ: 0, sequence: seq++ }).catch(() => undefined);
    metrics.maxSequenceReached = Math.max(metrics.maxSequenceReached, seq);
  };

  try {
    while (Date.now() < deadlineAt) {
      if (is12z && opts.inZoneDwellMs > 0) {
        // Bounded walk-pause patrol strictly inside safe inner box [-28..+28] (or [-30..+4, -34..+4] on Map 1 to clear wolf (20,20)).
        const safeMinX = currentMapId === 1 ? -30 : -28;
        const safeMaxX = currentMapId === 1 ? 2 : 28;
        const safeMinZ = currentMapId === 1 ? -32 : -28;
        const safeMaxZ = currentMapId === 1 ? 2 : 28;
        const targetCenterX = safeMinX + goldenFrac(global2dIdx, 0.6180339887) * (safeMaxX - safeMinX);
        const targetCenterZ = safeMinZ + goldenFrac(global2dIdx, 0.3819660113) * (safeMaxZ - safeMinZ);

        const baseDwell = opts.inZoneDwellMs * (0.6 + 0.8 * ((crossPhaseSeed + (seq % 17) / 17) % 1));
        const dwellFactor = !hasPriorHandoff ? 0.35 + 0.65 * crossPhaseSeed : 1;
        const dwellEndAt = Math.min(deadlineAt - 1_500, Date.now() + Math.round(baseDwell * dwellFactor));

        // Attach temporary listener during dwell too so any unexpected stray crossing never desynchronizes client state.
        let strayHandoff: G2C_SeamlessZoneHandoff | undefined;
        const offDwell = session.entered.gateSocket.on(ClientMessages.SeamlessZoneHandoff, (msg) => {
          strayHandoff = msg;
        });
        try {
          if ((hasPriorHandoff || Math.abs(estX) > 30 || Math.abs(estZ) > 30 || currentMapId === 1) && Date.now() < dwellEndAt && !strayHandoff) {
            const dx = targetCenterX - estX;
            const dz = targetCenterZ - estZ;
            const vx = Math.abs(dx) > 4 ? Math.sign(dx) : 0;
            const vz = Math.abs(dz) > 4 ? Math.sign(dz) : 0;
            if (vx !== 0 || vz !== 0) {
              const dist = Math.max(Math.abs(dx), Math.abs(dz));
              const pullMs = Math.min(2_200, Math.max(200, Math.round((dist / 10) * 1_000)), Math.max(100, dwellEndAt - Date.now()));
              await move2d(vx, vz, pullMs, opts.inZoneMoveMs, () => Boolean(strayHandoff));
            }
          }

          while (Date.now() + 300 < dwellEndAt && Date.now() < deadlineAt && !strayHandoff) {
            // Pick direction strictly back inside [safeMin..safeMax] so patrol never drifts near +-52m seams.
            const vx = estX <= safeMinX + 6 ? 1 : estX >= safeMaxX - 6 ? -1 : ((global2dIdx + seq) % 2 === 0 ? 1 : -1);
            const vz = estZ <= safeMinZ + 6 ? 1 : estZ >= safeMaxZ - 6 ? -1 : 0;
            const walkMs = Math.min(1_000, Math.max(200, dwellEndAt - Date.now()));
            await move2d(vx, vz, walkMs, opts.inZoneMoveMs, () => Boolean(strayHandoff));
            const pauseMs = Math.min(opts.patrolPauseMs, Math.max(0, dwellEndAt - Date.now()));
            if (pauseMs > 0 && !strayHandoff) await sleep(pauseMs);
          }
        } finally {
          offDwell();
        }
        if (strayHandoff) {
          await session.gate.mapSnapshotReady({
            unitId: session.entered.enterMap.unitId,
            expectedMapInstanceId: strayHandoff.mapInstanceId,
          }).catch(() => undefined);
          currentMapId = strayHandoff.mapId;
          estX = strayHandoff.x;
          estZ = strayHandoff.z;
          lastEpoch = Math.max(lastEpoch, strayHandoff.handoffEpoch);
          if (strayHandoff.movementSequence > seq) seq = strayHandoff.movementSequence + 1;
          metrics.handoffs2d += 1;
        }
        if (Date.now() >= deadlineAt) break;
      }

      crossPhaseSeed = goldenFrac(Math.floor(crossPhaseSeed * 1_000_000) + global2dIdx + 1, 0.6180339887);
      const targetEdge = is12z
        ? pickAdjacentEdge(ZONES_2D_12Z, currentMapId, 4, 2, crossPhaseSeed)
        : { axis: "x" as const, dir: direction as -1 | 1, targetMapId: currentMapId === 2 ? 1 : 2 };
      const moveInputX = targetEdge.axis === "x" ? targetEdge.dir : 0;
      const moveInputZ = targetEdge.axis === "z" ? targetEdge.dir : 0;

      // On Map 1 heading North (+Z), step clear West of wolf (20,20) if estX > 4 before charging North.
      if (is12z && currentMapId === 1 && targetEdge.axis === "z" && estX > 4 && Date.now() + 3_000 < deadlineAt) {
        await move2d(-1, 0, Math.min(2_000, Math.round(((estX - 2) / 10) * 1_000)), opts.crossMoveMs);
      }

      let handoff: G2C_SeamlessZoneHandoff | undefined;
      const startedMoveAt = Date.now();
      const off = session.entered.gateSocket.on(ClientMessages.SeamlessZoneHandoff, (msg) => {
        handoff = msg;
      });
      try {
        await session.map.move({ inputX: moveInputX, inputZ: moveInputZ, sequence: seq++ });
        metrics.maxSequenceReached = Math.max(metrics.maxSequenceReached, seq);
        const crossDeadline = Math.min(deadlineAt + 4_000, Date.now() + 18_000);
        let lastBeat = Date.now();
        while (!handoff && Date.now() < crossDeadline) {
          if (Date.now() - lastBeat >= opts.crossMoveMs) {
            lastBeat = Date.now();
            await session.map.move({ inputX: moveInputX, inputZ: moveInputZ, sequence: seq++ }).catch(() => undefined);
            metrics.maxSequenceReached = Math.max(metrics.maxSequenceReached, seq);
          }
          await sleep(30);
        }
        await session.map.move({ inputX: 0, inputZ: 0, sequence: seq++ }).catch(() => undefined);
      } finally {
        off();
      }

      if (!handoff) {
        if (Date.now() + 2_000 < deadlineAt) {
          metrics.invariantViolations.push(
            `worker2d#${global2dIdx}: cross-border handoff stalled >18s from map ${currentMapId} (${targetEdge.axis}${targetEdge.dir > 0 ? "+" : "-"}) est=(${Math.round(estX)},${Math.round(estZ)})`,
          );
        }
        break;
      }
      hasPriorHandoff = true;
      metrics.handoffs2d += 1;
      metrics.seamTraverseMs.push(Date.now() - startedMoveAt);

      // Invariant 1: strictly monotonic handoffEpoch
      if (handoff.handoffEpoch <= lastEpoch) {
        metrics.invariantViolations.push(
          `worker2d#${global2dIdx}: non-monotonic handoffEpoch ${handoff.handoffEpoch} <= ${lastEpoch}`,
        );
      }
      lastEpoch = handoff.handoffEpoch;

      // Invariant 2: world coordinate continuity across seam
      const worldX = handoff.zoneOriginX + handoff.x;
      const worldZ = handoff.zoneOriginZ + handoff.z;
      if (is12z) {
        const dstZone = ZONES_2D_BY_ID.get(handoff.mapId);
        if (
          !dstZone ||
          worldX < dstZone.minWorldX - 24 ||
          worldX > dstZone.maxWorldX + 24 ||
          worldZ < dstZone.minWorldZ - 24 ||
          worldZ > dstZone.maxWorldZ + 24
        ) {
          metrics.invariantViolations.push(
            `worker2d#${global2dIdx}: snapback/discontinuity detected on handoff to map ${handoff.mapId}, world=(${worldX},${worldZ})`,
          );
        }
      } else if (worldX < 32 || worldX > 72) {
        metrics.invariantViolations.push(
          `worker2d#${global2dIdx}: snapback/discontinuity detected on handoff to map ${handoff.mapId}, worldX=${worldX}`,
        );
      }

      // Invariant 3: sequence continuity
      if (handoff.movementSequence > seq) {
        seq = handoff.movementSequence + 1;
      }

      // Invariant 5a: before mapSnapshotReady, map-local target RPC MUST be rejected specifically with SystemErrCode.ActorTransferring (1014)
      if (metrics.handoffs2d % 3 === 1) {
        try {
          await session.map.attackMonster({ monsterId: 0x7fff_ff01 });
          metrics.invariantViolations.push(`worker2d#${global2dIdx}: attackMonster unexpectedly succeeded before SnapshotReady`);
        } catch (error) {
          if (error instanceof RpcError && error.code === SYSTEM_ACTOR_TRANSFERRING_ERROR) {
            metrics.unsyncGuardRejectionsVerified += 1;
          } else {
            const actual = error instanceof RpcError ? `RpcError(${error.code})` : String(error);
            metrics.invariantViolations.push(
              `worker2d#${global2dIdx}: expected ActorTransferring(1014) before SnapshotReady, got ${actual}`,
            );
          }
        }
      }

      const readyStartedAt = Date.now();
      let aoiArrivedAt = 0;
      const aoiPromise = session.entered.gateSocket
        .waitForMessage(ClientMessages.AoiDelta, { timeoutMs: 5_000 })
        .then((message) => {
          aoiArrivedAt = Date.now();
          return message;
        });
      await session.gate.mapSnapshotReady({
        unitId: session.entered.enterMap.unitId,
        expectedMapInstanceId: handoff.mapInstanceId,
      });
      metrics.snapshotReadyRttMs.push(Date.now() - readyStartedAt);
      const aoi = await aoiPromise;
      metrics.initialAoiMs.push(aoiArrivedAt - readyStartedAt);
      if (aoi.enters.some((e) => e.unitId === session.entered.enterMap.unitId)) {
        metrics.invariantViolations.push(`worker2d#${global2dIdx}: seamless initial AOI delta contained self unit`);
      }

      currentMapId = handoff.mapId;
      estX = handoff.x;
      estZ = handoff.z;
      direction = currentMapId === 2 ? -1 : 1;

      // Observe active shard count (sample on primary controller worker only to avoid N*channels RPC storm)
      if (workerIndex === 0) {
        try {
          const pub = await session.gate.listPublicMaps({ mapConfigId: currentMapId });
          metrics.maxActiveShardsObserved = Math.max(metrics.maxActiveShardsObserved, pub.channels.length);
        } catch (error) {
          if (!(error instanceof RpcError) || error.code !== PUBLIC_MAP_UNAVAILABLE_ERROR) {
            throw error;
          }
        }
      }

      // Exercise C2G_SyncPartyShard in-place shard sync path once per epoch on global leader
      if (global2dIdx === 0 && metrics.syncPartyShardChecksSucceeded === 0) {
        try {
          const syncRes = await session.gate.syncPartyShard({ partyNamespace: "org.tiangz.mmorpg" });
          if (syncRes.mapInstanceId <= 0n || syncRes.channelId < 1) {
            metrics.invariantViolations.push(
              `worker2d#0: syncPartyShard returned invalid target (${syncRes.mapInstanceId}, ch=${syncRes.channelId})`,
            );
          } else {
            if (syncRes.switched) {
              await session.gate.mapSnapshotReady({
                unitId: session.entered.enterMap.unitId,
                expectedMapInstanceId: syncRes.mapInstanceId,
              });
            }
            metrics.syncPartyShardChecksSucceeded += 1;
          }
        } catch (error) {
          if (!(error instanceof RpcError) || error.code !== PUBLIC_MAP_UNAVAILABLE_ERROR) {
            metrics.invariantViolations.push(
              `worker2d#0: syncPartyShard failed unexpectedly: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }
      }

      // Invariant 5b: post-handoff item use
      if (global2dIdx === 0 && session.entered.enterMap.items.length > 0 && metrics.itemUsesSucceeded === 0) {
        try {
          const used = await session.map.useItem({
            itemId: session.entered.enterMap.items[0].itemId,
            operationId: CreateOperationId(`soak-item-${opts.epoch}`),
          });
          if (used.item.count >= 0) metrics.itemUsesSucceeded += 1;
        } catch {
          // Item may be on 30s cooldown from earlier epoch; ignore cooldown RpcError.
        }
      }

      // Invariant 6: intentional mid-border disconnect & reconnect recovery on worker 1 once per epoch
      if (workerIndex === 1 && opts.offset2d === 0 && metrics.midHandoffReconnectsSucceeded === 0 && Date.now() + 3_000 < deadlineAt) {
        const charId = session.characterId;
        session.close();
        await sleep(120);
        session = await registerOrEnter(opts.host, opts.port, account, password, defaultEntryMapId, true, charId);
        seq = 1;
        lastEpoch = 0;
        currentMapId = session.entered.enterMap.mapId;
        estX = session.entered.enterMap.x;
        estZ = session.entered.enterMap.z;
        direction = currentMapId === 2 ? -1 : 1;
        metrics.midHandoffReconnectsSucceeded += 1;
      }

      // Invariant 7: cross-zone logout in another zone and re-login passing default mapId=1
      if (
        opts.enableReloginPersistenceCheck &&
        global2dIdx === 0 &&
        currentMapId !== 1 &&
        metrics.crossZoneReloginsSucceeded === 0 &&
        Date.now() + 3_000 < deadlineAt
      ) {
        const expectedMapId = currentMapId;
        const savedWorldX = worldX;
        const savedWorldZ = worldZ;
        const charId = session.characterId;
        await session.gate.logoutCharacter({ characterId: charId });
        session.close();
        session = await registerOrEnter(opts.host, opts.port, account, password, 1, true, charId);
        if (session.entered.enterMap.mapId !== expectedMapId) {
          metrics.invariantViolations.push(
            `worker2d#0: cross-zone relogin expected mapId=${expectedMapId}, got ${session.entered.enterMap.mapId}`,
          );
        } else {
          const recWorldX = (session.entered.enterMap.zoneOriginX ?? 0) + session.entered.enterMap.x;
          const recWorldZ = (session.entered.enterMap.zoneOriginZ ?? 0) + session.entered.enterMap.z;
          if (Math.hypot(recWorldX - savedWorldX, recWorldZ - savedWorldZ) > 5) {
            metrics.invariantViolations.push(
              `worker2d#0: cross-zone relogin world=(${recWorldX},${recWorldZ}) drifted from saved=(${savedWorldX},${savedWorldZ})`,
            );
          } else {
            metrics.crossZoneReloginsSucceeded += 1;
          }
        }
        seq = 1;
        lastEpoch = 0;
        currentMapId = session.entered.enterMap.mapId;
        estX = session.entered.enterMap.x;
        estZ = session.entered.enterMap.z;
        direction = currentMapId === 2 ? -1 : 1;
      }
    }
    await session.gate.logoutCharacter({ characterId: session.characterId }).catch(() => undefined);
  } finally {
    session.close();
  }
}

async function run3DSeamlessWorker(
  workerIndex: number,
  opts: WorkloadOptions,
  deadlineAt: number,
  metrics: EpochMetrics,
  initialDelayMs = 0,
): Promise<void> {
  if (initialDelayMs > 0) await sleep(initialDelayMs);
  const global3dIdx = opts.offset3d + workerIndex;
  const is12z = opts.zonePreset === "12z";
  // In 12z mode distribute across 101/102/103/100; keep Map 100 initial entries light and clear of south wolves & center pillar.
  const entryMapId = is12z ? ZONES_3D_12Z[(global3dIdx + 1) % ZONES_3D_12Z.length].mapId : 100;
  const account = `${opts.accountPrefix}_3d_${workerIndex}`;
  const password = "b1_soak_password";
  const session = await registerOrEnter(opts.host, opts.port, account, password, entryMapId, true);
  let seq = 1;
  let lastEpoch = 0;
  let currentMapId = session.entered.enterMap.mapId;
  let estX = session.entered.enterMap.x;
  let estZ = session.entered.enterMap.z;
  let yaw = currentMapId === 101 ? -Math.PI / 2 : Math.PI / 2;
  let phaseSeed = goldenFrac(global3dIdx, 0.7548776662);
  let hasPriorHandoff = false;
  let lastEdgeAxis: "x" | "z" = "x";
  let lastEdgeDir: -1 | 1 = 1;
  const base = { hasPositionSnapshot: false, positionX: 0, positionY: 0, positionZ: 0 };

  const drive3d = async (
    driveYaw: number,
    durationMs: number,
    intervalMs: number,
    waitStopCheck?: () => boolean,
  ): Promise<void> => {
    const endAt = Math.min(deadlineAt, Date.now() + durationMs);
    await session.map.navigateInput({ ...base, forward: 1, strafe: 0, yaw: driveYaw, sequence: seq++ }).catch(() => undefined);
    metrics.maxSequenceReached = Math.max(metrics.maxSequenceReached, seq);
    let lastAt = Date.now();
    while (Date.now() < endAt && !(waitStopCheck && waitStopCheck())) {
      const waitMs = Math.min(intervalMs, Math.max(20, endAt - Date.now()));
      await sleep(waitMs);
      const dtSec = Math.max(0, (Date.now() - lastAt) / 1_000);
      lastAt = Date.now();
      estX = Math.max(-22, Math.min(22, estX + Math.sin(driveYaw) * 10 * dtSec));
      estZ = Math.max(-22, Math.min(22, estZ + Math.cos(driveYaw) * 10 * dtSec));
      if (Date.now() < endAt && !(waitStopCheck && waitStopCheck())) {
        await session.map.navigateInput({ ...base, forward: 1, strafe: 0, yaw: driveYaw, sequence: seq++ }).catch(() => undefined);
        metrics.maxSequenceReached = Math.max(metrics.maxSequenceReached, seq);
      }
    }
    await session.map.navigateInput({ ...base, forward: 0, strafe: 0, yaw: driveYaw, sequence: seq++ }).catch(() => undefined);
    metrics.maxSequenceReached = Math.max(metrics.maxSequenceReached, seq);
  };

  try {
    // If initially placed at Map 100's cold spawn (-3, -18), steer cleanly East-North around pillar & wolves to (+10, +11).
    if (is12z && currentMapId === 100 && estZ < 0 && Date.now() + 4_000 < deadlineAt) {
      await drive3d(Math.atan2(14, 6), 1_300, Math.min(opts.inZoneMoveMs, 750));
      await drive3d(0, 2_200, Math.min(opts.inZoneMoveMs, 750));
    }

    while (Date.now() < deadlineAt) {
      if (is12z && opts.inZoneDwellMs > 0) {
        const curZone = ZONES_3D_BY_ID.get(currentMapId) ?? ZONES_3D_12Z[0];
        const safeZ = curZone.row === 0 ? 11.5 : -11.5;
        const baseDwell = opts.inZoneDwellMs * (0.6 + 0.8 * ((phaseSeed + (seq % 13) / 13) % 1));
        const dwellEndAt = Math.min(deadlineAt - 1_500, Date.now() + Math.round(baseDwell * (hasPriorHandoff ? 1 : 0.4 + 0.6 * phaseSeed)));

        let strayHandoff: G2C_SeamlessZoneHandoff | undefined;
        const offDwell = session.entered.gateSocket.on(ClientMessages.SeamlessZoneHandoff, (msg) => {
          strayHandoff = msg;
        });
        try {
          if (hasPriorHandoff && Date.now() < dwellEndAt && !strayHandoff) {
            const pullYaw = Math.atan2(
              lastEdgeAxis === "x" ? lastEdgeDir * 8 : 11.5 - estX,
              lastEdgeAxis === "z" ? lastEdgeDir * 8 : safeZ - estZ,
            );
            await drive3d(
              pullYaw,
              Math.min(900, Math.max(50, dwellEndAt - Date.now())),
              Math.min(opts.inZoneMoveMs, 750),
              () => Boolean(strayHandoff),
            );
          }

          // Bounded patrol strictly inside safe X=[5..14] and safe Z lane so stray border crossings never happen unnoticed.
          let patrolDir = estX > 9.5 ? -1 : 1;
          while (Date.now() + 300 < dwellEndAt && Date.now() < deadlineAt && !strayHandoff) {
            const walkMs = Math.min(800, Math.max(200, dwellEndAt - Date.now()));
            if (estX <= 5) patrolDir = 1;
            else if (estX >= 14) patrolDir = -1;
            await drive3d(
              patrolDir > 0 ? Math.PI / 2 : -Math.PI / 2,
              walkMs,
              Math.min(opts.inZoneMoveMs, 750),
              () => Boolean(strayHandoff),
            );
            patrolDir = -patrolDir;
            const pauseMs = Math.min(opts.patrolPauseMs, Math.max(0, dwellEndAt - Date.now()));
            if (pauseMs > 0 && !strayHandoff) await sleep(pauseMs);
          }
        } finally {
          offDwell();
        }
        if (strayHandoff) {
          await session.gate.mapSnapshotReady({
            unitId: session.entered.enterMap.unitId,
            expectedMapInstanceId: strayHandoff.mapInstanceId,
          }).catch(() => undefined);
          currentMapId = strayHandoff.mapId;
          estX = strayHandoff.x;
          estZ = strayHandoff.z;
          lastEpoch = Math.max(lastEpoch, strayHandoff.handoffEpoch);
          if (strayHandoff.movementSequence > seq) seq = strayHandoff.movementSequence + 1;
          metrics.handoffs3d += 1;
        }
        if (Date.now() >= deadlineAt) break;
      }

      let handoff: G2C_SeamlessZoneHandoff | undefined;
      const startedAt = Date.now();
      let crossAxis: "x" | "z" = "x";
      let crossDir: -1 | 1 = (currentMapId === 101 ? -1 : 1) as -1 | 1;
      let moveYaw = yaw;

      if (is12z) {
        const curZone = ZONES_3D_BY_ID.get(currentMapId) ?? ZONES_3D_12Z[0];
        const safeZ = curZone.row === 0 ? 11.5 : -11.5;
        phaseSeed = goldenFrac(Math.floor(phaseSeed * 1_000_000) + global3dIdx + 3, 0.6180339887);
        const edge = pickAdjacentEdge(ZONES_3D_12Z, currentMapId, 2, 2, phaseSeed);
        crossAxis = edge.axis;
        crossDir = edge.dir;

        // Protect alignment step too: if aligning crosses the edge early, accept it cleanly via offAlign.
        let alignHandoff: G2C_SeamlessZoneHandoff | undefined;
        const offAlign = session.entered.gateSocket.on(ClientMessages.SeamlessZoneHandoff, (msg) => {
          alignHandoff = msg;
        });
        try {
          if (edge.axis === "z") {
            if ((estX < 7.5 || estX > 15.5) && Date.now() + 2_000 < deadlineAt) {
              const alignDx = 11.5 - estX;
              const alignMs = Math.min(1_400, Math.max(200, Math.round((Math.abs(alignDx) / 10) * 1_000)));
              await drive3d(alignDx >= 0 ? Math.PI / 2 : -Math.PI / 2, alignMs, Math.min(opts.inZoneMoveMs, 750), () => Boolean(alignHandoff));
            }
            moveYaw = edge.dir > 0 ? 0 : Math.PI;
          } else {
            if (Math.abs(estZ - safeZ) > 3.5 && Date.now() + 2_000 < deadlineAt) {
              const alignDz = safeZ - estZ;
              const alignMs = Math.min(1_200, Math.max(200, Math.round((Math.abs(alignDz) / 10) * 1_000)));
              await drive3d(alignDz >= 0 ? 0 : Math.PI, alignMs, Math.min(opts.inZoneMoveMs, 750), () => Boolean(alignHandoff));
            }
            moveYaw = edge.dir > 0 ? Math.PI / 2 : -Math.PI / 2;
          }
        } finally {
          offAlign();
        }
        if (alignHandoff) {
          handoff = alignHandoff;
        }
      }

      if (!handoff) {
        const off = session.entered.gateSocket.on(ClientMessages.SeamlessZoneHandoff, (msg) => {
          handoff = msg;
        });
        try {
          await session.map.navigateInput({ ...base, forward: 1, strafe: 0, yaw: moveYaw, sequence: seq++ });
          const crossDeadline = Math.min(deadlineAt + 4_000, Date.now() + 18_000);
          let lastBeat = Date.now();
          while (!handoff && Date.now() < crossDeadline) {
            if (Date.now() - lastBeat >= opts.crossMoveMs) {
              lastBeat = Date.now();
              await session.map.navigateInput({ ...base, forward: 1, strafe: 0, yaw: moveYaw, sequence: seq++ }).catch(() => undefined);
            }
            await sleep(30);
          }
          await session.map.navigateInput({ ...base, forward: 0, strafe: 0, yaw: moveYaw, sequence: seq++ }).catch(() => undefined);
        } finally {
          off();
        }
      }

      if (!handoff) {
        if (Date.now() + 2_000 < deadlineAt) {
          metrics.invariantViolations.push(
            `worker3d#${global3dIdx}: 3D cross-border handoff stalled >18s from map ${currentMapId} (${crossAxis}${crossDir > 0 ? "+" : "-"})`,
          );
        }
        break;
      }
      hasPriorHandoff = true;
      lastEdgeAxis = crossAxis;
      lastEdgeDir = crossDir;
      metrics.handoffs3d += 1;
      metrics.seamTraverseMs.push(Date.now() - startedAt);
      metrics.maxSequenceReached = Math.max(metrics.maxSequenceReached, seq);

      if (handoff.handoffEpoch <= lastEpoch) {
        metrics.invariantViolations.push(
          `worker3d#${global3dIdx}: non-monotonic handoffEpoch ${handoff.handoffEpoch} <= ${lastEpoch}`,
        );
      }
      lastEpoch = handoff.handoffEpoch;

      const worldX = handoff.zoneOriginX + handoff.x;
      const worldZ = handoff.zoneOriginZ + handoff.z;
      if (is12z) {
        const dstZone = ZONES_3D_BY_ID.get(handoff.mapId);
        if (
          !dstZone ||
          worldX < dstZone.minWorldX - 10 ||
          worldX > dstZone.maxWorldX + 10 ||
          worldZ < dstZone.minWorldZ - 10 ||
          worldZ > dstZone.maxWorldZ + 10
        ) {
          metrics.invariantViolations.push(
            `worker3d#${global3dIdx}: 3D world discontinuity on handoff to map ${handoff.mapId}, world=(${worldX},${worldZ})`,
          );
        }
      } else if (worldX < 13 || worldX > 26) {
        metrics.invariantViolations.push(
          `worker3d#${global3dIdx}: 3D worldX discontinuity on handoff to map ${handoff.mapId}, worldX=${worldX}`,
        );
      }
      if (handoff.movementSequence > seq) seq = handoff.movementSequence + 1;

      const readyStartedAt = Date.now();
      await session.gate.mapSnapshotReady({
        unitId: session.entered.enterMap.unitId,
        expectedMapInstanceId: handoff.mapInstanceId,
      });
      metrics.snapshotReadyRttMs.push(Date.now() - readyStartedAt);
      currentMapId = handoff.mapId;
      estX = handoff.x;
      estZ = handoff.z;
      yaw = currentMapId === 101 ? -Math.PI / 2 : Math.PI / 2;
    }
    await session.gate.logoutCharacter({ characterId: session.characterId }).catch(() => undefined);
  } finally {
    session.close();
  }
}

async function runLegacyCoexistenceWorker(
  workerIndex: number,
  opts: WorkloadOptions,
  deadlineAt: number,
  metrics: EpochMetrics,
): Promise<void> {
  const account = `${opts.accountPrefix}_leg_${workerIndex}`;
  const password = "b1_soak_password";
  const session = await registerOrEnter(opts.host, opts.port, account, password, 1, false);
  let seq = 1;
  let unexpectedSeamless = false;
  const off = session.entered.gateSocket.on(ClientMessages.SeamlessZoneHandoff, () => {
    unexpectedSeamless = true;
  });
  try {
    let dir = 1;
    while (Date.now() < deadlineAt) {
      await session.map.move({ inputX: dir, inputZ: 0, sequence: seq++ });
      await sleep(400);
      if (seq % 12 === 0) dir = -dir;
      metrics.legacyCoexistenceCycles += 1;
    }
    await session.map.move({ inputX: 0, inputZ: 0, sequence: seq++ }).catch(() => undefined);
    if (unexpectedSeamless) {
      metrics.invariantViolations.push(`legacy#${workerIndex}: received unexpected G2C_SeamlessZoneHandoff`);
    }
    await session.gate.logoutCharacter({ characterId: session.characterId }).catch(() => undefined);
  } finally {
    off();
    session.close();
  }
}

function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * p)));
  return sorted[idx];
}

async function runScaleDownProbe(opts: WorkloadOptions): Promise<void> {
  const account = `${opts.accountPrefix}_observer`;
  const password = "b1_soak_password";
  const session = await registerOrEnter(opts.host, opts.port, account, password, 1, true);
  const violations: string[] = [];
  const maps: Array<{ mapConfigId: number; channels: number; players: number; reserved: number }> = [];
  const mapIds =
    opts.zonePreset === "12z"
      ? [1, 2, 11, 12, 13, 14, 15, 16, 100, 101, 102, 103]
      : [1, 2, 100, 101];
  try {
    for (const mapConfigId of mapIds) {
      const pub = await session.gate.listPublicMaps({ mapConfigId });
      const players = pub.channels.reduce((sum, ch) => sum + ch.playerCount, 0);
      const reserved = pub.channels.reduce((sum, ch) => sum + ch.reservedCount, 0);
      maps.push({ mapConfigId, channels: pub.channels.length, players, reserved });
      if (pub.channels.length !== 1) {
        violations.push(`scale-down probe map ${mapConfigId}: expected 1 channel after idle wave, got ${pub.channels.length}`);
      }
      if (reserved !== 0) {
        violations.push(`scale-down probe map ${mapConfigId}: leaked reservedCount=${reserved} after idle wave`);
      }
      if (mapConfigId !== 1 && players !== 0) {
        violations.push(`scale-down probe map ${mapConfigId}: expected 0 players after idle wave, got ${players}`);
      }
    }
    await session.gate.logoutCharacter({ characterId: session.characterId }).catch(() => undefined);
  } finally {
    session.close();
  }
  const report = { passed: violations.length === 0, maps, violations };
  console.log(`SOAK_SCALE_DOWN_JSON ${JSON.stringify(report)}`);
  if (!report.passed) {
    process.exitCode = 1;
  }
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.mode === "scale-down-probe") {
    await runScaleDownProbe(opts);
    return;
  }
  const startedAt = Date.now();
  const deadlineAt = startedAt + opts.durationSeconds * 1_000;
  const metrics: EpochMetrics = {
    epoch: opts.epoch,
    players: opts.players,
    durationMs: 0,
    handoffs2d: 0,
    handoffs3d: 0,
    seamTraverseMs: [],
    snapshotReadyRttMs: [],
    initialAoiMs: [],
    maxSequenceReached: 0,
    maxActiveShardsObserved: 0,
    unsyncGuardRejectionsVerified: 0,
    syncPartyShardChecksSucceeded: 0,
    itemUsesSucceeded: 0,
    midHandoffReconnectsSucceeded: 0,
    crossZoneReloginsSucceeded: 0,
    legacyCoexistenceCycles: 0,
    invariantViolations: [],
  };

  const legacyCount = opts.includeLegacy && opts.players >= 6 ? 1 : 0;
  const nav3dCount = Math.max(1, Math.floor((opts.players - legacyCount) / 3));
  const grid2dCount = Math.max(1, opts.players - legacyCount - nav3dCount);
  const effectiveStagger = opts.totalPlayers > 24 ? opts.staggerMs : 0;

  const tasks: Promise<void>[] = [];
  for (let i = 0; i < grid2dCount; i += 1) {
    tasks.push(run2DSeamlessWorker(i, opts, deadlineAt, metrics, (opts.globalOffset + i) * effectiveStagger));
  }
  for (let i = 0; i < nav3dCount; i += 1) {
    tasks.push(
      run3DSeamlessWorker(i, opts, deadlineAt, metrics, (opts.globalOffset + grid2dCount + i) * effectiveStagger),
    );
  }
  for (let i = 0; i < legacyCount; i += 1) {
    tasks.push(runLegacyCoexistenceWorker(i, opts, deadlineAt, metrics));
  }

  const settled = await Promise.allSettled(tasks);
  for (const item of settled) {
    if (item.status === "rejected") {
      metrics.invariantViolations.push(`worker_unhandled_error: ${item.reason instanceof Error ? item.reason.message : String(item.reason)}`);
    }
  }
  metrics.durationMs = Date.now() - startedAt;

  const output = {
    epoch: metrics.epoch,
    players: metrics.players,
    durationMs: metrics.durationMs,
    handoffs2d: metrics.handoffs2d,
    handoffs3d: metrics.handoffs3d,
    totalHandoffs: metrics.handoffs2d + metrics.handoffs3d,
    // 往返穿越耗时：从掉头起步到收到下一次跨界通知，包含走过防抖缓冲带的时间，不是切换耗时。
    // Round-trip traverse time from turning around until the next handoff push, including walking the hysteresis margin.
    seamTraverseP50Ms: percentile(metrics.seamTraverseMs, 0.5),
    seamTraverseP99Ms: percentile(metrics.seamTraverseMs, 0.99),
    // 客户端确认跨界后，mapSnapshotReady 往返耗时，即新地图恢复可交互所需时间。
    // mapSnapshotReady round trip after the client acknowledges a handoff: time until the new map is interactive.
    snapshotReadyRttP50Ms: percentile(metrics.snapshotReadyRttMs, 0.5),
    snapshotReadyRttP99Ms: percentile(metrics.snapshotReadyRttMs, 0.99),
    snapshotReadyRttMaxMs: metrics.snapshotReadyRttMs.reduce((max, value) => Math.max(max, value), 0),
    initialAoiP50Ms: percentile(metrics.initialAoiMs, 0.5),
    initialAoiP99Ms: percentile(metrics.initialAoiMs, 0.99),
    snapshotReadySamples: metrics.snapshotReadyRttMs.length,
    maxSequenceReached: metrics.maxSequenceReached,
    maxActiveShardsObserved: metrics.maxActiveShardsObserved,
    unsyncGuardRejectionsVerified: metrics.unsyncGuardRejectionsVerified,
    syncPartyShardChecksSucceeded: metrics.syncPartyShardChecksSucceeded,
    itemUsesSucceeded: metrics.itemUsesSucceeded,
    midHandoffReconnectsSucceeded: metrics.midHandoffReconnectsSucceeded,
    crossZoneReloginsSucceeded: metrics.crossZoneReloginsSucceeded,
    legacyCoexistenceCycles: metrics.legacyCoexistenceCycles,
    invariantViolationCount: metrics.invariantViolations.length,
    invariantViolations: metrics.invariantViolations.slice(0, 20),
  };
  console.log(`SOAK_EPOCH_JSON ${JSON.stringify(output)}`);
  if (output.invariantViolationCount > 0 || output.totalHandoffs === 0) {
    process.exitCode = 1;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

void main();
