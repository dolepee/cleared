// File-backed store for the local preview. One JSON document, atomic writes.
import { readFileSync, writeFileSync, mkdirSync, renameSync, existsSync } from "node:fs";
import { dirname } from "node:path";

export function fileStore(path) {
  const load = () => {
    try {
      return JSON.parse(readFileSync(path, "utf8"));
    } catch {
      return { intents: {}, sessions: {} };
    }
  };
  const save = (data) => {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(data, null, 2));
    renameSync(tmp, path);
  };

  return {
    async get(key) {
      return load().intents[key] ?? null;
    },
    async set(key, value) {
      const data = load();
      data.intents[key] = value;
      save(data);
    },
    async getSession(id) {
      return load().sessions[id] ?? null;
    },
    async setSession(id, value) {
      const data = load();
      data.sessions[id] = value;
      save(data);
    },
    async findByTransaction(tx) {
      const data = load();
      for (const [key, value] of Object.entries(data.intents)) {
        if (value?.transaction === tx) return { key, value };
      }
      return null;
    },
  };
}
