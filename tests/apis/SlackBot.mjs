import { beforeEach, describe, expect, jest, test } from "@jest/globals";

const sentryMock = { captureException: jest.fn() };
const profileGetMock = jest.fn();
const postMessageMock = jest.fn();
const eventsOnMock = jest.fn();
const historyMock = jest.fn();
const listChannelsMock = jest.fn();
const markCallBadLeadMock = jest.fn();
const usersInfoMock = jest.fn();
const postEphemeralMock = jest.fn();
const viewsOpenMock = jest.fn();
const textCustomerMock = jest.fn();
const callEmployeeThenCustomerMock = jest.fn();
const getOrAssignEmployeeNumberMock = jest.fn();
const uploadV2Mock = jest.fn();

jest.unstable_mockModule("@slack/bolt", () => ({
  default: {
    App: class {
      constructor() {
        this.client = {
          users: { profile: { get: profileGetMock }, info: usersInfoMock },
          chat: {
            postMessage: postMessageMock,
            postEphemeral: postEphemeralMock,
          },
          conversations: { history: historyMock, list: listChannelsMock },
          views: { open: viewsOpenMock },
          files: { uploadV2: uploadV2Mock },
        };
      }
      async start() {}
    },
  },
}));
jest.unstable_mockModule("@sentry/node", () => sentryMock);
jest.unstable_mockModule("../../util/events.js", () => ({
  default: { emit: jest.fn(), on: eventsOnMock },
}));
jest.unstable_mockModule("../../util/prismaClient.js", () => ({ default: {} }));
jest.unstable_mockModule("../../util/apis/Jobber.js", () => ({
  findUserInvoices: jest.fn(),
  findUserJobs: jest.fn(),
}));
jest.unstable_mockModule("../../util/apis/CallRail.js", () => ({}));
jest.unstable_mockModule("../../util/apis/WebsiteContact.js", () => ({
  deliverWebsiteContact: jest.fn(),
}));
jest.unstable_mockModule("../../util/apis/Twilio.js", () => ({
  callEmployeeThenCustomer: callEmployeeThenCustomerMock,
  getOrAssignEmployeeNumber: getOrAssignEmployeeNumberMock,
  returnAssignedPhoneNumbers: jest.fn(),
  textCustomer: textCustomerMock,
  unassignNumber: jest.fn(),
  updateTwilioContact: jest.fn(),
  updateTwilioContactTs: jest.fn(),
}));
jest.unstable_mockModule("../../util/mediaStore.js", () => ({
  hostFile: jest.fn(),
}));
jest.unstable_mockModule("../../util/apis/Deepgram.js", () => ({
  transcribeDualChannel: jest.fn(),
}));
jest.unstable_mockModule("../../util/apis/OpenAI.js", () => ({
  analyzeConversation: jest.fn(),
}));
jest.unstable_mockModule("../../util/apis/CallRailBadLead.js", () => ({
  callIdFromCallRailMessage: (text) =>
    text?.match(/event_id=(CAL[0-9a-f]+)/)?.[1] ?? null,
  markCallBadLead: markCallBadLeadMock,
}));

const { event: handleEvent, handleInteractivity } =
  await import("../../util/apis/SlackBot.js");
const { default: Contact } = await import("../../util/contact.js");

// Captured before beforeEach clears the mocks
const handlers = Object.fromEntries(eventsOnMock.mock.calls);

/** A button click, which first looks up the clicking user's profile */
const click = (action_id = "jobs") => ({
  body: {
    payload: {
      type: "block_actions",
      user: { id: "U1" },
      actions: [{ action_id }],
    },
  },
});

/** An error shaped like @slack/web-api's platform errors */
function platformError(code) {
  const e = new Error(`An API error occurred: ${code}`);
  e.code = "slack_webapi_platform_error";
  e.data = { ok: false, error: code };
  return e;
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});

describe("Slack interactivity", () => {
  test("a modal Slack expired before it opened is only logged", async () => {
    profileGetMock.mockRejectedValue(platformError("expired_trigger_id"));

    await expect(handleInteractivity(click())).resolves.toBeUndefined();

    expect(sentryMock.captureException).not.toHaveBeenCalled();
    expect(console.warn).toHaveBeenCalled();
  });

  test("any other failure is reported instead of left unhandled", async () => {
    profileGetMock.mockRejectedValue(platformError("ratelimited"));

    await expect(handleInteractivity(click())).resolves.toBeUndefined();

    expect(sentryMock.captureException).toHaveBeenCalled();
  });

  test("a text button from someone without a phone in Slack says to add one", async () => {
    profileGetMock.mockResolvedValue({ ok: true, profile: {} });
    const event = click("outbound-text-0");
    event.body.payload.channel = { id: "C1" };

    await handleInteractivity(event);

    expect(viewsOpenMock).not.toHaveBeenCalled();
    expect(postEphemeralMock).toHaveBeenCalledWith(
      expect.objectContaining({
        channel: "C1",
        user: "U1",
        text: expect.stringContaining(
          "Slack profile doesn't have a valid phone number",
        ),
      }),
    );
    expect(sentryMock.captureException).not.toHaveBeenCalled();
  });

  test.each([
    ["new-outbound-call-0", "start the call"],
    ["new-outbound-sms-0", "send the SMS"],
  ])(
    "%s from someone without a phone in Slack opens a notice instead of the form",
    async (actionId, blocked) => {
      profileGetMock.mockResolvedValue({ ok: true, profile: {} });

      await handleInteractivity(click(actionId));

      expect(viewsOpenMock).toHaveBeenCalledTimes(1);
      const { view } = viewsOpenMock.mock.calls[0][0];
      expect(view.callback_id).toBeUndefined();
      expect(view.blocks[0].text.text).toContain(`I couldn't ${blocked}`);
    },
  );

  test("submitting the text modal without a phone in Slack sends nothing", async () => {
    profileGetMock.mockResolvedValue({ ok: true, profile: {} });

    await handleInteractivity({
      body: {
        payload: {
          type: "view_submission",
          user: { id: "U1" },
          view: {
            callback_id: "send_text_modal",
            private_metadata: JSON.stringify({
              customerPhoneNumber: "+15555550123",
            }),
            state: { values: {} },
          },
        },
      },
    });

    expect(textCustomerMock).not.toHaveBeenCalled();
    expect(postMessageMock).toHaveBeenCalledWith(
      expect.objectContaining({
        channel: "U1",
        text: expect.stringContaining(
          "Slack profile doesn't have a valid phone number",
        ),
      }),
    );
  });

  test("a click on a Jobber link button is ignored without a warning", async () => {
    profileGetMock.mockResolvedValue({ ok: true, profile: {} });

    await handleInteractivity(click("open-jobber-link"));

    expect(console.warn).not.toHaveBeenCalled();
    expect(sentryMock.captureException).not.toHaveBeenCalled();
  });
});

describe("contact posts with photos", () => {
  const sendContact = eventsOnMock.mock.calls.find(
    ([name]) => name === "slackbot-send-contact",
  )[1];

  function contactWithPhotos() {
    const contact = new Contact(
      "AI Agent Booking Request",
      "Jane",
      "+17702345678",
    );
    contact.images = [
      {
        buffer: Buffer.from("img"),
        filename: "photo-1.jpg",
        sourceUrl: "https://example.com/a.jpg",
      },
    ];
    return contact;
  }

  beforeEach(() => {
    jest.clearAllMocks();
    postMessageMock.mockResolvedValue({ ts: "111.222" });
    listChannelsMock.mockResolvedValue({
      channels: [{ name: "calls", id: "C0CALLS0001" }],
    });
  });

  test("each photo is uploaded into the post's thread", async () => {
    uploadV2Mock.mockResolvedValue({ ok: true });

    await sendContact(contactWithPhotos(), "Booking", "calls");

    expect(uploadV2Mock).toHaveBeenCalledTimes(1);
    expect(uploadV2Mock.mock.calls[0][0]).toMatchObject({
      channel_id: "C0CALLS0001",
      thread_ts: "111.222",
      filename: "photo-1.jpg",
    });
    expect(postMessageMock).toHaveBeenCalledTimes(1);
  });

  test("a photo Slack won't take is linked in the thread instead", async () => {
    uploadV2Mock.mockRejectedValue(new Error("slack down"));

    await sendContact(contactWithPhotos(), "Booking", "calls");

    expect(postMessageMock).toHaveBeenCalledTimes(2);
    expect(postMessageMock.mock.calls[1][0]).toMatchObject({
      thread_ts: "111.222",
      text: expect.stringContaining("https://example.com/a.jpg"),
    });
  });

  test("a contact without photos uploads nothing", async () => {
    await sendContact(
      new Contact("Website", "Jane", "+17702345678"),
      "Website",
      "calls",
    );

    expect(uploadV2Mock).not.toHaveBeenCalled();
  });
});

describe("outbound calls and texts to a number that can't be read", () => {
  const command = handlers["slack-COMMAND"];
  const res = () => ({ send: jest.fn() });
  const slash = (name, text) => ({
    body: { command: name, text, user_id: "U1" },
  });

  beforeEach(() => {
    profileGetMock.mockResolvedValue({
      ok: true,
      profile: { phone: "+15555550999" },
    });
  });

  test("/dial refuses it instead of placing a call", async () => {
    const response = res();

    await command(slash("/dial", "555-1234"), response);

    expect(response.send).toHaveBeenCalledWith(
      expect.stringContaining("the phone number looked invalid"),
    );
    expect(callEmployeeThenCustomerMock).not.toHaveBeenCalled();
    expect(postMessageMock).not.toHaveBeenCalled();
  });

  test("/dial still places a call for a good number", async () => {
    postMessageMock.mockResolvedValue({ ts: "1.1" });
    getOrAssignEmployeeNumberMock.mockResolvedValue({
      phoneNumber: "+15550001111",
    });
    callEmployeeThenCustomerMock.mockResolvedValue("CA123");
    const response = res();

    await command(slash("/dial", "(404) 555-0123"), response);

    expect(callEmployeeThenCustomerMock).toHaveBeenCalledWith(
      "+15555550999",
      "+14045550123",
      "1.1",
    );
    expect(response.send).toHaveBeenCalledWith(
      "Calling you and connecting to customer...",
    );
  });

  test("the new call form refuses it too", async () => {
    await handleInteractivity({
      body: {
        payload: {
          type: "view_submission",
          user: { id: "U1" },
          trigger_id: "T1",
          view: {
            callback_id: "new_outbound_call_modal",
            state: {
              values: {
                new_outbound_call_number: {
                  new_outbound_call_number_action: { value: "12345" },
                },
              },
            },
          },
        },
      },
    });

    expect(callEmployeeThenCustomerMock).not.toHaveBeenCalled();
    const { view } = viewsOpenMock.mock.calls[0][0];
    expect(view.callback_id).toBe("new_outbound_call_failure_modal");
    expect(view.blocks[0].text.text).toContain("looked invalid");
  });

  test("/sms refuses it instead of sending a text", async () => {
    const response = res();

    await command(slash("/sms", "555-1234 hello"), response);

    expect(textCustomerMock).not.toHaveBeenCalled();
    expect(postMessageMock).not.toHaveBeenCalled();
    expect(response.send).toHaveBeenCalledWith(
      expect.stringContaining("the phone number looked invalid"),
    );
  });
});

describe("file uploads", () => {
  const upload = handlers["slackbot-upload-file"];

  beforeEach(() => {
    jest.clearAllMocks();
    listChannelsMock.mockResolvedValue({
      channels: [{ name: "calls", id: "C0CALLS0001" }],
    });
    jest.spyOn(console, "error").mockImplementation(() => {});
  });

  test("tells the caller the upload result once it's done", async () => {
    uploadV2Mock.mockResolvedValue({ ok: true });
    const onDone = jest.fn();

    await upload(
      Buffer.from("a"),
      "a.mp3",
      "t",
      "c",
      "calls",
      "1.1",
      null,
      null,
      null,
      onDone,
    );

    expect(onDone).toHaveBeenCalledTimes(1);
    expect(onDone).toHaveBeenCalledWith({ ok: true });
  });

  test("tells the caller with null when the upload fails", async () => {
    uploadV2Mock.mockRejectedValue(new Error("slack down"));
    const onDone = jest.fn();

    await upload(
      Buffer.from("a"),
      "a.mp3",
      "t",
      "c",
      "calls",
      "1.1",
      null,
      null,
      null,
      onDone,
    );

    expect(onDone).toHaveBeenCalledTimes(1);
    expect(onDone).toHaveBeenCalledWith(null);
  });

  test("tells the caller with null when the channel can't be found", async () => {
    listChannelsMock.mockResolvedValue({ channels: [] });
    const onDone = jest.fn();

    await upload(
      Buffer.from("a"),
      "a.mp3",
      "t",
      "c",
      "nowhere",
      "1.1",
      null,
      null,
      null,
      onDone,
    );

    expect(onDone).toHaveBeenCalledWith(null);
  });

  test("works without a callback", async () => {
    uploadV2Mock.mockResolvedValue({ ok: true });

    await expect(
      upload(Buffer.from("a"), "a.mp3", "t", "c", "calls", "1.1"),
    ).resolves.toEqual({ ok: true });
  });
});

describe("booking updates", () => {
  const sendUpdate = eventsOnMock.mock.calls.find(
    ([name]) => name === "slackbot-send-booking-update",
  )[1];
  const jobberUrl = "https://secure.getjobber.com/work_requests/36107298";
  const image = {
    buffer: Buffer.from("img"),
    filename: "photo-1-abc123.jpg",
    sourceUrl: "https://example.com/a.jpg",
  };

  function fallback() {
    return new Contact("AI Agent Booking Update", "Jane", "+17702345678");
  }

  beforeEach(() => {
    jest.clearAllMocks();
    postMessageMock.mockResolvedValue({ ts: "999.000" });
    uploadV2Mock.mockResolvedValue({ ok: true });
    listChannelsMock.mockResolvedValue({
      channels: [{ name: "calls", id: "C0CALLS0001" }],
    });
    historyMock.mockResolvedValue({
      messages: [
        { ts: "1.1", text: "something else" },
        {
          ts: "111.222",
          text: `=== New AI Agent Booking Request ===\nJobber: ${jobberUrl}`,
        },
        {
          ts: "333.444",
          text: `=== New AI Agent Booking Update ===\nJobber: ${jobberUrl}`,
        },
      ],
    });
  });

  test("text and photos are replies in the original request's thread", async () => {
    await sendUpdate({
      jobberUrl,
      text: "Additional context from the AI agent: meter moves",
      images: [image],
      fallbackContact: fallback(),
    });

    expect(postMessageMock).toHaveBeenCalledTimes(1);
    expect(postMessageMock.mock.calls[0][0]).toMatchObject({
      thread_ts: "111.222",
      text: "Additional context from the AI agent: meter moves",
    });
    expect(uploadV2Mock.mock.calls[0][0]).toMatchObject({
      channel_id: "C0CALLS0001",
      thread_ts: "111.222",
      filename: "photo-1-abc123.jpg",
    });
  });

  test("an urgent request's post is found too", async () => {
    historyMock.mockResolvedValue({
      messages: [
        {
          ts: "555.666",
          text: `=== New URGENT AI Agent Booking Request ===\nJobber: ${jobberUrl}`,
        },
      ],
    });

    await sendUpdate({
      jobberUrl,
      text: "More context",
      images: [],
      fallbackContact: fallback(),
    });

    expect(postMessageMock.mock.calls[0][0].thread_ts).toBe("555.666");
  });

  test("a photo-only update posts no text, just the photo in the thread", async () => {
    await sendUpdate({
      jobberUrl,
      text: null,
      images: [image],
      fallbackContact: fallback(),
    });

    expect(postMessageMock).not.toHaveBeenCalled();
    expect(uploadV2Mock).toHaveBeenCalledTimes(1);
  });

  test("an earlier update is not mistaken for the original post", async () => {
    historyMock.mockResolvedValue({
      messages: [
        {
          ts: "333.444",
          text: `=== New AI Agent Booking Update ===\nJobber: ${jobberUrl}`,
        },
      ],
    });

    await sendUpdate({
      jobberUrl,
      text: "x",
      images: [],
      fallbackContact: fallback(),
    });

    // Not found, so it falls back to a post of its own (no thread_ts)
    expect(postMessageMock.mock.calls[0][0].thread_ts).toBeUndefined();
  });

  test("when the original post can't be found the update is posted on its own", async () => {
    historyMock.mockResolvedValue({ messages: [] });

    await sendUpdate({
      jobberUrl,
      text: "x",
      images: [image],
      fallbackContact: Object.assign(fallback(), { images: [image] }),
    });

    expect(postMessageMock).toHaveBeenCalledTimes(1);
    expect(postMessageMock.mock.calls[0][0].thread_ts).toBeUndefined();
    expect(uploadV2Mock).toHaveBeenCalledTimes(1);
  });
});

describe("website form review", () => {
  test("every form is posted to call-logs with the reCAPTCHA result and a send button", async () => {
    process.env.SLACK_CALL_LOGS = "call-logs";
    postMessageMock.mockResolvedValue({ ok: true });
    const receivedAt = new Date("2026-10-27T17:08:00Z");

    await handlers["slackbot-send-website-form-review"](
      { name: "Jane Doe", phone: "555-123-4567", message: "Leaking pipe" },
      "passed reCAPTCHA, score 0.9",
      receivedAt,
    );

    const post = postMessageMock.mock.calls[0][0];
    expect(post.channel).toBe("call-logs");
    expect(post.text).toContain(
      "Website form (passed reCAPTCHA, score 0.9). Review it, and send it as a contact if it's real.",
    );
    const button = post.blocks[1].elements[0];
    expect(button.action_id).toBe("send-website-contact-0");
    expect(JSON.parse(button.value)).toEqual({
      form: {
        name: "Jane Doe",
        phone: "555-123-4567",
        message: "Leaking pipe",
      },
      receivedAt: "2026-10-27T17:08:00.000Z",
    });
  });
});

describe("bad lead flags on CallRail call posts", () => {
  const CALL_LOGS = "C099BJP2HTK";
  const POST_TS = "1793302487.155679";
  const callPost = {
    ts: POST_TS,
    text: "&gt; *New Call* - <https://app.callrail.com/analytics/a/1/events/PER1?event_id=CAL01abc&amp;event_type=call|Plumb-All> (4s)",
  };
  const reaction = (reaction, ts = POST_TS) => ({
    body: {
      event: {
        type: "reaction_added",
        user: "U1",
        reaction,
        item: { channel: CALL_LOGS, ts },
      },
    },
  });

  beforeEach(() => {
    process.env.SLACK_CALL_LOGS = CALL_LOGS;
    postMessageMock.mockResolvedValue({ ok: true });
    usersInfoMock.mockResolvedValue({ user: { is_admin: true } });
    markCallBadLeadMock.mockResolvedValue({
      duplicate: false,
      callRail: "marked",
      conversions: [{ label: "call conversion", status: "retracted" }],
      validateOnly: false,
    });
  });

  test("an X on a call post marks the call and replies in its thread", async () => {
    historyMock.mockResolvedValue({ messages: [callPost] });

    await handleEvent(reaction("x"));

    expect(markCallBadLeadMock).toHaveBeenCalledWith({
      callId: "CAL01abc",
      trigger: "X reaction by <@U1>",
    });
    const reply = postMessageMock.mock.calls[0][0];
    expect(reply.channel).toBe(CALL_LOGS);
    expect(reply.thread_ts).toBe(POST_TS);
    expect(reply.text).toContain("marked *not a lead* in CallRail");
    expect(reply.text).toContain("Google Ads call conversion retracted");
  });

  test("an X from a non-admin does nothing but tell them why", async () => {
    historyMock.mockResolvedValue({ messages: [callPost] });
    usersInfoMock.mockResolvedValue({
      user: { is_admin: false, is_owner: false },
    });

    await handleEvent(reaction("x"));

    expect(usersInfoMock).toHaveBeenCalledWith({ user: "U1" });
    expect(markCallBadLeadMock).not.toHaveBeenCalled();
    expect(postMessageMock).not.toHaveBeenCalled();
    const note = postEphemeralMock.mock.calls[0][0];
    expect(note.user).toBe("U1");
    expect(note.text).toContain("Only Slack admins");
  });

  test("an X from the workspace owner counts", async () => {
    historyMock.mockResolvedValue({ messages: [callPost] });
    usersInfoMock.mockResolvedValue({
      user: { is_admin: false, is_owner: true },
    });

    await handleEvent(reaction("x"));

    expect(markCallBadLeadMock).toHaveBeenCalled();
  });

  test("other reactions leave the call alone", async () => {
    historyMock.mockResolvedValue({ messages: [callPost] });

    await handleEvent(reaction("+1"));

    expect(markCallBadLeadMock).not.toHaveBeenCalled();
  });

  test("an X on a thread reply doesn't flag the post above it", async () => {
    // history returns the newest top-level message at or before the reply
    historyMock.mockResolvedValue({ messages: [callPost] });

    await handleEvent(reaction("x", "1793302490.000100"));

    expect(markCallBadLeadMock).not.toHaveBeenCalled();
  });

  test("an X in another channel is ignored", async () => {
    historyMock.mockResolvedValue({ messages: [callPost] });
    const event = reaction("x");
    event.body.event.item.channel = "C028B6C1NRW";

    await handleEvent(event);

    expect(markCallBadLeadMock).not.toHaveBeenCalled();
  });

  test("deleting a call post marks the call and reports in the channel", async () => {
    await handleEvent({
      body: {
        event: {
          type: "message",
          subtype: "message_deleted",
          channel: CALL_LOGS,
          previous_message: callPost,
        },
      },
    });

    expect(markCallBadLeadMock).toHaveBeenCalledWith({
      callId: "CAL01abc",
      trigger: "call post deleted",
    });
    const note = postMessageMock.mock.calls[0][0];
    expect(note.thread_ts).toBeUndefined();
    expect(note.text).toContain("Deleted call post (CAL01abc)");
  });

  test("a second flag on the same call posts nothing", async () => {
    historyMock.mockResolvedValue({ messages: [callPost] });
    markCallBadLeadMock.mockResolvedValue({ duplicate: true });

    await handleEvent(reaction("x"));

    expect(postMessageMock).not.toHaveBeenCalled();
  });
});

describe("phone numbers posted in a Yelp lead's thread", () => {
  const CALLS = "C0CALLS";
  const LEAD_TS = "1793400000.000100";
  const yelpLead = {
    ts: LEAD_TS,
    text: "=== New Yelp Lead ===\nCaller: Mike R. ( abc@messaging.yelp.com )",
    blocks: [{ type: "section", text: { type: "mrkdwn", text: "..." } }],
  };
  const reply = (text, extra = {}) => ({
    body: {
      event: {
        type: "message",
        channel: CALLS,
        user: "U1",
        ts: "1793400100.000200",
        thread_ts: LEAD_TS,
        text,
        ...extra,
      },
    },
  });

  beforeEach(() => {
    delete process.env.SLACK_CALL_LOGS;
    postMessageMock.mockResolvedValue({ ok: true });
    historyMock.mockResolvedValue({ messages: [yelpLead] });
    listChannelsMock.mockResolvedValue({
      channels: [{ name: "calls", id: CALLS }],
    });
  });

  test("doesn't look up threads outside the contacts channel", async () => {
    await handleEvent(
      reply("Customer sent their number: (404) 555-0123", {
        channel: "C0OTHER",
      }),
    );

    expect(historyMock).not.toHaveBeenCalled();
    expect(postMessageMock).not.toHaveBeenCalled();
  });

  test("replies in the thread with Call and Text buttons for the number", async () => {
    await handleEvent(reply("Customer sent their number: (404) 555-0123"));

    expect(postMessageMock).toHaveBeenCalledTimes(1);
    const post = postMessageMock.mock.calls[0][0];
    expect(post.channel).toBe(CALLS);
    expect(post.thread_ts).toBe(LEAD_TS);
    expect(post.text).toContain("(404) 555-0123");
    const buttons = post.blocks.find((b) => b.type === "actions").elements;
    expect(buttons.map((b) => [b.action_id, b.value])).toEqual([
      ["outbound-call-0", "+14045550123"],
      ["outbound-text-0", "+14045550123"],
    ]);
  });

  test("reads a number Slack turned into a tel link", async () => {
    await handleEvent(reply("<tel:4045550123|404-555-0123>"));

    expect(postMessageMock.mock.calls[0][0].text).toContain("(404) 555-0123");
  });

  test("ignores numbers in threads that aren't Yelp leads", async () => {
    historyMock.mockResolvedValue({
      messages: [{ ts: LEAD_TS, text: "=== New Jobber Request ===" }],
    });

    await handleEvent(reply("404-555-0123"));

    expect(postMessageMock).not.toHaveBeenCalled();
  });

  test("ignores the bot's own posts, so it doesn't answer itself", async () => {
    await handleEvent(
      reply("Phone number for this lead: (404) 555-0123", {
        subtype: "bot_message",
        bot_id: "B1",
      }),
    );

    expect(historyMock).not.toHaveBeenCalled();
    expect(postMessageMock).not.toHaveBeenCalled();
  });

  test("skips a number the lead already has buttons for", async () => {
    historyMock.mockResolvedValue({
      messages: [
        {
          ...yelpLead,
          blocks: [
            {
              type: "actions",
              elements: [
                { action_id: "outbound-call-0", value: "(404) 555-0123" },
              ],
            },
          ],
        },
      ],
    });

    await handleEvent(reply("404.555.0123"));

    expect(postMessageMock).not.toHaveBeenCalled();
  });

  test("messages without a phone number don't look up the thread", async () => {
    await handleEvent(reply("Asked them for a number on Yelp, job #12345"));

    expect(historyMock).not.toHaveBeenCalled();
  });
});
