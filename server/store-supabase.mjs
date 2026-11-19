// Supabase-backed store for the deployed preview. One row per key:
//   cleared_state(key text primary key, value jsonb, rev bigint not null default 0)
//
// Bounds must hold across instances, so every read-modify-write goes through a
// conditional update on `rev` and retries when another instance got there first.
import { createClient } from "@supabase/supabase-js";

const TABLE = process.env.CLEARED_TABLE ?? "cleared_state";

export function supabaseStore() {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required");
  const db = createClient(url, key, { auth: { persistSession: false } });

  const read = async (rowKey) => {
    const { data, error } = await db.from(TABLE).select("value,rev").eq("key", rowKey).maybeSingle();
    if (error) throw new Error(error.message);
    return data ? { value: data.value, rev: Number(data.rev ?? 0) } : { value: null, rev: 0 };
  };

  return {
    kind: "supabase",
    async get(key) {
      return (await read(key)).value;
    },
    async set(key, value) {
      const { error } = await db.from(TABLE).upsert({ key, value, rev: Date.now(), updated_at: new Date().toISOString() }, { onConflict: "key" });
      if (error) throw new Error(error.message);
      return value;
    },
    /**
     * Atomic compare-and-set. `mutate` gets the current value and returns the
     * next one, or undefined to abort.
     */
    async update(rowKey, mutate) {
      for (let attempt = 0; attempt < 8; attempt += 1) {
        const { value: current, rev } = await read(rowKey);
        const next = mutate(current);
        if (next === undefined) return { ok: false, value: current };

        if (rev === 0) {
          const { error } = await db.from(TABLE).insert({ key: rowKey, value: next, rev: 1, updated_at: new Date().toISOString() });
          if (!error) return { ok: true, value: next };
          if (!/duplicate key|23505/i.test(error.message)) throw new Error(error.message);
          continue; // someone inserted first; re-read and retry
        }

        const { data, error } = await db
          .from(TABLE)
          .update({ value: next, rev: rev + 1, updated_at: new Date().toISOString() })
          .eq("key", rowKey)
          .eq("rev", rev)
          .select("key");
        if (error) throw new Error(error.message);
        if (data?.length) return { ok: true, value: next };
        // Lost the race: another instance wrote first, so recompute and retry.
      }
      return { ok: false, value: (await read(rowKey)).value };
    },
    async del(rowKey) {
      const { error } = await db.from(TABLE).delete().eq("key", rowKey);
      if (error) throw new Error(error.message);
      return true;
    },
    async create(rowKey, value) {
      const { error } = await db.from(TABLE).insert({ key: rowKey, value, rev: 1, updated_at: new Date().toISOString() });
      if (!error) return true;
      if (/duplicate key|23505/i.test(error.message)) return false;
      throw new Error(error.message);
    },
    async getSession(id) {
      return this.get(`session:${id}`);
    },
    async setSession(id, value) {
      return this.set(`session:${id}`, value);
    },
    async findByTransaction(tx) {
      const { data, error } = await db.from(TABLE).select("key,value").eq("value->>transaction", tx).limit(1);
      if (error) throw new Error(error.message);
      const row = data?.[0];
      return row ? { key: row.key, value: row.value } : null;
    },
  };
}
