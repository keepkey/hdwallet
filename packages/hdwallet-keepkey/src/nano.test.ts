/**
 * Unit tests for the Nano (XNO) GetAddress wrapper and account paths.
 */
import * as NanoMessages from "@keepkey/device-protocol/lib/messages-nano_pb";
import * as core from "@keepkey/hdwallet-core";

import { nanoGetAccountPaths, nanoGetAddress } from "./nano";
import { messageNameRegistry, messageTypeRegistry } from "./typeRegistry";

const MESSAGETYPE_NANOGETADDRESS = 700;
const MESSAGETYPE_NANOADDRESS = 701;

// m/44'/165'/0' — Nano's hardened BIP44 path.
const NANO_ACCOUNT_0_PATH = [0x80000000 + 44, 0x80000000 + 165, 0x80000000];
const GENESIS_ADDRESS = "nano_3t6k35gi95xu6tergt6p69ck76ogmitsa8mnijtpxm9fkcm736xtoncuohr3";

function makeMockTransport(callImpl: jest.Mock) {
  return { debugLink: false, call: callImpl, lockDuring: <T>(fn: () => Promise<T>) => fn() } as any;
}

function nanoAddressResponse(showDisplayCheck?: (msg: any) => void) {
  return jest.fn().mockImplementation((mtype: number, msg: any) => {
    expect(mtype).toBe(MESSAGETYPE_NANOGETADDRESS);
    expect(msg).toBeInstanceOf(NanoMessages.NanoGetAddress);
    expect(msg.getAddressNList()).toEqual(NANO_ACCOUNT_0_PATH);
    showDisplayCheck?.(msg);
    const respProto = new NanoMessages.NanoAddress();
    respProto.setAddress(GENESIS_ADDRESS);
    return Promise.resolve({
      message_enum: MESSAGETYPE_NANOADDRESS,
      message_type: "NanoAddress",
      proto: respProto,
    });
  });
}

describe("Nano GetAddress", () => {
  it("registers NanoAddress (701) with the transport", () => {
    expect(messageTypeRegistry[MESSAGETYPE_NANOADDRESS]).toBe(NanoMessages.NanoAddress);
    expect(messageNameRegistry[MESSAGETYPE_NANOADDRESS]).toBe("NANOADDRESS");
  });

  it("nanoGetAccountPaths uses m/44'/165'/accountIdx'", () => {
    expect(core.slip44ByCoin("Nano")).toBe(165);
    expect(nanoGetAccountPaths({ accountIdx: 0 })).toEqual([{ addressNList: NANO_ACCOUNT_0_PATH }]);
    expect(nanoGetAccountPaths({ accountIdx: 2 })[0].addressNList[2]).toBe(0x80000000 + 2);
  });

  it("sends NanoGetAddress (700) with showDisplay and returns the device address", async () => {
    const transport = makeMockTransport(nanoAddressResponse((msg) => expect(msg.getShowDisplay()).toBe(true)));
    await expect(nanoGetAddress(transport, { addressNList: NANO_ACCOUNT_0_PATH, showDisplay: true })).resolves.toBe(
      GENESIS_ADDRESS
    );
  });
});
