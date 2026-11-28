/**
 * The Digital Asset Links statement list for gradus.training (Android PRD
 * §6.10, Appendix A S-10). Served by `src/routes/[.]well-known/assetlinks[.]json.ts`.
 *
 * Two statements for the Android app: `handle_all_urls` (App Links: Android
 * verifies the host once, at install, and then opens the paths the app's
 * manifest declares) and `get_login_creds` (Credential Manager offers a
 * saved gradus.training password in the app, the twin of iOS
 * `webcredentials`). The file carries **no paths**: the manifest declares
 * inclusions only, so every excluded path (`/reset-password`, `/terms`,
 * `/privacy`, `/delete-account`, `/auth/handoff`, admin, API) stays in the
 * browser by never being listed there.
 *
 * Fingerprints are the SHA-256 of the signing certificates Google verifies
 * against: the **upload key** (sideloaded test builds) and the **Play App
 * Signing key** (every build installed from Google Play). Never the debug
 * keystore, and never a placeholder (the AASA rule, 2026-09-24).
 */
export const ANDROID_PACKAGE_NAME = "training.gradus.app";

/** The upload keystore's certificate (gradus-android, android-google-setup handoff). */
export const ANDROID_UPLOAD_KEY_SHA256 =
  "61:F8:C3:69:DD:EF:3E:F4:A1:4B:59:A9:1C:01:73:75:B2:79:95:10:57:3B:E9:DC:86:18:3D:5B:18:4A:F1:97";

/** The Play App Signing certificate (Play Console → App integrity). */
export const ANDROID_PLAY_SIGNING_KEY_SHA256 =
  "21:5E:88:35:3D:6B:77:15:6C:29:C4:9F:03:29:58:6D:B3:93:E5:13:B8:69:51:2C:31:3F:8F:F9:01:09:9E:C1";

export const ANDROID_CERT_FINGERPRINTS = [
  ANDROID_UPLOAD_KEY_SHA256,
  ANDROID_PLAY_SIGNING_KEY_SHA256,
] as const;

export const ASSET_LINK_RELATIONS = [
  "delegate_permission/common.handle_all_urls",
  "delegate_permission/common.get_login_creds",
] as const;

export type AssetLinkStatement = {
  relation: string[];
  target: {
    namespace: "android_app";
    package_name: string;
    sha256_cert_fingerprints: string[];
  };
};

/** A SHA-256 fingerprint as `keytool` prints it: 32 colon-separated upper-case hex pairs. */
export const SHA256_FINGERPRINT = /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/;

export function buildAssetLinks(): AssetLinkStatement[] {
  return ASSET_LINK_RELATIONS.map((relation) => ({
    relation: [relation],
    target: {
      namespace: "android_app",
      package_name: ANDROID_PACKAGE_NAME,
      sha256_cert_fingerprints: [...ANDROID_CERT_FINGERPRINTS],
    },
  }));
}
