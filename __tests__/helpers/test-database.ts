import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { Client } from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/app/generated/prisma/client";

/** A schema of its own in the test database, with every migration applied. */
export async function openTestDatabase(url: string, prefix: string) {
  const schema = `${prefix}_${randomUUID().replaceAll("-", "")}`;
  const sql = new Client({ connectionString: url });
  await sql.connect();
  await sql.query(`CREATE SCHEMA "${schema}"`);
  await sql.query(`SET search_path TO "${schema}"`);
  const root = path.join(process.cwd(), "prisma", "migrations");
  const folders = readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  for (const folder of folders)
    await sql.query(readFileSync(path.join(root, folder, "migration.sql"), "utf8"));
  const db = new PrismaClient({
    adapter: new PrismaPg(
      // A simulated process stop never gives its connection back to the pool.
      { connectionString: url, options: `-c search_path=${schema}`, max: 100 },
      { schema }
    ),
  });
  return {
    db,
    async close() {
      await db.$disconnect();
      await sql.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await sql.end();
    },
  };
}
