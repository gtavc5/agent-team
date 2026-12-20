export type Field = bigint | Uint8Array;

export function protobufReader(bytes: Uint8Array) {
  return {
    offset: 0,
    varint(): bigint {
      let value = 0n;
      for (let shift = 0n; shift <= 63n; shift += 7n) {
        const byte = bytes[this.offset++];
        if (byte === undefined || (shift === 63n && byte > 1)) break;
        value |= BigInt(byte & 0x7f) << shift;
        if ((byte & 0x80) === 0) return value;
      }
      throw new Error("Invalid protobuf varint");
    },
  };
}

export function fields(bytes: Uint8Array, wanted: readonly number[]): Map<number, Field> {
  const result = new Map<number, Field>();
  const reader = protobufReader(bytes);
  while (reader.offset < bytes.length) {
    const tag = reader.varint();
    if (tag < 8n || tag > 0xffff_ffffn) throw new Error("Invalid protobuf tag");
    const field = Number(tag >> 3n);
    const wire = Number(tag & 7n);
    const selected = wanted.includes(field);
    let value: Field | undefined;
    if (wire === 0) {
      value = reader.varint();
    } else if (wire === 2) {
      const length = reader.varint();
      if (length > BigInt(bytes.length - reader.offset)) throw new Error("Invalid protobuf length");
      const end = reader.offset + Number(length);
      if (selected) value = bytes.subarray(reader.offset, end);
      reader.offset = end;
    } else if (wire === 1 || wire === 5) {
      reader.offset += wire === 1 ? 8 : 4;
      if (reader.offset > bytes.length) throw new Error("Truncated protobuf field");
    } else {
      throw new Error("Unsupported protobuf wire type");
    }
    if (selected) {
      if (value === undefined || result.has(field)) throw new Error("Invalid selected field");
      result.set(field, value);
    }
  }
  return result;
}

export function bytes(field: Field | undefined): Uint8Array {
  if (!(field instanceof Uint8Array)) throw new Error("Expected protobuf bytes");
  return field;
}

export function counter(field: Field | undefined): number {
  if (field === undefined) return 0; // Protobuf omits zero-valued scalars.
  if (typeof field !== "bigint" || field > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error("Invalid protobuf counter");
  }
  return Number(field);
}

export function decodeTimestamp(field: Field | undefined): number | null {
  if (field === undefined) return null;
  const stamp = fields(bytes(field), [1, 2]);
  const seconds = counter(stamp.get(1));
  const nanos = counter(stamp.get(2));
  const timestampMs = seconds * 1000 + Math.floor(nanos / 1_000_000);
  return stamp.has(1) && nanos < 1_000_000_000 && timestampMs <= 8.64e15 ? timestampMs : null;
}
