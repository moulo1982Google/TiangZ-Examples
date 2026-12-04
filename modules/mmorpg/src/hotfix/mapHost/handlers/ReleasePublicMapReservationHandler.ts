import {
  MapHostComponent,
  MapHostScene,
  PublicMapHostProtocol,
  type MM2M_ReleasePublicMapReservation,
  type M2MM_ReleasePublicMapReservation,
} from "#tiangz/module";
import { rpcHandler, type SceneRpcHandler } from "#tiangz/model";

@rpcHandler(MapHostScene, PublicMapHostProtocol.ReleaseReservation)
export class ReleasePublicMapReservationHandler implements SceneRpcHandler<
  MapHostScene,
  MM2M_ReleasePublicMapReservation,
  M2MM_ReleasePublicMapReservation
> {
  /** 仅按精确 reservationId 释放未消费预留，避免迟到释放误伤新预留。 / Releases an unconsumed reservation only on exact reservationId match. */
  handle(
    scene: MapHostScene,
    request: MM2M_ReleasePublicMapReservation,
  ): M2MM_ReleasePublicMapReservation {
    const host = scene.GetComponent(MapHostComponent);
    return {
      rpcId: request.rpcId,
      released: host.ReleasePublicMapReservation(
        request.mapInstanceId,
        request.characterId,
        request.reservationId,
      ),
    };
  }
}
