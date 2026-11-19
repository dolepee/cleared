// File-backed store for the local preview. One JSON document, atomic writes,
// and the same compare-and-set contract as the deployed store so the local
// preview enforces an identical bound.
import { readFileSync, writeFileSync, mkdirSync, renameSync } from "node:fs";
import { dirname } from "node:path";

export function fileStore(path) {
  let queue = Promise.resolve();

  const load = () => {
    try {
      const data = JSON.parse(readFileSync(path, "utf8"));
      return { values: data.values ?? {}, revs: data.revs ?? {} };
    } catch {
      return { values: {}, revs: {} };
    }
  };

  const save = (data) => {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(data, null, 2));
    renameSync(tmp, path);
  };

  // One writer at a time in this process; the deployed store uses row revisions
  // instead, and the interface below is what both sides agree on.
  const exclusive = (fn) => {
    const run = queue.then(fn, fn);
    queue = run.then(() => undefined, () => undefined);
    return run;
  };

  return {
    kind: "file",
    async get(key) {
      return load().values[key] ?? null;
    },
    async set(key, value) {
      return exclusive(async () => {
        const data = load();
        data.values[key] = value;
        data.revs[key] = (data.revs[key] ?? 0) + 1;
        save(data);
        return value;
      });
    },
    /**
     * Compare-and-set loop. `mutate` receives the current value (or null) and
     * returns the next value, or undefined to abort without writing.
     */
    async update(key, mutate) {
      return exclusive(async () => {
        for (let attempt = 0; attempt < 20; attempt += 1) {
          const data = load();
          const current = data.values[key] ?? null;
          const next = mutate(current);
          if (next === undefined) return { ok: false, value: current };
          data.values[key] = next;
          data.revs[key] = (data.revs[key] ?? 0) + 1;
          save(data);
          return { ok: true, value: next };
        }
        return { ok: false, value: load().values[key] ?? null };
      });
    },
    async del(key) {
      return exclusive(async () => {
        const data = load();
        delete data.values[key];
        delete data.revs[key];
        save(data);
        return true;
      });
    },
    async create(key, value) {
      return exclusive(async () => {
        const data = load();
        if (data.values[key] !== undefined) return false;
        data.values[key] = value;
        data.revs[key] = 1;
        save(data);
        return true;
      });
    },
    async getSession(id) {
      return load().values[`session:${id}`] ?? null;
    },
    async setSession(id, value) {
      return this.set(`session:${id}`, value);
    },
    async findByTransaction(tx) {
      const { values } = load();
      for (const [key, value] of Object.entries(values)) {
        if (value?.transaction === tx) return { key, value };
      }
      return null;
    },
  };
}
