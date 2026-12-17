/* eslint-disable @typescript-eslint/no-namespace */
import * as Messages from "@keepkey/device-protocol/lib/messages_pb";
import * as core from "@keepkey/hdwallet-core";
import * as bs58 from "bs58";
import * as jspb from "google-protobuf";

import {
  CAPABILITY_SOLANA_TWO_STEP_SIGNING,
  MESSAGETYPE_SOLANAREFRESHREQUEST,
  MESSAGETYPE_SOLANAREVIEWFINISH,
  MESSAGETYPE_SOLANAREVIEWSTART,
  reviewCommitment,
  SolanaRefreshRequest,
  SolanaReviewFinish,
  SolanaReviewStart,
} from "./solanaReviewWire";
import { Transport } from "./transport";
import { messageNameRegistry, messageTypeRegistry } from "./typeRegistry";

export { CAPABILITY_SOLANA_TWO_STEP_SIGNING, SolanaRefreshRequest, SolanaReviewFinish, SolanaReviewStart };

// Cast to access methods that exist at runtime but not in @types/google-protobuf
const Msg = jspb.Message as any;

// ── Minimal protobuf wire encoding ────────────────────────────────────
// Used to carry fields the installed @keepkey/device-protocol build predates.
// Encoded fields concatenate in any order, so appending well-formed bytes to a
// serialized message is valid protobuf, not a hack around it.

function toBytes(value: Uint8Array | string): Uint8Array {
  if (value instanceof Uint8Array) return value;
  return /^[0-9a-fA-F]+$/.test(value) && value.length % 2 === 0
    ? core.fromHexString(value)
    : Uint8Array.from(Buffer.from(value, "base64"));
}

function toSolanaPubkey(value: Uint8Array | string, label: string): Uint8Array {
  let bytes: Uint8Array;
  if (value instanceof Uint8Array) {
    bytes = value;
  } else if (/^[0-9a-fA-F]{64}$/.test(value)) {
    bytes = core.fromHexString(value);
  } else {
    try {
      const decoded = bs58.decode(value);
      bytes = Uint8Array.from(decoded);
    } catch (_e) {
      bytes = Uint8Array.from(Buffer.from(value, "base64"));
    }
  }
  if (bytes.length !== 32) {
    throw new Error(`${label} must decode to exactly 32 bytes, got ${bytes.length}`);
  }
  return bytes;
}

function encodeVarint(value: number): number[] {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`varint must be a non-negative integer, got ${value}`);
  }
  const out: number[] = [];
  let v = value;
  do {
    let byte = v & 0x7f;
    v >>>= 7;
    if (v > 0) byte |= 0x80;
    out.push(byte);
  } while (v > 0);
  return out;
}

/** field << 3 | 0 (varint) */
function encodeVarintField(fieldNumber: number, value: number): Uint8Array {
  return Uint8Array.from([...encodeVarint((fieldNumber << 3) | 0), ...encodeVarint(value)]);
}

/** field << 3 | 2 (length-delimited) */
function encodeLengthDelimited(fieldNumber: number, bytes: Uint8Array): Uint8Array {
  return Uint8Array.from([...encodeVarint((fieldNumber << 3) | 2), ...encodeVarint(bytes.length), ...bytes]);
}

function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i++) diff |= left[i] ^ right[i];
  return diff === 0;
}

type CertifiedWireEnvelope = {
  schemaPayload: Uint8Array;
  schemaSignature: Uint8Array;
  schemaSignerKeyId: number;
  certificate: Uint8Array;
  lutAccounts: Uint8Array[];
  lutSignature?: Uint8Array;
  lutSignerKeyId?: number;
};

/**
 * Decode the final serialized request and require byte-for-byte agreement with
 * the certified material supplied by the caller. This checks the actual bytes
 * Transport.call() will frame, so a jspb shim, bundler, or field-number
 * regression fails on the host instead of becoming a misleading device-side
 * certificate error.
 */
function assertCertifiedWireEnvelope(wire: Uint8Array, expected: CertifiedWireEnvelope): void {
  const reader = new jspb.BinaryReader(wire);
  const lutAccounts: Uint8Array[] = [];
  let schemaPayload: Uint8Array | undefined;
  let schemaSignature: Uint8Array | undefined;
  let schemaSignerKeyId: number | undefined;
  let certificate: Uint8Array | undefined;
  let lutSignature: Uint8Array | undefined;
  let lutSignerKeyId: number | undefined;

  while (reader.nextField()) {
    if (reader.isEndGroup()) break;
    switch (reader.getFieldNumber()) {
      case 5:
        lutAccounts.push(reader.readBytes());
        break;
      case 6:
        if (lutSignature !== undefined) throw new Error("duplicate Solana LUT signature field");
        lutSignature = reader.readBytes();
        break;
      case 7:
        if (lutSignerKeyId !== undefined) throw new Error("duplicate Solana LUT signer field");
        lutSignerKeyId = reader.readUint32();
        break;
      case 9:
        if (schemaPayload !== undefined) throw new Error("duplicate Solana schema payload field");
        schemaPayload = reader.readBytes();
        break;
      case 10:
        if (schemaSignature !== undefined) throw new Error("duplicate Solana schema signature field");
        schemaSignature = reader.readBytes();
        break;
      case 11:
        if (schemaSignerKeyId !== undefined) throw new Error("duplicate Solana schema signer field");
        schemaSignerKeyId = reader.readUint32();
        break;
      case 13:
        if (certificate !== undefined) throw new Error("duplicate Solana certificate field");
        certificate = reader.readBytes();
        break;
      default:
        reader.skipField();
        break;
    }
  }

  const sameAccounts =
    lutAccounts.length === expected.lutAccounts.length &&
    lutAccounts.every((account, i) => bytesEqual(account, expected.lutAccounts[i]));
  if (
    !schemaPayload ||
    !bytesEqual(schemaPayload, expected.schemaPayload) ||
    !schemaSignature ||
    !bytesEqual(schemaSignature, expected.schemaSignature) ||
    schemaSignerKeyId !== expected.schemaSignerKeyId ||
    !certificate ||
    !bytesEqual(certificate, expected.certificate) ||
    !sameAccounts ||
    (lutSignature === undefined) !== (expected.lutSignature === undefined) ||
    (lutSignature !== undefined && !bytesEqual(lutSignature, expected.lutSignature!)) ||
    lutSignerKeyId !== expected.lutSignerKeyId
  ) {
    throw new Error("serialized certified Solana ClearSign envelope does not match its source material");
  }
}

function encodeSolanaTokenInfo(info: core.SolanaTokenInfo): Uint8Array {
  const fields: Uint8Array[] = [encodeLengthDelimited(1, toSolanaPubkey(info.mint, "token mint"))];
  if (info.symbol !== undefined) {
    const symbol = Uint8Array.from(Buffer.from(info.symbol, "utf8"));
    if (symbol.length === 0 || symbol.length > 12) {
      throw new Error(`token symbol must contain 1-12 UTF-8 bytes, got ${symbol.length}`);
    }
    fields.push(encodeLengthDelimited(2, symbol));
  }
  if (info.decimals !== undefined) {
    fields.push(encodeVarintField(3, info.decimals));
  }
  if (info.signature !== undefined) {
    const signature = toBytes(info.signature);
    if (signature.length !== 64) {
      throw new Error(`token metadata signature must be 64 bytes, got ${signature.length}`);
    }
    fields.push(encodeLengthDelimited(4, signature));
  }
  if (info.signerKeyId !== undefined) {
    fields.push(encodeVarintField(5, info.signerKeyId));
  }
  return concatBytes(...fields);
}

/**
 * Wrap a jspb message so serializeBinary() yields the original encoding plus
 * `extra`. Transport.call() only ever calls serializeBinary(), so a duck-typed
 * wrapper is sufficient and leaves the original message untouched.
 */
function withAppendedFields(msg: jspb.Message, extra: Uint8Array): jspb.Message {
  return new Proxy(msg, {
    get(target, prop, receiver) {
      if (prop === "serializeBinary") {
        return () => concatBytes((target as any).serializeBinary(), extra);
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as jspb.Message;
}

// ── Solana Message Type IDs (from messages.proto) ─────────────────────
const MESSAGETYPE_SOLANAGETADDRESS = 750;
const MESSAGETYPE_SOLANAADDRESS = 751;
const MESSAGETYPE_SOLANASIGNTX = 752;
const MESSAGETYPE_SOLANASIGNEDTX = 753;
const MESSAGETYPE_SOLANASIGNMESSAGE = 754;
const MESSAGETYPE_SOLANAMESSAGESIGNATURE = 755;
const MESSAGETYPE_SOLANASIGNOFFCHAINMESSAGE = 756;
const MESSAGETYPE_SOLANAOFFCHAINMESSAGESIGNATURE = 757;

// ── Protobuf Shims ──────────────────────────────────────────────────
// Hand-rolled jspb.Message subclasses matching messages-solana.proto.
// These are wire-compatible with the firmware's protobuf encoding.

/**
 * SolanaGetAddress: address_n(1, repeated uint32), coin_name(2, string), show_display(3, bool)
 */
export class SolanaGetAddress extends jspb.Message {
  static repeatedFields_ = [1];

  constructor(opt_data?: any) {
    super();
    jspb.Message.initialize(this, opt_data || [], 0, -1, SolanaGetAddress.repeatedFields_, null);
  }

  getAddressNList(): number[] {
    return Msg.getRepeatedField(this, 1) as number[];
  }
  setAddressNList(value: number[]): void {
    jspb.Message.setField(this, 1, value || []);
  }
  addAddressN(value: number): void {
    jspb.Message.addToRepeatedField(this, 1, value);
  }

  getCoinName(): string | undefined {
    return jspb.Message.getFieldWithDefault(this, 2, "Solana") as string;
  }
  setCoinName(value: string): void {
    jspb.Message.setField(this, 2, value);
  }

  getShowDisplay(): boolean | undefined {
    const f = jspb.Message.getField(this, 3);
    return f == null ? undefined : !!f;
  }
  setShowDisplay(value: boolean): void {
    jspb.Message.setField(this, 3, value ? 1 : 0);
  }

  serializeBinary(): Uint8Array {
    const writer = new jspb.BinaryWriter();
    SolanaGetAddress.serializeBinaryToWriter(this, writer);
    return writer.getResultBuffer();
  }

  toObject(_includeInstance?: boolean): SolanaGetAddress.AsObject {
    return {
      addressNList: this.getAddressNList(),
      coinName: this.getCoinName(),
      showDisplay: this.getShowDisplay(),
    };
  }

  static toObject(_includeInstance: boolean, msg: SolanaGetAddress): SolanaGetAddress.AsObject {
    return msg.toObject(_includeInstance);
  }

  static deserializeBinary(bytes: Uint8Array): SolanaGetAddress {
    const reader = new jspb.BinaryReader(bytes);
    const msg = new SolanaGetAddress();
    return SolanaGetAddress.deserializeBinaryFromReader(msg, reader);
  }

  static deserializeBinaryFromReader(msg: SolanaGetAddress, reader: jspb.BinaryReader): SolanaGetAddress {
    while (reader.nextField()) {
      if (reader.isEndGroup()) break;
      const field = reader.getFieldNumber();
      switch (field) {
        case 1: {
          const values = reader.isDelimited() ? reader.readPackedUint32() : [reader.readUint32()];
          for (const v of values) msg.addAddressN(v);
          break;
        }
        case 2:
          msg.setCoinName(reader.readString());
          break;
        case 3:
          msg.setShowDisplay(reader.readBool());
          break;
        default:
          reader.skipField();
          break;
      }
    }
    return msg;
  }

  static serializeBinaryToWriter(message: SolanaGetAddress, writer: jspb.BinaryWriter): void {
    const addressN = message.getAddressNList();
    if (addressN.length > 0) {
      writer.writeRepeatedUint32(1, addressN);
    }
    const coinName = jspb.Message.getField(message, 2) as string | null;
    if (coinName != null) {
      writer.writeString(2, coinName);
    }
    const showDisplay = jspb.Message.getField(message, 3);
    if (showDisplay != null) {
      writer.writeBool(3, !!showDisplay);
    }
  }
}

export namespace SolanaGetAddress {
  export type AsObject = {
    addressNList: number[];
    coinName?: string;
    showDisplay?: boolean;
  };
}

/**
 * SolanaAddress: address(1, string)
 */
export class SolanaAddress extends jspb.Message {
  constructor(opt_data?: any) {
    super();
    jspb.Message.initialize(this, opt_data || [], 0, -1, null, null);
  }

  getAddress(): string | undefined {
    return jspb.Message.getFieldWithDefault(this, 1, "") as string;
  }
  setAddress(value: string): void {
    jspb.Message.setField(this, 1, value);
  }

  serializeBinary(): Uint8Array {
    const writer = new jspb.BinaryWriter();
    SolanaAddress.serializeBinaryToWriter(this, writer);
    return writer.getResultBuffer();
  }

  toObject(_includeInstance?: boolean): SolanaAddress.AsObject {
    return { address: this.getAddress() };
  }

  static toObject(_includeInstance: boolean, msg: SolanaAddress): SolanaAddress.AsObject {
    return msg.toObject(_includeInstance);
  }

  static deserializeBinary(bytes: Uint8Array): SolanaAddress {
    const reader = new jspb.BinaryReader(bytes);
    const msg = new SolanaAddress();
    return SolanaAddress.deserializeBinaryFromReader(msg, reader);
  }

  static deserializeBinaryFromReader(msg: SolanaAddress, reader: jspb.BinaryReader): SolanaAddress {
    while (reader.nextField()) {
      if (reader.isEndGroup()) break;
      const field = reader.getFieldNumber();
      switch (field) {
        case 1:
          msg.setAddress(reader.readString());
          break;
        default:
          reader.skipField();
          break;
      }
    }
    return msg;
  }

  static serializeBinaryToWriter(message: SolanaAddress, writer: jspb.BinaryWriter): void {
    const address = jspb.Message.getField(message, 1) as string | null;
    if (address != null) {
      writer.writeString(1, address);
    }
  }
}

export namespace SolanaAddress {
  export type AsObject = {
    address?: string;
  };
}

/**
 * SolanaSignTx: address_n(1), coin_name(2), raw_tx(3), token_info(4),
 * swap_metadata_payload(5), swap_metadata_signature(6),
 * swap_metadata_signer_key_id(7), allow_opaque(8)
 */
export class SolanaSignTx extends jspb.Message {
  static repeatedFields_ = [1];

  constructor(opt_data?: any) {
    super();
    jspb.Message.initialize(this, opt_data || [], 0, -1, SolanaSignTx.repeatedFields_, null);
  }

  getAddressNList(): number[] {
    return Msg.getRepeatedField(this, 1) as number[];
  }
  setAddressNList(value: number[]): void {
    jspb.Message.setField(this, 1, value || []);
  }
  addAddressN(value: number): void {
    jspb.Message.addToRepeatedField(this, 1, value);
  }

  getCoinName(): string | undefined {
    return jspb.Message.getFieldWithDefault(this, 2, "Solana") as string;
  }
  setCoinName(value: string): void {
    jspb.Message.setField(this, 2, value);
  }

  getRawTx(): Uint8Array | string {
    return jspb.Message.getFieldWithDefault(this, 3, "") as Uint8Array | string;
  }
  getRawTx_asU8(): Uint8Array {
    const val = this.getRawTx();
    if (val instanceof Uint8Array) return val;
    return jspb.Message.bytesAsU8(val as string);
  }
  getRawTx_asB64(): string {
    const val = this.getRawTx();
    if (typeof val === "string") return val;
    return jspb.Message.bytesAsB64(val as Uint8Array);
  }
  setRawTx(value: Uint8Array | string): void {
    jspb.Message.setField(this, 3, value);
  }

  // Fields 5 (lut_account, repeated), 6 (lut_signature), 7 (lut_signer_key_id),
  // and 13 (clearsign_certificate) are carried via the wire-append shim below
  // (see solanaSignTx), matching the schema/tokenRecipientOwner fields —
  // field 5 is a repeated raw account list, not a single opaque blob.

  getAllowOpaque(): boolean {
    return jspb.Message.getFieldWithDefault(this, 8, false) as boolean;
  }
  setAllowOpaque(value: boolean): void {
    jspb.Message.setField(this, 8, value);
  }

  serializeBinary(): Uint8Array {
    const writer = new jspb.BinaryWriter();
    SolanaSignTx.serializeBinaryToWriter(this, writer);
    return writer.getResultBuffer();
  }

  toObject(_includeInstance?: boolean): SolanaSignTx.AsObject {
    return {
      addressNList: this.getAddressNList(),
      coinName: this.getCoinName(),
      rawTx: this.getRawTx(),
      allowOpaque: this.getAllowOpaque(),
    };
  }

  static toObject(_includeInstance: boolean, msg: SolanaSignTx): SolanaSignTx.AsObject {
    return msg.toObject(_includeInstance);
  }

  static deserializeBinary(bytes: Uint8Array): SolanaSignTx {
    const reader = new jspb.BinaryReader(bytes);
    const msg = new SolanaSignTx();
    return SolanaSignTx.deserializeBinaryFromReader(msg, reader);
  }

  static deserializeBinaryFromReader(msg: SolanaSignTx, reader: jspb.BinaryReader): SolanaSignTx {
    while (reader.nextField()) {
      if (reader.isEndGroup()) break;
      const field = reader.getFieldNumber();
      switch (field) {
        case 1: {
          const values = reader.isDelimited() ? reader.readPackedUint32() : [reader.readUint32()];
          for (const v of values) msg.addAddressN(v);
          break;
        }
        case 2:
          msg.setCoinName(reader.readString());
          break;
        case 3:
          msg.setRawTx(reader.readBytes());
          break;
        case 8:
          msg.setAllowOpaque(reader.readBool());
          break;
        default:
          reader.skipField();
          break;
      }
    }
    return msg;
  }

  static serializeBinaryToWriter(message: SolanaSignTx, writer: jspb.BinaryWriter): void {
    const addressN = message.getAddressNList();
    if (addressN.length > 0) {
      writer.writeRepeatedUint32(1, addressN);
    }
    const coinName = jspb.Message.getField(message, 2) as string | null;
    if (coinName != null) {
      writer.writeString(2, coinName);
    }
    const rawTx = message.getRawTx_asU8();
    if (rawTx.length > 0) {
      writer.writeBytes(3, rawTx);
    }
    const allowOpaque = jspb.Message.getField(message, 8) as boolean | null;
    if (allowOpaque != null) {
      writer.writeBool(8, allowOpaque);
    }
  }
}

export namespace SolanaSignTx {
  export type AsObject = {
    addressNList: number[];
    coinName?: string;
    rawTx: Uint8Array | string;
    allowOpaque?: boolean;
  };
}

/**
 * SolanaSignedTx: signature(1, bytes)
 */
export class SolanaSignedTx extends jspb.Message {
  constructor(opt_data?: any) {
    super();
    jspb.Message.initialize(this, opt_data || [], 0, -1, null, null);
  }

  getSignature(): Uint8Array | string {
    return jspb.Message.getFieldWithDefault(this, 1, "") as Uint8Array | string;
  }
  getSignature_asU8(): Uint8Array {
    const val = this.getSignature();
    if (val instanceof Uint8Array) return val;
    return jspb.Message.bytesAsU8(val as string);
  }
  getSignature_asB64(): string {
    const val = this.getSignature();
    if (typeof val === "string") return val;
    return jspb.Message.bytesAsB64(val as Uint8Array);
  }
  setSignature(value: Uint8Array | string): void {
    jspb.Message.setField(this, 1, value);
  }

  serializeBinary(): Uint8Array {
    const writer = new jspb.BinaryWriter();
    SolanaSignedTx.serializeBinaryToWriter(this, writer);
    return writer.getResultBuffer();
  }

  toObject(_includeInstance?: boolean): SolanaSignedTx.AsObject {
    return { signature: this.getSignature() };
  }

  static toObject(_includeInstance: boolean, msg: SolanaSignedTx): SolanaSignedTx.AsObject {
    return msg.toObject(_includeInstance);
  }

  static deserializeBinary(bytes: Uint8Array): SolanaSignedTx {
    const reader = new jspb.BinaryReader(bytes);
    const msg = new SolanaSignedTx();
    return SolanaSignedTx.deserializeBinaryFromReader(msg, reader);
  }

  static deserializeBinaryFromReader(msg: SolanaSignedTx, reader: jspb.BinaryReader): SolanaSignedTx {
    while (reader.nextField()) {
      if (reader.isEndGroup()) break;
      const field = reader.getFieldNumber();
      switch (field) {
        case 1:
          msg.setSignature(reader.readBytes());
          break;
        default:
          reader.skipField();
          break;
      }
    }
    return msg;
  }

  static serializeBinaryToWriter(message: SolanaSignedTx, writer: jspb.BinaryWriter): void {
    const sig = message.getSignature_asU8();
    if (sig.length > 0) {
      writer.writeBytes(1, sig);
    }
  }
}

export namespace SolanaSignedTx {
  export type AsObject = {
    signature: Uint8Array | string;
  };
}

/**
 * SolanaSignMessage: address_n(1, repeated uint32), coin_name(2, string),
 *                    message(3, bytes), show_display(4, bool)
 *
 * Firmware message type 754. Signs arbitrary message bytes with Ed25519.
 */
export class SolanaSignMessage extends jspb.Message {
  static repeatedFields_ = [1];

  constructor(opt_data?: any) {
    super();
    jspb.Message.initialize(this, opt_data || [], 0, -1, SolanaSignMessage.repeatedFields_, null);
  }

  getAddressNList(): number[] {
    return Msg.getRepeatedField(this, 1) as number[];
  }
  setAddressNList(value: number[]): void {
    jspb.Message.setField(this, 1, value || []);
  }
  addAddressN(value: number): void {
    jspb.Message.addToRepeatedField(this, 1, value);
  }

  getCoinName(): string | undefined {
    return jspb.Message.getFieldWithDefault(this, 2, "Solana") as string;
  }
  setCoinName(value: string): void {
    jspb.Message.setField(this, 2, value);
  }

  getMessage(): Uint8Array | string {
    return jspb.Message.getFieldWithDefault(this, 3, "") as Uint8Array | string;
  }
  getMessage_asU8(): Uint8Array {
    const val = this.getMessage();
    if (val instanceof Uint8Array) return val;
    return jspb.Message.bytesAsU8(val as string);
  }
  setMessage(value: Uint8Array | string): void {
    jspb.Message.setField(this, 3, value);
  }

  getShowDisplay(): boolean | undefined {
    const f = jspb.Message.getField(this, 4);
    return f == null ? true : !!f;
  }
  setShowDisplay(value: boolean): void {
    jspb.Message.setField(this, 4, value ? 1 : 0);
  }

  serializeBinary(): Uint8Array {
    const writer = new jspb.BinaryWriter();
    SolanaSignMessage.serializeBinaryToWriter(this, writer);
    return writer.getResultBuffer();
  }

  toObject(_includeInstance?: boolean): SolanaSignMessage.AsObject {
    return {
      addressNList: this.getAddressNList(),
      coinName: this.getCoinName(),
      message: this.getMessage(),
      showDisplay: this.getShowDisplay(),
    };
  }

  static toObject(_includeInstance: boolean, msg: SolanaSignMessage): SolanaSignMessage.AsObject {
    return msg.toObject(_includeInstance);
  }

  static deserializeBinary(bytes: Uint8Array): SolanaSignMessage {
    const reader = new jspb.BinaryReader(bytes);
    const msg = new SolanaSignMessage();
    return SolanaSignMessage.deserializeBinaryFromReader(msg, reader);
  }

  static deserializeBinaryFromReader(msg: SolanaSignMessage, reader: jspb.BinaryReader): SolanaSignMessage {
    while (reader.nextField()) {
      if (reader.isEndGroup()) break;
      const field = reader.getFieldNumber();
      switch (field) {
        case 1: {
          const values = reader.isDelimited() ? reader.readPackedUint32() : [reader.readUint32()];
          for (const v of values) msg.addAddressN(v);
          break;
        }
        case 2:
          msg.setCoinName(reader.readString());
          break;
        case 3:
          msg.setMessage(reader.readBytes());
          break;
        case 4:
          msg.setShowDisplay(reader.readBool());
          break;
        default:
          reader.skipField();
          break;
      }
    }
    return msg;
  }

  static serializeBinaryToWriter(message: SolanaSignMessage, writer: jspb.BinaryWriter): void {
    const addressN = message.getAddressNList();
    if (addressN.length > 0) {
      writer.writeRepeatedUint32(1, addressN);
    }
    const coinName = jspb.Message.getField(message, 2) as string | null;
    if (coinName != null) {
      writer.writeString(2, coinName);
    }
    const msgBytes = message.getMessage_asU8();
    if (msgBytes.length > 0) {
      writer.writeBytes(3, msgBytes);
    }
    const showDisplay = jspb.Message.getField(message, 4);
    if (showDisplay != null) {
      writer.writeBool(4, !!showDisplay);
    }
  }
}

export namespace SolanaSignMessage {
  export type AsObject = {
    addressNList: number[];
    coinName?: string;
    message: Uint8Array | string;
    showDisplay?: boolean;
  };
}

/**
 * SolanaMessageSignature: public_key(1, bytes), signature(2, bytes)
 *
 * Firmware message type 755. Response to SolanaSignMessage.
 */
export class SolanaMessageSignature extends jspb.Message {
  constructor(opt_data?: any) {
    super();
    jspb.Message.initialize(this, opt_data || [], 0, -1, null, null);
  }

  getPublicKey(): Uint8Array | string {
    return jspb.Message.getFieldWithDefault(this, 1, "") as Uint8Array | string;
  }
  getPublicKey_asU8(): Uint8Array {
    const val = this.getPublicKey();
    if (val instanceof Uint8Array) return val;
    return jspb.Message.bytesAsU8(val as string);
  }
  setPublicKey(value: Uint8Array | string): void {
    jspb.Message.setField(this, 1, value);
  }

  getSignature(): Uint8Array | string {
    return jspb.Message.getFieldWithDefault(this, 2, "") as Uint8Array | string;
  }
  getSignature_asU8(): Uint8Array {
    const val = this.getSignature();
    if (val instanceof Uint8Array) return val;
    return jspb.Message.bytesAsU8(val as string);
  }
  setSignature(value: Uint8Array | string): void {
    jspb.Message.setField(this, 2, value);
  }

  serializeBinary(): Uint8Array {
    const writer = new jspb.BinaryWriter();
    SolanaMessageSignature.serializeBinaryToWriter(this, writer);
    return writer.getResultBuffer();
  }

  toObject(_includeInstance?: boolean): SolanaMessageSignature.AsObject {
    return {
      publicKey: this.getPublicKey(),
      signature: this.getSignature(),
    };
  }

  static toObject(_includeInstance: boolean, msg: SolanaMessageSignature): SolanaMessageSignature.AsObject {
    return msg.toObject(_includeInstance);
  }

  static deserializeBinary(bytes: Uint8Array): SolanaMessageSignature {
    const reader = new jspb.BinaryReader(bytes);
    const msg = new SolanaMessageSignature();
    return SolanaMessageSignature.deserializeBinaryFromReader(msg, reader);
  }

  static deserializeBinaryFromReader(msg: SolanaMessageSignature, reader: jspb.BinaryReader): SolanaMessageSignature {
    while (reader.nextField()) {
      if (reader.isEndGroup()) break;
      const field = reader.getFieldNumber();
      switch (field) {
        case 1:
          msg.setPublicKey(reader.readBytes());
          break;
        case 2:
          msg.setSignature(reader.readBytes());
          break;
        default:
          reader.skipField();
          break;
      }
    }
    return msg;
  }

  static serializeBinaryToWriter(message: SolanaMessageSignature, writer: jspb.BinaryWriter): void {
    const publicKey = message.getPublicKey_asU8();
    if (publicKey.length > 0) {
      writer.writeBytes(1, publicKey);
    }
    const sig = message.getSignature_asU8();
    if (sig.length > 0) {
      writer.writeBytes(2, sig);
    }
  }
}

export namespace SolanaMessageSignature {
  export type AsObject = {
    publicKey: Uint8Array | string;
    signature: Uint8Array | string;
  };
}

/**
 * SolanaSignOffchainMessage: address_n(1, repeated uint32), coin_name(2, string),
 *                            version(3, uint32), message_format(4, uint32),
 *                            message(5, bytes), show_display(6, bool)
 *
 * Per the Solana off-chain message spec, firmware signs the envelope:
 *   "\xff" || "solana offchain" || version:u8 || format:u8 ||
 *           length:u16 LE || message
 *
 * The 0xFF lead byte is invalid as a Solana transaction prefix, so a signed
 * off-chain message can NEVER be replayed as a transaction — this is the
 * domain separation that bare SolanaSignMessage lacks.
 */
export class SolanaSignOffchainMessage extends jspb.Message {
  static repeatedFields_ = [1];

  constructor(opt_data?: any) {
    super();
    jspb.Message.initialize(this, opt_data || [], 0, -1, SolanaSignOffchainMessage.repeatedFields_, null);
  }

  getAddressNList(): number[] {
    return Msg.getRepeatedField(this, 1) as number[];
  }
  setAddressNList(value: number[]): void {
    jspb.Message.setField(this, 1, value || []);
  }
  addAddressN(value: number): void {
    jspb.Message.addToRepeatedField(this, 1, value);
  }

  getCoinName(): string | undefined {
    return jspb.Message.getFieldWithDefault(this, 2, "Solana") as string;
  }
  setCoinName(value: string): void {
    jspb.Message.setField(this, 2, value);
  }

  getVersion(): number | undefined {
    const f = jspb.Message.getField(this, 3);
    return f == null ? undefined : Number(f);
  }
  setVersion(value: number): void {
    jspb.Message.setField(this, 3, value);
  }

  getMessageFormat(): number | undefined {
    const f = jspb.Message.getField(this, 4);
    return f == null ? undefined : Number(f);
  }
  setMessageFormat(value: number): void {
    jspb.Message.setField(this, 4, value);
  }

  getMessage(): Uint8Array | undefined {
    const f = jspb.Message.getField(this, 5) as Uint8Array | string | null;
    if (f == null) return undefined;
    return typeof f === "string" ? Uint8Array.from(Buffer.from(f, "base64")) : f;
  }
  setMessage(value: Uint8Array): void {
    jspb.Message.setField(this, 5, value);
  }

  getShowDisplay(): boolean | undefined {
    const f = jspb.Message.getField(this, 6);
    return f == null ? undefined : !!f;
  }
  setShowDisplay(value: boolean): void {
    jspb.Message.setField(this, 6, value ? 1 : 0);
  }

  serializeBinary(): Uint8Array {
    const writer = new jspb.BinaryWriter();
    SolanaSignOffchainMessage.serializeBinaryToWriter(this, writer);
    return writer.getResultBuffer();
  }

  toObject(_includeInstance?: boolean): SolanaSignOffchainMessage.AsObject {
    return {
      addressNList: this.getAddressNList(),
      coinName: this.getCoinName(),
      version: this.getVersion(),
      messageFormat: this.getMessageFormat(),
      message: this.getMessage(),
      showDisplay: this.getShowDisplay(),
    };
  }

  static toObject(_includeInstance: boolean, msg: SolanaSignOffchainMessage): SolanaSignOffchainMessage.AsObject {
    return msg.toObject(_includeInstance);
  }

  static deserializeBinary(bytes: Uint8Array): SolanaSignOffchainMessage {
    const reader = new jspb.BinaryReader(bytes);
    const msg = new SolanaSignOffchainMessage();
    return SolanaSignOffchainMessage.deserializeBinaryFromReader(msg, reader);
  }

  static deserializeBinaryFromReader(
    msg: SolanaSignOffchainMessage,
    reader: jspb.BinaryReader
  ): SolanaSignOffchainMessage {
    while (reader.nextField()) {
      if (reader.isEndGroup()) break;
      const field = reader.getFieldNumber();
      switch (field) {
        case 1: {
          const values = reader.isDelimited() ? reader.readPackedUint32() : [reader.readUint32()];
          for (const v of values) msg.addAddressN(v);
          break;
        }
        case 2:
          msg.setCoinName(reader.readString());
          break;
        case 3:
          msg.setVersion(reader.readUint32());
          break;
        case 4:
          msg.setMessageFormat(reader.readUint32());
          break;
        case 5:
          msg.setMessage(reader.readBytes() as Uint8Array);
          break;
        case 6:
          msg.setShowDisplay(reader.readBool());
          break;
        default:
          reader.skipField();
          break;
      }
    }
    return msg;
  }

  static serializeBinaryToWriter(message: SolanaSignOffchainMessage, writer: jspb.BinaryWriter): void {
    const addressN = message.getAddressNList();
    if (addressN.length > 0) {
      writer.writeRepeatedUint32(1, addressN);
    }
    const coinName = jspb.Message.getField(message, 2) as string | null;
    if (coinName != null) {
      writer.writeString(2, coinName);
    }
    const version = jspb.Message.getField(message, 3);
    if (version != null) {
      writer.writeUint32(3, Number(version));
    }
    const fmt = jspb.Message.getField(message, 4);
    if (fmt != null) {
      writer.writeUint32(4, Number(fmt));
    }
    const messageBytes = jspb.Message.getField(message, 5) as Uint8Array | null;
    if (messageBytes != null) {
      writer.writeBytes(5, messageBytes);
    }
    const showDisplay = jspb.Message.getField(message, 6);
    if (showDisplay != null) {
      writer.writeBool(6, !!showDisplay);
    }
  }
}

export namespace SolanaSignOffchainMessage {
  export type AsObject = {
    addressNList: number[];
    coinName?: string;
    version?: number;
    messageFormat?: number;
    message?: Uint8Array;
    showDisplay?: boolean;
  };
}

/**
 * SolanaOffchainMessageSignature: public_key(1, bytes), signature(2, bytes)
 */
export class SolanaOffchainMessageSignature extends jspb.Message {
  constructor(opt_data?: any) {
    super();
    jspb.Message.initialize(this, opt_data || [], 0, -1, [], null);
  }

  getPublicKey(): Uint8Array | undefined {
    const f = jspb.Message.getField(this, 1) as Uint8Array | string | null;
    if (f == null) return undefined;
    return typeof f === "string" ? Uint8Array.from(Buffer.from(f, "base64")) : f;
  }
  setPublicKey(value: Uint8Array): void {
    jspb.Message.setField(this, 1, value);
  }

  getSignature(): Uint8Array | undefined {
    const f = jspb.Message.getField(this, 2) as Uint8Array | string | null;
    if (f == null) return undefined;
    return typeof f === "string" ? Uint8Array.from(Buffer.from(f, "base64")) : f;
  }
  setSignature(value: Uint8Array): void {
    jspb.Message.setField(this, 2, value);
  }

  serializeBinary(): Uint8Array {
    const writer = new jspb.BinaryWriter();
    SolanaOffchainMessageSignature.serializeBinaryToWriter(this, writer);
    return writer.getResultBuffer();
  }

  toObject(_includeInstance?: boolean): SolanaOffchainMessageSignature.AsObject {
    return {
      publicKey: this.getPublicKey(),
      signature: this.getSignature(),
    };
  }

  static toObject(
    _includeInstance: boolean,
    msg: SolanaOffchainMessageSignature
  ): SolanaOffchainMessageSignature.AsObject {
    return msg.toObject(_includeInstance);
  }

  static deserializeBinary(bytes: Uint8Array): SolanaOffchainMessageSignature {
    const reader = new jspb.BinaryReader(bytes);
    const msg = new SolanaOffchainMessageSignature();
    return SolanaOffchainMessageSignature.deserializeBinaryFromReader(msg, reader);
  }

  static deserializeBinaryFromReader(
    msg: SolanaOffchainMessageSignature,
    reader: jspb.BinaryReader
  ): SolanaOffchainMessageSignature {
    while (reader.nextField()) {
      if (reader.isEndGroup()) break;
      const field = reader.getFieldNumber();
      switch (field) {
        case 1:
          msg.setPublicKey(reader.readBytes() as Uint8Array);
          break;
        case 2:
          msg.setSignature(reader.readBytes() as Uint8Array);
          break;
        default:
          reader.skipField();
          break;
      }
    }
    return msg;
  }

  static serializeBinaryToWriter(message: SolanaOffchainMessageSignature, writer: jspb.BinaryWriter): void {
    const pk = jspb.Message.getField(message, 1) as Uint8Array | null;
    if (pk != null) {
      writer.writeBytes(1, pk);
    }
    const sig = jspb.Message.getField(message, 2) as Uint8Array | null;
    if (sig != null) {
      writer.writeBytes(2, sig);
    }
  }
}

export namespace SolanaOffchainMessageSignature {
  export type AsObject = {
    publicKey?: Uint8Array;
    signature?: Uint8Array;
  };
}

// ── Runtime Registration ──────────────────────────────────────────────
// Inject Solana message types into the KeepKey transport registries.
// This allows transport.call() / fromMessageBuffer() to encode/decode them.

function registerSolanaMessages() {
  // Add message type enum values to Messages.MessageType
  const mt = Messages.MessageType as unknown as Record<string, number>;
  mt["MESSAGETYPE_SOLANAGETADDRESS"] = MESSAGETYPE_SOLANAGETADDRESS;
  mt["MESSAGETYPE_SOLANAADDRESS"] = MESSAGETYPE_SOLANAADDRESS;
  mt["MESSAGETYPE_SOLANASIGNTX"] = MESSAGETYPE_SOLANASIGNTX;
  mt["MESSAGETYPE_SOLANASIGNEDTX"] = MESSAGETYPE_SOLANASIGNEDTX;
  mt["MESSAGETYPE_SOLANASIGNMESSAGE"] = MESSAGETYPE_SOLANASIGNMESSAGE;
  mt["MESSAGETYPE_SOLANAMESSAGESIGNATURE"] = MESSAGETYPE_SOLANAMESSAGESIGNATURE;
  mt["MESSAGETYPE_SOLANASIGNOFFCHAINMESSAGE"] = MESSAGETYPE_SOLANASIGNOFFCHAINMESSAGE;
  mt["MESSAGETYPE_SOLANAOFFCHAINMESSAGESIGNATURE"] = MESSAGETYPE_SOLANAOFFCHAINMESSAGESIGNATURE;
  mt["MESSAGETYPE_SOLANAREVIEWSTART"] = MESSAGETYPE_SOLANAREVIEWSTART;
  mt["MESSAGETYPE_SOLANAREFRESHREQUEST"] = MESSAGETYPE_SOLANAREFRESHREQUEST;
  mt["MESSAGETYPE_SOLANAREVIEWFINISH"] = MESSAGETYPE_SOLANAREVIEWFINISH;

  // Register name lookup (for readResponse event emitting)
  messageNameRegistry[MESSAGETYPE_SOLANAGETADDRESS] = "SolanaGetAddress";
  messageNameRegistry[MESSAGETYPE_SOLANAADDRESS] = "SolanaAddress";
  messageNameRegistry[MESSAGETYPE_SOLANASIGNTX] = "SolanaSignTx";
  messageNameRegistry[MESSAGETYPE_SOLANASIGNEDTX] = "SolanaSignedTx";
  messageNameRegistry[MESSAGETYPE_SOLANASIGNMESSAGE] = "SolanaSignMessage";
  messageNameRegistry[MESSAGETYPE_SOLANAMESSAGESIGNATURE] = "SolanaMessageSignature";
  messageNameRegistry[MESSAGETYPE_SOLANASIGNOFFCHAINMESSAGE] = "SolanaSignOffchainMessage";
  messageNameRegistry[MESSAGETYPE_SOLANAOFFCHAINMESSAGESIGNATURE] = "SolanaOffchainMessageSignature";
  messageNameRegistry[MESSAGETYPE_SOLANAREVIEWSTART] = "SolanaReviewStart";
  messageNameRegistry[MESSAGETYPE_SOLANAREFRESHREQUEST] = "SolanaRefreshRequest";
  messageNameRegistry[MESSAGETYPE_SOLANAREVIEWFINISH] = "SolanaReviewFinish";

  // Register protobuf constructors (for fromMessageBuffer deserialization)
  messageTypeRegistry[MESSAGETYPE_SOLANAGETADDRESS] = SolanaGetAddress as any;
  messageTypeRegistry[MESSAGETYPE_SOLANAADDRESS] = SolanaAddress as any;
  messageTypeRegistry[MESSAGETYPE_SOLANASIGNTX] = SolanaSignTx as any;
  messageTypeRegistry[MESSAGETYPE_SOLANASIGNEDTX] = SolanaSignedTx as any;
  messageTypeRegistry[MESSAGETYPE_SOLANASIGNMESSAGE] = SolanaSignMessage as any;
  messageTypeRegistry[MESSAGETYPE_SOLANAMESSAGESIGNATURE] = SolanaMessageSignature as any;
  messageTypeRegistry[MESSAGETYPE_SOLANASIGNOFFCHAINMESSAGE] = SolanaSignOffchainMessage as any;
  messageTypeRegistry[MESSAGETYPE_SOLANAOFFCHAINMESSAGESIGNATURE] = SolanaOffchainMessageSignature as any;
  messageTypeRegistry[MESSAGETYPE_SOLANAREVIEWSTART] = SolanaReviewStart;
  messageTypeRegistry[MESSAGETYPE_SOLANAREFRESHREQUEST] = SolanaRefreshRequest;
  messageTypeRegistry[MESSAGETYPE_SOLANAREVIEWFINISH] = SolanaReviewFinish;
}

// Register on module load
registerSolanaMessages();

// ── Wallet Methods ──────────────────────────────────────────────────

// Solana derivation: m/44'/501'/account'/0'  (4 hardened components, Ed25519)
export function solanaGetAccountPaths(msg: core.SolanaGetAccountPaths): Array<core.SolanaAccountPath> {
  return [
    {
      addressNList: [
        0x80000000 + 44,
        0x80000000 + core.slip44ByCoin("Solana"),
        0x80000000 + msg.accountIdx,
        0x80000000 + 0,
      ],
    },
  ];
}

export async function solanaGetAddress(transport: Transport, msg: core.SolanaGetAddress): Promise<string> {
  const getAddr = new SolanaGetAddress();
  getAddr.setAddressNList(msg.addressNList);
  getAddr.setShowDisplay(msg.showDisplay !== false);
  const response = await transport.call(MESSAGETYPE_SOLANAGETADDRESS, getAddr, {
    msgTimeout: core.LONG_TIMEOUT,
  });

  const solanaAddress = response.proto as SolanaAddress;
  return core.mustBeDefined(solanaAddress.getAddress());
}

export const SOLANA_LUT_ATTESTATION_MAX = 8;
export const SOLANA_CERTIFIED_LUT_MAX = 20;
export const CAPABILITY_SOLANA_CERTIFIED_LUT_20 = 33;
export const CAPABILITY_SOLANA_GUARDED_CERTIFIED_SCHEMA = 34;

export function isGuardedCertifiedSchema(payload: Uint8Array | string | undefined): boolean {
  if (!payload) return false;
  const bytes = toBytes(payload);
  return bytes[8] === 4 && Buffer.from(bytes.subarray(0, 8)).toString("ascii") === "KKSOLSC1";
}

function assertReviewSupport(
  review: { guarded: boolean; extended: boolean },
  capabilities: readonly number[]
): void {
  const extended = capabilities.includes(CAPABILITY_SOLANA_CERTIFIED_LUT_20);
  if (review.guarded && (!extended || !capabilities.includes(CAPABILITY_SOLANA_GUARDED_CERTIFIED_SCHEMA))) {
    throw new Error("Guarded Solana schema requires compatible firmware and a certified lookup proof");
  }
  if (review.extended && !extended) throw new Error("lutProof.accounts must contain 1-8 accounts");
}

function proofRequirements(msg: core.SolanaSignTx) {
  const guarded = isGuardedCertifiedSchema(msg.schema?.payload);
  if (guarded && (!msg.certificate || !msg.lutProof)) {
    throw new Error("Guarded Solana schema requires compatible firmware and a certified lookup proof");
  }
  const extended = !!msg.certificate && (msg.lutProof?.accounts.length ?? 0) > SOLANA_LUT_ATTESTATION_MAX;
  return { guarded, extended };
}

function encodeSolanaSignTx(msg: core.SolanaSignTx): jspb.Message {
  const signTx = new SolanaSignTx();
  signTx.setAddressNList(msg.addressNList);

  // Accept rawTx as Uint8Array, Buffer, hex string, or base64 string
  let rawBytes: Uint8Array;
  if (msg.rawTx instanceof Uint8Array) {
    rawBytes = msg.rawTx;
  } else if (typeof msg.rawTx === "string") {
    // Try hex first, then base64
    if (/^[0-9a-fA-F]+$/.test(msg.rawTx)) {
      rawBytes = core.fromHexString(msg.rawTx);
    } else {
      rawBytes = Uint8Array.from(Buffer.from(msg.rawTx, "base64"));
    }
  } else {
    rawBytes = new Uint8Array(msg.rawTx as any);
  }
  signTx.setRawTx(rawBytes);
  if (msg.allowBlindSigning === true) {
    signTx.setAllowOpaque(true);
  }

  /*
   * Additive SolanaSignTx fields are appended at the wire level because this
   * file intentionally carries a small jspb compatibility shim. Protobuf
   * fields are order-independent, and firmware's nanopb decoder reads the
   * same canonical field numbers emitted by device-protocol.
   */
  const extraFields: Uint8Array[] = [];
  const certifiedWire: Partial<CertifiedWireEnvelope> & { lutAccounts: Uint8Array[] } = {
    lutAccounts: [],
  };
  const certified = msg.certificate !== undefined;
  if (certified) {
    if (!msg.schema || msg.schema.signerKeyId !== 0x80) {
      throw new Error("certified Solana request requires schema signerKeyId 0x80");
    }
    if (msg.lutProof && msg.lutProof.signerKeyId !== 0x80) {
      throw new Error("certified Solana LUT proof requires signerKeyId 0x80");
    }
  } else if (msg.schema?.signerKeyId === 0x80 || msg.lutProof?.signerKeyId === 0x80) {
    throw new Error("Solana delegate signerKeyId 0x80 requires a certificate");
  }
  for (const tokenInfo of msg.tokenInfo || []) {
    extraFields.push(encodeLengthDelimited(4, encodeSolanaTokenInfo(tokenInfo)));
  }
  if (msg.lutProof) {
    const max = certified ? SOLANA_CERTIFIED_LUT_MAX : SOLANA_LUT_ATTESTATION_MAX;
    if (msg.lutProof.accounts.length < 1 || msg.lutProof.accounts.length > max) {
      throw new Error(`lutProof.accounts must contain 1-${max} accounts`);
    }
    for (const account of msg.lutProof.accounts) {
      const accountBytes = toSolanaPubkey(account, "lut account");
      certifiedWire.lutAccounts.push(accountBytes);
      extraFields.push(encodeLengthDelimited(5, accountBytes));
    }
    const lutSignature = toBytes(msg.lutProof.signature);
    if (lutSignature.length !== 64) {
      throw new Error(`lutProof.signature must be exactly 64 bytes, got ${lutSignature.length}`);
    }
    extraFields.push(encodeLengthDelimited(6, lutSignature), encodeVarintField(7, msg.lutProof.signerKeyId));
    certifiedWire.lutSignature = lutSignature;
    certifiedWire.lutSignerKeyId = msg.lutProof.signerKeyId;
  }
  if (msg.lutAccounts) {
    // Unsigned host resolution (7.17+): field 5 alone. Firmware refuses it
    // next to a LUT proof, a schema or a certificate.
    if (msg.lutProof || msg.schema || certified) {
      throw new Error("lutAccounts cannot be combined with lutProof, schema or certificate");
    }
    if (msg.lutAccounts.length < 1 || msg.lutAccounts.length > 64) {
      throw new Error("lutAccounts must contain 1-64 accounts");
    }
    for (const account of msg.lutAccounts) {
      extraFields.push(encodeLengthDelimited(5, toSolanaPubkey(account, "lut account")));
    }
  }
  if (msg.schema) {
    const payload = toBytes(msg.schema.payload);
    const signature = toBytes(msg.schema.signature);
    if (payload.length === 0) {
      throw new Error("schema.payload must not be empty");
    }
    if (signature.length !== 64) {
      throw new Error(`schema.signature must be exactly 64 bytes, got ${signature.length}`);
    }
    extraFields.push(
      encodeLengthDelimited(9, payload),
      encodeLengthDelimited(10, signature),
      encodeVarintField(11, msg.schema.signerKeyId)
    );
    certifiedWire.schemaPayload = payload;
    certifiedWire.schemaSignature = signature;
    certifiedWire.schemaSignerKeyId = msg.schema.signerKeyId;
  }
  for (const owner of msg.tokenRecipientOwners || []) {
    extraFields.push(encodeLengthDelimited(12, toSolanaPubkey(owner, "token recipient owner")));
  }
  if (msg.certificate) {
    const certificate = toBytes(msg.certificate);
    if (certificate.length !== 139) {
      throw new Error(`certificate must be exactly 139 bytes, got ${certificate.length}`);
    }
    extraFields.push(encodeLengthDelimited(13, certificate));
    certifiedWire.certificate = certificate;
  }
  const outbound: jspb.Message =
    extraFields.length > 0 ? withAppendedFields(signTx, concatBytes(...extraFields)) : signTx;
  if (certified) {
    assertCertifiedWireEnvelope(outbound.serializeBinary(), certifiedWire as CertifiedWireEnvelope);
  }
  return outbound;
}

export async function solanaSignTx(
  transport: Transport,
  msg: core.SolanaSignTx,
  capabilities: readonly number[] = []
): Promise<core.SolanaSignedTx> {
  assertReviewSupport(proofRequirements(msg), capabilities);
  const encoded = encodeSolanaSignTx(msg);
  return transport.lockDuring(async () => {
    const resp = await transport.call(MESSAGETYPE_SOLANASIGNTX, encoded, {
      msgTimeout: core.LONG_TIMEOUT,
      omitLock: true,
    });

    if (resp.message_enum !== MESSAGETYPE_SOLANASIGNEDTX) {
      throw new Error(`solana: unexpected response ${resp.message_type}`);
    }

    const signedTx = resp.proto as SolanaSignedTx;
    return {
      signature: signedTx.getSignature_asU8(),
    };
  });
}

function encodeReview(msg: core.SolanaSignTx) {
  if (msg.allowBlindSigning || msg.lutAccounts) {
    throw new Error("solana: two-step signing does not permit blind signing or unverified lookup accounts");
  }
  const wire = encodeSolanaSignTx(msg).serializeBinary();
  return { wire, ...proofRequirements(msg), ...reviewCommitment(wire) };
}

/** A failed review is terminal. Never retry it as a single-step signature. */
export async function solanaSignTxTwoStep(
  transport: Transport,
  initial: core.SolanaSignTx,
  genesisHash: Uint8Array,
  refresh: () => Promise<core.SolanaSignTx>
): Promise<core.SolanaSignedTx> {
  if (!(genesisHash instanceof Uint8Array) || genesisHash.length !== 32) {
    throw new Error("solana: genesis hash must be exactly 32 bytes");
  }
  // Snapshot caller-owned bytes before any await (Buffer.slice aliases memory).
  const genesis = Uint8Array.from(genesisHash);
  const reviewed = encodeReview(initial);
  return transport.lockDuring(async () => {
    const options = { omitLock: true, msgTimeout: core.LONG_TIMEOUT };
    // Check this connection under the same lock, independent of a cached
    // version, feature snapshot, or the presence of the host-side method.
    const features = await transport.call(Messages.MessageType.MESSAGETYPE_GETFEATURES, new Messages.GetFeatures(), {
      omitLock: true,
    });
    const capabilities: number[] = features.message?.capabilitiesList ?? [];
    if (
      features.message_enum !== Messages.MessageType.MESSAGETYPE_FEATURES ||
      !Array.isArray(capabilities) ||
      !capabilities.includes(CAPABILITY_SOLANA_TWO_STEP_SIGNING)
    ) {
      throw new Error("solana: device does not advertise two-step signing");
    }

    assertReviewSupport(reviewed, capabilities);
    let refreshing = false;
    try {
      const request = await transport.call(
        MESSAGETYPE_SOLANAREVIEWSTART,
        new SolanaReviewStart(reviewed.wire, genesis),
        options
      );
      if (
        request.message_enum !== MESSAGETYPE_SOLANAREFRESHREQUEST ||
        !(request.proto instanceof SolanaRefreshRequest)
      ) {
        throw new Error(`solana: expected refresh request, got ${request.message_type}`);
      }
      refreshing = true;
      const challenge = request.proto.getChallenge_asU8();
      const refreshed = encodeReview(await transport.waitForHost(refresh, 15_000));
      assertReviewSupport(refreshed, capabilities);
      if (!bytesEqual(reviewed.commitment, refreshed.commitment)) {
        throw new Error("solana: refreshed transaction changed reviewed terms");
      }
      if (bytesEqual(reviewed.blockhash, refreshed.blockhash)) {
        throw new Error("solana: blockhash was not refreshed");
      }
      if (
        reviewed.lutSignature &&
        (!refreshed.lutSignature || bytesEqual(reviewed.lutSignature, refreshed.lutSignature))
      ) {
        throw new Error("solana: lookup proof was not refreshed");
      }
      refreshing = false;
      const result = await transport.call(
        MESSAGETYPE_SOLANAREVIEWFINISH,
        new SolanaReviewFinish(refreshed.wire, challenge, genesis),
        options
      );
      if (result.message_enum !== MESSAGETYPE_SOLANASIGNEDTX || !(result.proto instanceof SolanaSignedTx)) {
        throw new Error(`solana: expected signed transaction, got ${result.message_type}`);
      }
      const signature = result.proto.getSignature_asU8();
      if (signature.length !== 64) throw new Error("solana: expected a 64-byte signature");
      return { signature };
    } catch (error) {
      // Device-side cancellation has already cleared the review. Sending
      // another Cancel could interrupt a newly started workflow.
      if (
        !refreshing &&
        (error instanceof core.ActionCancelled ||
          (core.isIndexable(error) && error.message_type === core.Events.FAILURE))
      ) {
        throw error;
      }
      // No read is pending. Drain the Cancel acknowledgement while still
      // locked, preserving the original error. A wire timeout quarantines
      // the transport; the device clears its outstanding review on expiry.
      await transport
        .call(Messages.MessageType.MESSAGETYPE_CANCEL, new Messages.Cancel(), { omitLock: true })
        .catch(() => undefined);
      throw error;
    }
  });
}

/**
 * Sign an arbitrary message using firmware message type 754 (SolanaSignMessage).
 *
 * Unlike solanaSignTx (type 752) which parses raw_tx as a Solana transaction,
 * this sends the bytes through SolanaSignMessage which signs raw bytes directly
 * via Ed25519 without parsing — matching v10 behavior.
 */
export async function solanaSignMessage(
  transport: Transport,
  msg: { addressNList: number[]; message: Uint8Array | string; showDisplay?: boolean }
): Promise<{ publicKey: Uint8Array; signature: Uint8Array }> {
  return transport.lockDuring(async () => {
    const signMsg = new SolanaSignMessage();
    signMsg.setAddressNList(msg.addressNList);

    // Accept message as Uint8Array, Buffer, hex string, or base64 string
    let msgBytes: Uint8Array;
    if (msg.message instanceof Uint8Array) {
      msgBytes = msg.message;
    } else if (typeof msg.message === "string") {
      if (/^[0-9a-fA-F]+$/.test(msg.message)) {
        msgBytes = core.fromHexString(msg.message);
      } else {
        msgBytes = Uint8Array.from(Buffer.from(msg.message, "base64"));
      }
    } else {
      msgBytes = new Uint8Array(msg.message as any);
    }
    signMsg.setMessage(msgBytes);
    signMsg.setShowDisplay(msg.showDisplay !== false);

    const resp = await transport.call(MESSAGETYPE_SOLANASIGNMESSAGE, signMsg, {
      msgTimeout: core.LONG_TIMEOUT,
      omitLock: true,
    });

    if (resp.message_enum !== MESSAGETYPE_SOLANAMESSAGESIGNATURE) {
      throw new Error(`solana: unexpected response ${resp.message_type}`);
    }

    const msgSig = resp.proto as SolanaMessageSignature;
    return {
      publicKey: msgSig.getPublicKey_asU8(),
      signature: msgSig.getSignature_asU8(),
    };
  });
}

/**
 * solanaSignOffchainMessage — domain-separated Ed25519 message signing.
 *
 * Firmware constructs the spec envelope from (version, message_format,
 * message) and Ed25519-signs it. NO AdvancedMode gate is needed for this
 * primitive — the envelope's 0xFF prefix provides domain separation that
 * bare SolanaSignMessage lacks. Format 2 (extended UTF-8) is rejected
 * device-side; only formats 0 (ASCII) and 1 (UTF-8 limited, max 1212 bytes)
 * are supported.
 */
export async function solanaSignOffchainMessage(
  transport: Transport,
  msg: core.SolanaSignOffchainMessage
): Promise<core.SolanaOffchainMessageSignature> {
  return transport.lockDuring(async () => {
    const signMsg = new SolanaSignOffchainMessage();
    signMsg.setAddressNList(msg.addressNList);

    if (msg.version !== undefined) signMsg.setVersion(msg.version);
    if (msg.messageFormat !== undefined) signMsg.setMessageFormat(msg.messageFormat);

    const messageBytes =
      msg.message instanceof Uint8Array
        ? msg.message
        : typeof msg.message === "string"
        ? new TextEncoder().encode(msg.message)
        : new Uint8Array(msg.message as any);
    signMsg.setMessage(messageBytes);

    if (msg.showDisplay !== undefined) signMsg.setShowDisplay(msg.showDisplay);

    const resp = await transport.call(MESSAGETYPE_SOLANASIGNOFFCHAINMESSAGE, signMsg, {
      msgTimeout: core.LONG_TIMEOUT,
      omitLock: true,
    });

    if (resp.message_enum !== MESSAGETYPE_SOLANAOFFCHAINMESSAGESIGNATURE) {
      throw new Error(`solana: unexpected response ${resp.message_type}`);
    }

    const sig = resp.proto as SolanaOffchainMessageSignature;
    return {
      publicKey: core.mustBeDefined(sig.getPublicKey()),
      signature: core.mustBeDefined(sig.getSignature()),
    };
  });
}
