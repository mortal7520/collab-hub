import { EventEmitter } from 'node:events';

export const DB_STREAM_KEY_SYM = Symbol.for('collab-hub.db_stream_key');

/**
 * Lightweight in-process pub/sub bus for real-time SSE notifications on :5290.
 */
class HubEventBus extends EventEmitter {
  constructor() {
    super();
    this.setMaxListeners(50);
  }

  publish(type, payload = {}) {
    const streamKey = (payload && typeof payload === 'object') ? payload[DB_STREAM_KEY_SYM] : null;
    const event = {
      type,
      at: new Date().toISOString(),
      ...payload,
    };
    if (streamKey) {
      Object.defineProperty(event, DB_STREAM_KEY_SYM, {
        value: streamKey,
        enumerable: false,
        configurable: true,
      });
    }
    for (const raw of this.rawListeners('hub-event')) {
      try {
        const ret = raw.call(this, event);
        if (ret && (typeof ret === 'object' || typeof ret === 'function') && typeof ret.then === 'function') {
          Promise.resolve(ret).catch((err) => {
            console.error(`[collab-hub] hubBus async subscriber error (${type}): ${err?.message || err}`);
          });
        }
      } catch (err) {
        console.error(`[collab-hub] hubBus subscriber error (${type}): ${err?.message || err}`);
      }
    }
  }
}

export const hubBus = new HubEventBus();

let AUDIT_EVENT_LOGGER = null;

export function setAuditEventLogger(fn) {
  AUDIT_EVENT_LOGGER = typeof fn === 'function' ? fn : null;
}

export function emitAuditEvent(db, opts = {}) {
  if (AUDIT_EVENT_LOGGER && db) {
    return AUDIT_EVENT_LOGGER(db, opts);
  }
  return 0;
}
