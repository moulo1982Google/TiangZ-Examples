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
  host: string;
  port: number;
  players: number;
  durationSeconds: number;
  epoch: number;
  accountPrefix: string;
  enableReloginPersistenceCheck: boolean;
  includeLegacy: boolean;
  staggerMs: number;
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
  return {
    mode: modeRaw,
    host: map.get("--host") ?? "127.0.0.1",
    port: Number(map.get("--port") ?? 7000),
    players: Math.max(2, Number(map.get("--players") ?? 6)),
    durationSeconds: Math.max(5, Number(map.get("--duration") ?? 20)),
    epoch: Number(map.get("--epoch") ?? 1),
    accountPrefix: map.get("--account-prefix") ?? "b1soak",
    enableReloginPersistenceCheck: map.get("--relogin-check") !== "false",
    includeLegacy: map.get("--include-legacy") !== "false",
    staggerMs: Math.max(0, Math.min(300, Math.floor(Number(map.get("--stagger-ms") ?? 120)))),
  };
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
  const account = `${opts.accountPrefix}_2d_${workerIndex}`;
  const password = "b1_soak_password";
  let session = await registerOrEnter(opts.host, opts.port, account, password, 1, true);
  let seq = 1;
  let lastEpoch = 0;
  let currentMapId = session.entered.enterMap.mapId;
  let direction = currentMapId === 2 ? -1 : 1;

  try {
    while (Date.now() < deadlineAt) {
      let handoff: G2C_SeamlessZoneHandoff | undefined;
      const startedMoveAt = Date.now();
      const off = session.entered.gateSocket.on(ClientMessages.SeamlessZoneHandoff, (msg) => {
        handoff = msg;
      });
      try {
        await session.map.move({ inputX: direction, inputZ: 0, sequence: seq++ });
        metrics.maxSequenceReached = Math.max(metrics.maxSequenceReached, seq);
        const crossDeadline = Math.min(deadlineAt + 4_000, Date.now() + 14_000);
        let lastBeat = Date.now();
        while (!handoff && Date.now() < crossDeadline) {
          if (Date.now() - lastBeat >= 350) {
            lastBeat = Date.now();
            await session.map.move({ inputX: direction, inputZ: 0, sequence: seq++ }).catch(() => undefined);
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
            `worker2d#${workerIndex}: cross-border handoff stalled >14s from map ${currentMapId}`,
          );
        }
        break;
      }
      metrics.handoffs2d += 1;
      metrics.seamTraverseMs.push(Date.now() - startedMoveAt);

      // Invariant 1: strictly monotonic handoffEpoch
      if (handoff.handoffEpoch <= lastEpoch) {
        metrics.invariantViolations.push(
          `worker2d#${workerIndex}: non-monotonic handoffEpoch ${handoff.handoffEpoch} <= ${lastEpoch}`,
        );
      }
      lastEpoch = handoff.handoffEpoch;

      // Invariant 2: world coordinate continuity across seam (worldX=52)
      const worldX = handoff.zoneOriginX + handoff.x;
      if (worldX < 32 || worldX > 72) {
        metrics.invariantViolations.push(
          `worker2d#${workerIndex}: snapback/discontinuity detected on handoff to map ${handoff.mapId}, worldX=${worldX}`,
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
          metrics.invariantViolations.push(`worker2d#${workerIndex}: attackMonster unexpectedly succeeded before SnapshotReady`);
        } catch (error) {
          if (error instanceof RpcError && error.code === SYSTEM_ACTOR_TRANSFERRING_ERROR) {
            metrics.unsyncGuardRejectionsVerified += 1;
          } else {
            const actual = error instanceof RpcError ? `RpcError(${error.code})` : String(error);
            metrics.invariantViolations.push(
              `worker2d#${workerIndex}: expected ActorTransferring(1014) before SnapshotReady, got ${actual}`,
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
        metrics.invariantViolations.push(`worker2d#${workerIndex}: seamless initial AOI delta contained self unit`);
      }

      currentMapId = handoff.mapId;
      direction = currentMapId === 2 ? -1 : 1;

      // Observe active shard count
      try {
        const pub = await session.gate.listPublicMaps({ mapConfigId: currentMapId });
        metrics.maxActiveShardsObserved = Math.max(metrics.maxActiveShardsObserved, pub.channels.length);
      } catch (error) {
        if (!(error instanceof RpcError) || error.code !== PUBLIC_MAP_UNAVAILABLE_ERROR) {
          throw error;
        }
      }

      // Exercise C2G_SyncPartyShard in-place shard sync path once per epoch
      if (workerIndex === 0 && metrics.syncPartyShardChecksSucceeded === 0) {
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
      if (workerIndex === 0 && session.entered.enterMap.items.length > 0 && metrics.itemUsesSucceeded === 0) {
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
      if (workerIndex === 1 && metrics.midHandoffReconnectsSucceeded === 0 && Date.now() + 3_000 < deadlineAt) {
        const charId = session.characterId;
        session.close();
        await sleep(120);
        session = await registerOrEnter(opts.host, opts.port, account, password, 1, true, charId);
        seq = 1;
        lastEpoch = 0;
        currentMapId = session.entered.enterMap.mapId;
        direction = currentMapId === 2 ? -1 : 1;
        metrics.midHandoffReconnectsSucceeded += 1;
      }

      // Invariant 7: cross-zone logout in Zone 2 and re-login passing default mapId=1
      if (
        opts.enableReloginPersistenceCheck &&
        workerIndex === 0 &&
        currentMapId === 2 &&
        metrics.crossZoneReloginsSucceeded === 0 &&
        Date.now() + 3_000 < deadlineAt
      ) {
        const savedWorldX = worldX;
        const charId = session.characterId;
        await session.gate.logoutCharacter({ characterId: charId });
        session.close();
        session = await registerOrEnter(opts.host, opts.port, account, password, 1, true, charId);
        if (session.entered.enterMap.mapId !== 2) {
          metrics.invariantViolations.push(
            `worker2d#0: cross-zone relogin expected mapId=2, got ${session.entered.enterMap.mapId}`,
          );
        } else {
          const recWorldX = (session.entered.enterMap.zoneOriginX ?? 0) + session.entered.enterMap.x;
          if (Math.abs(recWorldX - savedWorldX) > 4) {
            metrics.invariantViolations.push(
              `worker2d#0: cross-zone relogin worldX=${recWorldX} drifted from saved=${savedWorldX}`,
            );
          } else {
            metrics.crossZoneReloginsSucceeded += 1;
          }
        }
        seq = 1;
        lastEpoch = 0;
        currentMapId = session.entered.enterMap.mapId;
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
  const account = `${opts.accountPrefix}_3d_${workerIndex}`;
  const password = "b1_soak_password";
  const session = await registerOrEnter(opts.host, opts.port, account, password, 100, true);
  let seq = 1;
  let lastEpoch = 0;
  let currentMapId = session.entered.enterMap.mapId;
  let yaw = currentMapId === 101 ? -Math.PI / 2 : Math.PI / 2;
  const base = { hasPositionSnapshot: false, positionX: 0, positionY: 0, positionZ: 0 };

  try {
    while (Date.now() < deadlineAt) {
      let handoff: G2C_SeamlessZoneHandoff | undefined;
      const startedAt = Date.now();
      const off = session.entered.gateSocket.on(ClientMessages.SeamlessZoneHandoff, (msg) => {
        handoff = msg;
      });
      try {
        await session.map.navigateInput({ ...base, forward: 1, strafe: 0, yaw, sequence: seq++ });
        const crossDeadline = Math.min(deadlineAt + 4_000, Date.now() + 14_000);
        let lastBeat = Date.now();
        while (!handoff && Date.now() < crossDeadline) {
          if (Date.now() - lastBeat >= 350) {
            lastBeat = Date.now();
            await session.map.navigateInput({ ...base, forward: 1, strafe: 0, yaw, sequence: seq++ }).catch(() => undefined);
          }
          await sleep(30);
        }
        await session.map.navigateInput({ ...base, forward: 0, strafe: 0, yaw, sequence: seq++ }).catch(() => undefined);
      } finally {
        off();
      }

      if (!handoff) {
        if (Date.now() + 2_000 < deadlineAt) {
          metrics.invariantViolations.push(
            `worker3d#${workerIndex}: 3D cross-border handoff stalled >14s from map ${currentMapId}`,
          );
        }
        break;
      }
      metrics.handoffs3d += 1;
      metrics.seamTraverseMs.push(Date.now() - startedAt);
      metrics.maxSequenceReached = Math.max(metrics.maxSequenceReached, seq);

      if (handoff.handoffEpoch <= lastEpoch) {
        metrics.invariantViolations.push(
          `worker3d#${workerIndex}: non-monotonic handoffEpoch ${handoff.handoffEpoch} <= ${lastEpoch}`,
        );
      }
      lastEpoch = handoff.handoffEpoch;

      const worldX = handoff.zoneOriginX + handoff.x;
      if (worldX < 13 || worldX > 26) {
        metrics.invariantViolations.push(
          `worker3d#${workerIndex}: 3D worldX discontinuity on handoff to map ${handoff.mapId}, worldX=${worldX}`,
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
  try {
    for (const mapConfigId of [1, 2, 100, 101]) {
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
  const effectiveStagger = opts.players > 24 ? opts.staggerMs : 0;

  const tasks: Promise<void>[] = [];
  for (let i = 0; i < grid2dCount; i += 1) {
    tasks.push(run2DSeamlessWorker(i, opts, deadlineAt, metrics, (i % 64) * effectiveStagger));
  }
  for (let i = 0; i < nav3dCount; i += 1) {
    tasks.push(run3DSeamlessWorker(i, opts, deadlineAt, metrics, ((grid2dCount + i) % 64) * effectiveStagger));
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
