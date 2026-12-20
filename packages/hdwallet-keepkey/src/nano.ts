import * as Messages from "@keepkey/device-protocol/lib/messages_pb";
import * as NanoMessages from "@keepkey/device-protocol/lib/messages-nano_pb";
import * as core from "@keepkey/hdwallet-core";

import { Transport } from "./transport";

export function nanoGetAccountPaths(msg: core.NanoGetAccountPaths): Array<core.NanoAccountPath> {
  return [
    {
      addressNList: [0x80000000 + 44, 0x80000000 + core.slip44ByCoin("Nano"), 0x80000000 + msg.accountIdx],
    },
  ];
}

export async function nanoGetAddress(transport: Transport, msg: core.NanoGetAddress): Promise<string> {
  const getAddr = new NanoMessages.NanoGetAddress();
  getAddr.setAddressNList(msg.addressNList);
  getAddr.setShowDisplay(msg.showDisplay !== false);
  const response = await transport.call(Messages.MessageType.MESSAGETYPE_NANOGETADDRESS, getAddr, {
    msgTimeout: core.LONG_TIMEOUT,
  });

  const nanoAddress = response.proto as NanoMessages.NanoAddress;
  return core.mustBeDefined(nanoAddress.getAddress());
}
