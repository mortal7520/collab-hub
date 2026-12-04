import { deserialize, serialize } from 'node:v8';
import { getGraphReadVersion } from './db.mjs';

const cacheByDb = new WeakMap();
const byteLimit = 2 * 1024 * 1024;
const entryLimit = 32;

// Graph results contain repeated references to the same asset. Record where
// those references belong once so each read can return independent objects
// without parsing the same serialized graph again.
function snapshot(value) {
  let encoded;
  try { encoded = serialize(value); }
  catch (error) {
    if (error instanceof RangeError) return null;
    throw error;
  }
  if (encoded.byteLength > byteLimit) return null;

  const indexes = new Map([[value, 0]]);
  const shapes = [], references = [];
  let bytes = encoded.byteLength;
  for (const [node, index] of indexes) {
    if (node === null || typeof node !== 'object' ||
        (!Array.isArray(node) && ![null, Object.prototype].includes(Object.getPrototypeOf(node)))) {
      return { bytes: encoded.byteLength, read: () => deserialize(encoded) };
    }
    const shape = Array.isArray(node) ? node.slice() : { ...node };
    shapes.push(shape);
    bytes += 64;
    for (const [key, child] of Object.entries(shape)) {
      if (child === null || typeof child !== 'object') continue;
      if (!indexes.has(child)) indexes.set(child, indexes.size);
      references.push({ index, key, target: indexes.get(child) });
      shape[key] = null;
      bytes += 64;
    }
    if (bytes > byteLimit) return { bytes: encoded.byteLength, read: () => deserialize(encoded) };
  }
  return {
    bytes,
    read() {
      const copies = shapes.map(shape => Array.isArray(shape) ? shape.slice() : { ...shape });
      for (const { index, key, target } of references) copies[index][key] = copies[target];
      return copies[0];
    },
  };
}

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
    return previous.read();
  }
  const value = compute();
  if (getGraphReadVersion(db) !== before) return value;
  const entry = snapshot(value);
  if (!entry) return value;
  while (cache.entries.size >= entryLimit || cache.bytes + entry.bytes > byteLimit) {
    const oldest = cache.entries.keys().next().value;
    cache.bytes -= cache.entries.get(oldest).bytes;
    cache.entries.delete(oldest);
  }
  cache.bytes += entry.bytes;
  cache.entries.set(key, entry);
  return value;
}
