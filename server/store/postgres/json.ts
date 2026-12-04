/**
 * JSON for JSONB columns. Postgres rejects what JSON allows: NUL characters and unpaired UTF-16
 * surrogates (e.g. a string cut in the middle of an emoji). One serializer, used for every JSONB
 * write and for the SQLite import, makes any text storable instead of failing the write.
 */
function clean(s: string): string {
  return s
    .replace(/\u0000/g, '')
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD');
}

export function toJson(value: unknown): string {
  return JSON.stringify(value, (_k, v) => (typeof v === 'string' ? clean(v) : v));
}
