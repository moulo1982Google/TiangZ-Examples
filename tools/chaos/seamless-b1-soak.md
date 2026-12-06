# 无缝大世界（Route B1）长稳压测与 220 机器隔离执行说明

本套件专门验证 **无缝大世界 B1（2D `World 1: Map 1 <-> Map 2` + 3D `World 2: Map 100 <-> Map 101` + 动态分片 Sharding + 静默热切 SeamlessHandoff）** 在持续高并发跨界、分片扩缩容、断线重连与重登恢复下的长期稳定性与内存趋势。

## 1. 持续核查的 9 项核心不变量

1. **`handoff_epoch_monotonic`**：同一连接会话内 `G2C_SeamlessZoneHandoff.handoffEpoch` 严格单调递增，零重放、零回退。
2. **`world_coord_continuity_no_snapback`**：每次跨区热切后世界坐标连续，无跳回出生点，且目标图初始 `G2C_AoiDelta` 严格排除观察者自身防二次回拉。
3. **`movement_sequence_monotonicity`**：连续往返穿越边界（`sequence > 100+`）期间，2D `C2M_Move` 与 3D `C2M_NavigateInput` 序号连续递增不断流。
4. **`dynamic_shard_split_and_directory_health`**：并发玩家超过 `softMaxPlayers = 2` 自动裂变出 `Shard #2+`，且预留席位无泄漏。
5. **`unsynchronized_local_entity_rpc_rejection_guard`**：在收到 `G2C_SeamlessZoneHandoff` 后、发送 `C2G_MapSnapshotReady` 前的未同步窗口内，故意发送局部实体攻击请求必须被服务端安全拦截且零未捕获异常；同步后 `C2M_UseItem` 正常生效。
6. **`mid_handoff_disconnect_and_reconnect_recovery`**：跨界前后主动物理断连并立即重连进图，`GATE_PLAYER_LOCK` 与 `Location` 正常收敛无死锁。
7. **`cross_zone_logout_and_relogin_coordinate_recovery`**：在邻区（如 Zone 2）下线后传默认起始图 ID 重登，自动恢复至下线所在 Zone 的活跃分片与原世界坐标。
8. **`legacy_client_coexistence`**：`supportsSeamlessHandoff = false` 的旧客户端与新客户端同区混跑互不干扰、不挂死。
9. **`server_rss_theil_sen_trend_and_clean_shutdown`**：持续采样服务端进程 RSS（计算 `Theil-Sen` 每小时内存斜率），结束时 `shutdown` 全员零强杀退出（`exitCode === 0`）。

## 2. 本机命令（安全边界：无参数默认仅输出计划）

### 2.1 计时与内存诊断产物

- `events.jsonl` 每轮 `epoch_passed` 中：`seamTraverseP50Ms/P99Ms` 是**往返穿越耗时**（掉头起步到下一次跨界通知，含走过防抖缓冲带的时间，不是切换耗时）；`snapshotReadyRttP50Ms/P99Ms` 是客户端确认跨界后 `mapSnapshotReady` 往返耗时，即新地图恢复可交互所需时间。
- Gate 每 60 秒输出一条 `seamless handoff timing` 日志，按 `lockWait / acquire / resolve / transfer / total` 五个阶段给出窗口内 P50/P99/最大值及直方图；`total` 为 Gate 收到 MapHost 越界请求到推送 `G2C_SeamlessZoneHandoff` 的耗时，不含 MapHost 越界检测（每 50ms 一帧）与 MapHost→Gate 投递。
- `metrics.jsonl` 每 30 秒抓取引擎 `/metrics`：`rssBytes`、`heapUsedBytes`、`heapTotalBytes`、`gcCount`、`gcMs`。`summary.json.memoryDiagnostics` 按窗口最低点（近似 GC 后存活量）计算 V8 堆与 RSS 斜率，仅作诊断，不参与门禁；RSS 门禁仍按 `resources.jsonl` 每轮边界采样计算，口径与历史运行一致。

```powershell
# 1) 仅打印计划（不启动任何进程）
npm run soak:seamless

# 2) 本机 25 秒隔离快速冒烟（临时目录 + 随机空闲回环端口）
npm run soak:seamless -- --smoke

# 3) 本机自定义时长运行（需显式确认字符串）
npm run soak:seamless -- --run --seconds 1800 --players 24 --confirm run-isolated-seamless-b1-soak
```

## 3. 220 机器（`dbproxy-test` / `192.168.0.220`）完全隔离长稳流程

> **安全红线**：`192.168.0.220` 上运行有 `goudao-gray-220-*` 等灰度容器。`seamless_220_soak.mjs` 强制使用 `--network none`（容器私有回环网络，**零宿主机端口占用、零外部容器接触**）并将全部构建与证据隔离在 `/sas/tiangz-b1-soak` 下。未经用户明确指令，不得执行 `--stage` / `--start`。

```powershell
# 1) 查看 220 执行计划（纯本地输出，不发 SSH）
npm run soak:seamless:220

# 2) 只读预检 220 环境（检查 SSH、/sas 剩余空间、tiangz-linux-builder 镜像与工具链）
npm run soak:seamless:220 -- --check

# 3) 同步代码并在 220 隔离容器内编译 Linux 制品（用户确认后执行）
npm run soak:seamless:220 -- --stage --confirm stage-isolated-b1-soak-on-220

# 4) 在 220 后台启动隔离长稳（例如 8 小时 / 24 并发玩家，用户确认后执行）
npm run soak:seamless:220 -- --start --hours 8 --players 24 --confirm run-isolated-b1-soak-on-220

# 5) 随时查看 220 长稳实时进度与汇总报告 / 优雅停止
npm run soak:seamless:220 -- --status
npm run soak:seamless:220 -- --stop
```

## 4. 512 玩家 12-Zone（单进程 70%–80% CPU）预设命令

- `--zone-preset 12z`：启用 8 个 2D Zone（`1,2,11..16`）+ 4 个 3D Zone（`100..103`）的双轴网格与分级 AOI/入图速率覆写，默认参数在 `220` 已实测校准为 `inZoneDwellMs=36000`、`patrolPauseMs=6000`、`inZoneMoveMs=2000`、`crossMoveMs=600`、`bootSettleMs=16000`（单进程 release 中位 CPU `78.9%`）。

```powershell
# 220 Docker release 2 小时 512 人长稳（70%–80% 目标水位）
npm run soak:seamless:220 -- --start --profile release --topology single-process --zone-preset 12z --hours 2 --players 512 --epoch-seconds 180 --scale-down-every 6 --cpus 12 --memory 8g --confirm run-isolated-b1-soak-on-220

# 本地开发机跑同模型（强单核对比延迟基线）或加压到 1024 人
node perf/chaos/run_seamless_b1_soak.mjs --run --profile release --topology single-process --zone-preset 12z --players 512 --seconds 600 --epoch-seconds 180 --scale-down-every 0 --confirm run-isolated-seamless-b1-soak
node perf/chaos/run_seamless_b1_soak.mjs --run --profile release --topology single-process --zone-preset 12z --players 1024 --shard-soft-cap 48 --shard-hard-cap 64 --in-zone-dwell-ms 4500 --patrol-pause-ms 2400 --seconds 600 --epoch-seconds 180 --scale-down-every 0 --confirm run-isolated-seamless-b1-soak
```
