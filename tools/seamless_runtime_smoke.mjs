import { mkdtemp, mkdir, readFile, writeFile, cp } from "node:fs/promises";
import { createHash } from "node:crypto";
import { createServer } from "node:net";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";
import path from "node:path";
import os from "node:os";
import { build } from "esbuild";

const examples = path.resolve(import.meta.dirname, "..");
const args = process.argv.slice(2);
const verbose = args.includes("--verbose");
const jsonOnly = args.includes("--json");
const filtered = args.filter((arg) => arg !== "--verbose" && arg !== "--json");
if (filtered.length && (filtered.length !== 2 || filtered[0] !== "--project" || !filtered[1])) {
  throw new Error("Usage: node tools/seamless_runtime_smoke.mjs [--project <package-root>] [--verbose] [--json]");
}
const root = filtered.length ? path.resolve(filtered[1]) : path.join(examples, "packages/mmorpg");
const engine = path.resolve(process.env.TIANGZ_ENGINE_ROOT ?? path.join(examples, "../TiangZ"));

const { loadGameModuleCatalog } = await import(pathToFileURL(path.join(engine, "tools/game_module_catalog.mjs")));
const { moduleNativeFingerprint } = await import(pathToFileURL(path.join(engine, "tools/module_native.mjs")));
const catalog = await loadGameModuleCatalog({ projectRoot: engine, modulesDirectory: path.join(root, "modules") });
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

const temporary = await mkdtemp(path.join(os.tmpdir(), "tiangz-seamless-smoke-"));
await mkdir(path.join(temporary, "configs"));
await cp(path.join(root, "dist"), path.join(temporary, "dist"), {
  recursive: true,
  filter: (source) => !source.includes(`${path.sep}coverage`),
});
await cp(path.join(root, "navigation"), path.join(temporary, "navigation"), { recursive: true });

const config = JSON.parse(await readFile(path.join(root, "configs/local/seamless-world.json"), "utf8"));
if (config.process.dataPacks?.sources) {
  config.process.dataPacks.sources = config.process.dataPacks.sources.map((source) =>
    path.resolve(root, "configs/local", source),
  );
}
const expectedPacks = await Promise.all(
  (config.process.dataPacks?.sources ?? []).map(async (source) => {
    const bytes = await readFile(source);
    const pack = JSON.parse(bytes.toString("utf8"));
    return { id: pack.id, ownerModuleId: pack.ownerModuleId, fileHash: createHash("sha256").update(bytes).digest("hex") };
  }),
);
assert.equal(expectedPacks.length, 2, "seamless-world.json must mount map-deployment and world-topology data packs");

config.process.name = "mmorpg-seamless-b1-smoke";
config.process.identity.workerId = 92;
config.process.logging.file.enabled = false;
config.process.logging.filter = "info,tiangz::metrics=warn,tiangz::latency=warn";
delete config.process.debug;
config.process.observability = { health: { ip: "127.0.0.1", port: await freePort() } };
for (const scene of config.scenes) {
  scene.port = await freePort();
}

const startup = path.join(temporary, "seamless-smoke.json");
await writeFile(startup, JSON.stringify(config));
await build({
  entryPoints: [path.join(examples, "tools/seamless_client_smoke.ts")],
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node24",
  outfile: path.join(temporary, "seamless_client.cjs"),
});

let logs = "";
let exited = false;
const child = spawn(binary, [`--runtime-root=${temporary}`, startup], {
  cwd: temporary,
  windowsHide: true,
  env: { ...process.env, TIANGZ_WATCHER_CONTROL: "stdin" },
  stdio: ["pipe", "pipe", "pipe"],
});
const completion = new Promise((resolve) => {
  child.once("exit", (code) => {
    exited = true;
    resolve(code);
  });
  child.once("error", (error) => {
    logs += error.message;
    exited = true;
    resolve(-1);
  });
});
child.stdout.on("data", (data) => {
  logs += data;
});
child.stderr.on("data", (data) => {
  logs += data;
});

let smokeSummary;
try {
  const deadline = Date.now() + 30_000;
  while (true) {
    if (exited || Date.now() > deadline) {
      throw new Error(`Seamless server failed to become ready\n${tailLines(logs, 20)}`);
    }
    try {
      const response = await fetch(`http://127.0.0.1:${config.process.observability.health.port}/ready`, {
        signal: AbortSignal.timeout(500),
      });
      if (response.ok) break;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  const identityResponse = await fetch(`http://127.0.0.1:${config.process.observability.health.port}/runtime-identity`, {
    signal: AbortSignal.timeout(3_000),
  });
  assert.equal(identityResponse.status, 200);
  const identity = await identityResponse.json();
  assert.equal(identity.process, config.process.name);
  assert.deepEqual(identity.dataPacks, expectedPacks);
  await writeFile(path.join(temporary, "runtime-identity.json"), `${JSON.stringify(identity, null, 2)}\n`);

  const probeArgs = [path.join(temporary, "seamless_client.cjs"), "127.0.0.1", String(config.scenes[0].port)];
  if (verbose) probeArgs.push("--verbose");
  let probeStdout = "";
  let probeStderr = "";
  const probe = spawn(process.execPath, probeArgs, {
    cwd: temporary,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  probe.stdout.on("data", (chunk) => {
    const text = chunk.toString("utf8");
    probeStdout += text;
    if (verbose && !jsonOnly) process.stdout.write(text);
  });
  probe.stderr.on("data", (chunk) => {
    probeStderr += chunk.toString("utf8");
  });
  const timeout = setTimeout(() => probe.kill(), 90_000);
  const result = await new Promise((resolve, reject) => {
    probe.once("exit", resolve);
    probe.once("error", reject);
  }).finally(() => clearTimeout(timeout));

  if (result !== 0) {
    throw new Error(
      `Seamless client smoke failed (${result})\nSTDOUT:\n${tailLines(probeStdout, 20)}\nSTDERR:\n${tailLines(probeStderr, 20)}\nSERVER:\n${tailLines(logs, 20)}`,
    );
  }
  const summaryLine = probeStdout.split(/\r?\n/).findLast((line) => line.startsWith("SEAMLESS_SMOKE_RESULT "));
  assert.ok(summaryLine, "missing SEAMLESS_SMOKE_RESULT line from probe");
  smokeSummary = JSON.parse(summaryLine.slice("SEAMLESS_SMOKE_RESULT ".length));
  await writeFile(path.join(temporary, "seamless-smoke-summary.json"), `${JSON.stringify(smokeSummary, null, 2)}\n`);
} finally {
  if (!exited) child.stdin.end("shutdown\n");
  let forced = false;
  const timeout = setTimeout(() => {
    if (!exited) {
      forced = true;
      child.kill();
    }
  }, 15_000);
  const exitCode = await completion;
  clearTimeout(timeout);
  await writeFile(path.join(temporary, "runtime.log"), logs);
  await writeFile(path.join(temporary, "shutdown.json"), `${JSON.stringify({ exitCode, forced })}\n`);
  if (forced || exitCode !== 0) {
    throw new Error(`Seamless server did not shut down normally (forced=${forced}, exit=${exitCode})\n${tailLines(logs, 20)}`);
  }
}

const report = {
  status: "passed",
  artifactsDir: temporary,
  dataPacksVerified: expectedPacks.length,
  ...smokeSummary,
};
if (jsonOnly) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log(`[seamless-smoke] artifacts: ${temporary}`);
  console.log(
    `[seamless-smoke] PASS | 2D(${report.grid2dRoundTrip.initialHost}->${report.grid2dRoundTrip.zone2Host}->${report.grid2dRoundTrip.returnHost}) ` +
    `| 3D(Map100<->Map101 epochs=${report.navMesh3dRoundTrip.handoffEpochs.join(",")}) ` +
    `| Shards(channels=${report.dynamicSharding.playerChannels.join(",")}, reenter=Zone${report.dynamicSharding.recoveredMapId}#${report.dynamicSharding.recoveredChannelId})`,
  );
}

function tailLines(text, maxLines) {
  const lines = text.trim().split(/\r?\n/);
  if (lines.length <= maxLines) return lines.join("\n");
  return `[...omitted ${lines.length - maxLines} earlier lines]\n${lines.slice(-maxLines).join("\n")}`;
}

async function freePort() {
  const socket = createServer();
  await new Promise((resolve) => socket.listen(0, "127.0.0.1", resolve));
  const port = socket.address().port;
  await new Promise((resolve) => socket.close(resolve));
  return port;
}
