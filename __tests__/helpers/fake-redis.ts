/** The few Redis commands the comment sweep uses, in memory. */
export function fakeRedis() {
  const hashes = new Map<string, Record<string, string>>();
  const counters = new Map<string, number>();
  return {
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
    incr: async (key: string) => {
      counters.set(key, (counters.get(key) ?? 0) + 1);
      return counters.get(key)!;
    },
    expire: async () => 1,
    clear: () => {
      hashes.clear();
      counters.clear();
    },
  };
}
