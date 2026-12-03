import { beforeEach, describe, expect, jest, test } from "@jest/globals";

const sentryMock = { captureException: jest.fn(), captureMessage: jest.fn() };
const eventsMock = { emit: jest.fn(), on: jest.fn() };
const sendContactMessageMock = jest.fn();
const model = {
  create: jest.fn(),
  findUnique: jest.fn(),
  update: jest.fn(),
  updateMany: jest.fn(),
  deleteMany: jest.fn(),
};

jest.unstable_mockModule("@sentry/node", () => sentryMock);
jest.unstable_mockModule("../../util/events.js", () => ({
  default: eventsMock,
}));
jest.unstable_mockModule("../../util/prismaClient.js", () => ({
  default: { aiSubmission: model },
}));
jest.unstable_mockModule("../../util/apis/SlackBot.js", () => ({
  sendContactMessage: sendContactMessageMock,
}));

const { checkAiSubmitSecret, handleAiSubmission, STALE_CLAIM_MS } =
  await import("../../util/apis/AiSubmit.js");

const VALID = {
  source: "Dispatch AI",
  first_name: "Jane",
  last_name: "Doe",
  phone: "(770) 555-0123",
  address: "12 Peachtree St, Atlanta, GA",
  message: "Water heater is leaking",
  unique_id: "call-1001",
};

/** P2002 as thrown under adapter-pg for the primary key */
function duplicateKey() {
  const e = new Error("Unique constraint failed");
  e.code = "P2002";
  e.meta = {
    driverAdapterError: {
      cause: {
        kind: "UniqueConstraintViolation",
        constraint: { index: "AiSubmission_pkey" },
      },
    },
  };
  return e;
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, "info").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
  model.create.mockResolvedValue({});
  model.update.mockResolvedValue({});
  model.deleteMany.mockResolvedValue({ count: 1 });
  sendContactMessageMock.mockResolvedValue({
    ts: "1733000000.000100",
    channel: "C099BJP2HTK",
  });
});

describe("checkAiSubmitSecret", () => {
  beforeEach(() => {
    process.env.AI_SUBMIT_SECRET = "s3cret-value";
    delete process.env.DEBUG;
  });

  test("accepts the secret as a Bearer token", () => {
    expect(checkAiSubmitSecret({ authorization: "Bearer s3cret-value" })).toBe(
      "ok",
    );
    expect(checkAiSubmitSecret({ authorization: "bearer s3cret-value" })).toBe(
      "ok",
    );
  });

  test.each([
    ["no header", {}],
    ["a wrong secret", { authorization: "Bearer nope" }],
    ["a prefix of the secret", { authorization: "Bearer s3cret" }],
    [
      "the secret with more on the end",
      { authorization: "Bearer s3cret-valuex" },
    ],
    ["no scheme", { authorization: "s3cret-value" }],
    ["another scheme", { authorization: "Basic s3cret-value" }],
    ["an empty token", { authorization: "Bearer " }],
  ])("refuses %s", (_what, headers) => {
    expect(checkAiSubmitSecret(headers)).toBe("unauthorized");
  });

  test("refuses everything when no secret is configured", () => {
    delete process.env.AI_SUBMIT_SECRET;

    expect(checkAiSubmitSecret({ authorization: "Bearer " })).toBe(
      "not_configured",
    );
    expect(checkAiSubmitSecret({ authorization: "Bearer undefined" })).toBe(
      "not_configured",
    );
  });

  test("DEBUG=TRUE doesn't skip the check", () => {
    process.env.DEBUG = "TRUE";

    expect(checkAiSubmitSecret({})).toBe("unauthorized");
    delete process.env.DEBUG;
  });
});

describe("handleAiSubmission", () => {
  test("posts a new contact and returns where it was posted", async () => {
    const result = await handleAiSubmission(VALID);

    expect(result).toEqual({
      httpStatus: 200,
      body: {
        status: "posted",
        threadTimestamp: "1733000000.000100",
        threadId: "C099BJP2HTK",
        uniqueId: "call-1001",
      },
    });
    expect(model.create).toHaveBeenCalledWith({
      data: { uniqueId: "call-1001", source: "Dispatch AI" },
    });
    expect(model.update).toHaveBeenCalledWith({
      where: { uniqueId: "call-1001" },
      data: { threadTs: "1733000000.000100", channelId: "C099BJP2HTK" },
    });
  });

  test("claims the id before it posts", async () => {
    const order = [];
    model.create.mockImplementation(async () => order.push("claim"));
    sendContactMessageMock.mockImplementation(async () => {
      order.push("post");
      return { ts: "1.1", channel: "C1" };
    });

    await handleAiSubmission(VALID);

    expect(order).toEqual(["claim", "post"]);
  });

  test("the Slack post carries the contact's details", async () => {
    await handleAiSubmission(VALID);

    const [contact, username] = sendContactMessageMock.mock.calls[0];
    expect(username).toBe("AI Dispatch Contact");
    expect(contact.name).toBe("Jane Doe");
    expect(contact.phone).toBe("(770) 555-0123");
    const text = contact.messageToSend();
    expect(text).toContain("=== New AI Dispatch ===");
    expect(text).toContain("Water heater is leaking");
    expect(text).toContain("12 Peachtree St, Atlanta, GA");
    expect(text).not.toContain("Source");
    expect(text).not.toContain("Dispatch AI");
    expect(contact.source).toBe("Dispatch AI");
  });

  test("Trello and PostHog are told about the contact once it's posted", async () => {
    await handleAiSubmission(VALID);

    const names = eventsMock.emit.mock.calls.map(([name]) => name);
    expect(names).toEqual(["posthog-log-contact", "trello-add-contact"]);
    expect(eventsMock.emit.mock.calls[0][2]).toBe(
      JSON.stringify({ source: "Dispatch AI", unique_id: "call-1001" }),
    );
  });

  test("only source, message and unique_id are needed", async () => {
    const result = await handleAiSubmission({
      source: "Dispatch AI",
      message: "Call me back",
      unique_id: "call-1002",
    });

    expect(result.body.status).toBe("posted");
    const contact = sendContactMessageMock.mock.calls[0][0];
    expect(contact.messageToSend()).toContain("Caller: Unknown");
    expect(contact.messageToSend()).toContain("Address: Didn't leave one");
  });

  test("camelCase names and numeric ids are accepted", async () => {
    const result = await handleAiSubmission({
      source: "Dispatch AI",
      message: "Hi",
      uniqueId: 5512,
      firstName: "Jane",
      lastName: "Doe",
      phone: 7705550123,
    });

    expect(result.body.uniqueId).toBe("5512");
    const contact = sendContactMessageMock.mock.calls[0][0];
    expect(contact.name).toBe("Jane Doe");
    expect(contact.phone).toBe("(770) 555-0123");
  });

  test("a phone number that can't be read is kept in the message", async () => {
    await handleAiSubmission({ ...VALID, phone: "call the office" });

    const contact = sendContactMessageMock.mock.calls[0][0];
    expect(contact.phone).toBeFalsy();
    expect(contact.messageToSend()).toContain(
      "Phone, as given: call the office",
    );
  });

  test("Slack links and mentions in the text are defused", async () => {
    await handleAiSubmission({
      ...VALID,
      first_name: "<@U123>",
      message: "<!channel> <https://evil.test|click>",
      address: "1 Main St <!here>",
      source: "AI <!everyone>",
    });

    const text = sendContactMessageMock.mock.calls[0][0].messageToSend();
    expect(text).not.toMatch(/<[!@]/);
    expect(text).not.toContain("<https://evil.test");
    expect(text).toContain("‹!channel›");
  });

  describe("missing or bad data", () => {
    test.each([["source"], ["message"], ["unique_id"]])(
      "a missing %s is missing_data and nothing is posted",
      async (field) => {
        const { [field]: _left, ...body } = VALID;

        const result = await handleAiSubmission(body);

        expect(result.httpStatus).toBe(400);
        expect(result.body).toMatchObject({
          status: "missing_data",
          threadTimestamp: null,
          threadId: null,
          missing: [field],
        });
        expect(result.body.uniqueId).toBe(
          field === "unique_id" ? null : "call-1001",
        );
        expect(model.create).not.toHaveBeenCalled();
        expect(sendContactMessageMock).not.toHaveBeenCalled();
      },
    );

    test("blank values count as missing", async () => {
      const result = await handleAiSubmission({
        ...VALID,
        message: "   ",
        source: "",
        unique_id: null,
      });

      expect(result.body.status).toBe("missing_data");
      expect(result.body.missing).toEqual(["source", "message", "unique_id"]);
    });

    test.each([
      ["null", null],
      ["an array", []],
      ["a string", "hello"],
    ])("%s isn't a body", async (_what, body) => {
      const result = await handleAiSubmission(body);

      expect(result.httpStatus).toBe(400);
      expect(result.body.status).toBe("missing_data");
      expect(sendContactMessageMock).not.toHaveBeenCalled();
    });

    test("a wrong type or a too long value is invalid_data", async () => {
      const result = await handleAiSubmission({
        ...VALID,
        first_name: { first: "Jane" },
        message: "x".repeat(5001),
      });

      expect(result.httpStatus).toBe(400);
      expect(result.body.status).toBe("invalid_data");
      expect(Object.keys(result.body.errors)).toEqual([
        "first_name",
        "message",
      ]);
      expect(sendContactMessageMock).not.toHaveBeenCalled();
    });
  });

  describe("an id that was already used", () => {
    test("is not posted again and returns the original thread", async () => {
      model.create.mockRejectedValue(duplicateKey());
      model.findUnique.mockResolvedValue({
        uniqueId: "call-1001",
        threadTs: "1733000000.000100",
        channelId: "C099BJP2HTK",
        createdAt: new Date(),
      });

      const result = await handleAiSubmission(VALID);

      expect(result).toEqual({
        httpStatus: 200,
        body: {
          status: "duplicate_not_posted",
          threadTimestamp: "1733000000.000100",
          threadId: "C099BJP2HTK",
          uniqueId: "call-1001",
        },
      });
      expect(sendContactMessageMock).not.toHaveBeenCalled();
      expect(eventsMock.emit).not.toHaveBeenCalled();
    });

    test("one still being posted is in_progress", async () => {
      model.create.mockRejectedValue(duplicateKey());
      model.findUnique.mockResolvedValue({
        uniqueId: "call-1001",
        threadTs: null,
        channelId: null,
        createdAt: new Date(),
      });

      const result = await handleAiSubmission(VALID);

      expect(result.httpStatus).toBe(409);
      expect(result.body).toMatchObject({
        status: "in_progress",
        threadTimestamp: null,
        threadId: null,
        uniqueId: "call-1001",
      });
      expect(sendContactMessageMock).not.toHaveBeenCalled();
    });

    test("an abandoned claim is taken over and posted", async () => {
      const createdAt = new Date(Date.now() - STALE_CLAIM_MS - 1000);
      model.create.mockRejectedValue(duplicateKey());
      model.findUnique.mockResolvedValue({
        uniqueId: "call-1001",
        threadTs: null,
        channelId: null,
        createdAt,
      });
      model.updateMany.mockResolvedValue({ count: 1 });

      const result = await handleAiSubmission(VALID);

      expect(model.updateMany).toHaveBeenCalledWith({
        where: { uniqueId: "call-1001", threadTs: null, createdAt },
        data: { createdAt: expect.any(Date), source: "Dispatch AI" },
      });
      expect(result.body.status).toBe("posted");
      expect(sendContactMessageMock).toHaveBeenCalledTimes(1);
    });

    test("an abandoned claim someone else took first isn't posted twice", async () => {
      model.create.mockRejectedValue(duplicateKey());
      model.findUnique.mockResolvedValue({
        uniqueId: "call-1001",
        threadTs: null,
        channelId: null,
        createdAt: new Date(Date.now() - STALE_CLAIM_MS - 1000),
      });
      model.updateMany.mockResolvedValue({ count: 0 });

      const result = await handleAiSubmission(VALID);

      expect(result.body.status).toBe("in_progress");
      expect(sendContactMessageMock).not.toHaveBeenCalled();
    });

    test("two requests at once post once", async () => {
      let claimed = false;
      model.create.mockImplementation(async () => {
        if (claimed) throw duplicateKey();
        claimed = true;
      });
      model.findUnique.mockImplementation(async () => ({
        uniqueId: "call-1001",
        threadTs: null,
        channelId: null,
        createdAt: new Date(),
      }));

      const results = await Promise.all([
        handleAiSubmission(VALID),
        handleAiSubmission(VALID),
      ]);

      expect(sendContactMessageMock).toHaveBeenCalledTimes(1);
      expect(results.map((r) => r.body.status).sort()).toEqual([
        "in_progress",
        "posted",
      ]);
    });
  });

  describe("when Slack can't take the post", () => {
    test("the claim is released and the caller is told to retry", async () => {
      sendContactMessageMock.mockResolvedValue(null);

      const result = await handleAiSubmission(VALID);

      expect(result.httpStatus).toBe(502);
      expect(result.body).toMatchObject({
        status: "slack_error",
        threadTimestamp: null,
        threadId: null,
        uniqueId: "call-1001",
      });
      expect(model.deleteMany).toHaveBeenCalledWith({
        where: { uniqueId: "call-1001", threadTs: null },
      });
      expect(eventsMock.emit).not.toHaveBeenCalled();
    });
  });

  test("a failure to save the thread still returns the post", async () => {
    model.update.mockRejectedValue(new Error("db down"));

    const result = await handleAiSubmission(VALID);

    expect(result.body.status).toBe("posted");
    expect(result.body.threadTimestamp).toBe("1733000000.000100");
    expect(sentryMock.captureException).toHaveBeenCalled();
  });

  test("a database failure on the claim is thrown for the route to report", async () => {
    model.create.mockRejectedValue(new Error("db down"));

    await expect(handleAiSubmission(VALID)).rejects.toThrow("db down");
    expect(sendContactMessageMock).not.toHaveBeenCalled();
  });
});
