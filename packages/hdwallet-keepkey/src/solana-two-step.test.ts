import * as Messages from "@keepkey/device-protocol/lib/messages_pb";
import * as Types from "@keepkey/device-protocol/lib/types_pb";
import * as core from "@keepkey/hdwallet-core";
import * as jspb from "google-protobuf";

import { KeepKeyHDWallet } from "./keepkey";
import { SolanaSignedTx } from "./solana";
import { Transport } from "./transport";

const MT = Messages.MessageType;
const GET = MT.MESSAGETYPE_GETFEATURES;
const CANCEL = MT.MESSAGETYPE_CANCEL;
const START = 758,
  REQUEST = 759,
  FINISH = 760,
  SIGNED = 753;
const bytes = (size: number, value: number) => new Uint8Array(size).fill(value);
const genesis = bytes(32, 17);
const challenge = bytes(32, 18);
const signature = bytes(64, 19);

function transaction(hash = 1, v0 = false) {
  // System transfer. The wallet supplies the message without signature slots.
  return {
    addressNList: [0x8000002c, 0x800001f5, 0x80000000, 0x80000000],
    rawTx: Uint8Array.from([
      ...(v0 ? [0x80] : []),
      1,
      0,
      1,
      3,
      ...bytes(32, 3),
      ...bytes(32, 4),
      ...bytes(32, 0),
      ...bytes(32, hash),
      1,
      2,
      2,
      0,
      1,
      12,
      2,
      0,
      0,
      0,
      1,
      ...bytes(7, 0),
      ...(v0 ? [0] : []),
    ]),
  };
}

function field1(...values: Uint8Array[]) {
  const writer = new jspb.BinaryWriter();
  for (const value of values) writer.writeBytes(1, value);
  return writer.getResultBuffer();
}

function fields(wire: Uint8Array) {
  const reader = new jspb.BinaryReader(wire);
  const result: Record<number, Uint8Array> = {};
  while (reader.nextField()) {
    if (reader.isDelimited()) result[reader.getFieldNumber()] = reader.readBytes();
    else reader.skipField();
  }
  return result;
}

// Exercise real Transport framing, protobuf registry and locking with a
// deterministic in-memory USB peer. There is no device or signing operation.
function fixture(capability = true, extra: number[] = []) {
  const replies: Uint8Array[] = [];
  const writes: { type: number; wire: Uint8Array }[] = [];
  const reply = (type: number, wire: Uint8Array) => {
    const frame = new Uint8Array(8 + wire.length);
    const header = new DataView(frame.buffer);
    frame.set([35, 35]);
    header.setUint16(2, type);
    header.setUint32(4, wire.length);
    frame.set(wire, 8);
    for (let i = 0; i < frame.length; i += 63) {
      const packet = new Uint8Array(64);
      packet[0] = 63;
      packet.set(frame.slice(i, i + 63), 1);
      replies.push(packet);
    }
  };
  let pending: number[] = [];
  const transport = new Transport(new core.Keyring(), {
    isOpened: async () => true,
    getDeviceID: async () => "fixture",
    connect: jest.fn(),
    disconnect: jest.fn(),
    readChunk: async () => {
      if (!replies.length) throw new Error("unexpected read");
      return replies.shift()!;
    },
    writeChunk: async (chunk) => {
      pending.push(...chunk.slice(1));
      const frame = Uint8Array.from(pending);
      const header = new DataView(frame.buffer);
      const end = 8 + header.getUint32(4);
      if (end > frame.length) return;
      writes.push({ type: header.getUint16(2), wire: frame.slice(8, end) });
      pending = [];
    },
  });
  const features = new Messages.Features();
  // The published proto predates capability 36. Its decoder must preserve it.
  features.setCapabilitiesList((capability ? [18, 36, ...extra] : [18]) as any);
  reply(MT.MESSAGETYPE_FEATURES, features.serializeBinary());
  const fail = () => {
    const failure = new Messages.Failure();
    failure.setCode(Types.FailureType.FAILURE_ACTIONCANCELLED);
    reply(MT.MESSAGETYPE_FAILURE, failure.serializeBinary());
  };
  const wallet = new KeepKeyHDWallet(transport);
  return { wallet, reply, fail, transport, writes, types: () => writes.map((w) => w.type) };
}

describe("Solana two-step device review", () => {
  it("keeps unrelated work behind both device confirmations, returning only the final signature", async () => {
    const f = fixture();
    f.reply(MT.MESSAGETYPE_BUTTONREQUEST, new Uint8Array());
    f.reply(REQUEST, field1(challenge));
    f.reply(MT.MESSAGETYPE_BUTTONREQUEST, new Uint8Array());
    f.reply(SIGNED, field1(signature));
    f.reply(MT.MESSAGETYPE_SUCCESS, new Uint8Array());
    const hash = Buffer.from(genesis);
    const initial = transaction();
    const refresh = jest.fn(async () => {
      hash.fill(0);
      initial.rawTx.fill(0);
      return transaction(2);
    });
    const review = f.wallet.solanaSignTxTwoStep(initial, hash, refresh);
    const queued = f.transport.call(MT.MESSAGETYPE_PING, new Messages.Ping());
    await expect(review).resolves.toEqual({ signature });
    await queued;
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(f.types()).toEqual([
      GET,
      START,
      MT.MESSAGETYPE_BUTTONACK,
      FINISH,
      MT.MESSAGETYPE_BUTTONACK,
      MT.MESSAGETYPE_PING,
    ]);
    const start = fields(f.writes[1].wire);
    const finish = fields(f.writes[3].wire);
    expect(fields(start[1])[3]).toEqual(transaction().rawTx);
    expect(fields(finish[1])[3]).toEqual(transaction(2).rawTx);
    expect(start[2]).toEqual(genesis);
    expect(finish[2]).toEqual(challenge);
    expect(finish[3]).toEqual(genesis);
  });

  it("requires both certified lookup capabilities before a guarded two-step review", async () => {
    const guarded = (n: number) => ({
      ...transaction(n, true),
      schema: {
        payload: Uint8Array.from(Buffer.from("4b4b534f4c53433104", "hex")),
        signature: bytes(64, 8),
        signerKeyId: 128,
      },
      certificate: bytes(139, 9),
      lutProof: {
        accounts: Array.from({ length: 20 }, (_, i) => bytes(32, i)),
        signature: bytes(64, n),
        signerKeyId: 128,
      },
    });
    for (const extra of [[], [33], [34]]) {
      const f = fixture(true, extra);
      await expect(f.wallet.solanaSignTxTwoStep(guarded(1), genesis, async () => guarded(2))).rejects.toThrow(
        /Guarded/
      );
      expect(f.types()).toEqual([GET]);
    }
    const f = fixture(true, [33, 34]);
    f.reply(REQUEST, field1(challenge));
    f.reply(SIGNED, field1(signature));
    await expect(f.wallet.solanaSignTxTwoStep(guarded(1), genesis, async () => guarded(2))).resolves.toEqual({
      signature,
    });
    expect(f.types()).toEqual([GET, START, FINISH]);
  });

  it("nests the exact certified v0 encoder output, allowing a refreshed transaction-bound LUT proof", async () => {
    const certified = (n: number) => ({
      ...transaction(n, true),
      tokenInfo: [{ mint: bytes(32, 3), symbol: "TEST", decimals: 6 }],
      tokenRecipientOwners: [bytes(32, 4)],
      schema: { payload: bytes(20, 7), signature: bytes(64, 8), signerKeyId: 128 },
      certificate: bytes(139, 9),
      lutProof: { accounts: [bytes(32, 10)], signature: bytes(64, n), signerKeyId: 128 },
    });
    const f = fixture();
    f.reply(REQUEST, field1(challenge));
    f.reply(SIGNED, field1(signature));
    await f.wallet.solanaSignTxTwoStep(certified(1), genesis, async () => certified(2));
    expect(f.types()).toEqual([GET, START, FINISH]);
    for (const index of [1, 2]) {
      const legacy = fixture(false);
      const response = new SolanaSignedTx();
      response.setSignature(signature);
      await legacy.wallet.getFeatures();
      legacy.reply(SIGNED, response.serializeBinary());
      await legacy.wallet.solanaSignTx(certified(index));
      expect(fields(f.writes[index].wire)[1]).toEqual(legacy.writes[1].wire);
    }
  });

  it.each(["blockhash", "lookup proof"])("refuses to reuse an old %s", async (cause) => {
    const f = fixture();
    f.reply(REQUEST, field1(challenge));
    f.fail();
    const initial = {
      ...transaction(1, true),
      lutProof: { accounts: [bytes(32, 10)], signature: bytes(64, 1), signerKeyId: 0 },
    };
    const next = cause === "blockhash" ? initial : { ...initial, ...transaction(2, true) };
    await expect(f.wallet.solanaSignTxTwoStep(initial, genesis, async () => next)).rejects.toThrow("was not refreshed");
    expect(f.types()).toEqual([GET, START, CANCEL]);
  });

  it("requires device-advertised support regardless of any cached version", async () => {
    const f = fixture(false);
    f.wallet.cacheFeatures({ capabilitiesList: [36], majorVersion: 99 } as any);
    const refresh = jest.fn();
    await expect(f.wallet.solanaSignTxTwoStep(transaction(), genesis, refresh)).rejects.toThrow("does not advertise");
    expect(f.types()).toEqual([GET]);
    expect(refresh).not.toHaveBeenCalled();
  });

  it("rejects unsupported inputs before device traffic", async () => {
    const f = fixture();
    const multi = transaction();
    multi.rawTx[0] = 2;
    await expect(f.wallet.solanaSignTxTwoStep(multi, genesis, jest.fn())).rejects.toThrow("single-signer");
    await expect(f.wallet.solanaSignTxTwoStep(transaction(), genesis.slice(1), jest.fn())).rejects.toThrow("genesis");
    await expect(
      f.wallet.solanaSignTxTwoStep({ ...transaction(), allowBlindSigning: true }, genesis, jest.fn())
    ).rejects.toThrow("blind signing");
    expect(f.types()).toEqual([]);
  });

  it.each([
    [REQUEST, field1()],
    [REQUEST, field1(challenge.slice(1))],
    [REQUEST, field1(bytes(33, 0))],
    [REQUEST, field1(challenge, challenge)],
    [SIGNED, field1(signature)],
  ] as [number, Uint8Array][])("rejects a malformed or premature start reply (%i, case %#)", async (type, data) => {
    const f = fixture();
    f.reply(type, data);
    f.fail();
    const refresh = jest.fn();
    await expect(f.wallet.solanaSignTxTwoStep(transaction(), genesis, refresh)).rejects.toThrow(
      /challenge|review|refresh/
    );
    expect(refresh).not.toHaveBeenCalled();
    expect(f.types()).toEqual([GET, START, CANCEL]);
  });

  it.each(["amount", "path", "token", "callback"])(
    "cancels on %s change or failure, drains the reply",
    async (cause) => {
      const f = fixture();
      f.reply(REQUEST, field1(challenge));
      f.fail();
      f.reply(MT.MESSAGETYPE_SUCCESS, new Uint8Array());
      const refresh = async () => {
        const tx: core.SolanaSignTx = transaction(2);
        if (cause === "callback") throw new Error("RPC unavailable");
        if (cause === "path") tx.addressNList[2]++;
        if (cause === "token") tx.tokenInfo = [{ mint: bytes(32, 3), symbol: "TEST" }];
        if (cause === "amount") (tx.rawTx as Uint8Array)[tx.rawTx.length - 8]++;
        return tx;
      };
      const op = f.wallet.solanaSignTxTwoStep(transaction(), genesis, refresh);
      const queued = f.transport.call(MT.MESSAGETYPE_PING, new Messages.Ping());
      await expect(op).rejects.toThrow(cause === "callback" ? "RPC unavailable" : "changed reviewed terms");
      expect((await queued).message_enum).toBe(MT.MESSAGETYPE_SUCCESS);
      expect(f.types()).toEqual([GET, START, CANCEL, MT.MESSAGETYPE_PING]);
    }
  );

  it.each(["timeout", "cancel"])("ignores a late host response after %s", async (reason) => {
    jest.useFakeTimers();
    try {
      const f = fixture();
      f.reply(REQUEST, field1(challenge));
      f.fail();
      let start!: () => void, finish!: (tx: core.SolanaSignTx) => void;
      const waiting = new Promise<void>((resolve) => {
        start = resolve;
      });
      const op = f.wallet.solanaSignTxTwoStep(transaction(), genesis, () => {
        start();
        return new Promise((resolve) => {
          finish = resolve;
        });
      });
      await waiting;
      if (reason === "cancel") await f.wallet.cancel();
      else jest.advanceTimersByTime(15_000);
      await expect(op).rejects.toThrow(reason === "cancel" ? "Action cancelled" : "timed out");
      finish(transaction(2));
      await Promise.resolve();
      expect(f.types()).toEqual([GET, START, CANCEL]);
    } finally {
      jest.useRealTimers();
    }
  });

  it.each([SIGNED, REQUEST])("rejects malformed or unexpected finish reply %i with no fallback", async (type) => {
    const f = fixture();
    f.reply(REQUEST, field1(challenge));
    f.reply(type, field1(challenge));
    f.fail();
    await expect(f.wallet.solanaSignTxTwoStep(transaction(), genesis, async () => transaction(2))).rejects.toThrow(
      /64-byte|expected signed/
    );
    expect(f.types()).toEqual([GET, START, FINISH, CANCEL]);
  });

  it("does not submit a second cancel or fall back after a device refusal", async () => {
    const f = fixture();
    f.reply(REQUEST, field1(challenge));
    f.fail();
    await expect(f.wallet.solanaSignTxTwoStep(transaction(), genesis, async () => transaction(2))).rejects.toThrow(
      "Action cancelled"
    );
    expect(f.types()).toEqual([GET, START, FINISH]);
  });
});
