import { mkdtemp, mkdir, readFile, writeFile, appendFile, cp } from "node:fs/promises";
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
  topology: options.topology,
  players: options.players,
  totalSeconds: options.seconds,
  epochSeconds: options.epochSeconds,
  injectFaults: options.injectFaults,
  dbProxyEndpoint: options.dbProxyEndpoint ?? null,
  worlds: [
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
const manifest = JSON.parse(await readFile(path.join(builtRoot, "debug.manifest.json"), "utf8"));
const binary = path.resolve(
  builtRoot,
  manifest.binaryPath ?? path.join("target/debug", process.platform === "win32" ? "TiangZ.exe" : "TiangZ"),
);
if (!binary.startsWith(builtRoot + path.sep)) throw new Error("Native binary escapes build directory");
if (
  manifest.nativeModuleHash !== (await moduleNativeFingerprint(catalog)) ||
  manifest.binaryHash !== createHash("sha256").update(await readFile(binary)).digest("hex")
) {
  throw new Error("Native build is stale; run `npm run build -- --package mmorpg` first");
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
const dataPackSources = (baseConfig.process.dataPacks?.sources ?? []).map((src) =>
  path.resolve(packageRoot, "configs/local", src),
);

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
    env: { ...process.env, TIANGZ_WATCHER_CONTROL: "stdin" },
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
/** @type {import("node:child_process").ChildProcess | null} */
let activeWorker = null;
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.once(sig, () => {
    stopping = true;
    if (activeWorker) activeWorker.kill("SIGTERM");
  });
}

const rssSamples = [];
async function sampleResources() {
  let totalRssBytes = 0;
  for (const proc of processes.values()) {
    if (!proc.child?.pid || proc.exited) continue;
    totalRssBytes += await readProcessRssBytes(proc.child.pid);
  }
  const sample = { atMs: Date.now(), totalRssBytes, liveProcesses: [...processes.values()].filter((p) => !p.exited).length };
  rssSamples.push(sample);
  await appendFile(resourcesPath, `${JSON.stringify(sample)}\n`, "utf8");
}

let epochsCompleted = 0;
let epochsFailed = 0;
let totalHandoffs = 0;
let totalHandoffs2d = 0;
let totalHandoffs3d = 0;
let faultInjections = 0;
const violations = [];
let fatalError = null;

try {
  await waitAllReady();
  await logEvent({ type: "cluster_ready", processCount: processes.size, loginMgrPort });
  await sampleResources();

  while (!stopping && !existsSync(stopMarkerPath) && Date.now() < deadlineAt) {
    const remainingSec = Math.max(5, Math.floor((deadlineAt - Date.now()) / 1_000));
    const epochDuration = Math.min(options.epochSeconds, remainingSec);
    const epochNo = epochsCompleted + epochsFailed + 1;
    const reloginCheck = options.topology === "single-process" || Boolean(options.dbProxyEndpoint);

    await logEvent({ type: "epoch_started", epoch: epochNo, durationSeconds: epochDuration });
    const workloadArgs = [
      path.join(runDir, "workload.cjs"),
      "--host", "127.0.0.1",
      "--port", String(loginMgrPort),
      "--players", String(options.players),
      "--duration", String(epochDuration),
      "--epoch", String(epochNo),
      "--account-prefix", `b1s_${startedAt.toString(36)}`,
      "--relogin-check", String(reloginCheck),
    ];

    let stdout = "";
    let stderr = "";
    let workerAbortedByStop = false;
    const worker = spawn(process.execPath, workloadArgs, {
      cwd: runDir,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    activeWorker = worker;
    worker.stdout.on("data", (c) => { stdout += c.toString("utf8"); });
    worker.stderr.on("data", (c) => { stderr += c.toString("utf8"); });
    const hardTimer = setTimeout(() => worker.kill("SIGTERM"), (epochDuration + 45) * 1_000);
    const stopPollTimer = setInterval(() => {
      if ((stopping || existsSync(stopMarkerPath)) && !workerAbortedByStop) {
        stopping = true;
        workerAbortedByStop = true;
        worker.kill("SIGTERM");
      }
    }, 500);
    const code = await new Promise((resolve, reject) => {
      worker.once("exit", resolve);
      worker.once("error", reject);
    }).finally(() => {
      activeWorker = null;
      clearTimeout(hardTimer);
      clearInterval(stopPollTimer);
    });

    await sampleResources();
    if (workerAbortedByStop || stopping) {
      await logEvent({ type: "epoch_aborted_by_stop_request", epoch: epochNo });
      break;
    }
    const jsonLine = stdout.split(/\r?\n/).findLast((l) => l.startsWith("SOAK_EPOCH_JSON "));
    const parsed = jsonLine ? JSON.parse(jsonLine.slice("SOAK_EPOCH_JSON ".length)) : null;

    if (code === 0 && parsed && parsed.invariantViolationCount === 0) {
      epochsCompleted += 1;
      totalHandoffs += parsed.totalHandoffs;
      totalHandoffs2d += parsed.handoffs2d;
      totalHandoffs3d += parsed.handoffs3d;
      await logEvent({ type: "epoch_passed", ...parsed });
      if (!options.jsonOnly) {
        console.log(
          `[b1-soak] epoch #${epochNo} PASS | handoffs=${parsed.totalHandoffs} (2D:${parsed.handoffs2d}, 3D:${parsed.handoffs3d}) ` +
          `maxSeq=${parsed.maxSequenceReached} shards=${parsed.maxActiveShardsObserved}`,
        );
      }
    } else {
      epochsFailed += 1;
      const reason = parsed?.invariantViolations?.join("; ") || tailLines(`${stdout}\n${stderr}`, 10) || `exit=${code}`;
      violations.push(`epoch#${epochNo}: ${reason}`);
      await logEvent({ type: "epoch_failed", epoch: epochNo, code, parsed, stderr: tailLines(stderr, 10) });
      if (!options.jsonOnly) {
        console.error(`[b1-soak] epoch #${epochNo} FAILED: ${reason}`);
      }
    }

    // Check unexpected server process exits
    for (const proc of processes.values()) {
      if (proc.exited && !proc.intentionalKill) {
        throw new Error(`Server process ${proc.name} crashed unexpectedly (exit=${proc.exitCode})`);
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

const theilSenRssBytesPerHour = computeTheilSenBytesPerHour(rssSamples);
const stoppedEarly = stopping || existsSync(stopMarkerPath);
const passed =
  !stoppedEarly &&
  epochsFailed === 0 &&
  violations.length === 0 &&
  epochsCompleted > 0 &&
  totalHandoffs > 0;
const summary = {
  passed,
  stoppedEarly,
  suite: "seamless-world-b1-soak",
  topology: options.topology,
  runDir,
  elapsedSeconds: Math.round((Date.now() - startedAt) / 1_000),
  epochsCompleted,
  epochsFailed,
  totalHandoffs,
  totalHandoffs2d,
  totalHandoffs3d,
  faultInjections,
  theilSenRssBytesPerHour,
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

async function readProcessRssBytes(pid) {
  if (process.platform === "linux") {
    try {
      const status = await readFile(`/proc/${pid}/status`, "utf8");
      const match = status.match(/^VmRSS:\s+(\d+)\s+kB$/m);
      return match ? Number(match[1]) * 1024 : 0;
    } catch {
      return 0;
    }
  }
  return 0;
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
  return {
    mode,
    topology,
    players: Math.max(2, Number(map.get("--players") ?? (isSmoke ? 6 : 24))),
    seconds: Math.max(10, Number(map.get("--seconds") ?? (isSmoke ? 25 : 3_600))),
    epochSeconds: Math.max(10, Number(map.get("--epoch-seconds") ?? (isSmoke ? 25 : 180))),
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
