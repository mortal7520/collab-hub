import { deserialize, serialize } from 'node:v8';
import { getGraphReadVersion } from './db.mjs';

const cacheByDb = new WeakMap();
const byteLimit = 2 * 1024 * 1024;
const entryLimit = 32;

// The original result remains owned by the first caller. Later calls each
// receive a new graph with the same nested data and shared object identities.
export function cachedGraphQuery(db, key, compute) {
  const before = getGraphReadVersion(db);
  if (before === null || key.length > 8192) return compute();
  let cache = cacheByDb.get(db);
  if (cache?.version !== before) {
    cache = { version: before, entries: new Map(), bytes: 0 };
    cacheByDb.set(db, cache);
  }
  const previous = cache.entries.get(key);
  if (previous) {
    cache.entries.delete(key);
    cache.entries.set(key, previous);
    return deserialize(previous);
  }
  const value = compute();
  if (getGraphReadVersion(db) !== before) return value;
  let encoded;
  try { encoded = serialize(value); }
  catch (error) {
    // A deeply nested JSON metadata field can exceed V8's serializer stack.
    if (error instanceof RangeError) return value;
    throw error;
  }
  if (encoded.byteLength > byteLimit) return value;
  while (cache.entries.size >= entryLimit || cache.bytes + encoded.byteLength > byteLimit) {
    const oldest = cache.entries.keys().next().value;
    cache.bytes -= cache.entries.get(oldest).byteLength;
    cache.entries.delete(oldest);
  }
  cache.bytes += encoded.byteLength;
  cache.entries.set(key, encoded);
  return value;
}
