import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  GENRE_PRESETS,
  computeLinuxStealPercent,
  emitTopologyConfigs,
  formatCatalogHelp,
  formatHumanReport,
  parseCpuListSpec,
  parseLinuxCgroupLimits,
  recommendTopology,
  resolvePreferredLanguage,
  runHardwareProbe,
  runTiangzHotPathKernel,
} from "../../tools/topology_advisor.mjs";

function mockHardware(overrides: Record<string, unknown> = {}) {
  const probeOverrides = (overrides.probe as Record<string, unknown> | undefined) ?? {};
  return {
    platform: "linux",
    arch: "x64",
    nodeVersion: "v22.0.0",
    envType: "baremetal",
    cpuModel: "Intel(R) Xeon(R) CPU E5-2680 v4 @ 2.40GHz",
    hostLogicalCpus: 56,
    physicalCores: 28,
    numaNodes: 2,
    maxOpenFiles: 65535,
    cfsQuotaCores: null,
    cpusetCores: null,
    effectiveCpuLimit: 56,
    isCpuContainerCapped: false,
    hostMemTotalMb: 96_000,
    hostMemAvailableMb: 70_000,
    cgroupMemLimitMb: null,
    effectiveMemAvailableMb: 70_000,
    isMemContainerCapped: false,
    ...overrides,
    probe: {
      singleCoreOpsPerSec: 2_680_000,
      singleCoreScore: 0.56,
      testedParallelWorkers: 56,
      totalParallelOpsPerSec: 60_000_000,
      effectiveParallelCores: 22.4,
      parallelEfficiency: 0.4,
      stealPercent: 0,
      loopbackRttP50Us: 90,
      loopbackRttP99Us: 240,
      diskFsyncP50Ms: 0.25,
      diskFsyncP99Ms: 0.45,
      ...probeOverrides,
    },
  };
}

describe("topology_advisor", () => {
  it("parses Linux cpuset lists and cgroup v1/v2 quotas without host-resource illusion", () => {
    expect(parseCpuListSpec("0-3,8-11,14")).toBe(9);
    expect(parseCpuListSpec("7")).toBe(1);
    expect(parseCpuListSpec("")).toBeNull();
    expect(parseCpuListSpec("bad-range")).toBeNull();

    const meminfo = [
      "MemTotal:       98304000 kB",
      "MemFree:        12000000 kB",
      "MemAvailable:   71680000 kB",
    ].join("\n");

    const v2 = parseLinuxCgroupLimits({
      hostLogicalCpus: 56,
      meminfoText: meminfo,
      cgroupV2CpuMax: "200000 100000\n",
      cgroupV2Cpuset: "0-7\n",
      cgroupV2MemMax: String(1024 * 1024 * 1024),
      cgroupV2MemCurrent: String(124 * 1024 * 1024),
    });
    expect(v2.cfsQuotaCores).toBe(2);
    expect(v2.cpusetCores).toBe(8);
    expect(v2.effectiveCpuLimit).toBe(2);
    expect(v2.isCpuContainerCapped).toBe(true);
    expect(v2.cgroupMemLimitMb).toBe(1024);
    expect(v2.effectiveMemAvailableMb).toBe(900);
    expect(v2.isMemContainerCapped).toBe(true);

    const v1Unlimited = parseLinuxCgroupLimits({
      hostLogicalCpus: 16,
      meminfoText: meminfo,
      cgroupV1QuotaUs: "-1\n",
      cgroupV1PeriodUs: "100000\n",
      cgroupV1Cpuset: "0-3\n",
      cgroupV1MemLimit: "9223372036854771712\n",
    });
    expect(v1Unlimited.effectiveCpuLimit).toBe(4);
    expect(v1Unlimited.isMemContainerCapped).toBe(false);
    expect(v1Unlimited.effectiveMemAvailableMb).toBe(70_000);
  });

  it("computes VM %steal from /proc/stat deltas and executes the V8 hot-path kernel", () => {
    const before = "cpu  1000 0 200 8000 50 0 10 100 0 0\n";
    const after = "cpu  1200 0 250 8400 50 0 10 250 0 0\n";
    // totalDelta = 800, stealDelta = 150 -> 18.75%
    expect(computeLinuxStealPercent(before, after)).toBe(18.75);
    expect(computeLinuxStealPercent(before, before)).toBe(0);

    const kernel = runTiangzHotPathKernel(40);
    expect(kernel.iterations).toBeGreaterThan(0);
    expect(kernel.opsPerSec).toBeGreaterThan(10_000);
  });

  it("blocks SLG 4000-DAU realm on weak single-core (220) while passing on strong desktop core", () => {
    const weak220 = recommendTopology(mockHardware(), { genre: "slg", realms: 2 });
    expect(weak220.fitsOnHost).toBe(false);
    expect(weak220.limitingFactor).toBe("single-core-speed");
    expect(weak220.maxSafeRealms).toBe(0);
    expect(weak220.warnings.some((w: string) => w.includes("cannot shard"))).toBe(true);

    const strongDesktop = recommendTopology(
      mockHardware({
        numaNodes: 1,
        probe: { singleCoreScore: 1.36, effectiveParallelCores: 12 },
      }),
      { genre: "slg", realms: 2, coLocateDb: true, probe: undefined },
    );
    expect(strongDesktop.fitsOnHost).toBe(true);
    expect(strongDesktop.realmTopologyTemplate.mode).toBe("role-isolated-multi-process");
  });

  it("scales MMORPG MapHost count inversely with single-core score and packs Idle-RPG as all-in-one", () => {
    expect(Object.keys(GENRE_PRESETS)).toEqual([
      "slg",
      "mmorpg-seamless",
      "idle-rpg",
      "room-arena",
      "social-sim",
    ]);

    const mmo220 = recommendTopology(mockHardware(), { genre: "mmorpg-seamless", realms: 1 });
    const mmoFast = recommendTopology(
      mockHardware({ probe: { singleCoreScore: 1.36, effectiveParallelCores: 12 } }),
      { genre: "mmorpg-seamless", realms: 1 },
    );
    const mapHosts220 = mmo220.realmTopologyTemplate.processes.filter((p: { roleId: string }) =>
      p.roleId.startsWith("map_host_"),
    );
    const mapHostsFast = mmoFast.realmTopologyTemplate.processes.filter((p: { roleId: string }) =>
      p.roleId.startsWith("map_host_"),
    );
    expect(mmo220.fitsOnHost).toBe(true);
    expect(mapHosts220.length).toBeGreaterThan(mapHostsFast.length);
    expect(mmo220.realmDeployments[0].numaNodeHint).toBe(0);

    const idle = recommendTopology(mockHardware(), {
      genre: "idle-rpg",
      realms: 15,
      coLocateDb: true,
    });
    expect(idle.fitsOnHost).toBe(true);
    expect(idle.realmTopologyTemplate.mode).toBe("all-in-one");
    expect(idle.realmTopologyTemplate.processCountPerRealm).toBe(1);
  });

  it("emits runnable TiangZ process & known-scenes JSON skeletons cleanly", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "tiangz-topo-test-"));
    try {
      const plan = recommendTopology(mockHardware(), { genre: "mmorpg-seamless", realms: 1 });
      const emitted = await emitTopologyConfigs(plan, tmpDir);
      expect(emitted.filesWritten).toBe(plan.realmTopologyTemplate.processCountPerRealm + 2);
      const known = JSON.parse(
        await readFile(path.join(emitted.realmDir, "known-scenes.json"), "utf8"),
      );
      expect(known.knownScenes.length).toBeGreaterThanOrEqual(7);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("runs end-to-end Worker + TCP loopback + fsync hardware probe without warnings", async () => {
    const hw = await runHardwareProbe({
      singleDurationMs: 250,
      multiDurationMs: 250,
      maxProbeWorkers: 2,
    });
    expect(hw.probe.singleCoreScore).toBeGreaterThan(0.1);
    expect(hw.probe.testedParallelWorkers).toBeGreaterThanOrEqual(1);
    expect(hw.probe.loopbackRttP99Us).toBeGreaterThan(0);
    const plan = recommendTopology(hw, { genre: "room-arena", realms: 1 });
    expect(plan.realmTopologyTemplate.processes.length).toBeGreaterThanOrEqual(1);
  });

  it("emits strictly 7-bit printable ASCII in en mode and Chinese in zh mode, with smart OS language selection", () => {
    const asciiOnly = /^[\x09\x0A\x0D\x20-\x7E]*$/;
    expect(formatCatalogHelp("en")).toMatch(asciiOnly);
    expect(formatCatalogHelp("zh")).toContain("内置游戏品类单服生态基线");

    for (const genre of Object.keys(GENRE_PRESETS)) {
      const hw = mockHardware({
        isCpuContainerCapped: true,
        effectiveCpuLimit: 4,
        maxOpenFiles: 1024,
        probe: { singleCoreScore: 0.56, effectiveParallelCores: 3.5, stealPercent: 8, diskFsyncP99Ms: 25 },
      });
      const planEn = recommendTopology(hw, { lang: "en", genre, realms: 3, stage: "launch", coLocateDb: true });
      expect(formatHumanReport(planEn, true, "en")).toMatch(asciiOnly);

      const planZh = recommendTopology(hw, { lang: "zh", genre, realms: 3, stage: "launch", coLocateDb: true });
      expect(formatHumanReport(planZh, true, "zh")).toContain("机器与容器真实配额体检");
    }

    // 1) English Windows (en-US UI, OEMCP 437 / ACP 1252, legacy conhost) -> English
    expect(
      resolvePreferredLanguage({
        platform: "win32",
        env: {},
        winPreferredUiLangs: "en-US",
        winInstallLang: "0804",
        winAcp: "1252",
        winOemCp: "437",
      }),
    ).toBe("en");

    // 2) Chinese Windows (zh-CN UI or ACP/OEMCP 936) -> Chinese
    expect(
      resolvePreferredLanguage({
        platform: "win32",
        env: {},
        winPreferredUiLangs: "zh-CN",
        winAcp: "936",
        winOemCp: "936",
      }),
    ).toBe("zh");

    // 3) Multilingual Windows (en-US\0zh-CN): zh in modern UTF-8 terminal, en in legacy OEMCP 437 conhost
    expect(
      resolvePreferredLanguage({
        platform: "win32",
        env: { WT_SESSION: "1" },
        winPreferredUiLangs: "en-US\\0zh-CN",
        winAcp: "1252",
        winOemCp: "437",
      }),
    ).toBe("zh");
    expect(
      resolvePreferredLanguage({
        platform: "win32",
        env: {},
        winPreferredUiLangs: "en-US\\0zh-CN",
        winAcp: "1252",
        winOemCp: "437",
      }),
    ).toBe("en");

    // 4) Linux with zh_CN.utf8 installed vs minimal Docker C.UTF-8 without zh vs strict LANG=C
    expect(
      resolvePreferredLanguage({
        platform: "linux",
        env: { LANG: "en_US.UTF-8" },
        posixInstalledLocales: "C\nen_US.utf8\nzh_CN.utf8\n",
      }),
    ).toBe("zh");
    expect(
      resolvePreferredLanguage({
        platform: "linux",
        env: { LANG: "C.UTF-8" },
        posixInstalledLocales: "C\nC.utf8\nPOSIX\n",
      }),
    ).toBe("en");
    expect(
      resolvePreferredLanguage({
        platform: "linux",
        env: { LC_ALL: "C" },
        posixInstalledLocales: "C\nzh_CN.utf8\n",
      }),
    ).toBe("en");
  });
});
