import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { spawnSync } from "node:child_process";
import { open, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { createInterface } from "node:readline/promises";
import { pathToFileURL } from "node:url";
import os from "node:os";
import path from "node:path";

// Worker thread fast-path: run isolated V8 hot-path kernel and exit immediately.
if (!isMainThread && parentPort && workerData?.kind === "tiangz-hotpath-probe") {
  runTiangzHotPathKernel(Math.min(80, Math.max(20, Math.floor(workerData.durationMs * 0.15))));
  const result = runTiangzHotPathKernel(workerData.durationMs);
  parentPort.postMessage(result);
  process.exit(0);
}

/**
 * 标准现代云主机单核（如 Xeon Ice Lake / EPYC Milan 约 3.0GHz）在该混合内核下的参考吞吐基线。
 * 实测锚点：Broadwell Xeon E5-2680 v4 (220) 约 2.68M ops/s (0.56x)，Ryzen 9 7950X 约 6.50M ops/s (1.36x)。
 */
export const REFERENCE_SINGLE_CORE_OPS_PER_SEC = 4_800_000;

/** 单个 TiangZ 进程（单 V8 Isolate 主线程 + Rust 异步线程）的推荐峰值安全负载上限（75% 单核）。 */
export const TARGET_SAFE_PROCESS_CPU_RATIO = 0.75;

const MAX_STDOUT_ITEMS_DEFAULT = 20;
const UNLIMITED_CGROUP_BYTES = 1n << 50n;

/**
 * 内置五大游戏品类单服健康生态基线与 TiangZ 进程承载模型。
 * 标准单核容量（stdCoreCap）均定义在 S_1core = 1.00 且单进程 CPU <= 75% 安全水位下。
 * shortcut: static empirical PCU/core & MB/PCU coefficients anchored on B1 soak, recalibrate if gameplay tick Hz or AOI radius changes
 */
export const GENRE_PRESETS = Object.freeze({
  slg: Object.freeze({
    id: "slg",
    name: "SLG Season Sandbox Strategy (4X / Three Kingdoms)",
    nameZh: "SLG 赛季制沙盘策略（率土 / 三战 / 苟道三国类）",
    recommendedDauPerRealm: 4_000,
    recommendedDauRange: [3_000, 5_000],
    pcuPerDauRatio: 0.22,
    launchSurgeMultiplier: 1.5,
    ecologyNote: "Needs active alliances for multi-state diplomacy & siege wars; <2500 DAU risks single-guild monopoly.",
    ecologyNoteZh: "需足够活跃联盟支撑多州外交与皇城争夺；低于 2500 DAU 易出现单盟垄断鬼服。",
    bottleneckSummary: "Unshardable single-world sandbox (Realm single-core bound) + mass siege battle spikes + heavy DB commits.",
    bottleneckSummaryZh: "全服同沙盘强一致不可分线（Realm 单核受限）+ 攻城集结战报结算尖峰 + 高频事务落盘。",
    canShardWorld: false,
    stdCoreRealmPcuCap: 1_250,
    stdCoreBattlePcuCap: 900,
    stdCoreGatePcuCap: 2_200,
    stdCoreControlPcuCap: 3_500,
    baseProcessMemMb: 115,
    realmStateMemMb: 320,
    perPcuMemMb: 0.45,
    dbCpuPerThousandPcu: 0.45,
    dbMemMbPerThousandPcu: 900,
  }),
  "mmorpg-seamless": Object.freeze({
    id: "mmorpg-seamless",
    name: "Seamless / Sharded Heavy MMORPG (Route B1 / Open World)",
    nameZh: "无缝大世界 / 分线重度 MMORPG（魔兽 / 逆水寒 / Route B1 类）",
    recommendedDauPerRealm: 10_000,
    recommendedDauRange: [8_000, 15_000],
    pcuPerDauRatio: 0.22,
    launchSurgeMultiplier: 1.5,
    ecologyNote: "Needs healthy auction-house economy, field encounters & 24/7 dungeon LFG; scales horizontally via Zones/shards.",
    ecologyNoteZh: "需拍卖行经济流通、野外偶遇与全天候副本组队池；可通过多 Zone + 动态分片水平扩展。",
    bottleneckSummary: "20Hz fixed physics/nav tick + AOI broadcast fan-out + cross-zone seamless handoffs.",
    bottleneckSummaryZh: "20Hz 固定物理/寻路帧 + AOI 视野广播扇出 + 跨 Zone 无缝迁移事务（CPU 与带宽密集）。",
    canShardWorld: true,
    // Anchored on 220 (Xeon E5-2680 v4, S_1core~0.53) carrying ~512 active players at ~75% 1-core CPU -> ~960 at S_1core=1.00.
    stdCoreMapHostPcuCap: 960,
    stdCoreGatePcuCap: 2_000,
    stdCoreControlPcuCap: 4_000,
    baseProcessMemMb: 120,
    realmStateMemMb: 180,
    perPcuMemMb: 0.55,
    dbCpuPerThousandPcu: 0.35,
    dbMemMbPerThousandPcu: 750,
  }),
  "idle-rpg": Object.freeze({
    id: "idle-rpg",
    name: "Idle Card / High-Density Roll-Server RPG (AFK / Gacha)",
    nameZh: "放置卡牌 / 挂机滚服 RPG（剑与远征 / 咸鱼 / 寻道类）",
    recommendedDauPerRealm: 2_000,
    recommendedDauRange: [1_500, 3_000],
    pcuPerDauRatio: 0.10,
    launchSurgeMultiplier: 1.6,
    ecologyNote: "Leaderboard-driven small realms; typically packed at high density (10-50 realms per machine).",
    ecologyNoteZh: "冲榜竞争型小服生态，单服人数不宜过多，通常单机高密度滚服部署（10-50 服）。",
    bottleneckSummary: "No 20Hz physics or field AOI; async RPC + leaderboard settlement; per-process base RAM matters most.",
    bottleneckSummaryZh: "无 20Hz 物理帧与全图 AOI，纯异步 RPC + 榜单结算；进程底噪内存比单核 CPU 更敏感。",
    canShardWorld: false,
    stdCoreAllInOnePcuCap: 2_600,
    stdCoreGatePcuCap: 3_000,
    stdCoreControlPcuCap: 5_000,
    baseProcessMemMb: 110,
    realmStateMemMb: 65,
    perPcuMemMb: 0.25,
    dbCpuPerThousandPcu: 0.30,
    dbMemMbPerThousandPcu: 600,
  }),
  "room-arena": Object.freeze({
    id: "room-arena",
    name: "Matchmaking Arena / Extraction / Party (MOBA / BR)",
    nameZh: "房间制竞技 / 搜打撤 / 派对休闲（MOBA / 吃鸡 / 猛兽派对类）",
    recommendedDauPerRealm: 30_000,
    recommendedDauRange: [20_000, 50_000],
    pcuPerDauRatio: 0.18,
    launchSurgeMultiplier: 1.4,
    ecologyNote: "Usually 1 regional matchmaking pool (realms=1); <20k DAU causes slow off-peak ranked queues.",
    ecologyNoteZh: "通常采用全服匹配大区制（realms=1）；低于 2 万 DAU 则非黄金时段段位匹配等待过长。",
    bottleneckSummary: "Lightweight lobby + high-tick KCP/state room matches; scales statelessly across BattleHost workers.",
    bottleneckSummaryZh: "大厅轻、对局房间高频状态/KCP 同步重；天然按对局房间（DynamicMap）无状态水平扩缩。",
    canShardWorld: true,
    stdCoreBattleHostPcuCap: 650,
    stdCoreGatePcuCap: 2_200,
    stdCoreControlPcuCap: 5_000,
    baseProcessMemMb: 115,
    realmStateMemMb: 150,
    perPcuMemMb: 0.40,
    dbCpuPerThousandPcu: 0.25,
    dbMemMbPerThousandPcu: 550,
  }),
  "social-sim": Object.freeze({
    id: "social-sim",
    name: "Cozy Social Sim / UGC Home Town (1-16p Islands)",
    nameZh: "社交模拟经营 / UGC 家园小镇（动森 / 星露谷联机 / 派对岛类）",
    recommendedDauPerRealm: 6_000,
    recommendedDauRange: [5_000, 10_000],
    pcuPerDauRatio: 0.15,
    launchSurgeMultiplier: 1.4,
    ecologyNote: "Relies on friend visits, market trading & town plazas; spawns many tiny 1-16p private home instances.",
    ecologyNoteZh: "依赖好友串门、交易集市与派对广场活跃度；大量 1-16 人私有家园动态实例。",
    bottleneckSummary: "Light CPU per instance, higher RAM footprint from many micro-instances (relies on idleTimeoutMs unload).",
    bottleneckSummaryZh: "单实例 CPU 轻，但海量微小家园实例占内存高，依赖空闲实例自动卸载（idleTimeoutMs）。",
    canShardWorld: true,
    stdCoreMapHostPcuCap: 1_350,
    stdCoreGatePcuCap: 2_200,
    stdCoreControlPcuCap: 4_500,
    baseProcessMemMb: 120,
    realmStateMemMb: 200,
    perPcuMemMb: 0.85,
    dbCpuPerThousandPcu: 0.35,
    dbMemMbPerThousandPcu: 800,
  }),
});

/**
 * Pure language selector: prefer Chinese ("zh") whenever the OS has Chinese UI/locale support AND
 * the active console can render UTF-8 CJK cleanly; otherwise fall back to 7-bit ASCII English ("en").
 */
export function resolvePreferredLanguage({
  explicitLang = null,
  platform = process.platform,
  env = process.env,
  winPreferredUiLangs = "",
  winInstallLang = "",
  winAcp = "",
  winOemCp = "",
  posixInstalledLocales = "",
  macAppleLanguages = "",
} = {}) {
  const forced = String(explicitLang ?? env.TIANGZ_LANG ?? "").trim().toLowerCase();
  if (forced === "zh" || forced.startsWith("zh-") || forced.startsWith("zh_")) return "zh";
  if (forced === "en" || forced.startsWith("en-") || forced.startsWith("en_")) return "en";

  if (platform === "win32") {
    const uiTokens = String(winPreferredUiLangs ?? "")
      .toLowerCase()
      .split(/\\0|[\s,;]+/)
      .filter(Boolean);
    const acp = String(winAcp ?? "").trim();
    const oemcp = String(winOemCp ?? "").trim();
    const installLang = String(winInstallLang ?? "").trim().toLowerCase();
    const modernUtf8Terminal = Boolean(env.WT_SESSION || env.TERM_PROGRAM);
    const consoleSupportsCjk =
      modernUtf8Terminal ||
      ["936", "950", "65001"].includes(acp) ||
      ["936", "950", "65001"].includes(oemcp);

    const hasChineseOsLang =
      uiTokens.length > 0
        ? uiTokens.some((t) => t === "zh" || t.startsWith("zh-") || t.startsWith("zh_"))
        : ["936", "950"].includes(acp) ||
          ["936", "950"].includes(oemcp) ||
          ["0804", "0404", "0c04", "1004"].includes(installLang);

    return hasChineseOsLang && consoleSupportsCjk ? "zh" : "en";
  }

  const lcAll = String(env.LC_ALL ?? "").trim();
  const lcMsg = String(env.LC_MESSAGES ?? "").trim();
  const language = String(env.LANGUAGE ?? "").trim();
  const lang = String(env.LANG ?? "").trim();
  const activeCharmapSource = lcAll || lang;

  if (/^(C|POSIX)$/i.test(activeCharmapSource)) {
    return "en";
  }

  const envTokens = [lcAll, lcMsg, language, lang]
    .filter(Boolean)
    .join(":")
    .toLowerCase()
    .split(/[:\s,;]+/);
  if (envTokens.some((t) => t === "zh" || t.startsWith("zh_") || t.startsWith("zh-") || t.startsWith("zh."))) {
    return "zh";
  }

  if (platform === "darwin" && /\bzh([_-][a-z]+)?\b/i.test(String(macAppleLanguages ?? ""))) {
    return "zh";
  }

  if (
    String(posixInstalledLocales ?? "")
      .toLowerCase()
      .split(/\r?\n/)
      .some((line) => /^zh_[a-z]+\.utf-?8$/i.test(line.trim()))
  ) {
    return "zh";
  }

  return "en";
}

function runQuickCmd(cmd, args) {
  try {
    const res = spawnSync(cmd, args, { encoding: "utf8", timeout: 1_500, windowsHide: true });
    return res.status === 0 ? String(res.stdout ?? "") : "";
  } catch {
    return "";
  }
}

export function detectPreferredLanguage(explicitLang = null) {
  const forced = String(explicitLang ?? process.env.TIANGZ_LANG ?? "").trim().toLowerCase();
  if (forced && forced !== "auto") {
    return resolvePreferredLanguage({ explicitLang: forced });
  }
  if (process.platform === "win32") {
    const uiOut = runQuickCmd("reg.exe", ["query", "HKCU\\Control Panel\\Desktop", "/v", "PreferredUILanguages"]);
    const cpOut = runQuickCmd("reg.exe", [
      "query",
      "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Nls\\CodePage",
    ]);
    const uiMatch = /PreferredUILanguages\s+REG_[A-Z_]+\s+([^\r\n]+)/i.exec(uiOut);
    const acpMatch = /^\s*ACP\s+REG_SZ\s+(\S+)/im.exec(cpOut);
    const oemMatch = /^\s*OEMCP\s+REG_SZ\s+(\S+)/im.exec(cpOut);
    let winInstallLang = "";
    if (!uiMatch && (acpMatch?.[1] === "65001" || oemMatch?.[1] === "65001")) {
      const langOut = runQuickCmd("reg.exe", [
        "query",
        "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Nls\\Language",
        "/v",
        "InstallLanguage",
      ]);
      winInstallLang = (/InstallLanguage\s+REG_SZ\s+(\S+)/i.exec(langOut)?.[1] ?? "").trim();
    }
    return resolvePreferredLanguage({
      platform: "win32",
      env: process.env,
      winPreferredUiLangs: uiMatch?.[1]?.trim() ?? "",
      winAcp: acpMatch?.[1]?.trim() ?? "",
      winOemCp: oemMatch?.[1]?.trim() ?? "",
      winInstallLang,
    });
  }
  if (process.platform === "darwin") {
    const macAppleLanguages = runQuickCmd("defaults", ["read", "-g", "AppleLanguages"]);
    return resolvePreferredLanguage({ platform: "darwin", env: process.env, macAppleLanguages });
  }
  const posixInstalledLocales = runQuickCmd("locale", ["-a"]);
  return resolvePreferredLanguage({ platform: process.platform, env: process.env, posixInstalledLocales });
}

function ensureWindowsUtf8Console(lang) {
  if (process.platform === "win32" && lang === "zh") {
    try {
      spawnSync("chcp.com", ["65001"], { stdio: "ignore", windowsHide: true });
    } catch {}
  }
}

/** 解析 Linux cpuset 格式（如 "0-3,8-11,14" -> 9）。 */
export function parseCpuListSpec(spec) {
  if (typeof spec !== "string" || !spec.trim()) return null;
  let count = 0;
  for (const part of spec.trim().split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const range = /^(\d+)-(\d+)$/.exec(trimmed);
    if (range) {
      const start = Number(range[1]);
      const end = Number(range[2]);
      if (end >= start) count += end - start + 1;
    } else if (/^\d+$/.test(trimmed)) {
      count += 1;
    } else {
      return null;
    }
  }
  return count > 0 ? count : null;
}

/**
 * 纯函数解析 Linux cgroup v1/v2 与 /proc/meminfo 真实配额，识破容器内 os.cpus()/MemTotal 假象。
 */
export function parseLinuxCgroupLimits({
  hostLogicalCpus,
  meminfoText = "",
  cgroupV2CpuMax = null,
  cgroupV2Cpuset = null,
  cgroupV2MemMax = null,
  cgroupV2MemCurrent = null,
  cgroupV1QuotaUs = null,
  cgroupV1PeriodUs = null,
  cgroupV1Cpuset = null,
  cgroupV1MemLimit = null,
  cgroupV1MemUsage = null,
}) {
  const memMap = new Map();
  for (const line of meminfoText.split(/\r?\n/)) {
    const m = /^([A-Za-z_()]+):\s+(\d+)\s+kB/.exec(line.trim());
    if (m) memMap.set(m[1], Number(m[2]) * 1024);
  }
  const hostMemTotalBytes = memMap.get("MemTotal") ?? os.totalmem();
  const hostMemAvailableBytes = memMap.get("MemAvailable") ?? memMap.get("MemFree") ?? os.freemem();

  let cfsQuotaCores = null;
  if (typeof cgroupV2CpuMax === "string" && cgroupV2CpuMax.trim()) {
    const [quotaRaw, periodRaw] = cgroupV2CpuMax.trim().split(/\s+/);
    if (quotaRaw && quotaRaw !== "max") {
      const quota = Number(quotaRaw);
      const period = Number(periodRaw || 100_000);
      if (quota > 0 && period > 0) cfsQuotaCores = quota / period;
    }
  } else if (cgroupV1QuotaUs !== null && cgroupV1PeriodUs !== null) {
    const quota = Number(String(cgroupV1QuotaUs).trim());
    const period = Number(String(cgroupV1PeriodUs).trim());
    if (quota > 0 && period > 0) cfsQuotaCores = quota / period;
  }

  const cpusetCores = parseCpuListSpec(cgroupV2Cpuset) ?? parseCpuListSpec(cgroupV1Cpuset);

  let effectiveCpuLimit = hostLogicalCpus;
  if (cfsQuotaCores !== null) effectiveCpuLimit = Math.min(effectiveCpuLimit, cfsQuotaCores);
  if (cpusetCores !== null) effectiveCpuLimit = Math.min(effectiveCpuLimit, cpusetCores);

  let cgroupMemLimitBytes = null;
  let cgroupMemUsedBytes = 0;
  if (typeof cgroupV2MemMax === "string" && cgroupV2MemMax.trim() && cgroupV2MemMax.trim() !== "max") {
    try {
      const limitBig = BigInt(cgroupV2MemMax.trim());
      if (limitBig > 0n && limitBig < UNLIMITED_CGROUP_BYTES) {
        cgroupMemLimitBytes = Number(limitBig);
        cgroupMemUsedBytes = Number(String(cgroupV2MemCurrent ?? "0").trim()) || 0;
      }
    } catch {}
  } else if (cgroupV1MemLimit !== null && String(cgroupV1MemLimit).trim()) {
    try {
      const limitBig = BigInt(String(cgroupV1MemLimit).trim());
      if (limitBig > 0n && limitBig < UNLIMITED_CGROUP_BYTES) {
        cgroupMemLimitBytes = Number(limitBig);
        cgroupMemUsedBytes = Number(String(cgroupV1MemUsage ?? "0").trim()) || 0;
      }
    } catch {}
  }

  let effectiveMemAvailableBytes = hostMemAvailableBytes;
  if (cgroupMemLimitBytes !== null && cgroupMemLimitBytes < hostMemTotalBytes) {
    const cgroupRemaining = Math.max(0, cgroupMemLimitBytes - cgroupMemUsedBytes);
    effectiveMemAvailableBytes = Math.min(hostMemAvailableBytes, cgroupRemaining);
  }

  return {
    hostLogicalCpus,
    cfsQuotaCores: cfsQuotaCores !== null ? Math.round(cfsQuotaCores * 100) / 100 : null,
    cpusetCores,
    effectiveCpuLimit: Math.round(effectiveCpuLimit * 100) / 100,
    isCpuContainerCapped: effectiveCpuLimit < hostLogicalCpus - 0.01,
    hostMemTotalMb: Math.round(hostMemTotalBytes / (1024 * 1024)),
    hostMemAvailableMb: Math.round(hostMemAvailableBytes / (1024 * 1024)),
    cgroupMemLimitMb:
      cgroupMemLimitBytes !== null && cgroupMemLimitBytes < hostMemTotalBytes
        ? Math.round(cgroupMemLimitBytes / (1024 * 1024))
        : null,
    effectiveMemAvailableMb: Math.round(effectiveMemAvailableBytes / (1024 * 1024)),
    isMemContainerCapped: cgroupMemLimitBytes !== null && cgroupMemLimitBytes < hostMemTotalBytes,
  };
}

/** 解析两次 /proc/stat 快照之间的宿主机 CPU %steal（识别超卖虚拟机争抢）。 */
export function computeLinuxStealPercent(statBefore, statAfter) {
  const parseCpuLine = (text) => {
    const line = String(text ?? "").split(/\r?\n/).find((l) => l.startsWith("cpu "));
    if (!line) return null;
    const nums = line.trim().split(/\s+/).slice(1).map(Number);
    return nums.length >= 8 && nums.every(Number.isFinite) ? nums : null;
  };
  const a = parseCpuLine(statBefore);
  const b = parseCpuLine(statAfter);
  if (!a || !b) return 0;
  const totalDelta = b.reduce((s, v) => s + v, 0) - a.reduce((s, v) => s + v, 0);
  const stealDelta = (b[7] ?? 0) - (a[7] ?? 0);
  if (totalDelta <= 0 || stealDelta <= 0) return 0;
  return Math.round((stealDelta / totalDelta) * 10_000) / 100;
}

/**
 * TiangZ 代表性单核热路径微基准内核（纯 JS + Uint8Array + BigInt Map + AOI 网格差分 + 短命对象 GC）：
 * 贴合真实 V8 Isolate 执行特征，而非纯浮点/哈希跑分。
 */
export function runTiangzHotPathKernel(durationMs = 1_200) {
  const routes = new Map();
  const gridCells = new Map();
  for (let i = 1; i <= 2_048; i += 1) {
    const charId = BigInt(100_000 + i);
    const gx = (i * 7) % 16;
    const gz = (i * 13) % 16;
    routes.set(charId, { unitId: i, mapInstanceId: BigInt((i % 12) + 1), gx, gz, seq: 0 });
    const cellKey = (gx << 8) | gz;
    let bucket = gridCells.get(cellKey);
    if (!bucket) {
      bucket = [];
      gridCells.set(cellKey, bucket);
    }
    bucket.push(i);
  }

  const frameBuf = new Uint8Array(96);
  const deadline = performance.now() + durationMs;
  const started = performance.now();
  let iterations = 0;
  let checksum = 0;

  while (performance.now() < deadline) {
    for (let step = 0; step < 250; step += 1) {
      const idx = ((iterations + step) % 2_048) + 1;
      const charId = BigInt(100_000 + idx);
      const entry = routes.get(charId);
      entry.seq += 1;

      // 1) Simulate varint + protobuf wire encode & decode
      let offset = 0;
      let v = entry.unitId ^ (entry.seq << 4);
      while (v >= 0x80) {
        frameBuf[offset++] = (v & 0x7f) | 0x80;
        v >>>= 7;
      }
      frameBuf[offset++] = v;
      const newX = (entry.gx + 1) & 15;
      const newZ = (entry.gz + (step & 1)) & 15;
      frameBuf[offset++] = newX;
      frameBuf[offset++] = newZ;

      let decoded = 0;
      let shift = 0;
      let pos = 0;
      while (pos < offset - 2) {
        const b = frameBuf[pos++];
        decoded |= (b & 0x7f) << shift;
        if ((b & 0x80) === 0) break;
        shift += 7;
      }

      // 2) Simulate AOI grid bucket migration + 3x3 Chebyshev observer scan + short-lived batch object
      const oldCell = (entry.gx << 8) | entry.gz;
      const nextCell = (newX << 8) | newZ;
      if (oldCell !== nextCell) {
        const oldArr = gridCells.get(oldCell);
        if (oldArr) {
          const at = oldArr.indexOf(entry.unitId);
          if (at >= 0) {
            oldArr[at] = oldArr[oldArr.length - 1];
            oldArr.pop();
          }
        }
        let nextArr = gridCells.get(nextCell);
        if (!nextArr) {
          nextArr = [];
          gridCells.set(nextCell, nextArr);
        }
        nextArr.push(entry.unitId);
        entry.gx = newX;
        entry.gz = newZ;
      }

      const recipients = [];
      for (let dx = -1; dx <= 1; dx += 1) {
        for (let dz = -1; dz <= 1; dz += 1) {
          const neighbors = gridCells.get(((newX + dx) << 8) | (newZ + dz));
          if (neighbors) {
            for (let k = 0; k < neighbors.length && recipients.length < 16; k += 1) {
              recipients.push(neighbors[k]);
            }
          }
        }
      }
      checksum = (checksum + decoded + recipients.length) | 0;
    }
    iterations += 250;
  }

  const elapsedSec = Math.max(0.001, (performance.now() - started) / 1_000);
  return {
    iterations,
    elapsedMs: Math.round(elapsedSec * 1_000),
    opsPerSec: Math.round(iterations / elapsedSec),
    checksum,
  };
}

function readOptionalTextSync(filePath) {
  try {
    return readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

/** 采集当前运行环境（物理机 / 虚拟机 / Docker 容器）、CPU 型号、NUMA、句柄与真实配额。 */
export async function detectEnvironment() {
  const cpus = os.cpus();
  const hostLogicalCpus = Math.max(1, cpus.length);
  const cpuModel = cpus[0]?.model?.trim() || "Unknown CPU";
  const isLinux = process.platform === "linux";

  let envType = "baremetal-or-host";
  let physicalCores = null;
  let numaNodes = 1;
  let maxOpenFiles = null;
  let limits;

  if (isLinux) {
    const cgroupProc1 = readOptionalTextSync("/proc/1/cgroup") ?? "";
    const inContainer =
      existsSync("/.dockerenv") ||
      existsSync("/run/.containerenv") ||
      /docker|containerd|kubepods|lxc/i.test(cgroupProc1);
    const cpuinfo = readOptionalTextSync("/proc/cpuinfo") ?? "";
    const hasHypervisorFlag = /^flags\s*:.*\bhypervisor\b/m.test(cpuinfo);
    if (inContainer) envType = "container";
    else if (hasHypervisorFlag) envType = "vm";
    else envType = "baremetal";

    // Count distinct (physical id, core id) pairs on x86 Linux
    const corePairs = new Set();
    let currentPkg = "0";
    for (const line of cpuinfo.split(/\r?\n/)) {
      const pkg = /^physical id\s*:\s*(\d+)/.exec(line);
      if (pkg) currentPkg = pkg[1];
      const cid = /^core id\s*:\s*(\d+)/.exec(line);
      if (cid) corePairs.add(`${currentPkg}:${cid[1]}`);
    }
    if (corePairs.size > 0) physicalCores = corePairs.size;

    try {
      const nodeDirs = (await readdir("/sys/devices/system/node")).filter((n) => /^node\d+$/.test(n));
      if (nodeDirs.length > 0) numaNodes = nodeDirs.length;
    } catch {}

    const procLimits = readOptionalTextSync("/proc/self/limits") ?? "";
    const nofileMatch = /^Max open files\s+(\S+)/m.exec(procLimits);
    if (nofileMatch) {
      maxOpenFiles = nofileMatch[1] === "unlimited" ? 1_048_576 : Number(nofileMatch[1]) || null;
    }

    limits = parseLinuxCgroupLimits({
      hostLogicalCpus,
      meminfoText: readOptionalTextSync("/proc/meminfo") ?? "",
      cgroupV2CpuMax: readOptionalTextSync("/sys/fs/cgroup/cpu.max"),
      cgroupV2Cpuset: readOptionalTextSync("/sys/fs/cgroup/cpuset.cpus.effective"),
      cgroupV2MemMax: readOptionalTextSync("/sys/fs/cgroup/memory.max"),
      cgroupV2MemCurrent: readOptionalTextSync("/sys/fs/cgroup/memory.current"),
      cgroupV1QuotaUs: readOptionalTextSync("/sys/fs/cgroup/cpu/cpu.cfs_quota_us"),
      cgroupV1PeriodUs: readOptionalTextSync("/sys/fs/cgroup/cpu/cpu.cfs_period_us"),
      cgroupV1Cpuset: readOptionalTextSync("/sys/fs/cgroup/cpuset/cpuset.cpus"),
      cgroupV1MemLimit: readOptionalTextSync("/sys/fs/cgroup/memory/memory.limit_in_bytes"),
      cgroupV1MemUsage: readOptionalTextSync("/sys/fs/cgroup/memory/memory.usage_in_bytes"),
    });
  } else {
    const availPar = typeof os.availableParallelism === "function" ? os.availableParallelism() : hostLogicalCpus;
    limits = {
      hostLogicalCpus,
      cfsQuotaCores: null,
      cpusetCores: null,
      effectiveCpuLimit: Math.min(hostLogicalCpus, availPar),
      isCpuContainerCapped: availPar < hostLogicalCpus,
      hostMemTotalMb: Math.round(os.totalmem() / (1024 * 1024)),
      hostMemAvailableMb: Math.round(os.freemem() / (1024 * 1024)),
      cgroupMemLimitMb: null,
      effectiveMemAvailableMb: Math.round(os.freemem() / (1024 * 1024)),
      isMemContainerCapped: false,
    };
  }

  return {
    platform: process.platform,
    arch: process.arch,
    nodeVersion: process.version,
    envType,
    cpuModel,
    physicalCores,
    numaNodes,
    maxOpenFiles,
    ...limits,
  };
}

function runWorkerProbe(durationMs) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), {
      workerData: { kind: "tiangz-hotpath-probe", durationMs },
    });
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", (code) => {
      if (code !== 0) reject(new Error(`probe worker exited with code ${code}`));
    });
  });
}

async function measureLoopbackTcpRttUs(rounds = 120) {
  const server = createServer((socket) => {
    socket.setNoDelay(true);
    socket.on("data", (chunk) => socket.write(chunk));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const samplesUs = [];
  try {
    const client = createConnection({ host: "127.0.0.1", port });
    client.setNoDelay(true);
    await new Promise((resolve, reject) => {
      client.once("connect", resolve);
      client.once("error", reject);
    });
    const payload = Buffer.alloc(64, 0x5a);
    for (let i = 0; i < rounds; i += 1) {
      const t0 = performance.now();
      await new Promise((resolve, reject) => {
        const onData = () => {
          client.off("error", onError);
          resolve();
        };
        const onError = (err) => {
          client.off("data", onData);
          reject(err);
        };
        client.once("data", onData);
        client.once("error", onError);
        client.write(payload);
      });
      if (i >= 10) samplesUs.push((performance.now() - t0) * 1_000);
    }
    client.destroy();
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  samplesUs.sort((a, b) => a - b);
  return {
    p50Us: Math.round(samplesUs[Math.floor(samplesUs.length * 0.5)] ?? 0),
    p99Us: Math.round(samplesUs[Math.min(samplesUs.length - 1, Math.floor(samplesUs.length * 0.99))] ?? 0),
  };
}

async function measureDiskFsyncMs(targetDir = os.tmpdir(), rounds = 20) {
  const tempPath = path.join(targetDir, `tiangz-advisor-fsync-${process.pid}-${Date.now()}.tmp`);
  const samplesMs = [];
  let handle = null;
  try {
    handle = await open(tempPath, "w+");
    const buf = Buffer.alloc(4096, 0x42);
    for (let i = 0; i < rounds; i += 1) {
      const t0 = performance.now();
      await handle.write(buf, 0, buf.length, 0);
      await handle.sync();
      if (i >= 2) samplesMs.push(performance.now() - t0);
    }
  } catch {
    return { p50Ms: null, p99Ms: null };
  } finally {
    if (handle) await handle.close().catch(() => undefined);
    await rm(tempPath, { force: true }).catch(() => undefined);
  }
  samplesMs.sort((a, b) => a - b);
  return {
    p50Ms: Math.round((samplesMs[Math.floor(samplesMs.length * 0.5)] ?? 0) * 100) / 100,
    p99Ms: Math.round((samplesMs[Math.min(samplesMs.length - 1, Math.floor(samplesMs.length * 0.99))] ?? 0) * 100) / 100,
  };
}

/** 执行三段式微基准：单核 V8 有效分、多 Isolate 并发扩展核数与偷取率、回环网络与磁盘 fsync。 */
export async function runHardwareProbe(options = {}) {
  const env = await detectEnvironment();
  const singleDurationMs = Math.max(250, Math.floor(options.singleDurationMs ?? 1_200));
  const multiDurationMs = Math.max(250, Math.floor(options.multiDurationMs ?? 1_200));
  const maxWorkers = Math.max(
    1,
    Math.min(
      64,
      Math.floor(options.maxProbeWorkers ?? Math.ceil(env.effectiveCpuLimit)),
    ),
  );

  // Stage 1: Single-Isolate score
  const single = await runWorkerProbe(singleDurationMs);
  const singleCoreScore = Math.round((single.opsPerSec / REFERENCE_SINGLE_CORE_OPS_PER_SEC) * 100) / 100;

  // Stage 2: Parallel N-Isolate throughput & VM steal check
  const statBefore = process.platform === "linux" ? readOptionalTextSync("/proc/stat") : null;
  const parallelResults = await Promise.all(
    Array.from({ length: maxWorkers }, () => runWorkerProbe(multiDurationMs)),
  );
  const statAfter = process.platform === "linux" ? readOptionalTextSync("/proc/stat") : null;
  const totalParallelOpsPerSec = parallelResults.reduce((sum, r) => sum + r.opsPerSec, 0);
  const rawParallelCores = totalParallelOpsPerSec / Math.max(1, single.opsPerSec);
  // If user capped maxProbeWorkers below effectiveCpuLimit, only report measured scaling over tested workers.
  const effectiveParallelCores = Math.round(Math.min(env.effectiveCpuLimit, rawParallelCores) * 100) / 100;
  const parallelEfficiency = Math.round((rawParallelCores / maxWorkers) * 100) / 100;
  const stealPercent = computeLinuxStealPercent(statBefore, statAfter);

  // Stage 3: Loopback RTT & Disk fsync
  const loopback = await measureLoopbackTcpRttUs();
  const diskFsync = await measureDiskFsyncMs();

  return {
    ...env,
    probe: {
      singleCoreOpsPerSec: single.opsPerSec,
      singleCoreScore,
      testedParallelWorkers: maxWorkers,
      totalParallelOpsPerSec,
      effectiveParallelCores,
      parallelEfficiency,
      stealPercent,
      loopbackRttP50Us: loopback.p50Us,
      loopbackRttP99Us: loopback.p99Us,
      diskFsyncP50Ms: diskFsync.p50Ms,
      diskFsyncP99Ms: diskFsync.p99Ms,
    },
  };
}

/**
 * 根据硬件探针画像与用户部署意图（品类、开服数、DB是否同机、稳态/开服期）推导推荐服务器拓扑。
 */
export function recommendTopology(hardware, intent = {}) {
  const lang = intent.lang === "zh" ? "zh" : "en";
  const zh = lang === "zh";
  const genreId = intent.genre ?? "mmorpg-seamless";
  const preset = GENRE_PRESETS[genreId];
  if (!preset) {
    throw new Error(`Unknown --genre '${genreId}'. Supported: ${Object.keys(GENRE_PRESETS).join(", ")}`);
  }

  const requestedRealms = Math.max(1, Math.floor(Number(intent.realms ?? 1)));
  const stage = intent.stage === "launch" ? "launch" : "steady";
  const coLocateDb = Boolean(intent.coLocateDb);
  const dauPerRealm = Math.max(50, Math.floor(Number(intent.dauPerRealm ?? preset.recommendedDauPerRealm)));
  const pcuRatio = Math.min(1, Math.max(0.01, Number(intent.pcuRatio ?? preset.pcuPerDauRatio)));
  const surge = stage === "launch" ? Number(intent.surgeMultiplier ?? preset.launchSurgeMultiplier) : 1.0;

  const pcuPerRealm = Math.max(10, Math.ceil(dauPerRealm * pcuRatio * surge));
  const totalTargetPcu = pcuPerRealm * requestedRealms;

  const s1 = Math.max(0.1, hardware.probe.singleCoreScore);
  const kEff = Math.max(0.5, hardware.probe.effectiveParallelCores);
  const availMemMb = Math.max(256, hardware.effectiveMemAvailableMb);

  const warnings = [];
  if (hardware.isCpuContainerCapped || hardware.isMemContainerCapped) {
    warnings.push(
      zh
        ? `检测到容器配额限制（可用核上限=${hardware.effectiveCpuLimit}/${hardware.hostLogicalCpus}，可用内存=${availMemMb}MB），已按容器真实配额而非宿主机总资源规划。`
        : `Container quota detected (CPU limit=${hardware.effectiveCpuLimit}/${hardware.hostLogicalCpus}, avail RAM=${availMemMb}MB); sized against container quota instead of host totals.`,
    );
  }
  if (
    typeof hardware.probe.testedParallelWorkers === "number" &&
    hardware.probe.testedParallelWorkers < Math.ceil(hardware.effectiveCpuLimit)
  ) {
    warnings.push(
      zh
        ? `并发探针受 --max-probe-workers=${hardware.probe.testedParallelWorkers} 限制（未压满 ${hardware.effectiveCpuLimit} 核），多核总容量按实测 ${kEff} 核保守估算。`
        : `Parallel probe capped by --max-probe-workers=${hardware.probe.testedParallelWorkers} (host limit=${hardware.effectiveCpuLimit}); multi-core capacity conservatively uses measured ${kEff} cores.`,
    );
  }
  if (hardware.probe.stealPercent >= 5) {
    warnings.push(
      zh
        ? `检测到宿主机虚拟化争抢（CPU %steal = ${hardware.probe.stealPercent}%），建议预留更多单核安全余量或更换独享型实例。`
        : `High hypervisor CPU contention detected (%steal = ${hardware.probe.stealPercent}%); reserve extra single-core headroom or use dedicated CPU instances.`,
    );
  }
  if (hardware.maxOpenFiles !== null && hardware.maxOpenFiles < Math.max(8_192, totalTargetPcu * 3)) {
    warnings.push(
      zh
        ? `当前进程句柄上限偏低（ulimit -n = ${hardware.maxOpenFiles}），建议在启动前调高至 >= 65535。`
        : `Low file-descriptor limit (ulimit -n = ${hardware.maxOpenFiles}); raise to >= 65535 before production launch.`,
    );
  }
  if (coLocateDb && hardware.probe.diskFsyncP99Ms !== null && hardware.probe.diskFsyncP99Ms > 15) {
    warnings.push(
      zh
        ? `同机部署数据库但磁盘 fsync P99 偏慢（${hardware.probe.diskFsyncP99Ms} ms），建议将 PostgreSQL/MySQL 与可靠 Redis 迁至独立高 IOPS 存储节点。`
        : `Co-located DB requested on slow storage (disk fsync P99 = ${hardware.probe.diskFsyncP99Ms} ms); move PostgreSQL/MySQL & Redis to dedicated NVMe IOPS storage.`,
    );
  }

  // Reserve OS & Monitoring headroom
  const osReservedCores = Math.min(1.0, kEff * 0.12);
  const osReservedMemMb = Math.min(1_536, Math.round(availMemMb * 0.12));

  // Per-realm Topology Synthesis (at <= 75% CPU per TiangZ V8 Isolate)
  const realmBlueprint = buildSingleRealmBlueprint(preset, pcuPerRealm, s1, warnings, zh);

  const dbCoresPerRealm = coLocateDb ? (pcuPerRealm / 1_000) * preset.dbCpuPerThousandPcu : 0;
  const dbMemMbPerRealm = coLocateDb ? Math.round((pcuPerRealm / 1_000) * preset.dbMemMbPerThousandPcu) : 0;
  const dbFixedMemMb = coLocateDb ? 512 : 0;

  const usableGameCores = Math.max(0.2, kEff - osReservedCores);
  const usableGameMemMb = Math.max(128, availMemMb - osReservedMemMb - dbFixedMemMb);

  const coresPerRealmTotal = Math.round((realmBlueprint.totalExpectedCores + dbCoresPerRealm) * 100) / 100;
  const memMbPerRealmTotal = Math.round(realmBlueprint.totalEstimatedMemMb + dbMemMbPerRealm);

  const maxRealmsByCpu = realmBlueprint.singleCoreHardBlocked
    ? 0
    : Math.floor(usableGameCores / Math.max(0.05, coresPerRealmTotal));
  const maxRealmsByMem = Math.floor(usableGameMemMb / Math.max(64, memMbPerRealmTotal));
  const maxSafeRealms = Math.max(0, Math.min(maxRealmsByCpu, maxRealmsByMem));

  const fitsOnHost = !realmBlueprint.singleCoreHardBlocked && requestedRealms <= maxSafeRealms;
  let limitingFactor = "none";
  if (realmBlueprint.singleCoreHardBlocked) {
    limitingFactor = "single-core-speed";
  } else if (maxRealmsByCpu <= maxRealmsByMem) {
    limitingFactor = "parallel-cpu-cores";
  } else {
    limitingFactor = "available-memory";
  }

  if (!fitsOnHost && !realmBlueprint.singleCoreHardBlocked) {
    warnings.push(
      zh
        ? `当前机器安全承载上限为 ${maxSafeRealms} 个服（请求 ${requestedRealms} 个服），主要受限于 ${
            limitingFactor === "parallel-cpu-cores" ? "总等效多核 CPU" : "当前空闲可用内存"
          }。`
        : `Host safe capacity is ${maxSafeRealms} realm(s) (requested ${requestedRealms}), primarily bounded by ${
            limitingFactor === "parallel-cpu-cores" ? "effective multi-core CPU" : "currently available RAM"
          }.`,
    );
  }

  // Assign NUMA node affinity hint per realm if multi-socket baremetal
  const realmDeployments = [];
  for (let r = 1; r <= requestedRealms; r += 1) {
    const numaNode = hardware.numaNodes > 1 ? (r - 1) % hardware.numaNodes : 0;
    realmDeployments.push({
      realmIndex: r,
      originServerId: r,
      numaNodeHint: hardware.numaNodes > 1 ? numaNode : null,
      basePort: 7000 + (r - 1) * 100,
      processes: realmBlueprint.processes.map((proc, idx) => ({
        ...proc,
        processName: `realm${r}_${proc.roleId}`,
        workerId: (r - 1) * 32 + idx + 1,
      })),
    });
  }

  return {
    fitsOnHost,
    limitingFactor,
    maxSafeRealms,
    maxSafeTotalPcu: maxSafeRealms * pcuPerRealm,
    inputs: {
      lang,
      genre: preset.id,
      genreName: zh ? preset.nameZh : preset.name,
      ecologyNote: zh ? preset.ecologyNoteZh : preset.ecologyNote,
      bottleneckSummary: zh ? preset.bottleneckSummaryZh : preset.bottleneckSummary,
      stage,
      requestedRealms,
      coLocateDb,
      dauPerRealm,
      recommendedDauRange: preset.recommendedDauRange,
      pcuRatio,
      surgeMultiplier: surge,
      pcuPerRealm,
      totalTargetPcu,
    },
    hardwareSummary: {
      envType: hardware.envType,
      cpuModel: hardware.cpuModel,
      hostLogicalCpus: hardware.hostLogicalCpus,
      physicalCores: hardware.physicalCores,
      effectiveCpuLimit: hardware.effectiveCpuLimit,
      singleCoreScore: s1,
      effectiveParallelCores: kEff,
      stealPercent: hardware.probe.stealPercent,
      effectiveMemAvailableMb: availMemMb,
      numaNodes: hardware.numaNodes,
      loopbackRttP99Us: hardware.probe.loopbackRttP99Us,
      diskFsyncP99Ms: hardware.probe.diskFsyncP99Ms,
    },
    budgetSummary: {
      osReservedCores: Math.round(osReservedCores * 100) / 100,
      osReservedMemMb,
      dbFixedMemMb,
      perRealmGameCores: realmBlueprint.totalExpectedCores,
      perRealmDbCores: Math.round(dbCoresPerRealm * 100) / 100,
      perRealmTotalCores: coresPerRealmTotal,
      perRealmTotalMemMb: memMbPerRealmTotal,
      totalRequiredCores: Math.round((osReservedCores + coresPerRealmTotal * requestedRealms) * 100) / 100,
      totalRequiredMemMb: osReservedMemMb + dbFixedMemMb + memMbPerRealmTotal * requestedRealms,
    },
    realmTopologyTemplate: realmBlueprint,
    realmDeployments,
    warnings,
  };
}

function buildSingleRealmBlueprint(preset, pcu, s1, warnings, zh = false) {
  const processes = [];
  let singleCoreHardBlocked = false;

  if (preset.id === "idle-rpg") {
    const allInOneCap = Math.max(40, Math.floor(preset.stdCoreAllInOnePcuCap * s1));
    if (pcu <= allInOneCap) {
      const cpuCores = Math.round(TARGET_SAFE_PROCESS_CPU_RATIO * (pcu / allInOneCap) * 100) / 100;
      processes.push({
        roleId: "all_in_one",
        scenes: ["LoginMgr", "Login", "Gate", "Core", "IdleWorld", "Location"],
        estimatedCpuCores: Math.max(0.08, cpuCores),
        estimatedRssMb: Math.round(preset.baseProcessMemMb + preset.realmStateMemMb + pcu * preset.perPcuMemMb),
        note: zh
          ? "单服单进程合服模式（省去跨进程内存底噪，最适合高密度滚服）"
          : "Single-process realm (saves base RSS overhead for high-density roll-servers)",
      });
      return finalizeBlueprint("all-in-one", processes, false);
    }
  }

  if (preset.id === "slg") {
    const realmCap = Math.max(50, Math.floor(preset.stdCoreRealmPcuCap * s1));
    const battleCap = Math.max(50, Math.floor(preset.stdCoreBattlePcuCap * s1));
    const gateCap = Math.max(80, Math.floor(preset.stdCoreGatePcuCap * s1));

    if (pcu > realmCap) {
      singleCoreHardBlocked = true;
      warnings.push(
        zh
          ? `SLG 全服同沙盘不可分线：单服峰值 ${pcu} PCU 超过当前机器单核 75% 安全上限（${realmCap} PCU，S_1core=${s1}x）。建议调低单服导量上限或换用高主频 CPU。`
          : `SLG single-world sandbox cannot shard: ${pcu} peak PCU/realm exceeds 75% single-core safe cap (${realmCap} PCU at S_1core=${s1}x). Lower realm DAU cap or use faster single-core CPUs.`,
      );
    }
    const realmCores = Math.round(TARGET_SAFE_PROCESS_CPU_RATIO * (pcu / realmCap) * 100) / 100;
    const battleCount = Math.max(1, Math.ceil(pcu / battleCap));
    const gateCount = Math.max(1, Math.ceil(pcu / gateCap));

    processes.push({
      roleId: "entry_control",
      scenes: ["LoginMgr", "Login", "Core", "Location"],
      estimatedCpuCores: Math.max(0.12, Math.round(0.35 * (pcu / Math.max(100, preset.stdCoreControlPcuCap * s1)) * 100) / 100),
      estimatedRssMb: Math.round(preset.baseProcessMemMb + 90),
      note: zh ? "登录鉴权、联盟/邮件/榜单与全局位置目录" : "Auth, alliance/mail/leaderboard & Location directory",
    });
    for (let i = 1; i <= gateCount; i += 1) {
      const share = pcu / gateCount;
      processes.push({
        roleId: `gate_${i}`,
        scenes: ["Gate"],
        estimatedCpuCores: Math.max(0.10, Math.round(TARGET_SAFE_PROCESS_CPU_RATIO * (share / gateCap) * 100) / 100),
        estimatedRssMb: Math.round(preset.baseProcessMemMb + share * 0.15),
        note: zh ? `外网客户端长连接网关 #${i}` : `Outer client gateway #${i}`,
      });
    }
    processes.push({
      roleId: "realm_main",
      scenes: ["SlgRealm"],
      estimatedCpuCores: Math.max(0.15, realmCores),
      estimatedRssMb: Math.round(preset.baseProcessMemMb + preset.realmStateMemMb + pcu * preset.perPcuMemMb * 0.7),
      note: zh ? "全服唯一大沙盘行军与领地主进程（独占 V8 主线程）" : "Authoritative sandbox march & territory host (dedicated V8 thread)",
    });
    for (let i = 1; i <= battleCount; i += 1) {
      const share = pcu / battleCount;
      processes.push({
        roleId: `battle_${i}`,
        scenes: ["SlgBattle"],
        estimatedCpuCores: Math.max(0.12, Math.round(TARGET_SAFE_PROCESS_CPU_RATIO * (share / battleCap) * 100) / 100),
        estimatedRssMb: Math.round(preset.baseProcessMemMb + share * preset.perPcuMemMb * 0.3),
        note: zh ? `独立战报结算进程 #${i}（隔离攻城集结 CPU 尖峰）` : `Isolated battle settlement worker #${i} (absorbs siege CPU spikes)`,
      });
    }
    return finalizeBlueprint("role-isolated-multi-process", processes, singleCoreHardBlocked);
  }

  // Sharded / Instance-based genres: mmorpg-seamless, room-arena, social-sim (and oversized idle-rpg)
  const hostUnitCap = Math.max(
    40,
    Math.floor(
      (preset.stdCoreMapHostPcuCap ?? preset.stdCoreBattleHostPcuCap ?? preset.stdCoreAllInOnePcuCap) * s1,
    ),
  );
  const gateCap = Math.max(80, Math.floor(preset.stdCoreGatePcuCap * s1));
  const controlCap = Math.max(120, Math.floor(preset.stdCoreControlPcuCap * s1));

  // Small dev/test realm fits cleanly inside a single All-in-One process (<= 65% of 1 core)
  const singleProcCombinedLoad = pcu / hostUnitCap + pcu / gateCap + pcu / controlCap;
  if (singleProcCombinedLoad <= 0.85) {
    processes.push({
      roleId: "all_in_one",
      scenes: ["LoginMgr", "Login", "Gate", "MapManager", "Location", "MapHost"],
      estimatedCpuCores: Math.max(0.10, Math.round(singleProcCombinedLoad * TARGET_SAFE_PROCESS_CPU_RATIO * 100) / 100),
      estimatedRssMb: Math.round(preset.baseProcessMemMb + preset.realmStateMemMb + pcu * preset.perPcuMemMb),
      note: zh ? "小规模合服单进程模式（单核余量充裕，省进程底噪）" : "Compact single-process realm (ample 1-core headroom, minimal RSS base)",
    });
    return finalizeBlueprint("all-in-one", processes, false);
  }

  const hostCount = Math.max(1, Math.ceil(pcu / hostUnitCap));
  const gateCount = Math.max(1, Math.ceil(pcu / gateCap));
  const hostRolePrefix = preset.id === "room-arena" ? "battle_host" : "map_host";
  const hostSceneType = preset.id === "room-arena" ? "BattleHost" : "MapHost";

  // Medium realm: merge Control + Gates if combined load <= 0.80 of one safe process
  const controlAndGateLoad = pcu / controlCap + pcu / gateCap;
  if (gateCount === 1 && controlAndGateLoad <= 0.85) {
    processes.push({
      roleId: "entry_and_control",
      scenes: ["LoginMgr", "Login", "Gate", "MapManager", "Location"],
      estimatedCpuCores: Math.max(0.15, Math.round(controlAndGateLoad * TARGET_SAFE_PROCESS_CPU_RATIO * 100) / 100),
      estimatedRssMb: Math.round(preset.baseProcessMemMb + 80 + pcu * 0.15),
      note: zh ? "合并客户端网关与世界目录调度进程" : "Combined client gateway & world directory coordinator",
    });
  } else {
    const ctrlLoad = pcu / controlCap;
    if (ctrlLoad <= 1.0) {
      processes.push({
        roleId: "control_plane",
        scenes: ["LoginMgr", "Login_1", "Login_2", "MapManager", "Location"],
        estimatedCpuCores: Math.max(0.12, Math.round(ctrlLoad * TARGET_SAFE_PROCESS_CPU_RATIO * 100) / 100),
        estimatedRssMb: Math.round(preset.baseProcessMemMb + 90),
        note: zh ? "登录鉴权、动态分片/房间调度与 Location 目录" : "Auth login, dynamic shard/room scheduler & Location directory",
      });
    } else {
      const halfCpu = Math.max(0.12, Math.round(ctrlLoad * 0.5 * TARGET_SAFE_PROCESS_CPU_RATIO * 100) / 100);
      processes.push(
        {
          roleId: "login_cluster",
          scenes: ["LoginMgr", "Login_1", "Login_2"],
          estimatedCpuCores: halfCpu,
          estimatedRssMb: Math.round(preset.baseProcessMemMb + 50),
          note: zh ? "独立登录鉴权入口组" : "Dedicated login authentication cluster",
        },
        {
          roleId: "world_directory",
          scenes: ["MapManager", "Location"],
          estimatedCpuCores: halfCpu,
          estimatedRssMb: Math.round(preset.baseProcessMemMb + 70),
          note: zh ? "独立动态分片调度与全局 Location 目录" : "Dedicated dynamic shard scheduler & Location directory",
        },
      );
    }
    for (let i = 1; i <= gateCount; i += 1) {
      const share = pcu / gateCount;
      processes.push({
        roleId: `gate_${i}`,
        scenes: ["Gate"],
        estimatedCpuCores: Math.max(0.12, Math.round((share / gateCap) * TARGET_SAFE_PROCESS_CPU_RATIO * 100) / 100),
        estimatedRssMb: Math.round(preset.baseProcessMemMb + share * 0.16),
        note: zh
          ? `外网网关与广播扇出 #${i}（承载约 ${Math.ceil(share)} PCU）`
          : `Outer gateway & broadcast fan-out #${i} (~${Math.ceil(share)} PCU)`,
      });
    }
  }

  const stateShareMb = preset.realmStateMemMb / hostCount;
  for (let i = 1; i <= hostCount; i += 1) {
    const share = pcu / hostCount;
    processes.push({
      roleId: `${hostRolePrefix}_${i}`,
      scenes: [hostSceneType],
      estimatedCpuCores: Math.max(0.15, Math.round((share / hostUnitCap) * TARGET_SAFE_PROCESS_CPU_RATIO * 100) / 100),
      estimatedRssMb: Math.round(preset.baseProcessMemMb + stateShareMb + share * preset.perPcuMemMb),
      note: zh
        ? `${hostSceneType} 业务宿主 #${i}（分摊约 ${Math.ceil(share)} PCU，目标单核 <=75%）`
        : `${hostSceneType} gameplay worker #${i} (~${Math.ceil(share)} PCU, target <=75% 1-core)`,
    });
  }

  return finalizeBlueprint(
    hostCount >= 2 || gateCount >= 2 ? "distributed-multi-process" : "role-grouped-multi-process",
    processes,
    false,
  );
}

function finalizeBlueprint(mode, processes, singleCoreHardBlocked) {
  const totalExpectedCores =
    Math.round(processes.reduce((sum, p) => sum + p.estimatedCpuCores, 0) * 100) / 100;
  const totalEstimatedMemMb = Math.round(processes.reduce((sum, p) => sum + p.estimatedRssMb, 0));
  return {
    mode,
    processCountPerRealm: processes.length,
    totalExpectedCores,
    totalEstimatedMemMb,
    singleCoreHardBlocked,
    processes,
  };
}

/** 可选将推荐的第 1 个服拓扑写出为可直接审阅/启动的 TiangZ 配置文件骨架。 */
export async function emitTopologyConfigs(plan, emitDir) {
  const root = path.resolve(emitDir);
  const realm1 = plan.realmDeployments[0];
  const realmDir = path.join(root, `realm-${realm1.realmIndex}`);
  await mkdir(realmDir, { recursive: true });
  await writeFile(path.join(root, "topology-plan.json"), `${JSON.stringify(plan, null, 2)}\n`, "utf8");

  let nextPort = realm1.basePort;
  const knownScenes = [];
  const procScenes = new Map();

  for (const proc of realm1.processes) {
    const list = [];
    for (const rawScene of proc.scenes) {
      const normalizedType = rawScene.replace(/_\d+$/, "");
      const isOuter = ["LoginMgr", "Login", "Gate"].includes(normalizedType);
      const sceneName = `${proc.roleId}_${rawScene.toLowerCase()}`;
      const port = nextPort++;
      const entry = {
        name: sceneName,
        sceneType: normalizedType,
        innerIp: "127.0.0.1",
        bindIp: isOuter ? "0.0.0.0" : "127.0.0.1",
        ...(isOuter ? { outerIp: "127.0.0.1", outerPort: port } : {}),
        port,
        protocol: isOuter ? "auto" : "tcp",
        audience: isOuter ? "mixed" : "inner",
      };
      list.push(entry);
      knownScenes.push(entry);
    }
    procScenes.set(proc.processName, { proc, scenes: list, healthPort: nextPort++ });
  }

  await writeFile(path.join(realmDir, "known-scenes.json"), `${JSON.stringify({ knownScenes }, null, 2)}\n`, "utf8");

  for (const [procName, item] of procScenes.entries()) {
    const cfg = {
      process: {
        name: procName,
        identity: { originServerId: realm1.originServerId, workerId: item.proc.workerId },
        game: { fixedUpdateMs: 50, maxCatchUpSteps: 2 },
        logging: { level: "info", format: "json", console: true },
        observability: { health: { ip: "127.0.0.1", port: item.healthPort } },
      },
      scenes: item.scenes,
      knownSceneFiles: ["known-scenes.json"],
    };
    await writeFile(path.join(realmDir, `${procName}.json`), `${JSON.stringify(cfg, null, 2)}\n`, "utf8");
  }
  return { root, realmDir, filesWritten: procScenes.size + 2 };
}

export function formatCatalogHelp(lang = "en") {
  const zh = lang === "zh";
  const lines = zh
    ? [
        "=== TiangZ 硬件感知服务器拓扑顾问 (tools/topology_advisor.mjs) ===",
        "默认只读无副作用；传入 --interactive 或 --probe 执行约 2.5 秒 V8/多核/网络/磁盘基准并输出推荐拓扑。",
        "",
        "内置游戏品类单服生态基线（无需拍脑袋填在线人数，支持 --dau-per-realm 覆盖）：",
      ]
    : [
        "=== TiangZ Hardware & Server Topology Advisor (tools/topology_advisor.mjs) ===",
        "Read-only by default. Pass --interactive or --probe to run a ~2.5s V8/multi-core/IO benchmark.",
        "",
        "Built-in Game Genre Ecology Presets (override anytime via --dau-per-realm):",
      ];
  for (const p of Object.values(GENRE_PRESETS)) {
    const pcu = Math.ceil(p.recommendedDauPerRealm * p.pcuPerDauRatio);
    lines.push(
      zh
        ? `  - ${p.id.padEnd(16)} | 推荐 DAU: ${String(p.recommendedDauRange[0]).padStart(5)}-${String(p.recommendedDauRange[1]).padEnd(5)} (默认 ${String(p.recommendedDauPerRealm).padStart(5)}) | 稳态 PCU 约 ${String(pcu).padStart(4)}/服 | ${p.nameZh}`
        : `  - ${p.id.padEnd(16)} | DAU: ${String(p.recommendedDauRange[0]).padStart(5)}-${String(p.recommendedDauRange[1]).padEnd(5)} (def ${String(p.recommendedDauPerRealm).padStart(5)}) | Steady PCU ~${String(pcu).padStart(4)}/realm | ${p.name}`,
    );
  }
  lines.push(
    "",
    zh ? "一键交互运行（直接双击或无参执行）：" : "One-Click Interactive Launchers (double-click or run with no args):",
    "  Windows : .\\advisor-topology.bat",
    "  Linux   : sh ./advisor-topology.sh",
    "",
    zh ? "命令行直跑示例：" : "Direct CLI Examples:",
    "  .\\advisor-topology.bat --probe --genre mmorpg-seamless --realms 1",
    "  sh ./advisor-topology.sh --probe --genre slg --realms 3 --co-locate-db --stage launch",
    "  npm run advisor:topology -- --probe --genre idle-rpg --realms 20 --co-locate-db",
    "  npm run advisor:topology -- --probe --genre mmorpg-seamless --emit-dir ./temp/recommended-topology",
    "",
    zh
      ? "可选参数：--lang <auto|zh|en> --dau-per-realm <N> --pcu-ratio <0..1> --stage <steady|launch> --co-locate-db --max-probe-workers <N> --verbose --json"
      : "Options: --lang <auto|zh|en> --dau-per-realm <N> --pcu-ratio <0..1> --stage <steady|launch> --co-locate-db --max-probe-workers <N> --verbose --json",
  );
  return lines.join("\n");
}

export function formatHumanReport(plan, verbose = false, lang = plan.inputs?.lang ?? "en") {
  const zh = lang === "zh";
  const h = plan.hardwareSummary;
  const inp = plan.inputs;
  const b = plan.budgetSummary;
  const tpl = plan.realmTopologyTemplate;
  const out = [];

  if (zh) {
    out.push("=== 1. 机器与容器真实配额体检 ===");
    out.push(`  运行环境 : ${h.envType} | CPU: ${h.cpuModel}`);
    out.push(
      `  CPU 配额 : 有效上限 ${h.effectiveCpuLimit} 核 / 宿主机 ${h.hostLogicalCpus} 逻辑核` +
        `${h.physicalCores ? `（物理核 ${h.physicalCores}）` : ""} | NUMA 节点: ${h.numaNodes}`,
    );
    out.push(
      `  实测算力 : 单核有效系数 S_1core = ${h.singleCoreScore}x（标准云核=1.00x）| 多核并发等效 K_eff = ${h.effectiveParallelCores} 核`,
    );
    out.push(
      `  内存与IO : 可用内存 = ${h.effectiveMemAvailableMb} MB | 虚拟化争抢 %steal = ${h.stealPercent}% | 回环 P99 = ${h.loopbackRttP99Us} us | 磁盘 fsync P99 = ${h.diskFsyncP99Ms ?? "n/a"} ms`,
    );

    out.push("\n=== 2. 游戏生态规模与容量结论 ===");
    out.push(`  游戏品类 : ${inp.genre} - ${inp.genreName}`);
    out.push(`  生态基线 : ${inp.ecologyNote}`);
    out.push(
      `  开服目标 : ${inp.requestedRealms} 个服 [${inp.stage === "launch" ? `开服冲高 x${inp.surgeMultiplier}` : "日常稳态"}] | ` +
        `单服 ${inp.dauPerRealm} DAU -> 峰值 ${inp.pcuPerRealm} PCU/服 | 全机总目标 = ${inp.totalTargetPcu} PCU`,
    );
    out.push(
      `  资源预算 : 需求 CPU = ${b.totalRequiredCores} / ${h.effectiveParallelCores} 等效核 | ` +
        `需求内存 = ${b.totalRequiredMemMb} / ${h.effectiveMemAvailableMb} MB（${inp.coLocateDb ? "含同机 DB 预留" : "外置独立 DB"}）`,
    );
    out.push(
      `  容量结论 : ${plan.fitsOnHost ? "[PASS] 满足单进程 <=75% CPU 安全水位" : "[WARN] 超出 75% 安全容量预算"} | ` +
        `本机最大安全承载: ${plan.maxSafeRealms} 个服（约 ${plan.maxSafeTotalPcu} 总 PCU）`,
    );

    out.push(`\n=== 3. 单服推荐进程拓扑（${tpl.mode}，共 ${tpl.processCountPerRealm} 个 TiangZ 进程/服）===`);
    const limit = verbose ? tpl.processes.length : MAX_STDOUT_ITEMS_DEFAULT;
    for (const proc of tpl.processes.slice(0, limit)) {
      const cpuPct = Math.round(proc.estimatedCpuCores * 100);
      const scenesCol = `[${proc.scenes.join(", ")}]`.padEnd(36);
      out.push(
        `  - ${proc.roleId.padEnd(18)} | Scenes: ${scenesCol} | 单核占用: 约 ${String(cpuPct).padStart(2)}% | RSS: 约 ${String(proc.estimatedRssMb).padStart(4)} MB | ${proc.note}`,
      );
    }
    if (tpl.processes.length > limit) {
      out.push(`  ...已省略其余 ${tpl.processes.length - limit} 个进程（传 --verbose 或 --json 查看完整列表）`);
    }
    if (h.numaNodes > 1 && plan.realmDeployments.length > 0) {
      out.push(
        `  NUMA 建议 : 检测到 ${h.numaNodes} 个 NUMA 节点，建议按服号整服绑定单插槽（如 numactl --cpunodebind=<realm%${h.numaNodes}> --membind=<realm%${h.numaNodes}>），避免跨插槽内网 RPC 延迟翻倍。`,
      );
    }
    if (plan.warnings.length > 0) {
      out.push("\n=== 4. 风险与调优提示 ===");
      for (const w of plan.warnings.slice(0, limit)) {
        out.push(`  [!] ${w}`);
      }
    }
    return out.join("\n");
  }

  out.push("=== 1. Hardware & Container Quota Check ===");
  out.push(`  Environment : ${h.envType} | CPU: ${h.cpuModel}`);
  out.push(
    `  CPU Quota   : limit ${h.effectiveCpuLimit} / host ${h.hostLogicalCpus} logical` +
      `${h.physicalCores ? ` (${h.physicalCores} physical)` : ""} | NUMA nodes: ${h.numaNodes}`,
  );
  out.push(
    `  Compute     : Single-core S_1core = ${h.singleCoreScore}x (std cloud vCPU = 1.00x) | Parallel K_eff = ${h.effectiveParallelCores} cores`,
  );
  out.push(
    `  Memory & IO : Available RAM = ${h.effectiveMemAvailableMb} MB | VM steal = ${h.stealPercent}% | Loopback P99 = ${h.loopbackRttP99Us} us | Disk fsync P99 = ${h.diskFsyncP99Ms ?? "n/a"} ms`,
  );

  out.push("\n=== 2. Game Ecology & Capacity Verdict ===");
  out.push(`  Genre       : ${inp.genre} - ${inp.genreName}`);
  out.push(`  Ecology     : ${inp.ecologyNote}`);
  out.push(
    `  Target Load : ${inp.requestedRealms} realm(s) [${inp.stage === "launch" ? `launch x${inp.surgeMultiplier}` : "steady"}] | ` +
      `${inp.dauPerRealm} DAU/realm -> ${inp.pcuPerRealm} peak PCU/realm | Total = ${inp.totalTargetPcu} PCU`,
  );
  out.push(
    `  Budget      : Required CPU = ${b.totalRequiredCores} / ${h.effectiveParallelCores} eff. cores | ` +
      `Required RAM = ${b.totalRequiredMemMb} / ${h.effectiveMemAvailableMb} MB (${inp.coLocateDb ? "with co-located DB" : "external DB"})`,
  );
  out.push(
    `  Verdict     : ${plan.fitsOnHost ? "[PASS] Fits safely within 75% per-process CPU target" : "[WARN] Exceeds 75% safe capacity budget"} | ` +
      `Max safe on host: ${plan.maxSafeRealms} realm(s) (~${plan.maxSafeTotalPcu} total PCU)`,
  );

  out.push(`\n=== 3. Recommended Per-Realm Topology (${tpl.mode}, ${tpl.processCountPerRealm} TiangZ process(es)/realm) ===`);
  const limit = verbose ? tpl.processes.length : MAX_STDOUT_ITEMS_DEFAULT;
  for (const proc of tpl.processes.slice(0, limit)) {
    const cpuPct = Math.round(proc.estimatedCpuCores * 100);
    const scenesCol = `[${proc.scenes.join(", ")}]`.padEnd(36);
    out.push(
      `  - ${proc.roleId.padEnd(18)} | Scenes: ${scenesCol} | 1-Core CPU: ~${String(cpuPct).padStart(2)}% | RSS: ~${String(proc.estimatedRssMb).padStart(4)} MB | ${proc.note}`,
    );
  }
  if (tpl.processes.length > limit) {
    out.push(`  ...omitted ${tpl.processes.length - limit} additional process(es) (pass --verbose or --json for full list)`);
  }

  if (h.numaNodes > 1 && plan.realmDeployments.length > 0) {
    out.push(
      `  NUMA Hint   : ${h.numaNodes} NUMA nodes detected; pin each realm to one socket (e.g. numactl --cpunodebind=<realm%${h.numaNodes}> --membind=<realm%${h.numaNodes}>) to avoid cross-socket RPC latency.`,
    );
  }

  if (plan.warnings.length > 0) {
    out.push("\n=== 4. Warnings & Tuning Hints ===");
    for (const w of plan.warnings.slice(0, limit)) {
      out.push(`  [!] ${w}`);
    }
  }

  return out.join("\n");
}

function printHumanReport(plan, verbose = false, lang = plan.inputs?.lang ?? "en") {
  console.log(formatHumanReport(plan, verbose, lang));
}

function parseCliArgs(argv) {
  const map = new Map();
  const flags = new Set();
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (
      a === "--help" ||
      a === "-h" ||
      a === "--probe" ||
      a === "--interactive" ||
      a === "--co-locate-db" ||
      a === "--verbose" ||
      a === "--json"
    ) {
      flags.add(a);
      continue;
    }
    if (a.startsWith("--") && argv[i + 1] && !argv[i + 1].startsWith("--")) {
      map.set(a, argv[++i]);
      continue;
    }
    throw new Error(`Unknown or incomplete option: ${a}`);
  }
  return { map, flags };
}

async function promptInteractiveIntent(lang = "en") {
  const zh = lang === "zh";
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const buffered = [];
  let waiter = null;
  let closed = false;
  rl.on("line", (line) => {
    if (waiter) {
      const resolve = waiter;
      waiter = null;
      resolve(line);
    } else {
      buffered.push(line);
    }
  });
  rl.on("close", () => {
    closed = true;
    if (waiter) {
      const resolve = waiter;
      waiter = null;
      resolve("");
    }
  });
  const ask = async (promptText) => {
    process.stdout.write(promptText);
    if (buffered.length > 0) return buffered.shift();
    if (closed) return "";
    return new Promise((resolve) => {
      waiter = resolve;
    });
  };

  try {
    console.log(
      zh
        ? "=== TiangZ 服务器拓扑交互评估向导（直接回车即用推荐默认值）==="
        : "=== TiangZ Server Topology Interactive Wizard (Press Enter for defaults) ===",
    );
    console.log(
      zh
        ? "请选择游戏品类（已内置健康单服生态 DAU/PCU 推荐值）："
        : "Select game genre (includes built-in healthy realm DAU/PCU presets):",
    );
    const keys = Object.keys(GENRE_PRESETS);
    keys.forEach((k, idx) => {
      const p = GENRE_PRESETS[k];
      const pcu = Math.ceil(p.recommendedDauPerRealm * p.pcuPerDauRatio);
      console.log(
        zh
          ? `  ${idx + 1}) ${k.padEnd(16)} | 默认 ${String(p.recommendedDauPerRealm).padStart(5)} DAU (约 ${String(pcu).padStart(4)} PCU) | ${p.nameZh}`
          : `  ${idx + 1}) ${k.padEnd(16)} | Default ${String(p.recommendedDauPerRealm).padStart(5)} DAU (~${String(pcu).padStart(4)} PCU) | ${p.name}`,
      );
    });
    const genreAns = (
      await ask(
        zh
          ? "\n> 1. 游戏品类序号 (1-5) [默认 2 = mmorpg-seamless]: "
          : "\n> 1. Game genre (1-5) [default 2 = mmorpg-seamless]: ",
      )
    ).trim();
    const byIdx = Number(genreAns);
    const genre =
      !genreAns
        ? "mmorpg-seamless"
        : byIdx >= 1 && byIdx <= keys.length
          ? keys[byIdx - 1]
          : genreAns;

    const realmsAns = (
      await ask(
        zh
          ? "> 2. 计划在本机部署几个服 [默认 1]: "
          : "> 2. Number of realms to host on this machine [default 1]: ",
      )
    ).trim();
    const realms = realmsAns ? Number(realmsAns) : 1;

    const stageAns = (
      await ask(
        zh
          ? "> 3. 负载阶段 (1 = 日常稳态, 2 = 开服冲高期) [默认 1]: "
          : "> 3. Traffic stage (1 = steady daily, 2 = launch day surge) [default 1]: ",
      )
    ).trim();
    const stage = stageAns === "2" || stageAns === "launch" ? "launch" : "steady";

    const dbAns = (
      await ask(
        zh
          ? "> 4. 数据库 (PG/MySQL + Redis + DBProxy) 是否与游戏同机部署? (y/N) [默认 N]: "
          : "> 4. Co-locate DB (PostgreSQL/MySQL + Redis + DBProxy) on this machine? (y/N) [default N]: ",
      )
    ).trim();
    const coLocateDb = /^y(es)?$/i.test(dbAns);

    console.log("");
    return { lang, genre, realms, coLocateDb, stage };
  } finally {
    rl.close();
  }
}

async function main() {
  const { map, flags } = parseCliArgs(process.argv.slice(2));
  const lang = detectPreferredLanguage(map.get("--lang") ?? null);
  ensureWindowsUtf8Console(lang);

  if (flags.has("--help") || flags.has("-h") || (map.size === 0 && flags.size === 0)) {
    console.log(formatCatalogHelp(lang));
    return;
  }

  const intent = flags.has("--interactive")
    ? await promptInteractiveIntent(lang)
    : {
        lang,
        genre: map.get("--genre") ?? "mmorpg-seamless",
        realms: map.get("--realms") ? Number(map.get("--realms")) : 1,
        stage: map.get("--stage") ?? "steady",
        coLocateDb: flags.has("--co-locate-db") || map.get("--co-locate-db") === "true",
        dauPerRealm: map.get("--dau-per-realm") ? Number(map.get("--dau-per-realm")) : undefined,
        pcuRatio: map.get("--pcu-ratio") ? Number(map.get("--pcu-ratio")) : undefined,
        surgeMultiplier: map.get("--surge-multiplier") ? Number(map.get("--surge-multiplier")) : undefined,
      };

  const probeMs = map.get("--probe-ms") ? Number(map.get("--probe-ms")) : 1_000;
  const maxProbeWorkers = map.get("--max-probe-workers") ? Number(map.get("--max-probe-workers")) : undefined;
  if (!flags.has("--json")) {
    console.log(
      lang === "zh"
        ? "正在采集机器/容器真实配额并执行约 2.5 秒单核/多核/网络/磁盘基准测试，请稍候...\n"
        : "Running ~2.5s hardware probe (single-core V8, multi-core scaling, memory, loopback TCP, disk fsync)...\n",
    );
  }
  const hardware = await runHardwareProbe({
    singleDurationMs: probeMs,
    multiDurationMs: probeMs,
    maxProbeWorkers,
  });
  const plan = recommendTopology(hardware, intent);

  const emitDir = map.get("--emit-dir");
  let emitted = null;
  if (emitDir) {
    emitted = await emitTopologyConfigs(plan, emitDir);
  }

  if (flags.has("--json")) {
    console.log(JSON.stringify({ ...plan, emitted }, null, 2));
  } else {
    printHumanReport(plan, flags.has("--verbose"), lang);
    if (emitted) {
      console.log(
        lang === "zh"
          ? `\n[已生成配置文件骨架] 目录: ${emitted.realmDir} (共 ${emitted.filesWritten} 个文件)`
          : `\n[Emitted config skeleton] Directory: ${emitted.realmDir} (${emitted.filesWritten} files written)`,
      );
    }
  }
}

const isDirectCli =
  isMainThread &&
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectCli) {
  await main();
}
