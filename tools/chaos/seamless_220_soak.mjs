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
    hours: opts.hours,
    players: opts.players,
    topology: opts.topology,
    epochSeconds: opts.epochSeconds,
    injectFaults: opts.injectFaults,
  },
  commands: {
    plan: "npm run soak:seamless:220",
    preflightReadOnly: "npm run soak:seamless:220 -- --check",
    stageAndBuildOn220: `npm run soak:seamless:220 -- --stage --confirm ${STAGE_CONFIRM}`,
    startLongHaulOn220: `npm run soak:seamless:220 -- --start --hours ${opts.hours} --players ${opts.players} --confirm ${START_CONFIRM}`,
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
  const qTiangZ = shQuote(`${opts.remoteRoot}/src/TiangZ`);
  const qExamples = shQuote(`${opts.remoteRoot}/src/TiangZ-Examples`);
  const qRuns = shQuote(`${opts.remoteRoot}/runs`);
  console.log(`[b1-220] Preparing isolated directory ${opts.remoteRoot}/src on ${opts.sshHost}...`);
  runSsh(opts.sshHost, `mkdir -p ${qTiangZ} ${qExamples} ${qRuns}`);
  await streamRepoTar(engine, opts.sshHost, `${opts.remoteRoot}/src/TiangZ`);
  await streamRepoTar(examples, opts.sshHost, `${opts.remoteRoot}/src/TiangZ-Examples`);
  console.log(`[b1-220] Building Linux MMORPG bundle & native binary inside isolated tiangz-linux-builder...`);
  const innerBuildScript = [
    "set -euo pipefail",
    "ln -sfn /opt/tiangz-deps/node_modules /soak/src/TiangZ/node_modules",
    "ln -sfn /opt/tiangz-deps/node_modules /soak/src/TiangZ-Examples/node_modules",
    "mkdir -p /soak/src/TiangZ/tools/third_party/luban",
    "rm -rf /soak/src/TiangZ/tools/third_party/luban/4.10.2",
    "ln -s /opt/tiangz/luban/4.10.2 /soak/src/TiangZ/tools/third_party/luban/4.10.2",
    "node tools/example_package.mjs setup --package mmorpg",
    "node tools/server.mjs build --modules-dir packages/mmorpg/modules --out-dir packages/mmorpg/dist --runtime-root packages/mmorpg --config packages/mmorpg/configs/local/seamless-world.json",
    "node tools/server.mjs native-build --modules-dir packages/mmorpg/modules --offline",
  ].join(" && ");
  const buildCmd = [
    "set -euo pipefail",
    "BUILDER_IMAGE=$(docker images --format '{{.Repository}}:{{.Tag}}' | grep '^tiangz-linux-builder:' | head -n 1)",
    `docker run --rm --init --network none -v ${shQuote(`${opts.remoteRoot}:/soak`)} -w /soak/src/TiangZ-Examples --entrypoint bash "$BUILDER_IMAGE" -lc ${shQuote(innerBuildScript)}`,
  ].join("; ");
  runSshInherit(opts.sshHost, buildCmd);
  console.log(`[b1-220] Stage & Linux build complete under ${opts.remoteRoot}`);
  process.exit(0);
}

if (opts.action === "start") {
  if (opts.confirm !== START_CONFIRM) {
    throw new Error(`Refusing --start without --confirm ${START_CONFIRM}`);
  }
  const runId = `b1-soak-${new Date().toISOString().replace(/[^0-9A-Za-z_-]/g, "-")}`;
  const totalSeconds = Math.max(60, Math.round(opts.hours * 3_600));
  const faultFlag = opts.injectFaults ? " --inject-faults" : "";
  const innerRunCmd =
    `exec node perf/chaos/run_seamless_b1_soak.mjs --run --topology ${opts.topology} ` +
    `--players ${opts.players} --seconds ${totalSeconds} --epoch-seconds ${opts.epochSeconds}${faultFlag} ` +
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
    `docker run -d --init --name ${CONTAINER_NAME} --network none -v ${shQuote(`${opts.remoteRoot}:/soak`)} -w /soak/src/TiangZ-Examples --entrypoint bash "$BUILDER_IMAGE" -lc ${shQuote(innerRunCmd)}`,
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
    `CUR=${qCurrent}`,
    "if [ -d \"$CUR\" ]; then",
    "  echo \"RUN_DIR=$(readlink -f \"$CUR\")\"",
    "  if [ -f \"$CUR/summary.json\" ]; then cat \"$CUR/summary.json\"; fi",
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

function streamRepoTar(localDir, host, remoteDir) {
  return new Promise((resolve, reject) => {
    const tarArgs = [
      "-cf", "-",
      "--exclude=.git",
      "--exclude=node_modules",
      "--exclude=target",
      "--exclude=temp",
      "--exclude=logs",
      "--exclude=coverage",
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
  const hours = Number(map.get("--hours") ?? 4);
  const players = Math.floor(Number(map.get("--players") ?? 24));
  const epochSeconds = Math.floor(Number(map.get("--epoch-seconds") ?? 180));
  if (!Number.isFinite(hours) || hours <= 0 || hours > 720) throw new Error("--hours must be in (0, 720]");
  if (!Number.isSafeInteger(players) || players < 2 || players > 2000) throw new Error("--players must be 2..2000");
  if (!Number.isSafeInteger(epochSeconds) || epochSeconds < 15 || epochSeconds > 3600) throw new Error("--epoch-seconds must be 15..3600");
  return {
    action,
    sshHost,
    remoteRoot,
    hours,
    players,
    epochSeconds,
    topology,
    injectFaults: flags.has("--inject-faults"),
    jsonOnly: flags.has("--json"),
    confirm: map.get("--confirm"),
  };
}
