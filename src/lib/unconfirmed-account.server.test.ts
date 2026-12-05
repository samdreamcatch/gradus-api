import { describe, expect, it } from "bun:test";
import { findAuthUserByEmail, releaseUnconfirmedEmail } from "./unconfirmed-account.server";
import { findOrCreateIdentityUser, signUpWithPassword } from "./api/auth-broker";

const ENV = {
  SUPABASE_URL: "https://example.supabase.co",
  SUPABASE_SERVICE_ROLE_KEY: "service",
} as unknown as NodeJS.ProcessEnv;

type U = {
  id: string;
  email: string;
  email_confirmed_at?: string | null;
  invited_at?: string | null;
};

/** Admin user search: substring match, like the backend's `filter`. */
function searchFetch(users: U[], seen: string[] = []) {
  return (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    seen.push(url.pathname);
    const q = (url.searchParams.get("filter") ?? "").toLowerCase();
    const hits = users.filter((u) => u.email.toLowerCase().includes(q));
    return new Response(JSON.stringify({ users: hits }), { status: 200 });
  }) as unknown as typeof fetch;
}

const NO_FUNCTION = { data: null, error: { code: "PGRST202", message: "not found" } };

/**
 * Store tables "not created yet" (release skips them); records auth deletes.
 * `rpc` answers the exact lookup; by default the migration isn't applied yet.
 */
function fakeAdmin(
  rpc: (name: string, args: unknown) => unknown = () => NO_FUNCTION,
  current: (id: string) => Partial<U> | null = () => ({ email_confirmed_at: null }),
) {
  const deleted: string[] = [];
  const missing = { data: null, error: { code: "PGRST205", message: "missing" } };
  const chain: Record<string, unknown> = {};
  Object.assign(chain, {
    select: () => chain,
    update: () => chain,
    delete: () => chain,
    eq: () => chain,
    then: (resolve: (v: unknown) => unknown) => Promise.resolve(missing).then(resolve),
  });
  const admin = {
    from: () => chain,
    rpc: async (name: string, args: unknown) => rpc(name, args),
    auth: {
      admin: {
        getUserById: async (id: string) => {
          const u = current(id);
          return u
            ? { data: { user: { id, ...u } }, error: null }
            : { data: { user: null }, error: { message: "User not found" } };
        },
        deleteUser: async (id: string) => {
          deleted.push(id);
          return { error: null };
        },
      },
    },
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { admin: admin as any, deleted };
}

describe("findAuthUserByEmail", () => {
  it("matches the exact address, not a longer one that contains it", async () => {
    const users = [
      { id: "long", email: "xam@example.com" },
      { id: "exact", email: "Am@Example.com" },
    ];
    const hit = await findAuthUserByEmail("am@example.com", {
      fetchImpl: searchFetch(users),
      env: ENV,
    });
    expect(hit?.id).toBe("exact");
    expect(
      await findAuthUserByEmail("nobody@example.com", { fetchImpl: searchFetch(users), env: ENV }),
    ).toBeNull();
  });
});

describe("releaseUnconfirmedEmail", () => {
  it("removes an unconfirmed account holding the email", async () => {
    const { admin, deleted } = fakeAdmin();
    const removed = await releaseUnconfirmedEmail(admin, "victim@example.com", {
      fetchImpl: searchFetch([{ id: "squatter", email: "victim@example.com" }]),
      env: ENV,
    });
    expect(removed).toBe(true);
    expect(deleted).toEqual(["squatter"]);
  });

  it("never touches a confirmed account", async () => {
    const { admin, deleted } = fakeAdmin();
    const removed = await releaseUnconfirmedEmail(admin, "owner@example.com", {
      fetchImpl: searchFetch([
        { id: "owner", email: "owner@example.com", email_confirmed_at: "2026-01-01T00:00:00Z" },
      ]),
      env: ENV,
    });
    expect(removed).toBe(false);
    expect(deleted).toEqual([]);
  });
});

describe("releaseUnconfirmedEmail: invited accounts and the exact lookup", () => {
  it("never removes an invited club admin (their seat cascades with the account)", async () => {
    const { admin, deleted } = fakeAdmin();
    const removed = await releaseUnconfirmedEmail(admin, "owner@club.org", {
      fetchImpl: searchFetch([
        { id: "invitee", email: "owner@club.org", invited_at: "2026-12-01T00:00:00Z" },
      ]),
      env: ENV,
    });
    expect(removed).toBe(false);
    expect(deleted).toEqual([]);
  });

  it("uses the exact-match function once it exists, without the search", async () => {
    const calls: unknown[] = [];
    const { admin, deleted } = fakeAdmin((name, args) => {
      calls.push([name, args]);
      if (name === "delete_unconfirmed_auth_user") return { data: true, error: null };
      return {
        data: [{ id: "squatter", email_confirmed_at: null, invited_at: null }],
        error: null,
      };
    });
    const seen: string[] = [];
    const removed = await releaseUnconfirmedEmail(admin, " Victim@Example.com ", {
      fetchImpl: searchFetch([], seen),
      env: ENV,
    });
    expect(removed).toBe(true);
    // The guarded database delete removed it, not the admin API.
    expect(deleted).toEqual([]);
    expect(calls).toEqual([
      ["find_auth_user_for_signup", { _email: "victim@example.com" }],
      ["delete_unconfirmed_auth_user", { _id: "squatter" }],
    ]);
    expect(seen).toEqual([]);
  });

  it("the exact-match function honours invited_at too", async () => {
    const { admin, deleted } = fakeAdmin(() => ({
      data: [{ id: "invitee", email_confirmed_at: null, invited_at: "2026-12-01T00:00:00Z" }],
      error: null,
    }));
    expect(await releaseUnconfirmedEmail(admin, "owner@club.org", { env: ENV })).toBe(false);
    expect(deleted).toEqual([]);
  });

  it("a real lookup error throws rather than falling back", async () => {
    const { admin } = fakeAdmin(() => ({
      data: null,
      error: { code: "57014", message: "timeout" },
    }));
    await expect(releaseUnconfirmedEmail(admin, "a@example.com", { env: ENV })).rejects.toThrow(
      /lookup failed/,
    );
  });
});

describe("releaseUnconfirmedEmail: the owner confirms while it runs", () => {
  it("the guarded delete keeps an account confirmed after the lookup", async () => {
    const { admin, deleted } = fakeAdmin((name) =>
      name === "delete_unconfirmed_auth_user"
        ? { data: false, error: null }
        : { data: [{ id: "owner", email_confirmed_at: null, invited_at: null }], error: null },
    );
    expect(await releaseUnconfirmedEmail(admin, "owner@example.com", { env: ENV })).toBe(false);
    expect(deleted).toEqual([]);
  });

  it("before the migration, a re-read right before the delete keeps it", async () => {
    const { admin, deleted } = fakeAdmin(undefined, () => ({
      email_confirmed_at: "2026-12-05T10:00:00Z",
    }));
    const removed = await releaseUnconfirmedEmail(admin, "owner@example.com", {
      fetchImpl: searchFetch([{ id: "owner", email: "owner@example.com" }]),
      env: ENV,
    });
    expect(removed).toBe(false);
    expect(deleted).toEqual([]);
  });

  it("an account already removed by another sign-up is not an error", async () => {
    const { admin, deleted } = fakeAdmin(undefined, () => null);
    const removed = await releaseUnconfirmedEmail(admin, "a@example.com", {
      fetchImpl: searchFetch([{ id: "gone", email: "a@example.com" }]),
      env: ENV,
    });
    expect(removed).toBe(false);
    expect(deleted).toEqual([]);
  });

  it("a real delete error throws rather than falling back", async () => {
    const { admin } = fakeAdmin((name) =>
      name === "delete_unconfirmed_auth_user"
        ? { data: null, error: { code: "57014", message: "timeout" } }
        : { data: [{ id: "x", email_confirmed_at: null, invited_at: null }], error: null },
    );
    await expect(releaseUnconfirmedEmail(admin, "a@example.com", { env: ENV })).rejects.toThrow(
      /delete failed/,
    );
  });
});

describe("the broker releases a squatted email first", () => {
  it("password sign-up releases before creating the account", async () => {
    const order: string[] = [];
    const fetchImpl = (async () => {
      order.push("signup");
      return new Response(JSON.stringify({ id: "new" }), { status: 200 });
    }) as unknown as typeof fetch;
    process.env.SUPABASE_URL = "https://example.supabase.co";
    process.env.SUPABASE_PUBLISHABLE_KEY = "pub";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "service";
    const out = await signUpWithPassword(
      { email: "Victim@Example.com", password: "a-good-password" },
      {
        fetchImpl,
        redirectTo: "https://gradus.training/signup/coach",
        releaseUnconfirmed: async (email) => void order.push(`release:${email}`),
      },
    );
    expect(out).toEqual({ confirmationRequired: true });
    expect(order).toEqual(["release:victim@example.com", "signup"]);
  });

  it("a failed release never blocks the sign-up", async () => {
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ id: "new" }), { status: 200 })) as unknown as typeof fetch;
    const out = await signUpWithPassword(
      { email: "a@example.com", password: "a-good-password" },
      {
        fetchImpl,
        redirectTo: "https://gradus.training/signup/coach",
        releaseUnconfirmed: async () => {
          throw new Error("search down");
        },
      },
    );
    expect(out.confirmationRequired).toBe(true);
  });

  it("an Apple/Google first sign-in releases before creating the user", async () => {
    const order: string[] = [];
    const table = {
      select: () => table,
      eq: () => table,
      maybeSingle: async () => ({ data: null, error: null }),
      insert: async () => ({ error: null }),
    };
    const admin = {
      from: () => table,
      rpc: async () => ({ data: null, error: null }),
      auth: {
        admin: {
          createUser: async () => {
            order.push("create");
            return { data: { user: { id: "u-new" } }, error: null };
          },
        },
      },
    };
    const out = await findOrCreateIdentityUser(
      admin as never,
      {
        provider: "apple",
        providerSub: "sub-1",
        email: "owner@example.com",
        emailVerified: true,
      } as never,
      { releaseUnconfirmed: async (email) => void order.push(`release:${email}`) },
    );
    expect(out).toMatchObject({ userId: "u-new", isNewUser: true });
    expect(order).toEqual(["release:owner@example.com", "create"]);
  });
});
