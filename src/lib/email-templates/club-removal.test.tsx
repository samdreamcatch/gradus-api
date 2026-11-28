import { describe, expect, it } from "bun:test";
import * as React from "react";
import { render } from "@react-email/components";
import { ClubRemovalEmail } from "./club-removal";

const html = (variant: "web" | "app" | "apple") =>
  render(
    React.createElement(ClubRemovalEmail, {
      firstName: "Tami",
      orgName: "Test Club",
      freeUntil: variant === "apple" ? "" : "March 1",
      variant,
    }),
    { plainText: true },
  );

describe("club-removal email versions", () => {
  it("web: free window, the WELCOME_BACK discount, and the web paywall", async () => {
    const t = await html("web");
    expect(t).toContain("March 1");
    expect(t).toContain("WELCOME_BACK");
    expect(t).toContain("gradus.training/coach/paywall");
  });

  it("app: free window, then the iPhone app; no web discount or paywall", async () => {
    const t = await html("app");
    expect(t).toContain("March 1");
    expect(t).toContain("iPhone app");
    expect(t).toContain("apps.apple.com");
    expect(t).not.toContain("WELCOME_BACK");
    expect(t).not.toContain("coach/paywall");
  });

  it("apple: the Apple plan carries on; no free days and nothing to buy", async () => {
    const t = await html("apple");
    expect(t).toContain("billed through Apple carries on");
    expect(t).not.toContain("stays free until");
    expect(t).not.toContain("coach/paywall");
    expect(t).not.toContain("apps.apple.com");
  });
});
