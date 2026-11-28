import { describe, expect, it } from "bun:test";
import {
  ANDROID_CERT_FINGERPRINTS,
  ANDROID_PACKAGE_NAME,
  ANDROID_PLAY_SIGNING_KEY_SHA256,
  ANDROID_UPLOAD_KEY_SHA256,
  SHA256_FINGERPRINT,
  buildAssetLinks,
} from "./assetlinks";

describe("assetlinks.json (Android PRD §6.10, S-10)", () => {
  const doc = buildAssetLinks();

  it("names the release package with the upload and Play App Signing fingerprints, never the debug key", () => {
    expect(ANDROID_PACKAGE_NAME).toBe("training.gradus.app");
    expect(ANDROID_CERT_FINGERPRINTS).toEqual([
      ANDROID_UPLOAD_KEY_SHA256,
      ANDROID_PLAY_SIGNING_KEY_SHA256,
    ]);
    for (const fp of ANDROID_CERT_FINGERPRINTS) expect(fp).toMatch(SHA256_FINGERPRINT);
    // The committed debug keystore (gradus-android, A38) starts 34:E2:8F.
    expect(ANDROID_CERT_FINGERPRINTS.some((fp) => fp.startsWith("34:E2:8F"))).toBe(false);
    expect(new Set(ANDROID_CERT_FINGERPRINTS).size).toBe(2);
  });

  it("has one statement for App Links and one for shared passwords, both with every fingerprint and no paths", () => {
    expect(doc.map((s) => s.relation)).toEqual([
      ["delegate_permission/common.handle_all_urls"],
      ["delegate_permission/common.get_login_creds"],
    ]);
    for (const statement of doc) {
      expect(statement.target).toEqual({
        namespace: "android_app",
        package_name: "training.gradus.app",
        sha256_cert_fingerprints: [...ANDROID_CERT_FINGERPRINTS],
      });
      expect(Object.keys(statement)).toEqual(["relation", "target"]);
    }
    expect(JSON.stringify(doc)).not.toContain("paths");
  });

  it("serialises to plain JSON", () => {
    expect(JSON.parse(JSON.stringify(doc))).toEqual(doc);
  });
});
