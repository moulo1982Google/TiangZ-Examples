import { Application, Container, Graphics, Text } from "pixi.js";

import type { RpcSocket } from "../Generated/SDK/Core/Net/RpcSocket";
import { CreateOperationId } from "../Generated/SDK/Core/Protocol/OperationId";
import { GateClient, MapClient } from "../Generated/SDK/Generated/Model/demo/protocol/clients";
import type {
  G2C_BuffAdded,
  G2C_BuffDetail,
  G2C_BuffRemoved,
  G2C_EntityMove,
  G2C_EnterMap,
  G2C_SeamlessZoneHandoff,
  ItemSnapshot,
  MapEntitySnapshot,
  UnitNumericDelta,
  UnitStateDelta,
} from "../Generated/SDK/Generated/Model/demo/protocol/messages";
import { BuffStateStore } from "../Generated/SDK/Demo/BuffStateStore";
import { CharacterSprite } from "./CharacterSprite";
import { GameConfigs, SpatialMode } from "../Generated/SDK/Generated/Config";

const PIXELS_PER_METER = 12;
const MOVE_INPUT_HEARTBEAT_SECONDS = 0.5;

interface EntityView {
  readonly root: Container;
  readonly label: Text;
  readonly appearance: CharacterSprite;
  targetX: number;
  targetY: number;
  facing: number;
  moving: boolean;
}

export interface SeamlessHudState {
  readonly worldId: number;
  readonly mapService: string;
  readonly mapId: number;
  readonly mapInstanceId: bigint;
  readonly channelId: number;
  readonly unitId: number;
  readonly zoneOriginX: number;
  readonly zoneOriginZ: number;
  readonly localX: number;
  readonly localZ: number;
  readonly worldX: number;
  readonly worldZ: number;
  readonly serverTick: number;
  readonly sequence: number;
  readonly entityCount: number;
}

export class MapWorld {
  private readonly world = new Container();
  private readonly backgroundLayer = new Container();
  private readonly entityLayer = new Container();
  private readonly entities = new Map<number, EntityView>();
  private readonly numerics = new Map<number, Map<number, bigint>>();
  private readonly numericServerTicks = new Map<string, number>();
  private readonly items = new Map<bigint, ItemSnapshot>();
  private readonly states = new Map<number, UnitStateDelta>();
  private readonly buffs = new BuffStateStore();
  private readonly mapClient: MapClient;
  private readonly gateClient: GateClient;
  private readonly pressed = new Set<string>();
  private sequence = 1;
  private movementHeartbeatElapsed = 0;
  private lastSentInputX = 0;
  private lastSentInputZ = 0;
  private hasSentMovement = false;
  private worldId: number;
  private currentMapId: number;
  private currentMapInstanceId: bigint;
  private currentMapService: string;
  private currentChannelId: number;
  private zoneOriginX: number;
  private zoneOriginZ: number;
  private cellSizeMeters: number;
  private widthCells: number;
  private depthCells: number;
  private handoffEpoch = 0;
  private lastServerTick = 0;
  private localMetersX = 0;
  private localMetersZ = 0;
  private hudRefreshElapsed = 0;
  private disposed = false;

  constructor(
    private readonly app: Application,
    socket: RpcSocket,
    private readonly localUnitId: number,
    private readonly enterMap: G2C_EnterMap,
    private readonly switchMap: () => void,
    private readonly onHudUpdate?: (hud: SeamlessHudState) => void,
  ) {
    const playerConfig = GameConfigs.PlayerConfig.Get(1);
    const mapConfig = GameConfigs.MapConfig.Get(enterMap.mapId);
    if (
      mapConfig.spatialMode !== SpatialMode.Grid2D ||
      enterMap.spatialMode !== mapConfig.spatialMode ||
      enterMap.navigationVersion !== mapConfig.navigationVersion ||
      enterMap.navigationHash !== mapConfig.navigationHash
    ) {
      throw new Error(`Pixi 2D地图空间契约不匹配: map=${enterMap.mapId}`);
    }
    this.worldId = enterMap.worldId ?? 0;
    this.currentMapId = enterMap.mapId;
    this.currentMapInstanceId = enterMap.mapInstanceId;
    this.currentMapService = enterMap.mapService;
    this.currentChannelId = enterMap.channelId ?? 0;
    this.zoneOriginX = enterMap.zoneOriginX ?? 0;
    this.zoneOriginZ = enterMap.zoneOriginZ ?? 0;
    this.cellSizeMeters = mapConfig.cellSizeMeters;
    this.widthCells = mapConfig.widthCells;
    this.depthCells = mapConfig.depthCells;
    this.lastServerTick = enterMap.serverTick ?? 0;
    this.localMetersX = enterMap.x;
    this.localMetersZ = enterMap.z;
    this.mapClient = new MapClient(socket);
    this.gateClient = new GateClient(socket);
    this.world.addChild(this.backgroundLayer);
    this.world.addChild(this.entityLayer);
    this.drawMap();
    app.stage.addChild(this.world);
    for (const entity of enterMap.entities) this.enter(entity);
    for (const item of enterMap.items) this.applyItem(item);
    if (!this.entities.has(localUnitId)) {
      this.enter({
        unitId: localUnitId,
        persistentId: 0n,
        account: enterMap.account,
        displayName: enterMap.account,
        x: enterMap.x,
        y: enterMap.y,
        z: enterMap.z,
        yaw: 0,
        alive: true,
        state: new Uint8Array(),
        cellX: Math.round(enterMap.x / GameConfigs.MapConfig.Get(enterMap.mapId).cellSizeMeters),
        cellZ: Math.round(enterMap.z / GameConfigs.MapConfig.Get(enterMap.mapId).cellSizeMeters),
        numerics: [],
        buffs: [],
        speedCellsPerSecond: playerConfig.moveSpeed,
        facing: 0,
        entityType: 1,
        configId: playerConfig.id,
        shopEnabled: false,
        presentationModelId: "",
        presentationStateId: 0,
        ownerUnitId: 0,
        ownerPersistentId: 0n,
        createdByAbilityId: 0,
        questStarterConfigIds: [],
        questEnderConfigIds: [],
        shopItemConfigIds: [],
        trainerId: 0,
        questEnabled: false,
        conversationEnabled: false,
        trainingEnabled: false,
        repairEnabled: false,
        recoveryEnabled: false,
        presentationLoadoutId: "",
        extensionCapabilities: [],
        runtimeProfileRevision: 0,
        ownedUnitReaction: 0,
        autoCastAbilityIds: [],
      });
    }
    this.emitHud();
    window.addEventListener("keydown", this.onKeyDown);
    window.addEventListener("keyup", this.onKeyUp);
    window.addEventListener("blur", this.onWindowBlur);
    document.addEventListener("visibilitychange", this.onVisibilityChange);
  }

  enter(snapshot: MapEntitySnapshot): void {
    this.buffs.ApplySnapshot(snapshot);
    const existing = this.entities.get(snapshot.unitId);
    if (existing) {
      // 无缝热切期间不覆盖本地玩家自身预测位置，仅合并属性。 / Preserve local player continuity across seamless handoff without snapping back to stale snapshots.
      if (snapshot.unitId !== this.localUnitId || this.handoffEpoch === 0) {
        this.setTarget(existing, snapshot.cellX, snapshot.cellZ, true);
      }
      existing.root.alpha = snapshot.isVisualMirror ? 0.72 : 1;
      this.applyNumerics(snapshot.numerics);
      return;
    }
    const root = new Container();
    root.alpha = snapshot.isVisualMirror ? 0.72 : 1;
    const appearance = new CharacterSprite(root, snapshot.facing);
    const label = new Text({
      text: snapshot.account,
      style: { fill: 0xeaf5f1, fontSize: 12, align: "center" },
    });
    label.anchor.set(0.5, 0);
    label.y = 22;
    root.addChild(label);
    this.entityLayer.addChild(root);
    const view = {
      root,
      label,
      appearance,
      targetX: 0,
      targetY: 0,
      facing: snapshot.facing,
      moving: false,
    };
    this.entities.set(snapshot.unitId, view);
    this.setTarget(view, snapshot.cellX, snapshot.cellZ, true);
    this.applyNumerics(snapshot.numerics);
    this.emitHud();
  }

  /**
   * 处理服务端推送的 B1 无缝跨 Zone / 同区切分片热切通知：
   * 1. 重锚定 serverTick 单调过滤水位与 movementSequence；
   * 2. 切换世界原点偏移（世界像素坐标连续，不跳帧、不删自身）；
   * 3. 原子清空非自身旧图实体并重绘当前区域底板与调试接缝线；
   * 4. 补发当前按键输入收敛兜底，并发出带 expectedMapInstanceId 的 C2G_MapSnapshotReady 拉取新图视野。
   */
  applySeamlessZoneHandoff(handoff: G2C_SeamlessZoneHandoff): void {
    if (handoff.handoffEpoch <= this.handoffEpoch) return;
    this.handoffEpoch = handoff.handoffEpoch;
    this.worldId = handoff.worldId;
    this.currentMapId = handoff.mapId;
    this.currentMapInstanceId = handoff.mapInstanceId;
    this.currentMapService = handoff.mapService;
    this.currentChannelId = handoff.channelId;
    this.zoneOriginX = handoff.zoneOriginX;
    this.zoneOriginZ = handoff.zoneOriginZ;
    this.widthCells = handoff.widthCells || this.widthCells;
    this.depthCells = handoff.depthCells || this.depthCells;
    this.cellSizeMeters = handoff.cellSizeMeters || this.cellSizeMeters;
    this.lastServerTick = handoff.serverTick;
    this.localMetersX = handoff.x;
    this.localMetersZ = handoff.z;

    // 重锚定 serverTick 水位表，避免切入年轻动态分片后属性包被静默丢弃。
    this.numericServerTicks.clear();
    if (handoff.movementSequence >= this.sequence) {
      this.sequence = handoff.movementSequence + 1;
    }

    for (const unitId of [...this.entities.keys()]) {
      if (unitId === this.localUnitId) continue;
      this.leave(unitId);
    }
    this.drawMap();

    const [inputX, inputZ] = this.inputDirection();
    this.sendMovement(inputX, inputZ);
    void this.confirmSeamlessSnapshotReady(handoff.handoffEpoch, handoff.mapInstanceId);
    this.emitHud();
  }

  private async confirmSeamlessSnapshotReady(
    expectedEpoch: number,
    expectedMapInstanceId: bigint,
  ): Promise<void> {
    const delaysMs = [0, 150, 300];
    for (let attempt = 0; attempt < delaysMs.length; attempt += 1) {
      if (delaysMs[attempt] > 0) {
        await new Promise((resolve) => setTimeout(resolve, delaysMs[attempt]));
      }
      if (this.disposed || this.handoffEpoch !== expectedEpoch) return;
      try {
        await this.gateClient.mapSnapshotReady({
          unitId: this.localUnitId,
          expectedMapInstanceId,
        });
        return;
      } catch (error) {
        if (attempt === delaysMs.length - 1) {
          console.error("无缝热切初始快照确认失败", error);
        }
      }
    }
  }

  leave(unitId: number): void {
    this.buffs.RemoveUnit(unitId);
    this.numerics.delete(unitId);
    this.states.delete(unitId);
    const prefix = `${unitId}:`;
    for (const key of [...this.numericServerTicks.keys()]) {
      if (key.startsWith(prefix)) this.numericServerTicks.delete(key);
    }
    const entity = this.entities.get(unitId);
    if (!entity) return;
    entity.appearance.dispose();
    entity.root.destroy({ children: true });
    this.entities.delete(unitId);
  }

  applyMovement(message: G2C_EntityMove): void {
    if (message.serverTick > this.lastServerTick) this.lastServerTick = message.serverTick;
    for (const movement of message.movements) {
      const entity = this.entities.get(movement.unitId);
      if (!entity) continue;
      entity.facing = movement.facing;
      entity.moving = movement.moving;
      this.setTarget(entity, movement.toCellX, movement.toCellZ, false);
      if (movement.unitId === this.localUnitId) {
        this.localMetersX = movement.toCellX * this.cellSizeMeters;
        this.localMetersZ = movement.toCellZ * this.cellSizeMeters;
      }
    }
  }

  applyNumerics(numerics: readonly UnitNumericDelta[], serverTick?: number): void {
    if (serverTick !== undefined && serverTick > this.lastServerTick) {
      this.lastServerTick = serverTick;
    }
    for (const numeric of numerics) {
      if (serverTick !== undefined) {
        const key = `${numeric.unitId}:${numeric.numericType}`;
        const previousTick = this.numericServerTicks.get(key);
        if (previousTick !== undefined && serverTick < previousTick) continue;
        this.numericServerTicks.set(key, serverTick);
      }
      const values = this.numerics.get(numeric.unitId) ?? new Map<number, bigint>();
      values.set(numeric.numericType, numeric.value);
      this.numerics.set(numeric.unitId, values);
      const entity = this.entities.get(numeric.unitId);
      if (entity) entity.label.text = `${entity.label.text.split("  HP")[0]}  HP ${values.get(1) ?? "--"}/${values.get(1_000) ?? "--"}`;
    }
  }

  applyStates(states: readonly UnitStateDelta[]): void {
    for (const state of states) {
      this.states.set(state.unitId, state);
      const entity = this.entities.get(state.unitId);
      if (!entity) continue;
      if (hasMember(state, 1)) entity.root.x = entity.targetX = this.worldMetersToScreen(this.zoneOriginX + state.x);
      if (hasMember(state, 3)) entity.root.y = entity.targetY = worldToScreenY(this.worldMetersToScreen(this.zoneOriginZ + state.z));
      entity.root.visible = !hasMember(state, 6) || state.alive;
    }
  }

  applyItem(item: ItemSnapshot): void {
    const current = this.items.get(item.itemId);
    if (current && current.version >= item.version) return;
    this.items.set(item.itemId, item);
    console.log(`道具 ${item.itemId} 数量更新为 ${item.count}，版本 ${item.version}`);
  }

  /** 合并公开Buff创建事件。 / Merges a public Buff creation event. */
  applyBuffAdded(message: G2C_BuffAdded): void {
    this.buffs.ApplyAdded(message);
  }

  /** 合并当前客户端有权接收的Buff详情。 / Merges Buff detail visible to the current client. */
  applyBuffDetail(message: G2C_BuffDetail): void {
    this.buffs.ApplyDetail(message);
  }

  /** 移除Buff并阻止迟到详情复活。 / Removes a Buff and rejects stale detail packets. */
  applyBuffRemoved(message: G2C_BuffRemoved): void {
    this.buffs.ApplyRemoved(message);
  }

  update(deltaSeconds: number): void {
    for (const entity of this.entities.values()) {
      const factor = Math.min(1, deltaSeconds * 14);
      entity.root.x += (entity.targetX - entity.root.x) * factor;
      entity.root.y += (entity.targetY - entity.root.y) * factor;
      entity.appearance.update(deltaSeconds, entity.facing, entity.moving);
    }
    const local = this.entities.get(this.localUnitId);
    if (local) {
      this.world.x = this.app.screen.width / 2 - local.root.x;
      this.world.y = this.app.screen.height / 2 - local.root.y;
    }
    this.syncMovementInput(deltaSeconds);
    this.hudRefreshElapsed += deltaSeconds;
    if (this.hudRefreshElapsed >= 0.15) {
      this.hudRefreshElapsed = 0;
      this.emitHud();
    }
  }

  dispose(): void {
    this.disposed = true;
    this.stopMovement();
    window.removeEventListener("keydown", this.onKeyDown);
    window.removeEventListener("keyup", this.onKeyUp);
    window.removeEventListener("blur", this.onWindowBlur);
    document.removeEventListener("visibilitychange", this.onVisibilityChange);
    for (const entity of this.entities.values()) entity.appearance.dispose();
    this.world.destroy({ children: true });
    this.entities.clear();
    this.numerics.clear();
    this.numericServerTicks.clear();
    this.items.clear();
    this.states.clear();
    this.buffs.Clear();
  }

  private drawMap(): void {
    for (const child of this.backgroundLayer.removeChildren()) {
      child.destroy();
    }
    const width = this.widthCells * PIXELS_PER_METER;
    const height = this.depthCells * PIXELS_PER_METER;
    const originX = this.worldMetersToScreen(this.zoneOriginX) - width / 2;
    const originY = worldToScreenY(this.worldMetersToScreen(this.zoneOriginZ)) - height / 2;
    const backgroundColor = this.currentMapId === 2 ? 0x3e4a76 : 0x245a4b;
    const background = new Graphics().rect(originX, originY, width, height).fill(backgroundColor);
    background.rect(originX, originY, width, height).stroke({ color: 0x4e8071, width: 1 });
    if (this.worldId > 0) {
      // 按世界坐标每 10m 绘制对齐网格线，直观验证跨区无缝热切时坐标与相机连续不跳帧。
      // Draw world-aligned 10m grid lines so seamless cross-zone handoffs show continuous camera/world alignment.
      const stepMeters = 10;
      const minWorldX = this.zoneOriginX - (this.widthCells * this.cellSizeMeters) / 2;
      const maxWorldX = this.zoneOriginX + (this.widthCells * this.cellSizeMeters) / 2;
      const minWorldZ = this.zoneOriginZ - (this.depthCells * this.cellSizeMeters) / 2;
      const maxWorldZ = this.zoneOriginZ + (this.depthCells * this.cellSizeMeters) / 2;
      for (let wx = Math.ceil(minWorldX / stepMeters) * stepMeters; wx <= maxWorldX; wx += stepMeters) {
        const sx = this.worldMetersToScreen(wx);
        background.moveTo(sx, originY).lineTo(sx, originY + height);
      }
      for (let wz = Math.ceil(minWorldZ / stepMeters) * stepMeters; wz <= maxWorldZ; wz += stepMeters) {
        const sy = worldToScreenY(this.worldMetersToScreen(wz));
        background.moveTo(originX, sy).lineTo(originX + width, sy);
      }
      background.stroke({ color: 0xffffff, width: 1, alpha: 0.08 });
      // 可视化调试辅助线：标示无缝区边界轮廓。
      background.rect(originX + 26 * PIXELS_PER_METER, originY + 26 * PIXELS_PER_METER, Math.max(0, width - 52 * PIXELS_PER_METER), Math.max(0, height - 52 * PIXELS_PER_METER))
        .stroke({ color: 0xf4d35e, width: 1.5, alpha: 0.45 });
    }
    this.backgroundLayer.addChild(background);
  }

  /** 将服务端米制X/Z坐标映射到Pixi像素平面。 / Maps server X/Z meters into the Pixi pixel plane. */
  private worldMetersToScreen(value: number): number {
    return value * PIXELS_PER_METER / this.cellSizeMeters;
  }

  private setTarget(entity: EntityView, cellX: number, cellZ: number, immediate: boolean): void {
    const worldX = this.zoneOriginX + cellX * this.cellSizeMeters;
    const worldZ = this.zoneOriginZ + cellZ * this.cellSizeMeters;
    entity.targetX = this.worldMetersToScreen(worldX);
    entity.targetY = worldToScreenY(this.worldMetersToScreen(worldZ));
    if (immediate) entity.root.position.set(entity.targetX, entity.targetY);
  }

  private emitHud(): void {
    this.onHudUpdate?.({
      worldId: this.worldId,
      mapService: this.currentMapService,
      mapId: this.currentMapId,
      mapInstanceId: this.currentMapInstanceId,
      channelId: this.currentChannelId,
      unitId: this.localUnitId,
      zoneOriginX: this.zoneOriginX,
      zoneOriginZ: this.zoneOriginZ,
      localX: this.localMetersX,
      localZ: this.localMetersZ,
      worldX: this.zoneOriginX + this.localMetersX,
      worldZ: this.zoneOriginZ + this.localMetersZ,
      serverTick: this.lastServerTick,
      sequence: this.sequence,
      entityCount: this.entities.size,
    });
  }

  private inputDirection(): [number, number] {
    const x = Number(this.pressed.has("ArrowRight") || this.pressed.has("KeyD"))
      - Number(this.pressed.has("ArrowLeft") || this.pressed.has("KeyA"));
    const y = Number(this.pressed.has("ArrowUp") || this.pressed.has("KeyW"))
      - Number(this.pressed.has("ArrowDown") || this.pressed.has("KeyS"));
    return [x, y];
  }

  /** 方向变化立即发送，持续移动仅每500ms保活；静止时不产生周期Move。 / Sends changes immediately, heartbeats movement every 500ms, and stays silent while idle. */
  private syncMovementInput(deltaSeconds: number): void {
    const [inputX, inputZ] = this.inputDirection();
    if (inputX !== this.lastSentInputX || inputZ !== this.lastSentInputZ) {
      this.sendMovement(inputX, inputZ);
      return;
    }
    if (inputX === 0 && inputZ === 0) {
      this.movementHeartbeatElapsed = 0;
      return;
    }
    this.movementHeartbeatElapsed += Math.max(0, deltaSeconds);
    if (this.movementHeartbeatElapsed < MOVE_INPUT_HEARTBEAT_SECONDS) return;
    this.sendMovement(inputX, inputZ);
  }

  private sendMovement(inputX: number, inputZ: number): void {
    this.lastSentInputX = inputX;
    this.lastSentInputZ = inputZ;
    this.hasSentMovement = true;
    this.movementHeartbeatElapsed = 0;
    void this.mapClient.move({ inputX, inputZ, sequence: this.sequence++ })
      .catch((error) => console.error("发送移动输入失败", error));
  }

  private stopMovement(): void {
    this.pressed.clear();
    if (!this.hasSentMovement || (this.lastSentInputX === 0 && this.lastSentInputZ === 0)) return;
    this.sendMovement(0, 0);
  }

  private readonly onKeyDown = (event: KeyboardEvent): void => {
    this.pressed.add(event.code);
    this.syncMovementInput(0);
    if (event.code === "KeyU" && !event.repeat) {
      const itemId = this.items.keys().next().value as bigint | undefined;
      if (itemId === undefined) return;
      void this.mapClient.useItem({ itemId, operationId: CreateOperationId("item") }).then(
        (response) => this.applyItem(response.item),
        (error) => console.error("使用道具失败", error),
      );
    }
    if (event.code === "KeyT" && !event.repeat) this.switchMap();
  };

  private readonly onKeyUp = (event: KeyboardEvent): void => {
    this.pressed.delete(event.code);
    this.syncMovementInput(0);
  };

  private readonly onWindowBlur = (): void => this.stopMovement();

  private readonly onVisibilityChange = (): void => {
    if (document.hidden) this.stopMovement();
  };
}

function worldToScreenY(worldY: number): number {
  return -worldY;
}

function hasMember(delta: UnitStateDelta, memberId: number): boolean {
  if (memberId < 32) return (delta.dirtyMaskLow & 2 ** memberId) !== 0;
  return (delta.dirtyMaskHigh & 2 ** (memberId - 32)) !== 0;
}
