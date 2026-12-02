import { describe, expect, it } from "bun:test";
import { decodeJwt, decodeProtectedHeader, exportPKCS8, generateKeyPair } from "jose";
import { appStoreApiConfig, latestSigned } from "./app-store-api.server";

describe("App Store Server API", () => {
  it("needs all three secrets", () => {
    expect(appStoreApiConfig({ APPLE_IAP_KEY_P8: "x", APPLE_IAP_KEY_ID: "k" } as never)).toBeNull();
  });
  it("signs the documented claims and reads the latest transactions per environment", async () => {
    const { privateKey } = await generateKeyPair("ES256", { extractable: true });
    const pem = await exportPKCS8(privateKey);
    const config = appStoreApiConfig({
      // A secret pasted on one line.
      APPLE_IAP_KEY_P8: pem.replace(/\n/g, "\\n"),
      APPLE_IAP_KEY_ID: "KEY1",
      APPLE_IAP_ISSUER_ID: "issuer",
    } as never);
    const calls: { url: string; auth: string }[] = [];
    const out = await latestSigned(config!, "Sandbox", "1000", async (url, init) => {
      calls.push({ url, auth: (init.headers as Record<string, string>).Authorization });
      return Response.json({
        data: [
          { lastTransactions: [{ originalTransactionId: "1000", signedTransactionInfo: "t" }, {}] },
        ],
      });
    });
    expect(out).toEqual([
      { originalTransactionId: "1000", signedTransactionInfo: "t", signedRenewalInfo: null },
    ]);
    expect(calls[0].url).toBe(
      "https://api.storekit-sandbox.apple.com/inApps/v1/subscriptions/1000",
    );
    const token = calls[0].auth.replace("Bearer ", "");
    expect(decodeProtectedHeader(token)).toMatchObject({ alg: "ES256", kid: "KEY1", typ: "JWT" });
    const claims = decodeJwt(token);
    expect(claims).toMatchObject({
      iss: "issuer",
      aud: "appstoreconnect-v1",
      bid: "training.gradus.app",
    });
    expect(claims.exp! - claims.iat!).toBeLessThanOrEqual(3600);
  });
  it("throws when Apple does not answer 200", async () => {
    const { privateKey } = await generateKeyPair("ES256", { extractable: true });
    const config = {
      keyId: "k",
      issuerId: "i",
      bundleId: "b",
      privateKeyPem: await exportPKCS8(privateKey),
    };
    expect(
      latestSigned(config, "Production", "1", async () => new Response("", { status: 404 })),
    ).rejects.toThrow("404");
  });
});
