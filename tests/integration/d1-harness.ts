import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { QueueMessage } from "@dropstow/contracts";
import type { Env } from "../../apps/worker/src/types.js";

class MockD1PreparedStatement {
  private bindings: SQLInputValue[] = [];

  constructor(
    private readonly db: DatabaseSync,
    private readonly sql: string
  ) {}

  bind(...values: unknown[]): MockD1PreparedStatement {
    this.bindings = values.map((v) => (v === undefined ? null : (v as SQLInputValue)));
    return this;
  }

  async first<T = Record<string, unknown>>(colName?: string): Promise<T | null> {
    const stmt = this.db.prepare(this.sql);
    const row = stmt.get(...this.bindings) as Record<string, unknown> | undefined;
    if (!row) return null;
    if (colName) return (row[colName] as T) ?? null;
    return row as T;
  }

  async all<T = Record<string, unknown>>(): Promise<{ results: T[]; success: true; meta: Record<string, unknown> }> {
    const stmt = this.db.prepare(this.sql);
    const results = stmt.all(...this.bindings) as T[];
    return { results, success: true, meta: {} };
  }

  async run(): Promise<{ success: true; meta: { changes: number; last_row_id: number } }> {
    const stmt = this.db.prepare(this.sql);
    const info = stmt.run(...this.bindings);
    return {
      success: true,
      meta: {
        changes: Number(info.changes),
        last_row_id: Number(info.lastInsertRowid),
      },
    };
  }
}

export class MockD1Database {
  public readonly sqlite: DatabaseSync;

  constructor() {
    this.sqlite = new DatabaseSync(":memory:");
    const m1 = readFileSync(resolve(process.cwd(), "migrations/0001_initial.sql"), "utf8");
    const m2 = readFileSync(resolve(process.cwd(), "migrations/0002_shopify_parity.sql"), "utf8");
    const m3 = readFileSync(resolve(process.cwd(), "migrations/0003_admin_sessions.sql"), "utf8");
    this.sqlite.exec(m1);
    this.sqlite.exec(m2);
    this.sqlite.exec(m3);
  }

  prepare(sql: string): D1PreparedStatement {
    return new MockD1PreparedStatement(this.sqlite, sql) as unknown as D1PreparedStatement;
  }

  async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
    this.sqlite.exec("BEGIN");
    try {
      const results: D1Result<T>[] = [];
      for (const s of statements) {
        const res = await s.run();
        results.push(res as unknown as D1Result<T>);
      }
      this.sqlite.exec("COMMIT");
      return results;
    } catch (err) {
      this.sqlite.exec("ROLLBACK");
      throw err;
    }
  }
}

export function createTestEnv(overrides: Partial<Env> = {}): {
  env: Env;
  db: MockD1Database;
  queuedMessages: QueueMessage[];
} {
  const db = new MockD1Database();
  const queuedMessages: QueueMessage[] = [];

  const env: Env = {
    ENVIRONMENT: "development",
    PUBLIC_BASE_URL: "https://downloads.example.com",
    ADMIN_ORIGIN: "https://admin.dropstow.example",
    DELIVERY_ENABLED: "false",
    DB: db as unknown as D1Database,
    ASSETS: {
      createMultipartUpload: async () => ({ uploadId: "mock-r2-upload" }),
      resumeMultipartUpload: () => ({
        complete: async () => ({ size: 1024 }),
        abort: async () => {},
      }),
    } as unknown as R2Bucket,
    EVENT_QUEUE: {
      send: async (msg: QueueMessage) => {
        queuedMessages.push(msg);
      },
    } as unknown as Queue<QueueMessage>,
    R2_ACCOUNT_ID: "test-account-id",
    R2_BUCKET_NAME: "dropstow-assets-test",
    R2_ACCESS_KEY_ID: "AKIAIOSFODNN7EXAMPLE",
    R2_SECRET_ACCESS_KEY: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
    SHOPIFY_WEBHOOK_SECRET_DEFAULT: "shpss_demo_test_secret",
    SHOPIFY_API_KEY: "shopify_client_123",
    SHOPIFY_API_SECRET: "shopify_secret_456",
    ADMIN_EMAIL: "dev-operator@example.com",
    ADMIN_PASSWORD: "super-secret-operator-password",
    ADMIN_SESSION_SECRET: "test-admin-session-secret-32-bytes",
    OTP_PEPPER: "test-otp-pepper",
    TOKEN_ENCRYPTION_KEY: "test-token-encryption-key-32-bytes",
    ...overrides,
  };

  return { env, db, queuedMessages };
}
