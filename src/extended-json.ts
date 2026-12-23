/**
 * MongoDB Extended JSON for the values inside documents and arrays: `{"$oid": "…"}`, `{"$date": "…"}`.
 * JSON alone has no ObjectId, date or 64-bit integer, so a document sent as plain JSON and saved
 * again would come back with text in their place. Numbers stay plain where JSON holds them exactly.
 */
export interface EjsonLib {
  serialize(value: unknown, options: { relaxed: boolean }): unknown;
  deserialize(value: unknown, options: { relaxed: boolean }): unknown;
}

type Bson = { _bsontype?: string; sub_type?: number; toString(): string; valueOf(): unknown };

/** Keys that mark an object as one typed value. */
const TYPE_KEYS = new Set([
  "$oid", "$date", "$numberInt", "$numberLong", "$numberDouble", "$numberDecimal", "$binary", "$uuid",
  "$regularExpression", "$timestamp", "$minKey", "$maxKey", "$symbol", "$code",
]);

export function toExtendedJson(v: unknown, lib: EjsonLib): unknown {
  if (typeof v === "number") return Number.isFinite(v) ? v : { $numberDouble: String(v) };
  if (typeof v === "bigint") return { $numberLong: v.toString() };
  if (v === null || typeof v !== "object") return v;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : { $date: v.toISOString() };
  if (Array.isArray(v)) return v.map((x) => toExtendedJson(x, lib));
  const type = (v as Bson)._bsontype;
  if (type === "Binary" && (v as Bson).sub_type === 4) {
    const hex = Buffer.from((v as { buffer: Uint8Array }).buffer).toString("hex");
    if (hex.length === 32) return { $uuid: hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5") };
  }
  if (type || v instanceof RegExp || Buffer.isBuffer(v)) return lib.serialize(v, { relaxed: false });
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, toExtendedJson(x, lib)]));
}

/** The reverse. Throws for a typed value that isn't one, such as an `$oid` of the wrong length. */
export function fromExtendedJson(v: unknown, lib: EjsonLib): unknown {
  if (v === null || typeof v !== "object" || v instanceof Date || v instanceof RegExp || (v as Bson)._bsontype || Buffer.isBuffer(v)) return v;
  if (Array.isArray(v)) return v.map((x) => fromExtendedJson(x, lib));
  const keys = Object.keys(v);
  if ((keys.length === 1 && TYPE_KEYS.has(keys[0])) || (keys.length === 2 && "$code" in v && "$scope" in v) || ("$ref" in v && "$id" in v)) {
    const x = lib.deserialize(v, { relaxed: false }) as Bson | Date;
    if (x instanceof Date && Number.isNaN(x.getTime())) throw new Error(`${JSON.stringify(v)} is not a date`);
    return x && /^(Int32|Double)$/.test((x as Bson)._bsontype ?? "") ? x.valueOf() : x;
  }
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fromExtendedJson(x, lib)]));
}
