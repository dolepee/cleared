// Budget reservations that hold across instances.
//
// A reservation is taken per intent key before signing and lives against two
// documents: the session and the global budget. Both are mutated with the
// store's compare-and-set `update`, so two instances cannot both spend the same
// headroom. Keying by intent key makes every operation idempotent, which is what
// lets retries, reloads and restarts avoid double-charging.
export const GLOBAL_KEY = "global:budget";

export class Refused extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

const held = (doc) => Number(doc?.reservedMicroCcd ?? 0);
const spent = (doc) => Number(doc?.spentMicroCcd ?? doc?.spent ?? 0);
const reservations = (doc) => doc?.reservations ?? {};

function addReservation(doc, intentKey, price) {
  return {
    ...doc,
    reservations: { ...reservations(doc), [intentKey]: price },
    reservedMicroCcd: held(doc) + price,
  };
}

function dropReservation(doc, intentKey, price) {
  const next = { ...reservations(doc) };
  const amount = Number(next[intentKey] ?? price);
  delete next[intentKey];
  return {
    ...doc,
    reservations: next,
    reservedMicroCcd: Math.max(0, held(doc) - amount),
  };
}

/** Reserve `price` against the session and the global budget, or refuse. */
export async function reserve(store, { sessionId, intentKey, price, offerId, globalCap = Number(process.env.CLEARED_GLOBAL_CAP ?? "5000000") }) {
  const sessionKey = `session:${sessionId}`;

  try {
    await store.update(sessionKey, (doc) => {
      if (!doc) throw new Refused("session not found");
      if (reservations(doc)[intentKey]) return undefined; // already held
      if (spent(doc) + held(doc) + price > Number(doc.capMicroCcd ?? 0)) throw new Refused("session spend limit reached");
      return addReservation(doc, intentKey, price);
    });
  } catch (e) {
    if (e instanceof Refused) return { ok: false, reason: e.reason };
    throw e;
  }

  try {
    await store.update(GLOBAL_KEY, (doc) => {
      const base = doc ?? { reservedMicroCcd: 0, spentMicroCcd: 0, reservations: {} };
      if (reservations(base)[intentKey]) return undefined;
      if (spent(base) + held(base) + price > Number(globalCap)) {
        throw new Refused("this service has reached its testnet budget");
      }
      return addReservation(base, intentKey, price);
    });
  } catch (e) {
    if (e instanceof Refused) {
      // Give the session reservation back: nothing was signed.
      await store.update(sessionKey, (doc) => (doc && reservations(doc)[intentKey] ? dropReservation(doc, intentKey, price) : undefined));
      return { ok: false, reason: e.reason };
    }
    throw e;
  }

  return { ok: true };
}

/**
 * Move a held reservation to spent, once. Also books a purchase that finalized
 * without a reservation on file (a restart from older state), still once, keyed
 * by intent and by transaction.
 */
export async function commit(store, { sessionId, intentKey, price, offerId, transaction }) {
  const sessionKey = `session:${sessionId}`;

  await store.update(sessionKey, (doc) => {
    if (!doc) return undefined;
    const purchases = doc.purchases ?? [];
    if (transaction && purchases.some((p) => p.transaction === transaction)) return undefined;
    // Also keyed by intent, so a reconciliation that could not name the hash is
    // still charged exactly once.
    if (purchases.some((p) => p.intentKey === intentKey)) return undefined;
    const after = reservations(doc)[intentKey] ? dropReservation(doc, intentKey, price) : doc;
    return {
      ...after,
      spentMicroCcd: spent(after) + price,
      spent: spent(after) + price,
      purchases: [...purchases, { offerId, transaction: transaction ?? null, intentKey }],
    };
  });

  await store.update(GLOBAL_KEY, (doc) => {
    const base = doc ?? { reservedMicroCcd: 0, spentMicroCcd: 0, reservations: {}, committed: {} };
    if ((base.committed ?? {})[intentKey]) return undefined;
    const after = reservations(base)[intentKey] ? dropReservation(base, intentKey, price) : base;
    return {
      ...after,
      spentMicroCcd: spent(after) + price,
      committed: { ...(base.committed ?? {}), [intentKey]: transaction ?? true },
    };
  });
}

/** Release a held reservation without spending it, once. */
export async function release(store, { sessionId, intentKey, price }) {
  if (sessionId) {
    await store.update(`session:${sessionId}`, (doc) =>
      doc && reservations(doc)[intentKey] ? dropReservation(doc, intentKey, price) : undefined,
    );
  }
  await store.update(GLOBAL_KEY, (doc) =>
    doc && reservations(doc)[intentKey] ? dropReservation(doc, intentKey, price) : undefined,
  );
}

/** Count a session issuance against its hourly bucket, atomically. */
export async function countIssuance(store, { ip, bucket, limit }) {
  const key = `issuance:${ip}:${bucket}`;
  try {
    await store.update(key, (doc) => {
      const count = Number(doc?.count ?? 0);
      if (count >= limit) throw new Refused("too many sessions from this client; try again later");
      return { count: count + 1, at: new Date().toISOString() };
    });
  } catch (e) {
    if (e instanceof Refused) return { ok: false, reason: e.reason };
    throw e;
  }
  return { ok: true };
}
