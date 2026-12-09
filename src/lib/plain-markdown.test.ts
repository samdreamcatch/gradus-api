import { describe, expect, it } from "bun:test";
import { plainMarkdown } from "./plain-markdown";

describe("plainMarkdown", () => {
  it("drops the formatting and joins the lines", () => {
    expect(plainMarkdown("## Week 1\n\n- **Squats** 3x10\n1. Plank\nKeep it _easy_.")).toBe(
      "Week 1 Squats 3x10 Plank Keep it easy.",
    );
  });
  it("leaves images out", () => {
    expect(plainMarkdown("Squats\n![](https://x.test/a.jpg)\nPlank")).toBe("Squats Plank");
  });
  it("leaves plain text as it was", () => {
    expect(plainMarkdown("Practice twice this week.")).toBe("Practice twice this week.");
  });
});
