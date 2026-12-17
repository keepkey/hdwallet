import * as jspb from "google-protobuf";

import { KeepKeyHDWallet } from "./keepkey";
import {
  CAPABILITY_SOLANA_CERTIFIED_LUT_20,
  CAPABILITY_SOLANA_GUARDED_CERTIFIED_SCHEMA,
  SolanaSignedTx,
  solanaSignTx,
} from "./solana";

const SOLANA_SIGN_TX = 752;
const SOLANA_SIGNED_TX = 753;
const PATH = [0x8000002c, 0x800001f5, 0x80000000, 0x80000000];

function makeTransport(inspect: (bytes: Uint8Array) => void) {
  return {
    debugLink: false,
    lockDuring: <T>(fn: () => Promise<T>) => fn(),
    call: jest.fn().mockImplementation((messageType: number, msg: jspb.Message) => {
      expect(messageType).toBe(SOLANA_SIGN_TX);
      inspect((msg as any).serializeBinary());
      const response = new SolanaSignedTx();
      response.setSignature(new Uint8Array(64).fill(0x42));
      return Promise.resolve({
        message_enum: SOLANA_SIGNED_TX,
        message_type: "SolanaSignedTx",
        proto: response,
      });
    }),
  } as any;
}

function decodeFieldNumbers(bytes: Uint8Array): number[] {
  const reader = new jspb.BinaryReader(bytes);
  const fields: number[] = [];
  while (reader.nextField()) {
    if (reader.isEndGroup()) break;
    fields.push(reader.getFieldNumber());
    reader.skipField();
  }
  return fields;
}

describe("certified Solana wire shapes", () => {
  it("encodes schema + certificate without manufacturing LUT fields", async () => {
    const schemaPayload = new Uint8Array([0x4b, 0x4b, 0x53, 0x4f, 0x4c]);
    const schemaSignature = new Uint8Array(64).fill(0x22);
    const certificate = new Uint8Array(139).map((_, i) => i);
    const transport = makeTransport((bytes) => {
      const fields = decodeFieldNumbers(bytes);
      expect(fields).toEqual(expect.arrayContaining([1, 3, 9, 10, 11, 13]));
      expect(fields).not.toContain(5);
      expect(fields).not.toContain(6);
      expect(fields).not.toContain(7);

      const reader = new jspb.BinaryReader(bytes);
      const decoded: Record<number, Uint8Array | number> = {};
      while (reader.nextField()) {
        if (reader.isEndGroup()) break;
        const field = reader.getFieldNumber();
        if (field === 9 || field === 10 || field === 13) decoded[field] = reader.readBytes();
        else if (field === 11) decoded[field] = reader.readUint32();
        else reader.skipField();
      }
      expect(decoded[9]).toEqual(schemaPayload);
      expect(decoded[10]).toEqual(schemaSignature);
      expect(decoded[11]).toBe(0x80);
      expect(decoded[13]).toEqual(certificate);
    });

    await solanaSignTx(transport, {
      addressNList: PATH,
      rawTx: new Uint8Array([0x80, 0x00]),
      schema: {
        payload: schemaPayload,
        signature: schemaSignature,
        signerKeyId: 0x80,
      },
      certificate,
    });
  });

  it("adds the LUT account/signature/id only for the ALT-backed shape", async () => {
    const transport = makeTransport((bytes) => {
      const fields = decodeFieldNumbers(bytes);
      expect(fields.filter((field) => field === 5)).toHaveLength(2);
      expect(fields).toEqual(expect.arrayContaining([6, 7, 9, 10, 11, 13]));
    });

    await solanaSignTx(transport, {
      addressNList: PATH,
      rawTx: new Uint8Array([0x80, 0x00]),
      lutProof: {
        accounts: [new Uint8Array(32).fill(0x11), new Uint8Array(32).fill(0x12)],
        signature: new Uint8Array(64).fill(0x21),
        signerKeyId: 0x80,
      },
      schema: {
        payload: new Uint8Array([0x4b, 0x4b, 0x53, 0x4f, 0x4c]),
        signature: new Uint8Array(64).fill(0x22),
        signerKeyId: 0x80,
      },
      certificate: new Uint8Array(139).fill(0x33),
    });
  });

  it("sends a 20-account certified proof only if the device advertises support", async () => {
    const transport = makeTransport((bytes) => {
      expect(decodeFieldNumbers(bytes).filter((field) => field === 5)).toHaveLength(20);
    });
    const getFeatures = jest
      .fn()
      .mockResolvedValueOnce({ capabilitiesList: [] })
      .mockResolvedValueOnce({ capabilitiesList: [CAPABILITY_SOLANA_CERTIFIED_LUT_20] })
      .mockResolvedValueOnce({ capabilitiesList: [CAPABILITY_SOLANA_CERTIFIED_LUT_20] })
      .mockResolvedValueOnce({
        capabilitiesList: [CAPABILITY_SOLANA_CERTIFIED_LUT_20, CAPABILITY_SOLANA_GUARDED_CERTIFIED_SCHEMA],
      });
    const wallet = { transport, getFeatures } as unknown as KeepKeyHDWallet;
    const sign = KeepKeyHDWallet.prototype.solanaSignTx.bind(wallet);
    const request = {
      addressNList: PATH,
      rawTx: new Uint8Array([0x80, 0x00]),
      lutProof: {
        accounts: Array.from({ length: 20 }, (_, i) => new Uint8Array(32).fill(i + 1)),
        signature: new Uint8Array(64).fill(0x21),
        signerKeyId: 0x80,
      },
      schema: {
        payload: new Uint8Array([0x4b, 0x4b, 0x53, 0x4f, 0x4c]),
        signature: new Uint8Array(64).fill(0x22),
        signerKeyId: 0x80,
      },
      certificate: new Uint8Array(139).fill(0x33),
    };

    await expect(sign(request)).rejects.toThrow(/1-8 accounts/);
    expect(transport.call).not.toHaveBeenCalled();
    await sign(request);
    expect(transport.call).toHaveBeenCalledTimes(1);

    const guardedRequest = {
      ...request,
      schema: { ...request.schema, payload: new Uint8Array(Buffer.from("4b4b534f4c53433104", "hex")) },
    };
    await expect(sign(guardedRequest)).rejects.toThrow(/Guarded Solana schema requires compatible firmware/);
    expect(transport.call).toHaveBeenCalledTimes(1);
    await sign(guardedRequest);
    expect(transport.call).toHaveBeenCalledTimes(2);
  });

  it("rejects partial or mixed certified material before transport", async () => {
    const call = jest.fn();
    const transport = {
      debugLink: false,
      lockDuring: <T>(fn: () => Promise<T>) => fn(),
      call,
    } as any;

    await expect(
      solanaSignTx(transport, {
        addressNList: PATH,
        rawTx: new Uint8Array([0x80, 0x00]),
        certificate: new Uint8Array(139),
      })
    ).rejects.toThrow(/requires schema signerKeyId 0x80/);

    await expect(
      solanaSignTx(transport, {
        addressNList: PATH,
        rawTx: new Uint8Array([0x80, 0x00]),
        schema: {
          payload: new Uint8Array([1]),
          signature: new Uint8Array(64),
          signerKeyId: 0x80,
        },
      })
    ).rejects.toThrow(/requires a certificate/);

    expect(call).not.toHaveBeenCalled();
  });
});
