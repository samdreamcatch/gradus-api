import { describe, expect, it } from "bun:test";
import { ApiError } from "./api/errors";
import { askParentRoute, askParentToBuy } from "./marketplace-ask-parent.server";

/* eslint-disable @typescript-eslint/no-explicit-any */

const PLAN_ID = "11111111-1111-4111-8111-111111111111";

/** A service-role stand-in: one row (or list) per table, and the inbox RPCs it was asked for. */
function fakeAdmin(tables: Record<string, unknown>) {
  const rpcs: { fn: string; args: any }[] = [];
  const from = (table: string) => {
    const q: any = {};
    for (const m of ["select", "eq", "in", "is", "or", "order", "limit", "gte", "lte", "delete"]) {
      q[m] = () => q;
    }
    const value = tables[table];
    const single = {
      data: Array.isArray(value) ? (value[0] ?? null) : (value ?? null),
      error: null,
    };
    q.maybeSingle = async () => single;
    q.single = async () => single;
    q.then = (resolve: (v: unknown) => void) =>
      resolve({ data: Array.isArray(value) ? value : value ? [value] : [], error: null });
    return q;
  };
  const admin = {
    from,
    rpc: async (fn: string, args: any) => {
      rpcs.push({ fn, args });
      return { data: null, error: null };
    },
  } as any;
  return { admin, rpcs };
}

const listedPlan = {
  id: PLAN_ID,
  title: "Golf Plan",
  status: "active",
  coach: {
    id: "coach-1",
    first_name: "Tami",
    last_name: "Taylor",
    subscription_tier: "coach_pro",
    organization_id: null,
  },
};

async function caught(run: () => Promise<unknown>): Promise<ApiError | null> {
  try {
    await run();
    return null;
  } catch (e) {
    return e instanceof ApiError ? e : null;
  }
}

describe("askParentToBuy", () => {
  it("tells the parent in the inbox, opening the plan on its coach's page", async () => {
    const { admin, rpcs } = fakeAdmin({
      athletes: { id: "ath-1", first_name: "Sam", parent_id: "par-1", user_id: "user-kid" },
      plans: listedPlan,
      parent_profiles: { user_id: "user-parent" },
    });
    const out = await askParentToBuy({ userId: "user-kid", admin }, PLAN_ID, { config: null });
    expect(out).toEqual({ ok: true, notified: 1 });
    const record = rpcs.find((r) => r.fn === "record_notifications");
    expect(record?.args.p_user_ids).toEqual(["user-parent"]);
    expect(record?.args.p_type).toBe("marketplace_ask_parent");
    expect(record?.args.p_route).toBe(`marketplace/coaches/coach-1/plans/${PLAN_ID}`);
    expect(record?.args.p_title).toBe("Sam wants a plan");
    expect(record?.args.p_body).toContain('"Golf Plan" from Coach Tami Taylor');
    expect(record?.args.p_athlete_id).toBe("ath-1");
  });

  it("an athlete with no parent linked gets 422 no_parent", async () => {
    const { admin } = fakeAdmin({
      athletes: { id: "ath-1", first_name: "Sam", parent_id: null },
      plans: listedPlan,
    });
    const err = await caught(() =>
      askParentToBuy({ userId: "u", admin }, PLAN_ID, { config: null }),
    );
    expect(err?.status).toBe(422);
    expect(err?.code).toBe("no_parent");
  });

  it("someone who isn't an athlete is refused", async () => {
    const { admin } = fakeAdmin({ plans: listedPlan });
    const err = await caught(() =>
      askParentToBuy({ userId: "u", admin }, PLAN_ID, { config: null }),
    );
    expect(err?.status).toBe(403);
  });

  it("a plan that isn't listed is not found", async () => {
    const { admin } = fakeAdmin({
      athletes: { id: "ath-1", first_name: "Sam", parent_id: "par-1" },
      plans: { ...listedPlan, status: "draft" },
    });
    const err = await caught(() =>
      askParentToBuy({ userId: "u", admin }, PLAN_ID, { config: null }),
    );
    expect(err?.status).toBe(404);
  });

  it("builds the route the app opens", () => {
    expect(askParentRoute("c", "p")).toBe("marketplace/coaches/c/plans/p");
  });
});
