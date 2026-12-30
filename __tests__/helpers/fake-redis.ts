/** The few Redis commands the comment sweep and webhooks use, in memory. */
export function fakeRedis() {
  const hashes = new Map<string, Record<string, string>>();
  const counters = new Map<string, number>();
  const values = new Map<string, string>();
  return {
    get: async (key: string) => values.get(key) ?? null,
    /** `SET key value EX seconds [NX]`; nothing expires here. */
    set: async (key: string, value: string, ...options: unknown[]) => {
      if (options.includes("NX") && values.has(key)) return null;
      values.set(key, value);
      return "OK";
    },
    del: async (key: string) => {
      values.delete(key);
      hashes.delete(key);
      return 1;
    },
    hgetall: async (key: string) => ({ ...hashes.get(key) }),
    hset: async (key: string, field: string, value: string) => {
      hashes.set(key, { ...hashes.get(key), [field]: value });
      return 1;
    },
    hdel: async (key: string, ...fields: string[]) => {
      const hash = hashes.get(key) ?? {};
      for (const field of fields) delete hash[field];
      return fields.length;
    },
    /** Only the script in rate-window.ts: add to every counter, or to none. */
    eval: async (_script: string, n: number, ...args: (string | number)[]) => {
      const keys = args.slice(0, n).map(String);
      const add = args.slice(n, 2 * n).map(Number);
      const most = args.slice(2 * n).map(Number);
      const total = keys.map((key, i) => (counters.get(key) ?? 0) + add[i]);
      if (total.some((value, i) => value > most[i])) return 0;
      keys.forEach((key, i) => counters.set(key, total[i]));
      return 1;
    },
    expire: async () => 1,
    clear: () => {
      hashes.clear();
      counters.clear();
      values.clear();
    },
  };
}
