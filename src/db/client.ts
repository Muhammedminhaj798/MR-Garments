import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";

import { config } from "../config";
import * as schema from "./schema";

export type Database = ReturnType<typeof createDatabase>["db"];

export function createDatabase(connectionString: string, settings: pg.PoolConfig = {}) {
  const pool = new pg.Pool({ connectionString, max: 10, ...settings });
  // Neon closes idle connections when its compute scales to zero. Without a listener that error would stop the API;
  // the pool opens a new connection on the next query. pg error messages never contain the password.
  pool.on("error", (error) => console.error(`Database connection closed: ${error.message}`));
  return { pool, db: drizzle(pool, { schema }) };
}

let shared: ReturnType<typeof createDatabase> | undefined;

/**
 * The process-wide pool for this worktree's database (DATABASE_URL), used by the server only. Each new connection to
 * Neon costs several round trips (TCP, TLS, startup, SCRAM), so idle connections stay open for 2 minutes instead of
 * pg-pool's 10 seconds: long enough for the pauses between clicks, short enough that the pool is empty well before
 * Neon's 5-minute scale-to-zero. TCP keep-alive probes keep them from being dropped silently while idle. Up to 20 connections,
 * because read-only requests run their independent queries together. Scripts and tests keep the defaults
 * (createDatabase), so they exit as soon as their work is done.
 */
export function database() {
  shared ??= createDatabase(config().DATABASE_URL, { max: 20, idleTimeoutMillis: 120_000, keepAlive: true, keepAliveInitialDelayMillis: 60_000 });
  return shared;
}

/** The database name from a connection string, used by the safety checks in reset and seed. */
export function databaseName(connectionString: string) {
  return new URL(connectionString).pathname.replace(/^\//, "");
}

/** The reason a query failed: Drizzle wraps the pg error (refused, wrong password, ...) as its cause. */
export function databaseError(error: unknown) {
  if (!(error instanceof Error)) return String(error);
  return error.cause instanceof Error ? error.cause.message : error.message;
}

/** Where a connection string points, for confirmations: database, host and role. Never the password. */
export function describeTarget(connectionString: string) {
  const url = new URL(connectionString);
  return `database "${databaseName(connectionString)}" on ${url.hostname} as ${decodeURIComponent(url.username)}`;
}
