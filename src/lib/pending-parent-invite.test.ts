import { beforeEach, describe, expect, it } from "bun:test";
import {
  clearPendingParentInvite,
  readPendingParentInvite,
  savePendingParentInvite,
} from "./pending-parent-invite";

function memoryStorage(): Storage {
  const m = new Map<string, string>();
  return {
    get length() {
      return m.size;
    },
    clear: () => m.clear(),
    getItem: (k) => m.get(k) ?? null,
    key: (i) => [...m.keys()][i] ?? null,
    removeItem: (k) => void m.delete(k),
    setItem: (k, v) => void m.set(k, String(v)),
  };
}

const NOW = Date.parse("2026-12-05T12:00:00Z");
const DAY = 24 * 60 * 60 * 1000;

describe("pending parent invite", () => {
  beforeEach(() => {
    (globalThis as { localStorage?: Storage }).localStorage = memoryStorage();
    (globalThis as { sessionStorage?: Storage }).sessionStorage = memoryStorage();
  });

  const newTab = () => {
    (globalThis as { sessionStorage?: Storage }).sessionStorage = memoryStorage();
  };

  it("email sign-up: survives into a new tab, for the same email only", () => {
    savePendingParentInvite("ABCD2345", "Parent@Example.com", NOW);
    newTab();
    expect(readPendingParentInvite("parent@example.com", NOW + DAY)).toBe("ABCD2345");
    // Someone else on the same computer never gets it.
    expect(readPendingParentInvite("someone@else.com", NOW + DAY)).toBeNull();
    expect(readPendingParentInvite(null, NOW + DAY)).toBeNull();
  });

  it("lapses after three days, and ignores malformed codes and data", () => {
    savePendingParentInvite("ABCD2345", "p@example.com", NOW);
    newTab();
    expect(readPendingParentInvite("p@example.com", NOW + 3 * DAY + 1)).toBeNull();
    savePendingParentInvite("bad", "p@example.com", NOW);
    expect(readPendingParentInvite("p@example.com", NOW)).toBeNull();
    localStorage.setItem("gradus.pendingParentCoachCode", "not json");
    expect(readPendingParentInvite("p@example.com", NOW)).toBeNull();
  });

  it("Google sign-up (no email yet): kept for this tab only, for an hour", () => {
    savePendingParentInvite("WXYZ2345", null, NOW);
    expect(readPendingParentInvite(null, NOW + 59 * 60 * 1000)).toBe("WXYZ2345");
    expect(readPendingParentInvite(null, NOW + 61 * 60 * 1000)).toBeNull();
    sessionStorage.setItem("gradus.pendingParentCoachCode", "WXYZ2345");
    expect(readPendingParentInvite(null, NOW)).toBeNull();
    savePendingParentInvite("WXYZ2345", null, NOW);
    newTab();
    expect(readPendingParentInvite("p@example.com", NOW)).toBeNull();
  });

  it("a new save replaces an earlier one, and clear removes both", () => {
    savePendingParentInvite("ABCD2345", "a@example.com", NOW);
    savePendingParentInvite("WXYZ2345", null, NOW);
    newTab();
    expect(readPendingParentInvite("a@example.com", NOW)).toBeNull();
    savePendingParentInvite("ABCD2345", "a@example.com", NOW);
    clearPendingParentInvite();
    expect(readPendingParentInvite("a@example.com", NOW)).toBeNull();
  });

  it("does not throw when storage is unavailable", () => {
    (globalThis as { localStorage?: unknown }).localStorage = undefined;
    (globalThis as { sessionStorage?: unknown }).sessionStorage = undefined;
    expect(() => savePendingParentInvite("ABCD2345", "a@example.com", NOW)).not.toThrow();
    expect(readPendingParentInvite("a@example.com", NOW)).toBeNull();
    expect(() => clearPendingParentInvite()).not.toThrow();
  });
});
