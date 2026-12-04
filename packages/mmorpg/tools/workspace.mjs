import path from "node:path";
import { spawnSync } from "node:child_process";

const root = path.resolve(import.meta.dirname, "..");
const examples = path.resolve(root, "../..");
const engine = path.resolve(process.env.TIANGZ_ENGINE_ROOT ?? path.join(examples, "../TiangZ"));
const action = process.argv[2];
if (!["setup", "build", "check", "start", "start-seamless", "smoke"].includes(action)) throw new Error(`Unknown MMORPG action: ${action}`);
const modules = path.join(root, "modules");
const configFile = action === "start-seamless"
  ? path.join(root, "configs/local/seamless-world.json")
  : path.join(root, "configs/local/all-in-one.json");
const args = ["--modules-dir", modules, "--out-dir", path.join(root, "dist"), "--runtime-root", root,
  "--config", configFile];
const env = { ...process.env, TIANGZ_MODULES_DIR: modules };
function run(file, parameters) {
  const result = spawnSync(process.execPath, [file, ...parameters], { cwd: root, env, stdio: "inherit", windowsHide: true });
  if (result.error || result.status !== 0) throw result.error ?? new Error(`${file} failed (${result.status})`);
}
function server(command) { run(path.join(examples, "tools/server.mjs"), [command, ...args]); }
const packCheckFlag = ["setup", "build"].includes(action) ? [] : ["--check"];
run(path.join(root, "tools/map_deployment.mjs"), packCheckFlag);
run(path.join(root, "tools/map_deployment.mjs"), [
  "--input", path.join(root, "configs/local/seamless-map-deployment.json"),
  "--output", path.join(root, "configs/local/seamless-map-deployment/runtime.pack.json"),
  ...packCheckFlag,
]);
run(path.join(root, "tools/world_topology.mjs"), packCheckFlag);
if (action === "setup" || action === "build") {
  for (const name of ["mmorpg", "bench"]) run(path.join(engine, "tools/link_game_module.mjs"),
    ["--source", path.join(examples, "modules", name), "--modules-dir", modules, "--name", name]);
  server(action === "setup" ? "prepare" : "build");
  if (action === "build") server("native-build");
} else if (action === "smoke") {
  run(path.join(examples, "tools/runtime_smoke.mjs"), ["--project", root]);
} else if (action === "start-seamless") {
  console.log("[mmorpg-seamless] World 1 (2D): Map 1 (origin 0,0) + Map 2 (origin 104,0), seam worldX=52 | World 2 (3D): Map 100 (origin 0,0) + Map 101 (origin 38,0), seam worldX=19");
  console.log("[mmorpg-seamless] LoginMgr 127.0.0.1:7000 | Pixi 2D & Cocos3D 3.8.8 both supported out-of-the-box!");
  console.log("[mmorpg-seamless] Tip: Dynamic sharding activates ~15s after boot (soft=2, hard=4); static cross-MapHost handoff works immediately from t=0s.");
  server("start");
} else server(action);
