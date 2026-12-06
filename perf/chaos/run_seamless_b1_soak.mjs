import { mkdtemp, mkdir, readFile, readdir, stat, writeFile, appendFile, cp } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { createServer } from "node:net";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import path from "node:path";
import os from "node:os";
import { build } from "esbuild";

const CONFIRM_TOKEN = "run-isolated-seamless-b1-soak";
const examples = path.resolve(import.meta.dirname, "../..");
const options = parseOptions(process.argv.slice(2));

const plan = {
  suite: "seamless-world-b1-soak",
  mode: options.mode,
  profile: options.profile,
  topology: options.topology,
  zonePreset: options.zonePreset,
  players: options.players,
  totalSeconds: options.seconds,
  epochSeconds: options.epochSeconds,
  scaleDownEvery: options.scaleDownEvery,
  bootSettleMs: options.bootSettleMs,
  inZoneDwellMs: options.inZoneDwellMs,
  inZoneMoveMs: options.inZoneMoveMs,
  crossMoveMs: options.crossMoveMs,
  shardSoftCap: options.shardSoftCap ?? null,
  shardHardCap: options.shardHardCap ?? null,
  injectFaults: options.injectFaults,
  gates: {
    maxRssSlopeMbPerHour: options.maxRssSlopeMbPerHour,
    maxFdGrowthPostWarmup: options.maxFdGrowthPostWarmup,
    maxLogsMb: options.maxLogsMb,
  },
  dbProxyEndpoint: options.dbProxyEndpoint ?? null,
  worlds:
    options.zonePreset === "12z"
      ? [
          "World 1 (Grid2D 2x4, 8 Zones: Maps 1,2,11..16, step=104m, seams X=52/156/260 Z=52)",
          "World 2 (NavMesh3D 2x2, 4 Zones: Maps 100..103, step=38m, seams X=19 Z=19)",
        ]
      : [
          "World 1 (Grid2D): Map 1 [origin (0,0)] <-> Map 2 [origin (104,0)], seam worldX=52",
          "World 2 (NavMesh3D): Map 100 [origin (0,0)] <-> Map 101 [origin (38,0)], seam worldX=19",
        ],
  invariantsChecked: [
    "handoff_epoch_monotonic",
    "world_coord_continuity_no_snapback",
    "movement_sequence_monotonicity",
    "dynamic_shard_split_and_directory_health",
    "unsynchronized_local_entity_rpc_rejection_guard",
    "mid_handoff_disconnect_and_reconnect_recovery",
    "cross_zone_logout_and_relogin_coordinate_recovery",
    "legacy_client_coexistence",
    "server_rss_theil_sen_trend_and_clean_shutdown",
  ],
};

if (options.mode === "plan") {
  console.log(JSON.stringify(plan, null, 2));
  process.exit(0);
}

if (options.mode === "run" && options.confirm !== CONFIRM_TOKEN) {
  throw new Error(`Refusing long-haul execution without --confirm ${CONFIRM_TOKEN} (or use --plan / --smoke)`);
}

const packageRoot = path.join(examples, "packages/mmorpg");
const engine = path.resolve(process.env.TIANGZ_ENGINE_ROOT ?? path.join(examples, "../TiangZ"));
const { loadGameModuleCatalog } = await import(pathToFileURL(path.join(engine, "tools/game_module_catalog.mjs")));
const { moduleNativeFingerprint } = await import(pathToFileURL(path.join(engine, "tools/module_native.mjs")));
const catalog = await loadGameModuleCatalog({ projectRoot: engine, modulesDirectory: path.join(packageRoot, "modules") });
const builtRoot = path.join(engine, "temp/module-native-build", catalog.graphHash);
const manifest = JSON.parse(await readFile(path.join(builtRoot, `${options.profile}.manifest.json`), "utf8"));
const binary = path.resolve(
  builtRoot,
  manifest.binaryPath ?? path.join("bin", options.profile, process.platform === "win32" ? "TiangZ.exe" : "TiangZ"),
);
if (!binary.startsWith(builtRoot + path.sep)) throw new Error("Native binary escapes build directory");
if (
  manifest.nativeModuleHash !== (await moduleNativeFingerprint(catalog)) ||
  manifest.binaryHash !== createHash("sha256").update(await readFile(binary)).digest("hex")
) {
  throw new Error(`Native ${options.profile} build is stale; rebuild before starting soak`);
}

const runDir = options.runDir
  ? path.resolve(options.runDir)
  : await mkdtemp(path.join(os.tmpdir(), "tiangz-b1-soak-"));
await mkdir(path.join(runDir, "configs"), { recursive: true });
await mkdir(path.join(runDir, "logs"), { recursive: true });
await cp(path.join(packageRoot, "dist"), path.join(runDir, "dist"), {
  recursive: true,
  filter: (src) => !src.includes(`${path.sep}coverage`),
});
await cp(path.join(packageRoot, "navigation"), path.join(runDir, "navigation"), { recursive: true });

const baseConfig = JSON.parse(await readFile(path.join(packageRoot, "configs/local/seamless-world.json"), "utf8"));
const dataPackSources = [];
for (const src of baseConfig.process.dataPacks?.sources ?? []) {
  const resolved = path.resolve(packageRoot, "configs/local", src);
  if (
    (options.zonePreset === "12z" || options.shardSoftCap || options.shardHardCap) &&
    resolved.includes(`world-topology${path.sep}runtime.pack.json`)
  ) {
    const pack = JSON.parse(await readFile(resolved, "utf8"));
    if (options.zonePreset === "12z") {
      pack.payload = buildTwelveZoneTopologyPayload(options.shardSoftCap, options.shardHardCap);
      pack.source = "perf/chaos/run_seamless_b1_soak.mjs#12z";
    } else if (Array.isArray(pack.payload?.publicMapPolicies)) {
      pack.payload.publicMapPolicies = pack.payload.publicMapPolicies.map((policy) => {
        const maxPlayers = options.shardHardCap ?? policy.maxPlayers;
        const softMaxPlayers = Math.min(maxPlayers, options.shardSoftCap ?? policy.softMaxPlayers ?? maxPlayers);
        return { ...policy, softMaxPlayers, maxPlayers };
      });
    }
    pack.contentHash = createHash("sha256").update(JSON.stringify(pack.payload)).digest("hex");
    const overrideDir = path.join(runDir, "configs/world-topology");
    await mkdir(overrideDir, { recursive: true });
    const overridePath = path.join(overrideDir, "runtime.pack.json");
    await writeFile(overridePath, `${JSON.stringify(pack, null, 2)}\n`, "utf8");
    dataPackSources.push(overridePath);
  } else {
    dataPackSources.push(resolved);
  }
}

await build({
  entryPoints: [path.join(examples, "perf/chaos/seamless_b1_soak_workload.ts")],
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node24",
  outfile: path.join(runDir, "workload.cjs"),
});

const eventsPath = path.join(runDir, "events.jsonl");
const resourcesPath = path.join(runDir, "resources.jsonl");
const metricsPath = path.join(runDir, "metrics.jsonl");
const smapsPath = path.join(runDir, "smaps.jsonl");
const stopMarkerPath = path.join(runDir, "STOP");

async function logEvent(event) {
  await appendFile(eventsPath, `${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`, "utf8");
}

const sceneDefs = [];
for (const scene of baseConfig.scenes) {
  sceneDefs.push({
    ...scene,
    port: await freePort(),
    healthPort: await freePort(),
  });
}
const loginMgrPort = sceneDefs.find((s) => s.name === "login_mgr").port;

/** @type {Map<string, { name: string, child: import("node:child_process").ChildProcess, healthPort: number, startupPath: string, logs: string, exited: boolean, exitCode: number | null, intentionalKill: boolean }>} */
const processes = new Map();

async function spawnServerProcess(name, startupPath, healthPort) {
  const entry = {
    name,
    child: null,
    healthPort,
    startupPath,
    logs: "",
    exited: false,
    exitCode: null,
    intentionalKill: false,
  };
  const child = spawn(binary, [`--runtime-root=${runDir}`, startupPath], {
    cwd: runDir,
    windowsHide: true,
    env: { ...process.env, TIANGZ_WATCHER_CONTROL: "stdin", MIMALLOC_SHOW_STATS: "1" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  entry.child = child;
  const appendLog = (chunk) => {
    entry.logs = (entry.logs + chunk.toString("utf8")).slice(-256 * 1024);
  };
  child.stdout.on("data", appendLog);
  child.stderr.on("data", appendLog);
  child.once("exit", (code) => {
    entry.exited = true;
    entry.exitCode = code;
  });
  processes.set(name, entry);
  return entry;
}

async function waitAllReady(timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  for (const proc of processes.values()) {
    while (true) {
      if (proc.exited || Date.now() > deadline) {
        throw new Error(`Process ${proc.name} failed readiness:\n${tailLines(proc.logs, 20)}`);
      }
      try {
        const res = await fetch(`http://127.0.0.1:${proc.healthPort}/ready`, { signal: AbortSignal.timeout(500) });
        if (res.ok) break;
      } catch {}
      await sleep(100);
    }
  }
}

if (options.topology === "single-process") {
  const healthPort = await freePort();
  const cfg = structuredClone(baseConfig);
  cfg.process.name = "b1_soak_all";
  cfg.process.identity.workerId = 95;
  cfg.process.dataPacks = { sources: dataPackSources };
  cfg.process.logging = {
    level: "info",
    filter: "info,tiangz::metrics=warn,tiangz::latency=warn",
    format: "json",
    console: true,
    file: { enabled: true, directory: path.join(runDir, "logs"), rotation: "daily" },
  };
  delete cfg.process.debug;
  cfg.process.observability = { health: { ip: "127.0.0.1", port: healthPort } };
  if (options.dbProxyEndpoint) {
    cfg.process.persistence = {
      dbProxy: {
        endpoint: options.dbProxyEndpoint,
        clientPoolSize: 2,
        connectTimeoutMs: 5_000,
        requestTimeoutMs: 5_000,
        maxFrameBytes: 8_388_608,
      },
    };
  }
  cfg.scenes = sceneDefs.map(({ healthPort: _hp, ...rest }) => rest);
  const startupPath = path.join(runDir, "configs/all.json");
  await writeFile(startupPath, `${JSON.stringify(cfg, null, 2)}\n`, "utf8");
  await spawnServerProcess("all", startupPath, healthPort);
} else {
  const knownScenes = sceneDefs.map((s) => {
    const isOuter = ["LoginMgr", "Login", "Gate"].includes(s.sceneType);
    return {
      name: s.name,
      sceneType: s.sceneType,
      innerIp: "127.0.0.1",
      ...(isOuter ? { outerIp: "127.0.0.1", outerPort: s.port } : {}),
      port: s.port,
      protocol: isOuter ? "auto" : "tcp",
      audience: isOuter ? "mixed" : "inner",
    };
  });
  const knownPath = path.join(runDir, "configs/known-scenes.json");
  await writeFile(knownPath, `${JSON.stringify({ knownScenes }, null, 2)}\n`, "utf8");

  for (let idx = 0; idx < sceneDefs.length; idx += 1) {
    const s = sceneDefs[idx];
    const isOuter = ["LoginMgr", "Login", "Gate"].includes(s.sceneType);
    const cfg = {
      process: {
        name: `b1_soak_${s.name}`,
        dataPacks: { sources: dataPackSources },
        identity: { originServerId: 1, workerId: 10 + idx },
        logging: {
          level: "info",
          filter: "info,tiangz::metrics=warn,tiangz::latency=warn",
          format: "json",
          console: true,
          file: { enabled: true, directory: path.join(runDir, "logs", s.name), rotation: "daily" },
        },
        game: { fixedUpdateMs: 50, maxCatchUpSteps: 2 },
        ...(options.dbProxyEndpoint
          ? {
              persistence: {
                dbProxy: {
                  endpoint: options.dbProxyEndpoint,
                  clientPoolSize: 2,
                  connectTimeoutMs: 5_000,
                  requestTimeoutMs: 5_000,
                  maxFrameBytes: 8_388_608,
                },
              },
            }
          : {}),
        observability: { health: { ip: "127.0.0.1", port: s.healthPort } },
      },
      scenes: [
        {
          name: s.name,
          sceneType: s.sceneType,
          innerIp: "127.0.0.1",
          bindIp: "127.0.0.1",
          ...(isOuter ? { outerIp: "127.0.0.1", outerPort: s.port } : {}),
          port: s.port,
          protocol: isOuter ? "auto" : "tcp",
          audience: isOuter ? "mixed" : "inner",
        },
      ],
      knownSceneFiles: ["known-scenes.json"],
    };
    const startupPath = path.join(runDir, `configs/${s.name}.json`);
    await writeFile(startupPath, `${JSON.stringify(cfg, null, 2)}\n`, "utf8");
    await spawnServerProcess(s.name, startupPath, s.healthPort);
  }
}

const startedAt = Date.now();
const deadlineAt = startedAt + options.seconds * 1_000;
await writeFile(
  path.join(runDir, "manifest.json"),
  `${JSON.stringify({ ...plan, runDir, startedAt: new Date(startedAt).toISOString(), binary }, null, 2)}\n`,
  "utf8",
);

let stopping = false;
/** @type {Set<import("node:child_process").ChildProcess>} */
const activeWorkers = new Set();
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.once(sig, () => {
    stopping = true;
    for (const worker of activeWorkers) worker.kill("SIGTERM");
  });
}

const rssSamples = [];
async function sampleResources() {
  let totalRssBytes = 0;
  let totalOpenFds = 0;
  for (const proc of processes.values()) {
    if (!proc.child?.pid || proc.exited) continue;
    totalRssBytes += await readProcessRssBytes(proc);
    totalOpenFds += await readProcessOpenFdCount(proc.child.pid);
  }
  const logsBytes = await readDirectorySizeBytes(path.join(runDir, "logs"));
  const sample = {
    atMs: Date.now(),
    totalRssBytes,
    totalOpenFds,
    logsBytes,
    liveProcesses: [...processes.values()].filter((p) => !p.exited).length,
  };
  rssSamples.push(sample);
  await appendFile(resourcesPath, `${JSON.stringify(sample)}\n`, "utf8");
  return sample;
}

// 按固定间隔抓取引擎 /metrics 与 Linux /proc/<pid>/smaps：区分 V8 JS 堆、V8 代码区、匿名 rw 原生区（mimalloc/Rust）、[heap] 与线程栈。
// Scrape /metrics and /proc/<pid>/smaps periodically: separate V8 JS heap, V8 JIT/ro, anon rw (mimalloc/Rust), [heap], and stacks.
const metricSamples = [];
const smapsSamples = [];
let metricsSamplerTimer = null;
let metricsSamplerBusy = false;
async function sampleProcessMetrics() {
  if (metricsSamplerBusy) return;
  metricsSamplerBusy = true;
  try {
    let rssBytes = 0;
    let heapUsedBytes = 0;
    let heapTotalBytes = 0;
    let gcCount = 0;
    let gcMs = 0;
    let cpuPercent = 0;
    let rustQueueMaxDepth = 0;
    let actorMailboxMaxDepth = 0;
    let scraped = 0;
    for (const proc of processes.values()) {
      if (proc.exited) continue;
      try {
        const res = await fetch(`http://127.0.0.1:${proc.healthPort}/metrics`, { signal: AbortSignal.timeout(2_000) });
        if (!res.ok) continue;
        const values = parsePrometheusGauges(await res.text());
        // 引擎首个资源快照生成前 /metrics 返回全 0，跳过避免把窗口最低点拉到 0。
        // Before the engine's first resource snapshot, /metrics reports zeros; skip so window floors are not dragged to 0.
        if (!(values.tiangz_process_v8_heap_used_bytes > 0) || !(values.tiangz_process_rss_bytes > 0)) continue;
        rssBytes += values.tiangz_process_rss_bytes ?? 0;
        heapUsedBytes += values.tiangz_process_v8_heap_used_bytes ?? 0;
        heapTotalBytes += values.tiangz_process_v8_heap_total_bytes ?? 0;
        gcCount += values.tiangz_process_v8_gc_count_total ?? 0;
        gcMs += values.tiangz_process_v8_gc_ms_total ?? 0;
        cpuPercent += values.tiangz_process_cpu_percent ?? 0;
        rustQueueMaxDepth = Math.max(rustQueueMaxDepth, values.tiangz_process_rust_queue_max_depth ?? 0);
        actorMailboxMaxDepth = Math.max(actorMailboxMaxDepth, values.tiangz_process_actor_mailbox_max_queued_depth ?? 0);
        scraped += 1;
      } catch {
        // 单次抓取失败不影响压测；缺失点在汇总里体现为样本数少。 / A failed scrape only reduces sample count.
      }
    }
    if (scraped === 0) return;
    const nowMs = Date.now();
    const sample = {
      atMs: nowMs,
      scraped,
      rssBytes,
      heapUsedBytes,
      heapTotalBytes,
      gcCount,
      gcMs,
      cpuPercent: Math.round(cpuPercent * 100) / 100,
      rustQueueMaxDepth,
      actorMailboxMaxDepth,
    };
    metricSamples.push(sample);
    await appendFile(metricsPath, `${JSON.stringify(sample)}\n`, "utf8");

    if (process.platform === "linux") {
      const smaps = await sampleClusterSmaps(heapTotalBytes, nowMs);
      if (smaps) {
        smapsSamples.push(smaps);
        await appendFile(smapsPath, `${JSON.stringify(smaps)}\n`, "utf8");
      }
    }
  } finally {
    metricsSamplerBusy = false;
  }
}

async function sampleClusterSmaps(v8HeapTotalBytes, atMs) {
  const totals = {
    atMs,
    processes: 0,
    totalRssBytes: 0,
    heapBytes: 0,
    stackBytes: 0,
    anonRwBytes: 0,
    nativeAnonEstBytes: 0,
    anonOtherBytes: 0,
    fileBackedBytes: 0,
    otherBytes: 0,
    anonRwRegions: 0,
    topAnonRwRegions: [],
  };
  const allAnonRwRegions = [];
  for (const proc of processes.values()) {
    if (!proc.child?.pid || proc.exited) continue;
    try {
      const raw = await readFile(`/proc/${proc.child.pid}/smaps`, "utf8");
      const parsed = parseLinuxSmaps(raw);
      totals.processes += 1;
      totals.totalRssBytes += parsed.totalRssBytes;
      totals.heapBytes += parsed.heapBytes;
      totals.stackBytes += parsed.stackBytes;
      totals.anonRwBytes += parsed.anonRwBytes;
      totals.anonOtherBytes += parsed.anonOtherBytes;
      totals.fileBackedBytes += parsed.fileBackedBytes;
      totals.otherBytes += parsed.otherBytes;
      totals.anonRwRegions += parsed.anonRwRegions;
      allAnonRwRegions.push(...parsed.topAnonRwRegions);
    } catch {
      // ignore exited pid race
    }
  }
  if (totals.processes === 0) return null;
  totals.nativeAnonEstBytes = Math.max(0, totals.anonRwBytes - v8HeapTotalBytes);
  totals.topAnonRwRegions = allAnonRwRegions
    .sort((a, b) => b.rssBytes - a.rssBytes)
    .slice(0, 6)
    .map((r) => ({ sizeMb: roundMb(r.sizeBytes), rssMb: roundMb(r.rssBytes), anonMb: roundMb(r.anonBytes) }));
  return totals;
}

const epochReadyP50s = [];
const epochReadyP99s = [];
let readyMaxMs = 0;
let epochsCompleted = 0;
let epochsFailed = 0;
let consecutiveEpochFailures = 0;
let totalHandoffs = 0;
let totalHandoffs2d = 0;
let totalHandoffs3d = 0;
let scaleDownChecksPassed = 0;
let scaleDownChecksFailed = 0;
let faultInjections = 0;
const violations = [];
let fatalError = null;

try {
  await waitAllReady();
  await logEvent({ type: "cluster_ready", processCount: processes.size, loginMgrPort });
  if (options.bootSettleMs > 0) {
    // Allow MapManager's 15s startup publicRecoveryReadyAt window to clear before spawning staggered players.
    await sleep(options.bootSettleMs);
    await logEvent({ type: "cluster_boot_settled", settledMs: options.bootSettleMs });
  }
  await sampleResources();
  await sampleProcessMetrics();
  metricsSamplerTimer = setInterval(() => {
    void sampleProcessMetrics();
  }, options.metricsIntervalSeconds * 1_000);

  while (!stopping && !existsSync(stopMarkerPath) && Date.now() < deadlineAt) {
    const remainingSec = Math.max(5, Math.floor((deadlineAt - Date.now()) / 1_000));
    if (options.seconds >= 60 && epochsCompleted + epochsFailed >= 1 && remainingSec < Math.min(options.epochSeconds, 35)) {
      break;
    }
    const epochDuration = Math.min(options.epochSeconds, remainingSec);
    const epochNo = epochsCompleted + epochsFailed + 1;
    const reloginCheck = options.topology === "single-process" || Boolean(options.dbProxyEndpoint);

    await logEvent({ type: "epoch_started", epoch: epochNo, durationSeconds: epochDuration });
    const workerGroups = buildWorkerPlayerGroups(options.players, 64);
    let workerAbortedByStop = false;
    const stopPollTimer = setInterval(() => {
      if ((stopping || existsSync(stopMarkerPath)) && !workerAbortedByStop) {
        stopping = true;
        workerAbortedByStop = true;
        for (const worker of activeWorkers) worker.kill("SIGTERM");
      }
    }, 500);

    let globalOffset = 0;
    let offset2d = 0;
    let offset3d = 0;
    const shardSpecs = workerGroups.map((groupPlayers, shardIdx) => {
      const includeLegacy = shardIdx === 0 && groupPlayers >= 6;
      const legacyCount = includeLegacy ? 1 : 0;
      const nav3dCount = Math.max(1, Math.floor((groupPlayers - legacyCount) / 3));
      const grid2dCount = Math.max(1, groupPlayers - legacyCount - nav3dCount);
      const spec = { groupPlayers, shardIdx, includeLegacy, globalOffset, offset2d, offset3d };
      globalOffset += groupPlayers;
      offset2d += grid2dCount;
      offset3d += nav3dCount;
      return spec;
    });

    const shardResults = await Promise.all(
      shardSpecs.map((spec) => {
        const accountPrefix =
          workerGroups.length === 1 ? `b1s_${startedAt.toString(36)}` : `b1s_${startedAt.toString(36)}_w${spec.shardIdx}`;
        const workloadArgs = [
          path.join(runDir, "workload.cjs"),
          "--host", "127.0.0.1",
          "--port", String(loginMgrPort),
          "--zone-preset", options.zonePreset,
          "--players", String(spec.groupPlayers),
          "--total-players", String(options.players),
          "--offset-2d", String(spec.offset2d),
          "--offset-3d", String(spec.offset3d),
          "--global-offset", String(spec.globalOffset),
          "--in-zone-dwell-ms", String(options.inZoneDwellMs),
          "--in-zone-move-ms", String(options.inZoneMoveMs),
          "--cross-move-ms", String(options.crossMoveMs),
          "--patrol-pause-ms", String(options.patrolPauseMs),
          "--duration", String(epochDuration),
          "--epoch", String(epochNo),
          "--account-prefix", accountPrefix,
          "--include-legacy", String(spec.includeLegacy),
          "--relogin-check", String(reloginCheck && spec.shardIdx === 0),
        ];
        return new Promise((resolve) => {
          let stdout = "";
          let stderr = "";
          const worker = spawn(process.execPath, workloadArgs, {
            cwd: runDir,
            windowsHide: true,
            stdio: ["ignore", "pipe", "pipe"],
          });
          activeWorkers.add(worker);
          worker.stdout.on("data", (c) => { stdout = (stdout + c.toString("utf8")).slice(-64 * 1024); });
          worker.stderr.on("data", (c) => { stderr = (stderr + c.toString("utf8")).slice(-64 * 1024); });
          const hardTimer = setTimeout(() => worker.kill("SIGTERM"), (epochDuration + 60) * 1_000);
          worker.once("exit", (code) => {
            activeWorkers.delete(worker);
            clearTimeout(hardTimer);
            const jsonLine = stdout.split(/\r?\n/).findLast((l) => l.startsWith("SOAK_EPOCH_JSON "));
            const parsed = jsonLine ? JSON.parse(jsonLine.slice("SOAK_EPOCH_JSON ".length)) : null;
            resolve({ code: code ?? 1, parsed, stdout, stderr, shardIdx: spec.shardIdx });
          });
          worker.once("error", (err) => {
            activeWorkers.delete(worker);
            clearTimeout(hardTimer);
            resolve({ code: 1, parsed: null, stdout, stderr: err.message, shardIdx: spec.shardIdx });
          });
        });
      }),
    ).finally(() => {
      clearInterval(stopPollTimer);
    });

    await sampleResources();
    if (workerAbortedByStop || stopping) {
      await logEvent({ type: "epoch_aborted_by_stop_request", epoch: epochNo });
      break;
    }
    const parsed = aggregateEpochShardResults(epochNo, options.players, shardResults);
    const allZeroExit = shardResults.every((r) => r.code === 0 && r.parsed);

    if (allZeroExit && parsed && parsed.invariantViolationCount === 0) {
      epochsCompleted += 1;
      consecutiveEpochFailures = 0;
      totalHandoffs += parsed.totalHandoffs;
      totalHandoffs2d += parsed.handoffs2d;
      totalHandoffs3d += parsed.handoffs3d;
      if (parsed.snapshotReadySamples > 0) {
        epochReadyP50s.push(parsed.snapshotReadyRttP50Ms);
        epochReadyP99s.push(parsed.snapshotReadyRttP99Ms);
        readyMaxMs = Math.max(readyMaxMs, parsed.snapshotReadyRttMaxMs ?? 0);
      }
      await logEvent({ type: "epoch_passed", ...parsed });
      if (!options.jsonOnly) {
        console.log(
          `[b1-soak] epoch #${epochNo} PASS | handoffs=${parsed.totalHandoffs} (2D:${parsed.handoffs2d}, 3D:${parsed.handoffs3d}) ` +
          `maxSeq=${parsed.maxSequenceReached} shards=${parsed.maxActiveShardsObserved} ` +
          `ready=${parsed.snapshotReadyRttP50Ms}/${parsed.snapshotReadyRttP99Ms}ms`,
        );
      }
    } else {
      epochsFailed += 1;
      consecutiveEpochFailures += 1;
      const failedShard = shardResults.find((r) => r.code !== 0 || !r.parsed || r.parsed.invariantViolationCount > 0);
      const reason =
        parsed?.invariantViolations?.join("; ") ||
        tailLines(`${failedShard?.stdout ?? ""}\n${failedShard?.stderr ?? ""}`, 10) ||
        `exit=${failedShard?.code ?? 1}`;
      violations.push(`epoch#${epochNo}: ${reason}`);
      await logEvent({
        type: "epoch_failed",
        epoch: epochNo,
        code: failedShard?.code ?? 1,
        parsed,
        stderr: tailLines(failedShard?.stderr ?? "", 10),
      });
      if (!options.jsonOnly) {
        console.error(`[b1-soak] epoch #${epochNo} FAILED: ${reason}`);
      }
      if (consecutiveEpochFailures >= 3) {
        violations.push(`circuit-breaker: aborted after ${consecutiveEpochFailures} consecutive failed epochs`);
        await logEvent({ type: "circuit_breaker_tripped", consecutiveEpochFailures });
        break;
      }
    }

    // Check unexpected server process exits
    for (const proc of processes.values()) {
      if (proc.exited && !proc.intentionalKill) {
        throw new Error(`Server process ${proc.name} crashed unexpectedly (exit=${proc.exitCode})`);
      }
    }

    // Periodic idle quiet wave to verify dynamic extra shards scale down to minChannels=1 without leaks
    if (
      options.scaleDownEvery > 0 &&
      epochsCompleted > 0 &&
      epochsCompleted % options.scaleDownEvery === 0 &&
      !stopping &&
      !existsSync(stopMarkerPath) &&
      Date.now() + 90_000 < deadlineAt
    ) {
      await logEvent({ type: "scale_down_wave_started", afterEpoch: epochNo, quietSeconds: 75 });
      const quietUntil = Date.now() + 75_000;
      while (Date.now() < quietUntil && !stopping && !existsSync(stopMarkerPath)) {
        await sleep(500);
      }
      if (stopping || existsSync(stopMarkerPath)) {
        stopping = true;
        await logEvent({ type: "scale_down_wave_aborted_by_stop_request", afterEpoch: epochNo });
        break;
      }
      const probeArgs = [
        path.join(runDir, "workload.cjs"),
        "--mode", "scale-down-probe",
        "--zone-preset", options.zonePreset,
        "--host", "127.0.0.1",
        "--port", String(loginMgrPort),
        "--account-prefix", options.players > 64 ? `b1s_${startedAt.toString(36)}_w0` : `b1s_${startedAt.toString(36)}`,
      ];
      let probeOut = "";
      let probeErr = "";
      const probe = spawn(process.execPath, probeArgs, {
        cwd: runDir,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      activeWorkers.add(probe);
      probe.stdout.on("data", (c) => { probeOut += c.toString("utf8"); });
      probe.stderr.on("data", (c) => { probeErr += c.toString("utf8"); });
      const probeTimer = setTimeout(() => probe.kill("SIGTERM"), 30_000);
      const probeCode = await new Promise((resolve, reject) => {
        probe.once("exit", resolve);
        probe.once("error", reject);
      }).finally(() => {
        activeWorkers.delete(probe);
        clearTimeout(probeTimer);
      });
      const probeLine = probeOut.split(/\r?\n/).findLast((l) => l.startsWith("SOAK_SCALE_DOWN_JSON "));
      const probeParsed = probeLine ? JSON.parse(probeLine.slice("SOAK_SCALE_DOWN_JSON ".length)) : null;
      await sampleResources();
      if (probeCode === 0 && probeParsed?.passed) {
        scaleDownChecksPassed += 1;
        await logEvent({ type: "scale_down_verified", afterEpoch: epochNo, maps: probeParsed.maps });
        if (!options.jsonOnly) {
          console.log(`[b1-soak] scale-down wave #${scaleDownChecksPassed} PASS after epoch #${epochNo}`);
        }
      } else {
        scaleDownChecksFailed += 1;
        const reason = probeParsed?.violations?.join("; ") || tailLines(`${probeOut}\n${probeErr}`, 8) || `exit=${probeCode}`;
        violations.push(`scale-down after epoch#${epochNo}: ${reason}`);
        await logEvent({ type: "scale_down_failed", afterEpoch: epochNo, reason, maps: probeParsed?.maps });
      }
    }

    // Optional fault injection between epochs in multi-process mode
    if (
      options.injectFaults &&
      options.topology === "multi-process" &&
      !stopping &&
      Date.now() + 25_000 < deadlineAt
    ) {
      const candidates = ["dungeon_1", "gate_2"].filter((n) => processes.has(n));
      const targetName = candidates[faultInjections % candidates.length];
      const targetProc = processes.get(targetName);
      if (targetProc && !targetProc.exited) {
        faultInjections += 1;
        targetProc.intentionalKill = true;
        targetProc.child.kill("SIGKILL");
        await sleep(500);
        await spawnServerProcess(targetName, targetProc.startupPath, targetProc.healthPort);
        await waitAllReady(20_000);
        await logEvent({ type: "fault_injected_and_recovered", target: targetName, count: faultInjections });
      }
    }

    if (Date.now() >= deadlineAt) break;
  }
} catch (error) {
  fatalError = error instanceof Error ? error.message : String(error);
  violations.push(`fatal: ${fatalError}`);
} finally {
  if (metricsSamplerTimer) clearInterval(metricsSamplerTimer);
  await sampleProcessMetrics();
  let cleanShutdownAll = true;
  for (const proc of processes.values()) {
    if (!proc.exited) {
      proc.child.stdin.end("shutdown\n");
    }
  }
  const stopDeadline = Date.now() + 15_000;
  for (const proc of processes.values()) {
    while (!proc.exited && Date.now() < stopDeadline) {
      await sleep(100);
    }
    if (!proc.exited) {
      cleanShutdownAll = false;
      proc.child.kill("SIGKILL");
    } else if (!proc.intentionalKill && proc.exitCode !== 0) {
      cleanShutdownAll = false;
    }
  }
  if (!cleanShutdownAll) {
    violations.push("one or more server processes failed graceful shutdown");
  }
}

const warmupMs = Math.min(1_800_000, Math.floor(options.seconds * 250));
const postWarmupSamples = rssSamples.filter((s) => s.atMs - startedAt >= warmupMs);
const slopeSamples = postWarmupSamples.length >= 3 ? postWarmupSamples : rssSamples;
const theilSenRssBytesPerHour = computeTheilSenBytesPerHour(slopeSamples);
const postWarmupSpanMs =
  postWarmupSamples.length >= 2
    ? postWarmupSamples[postWarmupSamples.length - 1].atMs - postWarmupSamples[0].atMs
    : 0;
const rssGateEvaluated = postWarmupSamples.length >= 3 && postWarmupSpanMs >= 1_800_000;
const maxRssSlopeBytesPerHour = options.maxRssSlopeMbPerHour * 1024 * 1024;
if (rssGateEvaluated && theilSenRssBytesPerHour > maxRssSlopeBytesPerHour) {
  violations.push(
    `RSS Theil-Sen slope ${(theilSenRssBytesPerHour / (1024 * 1024)).toFixed(2)} MB/h exceeded gate ${options.maxRssSlopeMbPerHour} MB/h`,
  );
}

const fdSamples = postWarmupSamples.filter((s) => s.totalOpenFds > 0);
const maxOpenFds = rssSamples.reduce((max, s) => Math.max(max, s.totalOpenFds ?? 0), 0);
const fdGrowthPostWarmup =
  fdSamples.length >= 3
    ? Math.max(...fdSamples.map((s) => s.totalOpenFds)) - fdSamples[0].totalOpenFds
    : 0;
if (fdSamples.length >= 3 && fdGrowthPostWarmup > options.maxFdGrowthPostWarmup) {
  violations.push(
    `Open FD growth +${fdGrowthPostWarmup} exceeded post-warmup gate +${options.maxFdGrowthPostWarmup}`,
  );
}

const finalLogsBytes = await readDirectorySizeBytes(path.join(runDir, "logs"));
const maxLogsBytes = options.maxLogsMb * 1024 * 1024;
if (finalLogsBytes > maxLogsBytes) {
  violations.push(
    `Logs disk usage ${(finalLogsBytes / (1024 * 1024)).toFixed(1)} MB exceeded gate ${options.maxLogsMb} MB`,
  );
}

const stoppedEarly = stopping || existsSync(stopMarkerPath);

// 内存诊断（不参与门禁）：按窗口取最低点，近似 GC 后存活量，再算斜率。
// Memory diagnostics (not gating): per-window floors approximate post-GC live size before slope fitting.
const floorWindowMs = Math.max(60_000, Math.min(600_000, Math.floor((options.seconds * 1_000) / 12)));
// 只计入采样点达到窗口应有数量一半以上的窗口，收尾时只有零星采样的残窗口不能代表 GC 后最低点。
// Count only windows with at least half their expected samples; a trailing partial window cannot represent a post-GC floor.
const floorMinSamples = Math.max(2, Math.floor(floorWindowMs / (options.metricsIntervalSeconds * 1_000) / 2));
const mimallocStatsText = collectMimallocStats(processes);
if (mimallocStatsText) {
  await writeFile(path.join(runDir, "mimalloc-stats.txt"), `${mimallocStatsText}\n`, "utf8");
}
const smapsAttribution =
  smapsSamples.length === 0
    ? null
    : {
        samples: smapsSamples.length,
        anonRwFloor: windowFloorTrend(smapsSamples, "anonRwBytes", startedAt + warmupMs, floorWindowMs, floorMinSamples),
        nativeAnonEstFloor: windowFloorTrend(smapsSamples, "nativeAnonEstBytes", startedAt + warmupMs, floorWindowMs, floorMinSamples),
        anonOtherFloor: windowFloorTrend(smapsSamples, "anonOtherBytes", startedAt + warmupMs, floorWindowMs, floorMinSamples),
        heapFloor: windowFloorTrend(smapsSamples, "heapBytes", startedAt + warmupMs, floorWindowMs, floorMinSamples),
        stackFloor: windowFloorTrend(smapsSamples, "stackBytes", startedAt + warmupMs, floorWindowMs, floorMinSamples),
        fileBackedFloor: windowFloorTrend(smapsSamples, "fileBackedBytes", startedAt + warmupMs, floorWindowMs, floorMinSamples),
        anonRwRegionsFirst: smapsSamples[0].anonRwRegions,
        anonRwRegionsLast: smapsSamples.at(-1).anonRwRegions,
        topAnonRwRegionsLast: smapsSamples.at(-1).topAnonRwRegions,
      };
const memoryDiagnostics = {
  metricSamples: metricSamples.length,
  floorWindowSeconds: floorWindowMs / 1_000,
  floorMinSamples,
  heapUsedFloor: windowFloorTrend(metricSamples, "heapUsedBytes", startedAt + warmupMs, floorWindowMs, floorMinSamples),
  rssFloor: windowFloorTrend(metricSamples, "rssBytes", startedAt + warmupMs, floorWindowMs, floorMinSamples),
  heapTotalFloor: windowFloorTrend(metricSamples, "heapTotalBytes", startedAt + warmupMs, floorWindowMs, floorMinSamples),
  heapTotalLastBytes: metricSamples.at(-1)?.heapTotalBytes ?? 0,
  gcCountTotal: metricSamples.at(-1)?.gcCount ?? 0,
  gcMsTotal: Math.round(metricSamples.at(-1)?.gcMs ?? 0),
  cpuPercentMedian: median(metricSamples.map((s) => s.cpuPercent ?? 0)),
  cpuPercentMax: metricSamples.reduce((max, s) => Math.max(max, s.cpuPercent ?? 0), 0),
  rustQueueMaxDepth: metricSamples.reduce((max, s) => Math.max(max, s.rustQueueMaxDepth ?? 0), 0),
  actorMailboxMaxDepth: metricSamples.reduce((max, s) => Math.max(max, s.actorMailboxMaxDepth ?? 0), 0),
  smapsAttribution,
  mimallocStatsCaptured: Boolean(mimallocStatsText),
};
const serverHandoffTiming = await collectServerHandoffTiming(path.join(runDir, "logs"));
const clientReadyLatency = {
  epochs: epochReadyP50s.length,
  medianEpochP50Ms: median(epochReadyP50s),
  worstEpochP99Ms: epochReadyP99s.reduce((max, value) => Math.max(max, value), 0),
  maxMs: readyMaxMs,
};
const passed =
  !stoppedEarly &&
  epochsFailed === 0 &&
  scaleDownChecksFailed === 0 &&
  violations.length === 0 &&
  epochsCompleted > 0 &&
  totalHandoffs > 0;
const summary = {
  passed,
  stoppedEarly,
  suite: "seamless-world-b1-soak",
  profile: options.profile,
  topology: options.topology,
  runDir,
  elapsedSeconds: Math.round((Date.now() - startedAt) / 1_000),
  epochsCompleted,
  epochsFailed,
  scaleDownChecksPassed,
  scaleDownChecksFailed,
  totalHandoffs,
  totalHandoffs2d,
  totalHandoffs3d,
  faultInjections,
  theilSenRssBytesPerHour,
  rssGateEvaluated,
  maxOpenFds,
  fdGrowthPostWarmup,
  logsBytes: finalLogsBytes,
  gates: {
    maxRssSlopeMbPerHour: options.maxRssSlopeMbPerHour,
    maxFdGrowthPostWarmup: options.maxFdGrowthPostWarmup,
    maxLogsMb: options.maxLogsMb,
  },
  clientReadyLatency,
  serverHandoffTiming,
  memoryDiagnostics,
  violationCount: violations.length,
  violations: violations.slice(0, 20),
};
await writeFile(path.join(runDir, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`, "utf8");

if (options.jsonOnly) {
  console.log(JSON.stringify(summary, null, 2));
} else {
  console.log(`[b1-soak] summary written: ${path.join(runDir, "summary.json")}`);
  console.log(
    `[b1-soak] ${passed ? "PASSED" : "FAILED"} | epochs=${epochsCompleted}/${epochsCompleted + epochsFailed} ` +
    `| handoffs=${totalHandoffs} (2D:${totalHandoffs2d}, 3D:${totalHandoffs3d}) | rssSlope=${Math.round(theilSenRssBytesPerHour / 1024)}KB/h`,
  );
  const total = serverHandoffTiming.phases.total;
  console.log(
    `[b1-soak] server handoff total p50<=${total?.p50UpperMs ?? "n/a"}ms p99<=${total?.p99UpperMs ?? "n/a"}ms max=${total?.maxMs ?? "n/a"}ms ` +
    `(windows=${serverHandoffTiming.windows}, aborted=${serverHandoffTiming.aborted}) | client ready p50=${clientReadyLatency.medianEpochP50Ms}ms ` +
    `worst-epoch p99=${clientReadyLatency.worstEpochP99Ms}ms | heap floor slope=${formatMbPerHour(memoryDiagnostics.heapUsedFloor)} ` +
    `rss floor slope=${formatMbPerHour(memoryDiagnostics.rssFloor)}`,
  );
  if (smapsAttribution) {
    console.log(
      `[b1-soak] smaps slopes: nativeAnon=${formatMbPerHour(smapsAttribution.nativeAnonEstFloor)} ` +
      `anonRw=${formatMbPerHour(smapsAttribution.anonRwFloor)} anonOther=${formatMbPerHour(smapsAttribution.anonOtherFloor)} ` +
      `heap=${formatMbPerHour(smapsAttribution.heapFloor)} stack=${formatMbPerHour(smapsAttribution.stackFloor)} ` +
      `regions=${smapsAttribution.anonRwRegionsFirst}->${smapsAttribution.anonRwRegionsLast}`,
    );
  }
  if (violations.length > 0) {
    console.error(`[b1-soak] violations (${violations.length}):\n  - ${violations.slice(0, 20).join("\n  - ")}`);
  }
}
if (!passed) process.exitCode = 1;

function computeTheilSenBytesPerHour(samples) {
  if (samples.length < 2) return 0;
  const slopes = [];
  for (let i = 0; i < samples.length; i += 1) {
    for (let j = i + 1; j < samples.length; j += 1) {
      const dtHours = (samples[j].atMs - samples[i].atMs) / 3_600_000;
      if (dtHours <= 0) continue;
      slopes.push((samples[j].totalRssBytes - samples[i].totalRssBytes) / dtHours);
    }
  }
  if (slopes.length === 0) return 0;
  slopes.sort((a, b) => a - b);
  return slopes[Math.floor(slopes.length / 2)];
}

async function readProcessRssBytes(proc) {
  const pid = proc.child?.pid;
  if (!pid) return 0;
  if (process.platform === "linux") {
    try {
      const status = await readFile(`/proc/${pid}/status`, "utf8");
      const match = status.match(/^VmRSS:\s+(\d+)\s+kB$/m);
      return match ? Number(match[1]) * 1024 : 0;
    } catch {
      return 0;
    }
  }
  try {
    const res = await fetch(`http://127.0.0.1:${proc.healthPort}/metrics`, { signal: AbortSignal.timeout(1_500) });
    if (!res.ok) return 0;
    const values = parsePrometheusGauges(await res.text());
    return values.tiangz_process_rss_bytes ?? 0;
  } catch {
    return 0;
  }
}

async function readProcessOpenFdCount(pid) {
  if (process.platform === "linux") {
    try {
      const entries = await readdir(`/proc/${pid}/fd`);
      return entries.length;
    } catch {
      return 0;
    }
  }
  return 0;
}

async function readDirectorySizeBytes(dirPath) {
  let total = 0;
  try {
    const entries = await readdir(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        total += await readDirectorySizeBytes(full);
      } else if (entry.isFile()) {
        const info = await stat(full).catch(() => null);
        if (info) total += info.size;
      }
    }
  } catch {
    return 0;
  }
  return total;
}

function roundMb(bytes) {
  return Math.round((bytes / (1024 * 1024)) * 10) / 10;
}

function buildWorkerPlayerGroups(totalPlayers, maxPerWorker) {
  if (totalPlayers <= maxPerWorker) return [totalPlayers];
  const workerCount = Math.min(16, Math.ceil(totalPlayers / maxPerWorker));
  const base = Math.floor(totalPlayers / workerCount);
  const rem = totalPlayers % workerCount;
  const groups = [];
  for (let i = 0; i < workerCount; i += 1) {
    groups.push(base + (i < rem ? 1 : 0));
  }
  return groups;
}

function buildTwelveZoneTopologyPayload(shardSoftCap, shardHardCap) {
  const mapIds2d = [1, 2, 11, 12, 13, 14, 15, 16];
  const mapIds3d = [100, 101, 102, 103];
  const aoi2dLow = {
    gridSizeCells: 15,
    enterRangeGrids: 3,
    detachRangeGrids: 5,
    tiers: [{ rangeGrids: 3, syncHz: 10 }, { rangeGrids: 5, syncHz: 5 }],
  };
  const aoi3dTight = {
    gridSizeCells: 6,
    enterRangeGrids: 3,
    detachRangeGrids: 5,
    tiers: [{ rangeGrids: 3, syncHz: 10 }, { rangeGrids: 5, syncHz: 5 }],
  };
  return {
    formatVersion: 1,
    customMaps: [
      ...[11, 12, 13, 14, 15, 16].map((id) => ({
        id,
        cloneFromMapConfigId: 1,
        entryPlayersPerTick: 4,
        aoi: aoi2dLow,
      })),
      ...[101, 102, 103].map((id, idx) => ({
        id,
        cloneFromMapConfigId: 100,
        spawnX: 11.5,
        spawnY: 1,
        spawnZ: idx === 0 ? 11.5 : -11.5,
        spawnYaw: 0,
        entryPlayersPerTick: 4,
        aoi: aoi3dTight,
      })),
    ],
    zones: [
      ...mapIds2d.map((mapConfigId, idx) => {
        const col = idx % 4;
        const row = Math.floor(idx / 4);
        return {
          worldId: 1,
          mapConfigId,
          worldOriginX: col * 104,
          worldOriginY: 0,
          worldOriginZ: row * 104,
          coreBounds: {
            minX: col === 0 ? -74 : col * 104 - 52,
            maxX: col === 3 ? 385 : col * 104 + 52,
            minZ: row === 0 ? -74 : row * 104 - 52,
            maxZ: row === 1 ? 177 : row * 104 + 52,
          },
          exitMarginMeters: 4,
          combatExitMarginMeters: 12,
          combatGraceHoldMs: 3000,
          combatGraceMaxMs: 8000,
          safetyBufferMeters: 6,
          transitionClearanceMeters: 10,
        };
      }),
      ...mapIds3d.map((mapConfigId, idx) => {
        const col = idx % 2;
        const row = Math.floor(idx / 2);
        return {
          worldId: 2,
          mapConfigId,
          worldOriginX: col * 38,
          worldOriginY: 0,
          worldOriginZ: row * 38,
          coreBounds: {
            minX: col === 0 ? -30 : col * 38 - 19,
            maxX: col === 1 ? 68 : col * 38 + 19,
            minZ: row === 0 ? -30 : row * 38 - 19,
            maxZ: row === 1 ? 68 : row * 38 + 19,
          },
          exitMarginMeters: 2,
          combatExitMarginMeters: 4,
          combatGraceHoldMs: 3000,
          combatGraceMaxMs: 8000,
          safetyBufferMeters: 4,
          transitionClearanceMeters: 0,
        };
      }),
    ],
    publicMapPolicies: [
      ...mapIds2d.map((mapConfigId) => {
        const maxPlayers = shardHardCap ?? 40;
        const softMaxPlayers = Math.min(maxPlayers, shardSoftCap ?? 28);
        return { mapConfigId, softMaxPlayers, maxPlayers, minChannels: 1, idleTimeoutMs: 60_000 };
      }),
      ...mapIds3d.map((mapConfigId) => {
        const maxPlayers = shardHardCap ?? 30;
        const softMaxPlayers = Math.min(maxPlayers, shardSoftCap ?? 20);
        return { mapConfigId, softMaxPlayers, maxPlayers, minChannels: 1, idleTimeoutMs: 60_000 };
      }),
    ],
  };
}

function aggregateEpochShardResults(epochNo, totalPlayers, shardResults) {
  const valid = shardResults.map((r) => r.parsed).filter(Boolean);
  if (valid.length === 0) return null;
  const readyShards = valid.filter((p) => (p.snapshotReadySamples ?? 0) > 0);
  const violationsList = valid.flatMap((p) => p.invariantViolations ?? []);
  return {
    epoch: epochNo,
    players: totalPlayers,
    durationMs: Math.max(...valid.map((p) => p.durationMs ?? 0)),
    handoffs2d: valid.reduce((sum, p) => sum + (p.handoffs2d ?? 0), 0),
    handoffs3d: valid.reduce((sum, p) => sum + (p.handoffs3d ?? 0), 0),
    totalHandoffs: valid.reduce((sum, p) => sum + (p.totalHandoffs ?? 0), 0),
    seamTraverseP50Ms: median(valid.map((p) => p.seamTraverseP50Ms ?? 0)),
    seamTraverseP99Ms: Math.max(...valid.map((p) => p.seamTraverseP99Ms ?? 0)),
    snapshotReadyRttP50Ms: readyShards.length > 0 ? median(readyShards.map((p) => p.snapshotReadyRttP50Ms ?? 0)) : 0,
    snapshotReadyRttP99Ms: readyShards.length > 0 ? Math.max(...readyShards.map((p) => p.snapshotReadyRttP99Ms ?? 0)) : 0,
    snapshotReadyRttMaxMs: Math.max(...valid.map((p) => p.snapshotReadyRttMaxMs ?? 0)),
    initialAoiP50Ms: readyShards.length > 0 ? median(readyShards.map((p) => p.initialAoiP50Ms ?? 0)) : 0,
    initialAoiP99Ms: readyShards.length > 0 ? Math.max(...readyShards.map((p) => p.initialAoiP99Ms ?? 0)) : 0,
    snapshotReadySamples: valid.reduce((sum, p) => sum + (p.snapshotReadySamples ?? 0), 0),
    maxSequenceReached: Math.max(...valid.map((p) => p.maxSequenceReached ?? 0)),
    maxActiveShardsObserved: Math.max(...valid.map((p) => p.maxActiveShardsObserved ?? 0)),
    unsyncGuardRejectionsVerified: valid.reduce((sum, p) => sum + (p.unsyncGuardRejectionsVerified ?? 0), 0),
    syncPartyShardChecksSucceeded: valid.reduce((sum, p) => sum + (p.syncPartyShardChecksSucceeded ?? 0), 0),
    itemUsesSucceeded: valid.reduce((sum, p) => sum + (p.itemUsesSucceeded ?? 0), 0),
    midHandoffReconnectsSucceeded: valid.reduce((sum, p) => sum + (p.midHandoffReconnectsSucceeded ?? 0), 0),
    crossZoneReloginsSucceeded: valid.reduce((sum, p) => sum + (p.crossZoneReloginsSucceeded ?? 0), 0),
    legacyCoexistenceCycles: valid.reduce((sum, p) => sum + (p.legacyCoexistenceCycles ?? 0), 0),
    invariantViolationCount: violationsList.length,
    invariantViolations: violationsList.slice(0, 20),
  };
}

function parseLinuxSmaps(text) {
  const out = {
    totalRssBytes: 0,
    heapBytes: 0,
    stackBytes: 0,
    anonRwBytes: 0,
    anonOtherBytes: 0,
    fileBackedBytes: 0,
    otherBytes: 0,
    anonRwRegions: 0,
    topAnonRwRegions: [],
  };
  let cur = null;
  const anonRwList = [];
  const flush = () => {
    if (!cur || cur.rssBytes <= 0) return;
    out.totalRssBytes += cur.rssBytes;
    if (cur.bucket === "heapBytes") out.heapBytes += cur.rssBytes;
    else if (cur.bucket === "stackBytes") out.stackBytes += cur.rssBytes;
    else if (cur.bucket === "anonRwBytes") {
      out.anonRwBytes += cur.rssBytes;
      out.anonRwRegions += 1;
      anonRwList.push({ sizeBytes: cur.sizeBytes, rssBytes: cur.rssBytes, anonBytes: cur.anonBytes });
    } else if (cur.bucket === "anonOtherBytes") out.anonOtherBytes += cur.rssBytes;
    else if (cur.bucket === "fileBackedBytes") out.fileBackedBytes += cur.rssBytes;
    else out.otherBytes += cur.rssBytes;
  };
  for (const line of text.split("\n")) {
    const hdr = /^([0-9a-f]+)-([0-9a-f]+)\s+([rwxps-]{4})\s+[0-9a-f]+\s+\S+\s+\d+\s*(.*)$/.exec(line);
    if (hdr) {
      flush();
      const sizeBytes = Math.max(0, (parseInt(hdr[2], 16) - parseInt(hdr[1], 16)) || 0);
      const perms = hdr[3];
      const pathname = hdr[4].trim();
      let bucket = "otherBytes";
      if (pathname === "[heap]") bucket = "heapBytes";
      else if (pathname.startsWith("[stack")) bucket = "stackBytes";
      else if (!pathname || pathname.startsWith("[anon")) bucket = perms.startsWith("rw") ? "anonRwBytes" : "anonOtherBytes";
      else if (!pathname.startsWith("[")) bucket = "fileBackedBytes";
      cur = { bucket, sizeBytes, rssBytes: 0, anonBytes: 0 };
      continue;
    }
    if (!cur) continue;
    if (line.startsWith("Rss:")) cur.rssBytes = (parseInt(line.slice(4), 10) || 0) * 1024;
    else if (line.startsWith("Anonymous:")) cur.anonBytes = (parseInt(line.slice(10), 10) || 0) * 1024;
  }
  flush();
  out.topAnonRwRegions = anonRwList.sort((a, b) => b.rssBytes - a.rssBytes).slice(0, 6);
  return out;
}

function collectMimallocStats(procMap) {
  const sections = [];
  for (const proc of procMap.values()) {
    const idx = Math.max(proc.logs.lastIndexOf("heap stats:"), proc.logs.lastIndexOf("arenas "));
    if (idx < 0) continue;
    sections.push(`=== ${proc.name} ===\n${proc.logs.slice(Math.max(0, idx - 128)).trim()}`);
  }
  return sections.join("\n\n");
}

function parsePrometheusGauges(text) {
  const values = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{[^}]*\})?\s+(-?[0-9.]+(?:[eE][-+]?[0-9]+)?)$/.exec(line);
    if (match && values[match[1]] === undefined) values[match[1]] = Number(match[2]);
  }
  return values;
}

function windowFloorTrend(samples, key, startMs, windowMs, minSamples = 1) {
  const floors = new Map();
  for (const sample of samples) {
    if (sample.atMs < startMs) continue;
    const index = Math.floor((sample.atMs - startMs) / windowMs);
    const current = floors.get(index);
    if (!current) {
      floors.set(index, { atMs: sample.atMs, value: sample[key], count: 1 });
      continue;
    }
    current.count += 1;
    if (sample[key] < current.value) {
      current.atMs = sample.atMs;
      current.value = sample[key];
    }
  }
  const ordered = [...floors.values()].filter((f) => f.count >= minSamples).sort((a, b) => a.atMs - b.atMs);
  if (ordered.length < 3) {
    return { windows: ordered.length, evaluated: false, slopeBytesPerHour: 0, firstFloorBytes: ordered[0]?.value ?? 0, lastFloorBytes: ordered.at(-1)?.value ?? 0 };
  }
  return {
    windows: ordered.length,
    evaluated: true,
    slopeBytesPerHour: computeTheilSenBytesPerHour(ordered.map((f) => ({ atMs: f.atMs, totalRssBytes: f.value }))),
    firstFloorBytes: ordered[0].value,
    lastFloorBytes: ordered.at(-1).value,
  };
}

function formatMbPerHour(trend) {
  return trend.evaluated ? `${(trend.slopeBytesPerHour / (1024 * 1024)).toFixed(2)}MB/h` : `n/a(${trend.windows} windows)`;
}

function median(values) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor((sorted.length - 1) / 2)];
}

async function listFilesRecursive(dirPath) {
  const files = [];
  try {
    for (const entry of await readdir(dirPath, { withFileTypes: true })) {
      const full = path.join(dirPath, entry.name);
      if (entry.isDirectory()) files.push(...(await listFilesRecursive(full)));
      else if (entry.isFile()) files.push(full);
    }
  } catch {
    return files;
  }
  return files;
}

// 合并 Gate 每分钟输出的切换耗时直方图：全程分位数取桶上界，最大值与单窗口 P99 为精确值。
// Merge per-minute Gate timing histograms: run-wide percentiles are bucket upper bounds; max and per-window P99 are exact.
async function collectServerHandoffTiming(logDir) {
  const merged = {};
  let bounds = null;
  let windows = 0;
  let completed = 0;
  let aborted = 0;
  for (const file of await listFilesRecursive(logDir)) {
    const text = await readFile(file, "utf8").catch(() => "");
    for (const line of text.split(/\r?\n/)) {
      if (!line.includes("seamless handoff timing")) continue;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (entry.message !== "seamless handoff timing") continue;
      let attrs = entry.attributes;
      if (typeof attrs === "string") {
        try {
          attrs = JSON.parse(attrs);
        } catch {
          continue;
        }
      }
      if (!attrs?.phases || !Array.isArray(attrs.bucketBoundsMs)) continue;
      bounds ??= attrs.bucketBoundsMs;
      windows += 1;
      completed += attrs.completed ?? 0;
      aborted += attrs.aborted ?? 0;
      for (const [name, phase] of Object.entries(attrs.phases)) {
        const agg = (merged[name] ??= { count: 0, maxMs: 0, worstWindowP99Ms: 0, buckets: new Array(phase.buckets.length).fill(0) });
        agg.count += phase.count;
        agg.maxMs = Math.max(agg.maxMs, phase.maxMs);
        agg.worstWindowP99Ms = Math.max(agg.worstWindowP99Ms, phase.p99Ms);
        phase.buckets.forEach((value, index) => {
          agg.buckets[index] = (agg.buckets[index] ?? 0) + value;
        });
      }
    }
  }
  const phases = {};
  for (const [name, agg] of Object.entries(merged)) {
    phases[name] = {
      count: agg.count,
      p50UpperMs: bucketUpperPercentile(agg.buckets, bounds, 0.5),
      p99UpperMs: bucketUpperPercentile(agg.buckets, bounds, 0.99),
      worstWindowP99Ms: agg.worstWindowP99Ms,
      maxMs: agg.maxMs,
    };
  }
  return { windows, completed, aborted, phases };
}

function bucketUpperPercentile(buckets, bounds, p) {
  const total = buckets.reduce((sum, value) => sum + value, 0);
  if (total === 0 || !bounds) return 0;
  const target = Math.ceil(total * p);
  let cumulative = 0;
  for (let i = 0; i < buckets.length; i += 1) {
    cumulative += buckets[i];
    if (cumulative >= target) return i < bounds.length ? bounds[i] : `>${bounds.at(-1)}`;
  }
  return `>${bounds.at(-1)}`;
}

function parseOptions(argv) {
  let mode = "plan";
  const map = new Map();
  const flags = new Set();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--plan") { mode = "plan"; continue; }
    if (arg === "--smoke") { mode = "smoke"; continue; }
    if (arg === "--run") { mode = "run"; continue; }
    if (arg === "--inject-faults" || arg === "--verbose" || arg === "--json") { flags.add(arg); continue; }
    if (arg.startsWith("--") && argv[i + 1] && !argv[i + 1].startsWith("--")) {
      map.set(arg, argv[++i]);
      continue;
    }
    throw new Error(`Unknown or incomplete option: ${arg}`);
  }
  const isSmoke = mode === "smoke";
  const topology = map.get("--topology") ?? "single-process";
  if (!["single-process", "multi-process"].includes(topology)) {
    throw new Error("--topology must be single-process or multi-process");
  }
  const profile = map.get("--profile") ?? "debug";
  if (!["debug", "release"].includes(profile)) {
    throw new Error("--profile must be debug or release");
  }
  const zonePreset = map.get("--zone-preset") ?? "2x2";
  if (!["2x2", "12z"].includes(zonePreset)) {
    throw new Error("--zone-preset must be 2x2 or 12z");
  }
  const is12z = zonePreset === "12z";
  const seconds = Math.max(10, Number(map.get("--seconds") ?? (isSmoke ? 25 : 3_600)));
  const defaultScaleDownEvery = !isSmoke && seconds >= 1_800 ? 6 : 0;
  const defaultMaxRssSlope = topology === "multi-process" ? 5 : 2;
  const shardSoftRaw = map.get("--shard-soft-cap");
  const shardHardRaw = map.get("--shard-hard-cap");
  return {
    mode,
    profile,
    topology,
    zonePreset,
    players: Math.max(2, Number(map.get("--players") ?? (isSmoke ? 6 : 24))),
    seconds,
    epochSeconds: Math.max(10, Number(map.get("--epoch-seconds") ?? (isSmoke ? 25 : 180))),
    scaleDownEvery: Math.max(0, Math.floor(Number(map.get("--scale-down-every") ?? defaultScaleDownEvery))),
    bootSettleMs: Math.max(0, Math.floor(Number(map.get("--boot-settle-ms") ?? (is12z && !isSmoke ? 16_000 : 0)))),
    inZoneDwellMs: Math.max(0, Math.floor(Number(map.get("--in-zone-dwell-ms") ?? (is12z ? 36_000 : 0)))),
    inZoneMoveMs: Math.max(150, Math.floor(Number(map.get("--in-zone-move-ms") ?? (is12z ? 2_000 : 350)))),
    crossMoveMs: Math.max(150, Math.floor(Number(map.get("--cross-move-ms") ?? (is12z ? 600 : 350)))),
    patrolPauseMs: Math.max(200, Math.floor(Number(map.get("--patrol-pause-ms") ?? (is12z ? 6_000 : 1_200)))),
    shardSoftCap: shardSoftRaw ? Math.max(1, Math.floor(Number(shardSoftRaw))) : undefined,
    shardHardCap: shardHardRaw ? Math.max(1, Math.floor(Number(shardHardRaw))) : undefined,
    maxRssSlopeMbPerHour: Math.max(0.5, Number(map.get("--max-rss-slope-mb-h") ?? defaultMaxRssSlope)),
    maxFdGrowthPostWarmup: Math.max(8, Math.floor(Number(map.get("--max-fd-growth") ?? 64))),
    maxLogsMb: Math.max(64, Number(map.get("--max-logs-mb") ?? 2048)),
    metricsIntervalSeconds: Math.max(2, Math.floor(Number(map.get("--metrics-interval-seconds") ?? (isSmoke ? 5 : 30)))),
    injectFaults: flags.has("--inject-faults"),
    verbose: flags.has("--verbose"),
    jsonOnly: flags.has("--json"),
    dbProxyEndpoint: map.get("--dbproxy-endpoint"),
    runDir: map.get("--run-dir"),
    confirm: map.get("--confirm"),
  };
}

function tailLines(text, maxLines) {
  const lines = text.trim().split(/\r?\n/).filter(Boolean);
  if (lines.length <= maxLines) return lines.join("\n");
  return `[...omitted ${lines.length - maxLines} lines]\n${lines.slice(-maxLines).join("\n")}`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function freePort() {
  const socket = createServer();
  await new Promise((resolve) => socket.listen(0, "127.0.0.1", resolve));
  const port = socket.address().port;
  await new Promise((resolve) => socket.close(resolve));
  return port;
}
