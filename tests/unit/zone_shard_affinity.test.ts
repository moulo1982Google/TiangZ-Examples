import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { GlobalIdSystem } from "../../../TiangZ/app/core/public";
import { InitializeGameSingletons } from "../../../TiangZ/app/core/runtime/Game";
import { SingletonRegistry } from "../../../TiangZ/app/core/runtime/Singleton";
import { MapAdmission } from "../../modules/mmorpg/src/model/mapHost/MapAdmission";
import { MapManagerComponent } from "../../modules/mmorpg/src/model/mapManager/MapManagerComponent";
import { PartyDirectoryComponent } from "../../modules/mmorpg/src/model/party/PartyDirectoryComponent";
import {
  DynamicMapProtocol,
  LocationProtocol,
  MapHostControlProtocol,
  PublicMapHostProtocol,
} from "../../modules/mmorpg/src/model/generated/server/demo/protocol/rpcs";

beforeEach(() => {
  InitializeGameSingletons();
  let next = 20000n;
  vi.spyOn(GlobalIdSystem.Instance, "Next").mockImplementation(() => next++);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  SingletonRegistry.DestroyAll();
});

function createShardingFixture(softMaxPlayers = 2, hardMaxPlayers = 4) {
  const manager = new MapManagerComponent();
  const partyDirectory = new PartyDirectoryComponent();
  const hosts = new Map<string, ReturnType<typeof makeHost>>();
  const liveLocations = new Map<bigint, { mapId: number; mapInstanceId: bigint }>();
  const logger = { info: vi.fn(), warn: vi.fn() };

  function makeHost(name: string, port: number) {
    const admission = new MapAdmission();
    admission.Configure({ maxMaps: 4, maxPlayers: 100, mapConfigIds: [1, 2] });
    return {
      admission,
      occupants: new Map<bigint, Set<bigint>>(),
      assignments: new Map<bigint, any>(),
      endpoint: { name, ip: "127.0.0.1", port, protocol: "tcp", audience: "inner" },
    };
  }

  const call = vi.fn(async (endpoint: { name: string }, protocol: unknown, request: any) => {
    const h = hosts.get(endpoint.name)!;
    if (protocol === MapHostControlProtocol.CreateAssigned) {
      if (!h.assignments.has(request.mapInstanceId)) {
        h.admission.RequireCreation(request.mapConfigId, h.assignments.size);
        h.assignments.set(request.mapInstanceId, { ...request });
        h.occupants.set(request.mapInstanceId, new Set());
        if (request.channelId) h.admission.AddChannel(request.mapInstanceId, request.channelId, request.maxPlayers);
      }
      return {
        instance: {
          mapInstanceId: request.mapInstanceId,
          mapConfigId: request.mapConfigId,
          mapHostName: endpoint.name,
          dynamic: true,
          mapHost: h.endpoint,
        },
      };
    }
    if (protocol === PublicMapHostProtocol.Reserve) {
      const expires = h.admission.Reserve(
        request.mapInstanceId,
        request.characterId,
        h.occupants,
        Date.now(),
        request.reservationId ?? "",
        request.maxOccupancy,
      );
      return {
        accepted: expires > 0,
        expiresAtMs: BigInt(expires),
        hostOccupied: h.admission.Occupied(h.occupants).size,
      };
    }
    if (protocol === PublicMapHostProtocol.ReleaseReservation) {
      return {
        released: h.admission.ReleaseReservation(
          request.mapInstanceId,
          request.characterId,
          request.reservationId,
          h.occupants,
        ),
      };
    }
    if (protocol === PublicMapHostProtocol.Status) {
      h.admission.Sweep(h.occupants);
      return {
        found: h.assignments.has(request.mapInstanceId),
        playerCount: h.occupants.get(request.mapInstanceId)?.size ?? 0,
        reservedCount: h.admission.Channels.get(request.mapInstanceId)?.reservations.size ?? 0,
      };
    }
    if (protocol === DynamicMapProtocol.Dispose) {
      h.assignments.delete(request.mapInstanceId);
      h.occupants.delete(request.mapInstanceId);
      h.admission.Channels.delete(request.mapInstanceId);
      return { disposed: true };
    }
    throw new Error(`unexpected RPC: ${String(protocol)}`);
  });

  const callOne = vi.fn(async (sceneType: string, protocol: unknown, request: any) => {
    if (sceneType === "Location" && protocol === LocationProtocol.Resolve) {
      const found = liveLocations.get(request.characterId);
      return found
        ? { found: true, location: { mapId: found.mapId, mapInstanceId: found.mapInstanceId } }
        : { found: false };
    }
    throw new Error(`unexpected callOne: ${sceneType}`);
  });

  Object.defineProperty(manager, "publicRecoveryReadyAt", { value: 0, configurable: true });
  Object.defineProperty(manager, "owner", {
    value: {
      logger,
      GetComponent: (ctor: unknown) => {
        if (ctor === PartyDirectoryComponent) return partyDirectory;
        throw new Error("missing component");
      },
      scenes: {
        call,
        callOne,
        many: (kind: string) => (kind === "Location" ? [{ name: "location_1" }] : []),
      },
    },
  });

  manager.ConfigurePublicMaps([
    { mapConfigId: 1, maxPlayers: hardMaxPlayers, softMaxPlayers, minChannels: 1, idleTimeoutMs: 30_000 },
    { mapConfigId: 2, maxPlayers: hardMaxPlayers, softMaxPlayers, minChannels: 1, idleTimeoutMs: 30_000 },
  ]);

  hosts.set("host-a", makeHost("host-a", 7401));
  hosts.set("host-b", makeHost("host-b", 7402));
  for (const h of hosts.values()) {
    manager.Register({
      endpoint: h.endpoint,
      generation: 1n,
      staticMapCount: 0,
      dynamicMapCount: 0,
      playerCount: 0,
      assignments: [],
      maxMaps: 4,
      maxPlayers: 100,
      mapConfigIds: [1, 2],
    });
  }

  return { manager, partyDirectory, hosts, liveLocations };
}

test("splits only the overloaded zone at softMaxPlayers while allowing party and chase affinity to overflow up to hardMaxPlayers", async () => {
  const f = createShardingFixture(2, 4);

  // Two ordinary players fill Zone 2 Shard #1 up to softMaxPlayers=2
  const p1 = await f.manager.AcquirePublicMap({ mapConfigId: 2, characterId: 101n, preferredInstanceId: 0n });
  const p2 = await f.manager.AcquirePublicMap({ mapConfigId: 2, characterId: 102n, preferredInstanceId: 0n });
  expect(p1.instance.mapInstanceId).toBe(p2.instance.mapInstanceId);
  expect(p1.channelId).toBe(1);
  expect(p1.reservationId).toBeTruthy();

  // Uncommitted AcquirePublicMap must NOT pollute recentCrossings (P1-1)
  expect((f.manager as any).recentCrossings.has(101n)).toBe(false);
  f.manager.RecordZoneCrossing({ characterId: 101n, mapConfigId: 2, mapInstanceId: p1.instance.mapInstanceId });

  // Third ordinary player exceeds softMaxPlayers=2 -> auto-splits Zone 2 Shard #2 while Zone 1 remains untouched
  const p3 = await f.manager.AcquirePublicMap({ mapConfigId: 2, characterId: 103n, preferredInstanceId: 0n });
  expect(p3.channelId).toBe(2);
  expect(p3.instance.mapInstanceId).not.toBe(p1.instance.mapInstanceId);
  f.manager.RecordZoneCrossing({ characterId: 103n, mapConfigId: 2, mapInstanceId: p3.instance.mapInstanceId });

  // Party Affinity: player 104 is in a party with leader 101 (who is in Shard #1).
  // Even though Shard #1 already reached softMaxPlayers=2, player 104 overflows into Shard #1 (<= hardMaxPlayers=4).
  const domains = (f.partyDirectory as any).domains as Map<string, any>;
  domains.set("org.tiangz.mmorpg", {
    policy: { maxMembers: 5, invitationMs: 30_000, offlineRetentionMs: 60_000 },
    parties: new Map([[9001n, { id: 9001n, leaderId: 101n, revision: 1, members: [101n, 104n] }]]),
    membership: new Map([[101n, 9001n], [104n, 9001n]]),
    presence: new Map(),
    invitations: new Map(),
    receipts: new Map(),
  });
  const p4 = await f.manager.AcquirePublicMap({
    mapConfigId: 2,
    characterId: 104n,
    preferredInstanceId: 0n,
    partyNamespace: "org.tiangz.mmorpg",
  });
  expect(p4.instance.mapInstanceId).toBe(p1.instance.mapInstanceId);
  expect(p4.channelId).toBe(1);

  // Chase Affinity: player 105 chases target 103 who recently crossed into Shard #2
  const p5 = await f.manager.AcquirePublicMap({
    mapConfigId: 2,
    characterId: 105n,
    preferredInstanceId: 0n,
    chaseTargetCharacterId: 103n,
  });
  expect(p5.instance.mapInstanceId).toBe(p3.instance.mapInstanceId);
  expect(p5.channelId).toBe(2);

  // Real-time Location lookup for party member whose crossing hint expired (>20s ago)
  f.liveLocations.set(101n, { mapId: 2, mapInstanceId: p1.instance.mapInstanceId });
  (f.manager as any).recentCrossings.delete(101n);
  domains.get("org.tiangz.mmorpg").parties.get(9001n).members.push(106n);
  domains.get("org.tiangz.mmorpg").membership.set(106n, 9001n);
  const p6 = await f.manager.AcquirePublicMap({
    mapConfigId: 2,
    characterId: 106n,
    preferredInstanceId: 0n,
    partyNamespace: "org.tiangz.mmorpg",
  });
  expect(p6.instance.mapInstanceId).toBe(p1.instance.mapInstanceId);
});

test("idempotent ReleaseReservation refuses stale reservationId and releases only matching token", () => {
  const admission = new MapAdmission();
  admission.AddChannel(500n, 1, 2);
  const occupants = new Map<bigint, Set<bigint>>([[500n, new Set()]]);

  const exp1 = admission.Reserve(500n, 77n, occupants, 1000, "res:1", 2);
  expect(exp1).toBe(31000);
  // Newer attempt supersedes token without extending deadline
  const exp2 = admission.Reserve(500n, 77n, occupants, 2000, "res:2", 2);
  expect(exp2).toBe(31000);

  // Late release for res:1 MUST NOT delete res:2
  expect(admission.ReleaseReservation(500n, 77n, "res:1", occupants, 2500)).toBe(false);
  expect(admission.ReservedCount(500n, occupants, 2500)).toBe(1);

  // Matching release for res:2 succeeds
  expect(admission.ReleaseReservation(500n, 77n, "res:2", occupants, 2600)).toBe(true);
  expect(admission.ReservedCount(500n, occupants, 2600)).toBe(0);
});
