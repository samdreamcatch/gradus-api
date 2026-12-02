import { describe, expect, it } from "bun:test";
import * as React from "react";
import { render } from "@react-email/components";
import { ClubRemovalEmail } from "./club-removal";

const html = (
  variant: "web" | "app" | "apple" | "google_play",
  storesSelling?: { apple: boolean; play: boolean },
) =>
  render(
    React.createElement(ClubRemovalEmail, {
      firstName: "Tami",
      orgName: "Test Club",
      freeUntil: variant === "apple" || variant === "google_play" ? "" : "March 1",
      variant,
      storesSelling,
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

  it("app, while both apps sell: names Android too; Android alone: Google Play", async () => {
    const both = await html("app", { apple: true, play: true });
    expect(both).toContain("iPhone app");
    expect(both).toContain("Google Play");
    expect(both).toContain("apps.apple.com");
    const android = await html("app", { apple: false, play: true });
    expect(android).toContain("Android app");
    expect(android).toContain("play.google.com/store/apps/details?id=training.gradus.app");
    expect(android).not.toContain("apps.apple.com");
    expect(android).not.toContain("WELCOME_BACK");
  });

  it("google_play: the Google Play plan carries on; no free days and nothing to buy", async () => {
    const t = await html("google_play");
    expect(t).toContain("billed through Google Play carries on");
    expect(t).toContain("Play Store app");
    expect(t).not.toContain("stays free until");
    expect(t).not.toContain("coach/paywall");
    expect(t).not.toContain("apps.apple.com");
    expect(t).not.toContain("play.google.com");
  });

  it("apple: the Apple plan carries on; no free days and nothing to buy", async () => {
    const t = await html("apple");
    expect(t).toContain("billed through Apple carries on");
    expect(t).not.toContain("stays free until");
    expect(t).not.toContain("coach/paywall");
    expect(t).not.toContain("apps.apple.com");
  });
});
