import Slack from "@slack/bolt";
import * as crypto from "crypto";
import * as Jobber from "./Jobber.js";
import { interleave, normalizePhoneNumber, toE164 } from "../DataUtilities.js";
import events from "../events.js";
import * as Sentry from "@sentry/node";
import { findUserInvoices, findUserJobs } from "./Jobber.js";
import prisma from "../prismaClient.js";
import Contact, { YELP_LEAD_TYPE } from "../contact.js";
import * as CallRail from "./CallRail.js";
import { deliverWebsiteContact } from "./WebsiteContact.js";
import {
  callEmployeeThenCustomer,
  getOrAssignEmployeeNumber,
  returnAssignedPhoneNumbers,
  textCustomer,
  unassignNumber,
  updateTwilioContact,
  updateTwilioContactTs,
} from "./Twilio.js";
import fetch from "node-fetch";
import { hostFile } from "../mediaStore.js";
import { transcribeDualChannel } from "./Deepgram.js";
import { analyzeConversation } from "./OpenAI.js";
import {
  callIdFromCallRailMessage,
  markCallBadLead,
} from "./CallRailBadLead.js";

const slackCallChannelName = process.env.SLACK_CHANNEL || "calls";

/**
 * File types staff may attach to a text in the Slack modals. `mov` is what an
 * iPhone records; Twilio accepts it as video/quicktime.
 */
const MMS_FILE_TYPES = ["jpg", "jpeg", "png", "gif", "mp4", "mov", "pdf"];

const app = new Slack.App({
  signingSecret: process.env.SLACK_SIGNING_SECRET || "",
  token: process.env.SLACK_TOKEN || "",
});

// Log into Slack and such
(async () => {
  // Start your app
  await app.start(3000);

  console.info("Slack: Logged into Slack!");
})();

/**
 * Resolves a channel ID (C..., G...) or channel name ("calls" or "#calls") to an ID.
 * @param {string} channelOrName
 * @returns {Promise<string | null>}
 */
async function resolveChannelId(channelOrName) {
  if (!channelOrName) throw new Error("Missing Slack channel");

  // If it already looks like an ID, keep it.
  if (/^[CGD][A-Z0-9]{8,}$/.test(channelOrName)) return channelOrName;

  const result = await app.client.conversations.list();
  const channels = result.channels;

  const channel = channels.find((ch) => ch.name === channelOrName);

  if (channel) {
    return channel.id;
  } else {
    return null;
  }
}

/**
 * Checks whether the user is an admin or owner in the workspace.
 * @param {string} userId
 * @returns {Promise<boolean>}
 */
async function isUserAdmin(userId) {
  const userInfo = await app.client.users.info({
    user: userId,
  });

  return userInfo?.user?.is_admin || userInfo?.user?.is_owner || false;
}

/**
 * Finds a Slack user by phone number using profile fields.
 * @param {string} phoneNumber
 * @returns {Promise<any | null>} Slack user object or null if not found.
 */
export async function resolveUserByPhoneNumber(phoneNumber) {
  console.log(`SlackBot: Resolving user for phone number ${phoneNumber}`);

  const normalize = (value) => {
    if (!value) return null;
    try {
      return toE164(value);
    } catch {
      return String(value).replace(/[^\d+]/g, "");
    }
  };

  const target = normalize(phoneNumber);
  if (!target) return null;

  try {
    let cursor;
    do {
      const resp = await app.client.users.list({
        limit: 200,
        cursor: cursor,
      });

      if (!resp?.ok) {
        console.warn(
          `SlackBot: users.list failed: ${resp?.error || "unknown_error"}`,
        );
        return null;
      }

      const members = resp.members || [];
      for (const member of members) {
        // Skip deleted users and bots/app users
        if (!member || member.deleted || member.is_bot || member.is_app_user) {
          continue;
        }

        let userResponse = await app.client.users.profile.get({
          user: member.id,
        });

        const profile = userResponse?.profile || {};

        // Standard Slack profile phone field
        let profilePhone = normalize(profile?.phone);

        if (profilePhone === target) {
          console.log(
            `SlackBot: Found matching Slack user ${member.id} for phone ${target}`,
          );
          return member;
        }

        // Another Slack profile phone field
        profilePhone = normalize(profile?.fields?.Xf03M22Q81Q8?.value);

        if (profilePhone === target) {
          console.log(
            `SlackBot: Found matching Slack user ${member.id} for phone ${target}`,
          );
          return member;
        }
      }

      cursor = resp?.response_metadata?.next_cursor || null;
    } while (cursor);

    console.log(`SlackBot: No Slack user matched phone number ${target}`);
    return null;
  } catch (error) {
    Sentry.captureException(error);
    console.error("SlackBot: resolveUserByPhoneNumber failed", error);
    return null;
  }
}

/**
 * Tells someone with no phone on their Slack profile that they can't call or
 * text customers until they add one. Used where there's no channel to post an
 * ephemeral message in, like the App Home buttons.
 * @param {string} triggerId - From the interaction
 * @param {string} action - What was blocked, e.g. "start the call"
 * @returns {Promise<void>}
 */
async function openPhoneRequiredModal(triggerId, action) {
  await app.client.views.open({
    trigger_id: triggerId,
    view: {
      type: "modal",
      title: { type: "plain_text", text: "Phone number needed" },
      close: { type: "plain_text", text: "OK" },
      blocks: [
        {
          type: "section",
          text: {
            type: "mrkdwn",
            text: `I couldn't ${action} because your Slack profile doesn't have a valid phone number. Add one in Slack profile settings and try again.`,
          },
        },
      ],
    },
  });
}

/**
 * Publishes the app home view for a user.
 * @param {string} user_id
 * @returns {Promise<void>}
 */
async function publishHome(user_id) {
  const assignedNumbers = await returnAssignedPhoneNumbers();

  const assignedNumbersRows = [];

  const isAdmin = await isUserAdmin(user_id);

  assignedNumbersRows.push(
    {
      type: "divider",
    },
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: "*Assigned Phone Numbers*",
      },
    },
  );

  for (const number of assignedNumbers) {
    assignedNumbersRows.push({
      type: "divider",
    });

    let assignedNumbersControls = [];
    if (isAdmin) {
      assignedNumbersControls = {
        // TODO: Allow manual assignment of users
        accessory: {
          type: "button",
          text: {
            type: "plain_text",
            text: "Unassign User",
          },
          value: number.id,
          action_id: "unassign-number-0",
        },
      };
    }

    let assignedEmployee = "Couldn't Find User";
    if (!number.assignedEmployee && !number.assignedEmployeeNumber) {
      assignedEmployee = "Unassigned";
    } else {
      assignedEmployee = `<@${number.assignedEmployee}>`;
    }

    assignedNumbersRows.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: `*${number.phoneNumber}*\n*Assigned to:* ${assignedEmployee}`,
      },
      ...assignedNumbersControls,
    });
  }

  const homeBlocks = [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: "*Welcome!*\nThis is the home for Plumb-All's Slack Integration.",
      },
    },
    {
      type: "divider",
    },
    {
      type: "actions",
      elements: [
        {
          type: "button",
          text: {
            type: "plain_text",
            text: "Get open jobs as message",
            emoji: true,
          },
          value: "get_open_jobs",
          action_id: "get-open-jobs-0",
        },
        {
          type: "button",
          text: {
            type: "plain_text",
            text: "Get my jobs",
            emoji: true,
          },
          value: "get_my_jobs",
          action_id: "get-my-jobs-0",
        },
        {
          type: "button",
          text: {
            type: "plain_text",
            text: "Get my invoices",
            emoji: true,
          },
          value: "get_my_invoices",
          action_id: "get-my-invoices-0",
        },
      ],
    },
    {
      type: "divider",
    },
    {
      type: "actions",
      elements: [
        {
          type: "button",
          text: {
            type: "plain_text",
            text: "Make a call",
            emoji: true,
          },
          value: "new_outbound_call",
          action_id: "new-outbound-call-0",
        },
        {
          type: "button",
          text: {
            type: "plain_text",
            text: "Send a text",
            emoji: true,
          },
          value: "new_outbound_sms",
          action_id: "new-outbound-sms-0",
        },
      ],
    },
    ...assignedNumbersRows,
  ];

  await app.client.views.publish({
    user_id: user_id,
    view: {
      type: "home",
      title: {
        type: "plain_text",
        text: "Home",
      },
      blocks: homeBlocks,
    },
  });
}

/**
 * Sends a plain-text message to Slack.
 * @param {string} message
 * @param {string} username
 * @param {string} [channelName=slackCallChannelName]
 * @returns {Promise<any | null>} Slack API result or null on failure.
 */
async function sendMessage(
  message,
  username,
  channelName = slackCallChannelName,
) {
  console.info(message);

  try {
    const result = await app.client.chat.postMessage({
      channel: channelName,
      text: message,
      unfurl_links: false,
      username: username,
      icon_url:
        "https://plumb-all.com/wp-content/uploads/2018/08/cropped-icon.png",
    });

    console.info("Slack: Sent Message to Slack!");
    return result;
  } catch (error) {
    Sentry.captureException(error);
    console.error(error);
    return null;
  }
}
events.on("slackbot-send-message", sendMessage);

/**
 * Sends a direct message to a Slack user by user ID.
 * @param {string} userId
 * @param {string} message
 * @returns {Promise<any | null>}
 */
export async function sendDirectMessage(userId, message) {
  if (!userId || !message) {
    console.warn("Slack: sendDirectMessage missing userId or message");
    return null;
  }

  try {
    const dm = await app.client.conversations.open({
      users: userId,
    });

    const channelId = dm?.channel?.id;
    if (!channelId) {
      console.warn("Slack: Failed to open DM channel", dm);
      return null;
    }

    const result = await app.client.chat.postMessage({
      channel: channelId,
      text: message,
      unfurl_links: false,
    });

    console.info(`Slack: Sent DM to ${userId}`);
    return result;
  } catch (error) {
    Sentry.captureException(error);
    console.error("Slack: sendDirectMessage failed", error);
    return null;
  }
}
events.on("slack-direct-message", sendDirectMessage);

/**
 * Sends a block-based message to Slack.
 * @param {string} text - Plain-text fallback for notifications and screen readers.
 * @param {Array<object>} blocks
 * @param {string} username
 * @param {string | null} [threadTs=null]
 * @param {string} [channelName=slackCallChannelName]
 * @returns {Promise<any | null>} Slack API result or null on failure.
 */
export async function sendMessageBlocks(
  text,
  blocks,
  username,
  threadTs = null,
  channelName = slackCallChannelName,
) {
  try {
    const result = await app.client.chat.postMessage({
      channel: channelName,
      text: text,
      blocks: blocks,
      unfurl_links: false,
      username: username,
      thread_ts: threadTs ?? undefined,
      icon_url:
        "https://plumb-all.com/wp-content/uploads/2018/08/cropped-icon.png",
    });

    console.info("Slack: Sent Message to Slack!");
    return result;
  } catch (error) {
    Sentry.captureException(error);
    console.error(error);
    return null;
  }
}
events.on("slackbot-send-message-blocks", sendMessageBlocks);

/**
 * Uploads a file to Slack and optionally creates a thread to attach it to.
 * @param {Buffer} fileBuffer
 * @param {string} fileName
 * @param {string} title
 * @param {string} initialComment
 * @param {string} [channelName=slackCallChannelName]
 * @param {string | null} [threadTs=null]
 * @param {Array<object> | null} [blocks=null] - Optional blocks to create a thread.
 * @param {string | null} [threadText=null] - Plain-text fallback when blocks create a thread.
 * @param {any | null} [call=null] - Call metadata used to update thread id.
 * @param {((result: any | null) => void) | null} [onDone=null] - Called with
 *   the upload result, or null if it failed, once the upload has finished.
 * @returns {Promise<any | null>}
 */
export async function uploadFile(
  fileBuffer,
  fileName,
  title,
  initialComment,
  channelName = slackCallChannelName,
  threadTs = null,
  blocks = null,
  threadText = null,
  call = null,
  onDone = null,
) {
  let outcome = null;
  try {
    const channelId = await resolveChannelId(channelName);

    // If there isn't a thread for this, create the thread
    let message;
    if (blocks) {
      message = await app.client.chat.postMessage({
        channel: channelName,
        text: threadText,
        blocks: blocks,
        unfurl_links: false,
        username: "Call Contact",
        icon_url:
          "https://plumb-all.com/wp-content/uploads/2018/08/cropped-icon.png",
      });
      threadTs = message.ts;

      await updateTwilioContactTs(call, threadTs);
    }

    const uploadParams = {
      channel_id: channelId,
      thread_ts: threadTs,
      filename: fileName,
      title: title,
      file: fileBuffer,
      initial_comment: initialComment,
    };

    let result;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        result = await app.client.files.uploadV2(uploadParams);
        break;
      } catch (uploadError) {
        if (uploadError.data?.error === "file_update_failed" && attempt < 2) {
          console.warn(
            `Slack: file_update_failed on attempt ${attempt + 1}, retrying...`,
          );
          await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
          continue;
        }
        throw uploadError;
      }
    }

    console.info("Slack: Uploaded file to Slack!");

    outcome = result;
    return result;
  } catch (error) {
    Sentry.captureException(error);
    console.error(error);

    return null;
  } finally {
    onDone?.(outcome);
  }
}
events.on("slackbot-upload-file", uploadFile);

/**
 * Builds the Call and Text buttons for a customer's phone number.
 * @param {string} phone
 * @returns {object} An actions block
 */
function callTextButtons(phone) {
  return {
    type: "actions",
    elements: [
      {
        type: "button",
        text: {
          type: "plain_text",
          text: "Call",
        },
        style: "primary",
        value: phone,
        action_id: "outbound-call-0",
      },
      {
        type: "button",
        text: {
          type: "plain_text",
          text: "Text",
        },
        value: phone,
        action_id: "outbound-text-0",
      },
    ],
  };
}

/**
 * Sends a contact message with call/text actions to Slack.
 * @param {{messageToSend: () => string, phone: string}} contact
 * @param {string} username
 * @param {string} [channelName=slackCallChannelName]
 * @param {string | null} [thread_ts=null]
 * @returns {Promise<{ts: string, channel: string}|null>} The channel ID and
 *   timestamp of the post, or null if it couldn't be posted. Never throws.
 */
export async function sendContactMessage(
  contact,
  username,
  channelName = slackCallChannelName,
  thread_ts = null,
) {
  console.info(contact.messageToSend());

  try {
    const blocks = [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: contact.messageToSend(),
        },
      },
    ];
    // Call/Text buttons need a phone number (e.g. Jobber requests can have only an email)
    if (contact.phone) {
      blocks.push(
        {
          type: "divider",
        },
        callTextButtons(contact.phone),
      );
    }
    const posted = await app.client.chat.postMessage({
      channel: channelName,
      text: contact.messageToSend(),
      thread_ts: thread_ts ?? undefined,
      blocks: blocks,
      unfurl_links: false,
      username: username,
      icon_url:
        "https://plumb-all.com/wp-content/uploads/2018/08/cropped-icon.png",
    });

    console.info("Slack: Sent Message to Slack!");

    // Photos that came with the contact go in the post's thread
    for (const image of contact.images ?? []) {
      const uploaded = await uploadFile(
        image.buffer,
        image.filename,
        image.filename,
        "Photo from the customer",
        channelName,
        posted?.ts,
      );
      if (!uploaded && image.sourceUrl) {
        await app.client.chat.postMessage({
          channel: channelName,
          thread_ts: posted?.ts,
          text: `Couldn't attach a photo: ${image.sourceUrl}`,
          unfurl_links: false,
        });
      }
    }

    return { ts: posted.ts, channel: posted.channel };
  } catch (error) {
    Sentry.captureException(error);
    console.error(error);
    return null;
  }
}
events.on("slackbot-send-contact", sendContactMessage);

/**
 * Finds the Slack post for a booking request by its Jobber link, looking back
 * through the channel's recent messages.
 * @param {string} channelId
 * @param {string} jobberUrl
 * @returns {Promise<string|null>} The post's ts, or null if it isn't found
 */
async function findBookingPost(channelId, jobberUrl) {
  let cursor;
  for (let page = 0; page < 3; page++) {
    const result = await app.client.conversations.history({
      channel: channelId,
      limit: 200,
      cursor,
    });
    const post = (result.messages ?? []).find(
      (m) =>
        m.text?.includes(jobberUrl) &&
        // The original post, urgent or not, and not an earlier update
        /New (URGENT )?AI Agent Booking Request/.test(m.text),
    );
    if (post) return post.ts;
    cursor = result.response_metadata?.next_cursor;
    if (!cursor) break;
  }
  return null;
}

/**
 * Adds an update (more context, photos) to a booking request as replies in the
 * thread of its original post. If that post can't be found, the update is
 * posted on its own instead, so staff still see it.
 * @param {object} params
 * @param {string|null} params.jobberUrl The request's Jobber link, which is in its post
 * @param {string|null} params.text What to say in the thread, if anything
 * @param {Array<{buffer: Buffer, filename: string, sourceUrl?: string}>} params.images Photos to attach
 * @param {Contact} params.fallbackContact What to post on its own if the original isn't found
 * @returns {Promise<void>}
 */
async function sendBookingUpdate({ jobberUrl, text, images, fallbackContact }) {
  try {
    let threadTs = null;
    const channelId = await resolveChannelId(slackCallChannelName);
    if (jobberUrl && channelId) {
      threadTs = await findBookingPost(channelId, jobberUrl);
    }
    if (!threadTs) {
      console.warn(
        "Slack: Original booking post not found, posting the update on its own",
      );
      await sendContactMessage(fallbackContact, "AI Agent Booking Update");
      return;
    }

    if (text) {
      await app.client.chat.postMessage({
        channel: slackCallChannelName,
        thread_ts: threadTs,
        text,
        unfurl_links: false,
        username: "AI Agent Booking Update",
        icon_url:
          "https://plumb-all.com/wp-content/uploads/2018/08/cropped-icon.png",
      });
    }
    for (const image of images ?? []) {
      const uploaded = await uploadFile(
        image.buffer,
        image.filename,
        image.filename,
        "Photo from the customer",
        slackCallChannelName,
        threadTs,
      );
      if (!uploaded && image.sourceUrl) {
        await app.client.chat.postMessage({
          channel: slackCallChannelName,
          thread_ts: threadTs,
          text: `Couldn't attach a photo: ${image.sourceUrl}`,
          unfurl_links: false,
        });
      }
    }
  } catch (error) {
    Sentry.captureException(error);
    console.error(error);
  }
}
events.on("slackbot-send-booking-update", sendBookingUpdate);

/**
 * Validates inputs and starts the outbound call flow, returning a user message.
 * @param {{userId: string, employeePhoneNumber: string, rawCustomerNumber: string}} params
 * @returns {Promise<{ok: boolean, userMessage: string}>}
 */
async function startOutboundCallFlow({
  userId,
  employeePhoneNumber,
  rawCustomerNumber,
}) {
  if (!rawCustomerNumber) {
    return {
      ok: false,
      userMessage:
        "I couldn't start the call because the phone number was missing.",
    };
  }

  if (!employeePhoneNumber) {
    return {
      ok: false,
      userMessage:
        "I couldn't start the call because your Slack profile doesn't have a valid phone number. Add one in Slack profile settings and try again.",
    };
  }

  // toE164 returns null for a number it can't read
  const customerPhoneNumber = toE164(rawCustomerNumber);
  if (!customerPhoneNumber) {
    return {
      ok: false,
      userMessage:
        "I couldn't start the call because the phone number looked invalid. Try again with a valid phone number.",
    };
  }

  try {
    // Always create a new thread for each outbound call so recordings
    // don't end up in an old thread from a previous contact
    const outboundCallText = `Outbound call requested by <@${userId}> to ${customerPhoneNumber}`;
    const outboundBlocks = [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: outboundCallText,
        },
      },
      {
        type: "divider",
      },
      {
        type: "actions",
        elements: [
          {
            type: "button",
            text: {
              type: "plain_text",
              text: "Call",
            },
            style: "primary",
            value: customerPhoneNumber,
            action_id: "outbound-call-0",
          },
          {
            type: "button",
            text: {
              type: "plain_text",
              text: "Text",
            },
            value: customerPhoneNumber,
            action_id: "outbound-text-0",
          },
        ],
      },
    ];

    const slackMessage = await sendMessageBlocks(
      outboundCallText,
      outboundBlocks,
      "New Call Bot",
      null,
      process.env.SLACK_CHANNEL || slackCallChannelName,
    );

    let slackThreadId = slackMessage?.ts || null;

    const assignedTwilioNumber =
      await getOrAssignEmployeeNumber(employeePhoneNumber);

    await updateTwilioContact(
      customerPhoneNumber,
      assignedTwilioNumber.phoneNumber,
      slackThreadId,
    );

    const sid = await callEmployeeThenCustomer(
      employeePhoneNumber,
      customerPhoneNumber,
      slackThreadId,
    );

    return {
      ok: true,
      userMessage: `Placing your call now to ${customerPhoneNumber}. (ref: ${sid})`,
    };
  } catch (e) {
    Sentry.captureException(e);
    console.error("Slack: outbound call failed", e);

    return {
      ok: false,
      userMessage:
        "Sorry — the outbound call failed to start. Please try again, or contact an admin.",
    };
  }
}

/**
 * Validates inputs and starts the outbound SMS flow, returning a user message.
 * If no existing contact thread exists, posts an "Outbound SMS" card to the calls channel.
 * @param {{userId: string, employeePhoneNumber: string, rawCustomerNumber: string, smsMessage: string, mediaUrl?: string|null}} params
 * @returns {Promise<{ok: boolean, userMessage: string}>}
 */
async function startOutboundSmsFlow({
  userId,
  employeePhoneNumber,
  rawCustomerNumber,
  smsMessage,
  mediaUrl = null,
}) {
  if (!rawCustomerNumber) {
    return {
      ok: false,
      userMessage:
        "I couldn't send the SMS because the phone number was missing.",
    };
  }

  if (!employeePhoneNumber) {
    return {
      ok: false,
      userMessage:
        "I couldn't send the SMS because your Slack profile doesn't have a valid phone number. Add one in Slack profile settings and try again.",
    };
  }

  // toE164 returns null for a number it can't read
  const customerPhoneNumber = toE164(rawCustomerNumber);
  if (!customerPhoneNumber) {
    return {
      ok: false,
      userMessage:
        "I couldn't send the SMS because the phone number looked invalid. Try again with a valid phone number.",
    };
  }

  try {
    let slackThreadId;
    const existingContact = await prisma.twilioContact.findUnique({
      where: { id: customerPhoneNumber },
    });

    if (existingContact) {
      slackThreadId = existingContact.slackThreadId || null;
    } else {
      const outboundSmsText = `Outbound SMS sent by <@${userId}> to ${customerPhoneNumber}`;
      const outboundBlocks = [
        {
          type: "section",
          text: {
            type: "mrkdwn",
            text: outboundSmsText,
          },
        },
        {
          type: "divider",
        },
        {
          type: "actions",
          elements: [
            {
              type: "button",
              text: {
                type: "plain_text",
                text: "Call",
              },
              style: "primary",
              value: customerPhoneNumber,
              action_id: "outbound-call-0",
            },
            {
              type: "button",
              text: {
                type: "plain_text",
                text: "Text",
              },
              value: customerPhoneNumber,
              action_id: "outbound-text-0",
            },
          ],
        },
      ];

      const slackMessage = await sendMessageBlocks(
        outboundSmsText,
        outboundBlocks,
        "New Call Bot",
        null,
        process.env.SLACK_CHANNEL || slackCallChannelName,
      );

      slackThreadId = slackMessage?.ts || null;

      const assignedTwilioNumber =
        await getOrAssignEmployeeNumber(employeePhoneNumber);

      await updateTwilioContact(
        customerPhoneNumber,
        assignedTwilioNumber.phoneNumber,
        slackThreadId,
      );
    }

    await textCustomer(
      customerPhoneNumber,
      employeePhoneNumber,
      smsMessage,
      slackThreadId,
      mediaUrl,
    );

    return {
      ok: true,
      userMessage: `SMS sent to ${customerPhoneNumber}.`,
    };
  } catch (e) {
    Sentry.captureException(e);
    console.error("Slack: outbound SMS failed", e);

    return {
      ok: false,
      userMessage:
        "Sorry — the outbound SMS failed to send. Please try again, or contact an admin.",
    };
  }
}

/**
 * Posts a threaded reply with blocks using the original event data.
 * @param {{channel: string, ts: string}} event
 * @param {string} rawMessage
 * @param {Array<object>} blocks
 * @returns {Promise<void>}
 */
async function sendReplyRawMessageBlocks(event, rawMessage, blocks) {
  try {
    await app.client.chat.postMessage({
      // Needed to reply in a thread
      channel: event.channel,
      thread_ts: event.ts,

      // The text to display if the attachments can't be
      text: rawMessage,

      // The blocks to send
      blocks: blocks,
      unfurl_links: false,

      // Display account to use
      username: "Jobber References",
      icon_url:
        "https://plumb-all.com/wp-content/uploads/2018/08/cropped-icon.png",
    });

    console.info("Slack: Linked references in message!");
  } catch (error) {
    Sentry.captureException(error);
    console.error(error);
  }
}

/**
 * Fetches a single message by channel id and timestamp.
 * @param {string} id
 * @param {string} ts
 * @returns {Promise<any>}
 */
async function fetchMessage(id, ts) {
  try {
    // Call the conversations.history method using the built-in WebClient
    const result = await app.client.conversations.history({
      // The token you used to initialize your app
      token: process.env.SLACK_TOKEN || "",
      channel: id,
      // In a more realistic app, you may store ts data in a db
      latest: ts,
      // Limit results
      inclusive: true,
      limit: 1,
    });

    // There should only be one result (stored in the zeroth index)
    // Return the message
    return result.messages[0];
  } catch (error) {
    Sentry.captureException(error);
    console.error(error);
  }
}

/**
 * Adds Call and Text buttons when someone posts a phone number in a Yelp
 * lead's thread. Yelp leads often come in without one, and it's shared in the
 * thread once the customer gives it.
 * @param {{text?: string, ts: string, thread_ts?: string, channel: string, bot_id?: string}} event
 * @returns {Promise<void>}
 */
async function offerYelpLeadPhone(event) {
  if (!event.thread_ts || event.thread_ts === event.ts || event.bot_id) {
    return;
  }

  const match = event.text?.match(
    /(?<!\d)(?:\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}(?!\d)/,
  );
  const phone = toE164(match?.[0]);
  if (!phone) {
    return;
  }

  try {
    // Yelp leads are only posted in the contacts channel. Looking up the
    // thread's first message anywhere else is pointless, and fails in channels
    // the bot can't read the history of (Slack answers channel_not_found).
    const contactsChannelId = await resolveChannelId(slackCallChannelName);
    if (event.channel !== contactsChannelId) {
      return;
    }

    const lead = await fetchMessage(event.channel, event.thread_ts);
    if (
      lead?.ts !== event.thread_ts ||
      !lead.text?.startsWith(`=== New ${YELP_LEAD_TYPE} ===`)
    ) {
      return;
    }

    // The lead came in with this phone, so it already has the buttons
    const leadPhones = (lead.blocks ?? [])
      .flatMap((block) => block.elements ?? [])
      .map((element) => toE164(element.value));
    if (leadPhones.includes(phone)) {
      return;
    }

    const text = `Phone number for this lead: ${normalizePhoneNumber(phone)}`;
    await sendMessageBlocks(
      text,
      [
        {
          type: "section",
          text: {
            type: "mrkdwn",
            text: text,
          },
        },
        callTextButtons(phone),
      ],
      `${YELP_LEAD_TYPE} Contact`,
      event.thread_ts,
      event.channel,
    );
  } catch (error) {
    Sentry.captureException(error);
    console.error("Slack: Couldn't add buttons for a Yelp lead's phone", error);
  }
}

/**
 * Detects Jobber references in a message and replies in-thread with details.
 * @param {{user: string, text: string, channel: string, ts: string}} event
 * @returns {Promise<void>}
 */
async function unfurlMessage(event) {
  // Skip DMs and group DMs — the bot can't post into other people's conversations
  if (event.channel_type === "im" || event.channel_type === "mpim") {
    return;
  }

  if (!event.text) return;

  console.info(`Slack: Message created!\n\t${event.user}\n\t${event.text}`);

  // The found Quotes, Jobs, and Invoices get stored here
  let needToUnfurl = {
    quotes: [],
    jobs: [],
    invoices: [],
  };

  // The blocks to render in the message in Slack
  let blocks = [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: "Found these Jobber items referenced:",
      },
    },
  ];

  // Check for Jobber URLs (e.g. https://secure.getjobber.com/invoices/152385939, jobs are /work_orders/)
  // Parse these before stripping URLs from the text
  let jobberUrls = event.text.matchAll(
    /https:\/\/secure\.getjobber\.com\/(invoices|jobs|work_orders|quotes)\/(\d+)/gi,
  );
  for (let match of jobberUrls) {
    let type = match[1].toLowerCase();
    let numericId = match[2];
    let graphqlId = Buffer.from(numericId).toString("base64");

    try {
      switch (type) {
        case "invoices": {
          let invoice = await Jobber.getInvoiceData(graphqlId);
          if (invoice) needToUnfurl.invoices.push(invoice);
          break;
        }
        case "jobs":
        case "work_orders": {
          let job = await Jobber.getJobData(graphqlId);
          if (job) needToUnfurl.jobs.push(job);
          break;
        }
        case "quotes": {
          let quote = await Jobber.getQuoteData(graphqlId);
          if (quote) needToUnfurl.quotes.push(quote);
          break;
        }
      }
    } catch (e) {
      console.error(
        `Slack: Failed to look up Jobber URL ${match[0]}:`,
        e.message,
      );
      Sentry.captureException(e);
    }
  }

  // Check for references in multiple formats and add them to `needToUnfurl`
  // Remove user references and URLs first, as they can cause false positive matches
  let tmp = event.text.replace(/<@.{11}>/gi, "");
  tmp = tmp.replace(/<[^>]+>/g, "");
  // - Q#[number], J#[number], I#[number] (single letter requires #)
  // - Quote [number], Job [number], Invoice [number]
  // - Quote #[number], Job #[number], Invoice #[number]
  tmp = tmp.match(/\b(?:(QUOTE|JOB|INVOICE) *#? *(\d+)|(Q|J|I)#+ *(\d+))/gi);
  if (tmp) {
    for (let i = 0; i < tmp.length; i++) {
      let number = tmp[i].match(/\d+/g)[0];

      // Check what type this references, and push it into the proper array
      // Each lookup is wrapped in try/catch so one failure doesn't stop the rest
      try {
        switch (tmp[i][0]) {
          case "Q":
          case "q":
            let quote = await Jobber.getQuoteSearchData("quoteNumber", number);
            needToUnfurl.quotes.push(quote);
            break;
          case "J":
          case "j":
            let job = await Jobber.getJobSearchData(number);
            needToUnfurl.jobs.push(job);
            break;
          case "I":
          case "i":
            let invoice = await Jobber.getInvoiceSearchData(number);
            needToUnfurl.invoices.push(invoice);
            break;
          default:
            console.warn(
              `Slack: Didn't push unfurl reference into array. String didn't start with [QqJjIi]: ${tmp[i]}`,
            );
            break;
        }
      } catch (e) {
        console.error(
          `Slack: Failed to look up reference ${tmp[i]}:`,
          e.message,
        );
        Sentry.captureException(e);
      }
    }
  }

  if (!(
    needToUnfurl.quotes.length === 0 &&
    needToUnfurl.jobs.length === 0 &&
    needToUnfurl.invoices.length === 0
  )) {
    // Unfurl found references
    for (let i = 0; i < needToUnfurl.quotes.length; i++) {
      if (needToUnfurl.quotes[i] !== null) {
        let dateTime = new Date(needToUnfurl.quotes[i].createdAt);
        let dateToPrint = `${dateTime.toLocaleDateString()} ${dateTime.toLocaleTimeString()}`;
        let total = needToUnfurl.quotes[i].amounts.total;
        let totalToPrint = total.toLocaleString("en-US", {
          style: "currency",
          currency: "USD",
        });
        blocks.push({
          type: "section",
          text: {
            type: "mrkdwn",
            text: `*Quote #${needToUnfurl.quotes[i].quoteNumber}*\n*Client:* ${needToUnfurl.quotes[i].client.name}\n*Total:* ${totalToPrint}\n*Date:* ${dateToPrint}`,
          },
          accessory: {
            type: "button",
            text: {
              type: "plain_text",
              emoji: true,
              text: ":globe_with_meridians: View",
            },
            url: needToUnfurl.quotes[i].jobberWebUri,
            action_id: "open-jobber-link",
          },
        });
      }
    }
    for (let i = 0; i < needToUnfurl.jobs.length; i++) {
      if (needToUnfurl.jobs[i] !== null) {
        let dateTime = new Date(needToUnfurl.jobs[i].createdAt);
        let dateToPrint = `${dateTime.toLocaleDateString()} ${dateTime.toLocaleTimeString()}`;
        let total = needToUnfurl.jobs[i].total;
        let totalToPrint = total.toLocaleString("en-US", {
          style: "currency",
          currency: "USD",
        });
        blocks.push({
          type: "section",
          text: {
            type: "mrkdwn",
            text: `*Job #${needToUnfurl.jobs[i].jobNumber}*\n*Client:* ${needToUnfurl.jobs[i].client.name}\n*Total:* ${totalToPrint}\n*Date:* ${dateToPrint}`,
          },
          accessory: {
            type: "button",
            text: {
              type: "plain_text",
              emoji: true,
              text: ":globe_with_meridians: View",
            },
            url: needToUnfurl.jobs[i].jobberWebUri,
            action_id: "open-jobber-link",
          },
        });
      }
    }
    for (let i = 0; i < needToUnfurl.invoices.length; i++) {
      if (needToUnfurl.invoices[i] !== null) {
        let dateTime = new Date(needToUnfurl.invoices[i].createdAt);
        let dateToPrint = `${dateTime.toLocaleDateString()} ${dateTime.toLocaleTimeString()}`;
        let total = needToUnfurl.invoices[i].amounts.total;
        let totalToPrint = total.toLocaleString("en-US", {
          style: "currency",
          currency: "USD",
        });
        blocks.push({
          type: "section",
          text: {
            type: "mrkdwn",
            text: `*Invoice #${needToUnfurl.invoices[i].invoiceNumber}*\n*Client:* ${needToUnfurl.invoices[i].client.name}\n*Total:* ${totalToPrint}\n*Date:* ${dateToPrint}`,
          },
          accessory: {
            type: "button",
            text: {
              type: "plain_text",
              emoji: true,
              text: ":globe_with_meridians: View",
            },
            url: needToUnfurl.invoices[i].jobberWebUri,
            action_id: "open-jobber-link",
          },
        });
      }
    }

    // Add dividers in between elements
    blocks = interleave(blocks, {
      type: "divider",
    });

    if (blocks.length > 1) {
      await sendReplyRawMessageBlocks(
        event,
        `Found references to these Jobber items:`,
        blocks,
      );

      console.info(`Slack: Found references to Jobber item. Linked.`);
    } else {
      console.info(`Slack: No references in message. Not linked.`);
    }
  }
}

/**
 * Verifies Slack webhook signatures.
 * @param {import("express").Request & {rawBody?: string}} req
 * @param {boolean} [doYouLikeItRaw=false]
 * @returns {boolean}
 */
export function verifyWebhook(req, doYouLikeItRaw = false) {
  if (process.env.DEBUG === "TRUE") {
    return true;
  }

  // Ensure Slack's signature headers exist
  if (
    "x-slack-signature" in req.headers &&
    "x-slack-request-timestamp" in req.headers
  ) {
    // Get the signature
    let slackSignature = req.headers["x-slack-signature"];
    let body = doYouLikeItRaw ? req.rawBody : req.body;
    let timestamp = req.headers["x-slack-request-timestamp"];

    // Verify that this request was signed within the past 5 minutes
    let time = Math.floor(new Date().getTime() / 1000);
    if (Math.abs(time - timestamp) > 300) {
      return false;
    }

    let sigBaseString = "v0:" + timestamp + ":" + body;
    let mySignature =
      "v0=" +
      crypto
        .createHmac("sha256", process.env.SLACK_SIGNING_SECRET)
        .update(sigBaseString, "utf8")
        .digest("hex");

    if (
      crypto.timingSafeEqual(
        Buffer.from(mySignature, "utf8"),
        Buffer.from(slackSignature, "utf8"),
      )
    ) {
      return true;
    }
  }

  // This is not signed properly
  return false;
}

/**
 * Opens a modal with a loading message, then fills it in. A trigger_id expires
 * 3 seconds after the click, and Jobber queries can take longer than that.
 * @param {string} trigger_id
 * @param {{callback_id: string, title: string, loadingText: string, errorText: string}} options
 * @param {() => Promise<Array<object>>} loadBlocks - Builds the modal's blocks
 * @returns {Promise<void>}
 */
async function openModalThenLoad(
  trigger_id,
  { callback_id, title, loadingText, errorText },
  loadBlocks,
) {
  const textBlock = (text) => ({
    type: "section",
    text: { type: "mrkdwn", text },
  });
  const modal = (blocks) => ({
    type: "modal",
    callback_id,
    title: { type: "plain_text", text: title },
    blocks,
  });

  const opened = await app.client.views.open({
    trigger_id,
    view: modal([textBlock(`:hourglass_flowing_sand: ${loadingText}`)]),
  });

  let blocks;
  try {
    blocks = await loadBlocks();
  } catch (e) {
    Sentry.captureException(e);
    console.error(`Slack: Failed to load the ${title} modal:`, e);
    blocks = [textBlock(errorText)];
  }

  await app.client.views.update({
    view_id: opened.view.id,
    hash: opened.view.hash,
    view: modal(blocks),
  });
}

/**
 * Opens a modal showing recent jobs for the user.
 * @param {string} trigger_id
 * @param {string} user
 * @returns {Promise<void>}
 */
async function jobsModal(trigger_id, user) {
  await openModalThenLoad(
    trigger_id,
    {
      callback_id: "open_job_modal",
      title: "Jobs",
      loadingText: "Loading your jobs…",
      errorText:
        "Sorry, I couldn't get your jobs from Jobber. Please try again.",
    },
    () => userJobsBlocks(user),
  );
}

/**
 * Builds the blocks listing the user's recent jobs.
 * @param {string} user
 * @returns {Promise<Array<object>>}
 */
async function userJobsBlocks(user) {
  let jobs = await findUserJobs(user);

  let jobBlocks = [];
  if (jobs.length > 0) {
    for (let job of jobs) {
      if (jobBlocks.length + 2 <= 99) {
        jobBlocks.push({
          type: "divider",
        });
        jobBlocks.push({
          type: "section",
          text: {
            type: "mrkdwn",
            text: `J#${job.jobNumber} ${job.jobStatus === "archived" ? ":white_check_mark:" : ":x:"}\nClient: ${job.client.name}\nTotal: $${job.total}${job.jobberWebUri ? `\n<${job.jobberWebUri}|Open in Jobber>` : ""}`,
          },
        });
      }
    }
  } else {
    jobBlocks.push({
      type: "divider",
    });
    jobBlocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: "No jobs found. Check that your name in Slack matches your name in Jobber",
      },
    });
  }

  return [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: `Here's jobs in the past 30 days found for \`${user}\`.\n:white_check_mark: means that the job is closed\n:x: means that the job isn't closed properly`,
      },
    },
    ...jobBlocks,
  ];
}

/**
 * Opens a modal showing recent invoices for the user.
 * @param {string} trigger_id
 * @param {string} user
 * @returns {Promise<void>}
 */
async function invoicesModal(trigger_id, user) {
  await openModalThenLoad(
    trigger_id,
    {
      callback_id: "open_invoice_modal",
      title: "Invoices",
      loadingText: "Loading your invoices…",
      errorText:
        "Sorry, I couldn't get your invoices from Jobber. Please try again.",
    },
    () => userInvoicesBlocks(user),
  );
}

/**
 * Builds the blocks listing the user's recent invoices.
 * @param {string} user
 * @returns {Promise<Array<object>>}
 */
async function userInvoicesBlocks(user) {
  let invoices = await findUserInvoices(user);

  let invoiceBlocks = [];
  if (invoices.length > 0) {
    for (let invoice of invoices) {
      if (invoiceBlocks.length + 2 <= 99) {
        invoiceBlocks.push({
          type: "divider",
        });
        invoiceBlocks.push({
          type: "section",
          text: {
            type: "mrkdwn",
            text: `I#${invoice.invoiceNumber}\nClient: ${invoice.client.name}\nTotal: $${invoice.amounts.total}${invoice.jobberWebUri ? `\n<${invoice.jobberWebUri}|Open in Jobber>` : ""}`,
          },
        });
      }
    }
  } else {
    invoiceBlocks.push({
      type: "divider",
    });
    invoiceBlocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: "No invoices found. Check that your name in Slack matches your name in Jobber",
      },
    });
  }

  return [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: `Here's invoices in the past 30 days found for \`${user}\``,
      },
    },
    ...invoiceBlocks,
  ];
}

/**
 * Parses a CallRail Slack message into structured data.
 * Raw Slack text uses &gt; for blockquotes and &amp; in URLs.
 * @param {string} text The Slack message text
 * @param {Array<object>} [blocks] The Slack message blocks (SMS message content is in a separate block)
 * @returns {{type: string, name: string|null, phone: string|null, source: string|null, message: string|null}|null}
 */
function parseCallRailMessage(text, blocks) {
  if (!text) return null;

  // Call format (raw Slack text):
  // &gt; *New Call* - <url|Plumb-All> (duration)
  // &gt; From: *Customer Name* +1XXXXXXXXXX
  // &gt; To: *Source Name* +1XXXXXXXXXX
  let callMatch = text.match(/\*New Call\*/);
  if (callMatch) {
    let fromMatch = text.match(/From:\s*\*([^*]*)\*\s*(\+?\d+)/);
    let toMatch = text.match(/To:\s*\*(?:<[^|]*\|)?([^*>]*)>?\*\s*(\+?\d+)/);
    return {
      type: "CallRail Call",
      name: fromMatch ? fromMatch[1].trim() : null,
      phone: fromMatch ? fromMatch[2].trim() : null,
      source: toMatch ? toMatch[1].trim() : null,
      message: null,
    };
  }

  // SMS format (raw Slack text):
  // &gt; *Text Message Received* - Plumb-All
  // &gt;From: *<url|+1XXXXXXXXXX>*
  // &gt;To: *<url|Source Name>*
  // Message content is in a SEPARATE block from CallRail
  let smsMatch = text.match(/\*Text Message Received\*/);
  if (smsMatch) {
    let fromMatch = text.match(/From:\s*\*(?:<[^|]*\|)?(\+?\d+)>?\*/);
    let toMatch = text.match(/To:\s*\*(?:<[^|]*\|)?([^*>]*)>?\*/);

    // Extract message from the second block's text (where CallRail puts it)
    let smsMessage = null;
    if (blocks && blocks.length > 1) {
      let contentBlock = blocks[1]?.text?.text || "";
      // Format: "&gt; *Message Content:*\n&gt; actual message"
      let msgMatch = contentBlock.match(/\*Message Content:\*\n&gt;\s*(.*)/s);
      if (msgMatch) {
        smsMessage = msgMatch[1].trim();
      }
    }

    return {
      type: "CallRail SMS",
      name: null,
      phone: fromMatch ? fromMatch[1].trim() : null,
      source: toMatch ? toMatch[1].trim() : null,
      message: smsMessage,
    };
  }

  return null;
}

/**
 * Handles a CallRail message in the call-logs channel by replying with a button.
 * @param {{channel: string, ts: string, text: string}} event
 * @returns {Promise<void>}
 */
async function handleCallRailLogMessage(event) {
  let parsed = parseCallRailMessage(event.text, event.blocks);
  if (!parsed || !parsed.phone) return;

  let label = parsed.type === "CallRail SMS" ? "SMS" : "Call";
  let buttonValue = JSON.stringify({
    phone: parsed.phone,
    name: parsed.name,
    source: parsed.source,
    message: parsed.message,
    type: parsed.type,
    ts: event.ts,
  });

  // Slack button values have a 2000 char limit; truncate message if needed
  if (buttonValue.length > 2000) {
    parsed.message = parsed.message?.substring(0, 1800) || null;
    buttonValue = JSON.stringify({
      phone: parsed.phone,
      name: parsed.name,
      source: parsed.source,
      message: parsed.message,
      type: parsed.type,
      ts: event.ts,
    });
  }

  try {
    await app.client.chat.postMessage({
      channel: event.channel,
      thread_ts: event.ts,
      text: `Send ${label} from ${parsed.phone} as contact`,
      blocks: [
        {
          type: "actions",
          elements: [
            {
              type: "button",
              text: {
                type: "plain_text",
                text: `Send as contact`,
              },
              style: "primary",
              value: buttonValue,
              action_id: "send-callrail-contact-0",
            },
          ],
        },
      ],
      unfurl_links: false,
      username: "Call Bot",
      icon_url:
        "https://plumb-all.com/wp-content/uploads/2018/08/cropped-icon.png",
    });
  } catch (e) {
    Sentry.captureException(e);
    console.error("Slack: Failed to reply to CallRail message:", e.message);
  }
}

/**
 * Marks the call behind a CallRail "New Call" post in call-logs as a bad lead,
 * then says what happened (in the post's thread, or the channel if the post
 * was deleted).
 *
 * Retractions can't be undone, so only workspace admins can flag a call. A
 * reaction is checked here; Slack itself only lets admins delete a bot's post.
 * @param {string} channel Channel id the post is in
 * @param {{text?: string, ts?: string, thread_ts?: string}|undefined} message The post
 * @param {string} trigger What flagged it, e.g. "X reaction by <@U123>"
 * @param {boolean} postDeleted Whether the post is gone (no thread to reply in)
 * @param {string|null} [userId] Who reacted; must be an admin
 * @returns {Promise<void>}
 */
async function markCallRailPostBadLead(
  channel,
  message,
  trigger,
  postDeleted,
  userId = null,
) {
  if (!process.env.SLACK_CALL_LOGS || !message) return;
  // Thread replies aren't CallRail posts
  if (message.thread_ts && message.thread_ts !== message.ts) return;

  const callId = callIdFromCallRailMessage(message.text);
  if (!callId) return;
  if (channel !== (await resolveChannelId(process.env.SLACK_CALL_LOGS))) return;

  if (userId && !(await isUserAdmin(userId))) {
    console.info(
      `Slack: Ignoring X on call ${callId} from non-admin ${userId}`,
    );
    try {
      await app.client.chat.postEphemeral({
        channel,
        user: userId,
        text: "Only Slack admins can mark a call as a bad lead with :x:. Ask an admin if this call was spam or not a real lead.",
      });
    } catch (e) {
      console.warn("Slack: Failed to tell a non-admin about :x:", e.message);
    }
    return;
  }

  const result = await markCallBadLead({ callId, trigger });
  if (result.duplicate) return;

  const callRailText = {
    marked: "marked *not a lead* in CallRail",
    disabled: "not marked in CallRail (CallRail API is disabled)",
    failed: "*could not* be marked in CallRail (add the X again to retry)",
  }[result.callRail];
  const conversionTexts = result.conversions.map(({ label, status }) => {
    const statusText = {
      retracted: "retracted",
      removed: "taken off the click's conversion",
      validated: "checked by Google but *not* retracted (dry run)",
      pending: "not retracted yet; retrying hourly",
      "already retracted": "already retracted",
      failed: "*could not* be retracted",
    }[status];
    return `Google Ads ${label} ${statusText}`;
  });
  if (conversionTexts.length === 0) {
    conversionTexts.push("no Google Ads conversion to retract");
  }

  const text = `:x: ${postDeleted ? `Deleted call post (${callId})` : "Call"} ${callRailText}. ${conversionTexts.join("; ")}. (${trigger})`;

  try {
    await app.client.chat.postMessage({
      channel,
      thread_ts: postDeleted ? undefined : message.ts,
      text,
      unfurl_links: false,
      username: "Call Bot",
      icon_url:
        "https://plumb-all.com/wp-content/uploads/2018/08/cropped-icon.png",
    });
  } catch (e) {
    Sentry.captureException(e);
    console.error("Slack: Failed to post bad lead result:", e.message);
  }
}

/** Fields of a website form kept on the "Send as contact" button */
const WEBSITE_FORM_FIELDS = [
  "name",
  "phone",
  "email",
  "address",
  "message",
  "sms",
  "gclid",
  "gbraid",
  "wbraid",
];

/**
 * Builds the "Send as contact" button value for a website form,
 * shortening the message to fit Slack's 2000 character limit.
 * @param {object} data - The website contact form body
 * @param {Date} receivedAt - When the form was submitted
 * @returns {string}
 */
export function websiteFormButtonValue(data, receivedAt) {
  const form = {};
  for (const field of WEBSITE_FORM_FIELDS) {
    if (data?.[field] !== undefined && data?.[field] !== "") {
      form[field] = data[field];
    }
  }
  let value = JSON.stringify({ form, receivedAt: receivedAt.toISOString() });
  while (value.length > 2000 && form.message) {
    form.message = `${String(form.message).slice(0, Math.max(0, form.message.length - (value.length - 2000) - 20))}…`;
    value = JSON.stringify({ form, receivedAt: receivedAt.toISOString() });
  }
  return value;
}

/**
 * Posts a website contact form to the call-logs channel for review, with a
 * "Send as contact" button that forwards it to dispatch. Falls back to the
 * main contact channel if call-logs isn't configured, so a form is never lost.
 * @param {object} data - The website contact form body
 * @param {string} recaptcha - The reCAPTCHA result, shown to the reviewer
 * @param {Date} receivedAt - When the form was submitted
 * @returns {Promise<void>}
 */
async function sendWebsiteFormForReview(data, recaptcha, receivedAt) {
  const channel = process.env.SLACK_CALL_LOGS || slackCallChannelName;
  const lines = [
    `Website form (${recaptcha}). Review it, and send it as a contact if it's real.`,
    "",
    `Name: ${data?.name || "-"}`,
    `Phone: ${data?.phone || "-"}`,
    `Email: ${data?.email || "-"}`,
    `Address: ${data?.address || "-"}`,
    `Message: ${data?.message || "-"}`,
  ];
  const text = lines.join("\n");

  try {
    await app.client.chat.postMessage({
      channel,
      text,
      blocks: [
        {
          type: "section",
          // plain_text, so nothing typed into the form can format or link
          text: { type: "plain_text", text: text.slice(0, 3000) },
        },
        {
          type: "actions",
          elements: [
            {
              type: "button",
              text: { type: "plain_text", text: "Send as contact" },
              style: "primary",
              value: websiteFormButtonValue(data, receivedAt),
              action_id: "send-website-contact-0",
            },
          ],
        },
      ],
      unfurl_links: false,
      username: "Website Form Bot",
      icon_url:
        "https://plumb-all.com/wp-content/uploads/2018/08/cropped-icon.png",
    });
    console.info("Slack: Sent website form to call-logs for review");
  } catch (e) {
    Sentry.captureException(e, { extra: { recaptcha } });
    console.error("Slack: Failed to post website form for review:", e);
  }
}
events.on("slackbot-send-website-form-review", sendWebsiteFormForReview);

/**
 * Handles Slack event webhooks.
 * @param {import("express").Request} req
 * @returns {Promise<void>}
 */
export async function event(req) {
  let event = req.body.event;

  // Do stuff based on the type of event
  switch (event.type) {
    // If the event is a reaction added
    case "reaction_added":
      let message = await fetchMessage(event.item.channel, event.item.ts);

      // If this was a thumbs up reaction
      if (event.reaction.includes("+1")) {
        events.emit(
          "trello-move-contact-card",
          message.text,
          process.env.TRELLO_LIST_NAME_WIP,
        );
      }

      // If this was a thumbs up reaction
      if (event.reaction.includes("check_mark")) {
        events.emit(
          "trello-move-contact-card",
          message.text,
          process.env.TRELLO_LIST_NAME_DONE,
        );
      }

      // If this was an X, thumbs down, or call_me reaction
      if (
        event.reaction === "x" ||
        event.reaction.includes("-1") ||
        event.reaction.includes("call_me")
      ) {
        events.emit(
          "trello-move-contact-card",
          message.text,
          process.env.TRELLO_LIST_NAME_NO_GO,
        );
      }

      // An X on a CallRail call post marks the call a bad lead. fetchMessage
      // returns the newest top-level message at or before ts, so make sure it
      // is the post that was reacted to.
      if (event.reaction === "x" && message?.ts === event.item.ts) {
        await markCallRailPostBadLead(
          event.item.channel,
          message,
          `X reaction by <@${event.user}>`,
          false,
          event.user,
        );
      }
      break;
    case "message":
      // Handle CallRail messages in the call-logs channel
      if (
        process.env.SLACK_CALL_LOGS &&
        (event.subtype === "bot_message" || !event.subtype) &&
        !event.thread_ts // Don't reply to thread messages
      ) {
        let callLogsChannelId = await resolveChannelId(
          process.env.SLACK_CALL_LOGS,
        );
        if (event.channel === callLogsChannelId) {
          await handleCallRailLogMessage(event);
          break;
        }
      }

      switch (event.subtype) {
        // If this was a message deletion
        case "message_deleted":
          console.info(`Slack: Message deleted!`);
          await markCallRailPostBadLead(
            event.channel,
            event.previous_message,
            "call post deleted",
            true,
          );
          break;
        // If this was a message created
        case "bot_message":
        case undefined:
          await unfurlMessage(event);
          await offerYelpLeadPhone(event);
          break;
      }
      break;
    case "link_shared":
      // Jobber links in messages are already handled by unfurlMessage via the
      // "message" event. The link_shared event has a different payload structure
      // (no text/channel/ts), so we skip it here.
      break;
    case "app_home_opened":
      await publishHome(event.user);

      break;
    default:
      console.info(`Slack: Slack sent an unhandled event type: ${event.type}`);
      break;
  }
}
events.on("slack-EVENT", event);

/**
 * Handles Slack interactivity payloads.
 * @param {import("express").Request} req
 * @returns {Promise<void>}
 */
async function interactivity(req) {
  let event = req.body.payload;

  // Do stuff based on the type of event
  switch (event.type) {
    // If the event is a reaction added
    case "block_actions":
      for (let action of event.actions) {
        let userResponse = await app.client.users.profile.get({
          user: event.user.id,
        });
        let user = null;
        if (userResponse.ok) {
          user = userResponse.profile.real_name;
        }

        let employeePhoneNumber =
          userResponse?.profile?.fields?.Xf03M22Q81Q8?.value;
        if (!employeePhoneNumber && userResponse?.profile?.phone) {
          employeePhoneNumber = userResponse.profile.phone;
        }

        switch (action.action_id) {
          case "get-open-jobs-0":
            console.log("Slack: User requests the get open jobs message!");

            await openModalThenLoad(
              event.trigger_id,
              {
                callback_id: "open_job_modal",
                title: "Open Jobs",
                loadingText: "Loading open jobs…",
                errorText:
                  "Sorry, I couldn't get the open jobs from Jobber. Please try again.",
              },
              async () => {
                // Get the open jobs by user
                let openJobs = await Jobber.findOpenJobBlame();

                // Now that we have the dict of open jobs by user, build the message someone can copy and paste in Slack
                let message = "";
                for (const key in openJobs) {
                  let currentUserMessage = `Do these jobs need to be open @${key}? `;

                  for (const job in openJobs[key]) {
                    currentUserMessage += `J#${job} `;
                  }

                  currentUserMessage += "\n";

                  message += currentUserMessage;
                }

                return [
                  {
                    type: "section",
                    text: {
                      type: "mrkdwn",
                      text: message
                        ? `\`\`\`\n${message}\n\`\`\``
                        : "No open jobs found.",
                    },
                  },
                ];
              },
            );

            break;
          case "get-my-jobs-0":
            console.log("Slack: User requests their jobs!");

            await jobsModal(event.trigger_id, user);

            break;
          case "get-my-invoices-0":
            console.log("Slack: User requests their invoices!");

            await invoicesModal(event.trigger_id, user);

            break;
          case "outbound-call-0":
            console.log("Slack: User wants an outbound call!");

            const customerPhoneRaw = action.value;
            const customerPhoneNumber = customerPhoneRaw;

            // Buttons posted in a thread log the call to that thread
            const slackTs =
              event?.container?.thread_ts ||
              event?.container?.message_ts ||
              event?.message?.ts ||
              null;

            if (!customerPhoneNumber) {
              await app.client.chat.postEphemeral({
                channel: event.channel?.id,
                user: event.user.id,
                text: "I couldn't start the call because the customer's phone number looked invalid or missing.",
              });
              break;
            }

            if (!employeePhoneNumber) {
              await app.client.chat.postEphemeral({
                channel: event.channel?.id,
                user: event.user.id,
                text: "I couldn't start the call because your Slack profile doesn't have a valid phone number. Add one in Slack profile settings and try again.",
              });
              break;
            }

            try {
              const sid = await callEmployeeThenCustomer(
                employeePhoneNumber,
                customerPhoneNumber,
                slackTs,
              );

              // await app.client.chat.postEphemeral({
              //   channel: event.channel?.id,
              //   user: event.user.id,
              //   text: `Placing the call now. (ref: ${sid})`,
              // });
            } catch (e) {
              Sentry.captureException(e);
              console.error("Slack: outbound call failed", e);

              await app.client.chat.postEphemeral({
                channel: event.channel?.id,
                user: event.user.id,
                text: "Sorry — the outbound call failed to start. Please try again, or contact an admin.",
              });
            }

            break;
          case "outbound-text-0":
            console.log("Slack: User wants an outbound text!");

            // Texts go out from the employee's assigned number, found by
            // their phone number, so check it before opening the modal
            if (!employeePhoneNumber) {
              await app.client.chat.postEphemeral({
                channel: event.channel?.id,
                user: event.user.id,
                text: "I couldn't send the SMS because your Slack profile doesn't have a valid phone number. Add one in Slack profile settings and try again.",
              });
              break;
            }

            const outboundTextThreadTs =
              event?.container?.thread_ts ||
              event?.container?.message_ts ||
              event?.message?.thread_ts ||
              event?.message?.ts ||
              null;

            await app.client.views.open({
              trigger_id: event.trigger_id,
              view: {
                type: "modal",
                callback_id: "send_text_modal",
                title: {
                  type: "plain_text",
                  text: "Send Text",
                },
                submit: {
                  type: "plain_text",
                  text: "Send Text",
                },
                private_metadata: JSON.stringify({
                  customerPhoneNumber: action.value,
                  threadTs: outboundTextThreadTs,
                }),
                blocks: [
                  {
                    type: "input",
                    block_id: "sms_text_message_input",
                    element: {
                      type: "plain_text_input",
                      multiline: true,
                      action_id: "send_text_modal_action",
                    },
                    label: {
                      type: "plain_text",
                      text: "Message to send",
                      emoji: true,
                    },
                    optional: true,
                  },
                  {
                    type: "input",
                    block_id: "sms_text_file_input",
                    element: {
                      type: "file_input",
                      action_id: "send_text_modal_file_action",
                      filetypes: MMS_FILE_TYPES,
                      max_files: 1,
                    },
                    label: {
                      type: "plain_text",
                      text: "Attachment",
                      emoji: true,
                    },
                    optional: true,
                  },
                ],
              },
            });

            const assignedTwilioNumber =
              await getOrAssignEmployeeNumber(employeePhoneNumber);

            await updateTwilioContact(
              action.value,
              assignedTwilioNumber.phoneNumber,
              outboundTextThreadTs,
            );

            break;
          case "outbound-text-1":
            console.log("Slack: User sent an outbound text!");

            // TODO: Send outbound text messages once A2P campaign is approved

            break;
          case "new-outbound-call-0":
            console.log("Slack: User wants an outbound call!");

            if (!employeePhoneNumber) {
              await openPhoneRequiredModal(event.trigger_id, "start the call");
              break;
            }

            await app.client.views.open({
              trigger_id: event.trigger_id,
              view: {
                type: "modal",
                callback_id: "new_outbound_call_modal",
                title: {
                  type: "plain_text",
                  text: "Place Call",
                },
                submit: {
                  type: "plain_text",
                  text: "Call",
                },
                close: {
                  type: "plain_text",
                  text: "Cancel",
                },
                blocks: [
                  {
                    type: "input",
                    block_id: "new_outbound_call_number",
                    element: {
                      type: "plain_text_input",
                      action_id: "new_outbound_call_number_action",
                      placeholder: {
                        type: "plain_text",
                        text: "e.g., 555-123-4567 or +1 555 123 4567",
                      },
                    },
                    label: {
                      type: "plain_text",
                      text: "Phone number to call",
                      emoji: true,
                    },
                    optional: false,
                  },
                ],
              },
            });

            break;
          case "new-outbound-sms-0":
            console.log("Slack: User wants to send an outbound SMS!");

            if (!employeePhoneNumber) {
              await openPhoneRequiredModal(event.trigger_id, "send the SMS");
              break;
            }

            await app.client.views.open({
              trigger_id: event.trigger_id,
              view: {
                type: "modal",
                callback_id: "new_outbound_sms_modal",
                title: {
                  type: "plain_text",
                  text: "Send a Text",
                },
                submit: {
                  type: "plain_text",
                  text: "Send",
                },
                close: {
                  type: "plain_text",
                  text: "Cancel",
                },
                blocks: [
                  {
                    type: "input",
                    block_id: "new_outbound_sms_number",
                    element: {
                      type: "plain_text_input",
                      action_id: "new_outbound_sms_number_action",
                      placeholder: {
                        type: "plain_text",
                        text: "e.g., 555-123-4567 or +1 555 123 4567",
                      },
                    },
                    label: {
                      type: "plain_text",
                      text: "Phone number to text",
                      emoji: true,
                    },
                    optional: false,
                  },
                  {
                    type: "input",
                    block_id: "new_outbound_sms_message",
                    element: {
                      type: "plain_text_input",
                      action_id: "new_outbound_sms_message_action",
                      multiline: true,
                      placeholder: {
                        type: "plain_text",
                        text: "Type your message here...",
                      },
                    },
                    label: {
                      type: "plain_text",
                      text: "Message",
                      emoji: true,
                    },
                    optional: true,
                  },
                  {
                    type: "input",
                    block_id: "new_outbound_sms_file",
                    element: {
                      type: "file_input",
                      action_id: "new_outbound_sms_file_action",
                      filetypes: MMS_FILE_TYPES,
                      max_files: 1,
                    },
                    label: {
                      type: "plain_text",
                      text: "Attachment",
                      emoji: true,
                    },
                    optional: true,
                  },
                ],
              },
            });

            break;
          case "send-website-contact-0":
            console.log("Slack: User sending website form as contact!");

            try {
              const { form, receivedAt } = JSON.parse(action.value);

              // Dispatch, PostHog, Trello, then Google Ads (as submitted)
              await deliverWebsiteContact(form, new Date(receivedAt));

              try {
                await app.client.chat.update({
                  channel: event.channel?.id,
                  ts: event.container?.message_ts,
                  text: `Website form sent as contact by <@${event.user.id}>`,
                  blocks: [
                    ...(event.message?.blocks ?? []).filter(
                      (b) => b.type !== "actions",
                    ),
                    {
                      type: "context",
                      elements: [
                        {
                          type: "mrkdwn",
                          text: `Sent as contact by <@${event.user.id}>`,
                        },
                      ],
                    },
                  ],
                });
              } catch (_e) {
                // Non-critical — the contact was still sent
              }
            } catch (e) {
              Sentry.captureException(e);
              console.error(
                "Slack: Failed to send website form as contact:",
                e,
              );

              await app.client.chat.postEphemeral({
                channel: event.channel?.id,
                user: event.user.id,
                text: "Failed to send as contact. Please try again.",
              });
            }

            break;
          case "send-callrail-contact-0":
            console.log("Slack: User sending CallRail entry as contact!");

            try {
              let callRailData = JSON.parse(action.value);

              // Look up the CallRail source if not already in the parsed data
              let source = callRailData.source || null;
              if (!source && callRailData.phone) {
                let details = await CallRail.getCallDetails(callRailData.phone);
                source = details.source;
              }

              // Build a Contact the same way as Twilio/Website contacts
              let contact = new Contact(
                callRailData.type || "CallRail",
                callRailData.name,
                callRailData.phone,
                null, // alternatePhone
                null, // email
                null, // address
                callRailData.message,
                source,
              );

              // Emit contact-made so it goes through the normal flow
              // (Slack contact card, PostHog, Trello)
              events.emit(
                "contact-made",
                contact,
                JSON.stringify(callRailData),
              );

              // Update the button message to show it was sent
              try {
                await app.client.chat.update({
                  channel: event.channel?.id,
                  ts: event.container?.message_ts,
                  text: `Sent as contact by <@${event.user.id}>`,
                  blocks: [
                    {
                      type: "section",
                      text: {
                        type: "mrkdwn",
                        text: `Sent as contact by <@${event.user.id}>`,
                      },
                    },
                  ],
                });
              } catch (_e) {
                // Non-critical — button was still handled
              }

              console.log(
                `Slack: CallRail contact sent for ${callRailData.phone}`,
              );
            } catch (e) {
              Sentry.captureException(e);
              console.error("Slack: Failed to send CallRail contact:", e);

              await app.client.chat.postEphemeral({
                channel: event.channel?.id,
                user: event.user.id,
                text: "Failed to send as contact. Please try again.",
              });
            }

            break;
          case "unassign-number-0":
            console.log(`Slack: User unassigning the number ${action.value}!`);

            const isAdmin = await isUserAdmin(event.user.id);

            if (!isAdmin) {
              break;
            }

            await unassignNumber(action.value);

            await publishHome(event.user.id);

            break;
          case "open-jobber-link":
            // Slack reports link button clicks too; the browser opens the link
            break;
          default:
            console.warn(
              `Slack: Slack INTERACTIVITY had unhandled action ID ${action.action_id}`,
            );
            break;
        }
      }
      break;
    case "view_submission":
      console.log("Slack: User submitted a view!");

      let userResponse = await app.client.users.profile.get({
        user: event.user.id,
      });
      let user = null;
      if (userResponse.ok) {
        user = userResponse.profile.real_name;
      }

      const employeePhoneNumber =
        userResponse?.profile?.fields?.Xf03M22Q81Q8?.value ||
        userResponse?.profile?.phone;

      switch (event.view.callback_id) {
        case "send_text_modal":
          console.log("Slack: User submitted a send text modal!");

          // The button checks this too, but the phone could have been removed
          // from their profile since the modal opened
          if (!employeePhoneNumber) {
            await app.client.chat.postMessage({
              channel: event.user.id,
              text: "I couldn't send the SMS because your Slack profile doesn't have a valid phone number. Add one in Slack profile settings and try again.",
            });
            break;
          }

          let privateMetadata = {};
          try {
            privateMetadata = JSON.parse(event.view.private_metadata || "{}");
          } catch (_error) {
            privateMetadata = {};
          }
          const customerPhoneNumberText =
            privateMetadata.customerPhoneNumber || event.view.private_metadata;
          const threadTs = privateMetadata.threadTs || null;
          const smsMessage =
            event.view.state.values.sms_text_message_input
              .send_text_modal_action.value;
          let smsMediaUrl = null;
          let smsMediaFile = null;
          const uploadedFiles =
            event.view.state.values.sms_text_file_input
              ?.send_text_modal_file_action?.files;
          if (uploadedFiles?.length > 0) {
            const slackFile = uploadedFiles[0];
            try {
              const fileResp = await fetch(slackFile.url_private_download, {
                headers: {
                  Authorization: `Bearer ${process.env.SLACK_TOKEN}`,
                },
              });
              const buffer = Buffer.from(await fileResp.arrayBuffer());
              const token = hostFile(buffer, slackFile.mimetype);
              smsMediaUrl = `${process.env.WEB_URL}/media/${token}`;
              smsMediaFile = {
                buffer,
                fileName: slackFile.name || `attachment-${Date.now()}`,
              };
            } catch (e) {
              Sentry.captureException(e);
              console.error(
                "Slack: Failed to download attached file for send_text_modal",
                e,
              );
            }
          }

          try {
            await textCustomer(
              customerPhoneNumberText,
              employeePhoneNumber,
              smsMessage,
              threadTs,
              smsMediaUrl,
            );

            const outboundMessage = await sendMessageBlocks(
              `SMS To ${customerPhoneNumberText}\n${smsMessage}`,
              [
                {
                  type: "section",
                  text: {
                    type: "mrkdwn",
                    text: `SMS To ${customerPhoneNumberText}\n${smsMessage}`,
                  },
                },
              ],
              "New Call Bot",
              threadTs,
              process.env.SLACK_CHANNEL,
            );

            if (smsMediaFile) {
              await uploadFile(
                smsMediaFile.buffer,
                smsMediaFile.fileName,
                "SMS Attachment",
                "SMS Attachment",
                process.env.SLACK_CHANNEL,
                threadTs || outboundMessage?.ts || null,
              );
            }
          } catch (e) {
            Sentry.captureException(e);
            console.error("Slack: outbound call failed", e);

            // Modal (view_submission) events carry no channel context, so an
            // ephemeral post would fail with invalid_arguments. Notify in the
            // working thread instead, and never let a notification failure
            // itself become an unhandled rejection.
            try {
              await app.client.chat.postMessage({
                channel: process.env.SLACK_CHANNEL,
                thread_ts: threadTs || undefined,
                text: "Sorry — the outbound message failed to send. Please try again, or contact an admin.",
              });
            } catch (notifyError) {
              Sentry.captureException(notifyError);
              console.error(
                "Slack: failed to notify user of outbound failure",
                notifyError,
              );
            }
          }

          break;
        case "new_outbound_sms_modal": {
          console.log("Slack: User submitted a new outbound SMS modal!");

          const smsNumberRaw =
            event.view.state.values.new_outbound_sms_number
              .new_outbound_sms_number_action.value;
          const smsMessageText =
            event.view.state.values.new_outbound_sms_message
              ?.new_outbound_sms_message_action?.value || "";

          // Download attached file from Slack (if any) and host it temporarily for Twilio
          let smsMediaUrl = null;
          const uploadedFiles =
            event.view.state.values.new_outbound_sms_file
              ?.new_outbound_sms_file_action?.files;

          if (
            !smsMessageText.trim() &&
            (!uploadedFiles || uploadedFiles.length === 0)
          ) {
            console.warn(
              "Slack: SMS modal submitted with no message and no attachment",
            );
            break;
          }
          if (uploadedFiles?.length > 0) {
            const slackFile = uploadedFiles[0];
            try {
              const fileResp = await fetch(slackFile.url_private_download, {
                headers: {
                  Authorization: `Bearer ${process.env.SLACK_TOKEN}`,
                },
              });
              const buffer = Buffer.from(await fileResp.arrayBuffer());
              const token = hostFile(buffer, slackFile.mimetype);
              smsMediaUrl = `${process.env.WEB_URL}/media/${token}`;
            } catch (e) {
              Sentry.captureException(e);
              console.error(
                "Slack: Failed to download attached file for SMS",
                e,
              );
            }
          }

          const smsResult = await startOutboundSmsFlow({
            userId: event.user.id,
            employeePhoneNumber,
            rawCustomerNumber: smsNumberRaw,
            smsMessage: smsMessageText,
            mediaUrl: smsMediaUrl,
          });

          await app.client.views.open({
            trigger_id: event.trigger_id,
            view: {
              type: "modal",
              callback_id: smsResult.ok
                ? "new_outbound_sms_success_modal"
                : "new_outbound_sms_failure_modal",
              title: {
                type: "plain_text",
                text: smsResult.ok ? "Text Sent" : "Send Text Failed",
              },
              blocks: [
                {
                  type: "section",
                  text: {
                    type: "mrkdwn",
                    text: smsResult.userMessage,
                  },
                },
              ],
            },
          });

          break;
        }
        case "new_outbound_call_modal":
          console.log("Slack: User submitted a new outbound call modal!");

          const newCallNumberRaw =
            event.view.state.values.new_outbound_call_number
              .new_outbound_call_number_action.value;

          const result = await startOutboundCallFlow({
            userId: event.user.id,
            employeePhoneNumber,
            rawCustomerNumber: newCallNumberRaw,
          });

          await app.client.views.open({
            trigger_id: event.trigger_id,
            view: {
              type: "modal",
              callback_id: result.ok
                ? "new_outbound_call_success_modal"
                : "new_outbound_call_failure_modal",
              title: {
                type: "plain_text",
                text: result.ok
                  ? "Outbound Call Success"
                  : "Outbound Call Failure",
              },
              blocks: [
                {
                  type: "section",
                  text: {
                    type: "mrkdwn",
                    text: result.userMessage,
                  },
                },
              ],
            },
          });

          break;
        default:
          console.warn(
            `Slack: Slack INTERACTIVITY had unhandled view callback ID ${event.view.callback_id}`,
          );
          break;
      }

      break;
    case "message_action":
      switch (event.callback_id) {
        case "analyze_conversation": {
          const channelId = event.channel?.id;
          // Use the thread parent if available, otherwise the message itself
          const threadTs = event.message?.thread_ts || event.message?.ts;
          const userId = event.user?.id;

          if (!channelId || !threadTs) {
            console.warn(
              "Slack: /analyze shortcut missing channel or thread context",
            );
            break;
          }

          // Run analysis asynchronously
          runAnalysis(channelId, threadTs, userId).catch((e) => {
            Sentry.captureException(e);
            console.error("Slack: analyze shortcut error:", e);
          });

          break;
        }
        default:
          console.warn(
            `Slack: Unhandled message_action callback_id: ${event.callback_id}`,
          );
          break;
      }
      break;
    default:
      console.info(
        `Slack: Slack sent an unhandled INTERACTIVITY type: ${event.type}`,
      );
      break;
  }
}

/**
 * Handles Slack interactivity payloads without letting a failed Slack call
 * go unhandled. A modal Slack expired before it could open (it must open
 * within 3 seconds of the click) is only logged.
 * @param {import("express").Request} req
 * @returns {Promise<void>}
 */
export async function handleInteractivity(req) {
  try {
    await interactivity(req);
  } catch (e) {
    if (e?.data?.error === "expired_trigger_id") {
      console.warn(
        "Slack: A modal took more than 3 seconds to open, so Slack expired it",
      );
      return;
    }
    Sentry.captureException(e);
    console.error("Slack: Error handling interactivity:", e);
  }
}
events.on("slack-INTERACTIVITY", handleInteractivity);

/**
 * Handles Slack slash command payloads.
 * @param {import("express").Request} req
 * @param {import("express").Response} res
 * @returns {Promise<void>}
 */
async function command(req, res) {
  const commandName = req.body?.command;
  const rawText = (req.body?.text || "").trim();
  const userId = req.body?.user_id;

  if (!userId) {
    console.warn("Slack: COMMAND missing user_id");
    return;
  }

  let userResponse;
  try {
    userResponse = await app.client.users.profile.get({
      user: userId,
    });
  } catch (error) {
    Sentry.captureException(error);
    console.error("Slack: Failed to fetch user profile for command", error);
  }

  switch (commandName) {
    case "/dial":
      const employeePhoneNumber =
        userResponse?.profile?.fields?.Xf03M22Q81Q8?.value ||
        userResponse?.profile?.phone;

      const result = await startOutboundCallFlow({
        userId,
        employeePhoneNumber,
        rawCustomerNumber: rawText,
      });

      if (!result.ok) {
        console.warn(
          `Slack: ${result.userMessage}\nUsage: /dial <phone_number>`,
        );
        res.send(`${result.userMessage}\nUsage: /dial <phone_number>`);
        break;
      }

      res.send("Calling you and connecting to customer...");

      break;
    case "/sms": {
      const spaceIndex = rawText.indexOf(" ");
      if (spaceIndex === -1) {
        res.send("Usage: /sms <phone_number> <message>");
        break;
      }

      const smsTargetRaw = rawText.slice(0, spaceIndex).trim();
      const smsBody = rawText.slice(spaceIndex + 1).trim();

      if (!smsBody) {
        res.send("Usage: /sms <phone_number> <message>");
        break;
      }

      const smsEmployeePhone =
        userResponse?.profile?.fields?.Xf03M22Q81Q8?.value ||
        userResponse?.profile?.phone;

      const smsResult = await startOutboundSmsFlow({
        userId,
        employeePhoneNumber: smsEmployeePhone,
        rawCustomerNumber: smsTargetRaw,
        smsMessage: smsBody,
      });

      if (!smsResult.ok) {
        console.warn(
          `Slack: ${smsResult.userMessage}\nUsage: /sms <phone_number> <message>`,
        );
      }

      res.send(smsResult.userMessage);

      break;
    }
    default:
      console.warn(`Slack: Unsupported command: ${commandName}`);
      res.send(`Unsupported command ${commandName}. Try /dial <phone_number>.`);
      break;
  }
}
events.on("slack-COMMAND", command);

/**
 * Runs the full /analyze flow: fetch thread, transcribe recordings, send to OpenAI, post result.
 * @param {string} channelId - Slack channel ID
 * @param {string} threadTs - Thread parent timestamp
 * @param {string} userId - Slack user ID (for ephemeral messages in debug mode)
 * @returns {Promise<void>}
 */
async function runAnalysis(channelId, threadTs, userId) {
  const ephemeral = process.env.SLACK_ANALYZE_EPHEMERAL === "TRUE";

  // Post a "Processing..." message in the thread
  let statusMsg;
  try {
    if (ephemeral) {
      statusMsg = await app.client.chat.postEphemeral({
        channel: channelId,
        thread_ts: threadTs,
        user: userId,
        text: ":hourglass_flowing_sand: Analyzing conversation... this may take a minute.",
      });
    } else {
      statusMsg = await app.client.chat.postMessage({
        channel: channelId,
        thread_ts: threadTs,
        text: ":hourglass_flowing_sand: Analyzing conversation... this may take a minute.",
      });
    }
  } catch (e) {
    Sentry.captureException(e);
    console.error("Slack: Failed to post analysis status message:", e);
    return;
  }

  try {
    // Fetch all messages in the thread
    console.log(
      `Analyze: Fetching thread history for ${channelId}/${threadTs}`,
    );
    let allMessages = [];
    let cursor;
    do {
      const result = await app.client.conversations.replies({
        channel: channelId,
        ts: threadTs,
        limit: 200,
        cursor: cursor,
      });
      allMessages = allMessages.concat(result.messages || []);
      cursor = result.response_metadata?.next_cursor;
    } while (cursor);

    console.log(
      `Analyze: Found ${allMessages.length} total message(s) in thread`,
    );

    // Filter to bot messages only
    const botMessages = allMessages.filter(
      (msg) => msg.subtype === "bot_message" || msg.bot_id,
    );

    console.log(
      `Analyze: ${botMessages.length} bot message(s) after filtering`,
    );

    if (botMessages.length === 0) {
      await analysisReply(
        channelId,
        threadTs,
        userId,
        statusMsg,
        ephemeral,
        "No bot messages found in this thread. Nothing to analyze.",
      );
      return;
    }

    // Separate recordings from text messages and build a timeline
    const timeline = [];

    for (const msg of botMessages) {
      const timestamp = new Date(parseFloat(msg.ts) * 1000);
      const timeStr = timestamp.toLocaleString("en-US", {
        timeZone: "America/New_York",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hour12: true,
      });

      const audioFiles = (msg.files || []).filter(
        (f) => f.mimetype && f.mimetype.startsWith("audio/"),
      );

      if (audioFiles.length > 0) {
        // This message has call recordings
        for (const file of audioFiles) {
          timeline.push({
            type: "recording",
            time: timeStr,
            ts: parseFloat(msg.ts),
            file: file,
          });
        }
      } else {
        // This is a text message (initial contact, SMS, etc.)
        const text = msg.text || "";
        if (text.trim()) {
          // Determine if this is an SMS or the initial contact
          let label = "BOT MESSAGE";
          if (parseFloat(msg.ts) === parseFloat(threadTs)) {
            label = "INITIAL CONTACT";
          } else if (text.includes("SMS To") || text.includes("SMS From")) {
            label = "SMS";
          } else if (text.includes("Outbound call")) {
            label = "OUTBOUND CALL INITIATED";
          } else if (text.includes("Call Recorded")) {
            label = "CALL NOTE";
          }
          timeline.push({
            type: "text",
            time: timeStr,
            ts: parseFloat(msg.ts),
            label: label,
            text: text,
          });
        }
      }
    }

    // Sort chronologically
    timeline.sort((a, b) => a.ts - b.ts);

    const recordingCount = timeline.filter(
      (i) => i.type === "recording",
    ).length;
    const textCount = timeline.filter((i) => i.type === "text").length;
    console.log(
      `Analyze: Timeline has ${recordingCount} recording(s) and ${textCount} text message(s)`,
    );

    // Download and transcribe recordings
    let recordingIndex = 0;
    for (const item of timeline) {
      if (item.type !== "recording") continue;
      recordingIndex++;

      try {
        console.log(
          `Analyze: Processing recording ${recordingIndex}/${recordingCount} (file: ${item.file.id}, name: ${item.file.name}, mimetype: ${item.file.mimetype})`,
        );

        // Get private download URL
        const fileInfo = await app.client.files.info({
          file: item.file.id,
        });
        const downloadUrl = fileInfo.file.url_private_download;

        if (!downloadUrl) {
          console.error(`Analyze: No download URL for file ${item.file.id}`);
          item.transcript = "(Recording not downloadable)";
          continue;
        }

        // Download from Slack with auth
        console.log(`Analyze: Downloading recording from Slack...`);
        const resp = await fetch(downloadUrl, {
          headers: {
            Authorization: `Bearer ${process.env.SLACK_TOKEN}`,
          },
        });

        if (!resp.ok) {
          console.error(
            `Analyze: Slack file download failed with status ${resp.status}`,
          );
          item.transcript = "(Failed to download recording)";
          continue;
        }

        const audioBuffer = Buffer.from(await resp.arrayBuffer());
        console.log(
          `Analyze: Downloaded ${audioBuffer.length} bytes, sending to Deepgram...`,
        );

        // Transcribe with Deepgram
        const utterances = await transcribeDualChannel(audioBuffer);

        if (utterances.length > 0) {
          console.log(
            `Analyze: Transcription returned ${utterances.length} utterance(s)`,
          );
          item.transcript = utterances
            .map((u) => `${u.speaker}: ${u.text}`)
            .join("\n");
        } else {
          console.warn(
            `Analyze: No speech detected in recording ${item.file.id}`,
          );
          item.transcript = "(No speech detected in recording)";
        }
      } catch (e) {
        Sentry.captureException(e);
        console.error(
          `Slack: Failed to transcribe recording ${item.file.id}:`,
          e,
        );
        item.transcript = "(Failed to transcribe recording)";
      }
    }

    // Build the full conversation transcript
    let fullTranscript = "";
    for (const item of timeline) {
      if (item.type === "text") {
        fullTranscript += `[${item.time}] ${item.label}:\n${item.text}\n\n`;
      } else if (item.type === "recording") {
        fullTranscript += `[${item.time}] CALL RECORDING:\n${item.transcript}\n\n`;
      }
    }

    console.log(`Analyze: Built transcript (${fullTranscript.length} chars)`);

    if (!fullTranscript.trim()) {
      await analysisReply(
        channelId,
        threadTs,
        userId,
        statusMsg,
        ephemeral,
        "No conversation content found to analyze.",
      );
      return;
    }

    // Send to OpenAI
    console.log("Analyze: Sending transcript to OpenAI for analysis...");
    const analysis = await analyzeConversation(fullTranscript);
    console.log(
      `Analyze: Received analysis from OpenAI (${analysis.length} chars)`,
    );

    // Post the result
    const resultText = `:clipboard: *Sales Coach Analysis*\n\n${analysis}`;

    if (resultText.length <= 3000) {
      await analysisReply(
        channelId,
        threadTs,
        userId,
        statusMsg,
        ephemeral,
        resultText,
      );
    } else {
      // Analysis is long — update status and post follow-up replies
      await analysisReply(
        channelId,
        threadTs,
        userId,
        statusMsg,
        ephemeral,
        ":clipboard: *Sales Coach Analysis*\n\n_(See below)_",
      );

      // Split into chunks
      const chunks = [];
      let remaining = analysis;
      while (remaining.length > 0) {
        chunks.push(remaining.slice(0, 3000));
        remaining = remaining.slice(3000);
      }

      for (const chunk of chunks) {
        if (ephemeral) {
          await app.client.chat.postEphemeral({
            channel: channelId,
            thread_ts: threadTs,
            user: userId,
            text: chunk,
          });
        } else {
          await app.client.chat.postMessage({
            channel: channelId,
            thread_ts: threadTs,
            text: chunk,
          });
        }
      }
    }
  } catch (e) {
    Sentry.captureException(e);
    console.error("Slack: /analyze processing error:", e);

    // Post an error message
    if (statusMsg?.ts) {
      try {
        await analysisReply(
          channelId,
          threadTs,
          userId,
          statusMsg,
          ephemeral,
          ":x: Analysis failed. Please try again later.",
        );
      } catch (updateErr) {
        console.error("Slack: Failed to update error status:", updateErr);
      }
    }
  }
}

/**
 * Posts or updates an analysis message. In ephemeral mode, posts a new
 * ephemeral message (since ephemeral messages can't be updated).
 * In normal mode, updates the existing status message.
 * @param {string} channelId
 * @param {string} threadTs
 * @param {string} userId
 * @param {object} statusMsg - The original status message (with .ts)
 * @param {boolean} ephemeral - Whether to use ephemeral messages
 * @param {string} text - The message text
 */
async function analysisReply(
  channelId,
  threadTs,
  userId,
  statusMsg,
  ephemeral,
  text,
) {
  if (ephemeral) {
    await app.client.chat.postEphemeral({
      channel: channelId,
      thread_ts: threadTs,
      user: userId,
      text: text,
    });
  } else {
    await app.client.chat.update({
      channel: channelId,
      ts: statusMsg.ts,
      text: text,
    });
  }
}
