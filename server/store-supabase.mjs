// Supabase-backed store for the deployed preview. One row per intent or session:
//   cleared_state(key text primary key, value jsonb, updated_at timestamptz)
import { createClient } from "@supabase/supabase-js";

const TABLE = process.env.CLEARED_TABLE ?? "cleared_state";

export function supabaseStore() {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required");
  const db = createClient(url, key, { auth: { persistSession: false } });

  const get = async (rowKey) => {
    const { data, error } = await db.from(TABLE).select("value").eq("key", rowKey).maybeSingle();
    if (error) throw new Error(error.message);
    return data?.value ?? null;
  };

  const set = async (rowKey, value) => {
    const { error } = await db.from(TABLE).upsert({ key: rowKey, value, updated_at: new Date().toISOString() }, { onConflict: "key" });
    if (error) throw new Error(error.message);
  };

  return {
    get,
    set,
    async getSession(id) {
      return get(`session:${id}`);
    },
    async setSession(id, value) {
      return set(`session:${id}`, value);
    },
    async findByTransaction(tx) {
      const { data, error } = await db.from(TABLE).select("key,value").eq("value->>transaction", tx).limit(1);
      if (error) throw new Error(error.message);
      const row = data?.[0];
      return row ? { key: row.key, value: row.value } : null;
    },
  };
}
