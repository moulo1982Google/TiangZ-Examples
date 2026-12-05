import { describe, expect, it } from "vitest";
import {
  SEAMLESS_TIMING_BUCKETS_MS,
  SeamlessHandoffTimingStats,
  type SeamlessTimingSample,
} from "../../modules/mmorpg/src/model/gate/SeamlessHandoffTimingStats";

function sample(totalMs: number): SeamlessTimingSample {
  return { lockWait: 0, acquire: 1, resolve: 2, transfer: totalMs - 3, total: totalMs };
}

describe("SeamlessHandoffTimingStats", () => {
  it("holds samples until the window elapses, then emits exact percentiles and resets", () => {
    const stats = new SeamlessHandoffTimingStats(60_000);
    for (let i = 1; i <= 99; i += 1) {
      expect(stats.Record(sample(10 + i), 999 + i)).toBeUndefined();
    }
    const snapshot = stats.Record(sample(500), 61_000);
    expect(snapshot).toBeDefined();
    expect(snapshot!.completed).toBe(100);
    expect(snapshot!.aborted).toBe(0);
    expect(snapshot!.windowMs).toBe(60_000);
    expect(snapshot!.phases.total.count).toBe(100);
    expect(snapshot!.phases.total.p50Ms).toBe(60);
    expect(snapshot!.phases.total.p99Ms).toBe(109);
    expect(snapshot!.phases.total.maxMs).toBe(500);
    expect(snapshot!.phases.acquire.p99Ms).toBe(1);

    expect(stats.Flush(61_001)).toBeUndefined();
  });

  it("buckets every sample exactly once, including the overflow bucket", () => {
    const stats = new SeamlessHandoffTimingStats(60_000);
    stats.Record(sample(5), 1);
    stats.Record(sample(12), 2);
    stats.Record(sample(9_999), 3);
    const snapshot = stats.Flush(4)!;
    const buckets = snapshot.phases.total.buckets;
    expect(buckets).toHaveLength(SEAMLESS_TIMING_BUCKETS_MS.length + 1);
    expect(buckets.reduce((sum, value) => sum + value, 0)).toBe(3);
    expect(buckets[SEAMLESS_TIMING_BUCKETS_MS.indexOf(5)]).toBe(1);
    expect(buckets[SEAMLESS_TIMING_BUCKETS_MS.indexOf(15)]).toBe(1);
    expect(buckets[SEAMLESS_TIMING_BUCKETS_MS.length]).toBe(1);
  });

  it("counts aborted handoffs, clamps invalid durations and bounds retained samples", () => {
    const stats = new SeamlessHandoffTimingStats(60_000, 10);
    stats.RecordAborted(1);
    for (let i = 0; i < 50; i += 1) stats.Record(sample(20), 2 + i);
    stats.Record({ lockWait: Number.NaN, acquire: -5, resolve: 0, transfer: 0, total: 0 }, 60);
    const snapshot = stats.Flush(70)!;
    expect(snapshot.aborted).toBe(1);
    expect(snapshot.completed).toBe(51);
    expect(snapshot.phases.total.count).toBe(51);
    expect(snapshot.phases.lockWait.maxMs).toBe(0);
    expect(snapshot.phases.acquire.buckets[0]).toBe(51);
  });
});
