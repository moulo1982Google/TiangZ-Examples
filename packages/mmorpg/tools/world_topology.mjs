import { createHash } from "node:crypto";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { build } from "esbuild";

const packageRoot = path.resolve(import.meta.dirname, "..");
const examples = path.resolve(packageRoot, "../..");
const args = process.argv.slice(2);
const options = new Map();
for (let index = 0; index < args.length; index++) {
  const flag = args[index];
  if (!["--input", "--output", "--check"].includes(flag) || options.has(flag)) {
    throw new Error(`invalid world topology option: ${flag}`);
  }
  const value = flag === "--check" ? true : args[++index];
  if (!value || (typeof value === "string" && value.startsWith("--"))) {
    throw new Error(`${flag} requires a path`);
  }
  options.set(flag, value);
}

const input = path.resolve(options.get("--input") ?? path.join(packageRoot, "configs/local/seamless-world-topology.json"));
const output = path.resolve(options.get("--output") ?? path.join(packageRoot, "configs/local/world-topology/runtime.pack.json"));
if (input === output || path.basename(output) !== "runtime.pack.json") {
  throw new Error("output must be a separate runtime.pack.json file, as required by the host");
}

// 直接构建模块纯校验器，避免维护第二份拓扑校验规则或触发运行时初始化。
// Bundle the module's pure validator without duplicating topology rules or running gameplay startup.
const compiled = await build({
  entryPoints: [path.join(examples, "modules/mmorpg/src/model/world/WorldZoneTopology.ts")],
  bundle: true,
  write: false,
  platform: "node",
  format: "esm",
  target: "node20",
  logLevel: "silent",
});
const contracts = await import(`data:text/javascript;base64,${Buffer.from(compiled.outputFiles[0].contents).toString("base64")}`);
const payload = contracts.ValidateWorldTopologyPayload(JSON.parse(await readFile(input, "utf8")));
const payloadText = JSON.stringify(payload);
const pack = {
  formatVersion: 1,
  id: contracts.WORLD_TOPOLOGY_PACK_ID,
  ownerModuleId: contracts.WORLD_TOPOLOGY_OWNER,
  contentHash: createHash("sha256").update(payloadText).digest("hex"),
  source: path.relative(examples, input).replaceAll("\\", "/"),
  payload,
};
const text = `${JSON.stringify(pack, null, 2)}\n`;

if (options.has("--check")) {
  const existing = await readFile(output, "utf8").catch((error) => {
    throw new Error(`world topology pack is unavailable; run MMORPG setup/build (${error.code})`);
  });
  if (existing.replaceAll("\r\n", "\n") !== text) {
    throw new Error("world topology pack is stale; run MMORPG setup/build");
  }
} else {
  await mkdir(path.dirname(output), { recursive: true });
  await writeFile(output, text);
}
console.log(`[mmorpg-world-topology] ${options.has("--check") ? "checked" : "generated"} ${pack.id} ${pack.contentHash.slice(0, 12)}`);
