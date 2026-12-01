import { beforeEach, describe, expect, jest, test } from "@jest/globals";
import { createRequire } from "module";

const fetchMock = jest.fn();
const eventsEmitMock = jest.fn();
const resolveUserByPhoneNumberMock = jest.fn();
const sendMessageBlocksMock = jest.fn();
const uploadFileMock = jest.fn();
const captureExceptionMock = jest.fn();
const captureMessageMock = jest.fn();

const txFindFirstMock = jest.fn();
const txUpdateManyMock = jest.fn();

const prismaMock = {
  twilioNumber: {
    update: jest.fn(),
    findMany: jest.fn(),
    findFirst: jest.fn(),
    findUnique: jest.fn(),
    updateMany: jest.fn(),
    upsert: jest.fn(),
  },
  twilioContact: {
    update: jest.fn(),
    updateMany: jest.fn(),
    upsert: jest.fn(),
    findUnique: jest.fn(),
    findFirst: jest.fn(),
  },
  $transaction: jest.fn(async (arg) => {
    if (typeof arg === "function") {
      return arg({
        twilioNumber: {
          findFirst: txFindFirstMock,
          updateMany: txUpdateManyMock,
        },
      });
    }

    return Promise.all(arg);
  }),
};

const incomingPhoneNumbersListMock = jest.fn();
const callsCreateMock = jest.fn();
const callsListMock = jest.fn();
const callsFetchMock = jest.fn();
const callRecordingsCreateMock = jest.fn();
const recordingRemoveMock = jest.fn();

const callsMock = jest.fn(() => ({
  recordings: {
    create: callRecordingsCreateMock,
  },
  fetch: callsFetchMock,
}));
callsMock.create = callsCreateMock;
callsMock.list = callsListMock;

const clientMock = {
  incomingPhoneNumbers: {
    list: incomingPhoneNumbersListMock,
  },
  calls: callsMock,
  messages: {
    create: jest.fn(),
  },
  recordings: jest.fn(() => ({
    remove: recordingRemoveMock,
  })),
};

class VoiceResponse {
  constructor() {
    this.ops = [];
  }

  say(message) {
    this.ops.push(["say", message]);
    return this;
  }

  dial(options = {}, number) {
    if (number !== undefined) {
      this.ops.push(["dial", options, number]);
      return this;
    }

    const parent = this;
    parent.ops.push(["dial-options", options]);
    return {
      number(arg1, arg2) {
        if (arg2 === undefined) {
          parent.ops.push(["dial-number", {}, arg1]);
        } else {
          parent.ops.push(["dial-number", arg1, arg2]);
        }
      },
    };
  }

  gather(options) {
    this.ops.push(["gather", options]);
    const parent = this;
    return {
      say(message) {
        parent.ops.push(["gather-say", message]);
      },
    };
  }

  pause(options) {
    this.ops.push(["pause", options]);
    return this;
  }

  reject() {
    this.ops.push(["reject"]);
    return this;
  }

  hangup() {
    this.ops.push(["hangup"]);
    return this;
  }

  record(options) {
    this.ops.push(["record", options]);
    return this;
  }

  toString() {
    return JSON.stringify(this.ops);
  }
}

class MessagingResponse {
  toString() {
    return "<Response></Response>";
  }
}

jest.unstable_mockModule("node-fetch", () => ({
  default: fetchMock,
}));

jest.unstable_mockModule("../../util/prismaClient.js", () => ({
  default: prismaMock,
}));

jest.unstable_mockModule("../../util/events.js", () => ({
  default: {
    emit: eventsEmitMock,
    on: jest.fn(),
  },
}));

jest.unstable_mockModule("../../util/apis/SlackBot.js", () => ({
  resolveUserByPhoneNumber: resolveUserByPhoneNumberMock,
  sendMessageBlocks: sendMessageBlocksMock,
  uploadFile: uploadFileMock,
}));

jest.unstable_mockModule("@sentry/node", () => ({
  captureException: captureExceptionMock,
  captureMessage: captureMessageMock,
}));

// The real signature check, so a bad one is told apart from a good one
const actualTwilio = createRequire(import.meta.url)("twilio");
const twilioFactoryMock = jest.fn(() => clientMock);
twilioFactoryMock.validateRequest = actualTwilio.validateRequest;
twilioFactoryMock.twiml = {
  VoiceResponse,
  MessagingResponse,
};

jest.unstable_mockModule("twilio", () => ({
  default: twilioFactoryMock,
}));

incomingPhoneNumbersListMock.mockResolvedValue([
  { phoneNumber: "+15550001111" },
  { phoneNumber: "+15550002222" },
]);
prismaMock.twilioNumber.upsert.mockResolvedValue({});

const Twilio = await import("../../util/apis/Twilio.js");

beforeEach(() => {
  process.env.WEB_URL = "https://example.test";
  process.env.TWILIO_FALLBACK_NUMBER = "+15559990000";
  process.env.TWILIO_CALLER_ID = "+15551112222";
  process.env.SLACK_CHANNEL = "C123";

  fetchMock.mockReset();
  eventsEmitMock.mockReset();
  // Slack takes an upload and says so through the callback it's handed last
  eventsEmitMock.mockImplementation((name, ...args) => {
    if (name === "slackbot-upload-file") args.at(-1)({ ok: true });
  });
  resolveUserByPhoneNumberMock.mockReset();
  sendMessageBlocksMock.mockReset();
  uploadFileMock.mockReset();
  captureExceptionMock.mockReset();
  captureMessageMock.mockReset();

  prismaMock.twilioNumber.update.mockReset();
  prismaMock.twilioNumber.findMany.mockReset();
  prismaMock.twilioNumber.findFirst.mockReset();
  prismaMock.twilioNumber.findUnique.mockReset();
  prismaMock.twilioNumber.updateMany.mockReset();
  prismaMock.twilioContact.update.mockReset();
  prismaMock.twilioContact.updateMany.mockReset();
  prismaMock.twilioContact.upsert.mockReset();
  prismaMock.twilioContact.findUnique.mockReset();
  prismaMock.twilioContact.findFirst.mockReset();
  prismaMock.$transaction.mockClear();

  txFindFirstMock.mockReset();
  txUpdateManyMock.mockReset();

  callsCreateMock.mockReset();
  callsListMock.mockReset();
  callsFetchMock.mockReset();
  callRecordingsCreateMock.mockReset();
  recordingRemoveMock.mockReset();

  sendMessageBlocksMock.mockResolvedValue({ ts: "123.456" });
  resolveUserByPhoneNumberMock.mockResolvedValue({
    id: "U123",
    profile: { first_name: "Alex", display_name: "", real_name: "Alex Doe" },
  });
  prismaMock.twilioContact.upsert.mockResolvedValue({});
  prismaMock.twilioContact.update.mockResolvedValue({});
  prismaMock.twilioContact.updateMany.mockResolvedValue({ count: 0 });
});

describe("Twilio", () => {
  test("unassignNumber clears assignment fields", async () => {
    prismaMock.twilioNumber.update.mockResolvedValue({});

    await Twilio.unassignNumber("+15550001111");

    expect(prismaMock.twilioNumber.update).toHaveBeenCalledWith({
      where: { id: "+15550001111" },
      data: {
        assignedEmployee: null,
        assignedEmployeeNumber: null,
        assignedEmployeeName: null,
      },
    });
  });

  test("getOrAssignEmployeeNumber returns existing assigned number", async () => {
    txFindFirstMock.mockResolvedValueOnce({ phoneNumber: "+15550001111" });

    const result = await Twilio.getOrAssignEmployeeNumber("(555) 000-1234");

    expect(result).toEqual({ phoneNumber: "+15550001111" });
    expect(txUpdateManyMock).not.toHaveBeenCalled();
  });

  test("getOrAssignEmployeeNumber assigns first available unassigned number", async () => {
    txFindFirstMock.mockResolvedValueOnce(null).mockResolvedValueOnce({
      id: "+15550002222",
      phoneNumber: "+15550002222",
    });
    txUpdateManyMock.mockResolvedValue({ count: 1 });
    prismaMock.twilioNumber.updateMany.mockResolvedValue({ count: 1 });

    const result = await Twilio.getOrAssignEmployeeNumber("5550009999");

    expect(result).toEqual({ phoneNumber: "+15550002222" });
    expect(txUpdateManyMock).toHaveBeenCalledWith({
      where: {
        id: "+15550002222",
        assignedEmployeeNumber: null,
      },
      data: {
        assignedEmployeeNumber: "+15550009999",
      },
    });
  });

  test("getOrAssignEmployeeNumber refuses an employee without a phone number", async () => {
    await expect(Twilio.getOrAssignEmployeeNumber(undefined)).rejects.toThrow(
      "without a phone number",
    );

    expect(txFindFirstMock).not.toHaveBeenCalled();
    expect(txUpdateManyMock).not.toHaveBeenCalled();
    expect(eventsEmitMock).not.toHaveBeenCalled();
  });

  test("getOrAssignEmployeeNumber throws when no Twilio numbers are available", async () => {
    txFindFirstMock.mockResolvedValueOnce(null).mockResolvedValueOnce(null);

    await expect(
      Twilio.getOrAssignEmployeeNumber("5550009999"),
    ).rejects.toThrow(
      "No available Twilio numbers to assign. Please add more numbers to the TwilioNumber table.",
    );

    expect(eventsEmitMock).toHaveBeenCalledWith(
      "slackbot-send-message",
      expect.stringContaining("I can't assign a phone number to a user"),
      "Call Bot Twilio Number Error",
    );
  });

  test("updateTwilioContact upserts using E.164-normalized numbers", async () => {
    await Twilio.updateTwilioContact("555-444-3333", "(555) 000-1111", "1.2");

    // Upsert should set slackThreadId on create but NOT on update
    // (to prevent overwriting the original thread with a reply ts)
    expect(prismaMock.twilioContact.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "+15554443333" },
        create: expect.objectContaining({
          id: "+15554443333",
          clientNumber: "+15554443333",
          twilioNumberId: "+15550001111",
          slackThreadId: "1.2",
        }),
      }),
    );
    // update should NOT contain slackThreadId
    const upsertCall = prismaMock.twilioContact.upsert.mock.calls[0][0];
    expect(upsertCall.update).not.toHaveProperty("slackThreadId");

    // Separate updateMany should set slackThreadId only where it's null
    expect(prismaMock.twilioContact.updateMany).toHaveBeenCalledWith({
      where: { id: "+15554443333", slackThreadId: null },
      data: { slackThreadId: "1.2" },
    });
  });

  test("handleInboundScreen returns screening TwiML", () => {
    const twiml = Twilio.handleInboundScreen({}, {});

    expect(twiml).toContain("/twilio/voice/screen/confirm");
    expect(twiml).toContain("To accept the call, press 1");
  });

  test("handleInboundCall without To routes to fallback number", async () => {
    const twiml = await Twilio.handleInboundCall(
      { body: { From: "+15554443333" } },
      {},
    );

    expect(twiml).toContain("+15559990000");
    expect(captureExceptionMock).toHaveBeenCalled();
  });
  describe("handleRecordingDone without a Slack thread", () => {
    function recordingRequest() {
      return {
        body: {
          RecordingSid: "RE1",
          CallSid: "CA-child",
          RecordingDuration: "42",
          RecordingUrl: "https://api.twilio.test/recording",
        },
      };
    }

    function getUpload() {
      return eventsEmitMock.mock.calls.find(
        ([name]) => name === "slackbot-upload-file",
      );
    }

    beforeEach(() => {
      fetchMock.mockResolvedValue({
        ok: true,
        status: 200,
        arrayBuffer: async () => new ArrayBuffer(4),
        text: async () => "{}",
        json: async () => ({ results: [] }),
      });
      prismaMock.twilioContact.findUnique.mockResolvedValue({
        id: "+15553334444",
        slackThreadId: null,
      });
      prismaMock.twilioNumber.findUnique.mockResolvedValue(null);
    });

    test("an inbound call starts a thread for the caller without a Sentry warning", async () => {
      callsFetchMock
        .mockResolvedValueOnce({
          sid: "CA-child",
          direction: "outbound-dial",
          from: "+15553334444",
          to: "+15556667777",
          parentCallSid: "CA-parent",
        })
        .mockResolvedValueOnce({
          sid: "CA-parent",
          direction: "inbound",
          from: "+15553334444",
          to: "+15550001111",
        });
      const res = { status: jest.fn(() => res), send: jest.fn() };

      await Twilio.handleRecordingDone(recordingRequest(), res);

      expect(captureMessageMock).not.toHaveBeenCalled();
      const upload = getUpload();
      expect(upload[6]).toBeNull();
      expect(upload[9]).toEqual({ from: "+15553334444" });
    });

    test("an outbound call saves the thread on the customer, not our number, and warns", async () => {
      callsFetchMock.mockResolvedValueOnce({
        sid: "CA-parent",
        direction: "outbound-api",
        from: "+15550001111",
        to: "+15556667777",
        parentCallSid: null,
      });
      callsListMock.mockResolvedValue([
        {
          sid: "CA-child",
          direction: "outbound-dial",
          from: "+15550001111",
          to: "+15553334444",
        },
      ]);
      const res = { status: jest.fn(() => res), send: jest.fn() };

      await Twilio.handleRecordingDone(recordingRequest(), res);

      expect(captureMessageMock).toHaveBeenCalledWith(
        "Recording handler: no slackThreadId for customer",
        expect.anything(),
      );
      expect(getUpload()[9]).toEqual({ from: "+15553334444" });
    });
  });

  describe("handleRecordingDone deleting the recording from Twilio", () => {
    function recordingRequest() {
      return {
        body: {
          RecordingSid: "RE1",
          CallSid: "CA1",
          RecordingDuration: "42",
          RecordingUrl: "https://api.twilio.test/recording",
        },
      };
    }

    beforeEach(() => {
      fetchMock.mockResolvedValue({
        ok: true,
        status: 200,
        arrayBuffer: async () => new ArrayBuffer(4),
      });
      callsFetchMock.mockResolvedValue({
        sid: "CA1",
        direction: "inbound",
        from: "+15553334444",
        to: "+15550001111",
        parentCallSid: null,
      });
      prismaMock.twilioContact.findUnique.mockResolvedValue({
        id: "+15553334444",
        slackThreadId: "1700000000.000100",
      });
      prismaMock.twilioNumber.findUnique.mockResolvedValue(null);
    });

    const respond = () => {
      const res = { status: jest.fn(() => res), send: jest.fn() };
      return res;
    };

    test("is deleted once Slack has the upload", async () => {
      const res = respond();

      await Twilio.handleRecordingDone(recordingRequest(), res);

      expect(recordingRemoveMock).toHaveBeenCalledTimes(1);
      expect(captureMessageMock).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
    });

    test("is kept, and reported, when Slack didn't take the upload", async () => {
      eventsEmitMock.mockImplementation((name, ...args) => {
        if (name === "slackbot-upload-file") args.at(-1)(null);
      });
      jest.spyOn(console, "error").mockImplementation(() => {});
      const res = respond();

      await Twilio.handleRecordingDone(recordingRequest(), res);

      expect(recordingRemoveMock).not.toHaveBeenCalled();
      expect(captureMessageMock).toHaveBeenCalledWith(
        expect.stringContaining("didn't reach Slack"),
        { level: "error" },
      );
      expect(res.status).toHaveBeenCalledWith(200);
    });

    test("an outbound call with no child call is answered, and its recording kept", async () => {
      callsFetchMock.mockReset();
      callsFetchMock.mockResolvedValue({
        sid: "CA-parent",
        direction: "outbound-api",
        from: "+15550001111",
        to: "+15556667777",
        parentCallSid: null,
      });
      callsListMock.mockResolvedValue([]);
      jest.spyOn(console, "warn").mockImplementation(() => {});
      const res = respond();

      await Twilio.handleRecordingDone(recordingRequest(), res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.send).toHaveBeenCalledTimes(1);
      expect(captureMessageMock).toHaveBeenCalledWith(
        "Recording handler: no child call found for parent",
        expect.anything(),
      );
      expect(eventsEmitMock).not.toHaveBeenCalled();
      expect(recordingRemoveMock).not.toHaveBeenCalled();
    });

    test("is kept when Slack never answers", async () => {
      jest.useFakeTimers();
      try {
        eventsEmitMock.mockImplementation(() => {});
        jest.spyOn(console, "error").mockImplementation(() => {});
        const res = respond();

        const done = Twilio.handleRecordingDone(recordingRequest(), res);
        await jest.advanceTimersByTimeAsync(61 * 1000);
        await done;

        expect(recordingRemoveMock).not.toHaveBeenCalled();
        expect(captureMessageMock).toHaveBeenCalled();
      } finally {
        jest.useRealTimers();
      }
    });
  });

  describe("verifyWebhook", () => {
    const AUTH_TOKEN = "test-auth-token";
    const params = { From: "+15553334444", Body: "hello" };
    const path = "/twilio/sms?x=1";

    function request(overrides = {}) {
      const url = `${process.env.WEB_URL}${path}`;
      return {
        path: "/twilio/sms",
        originalUrl: path,
        body: params,
        headers: {
          "x-twilio-signature": actualTwilio.getExpectedTwilioSignature(
            AUTH_TOKEN,
            url,
            params,
          ),
        },
        ...overrides,
      };
    }

    beforeEach(() => {
      process.env.TWILIO_AUTH_TOKEN = AUTH_TOKEN;
      delete process.env.DEBUG;
      jest.spyOn(console, "warn").mockImplementation(() => {});
    });

    test("accepts a request Twilio signed", () => {
      expect(Twilio.verifyWebhook(request())).toBe(true);
    });

    test.each([
      ["a missing signature", { headers: {} }],
      ["a wrong signature", { headers: { "x-twilio-signature": "abc" } }],
      ["a changed body", { body: { ...params, Body: "tampered" } }],
      ["a different path", { originalUrl: "/twilio/voice" }],
    ])("refuses %s", (_what, overrides) => {
      expect(Twilio.verifyWebhook(request(overrides))).toBe(false);
    });

    test("with DEBUG=TRUE an unsigned request is warned about and let through", () => {
      process.env.DEBUG = "TRUE";

      expect(Twilio.verifyWebhook(request({ headers: {} }))).toBe(true);
      expect(console.warn).toHaveBeenCalledWith(
        expect.stringContaining("no valid signature"),
      );
      delete process.env.DEBUG;
    });
  });

  describe("callEmployeeThenCustomer with a number that can't be read", () => {
    test.each([
      ["customer", "555-1234", "+15550001111"],
      ["employee", "+15553334444", "not a number"],
    ])(
      "rejects an unreadable %s number without calling anyone",
      async (_who, customer, employee) => {
        await expect(
          Twilio.callEmployeeThenCustomer(employee, customer, "1.1"),
        ).rejects.toThrow("unparseable phone number");

        expect(callsCreateMock).not.toHaveBeenCalled();
      },
    );
  });

  describe("outbound calls the customer doesn't answer", () => {
    function afterDialRequest(status) {
      return {
        query: { to: "+15553334444" },
        body: { DialCallStatus: status, From: "+15550001111" },
      };
    }

    beforeEach(() => {
      prismaMock.twilioNumber.findUnique.mockResolvedValue({
        id: "+15550001111",
        assignedEmployee: "U123",
      });
      sendMessageBlocksMock.mockResolvedValue({ ts: "1700000000.000100" });
      fetchMock.mockResolvedValue({
        ok: true,
        status: 200,
        text: async () => "{}",
        json: async () => ({ results: [] }),
      });
    });

    test("the after-dial callback knows which customer was dialed", async () => {
      const twiml = await Twilio.handleBridgeConfirm(
        { query: { to: "+15553334444" }, body: { Digits: "1" } },
        {},
      );

      expect(twiml).toContain(
        "https://example.test/twilio/bridge/after-dial?to=%2B15553334444",
      );
    });

    test("no answer is noted in the customer's existing thread", async () => {
      prismaMock.twilioContact.findUnique.mockResolvedValue({
        id: "+15553334444",
        slackThreadId: "1699999999.000200",
      });

      const twiml = await Twilio.handleBridgeAfterDial(
        afterDialRequest("no-answer"),
        {},
      );

      expect(twiml).toContain("The customer did not answer");
      const [text, blocks, , threadId, channel] =
        sendMessageBlocksMock.mock.calls[0];
      expect(text).toContain("<@U123>");
      expect(text).toContain("no answer");
      expect(threadId).toBe("1699999999.000200");
      expect(channel).toBe("C123");
      expect(blocks.some((b) => b.type === "actions")).toBe(false);
      expect(prismaMock.twilioContact.upsert).not.toHaveBeenCalled();
    });

    test("with no thread yet, it posts with call and text buttons and saves the thread", async () => {
      prismaMock.twilioContact.findUnique.mockResolvedValue(null);

      await Twilio.handleBridgeAfterDial(afterDialRequest("busy"), {});

      const [text, blocks, , threadId] = sendMessageBlocksMock.mock.calls[0];
      expect(text).toContain("the line was busy");
      expect(threadId).toBeUndefined();
      expect(blocks.some((b) => b.type === "actions")).toBe(true);
      expect(prismaMock.twilioContact.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          create: expect.objectContaining({
            slackThreadId: "1700000000.000100",
          }),
        }),
      );
    });

    test("an answered call isn't noted, since its recording is posted", async () => {
      await Twilio.handleBridgeAfterDial(afterDialRequest("completed"), {});

      expect(sendMessageBlocksMock).not.toHaveBeenCalled();
    });

    test("a Slack failure doesn't stop the employee's call from ending cleanly", async () => {
      prismaMock.twilioContact.findUnique.mockResolvedValue(null);
      sendMessageBlocksMock.mockRejectedValue(new Error("slack down"));
      const errorSpy = jest
        .spyOn(console, "error")
        .mockImplementation(() => {});

      const twiml = await Twilio.handleBridgeAfterDial(
        afterDialRequest("failed"),
        {},
      );

      expect(twiml).toContain("hangup");
      expect(captureExceptionMock).toHaveBeenCalled();
      errorSpy.mockRestore();
    });

    test('a recording with duration "0" is skipped', async () => {
      const res = { status: jest.fn(() => res), send: jest.fn() };

      await Twilio.handleRecordingDone(
        {
          body: {
            RecordingSid: "RE0",
            CallSid: "CA0",
            RecordingDuration: "0",
            RecordingUrl: "https://api.twilio.test/recording",
          },
        },
        res,
      );

      expect(callsFetchMock).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
    });
  });
});
