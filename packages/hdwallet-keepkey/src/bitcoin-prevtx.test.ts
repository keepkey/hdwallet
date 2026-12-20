import * as Messages from "@keepkey/device-protocol/lib/messages_pb";
import * as Types from "@keepkey/device-protocol/lib/types_pb";
import * as core from "@keepkey/hdwallet-core";
import { Transaction } from "@shapeshiftoss/bitcoinjs-lib";

import { btcSignTx } from "./bitcoin";

const wallet = { btcSupportsCoin: async () => true } as unknown as core.BTCWallet;
const T = Types.RequestType;
const M = Messages.MessageType;
const S = core.BTCInputScriptType;
const tx = new Transaction();
tx.version = 2;
tx.addInput(Buffer.alloc(32, 10), 3);
tx.setWitness(0, [Buffer.from([1, 2, 3])]);
tx.addOutput(Buffer.from("0014" + "11".repeat(20), "hex"), 20000);
tx.addOutput(Buffer.from("a914" + "22".repeat(20) + "87", "hex"), 40000);

const swap: core.BTCSignTxKK = {
  coin: "Litecoin",
  inputs: [
    {
      txid: tx.getId(),
      vout: 0,
      scriptType: S.SpendWitness,
      addressNList: [0x80000054, 0x80000002, 0x80000000, 0, 0],
      amount: "20000",
      hex: tx.toHex(),
    },
    {
      txid: tx.getId(),
      vout: 1,
      scriptType: S.SpendP2SHWitness,
      addressNList: [0x80000031, 0x80000002, 0x80000000, 0, 1],
      amount: "40000",
      hex: tx.toHex(),
    },
  ],
  outputs: [{ address: "ltc1qw508d6qejxtdg4y5r3zarvary0c5xw7kgmn4n9", amount: "59000" }],
};

function transport(call: jest.Mock) {
  return { call, lockDuring: <R>(fn: () => Promise<R>) => fn() } as any;
}

function request(type: Types.RequestTypeMap[keyof Types.RequestTypeMap], index = 0, signature?: number) {
  const details = new Types.TxRequestDetailsType();
  details.setTxHash(Buffer.from(tx.getId(), "hex"));
  details.setRequestIndex(index);
  const proto = new Messages.TxRequest();
  proto.setRequestType(type);
  proto.setDetails(details);
  if (signature !== undefined) {
    const serialized = new Types.TxRequestSerializedType();
    serialized.setSignatureIndex(signature);
    serialized.setSignature(Buffer.from([signature + 1]));
    proto.setSerialized(serialized);
  }
  return { proto, message_enum: M.MESSAGETYPE_TXREQUEST };
}

describe("previous transaction requests for multi-input witness spends", () => {
  it("serves the non-witness transaction and both output indexes of a shared Litecoin parent", async () => {
    const requests = [
      request(T.TXMETA),
      request(T.TXINPUT),
      request(T.TXOUTPUT),
      request(T.TXOUTPUT, 1, 0),
      request(T.TXFINISHED, 0, 1),
    ];
    const replies: Types.TransactionType[] = [];
    const call = jest.fn(async (type: number, msg: Messages.TxAck) => {
      if (type === M.MESSAGETYPE_TXACK) {
        const reply = Messages.TxAck.deserializeBinary(msg.serializeBinary()).getTx();
        if (!reply) throw new Error("Empty TxAck");
        replies.push(reply);
      }
      return requests.shift();
    });
    const result = await btcSignTx(wallet, transport(call), swap);
    expect(result.signatures).toEqual(["01", "02"]);
    expect(replies[0].getVersion()).toBe(2);
    expect(replies[0].getInputsCnt()).toBe(1);
    expect(replies[0].getOutputsCnt()).toBe(2);
    expect(replies[1].getInputsList()[0].getPrevIndex()).toBe(3);
    expect(replies.slice(2).map((r) => r.getBinOutputsList()[0].getAmount())).toEqual([20000, 40000]);
    expect(Buffer.from(replies[3].getBinOutputsList()[0].getScriptPubkey_asU8())).toEqual(tx.outs[1].script);
  });

  it("checks the second output of a shared transaction before contacting the device", async () => {
    const call = jest.fn();
    const wrong = { ...swap, inputs: [swap.inputs[0], { ...swap.inputs[1], amount: "40001" }] };
    await expect(btcSignTx(wallet, transport(call), wrong)).rejects.toThrow(/output or amount mismatch/);
    expect(call).not.toHaveBeenCalled();
  });

  it("refuses the wrong parent before signing", async () => {
    const call = jest.fn();
    const wrong = { ...swap, inputs: [{ ...swap.inputs[0], txid: "ff".repeat(32) }, swap.inputs[1]] };
    await expect(btcSignTx(wallet, transport(call), wrong)).rejects.toThrow(/transaction ID mismatch/);
    expect(call).not.toHaveBeenCalled();
  });

  it("reports a missing parent when firmware asks for it", async () => {
    const call = jest.fn().mockResolvedValue(request(T.TXMETA));
    const missing = { ...swap, inputs: swap.inputs.map((input) => ({ ...input, tx: undefined, hex: "" })) };
    await expect(btcSignTx(wallet, transport(call), missing)).rejects.toThrow(/unavailable previous transaction/);
    expect(call).toHaveBeenCalledTimes(1);
  });
});
