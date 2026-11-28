import { describe, expect, it } from "bun:test";
import { exportPKCS8, generateKeyPair } from "jose";
import { clearServiceAccountTokenCache } from "./google-oauth.server";
import {
  fcmConfigFromEnv,
  fcmMessage,
  fcmSendUrl,
  isDeadToken,
  sendFcmRequest,
  type FcmConfig,
} from "./fcm.server";

const key = await generateKeyPair("RS256", { extractable: true });
const config: FcmConfig = {
  projectId: "gradus-test",
  account: {
    clientEmail: "fcm@gradus-test.iam.gserviceaccount.com",
    privateKeyPem: await exportPKCS8(key.privateKey),
  },
};

function fakeFetch(answer: (url: string, init: RequestInit) => Response) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchImpl = async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    if (url.startsWith("https://oauth2.googleapis.com/token")) {
      return Response.json({ access_token: "at-1", expires_in: 3600 });
    }
    return answer(url, init);
  };
  return { fetchImpl, calls };
}

describe("fcm config and message", () => {
  it("needs all three secrets", () => {
    expect(fcmConfigFromEnv({})).toBeNull();
    expect(fcmConfigFromEnv({ FCM_PROJECT_ID: "p", FCM_CLIENT_EMAIL: "e" })).toBeNull();
    expect(
      fcmConfigFromEnv({ FCM_PROJECT_ID: "p", FCM_CLIENT_EMAIL: "e", FCM_PRIVATE_KEY: "k" }),
    ).toEqual({ projectId: "p", account: { clientEmail: "e", privateKeyPem: "k" } });
  });
  it("builds a data-only v1 message with Android priority, ttl and collapse key", () => {
    expect(
      fcmMessage({
        token: "t",
        data: { type: "message", v: "1" },
        priority: "high",
        ttlSeconds: 86_400,
        collapseKey: "room:r1",
      }),
    ).toEqual({
      message: {
        token: "t",
        data: { type: "message", v: "1" },
        android: { priority: "high", ttl: "86400s", collapse_key: "room:r1" },
      },
    });
    expect(fcmMessage({ token: "t", data: {}, priority: "normal" }).message).toEqual({
      token: "t",
      data: {},
      android: { priority: "normal" },
    });
    expect(fcmSendUrl("gradus-prod")).toBe(
      "https://fcm.googleapis.com/v1/projects/gradus-prod/messages:send",
    );
  });
  it("deletes a token only on UNREGISTERED or an INVALID_ARGUMENT about the token", () => {
    const err = (status: string, errorCode?: string, message = "") => ({
      error: { status, message, details: errorCode ? [{ errorCode }] : [] },
    });
    expect(isDeadToken(404, err("NOT_FOUND", "UNREGISTERED"))).toBe(true);
    expect(
      isDeadToken(
        400,
        err(
          "INVALID_ARGUMENT",
          "INVALID_ARGUMENT",
          "The registration token is not a valid FCM registration token",
        ),
      ),
    ).toBe(true);
    expect(
      isDeadToken(400, err("INVALID_ARGUMENT", "INVALID_ARGUMENT", "Invalid JSON payload")),
    ).toBe(false);
    expect(isDeadToken(403, err("PERMISSION_DENIED", "SENDER_ID_MISMATCH"))).toBe(false);
    expect(isDeadToken(503, err("UNAVAILABLE", "UNAVAILABLE"))).toBe(false);
    expect(isDeadToken(500, null)).toBe(false);
  });
});

describe("sendFcmRequest", () => {
  it("posts with a service-account bearer token and reads the message name", async () => {
    clearServiceAccountTokenCache();
    const { fetchImpl, calls } = fakeFetch(() =>
      Response.json({ name: "projects/gradus-test/messages/1" }),
    );
    const outcome = await sendFcmRequest(
      config,
      {
        token: "tok",
        data: { type: "message", v: "1", uid: "u1" },
        priority: "high",
        ttlSeconds: 60,
      },
      { fetch: fetchImpl },
    );
    expect(outcome).toEqual({ ok: true, name: "projects/gradus-test/messages/1" });
    const send = calls.find((c) => c.url.includes("messages:send"))!;
    expect((send.init.headers as Record<string, string>).Authorization).toBe("Bearer at-1");
    expect(JSON.parse(send.init.body as string)).toEqual({
      message: {
        token: "tok",
        data: { type: "message", v: "1", uid: "u1" },
        android: { priority: "high", ttl: "60s" },
      },
    });
    // The token is cached: a second send mints nothing.
    await sendFcmRequest(
      config,
      { token: "tok", data: {}, priority: "normal" },
      { fetch: fetchImpl },
    );
    expect(calls.filter((c) => c.url.startsWith("https://oauth2.googleapis.com")).length).toBe(1);
  });
  it("returns dead for UNREGISTERED, transient otherwise, and never throws", async () => {
    clearServiceAccountTokenCache();
    const gone = fakeFetch(() =>
      Response.json(
        {
          error: {
            code: 404,
            status: "NOT_FOUND",
            message: "Requested entity was not found.",
            details: [
              {
                "@type": "type.googleapis.com/google.firebase.fcm.v1.FcmError",
                errorCode: "UNREGISTERED",
              },
            ],
          },
        },
        { status: 404 },
      ),
    );
    expect(
      await sendFcmRequest(
        config,
        { token: "t", data: {}, priority: "high" },
        { fetch: gone.fetchImpl },
      ),
    ).toEqual({
      ok: false,
      status: 404,
      reason: "UNREGISTERED",
      dead: true,
    });
    const busy = fakeFetch(() =>
      Response.json({ error: { code: 503, status: "UNAVAILABLE" } }, { status: 503 }),
    );
    expect(
      await sendFcmRequest(
        config,
        { token: "t", data: {}, priority: "high" },
        { fetch: busy.fetchImpl },
      ),
    ).toMatchObject({
      ok: false,
      status: 503,
      dead: false,
    });
    const down = async () => {
      throw new Error("offline");
    };
    const outcome = await sendFcmRequest(
      config,
      { token: "t", data: {}, priority: "high" },
      { fetch: down as never },
    );
    expect(outcome.ok).toBe(false);
    expect((outcome as { dead: boolean }).dead).toBe(false);
  });
});
