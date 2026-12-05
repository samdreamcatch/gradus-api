import { describe, expect, it } from "bun:test";
import {
  authConfirmUrl,
  isAuthConfirmType,
  noRoleContinuePath,
  safeNextPath,
  signupConfirmUrl,
} from "./auth-confirm-link";

const SITE = "https://gradus.training";
const verify = (params: string) =>
  `https://sdqfaqxmdmujxqhwlqdi.supabase.co/auth/v1/verify?${params}`;

describe("authConfirmUrl", () => {
  it("turns a reset link into gradus.training/auth/confirm with the same code", () => {
    expect(
      authConfirmUrl(
        verify(
          "redirect_to=https%3A%2F%2Fgradus.training%2Freset-password&token=5a1ee81f874196b9&type=recovery",
        ),
        SITE,
      ),
    ).toBe("https://gradus.training/auth/confirm?token_hash=5a1ee81f874196b9&type=recovery");
  });

  it("does the same for an email change", () => {
    expect(authConfirmUrl(verify("token=abc&type=email_change"), SITE)).toBe(
      "https://gradus.training/auth/confirm?token_hash=abc&type=email_change",
    );
  });

  it("leaves anything it doesn't recognize alone, so the email keeps a working link", () => {
    for (const url of [
      verify("token=abc&type=signup"),
      verify("type=recovery"),
      "https://sdqfaqxmdmujxqhwlqdi.supabase.co/auth/v1/other?token=abc&type=recovery",
      "not a url",
    ]) {
      expect(authConfirmUrl(url, SITE)).toBe(url);
    }
    expect(authConfirmUrl(undefined, SITE)).toBeUndefined();
  });
});

describe("isAuthConfirmType", () => {
  it("knows only reset and email change", () => {
    expect(isAuthConfirmType("recovery")).toBe(true);
    expect(isAuthConfirmType("email_change")).toBe(true);
    expect(isAuthConfirmType("signup")).toBe(false);
    expect(isAuthConfirmType(null)).toBe(false);
  });
});

describe("signupConfirmUrl", () => {
  it("turns a signup link into gradus.training/auth/email-confirmed with the same code", () => {
    expect(
      signupConfirmUrl(
        verify(
          "token=abc123&type=signup&redirect_to=https%3A%2F%2Fgradus.training%2Fsignup%2Fcoach",
        ),
        SITE,
      ),
    ).toBe("https://gradus.training/auth/email-confirmed?token_hash=abc123&next=%2Fsignup%2Fcoach");
  });

  it("leaves other link types and unknown shapes alone", () => {
    for (const url of [
      verify("token=abc&type=recovery"),
      verify("token=abc&type=email_change"),
      verify("type=signup"),
      "https://sdqfaqxmdmujxqhwlqdi.supabase.co/auth/v1/other?token=abc&type=signup",
      "not a url",
    ]) {
      expect(signupConfirmUrl(url, SITE)).toBe(url);
    }
    expect(signupConfirmUrl(undefined, SITE)).toBeUndefined();
  });
});

describe("signupConfirmUrl next", () => {
  it("drops a redirect to another site and keeps none when absent", () => {
    expect(
      signupConfirmUrl(
        verify("token=t&type=signup&redirect_to=https%3A%2F%2Fevil.example%2Fx"),
        SITE,
      ),
    ).toBe("https://gradus.training/auth/email-confirmed?token_hash=t");
    expect(signupConfirmUrl(verify("token=t&type=signup"), SITE)).toBe(
      "https://gradus.training/auth/email-confirmed?token_hash=t",
    );
  });

  it("safeNextPath accepts same-site paths only", () => {
    expect(safeNextPath("/signup/parent/athletes?code=AB12")).toBe(
      "/signup/parent/athletes?code=AB12",
    );
    for (const bad of ["//evil.example", "https://evil.example", "evil", "", null, "/\\\\evil"]) {
      expect(safeNextPath(bad)).toBeNull();
    }
  });
});

describe("noRoleContinuePath", () => {
  it("sends someone with no role back to their sign-up step, invite code and all", () => {
    expect(noRoleContinuePath("/signup/parent/athletes?code=ABCD2345")).toBe(
      "/signup/parent/athletes?code=ABCD2345",
    );
    expect(noRoleContinuePath("/signup/coach?invite=X")).toBe("/signup/coach?invite=X");
    expect(noRoleContinuePath("/athlete/onboarding")).toBe("/athlete/onboarding");
  });

  it("ignores anything else, and unsafe paths", () => {
    expect(noRoleContinuePath("/coach/roster")).toBeNull();
    expect(noRoleContinuePath("/athlete/onboardingx")).toBeNull();
    expect(noRoleContinuePath("//evil.example/signup/")).toBeNull();
    expect(noRoleContinuePath("")).toBeNull();
    expect(noRoleContinuePath(undefined)).toBeNull();
  });
});
