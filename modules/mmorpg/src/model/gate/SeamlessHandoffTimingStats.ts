/**
 * 无缝跨区切换耗时统计：按固定窗口聚合 Gate 侧各阶段耗时，窗口到期时产出一次快照供日志输出。
 * 只保存当前窗口的样本，内存上限由 maxSamplesPerWindow 约束；直方图桶可跨窗口精确合并。
 *
 * Seamless cross-zone handoff timing statistics. Aggregates Gate-side phase durations per fixed
 * window and yields one snapshot when the window elapses. Only the current window is retained,
 * bounded by maxSamplesPerWindow; histogram buckets merge exactly across windows.
 */

/** 直方图桶上界（毫秒），最后一个桶为溢出桶。 / Histogram bucket upper bounds in ms; a final overflow bucket follows. */
export const SEAMLESS_TIMING_BUCKETS_MS: readonly number[] = Object.freeze([
  1, 2, 3, 5, 7, 10, 15, 20, 30, 50, 75, 100, 150, 200, 300, 500, 750, 1_000, 2_000, 5_000,
]);

export const SEAMLESS_TIMING_PHASES = ["lockWait", "acquire", "resolve", "transfer", "total"] as const;
export type SeamlessTimingPhase = (typeof SEAMLESS_TIMING_PHASES)[number];

export type SeamlessTimingSample = Readonly<Record<SeamlessTimingPhase, number>>;

export interface SeamlessTimingPhaseSnapshot {
  readonly count: number;
  readonly p50Ms: number;
  readonly p99Ms: number;
  readonly maxMs: number;
  readonly buckets: readonly number[];
}

export interface SeamlessTimingSnapshot {
  readonly windowMs: number;
  readonly completed: number;
  readonly aborted: number;
  readonly bucketBoundsMs: readonly number[];
  readonly phases: Readonly<Record<SeamlessTimingPhase, SeamlessTimingPhaseSnapshot>>;
}

class PhaseWindow {
  readonly samples: number[] = [];
  readonly buckets: number[] = new Array<number>(SEAMLESS_TIMING_BUCKETS_MS.length + 1).fill(0);
  count = 0;
  maxMs = 0;

  Add(valueMs: number, maxSamples: number): void {
    const value = Number.isFinite(valueMs) && valueMs > 0 ? valueMs : 0;
    this.count += 1;
    if (value > this.maxMs) this.maxMs = value;
    if (this.samples.length < maxSamples) this.samples.push(value);
    let index = SEAMLESS_TIMING_BUCKETS_MS.findIndex((bound) => value <= bound);
    if (index < 0) index = SEAMLESS_TIMING_BUCKETS_MS.length;
    this.buckets[index] += 1;
  }

  Snapshot(): SeamlessTimingPhaseSnapshot {
    const sorted = this.samples.slice().sort((a, b) => a - b);
    return {
      count: this.count,
      p50Ms: percentile(sorted, 0.5),
      p99Ms: percentile(sorted, 0.99),
      maxMs: this.maxMs,
      buckets: this.buckets.slice(),
    };
  }
}

export class SeamlessHandoffTimingStats {
  private windowStartedAtMs = 0;
  private completed = 0;
  private aborted = 0;
  private phases = SeamlessHandoffTimingStats.NewPhases();

  constructor(
    private readonly flushIntervalMs = 60_000,
    private readonly maxSamplesPerWindow = 20_000,
  ) {}

  /** 记录一次已推送的切换；窗口到期时返回快照。 / Records one pushed handoff and returns a snapshot when the window elapses. */
  Record(sample: SeamlessTimingSample, nowMs: number): SeamlessTimingSnapshot | undefined {
    this.EnsureWindow(nowMs);
    this.completed += 1;
    for (const phase of SEAMLESS_TIMING_PHASES) {
      this.phases[phase].Add(sample[phase], this.maxSamplesPerWindow);
    }
    return this.FlushIfDue(nowMs);
  }

  /** 记录一次失败或中止的切换。 / Records one failed or aborted handoff. */
  RecordAborted(nowMs: number): SeamlessTimingSnapshot | undefined {
    this.EnsureWindow(nowMs);
    this.aborted += 1;
    return this.FlushIfDue(nowMs);
  }

  /** 无论窗口是否到期都输出当前快照；空窗口返回 undefined。 / Emits the current window regardless of age; empty windows return undefined. */
  Flush(nowMs: number): SeamlessTimingSnapshot | undefined {
    if (this.completed === 0 && this.aborted === 0) return undefined;
    const phases = {} as Record<SeamlessTimingPhase, SeamlessTimingPhaseSnapshot>;
    for (const phase of SEAMLESS_TIMING_PHASES) phases[phase] = this.phases[phase].Snapshot();
    const snapshot: SeamlessTimingSnapshot = {
      windowMs: Math.max(0, nowMs - this.windowStartedAtMs),
      completed: this.completed,
      aborted: this.aborted,
      bucketBoundsMs: SEAMLESS_TIMING_BUCKETS_MS,
      phases,
    };
    this.windowStartedAtMs = nowMs;
    this.completed = 0;
    this.aborted = 0;
    this.phases = SeamlessHandoffTimingStats.NewPhases();
    return snapshot;
  }

  private EnsureWindow(nowMs: number): void {
    if (this.windowStartedAtMs === 0) this.windowStartedAtMs = nowMs;
  }

  private FlushIfDue(nowMs: number): SeamlessTimingSnapshot | undefined {
    return nowMs - this.windowStartedAtMs >= this.flushIntervalMs ? this.Flush(nowMs) : undefined;
  }

  private static NewPhases(): Record<SeamlessTimingPhase, PhaseWindow> {
    const phases = {} as Record<SeamlessTimingPhase, PhaseWindow>;
    for (const phase of SEAMLESS_TIMING_PHASES) phases[phase] = new PhaseWindow();
    return phases;
  }
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  return sorted[index];
}
