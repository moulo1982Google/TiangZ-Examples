import { spawn, spawnSync } from "node:child_process";
import path from "node:path";

const STAGE_CONFIRM = "stage-isolated-b1-soak-on-220";
const START_CONFIRM = "run-isolated-b1-soak-on-220";
const CONTAINER_NAME = "tiangz-seamless-b1-soak";

const examples = path.resolve(import.meta.dirname, "../..");
const engine = path.resolve(process.env.TIANGZ_ENGINE_ROOT ?? path.join(examples, "../TiangZ"));
const opts = parseArgs(process.argv.slice(2));

const plan = {
  targetSshHost: opts.sshHost,
  remoteWorkspace: opts.remoteRoot,
  containerName: CONTAINER_NAME,
  containerMount: `${opts.remoteRoot}:/soak (consistent across --stage and --start)`,
  networkIsolation: "--network none (loopback-only inside container; zero host ports, zero contact with goudao-gray-220-*)",
  action: opts.action,
  parameters: {
    profile: opts.profile,
    zonePreset: opts.zonePreset,
    hours: opts.hours,
    players: opts.players,
    topology: opts.topology,
    epochSeconds: opts.epochSeconds,
    scaleDownEvery: opts.scaleDownEvery,
    bootSettleMs: opts.bootSettleMs ?? null,
    inZoneDwellMs: opts.inZoneDwellMs ?? null,
    inZoneMoveMs: opts.inZoneMoveMs ?? null,
    crossMoveMs: opts.crossMoveMs ?? null,
    patrolPauseMs: opts.patrolPauseMs ?? null,
    shardSoftCap: opts.shardSoftCap ?? null,
    shardHardCap: opts.shardHardCap ?? null,
    cpus: opts.cpus,
    memory: opts.memory,
    injectFaults: opts.injectFaults,
  },
  commands: {
    plan: "npm run soak:seamless:220",
    preflightReadOnly: "npm run soak:seamless:220 -- --check",
    stageAndBuildOn220: `npm run soak:seamless:220 -- --stage --profile ${opts.profile} --confirm ${STAGE_CONFIRM}`,
    startLongHaulOn220: `npm run soak:seamless:220 -- --start --profile ${opts.profile} --topology ${opts.topology} --hours ${opts.hours} --players ${opts.players} --confirm ${START_CONFIRM}`,
    checkLiveStatus: "npm run soak:seamless:220 -- --status",
    gracefulStop: "npm run soak:seamless:220 -- --stop",
  },
};

if (opts.action === "plan") {
  console.log(JSON.stringify(plan, null, 2));
  process.exit(0);
}

if (opts.action === "check") {
  const script = [
    "set -euo pipefail",
    "echo \"HOST=$(hostname) ARCH=$(uname -m)\"",
    "FREE_BYTES=$(df -B1 /sas | awk 'NR==2 {print $4}')",
    "echo \"SAS_FREE_GB=$((FREE_BYTES / 1073741824))\"",
    "if [ \"$FREE_BYTES\" -lt 21474836480 ]; then echo 'Insufficient free space on /sas (<20GB)' >&2; exit 2; fi",
    "BUILDER_IMAGE=$(docker images --format '{{.Repository}}:{{.Tag}}' | grep '^tiangz-linux-builder:' | head -n 1 || true)",
    "if [ -z \"$BUILDER_IMAGE\" ]; then echo 'Missing tiangz-linux-builder Docker image on 220' >&2; exit 3; fi",
    "echo \"BUILDER_IMAGE=$BUILDER_IMAGE\"",
    "docker run --rm --network none --entrypoint bash \"$BUILDER_IMAGE\" -lc 'test -d /opt/tiangz-deps/node_modules && test -d /opt/tiangz/luban/4.10.2 && echo \"NODE=$(node -v) RUST=$(rustc -V) DEPS=ok\"'",
    `ACTIVE=$(docker ps --filter "name=^/${CONTAINER_NAME}$" --format '{{.Names}} ({{.Status}})' || true)`,
    "echo \"ACTIVE_SOAK_CONTAINER=${ACTIVE:-none}\"",
  ].join("; ");
  const out = runSsh(opts.sshHost, script);
  if (opts.jsonOnly) {
    const kv = Object.fromEntries(
      out.trim().split(/\r?\n/).map((l) => {
        const idx = l.indexOf("=");
        return idx > 0 ? [l.slice(0, idx), l.slice(idx + 1)] : [l, true];
      }),
    );
    console.log(JSON.stringify({ status: "ready", sshHost: opts.sshHost, ...kv }, null, 2));
  } else {
    console.log(`[b1-220-check] SSH preflight PASSED for ${opts.sshHost}:`);
    for (const line of out.trim().split(/\r?\n/).slice(0, 20)) {
      console.log(`  ${line}`);
    }
  }
  process.exit(0);
}

if (opts.action === "stage") {
  if (opts.confirm !== STAGE_CONFIRM) {
    throw new Error(`Refusing --stage without --confirm ${STAGE_CONFIRM}`);
  }
  const qRoot = shQuote(opts.remoteRoot);
  const qRuns = shQuote(`${opts.remoteRoot}/runs`);
  const qCargoTarget = shQuote(`${opts.remoteRoot}/cargo-target`);
  console.log(`[b1-220] Preparing isolated directory ${opts.remoteRoot}/src on ${opts.sshHost}...`);
  const prepCmd = [
    "set -euo pipefail",
    `mkdir -p ${qRoot} ${qRuns} ${qCargoTarget}`,
    "BUILDER_IMAGE=$(docker images --format '{{.Repository}}:{{.Tag}}' | grep '^tiangz-linux-builder:' | head -n 1)",
    `docker run --rm --network none -v ${shQuote(`${opts.remoteRoot}:/soak`)} --entrypoint bash "$BUILDER_IMAGE" -lc "rm -rf /soak/src/TiangZ /soak/src/TiangZ-Examples && mkdir -p /soak/src/TiangZ /soak/src/TiangZ-Examples && chown -R $(id -u):$(id -g) /soak/src"`,
  ].join("; ");
  runSsh(opts.sshHost, prepCmd);
  await streamRepoTar(engine, opts.sshHost, `${opts.remoteRoot}/src/TiangZ`, [
    "--exclude=tools/third_party/luban/4.10.2",
    "--exclude=dist",
    "--exclude=perf",
  ]);
  await streamRepoTar(examples, opts.sshHost, `${opts.remoteRoot}/src/TiangZ-Examples`, [
    "--exclude=clients",
    "--exclude=packages/slg",
    "--exclude=packages/mmorpg/modules",
    "--exclude=packages/mmorpg/dist",
    "--exclude=dist",
  ]);
  console.log(`[b1-220] Building Linux MMORPG bundle & native ${opts.profile} binary inside isolated tiangz-linux-builder...`);
  const releaseFlag = opts.profile === "release" ? " --release" : "";
  const innerBuildScript = [
    "set -euo pipefail",
    "ln -sfn /opt/tiangz-deps/node_modules /soak/src/TiangZ/node_modules",
    "ln -sfn /opt/tiangz-deps/node_modules /soak/src/TiangZ-Examples/node_modules",
    "mkdir -p /soak/src/TiangZ/tools/third_party/luban",
    "rm -rf /soak/src/TiangZ/tools/third_party/luban/4.10.2",
    "ln -s /opt/tiangz/luban/4.10.2 /soak/src/TiangZ/tools/third_party/luban/4.10.2",
    "node tools/example_package.mjs setup --package mmorpg",
    "node tools/server.mjs build --modules-dir packages/mmorpg/modules --out-dir packages/mmorpg/dist --runtime-root packages/mmorpg --config packages/mmorpg/configs/local/seamless-world.json",
    `CARGO_TARGET_DIR=/soak/cargo-target CARGO_BUILD_JOBS=8 node tools/server.mjs native-build --modules-dir packages/mmorpg/modules${releaseFlag}`,
  ].join(" && ");
  const buildCmd = [
    "set -euo pipefail",
    "BUILDER_IMAGE=$(docker images --format '{{.Repository}}:{{.Tag}}' | grep '^tiangz-linux-builder:' | head -n 1)",
    `docker run --rm --init --cpus 10 --memory 10g -v ${shQuote(`${opts.remoteRoot}:/soak`)} -w /soak/src/TiangZ-Examples --entrypoint bash "$BUILDER_IMAGE" -lc ${shQuote(innerBuildScript)}`,
  ].join("; ");
  runSshInherit(opts.sshHost, buildCmd);
  console.log(`[b1-220] Stage & Linux ${opts.profile} build complete under ${opts.remoteRoot}`);
  process.exit(0);
}

if (opts.action === "start") {
  if (opts.confirm !== START_CONFIRM) {
    throw new Error(`Refusing --start without --confirm ${START_CONFIRM}`);
  }
  const runId = `b1-soak-${new Date().toISOString().replace(/[^0-9A-Za-z_-]/g, "-")}`;
  const totalSeconds = Math.max(60, Math.round(opts.hours * 3_600));
  const faultFlag = opts.injectFaults ? " --inject-faults" : "";
  const zoneFlag = opts.zonePreset !== "2x2" ? ` --zone-preset ${opts.zonePreset}` : "";
  const settleFlag = opts.bootSettleMs !== undefined ? ` --boot-settle-ms ${opts.bootSettleMs}` : "";
  const dwellFlag = opts.inZoneDwellMs !== undefined ? ` --in-zone-dwell-ms ${opts.inZoneDwellMs}` : "";
  const moveFlag = opts.inZoneMoveMs !== undefined ? ` --in-zone-move-ms ${opts.inZoneMoveMs}` : "";
  const crossFlag = opts.crossMoveMs !== undefined ? ` --cross-move-ms ${opts.crossMoveMs}` : "";
  const pauseFlag = opts.patrolPauseMs !== undefined ? ` --patrol-pause-ms ${opts.patrolPauseMs}` : "";
  const softFlag = opts.shardSoftCap !== undefined ? ` --shard-soft-cap ${opts.shardSoftCap}` : "";
  const hardFlag = opts.shardHardCap !== undefined ? ` --shard-hard-cap ${opts.shardHardCap}` : "";
  const innerRunCmd =
    `exec node perf/chaos/run_seamless_b1_soak.mjs --run --profile ${opts.profile} --topology ${opts.topology}` +
    `${zoneFlag} --players ${opts.players} --seconds ${totalSeconds} --epoch-seconds ${opts.epochSeconds} ` +
    `--scale-down-every ${opts.scaleDownEvery}${settleFlag}${dwellFlag}${moveFlag}${crossFlag}${pauseFlag}${softFlag}${hardFlag}${faultFlag} ` +
    `--run-dir /soak/runs/${runId} --confirm run-isolated-seamless-b1-soak > /soak/runs/${runId}/stdout.log 2>&1`;
  const qRunDir = shQuote(`${opts.remoteRoot}/runs/${runId}`);
  const qCurrent = shQuote(`${opts.remoteRoot}/runs/current`);
  const startCmd = [
    "set -euo pipefail",
    `if docker ps -q --filter "name=^/${CONTAINER_NAME}$" | grep -q .; then echo "Container ${CONTAINER_NAME} is already running; check --status or --stop first" >&2; exit 2; fi`,
    `docker rm -f ${CONTAINER_NAME} >/dev/null 2>&1 || true`,
    `mkdir -p ${qRunDir}`,
    `ln -sfn ${qRunDir} ${qCurrent}`,
    "BUILDER_IMAGE=$(docker images --format '{{.Repository}}:{{.Tag}}' | grep '^tiangz-linux-builder:' | head -n 1)",
    `docker run -d --init --name ${CONTAINER_NAME} --network none --cpus ${opts.cpus} --memory ${opts.memory} -v ${shQuote(`${opts.remoteRoot}:/soak`)} -w /soak/src/TiangZ-Examples --entrypoint bash "$BUILDER_IMAGE" -lc ${shQuote(innerRunCmd)}`,
    `echo ${shQuote(`STARTED_RUN=${opts.remoteRoot}/runs/${runId}`)}`,
  ].join("; ");
  const out = runSsh(opts.sshHost, startCmd);
  console.log(out.trim());
  process.exit(0);
}

if (opts.action === "status") {
  const qCurrent = shQuote(`${opts.remoteRoot}/runs/current`);
  const statusCmd = [
    "set -euo pipefail",
    `docker ps -a --filter "name=^/${CONTAINER_NAME}$" --format 'CONTAINER={{.Names}} STATUS={{.Status}}' || true`,
    `docker stats --no-stream --format 'LIVE_STATS CPU={{.CPUPerc}} MEM={{.MemUsage}}' ${CONTAINER_NAME} 2>/dev/null || true`,
    `CUR=${qCurrent}`,
    "if [ -d \"$CUR\" ]; then",
    "  echo \"RUN_DIR=$(readlink -f \"$CUR\")\"",
    "  if [ -f \"$CUR/summary.json\" ]; then cat \"$CUR/summary.json\"; fi",
    "  if [ -f \"$CUR/resources.jsonl\" ]; then echo '--- RECENT RESOURCES (last 3) ---'; tail -n 3 \"$CUR/resources.jsonl\"; fi",
    "  if [ -f \"$CUR/metrics.jsonl\" ]; then echo '--- RECENT V8/RSS METRICS (last 2) ---'; tail -n 2 \"$CUR/metrics.jsonl\"; fi",
    "  if [ -f \"$CUR/smaps.jsonl\" ]; then echo '--- RECENT SMAPS ATTRIBUTION (last 2) ---'; tail -n 2 \"$CUR/smaps.jsonl\"; fi",
    "  if [ -f \"$CUR/events.jsonl\" ]; then echo '--- RECENT EVENTS (last 10) ---'; tail -n 10 \"$CUR/events.jsonl\"; fi",
    "else echo 'No runs recorded yet under remoteRoot'; fi",
  ].join("\n");
  console.log(runSsh(opts.sshHost, statusCmd).trim());
  process.exit(0);
}

if (opts.action === "stop") {
  const qStop = shQuote(`${opts.remoteRoot}/runs/current/STOP`);
  const qCur = shQuote(`${opts.remoteRoot}/runs/current`);
  const stopCmd = [
    "set -euo pipefail",
    `if [ -d ${qCur} ]; then touch ${qStop}; fi`,
    `for _ in $(seq 1 20); do if ! docker ps -q --filter "name=^/${CONTAINER_NAME}$" | grep -q .; then break; fi; sleep 1; done`,
    `docker stop -t 20 ${CONTAINER_NAME} >/dev/null 2>&1 || true`,
    `echo "STOP_COMPLETED=${CONTAINER_NAME}"`,
  ].join("; ");
  console.log(runSsh(opts.sshHost, stopCmd).trim());
  process.exit(0);
}

function shQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

function runSsh(host, remoteScript) {
  const res = spawnSync("ssh", ["-o", "BatchMode=yes", "--", host, remoteScript], {
    encoding: "utf8",
    windowsHide: true,
  });
  if (res.error || res.status !== 0) {
    throw new Error(`SSH command failed (${res.status}): ${res.stderr || res.stdout || res.error?.message}`);
  }
  return res.stdout;
}

function runSshInherit(host, remoteScript) {
  const res = spawnSync("ssh", ["-o", "BatchMode=yes", "--", host, remoteScript], {
    stdio: "inherit",
    windowsHide: true,
  });
  if (res.error || res.status !== 0) {
    throw new Error(`SSH command failed (${res.status})`);
  }
}

function streamRepoTar(localDir, host, remoteDir, extraExcludes = []) {
  return new Promise((resolve, reject) => {
    const tarArgs = [
      "-cf", "-",
      "--exclude=.git",
      "--exclude=node_modules",
      "--exclude=target",
      "--exclude=temp",
      "--exclude=logs",
      "--exclude=coverage",
      ...extraExcludes,
      "-C", localDir,
      ".",
    ];
    const tar = spawn("tar", tarArgs, { windowsHide: true, stdio: ["ignore", "pipe", "inherit"] });
    const ssh = spawn("ssh", ["-o", "BatchMode=yes", "--", host, `tar -xf - -C ${shQuote(remoteDir)}`], {
      windowsHide: true,
      stdio: ["pipe", "inherit", "inherit"],
    });
    tar.stdout.pipe(ssh.stdin);
    let tarCode = null;
    let sshCode = null;
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    const maybeFinish = () => {
      if (settled || tarCode === null || sshCode === null) return;
      settled = true;
      if (tarCode !== 0) reject(new Error(`local tar exited with code ${tarCode}`));
      else if (sshCode !== 0) reject(new Error(`remote ssh tar exited with code ${sshCode}`));
      else resolve();
    };
    tar.once("error", fail);
    ssh.once("error", fail);
    tar.once("exit", (code) => { tarCode = code ?? 1; maybeFinish(); });
    ssh.once("exit", (code) => { sshCode = code ?? 1; maybeFinish(); });
  });
}

function parseArgs(argv) {
  let action = "plan";
  const map = new Map();
  const flags = new Set();
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--plan") { action = "plan"; continue; }
    if (a === "--check") { action = "check"; continue; }
    if (a === "--stage") { action = "stage"; continue; }
    if (a === "--start") { action = "start"; continue; }
    if (a === "--status") { action = "status"; continue; }
    if (a === "--stop") { action = "stop"; continue; }
    if (a === "--inject-faults" || a === "--json") { flags.add(a); continue; }
    if (a.startsWith("--") && argv[i + 1] && !argv[i + 1].startsWith("--")) {
      map.set(a, argv[++i]);
      continue;
    }
    throw new Error(`Unknown or incomplete option: ${a}`);
  }
  const sshHost = map.get("--ssh-host") ?? "dbproxy-test";
  if (!/^[A-Za-z0-9._-]+$/u.test(sshHost) || sshHost.startsWith("-")) {
    throw new Error(`Invalid --ssh-host: ${sshHost}`);
  }
  const remoteRoot = map.get("--remote-root") ?? "/sas/tiangz-b1-soak";
  if (!/^\/[A-Za-z0-9._/-]+$/u.test(remoteRoot) || remoteRoot.includes("..") || remoteRoot === "/" || remoteRoot === "/sas") {
    throw new Error(`Invalid or unsafe --remote-root: ${remoteRoot}`);
  }
  const topology = map.get("--topology") ?? "single-process";
  if (!["single-process", "multi-process"].includes(topology)) {
    throw new Error("--topology must be single-process or multi-process");
  }
  const profile = map.get("--profile") ?? "release";
  if (!["debug", "release"].includes(profile)) {
    throw new Error("--profile must be debug or release");
  }
  const zonePreset = map.get("--zone-preset") ?? "2x2";
  if (!["2x2", "12z"].includes(zonePreset)) {
    throw new Error("--zone-preset must be 2x2 or 12z");
  }
  const hours = Number(map.get("--hours") ?? 2);
  const players = Math.floor(Number(map.get("--players") ?? 24));
  const epochSeconds = Math.floor(Number(map.get("--epoch-seconds") ?? 180));
  const defaultScaleDownEvery = hours >= 0.5 ? 6 : 0;
  const scaleDownEvery = Math.floor(Number(map.get("--scale-down-every") ?? defaultScaleDownEvery));
  const bootSettleRaw = map.get("--boot-settle-ms");
  const inZoneDwellRaw = map.get("--in-zone-dwell-ms");
  const inZoneMoveRaw = map.get("--in-zone-move-ms");
  const crossMoveRaw = map.get("--cross-move-ms");
  const patrolPauseRaw = map.get("--patrol-pause-ms");
  const bootSettleMs = bootSettleRaw !== undefined ? Math.max(0, Math.floor(Number(bootSettleRaw))) : undefined;
  const inZoneDwellMs = inZoneDwellRaw !== undefined ? Math.max(0, Math.floor(Number(inZoneDwellRaw))) : undefined;
  const inZoneMoveMs = inZoneMoveRaw !== undefined ? Math.max(150, Math.floor(Number(inZoneMoveRaw))) : undefined;
  const crossMoveMs = crossMoveRaw !== undefined ? Math.max(150, Math.floor(Number(crossMoveRaw))) : undefined;
  const patrolPauseMs = patrolPauseRaw !== undefined ? Math.max(200, Math.floor(Number(patrolPauseRaw))) : undefined;
  const shardSoftRaw = map.get("--shard-soft-cap");
  const shardHardRaw = map.get("--shard-hard-cap");
  const shardSoftCap = shardSoftRaw ? Math.floor(Number(shardSoftRaw)) : undefined;
  const shardHardCap = shardHardRaw ? Math.floor(Number(shardHardRaw)) : undefined;
  const cpus = Number(map.get("--cpus") ?? 8);
  const memory = map.get("--memory") ?? "4g";
  if (!Number.isFinite(hours) || hours <= 0 || hours > 720) throw new Error("--hours must be in (0, 720]");
  if (!Number.isSafeInteger(players) || players < 2 || players > 2000) throw new Error("--players must be 2..2000");
  if (!Number.isSafeInteger(epochSeconds) || epochSeconds < 15 || epochSeconds > 3600) throw new Error("--epoch-seconds must be 15..3600");
  if (!Number.isSafeInteger(scaleDownEvery) || scaleDownEvery < 0 || scaleDownEvery > 100) throw new Error("--scale-down-every must be 0..100");
  if (shardSoftCap !== undefined && (!Number.isSafeInteger(shardSoftCap) || shardSoftCap < 1 || shardSoftCap > 2000)) throw new Error("--shard-soft-cap must be 1..2000");
  if (shardHardCap !== undefined && (!Number.isSafeInteger(shardHardCap) || shardHardCap < 1 || shardHardCap > 2000)) throw new Error("--shard-hard-cap must be 1..2000");
  if (shardSoftCap !== undefined && shardHardCap !== undefined && shardSoftCap > shardHardCap) throw new Error("--shard-soft-cap must be <= --shard-hard-cap");
  if (!Number.isFinite(cpus) || cpus < 1 || cpus > 32) throw new Error("--cpus must be 1..32");
  if (!/^[1-9][0-9]*[mg]$/u.test(memory)) throw new Error(`Invalid --memory: ${memory}`);
  return {
    action,
    profile,
    sshHost,
    remoteRoot,
    zonePreset,
    hours,
    players,
    epochSeconds,
    scaleDownEvery,
    bootSettleMs,
    inZoneDwellMs,
    inZoneMoveMs,
    crossMoveMs,
    patrolPauseMs,
    shardSoftCap,
    shardHardCap,
    cpus,
    memory,
    topology,
    injectFaults: flags.has("--inject-faults"),
    jsonOnly: flags.has("--json"),
    confirm: map.get("--confirm"),
  };
}
