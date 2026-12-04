/// <reference types="vite/client" />

import { describe, expect, it } from "vitest";
import { convexTest } from "convex-test";
import type { BetterAuthOptions } from "better-auth";
import { api } from "../component/_generated/api.js";
import schema from "../component/schema.js";
import { createClient } from "./index.js";
import type { DataModel } from "../component/_generated/dataModel.js";

const setup = () => {
  const t = convexTest(schema, import.meta.glob("../component/**/*.*s"));
  const ctx = {
    runQuery: t.query.bind(t),
    runMutation: t.mutation.bind(t),
  } as any;
  const adapter = createClient<DataModel>({ adapter: api.adapter } as any, {
    verbose: false,
  }).adapter(ctx)({} as BetterAuthOptions);
  return { t, adapter };
};

const createVerification = (adapter: ReturnType<typeof setup>["adapter"]) =>
  adapter.create<Record<string, unknown>, { id: string }>({
    model: "verification",
    data: {
      identifier: "magic-link-token",
      value: "user@example.com",
      expiresAt: new Date(Date.now() + 60_000),
    },
  });

describe("consumeOne", () => {
  it("deletes the row and returns it in Better Auth shape", async () => {
    const { adapter } = setup();
    const created = await createVerification(adapter);

    const consumed = await adapter.consumeOne<{
      id: string;
      identifier: string;
      value: string;
    }>({
      model: "verification",
      where: [{ field: "identifier", value: "magic-link-token" }],
    });

    expect(consumed?.id).toBe(created.id);
    expect(consumed?.value).toBe("user@example.com");
    expect(consumed).not.toHaveProperty("_id");
    expect(
      await adapter.findOne({
        model: "verification",
        where: [{ field: "id", value: created.id }],
      })
    ).toBeNull();
  });

  it("returns null when the row is already gone", async () => {
    const { adapter } = setup();
    await createVerification(adapter);
    const where = [{ field: "identifier", value: "magic-link-token" }];

    expect(
      await adapter.consumeOne({ model: "verification", where })
    ).not.toBeNull();
    expect(
      await adapter.consumeOne({ model: "verification", where })
    ).toBeNull();
  });

  it("gives the row to only one of two calls at the same time", async () => {
    const { adapter } = setup();
    await createVerification(adapter);
    const where = [{ field: "identifier", value: "magic-link-token" }];

    const results = await Promise.all([
      adapter.consumeOne({ model: "verification", where }),
      adapter.consumeOne({ model: "verification", where }),
    ]);

    expect(results.filter((result) => result !== null)).toHaveLength(1);
  });

  it("works inside a transaction", async () => {
    const { adapter } = setup();
    const created = await createVerification(adapter);

    const consumed = await adapter.transaction((trx) =>
      trx.consumeOne<{ id: string }>({
        model: "verification",
        where: [{ field: "identifier", value: "magic-link-token" }],
      })
    );

    expect(consumed?.id).toBe(created.id);
  });
});

// Better Auth 1.7.27 uses up a verification value in two steps: it deletes
// the older rows of the identifier, then calls consumeOne on the newest. It
// also reserves a row under an id that it chooses.
describe("the verification queries of Better Auth 1.7.27", () => {
  const identifier = "one-time-token:abc";
  const make = (
    adapter: ReturnType<typeof setup>["adapter"],
    createdAt: number,
    extra: Record<string, unknown> = {},
    forceAllowId = false
  ) =>
    adapter.create<Record<string, unknown>, { id: string; createdAt: Date }>({
      model: "verification",
      data: {
        identifier,
        value: "session-token",
        expiresAt: new Date(Date.now() + 60_000),
        createdAt: new Date(createdAt),
        updatedAt: new Date(createdAt),
        ...extra,
      },
      forceAllowId,
    });

  it("deletes the older rows of an identifier and keeps the newest", async () => {
    const { adapter } = setup();
    await make(adapter, 1_000);
    await make(adapter, 2_000);
    const latest = await make(adapter, 3_000);

    await adapter.deleteMany({
      model: "verification",
      where: [
        { field: "identifier", value: identifier },
        { field: "id", operator: "ne", value: latest.id },
        { field: "createdAt", operator: "lte", value: latest.createdAt },
      ],
    });

    const left = await adapter.findMany<{ id: string }>({
      model: "verification",
      where: [{ field: "identifier", value: identifier }],
    });
    expect(left.map((row) => row.id)).toEqual([latest.id]);
  });

  it("keeps a row that is newer than the bound on createdAt", async () => {
    const { adapter } = setup();
    const first = await make(adapter, 1_000);
    const newer = await make(adapter, 5_000);

    await adapter.deleteMany({
      model: "verification",
      where: [
        { field: "identifier", value: identifier },
        { field: "createdAt", operator: "lte", value: first.createdAt },
      ],
    });

    const left = await adapter.findMany<{ id: string }>({
      model: "verification",
      where: [{ field: "identifier", value: identifier }],
    });
    expect(left.map((row) => row.id)).toEqual([newer.id]);
  });

  it("makes a reserved row without the id that Better Auth chose", async () => {
    const { adapter } = setup();
    const reserved = await make(
      adapter,
      1_000,
      { id: "an-id-from-a-hash" },
      true
    );

    expect(reserved.id).not.toBe("an-id-from-a-hash");
    const found = await adapter.findOne<{ id: string }>({
      model: "verification",
      where: [{ field: "identifier", value: identifier }],
    });
    expect(found?.id).toBe(reserved.id);
  });
});
