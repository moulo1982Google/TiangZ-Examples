import { clientMessageHandler, type ClientMessageHandler } from "../../Generated/SDK/Core/Net/ClientMessageDispatcher";
import { ClientMessages } from "../../Generated/SDK/Generated/Model/demo/protocol/messageDescriptors";
import type { G2C_SeamlessZoneHandoff } from "../../Generated/SDK/Generated/Model/demo/protocol/messages";
import type { MapWorld } from "../MapWorld";
import { MapMessageScope } from "../MapMessageScope";

@clientMessageHandler(MapMessageScope, ClientMessages.SeamlessZoneHandoff)
export class G2C_SeamlessZoneHandoffHandler implements ClientMessageHandler<MapWorld, G2C_SeamlessZoneHandoff> {
  handle(world: MapWorld, message: G2C_SeamlessZoneHandoff): void {
    world.applySeamlessZoneHandoff(message);
  }
}
