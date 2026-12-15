import * as jspb from "google-protobuf";

// messages-solana.proto. The published device-protocol predates these
// messages. Treat the nested SolanaSignTx as its exact length-delimited wire
// bytes: rebuilding it through an older jspb class would drop certified fields.
export const CAPABILITY_SOLANA_TWO_STEP_SIGNING = 36;
export const MESSAGETYPE_SOLANAREVIEWSTART = 758;
export const MESSAGETYPE_SOLANAREFRESHREQUEST = 759;
export const MESSAGETYPE_SOLANAREVIEWFINISH = 760;

class ReviewPacket extends jspb.Message {
  constructor(...fields: Uint8Array[]) {
    super();
    jspb.Message.initialize(this, fields, 0, -1, null, null);
  }

  // Don't include the transaction or one-use challenge in transport summaries.
  toObject(): Record<string, never> {
    return {};
  }

  serializeBinary(): Uint8Array {
    const writer = new jspb.BinaryWriter();
    for (let i = 1; i <= 3; i++) {
      const bytes = jspb.Message.getField(this, i);
      if (bytes instanceof Uint8Array) writer.writeBytes(i, bytes);
    }
    return writer.getResultBuffer();
  }

  static deserializeBinaryFromReader(msg: ReviewPacket, reader: jspb.BinaryReader): ReviewPacket {
    while (reader.nextField()) {
      const field = reader.getFieldNumber();
      if (field < 1 || field > 3) {
        reader.skipField();
        continue;
      }
      if (!reader.isDelimited() || jspb.Message.getField(msg, field) != null) {
        throw new Error("solana: malformed review response");
      }
      jspb.Message.setField(msg, field, reader.readBytes());
    }
    return msg;
  }
}

export class SolanaReviewStart extends ReviewPacket {
  constructor(transaction: Uint8Array, genesisHash: Uint8Array) {
    super(transaction, genesisHash);
  }
}

export class SolanaReviewFinish extends ReviewPacket {
  constructor(transaction: Uint8Array, challenge: Uint8Array, genesisHash: Uint8Array) {
    super(transaction, challenge, genesisHash);
  }
}

export class SolanaRefreshRequest extends ReviewPacket {
  getChallenge_asU8(): Uint8Array {
    const bytes = jspb.Message.getField(this, 1);
    if (!(bytes instanceof Uint8Array) || bytes.length !== 32) {
      throw new Error("solana: refresh challenge must be exactly 32 bytes");
    }
    return Uint8Array.from(bytes);
  }
}

/**
 * Host-side consistency check on the serialized SolanaSignTx. Mask only the
 * recent blockhash and the LUT proof signature bound to the refreshed hash.
 * The device independently parses instructions, verifies attestations and
 * enforces eligibility. Never substitute host-supplied blockhash offsets.
 */
export function reviewCommitment(transaction: Uint8Array) {
  const commitment = Uint8Array.from(transaction);
  const reader = new jspb.BinaryReader(transaction);
  let blockhash: Uint8Array | undefined;
  let lutSignature: Uint8Array | undefined;
  while (reader.nextField()) {
    const field = reader.getFieldNumber();
    if (field === 3) {
      const raw = reader.readBytes();
      const header = raw[0] === 0x80 ? 1 : 0;
      // With a 1232-byte packet the static key count always fits one
      // canonical shortvec byte. Legacy starts directly with the header.
      const keys = raw[header + 3];
      const offset = header + 4 + keys * 32;
      if (
        raw.length > 1232 ||
        raw[header] !== 1 ||
        raw[header + 1] !== 0 ||
        !keys ||
        keys >= 128 ||
        raw[header + 2] >= keys ||
        offset + 32 >= raw.length
      ) {
        throw new Error("solana: two-step signing requires a single-signer legacy or v0 message");
      }
      const hashStart = reader.getCursor() - raw.length + offset;
      blockhash = transaction.slice(hashStart, hashStart + 32);
      commitment.fill(0, hashStart, hashStart + 32);
    } else if (field === 6) {
      lutSignature = reader.readBytes();
      commitment.fill(0, reader.getCursor() - lutSignature.length, reader.getCursor());
    } else {
      reader.skipField();
    }
  }
  if (!blockhash) throw new Error("solana: missing transaction message");
  return { commitment, blockhash, lutSignature };
}
