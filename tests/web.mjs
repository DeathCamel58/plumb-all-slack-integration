import {
  afterAll,
  beforeEach,
  describe,
  expect,
  jest,
  test,
} from "@jest/globals";
import fs from "fs";
import http from "http";
import os from "os";
import path from "path";

const PORT = 38417;
process.env.WEB_PORT = String(PORT);
// The authorize route rewrites this file, so keep it out of the real .env
const envDir = fs.mkdtempSync(path.join(os.tmpdir(), "web-test-"));
const envFile = path.join(envDir, ".env");
process.env.ENV_LOCATION = envFile;
process.env.GOOGLE_ADS_KEY = "google-secret";
process.env.CLOUDFLARE_CONTACT_FORM_KEY = "cloudflare-secret";

const eventsMock = {
  emit: jest.fn(),
  on: jest.fn(),
  once: jest.fn(),
  listenerCount: jest.fn(() => 0),
};
const jobberMock = {
  consumeAuthorizationState: jest.fn(),
  getRefreshToken: jest.fn(),
};
const twilioMock = {
  verifyWebhook: jest.fn(),
  handleInboundSms: jest.fn(async () => "<Response></Response>"),
  handleRecordingDone: jest.fn((req, res) => res.status(200).send()),
};
const aiSubmitMock = {
  checkAiSubmitSecret: jest.fn(),
  handleAiSubmission: jest.fn(),
};
const sentryMock = { captureException: jest.fn(), captureMessage: jest.fn() };

jest.unstable_mockModule("../util/events.js", () => ({ default: eventsMock }));
jest.unstable_mockModule("../util/apis/Jobber.js", () => jobberMock);
jest.unstable_mockModule("../util/apis/SlackBot.js", () => ({
  verifyWebhook: jest.fn(() => false),
}));
jest.unstable_mockModule("@sentry/node", () => sentryMock);
jest.unstable_mockModule("../util/mediaStore.js", () => ({
  getFile: jest.fn(),
  peekReusableFile: jest.fn(),
}));
jest.unstable_mockModule("../util/apis/CallRail.js", () => ({
  listTrackers: jest.fn(),
  updateAllTrackerDestinations: jest.fn(),
  listCallsWithValueAndGclid: jest.fn(),
  verifyWebhook: jest.fn(() => false),
}));
jest.unstable_mockModule("../util/apis/GoogleAdsConversions.js", () => ({
  listConversionActions: jest.fn(),
}));
jest.unstable_mockModule("../util/apis/GoogleAdsClickTracking.js", () => ({
  restateClickConversion: jest.fn(),
}));
jest.unstable_mockModule("../util/APICoordinator.js", () => ({
  contactMade: jest.fn(),
  feedbackMade: jest.fn(),
}));
jest.unstable_mockModule("../util/apis/BookingRequest.js", () => ({
  handleBookingAddition: jest.fn(),
  handleBookingPhoto: jest.fn(),
  handleBookingRequest: jest.fn(),
  isValidUpdateToken: jest.fn(),
}));
jest.unstable_mockModule("../util/apis/AiSubmit.js", () => aiSubmitMock);
jest.unstable_mockModule("../util/apis/Twilio.js", () => ({
  handleBridge: jest.fn(),
  handleBridgeAfterDial: jest.fn(),
  handleBridgeConfirm: jest.fn(),
  handleInboundCall: jest.fn(),
  handleInboundAfterDial: jest.fn(),
  handleInboundScreen: jest.fn(),
  handleInboundScreenConfirm: jest.fn(),
  handleInboundSms: twilioMock.handleInboundSms,
  handleVoicemailAction: jest.fn(),
  handleRecordingDone: twilioMock.handleRecordingDone,
  verifyWebhook: twilioMock.verifyWebhook,
}));

// The module starts listening as soon as it loads; keep the server so the
// test can close it, or jest would wait on it forever
const servers = [];
const createServer = http.createServer;
jest.spyOn(http, "createServer").mockImplementation((...args) => {
  const server = createServer(...args);
  servers.push(server);
  return server;
});

await import("../util/web.js");

afterAll(async () => {
  for (const server of servers) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  fs.rmSync(envDir, { recursive: true, force: true });
});

const post = (path, body) =>
  fetch(`http://127.0.0.1:${PORT}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

const emitted = (name) =>
  eventsMock.emit.mock.calls.filter(([event]) => event === name);

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, "error").mockImplementation(() => {});
  jest.spyOn(console, "info").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
});

describe("webhook keys", () => {
  test("a Google Ads form with the right key is accepted", async () => {
    const res = await post("/google-ads/form", { google_key: "google-secret" });

    expect(res.status).toBe(200);
    expect(emitted("google-ads-form")).toHaveLength(1);
  });

  test("a wrong Google Ads key is refused without logging either key", async () => {
    const res = await post("/google-ads/form", { google_key: "guess" });

    expect(res.status).toBe(401);
    expect(emitted("google-ads-form")).toHaveLength(0);
    const logged = JSON.stringify([
      console.error.mock.calls,
      sentryMock.captureException.mock.calls.map(([e]) => String(e)),
    ]);
    expect(logged).not.toContain("guess");
    expect(logged).not.toContain("google-secret");
    expect(sentryMock.captureException.mock.calls[0][0]).toBeInstanceOf(Error);
  });

  test("a missing Google Ads key is refused, even if none is configured", async () => {
    expect((await post("/google-ads/form", { name: "x" })).status).toBe(401);
    expect((await post("/google-ads/form", "null")).status).toBe(401);

    const saved = process.env.GOOGLE_ADS_KEY;
    delete process.env.GOOGLE_ADS_KEY;
    try {
      expect((await post("/google-ads/form", { name: "x" })).status).toBe(401);
    } finally {
      process.env.GOOGLE_ADS_KEY = saved;
    }
    expect(emitted("google-ads-form")).toHaveLength(0);
  });

  test("the Cloudflare form follows the same rules", async () => {
    const ok = await post("/cloudflare/contactForm", {
      cloudflare_key: "cloudflare-secret",
    });
    expect(ok.status).toBe(200);
    expect(emitted("cloudflare-contact-form")).toHaveLength(1);

    const wrong = await post("/cloudflare/contactForm", {
      cloudflare_key: "guess",
    });
    expect(wrong.status).toBe(401);
    const none = await post("/cloudflare/contactForm", "null");
    expect(none.status).toBe(401);
    expect(emitted("cloudflare-contact-form")).toHaveLength(1);

    const logged = JSON.stringify(console.error.mock.calls);
    expect(logged).not.toContain("guess");
    expect(logged).not.toContain("cloudflare-secret");
  });
});

describe("email webhooks check who sent the email", () => {
  const email = (sender) => ({
    payload: { sender, subject: "New work order", "body-html": "<p>x</p>" },
  });

  test.each(["/verisae/ingles", "/86repairs/call"])(
    "%s takes mail from plumb-all.com",
    async (path) => {
      const res = await post(path, email("Dispatch <dispatch@plumb-all.com>"));

      expect(res.status).toBe(200);
      expect(eventsMock.emit).toHaveBeenCalledTimes(1);
    },
  );

  test.each(["/verisae/ingles", "/86repairs/call"])(
    "%s refuses a sender that only mentions plumb-all.com",
    async (path) => {
      for (const sender of [
        "x@plumb-all.com.evil.test",
        "plumb-all.com@evil.test",
      ]) {
        const res = await post(path, email(sender));
        expect(res.status).toBe(401);
      }

      expect(eventsMock.emit).not.toHaveBeenCalled();
      expect(sentryMock.captureException.mock.calls[0][0]).toBeInstanceOf(
        Error,
      );
    },
  );

  test.each(["/verisae/ingles", "/86repairs/call"])(
    "%s refuses a body with no payload or sender",
    async (path) => {
      expect((await post(path, {})).status).toBe(401);
      expect((await post(path, "null")).status).toBe(401);
      expect((await post(path, { payload: {} })).status).toBe(401);
      expect(eventsMock.emit).not.toHaveBeenCalled();
    },
  );
});

describe("/ai/submit", () => {
  const send = (body, headers = {}) =>
    fetch(`http://127.0.0.1:${PORT}/ai/submit`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });

  beforeEach(() => {
    aiSubmitMock.checkAiSubmitSecret.mockReturnValue("ok");
    aiSubmitMock.handleAiSubmission.mockResolvedValue({
      httpStatus: 200,
      body: {
        status: "posted",
        threadTimestamp: "1.1",
        threadId: "C1",
        uniqueId: "a",
      },
    });
  });

  test("a request with the secret is handled and its result returned", async () => {
    const res = await send({ unique_id: "a" }, { authorization: "Bearer s" });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      status: "posted",
      threadTimestamp: "1.1",
      threadId: "C1",
      uniqueId: "a",
    });
    expect(
      aiSubmitMock.checkAiSubmitSecret.mock.calls[0][0].authorization,
    ).toBe("Bearer s");
    expect(aiSubmitMock.handleAiSubmission).toHaveBeenCalledWith({
      unique_id: "a",
    });
  });

  test("the handler's status code is passed on", async () => {
    aiSubmitMock.handleAiSubmission.mockResolvedValue({
      httpStatus: 400,
      body: { status: "missing_data" },
    });

    const res = await send({});

    expect(res.status).toBe(400);
    expect((await res.json()).status).toBe("missing_data");
  });

  test("a request without the secret is refused before anything is read", async () => {
    aiSubmitMock.checkAiSubmitSecret.mockReturnValue("unauthorized");

    const res = await send({ unique_id: "a" });

    expect(res.status).toBe(401);
    expect((await res.json()).status).toBe("unauthorized");
    expect(aiSubmitMock.handleAiSubmission).not.toHaveBeenCalled();
  });

  test("an endpoint with no secret configured is unavailable, and Sentry hears of it", async () => {
    aiSubmitMock.checkAiSubmitSecret.mockReturnValue("not_configured");

    const res = await send({ unique_id: "a" });

    expect(res.status).toBe(503);
    expect(aiSubmitMock.handleAiSubmission).not.toHaveBeenCalled();
    expect(sentryMock.captureMessage).toHaveBeenCalledWith(
      expect.stringContaining("AI_SUBMIT_SECRET"),
      { level: "error" },
    );
  });

  test("a body that isn't JSON is a 400", async () => {
    const res = await send("not json");

    expect(res.status).toBe(400);
    expect((await res.json()).status).toBe("invalid_request");
    expect(aiSubmitMock.handleAiSubmission).not.toHaveBeenCalled();
  });

  test("a failure of ours is a 500 the caller can retry, and is reported", async () => {
    aiSubmitMock.handleAiSubmission.mockRejectedValue(new Error("db down"));

    const res = await send({ unique_id: "a" });

    expect(res.status).toBe(500);
    expect((await res.json()).status).toBe("error");
    expect(sentryMock.captureException).toHaveBeenCalled();
  });

  test("a body over the size limit is a JSON 413", async () => {
    const res = await send(JSON.stringify({ message: "x".repeat(200 * 1024) }));

    expect(res.status).toBe(413);
    expect((await res.json()).status).toBe("invalid_request");
  });
});

describe("/twilio routes", () => {
  const form = (path) =>
    fetch(`http://127.0.0.1:${PORT}${path}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "From=%2B15553334444&Body=hello",
    });

  test("a request without a valid Twilio signature is refused before any handler", async () => {
    twilioMock.verifyWebhook.mockReturnValue(false);

    for (const path of ["/twilio/sms", "/twilio/recording-status"]) {
      expect((await form(path)).status).toBe(403);
    }

    expect(twilioMock.handleInboundSms).not.toHaveBeenCalled();
    expect(twilioMock.handleRecordingDone).not.toHaveBeenCalled();
  });

  test("a signed request reaches its handler", async () => {
    twilioMock.verifyWebhook.mockReturnValue(true);

    const res = await form("/twilio/sms?x=1");

    expect(res.status).toBe(200);
    expect(twilioMock.handleInboundSms).toHaveBeenCalledTimes(1);
    expect(twilioMock.verifyWebhook.mock.calls[0][0].originalUrl).toBe(
      "/twilio/sms?x=1",
    );
  });
});

describe("/jobber/authorize", () => {
  const get = (query) =>
    fetch(`http://127.0.0.1:${PORT}/jobber/authorize${query}`);

  beforeEach(() => {
    fs.writeFileSync(envFile, "A=1\nJOBBER_AUTHORIZATION_CODE=old-code\nB=2\n");
    process.env.JOBBER_AUTHORIZATION_CODE = "old-code";
  });

  test("a request without a code changes nothing", async () => {
    const res = await get("?state=whatever");

    expect(res.status).toBe(400);
    expect(fs.readFileSync(envFile, "utf8")).toContain("=old-code");
    expect(process.env.JOBBER_AUTHORIZATION_CODE).toBe("old-code");
    expect(jobberMock.getRefreshToken).not.toHaveBeenCalled();
  });

  test("a code with the wrong state changes nothing", async () => {
    jobberMock.consumeAuthorizationState.mockReturnValue(false);

    const res = await get("?code=attacker-code&state=guess");

    expect(res.status).toBe(403);
    expect(jobberMock.consumeAuthorizationState).toHaveBeenCalledWith("guess");
    expect(fs.readFileSync(envFile, "utf8")).toContain("=old-code");
    expect(process.env.JOBBER_AUTHORIZATION_CODE).toBe("old-code");
    expect(jobberMock.getRefreshToken).not.toHaveBeenCalled();
    expect(emitted("jobber-AUTHORIZATION")).toHaveLength(0);
  });

  test("a code with the right state is saved and used", async () => {
    jobberMock.consumeAuthorizationState.mockReturnValue(true);

    const res = await get(`?code=${encodeURIComponent("new$&x")}&state=right`);

    expect(res.status).toBe(200);
    // The write finishes after the response
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(fs.readFileSync(envFile, "utf8")).toBe(
      "A=1\nJOBBER_AUTHORIZATION_CODE=new$&x\nB=2\n",
    );
    expect(process.env.JOBBER_AUTHORIZATION_CODE).toBe("new$&x");
    expect(jobberMock.getRefreshToken).toHaveBeenCalled();
    expect(emitted("jobber-AUTHORIZATION")).toHaveLength(1);
  });
});
