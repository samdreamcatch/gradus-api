import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";

/**
 * Email confirmation is on (security re-check 2026-11-21, finding 2). The
 * demo coach, parent and athlete must still sign in straight away, so Admin →
 * Demo accounts creates all three already confirmed. A source check, because
 * the server function needs a live admin client to run.
 */
describe("demo accounts are created confirmed", () => {
  const source = readFileSync("src/lib/admin-demo-accounts.functions.ts", "utf8");
  const calls = source.split(/\.auth\.admin\.createUser\(\{/).slice(1);

  it("creates exactly the coach, the parent and the athlete", () => {
    expect(calls).toHaveLength(3);
  });

  it("marks every one email_confirm: true", () => {
    for (const call of calls) {
      const args = call.slice(0, call.indexOf("});"));
      expect(args).toMatch(/\bemail_confirm:\s*true\b/);
    }
  });
});
