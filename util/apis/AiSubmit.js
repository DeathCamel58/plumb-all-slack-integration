import crypto from "crypto";
import * as Sentry from "@sentry/node";
import prisma from "../prismaClient.js";
import events from "../events.js";
import Contact from "../contact.js";
import { isUniqueConstraintOn } from "../prismaErrors.js";
import { sendContactMessage } from "./SlackBot.js";

/**
 * POST /ai/submit: contacts handed to us by an AI dispatcher, posted to Slack
 * (with Trello and PostHog, like any other contact).
 *
 * The caller's unique_id is claimed in the AiSubmission table before anything
 * is posted, so a retry, or two requests at once, posts once and every later
 * request is pointed at the original post. The caller gets the Slack channel
 * ID and the post's timestamp back, which is what it needs to reply in the
 * thread.
 */

/** What the contact's Slack post is called, and its type in Trello and PostHog */
const CONTACT_TYPE = "AI Dispatch";

/** A claim with no Slack post after this long was abandoned (the process died mid-post) */
export const STALE_CLAIM_MS = 5 * 60 * 1000;

/** The most each field may hold */
const LIMITS = {
  source: 100,
  first_name: 100,
  last_name: 100,
  phone: 50,
  address: 300,
  message: 5000,
  unique_id: 128,
};

/** Names a client may use for a field, besides its own */
const ALIASES = {
  first_name: ["firstName"],
  last_name: ["lastName"],
  unique_id: ["uniqueId"],
};

const REQUIRED = ["source", "message", "unique_id"];

const respond = (httpStatus, body) => ({ httpStatus, body });

/**
 * The shape every response has, so the caller can always read the same keys
 * @param {string} status
 * @param {object} [fields]
 * @returns {object}
 */
function reply(
  status,
  { uniqueId = null, threadTs = null, channelId = null, ...rest } = {},
) {
  return {
    status,
    threadTimestamp: threadTs,
    threadId: channelId,
    uniqueId,
    ...rest,
  };
}

/**
 * Checks the shared secret the caller sends as `Authorization: Bearer <secret>`.
 * Never skipped: no secret configured means nothing is accepted.
 * @param {import("express").Request["headers"]} headers
 * @returns {"ok"|"unauthorized"|"not_configured"}
 */
export function checkAiSubmitSecret(headers) {
  const secret = process.env.AI_SUBMIT_SECRET;
  if (!secret) return "not_configured";

  const sent = String(headers.authorization ?? "").match(
    /^Bearer\s+(\S+)$/i,
  )?.[1];
  if (!sent) return "unauthorized";

  // Hashed first, so the comparison takes the same time whatever was sent
  const hash = (value) => crypto.createHash("sha256").update(value).digest();
  return crypto.timingSafeEqual(hash(sent), hash(secret))
    ? "ok"
    : "unauthorized";
}

/**
 * Reads and checks the submitted fields.
 * @param {unknown} body The parsed JSON body
 * @returns {{values: object}|{errors: object, missing: string[], uniqueId: string|null}}
 */
function validate(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return {
      errors: { body: "Must be a JSON object." },
      missing: REQUIRED,
      uniqueId: null,
    };
  }

  const values = {};
  const errors = {};
  const missing = [];

  for (const [field, max] of Object.entries(LIMITS)) {
    const name = [field, ...(ALIASES[field] ?? [])].find(
      (n) => body[n] !== undefined && body[n] !== null,
    );
    let value = name === undefined ? undefined : body[name];

    // An id or phone number is easily sent as a JSON number
    if (
      typeof value === "number" &&
      Number.isFinite(value) &&
      (field === "unique_id" || field === "phone")
    ) {
      value = String(value);
    }

    if (value !== undefined && typeof value !== "string") {
      errors[field] = "Must be a string.";
      continue;
    }

    value = value?.trim();
    if (!value) {
      if (REQUIRED.includes(field)) missing.push(field);
      continue;
    }
    if (value.length > max) {
      errors[field] = `Must be at most ${max} characters.`;
      continue;
    }

    values[field] = value;
  }

  const uniqueId = values.unique_id ?? null;
  if (missing.length || Object.keys(errors).length) {
    return { errors, missing, uniqueId };
  }
  return { values };
}

/**
 * Slack reads `<...>` in a post as a link or a mention (`<!channel>` pings
 * everyone), and this text comes from outside, so the brackets are swapped
 * for look-alikes.
 * @param {string|undefined} text
 * @returns {string|undefined}
 */
function neutralizeSlackMarkup(text) {
  return text?.replaceAll("<", "‹").replaceAll(">", "›");
}

/**
 * Builds the contact that is posted
 * @param {object} v The validated values
 * @returns {Contact}
 */
function buildContact(v) {
  const name = [v.first_name, v.last_name].filter(Boolean).join(" ");
  const phone = v.phone;
  const contact = new Contact(
    CONTACT_TYPE,
    neutralizeSlackMarkup(name) || undefined,
    phone,
    undefined,
    undefined,
    neutralizeSlackMarkup(v.address),
    "",
    neutralizeSlackMarkup(v.source),
  );

  const lines = [neutralizeSlackMarkup(v.message)];
  // A phone number that can't be read is kept as it was sent, not dropped
  if (phone && !contact.phone) {
    lines.push(`Phone, as given: ${neutralizeSlackMarkup(phone)}`);
  }
  // The source stays on the contact (PostHog records it) but isn't shown in
  // the Slack post; staff don't need it
  contact.message = lines.join("\n");

  return contact;
}

/**
 * Claims the unique_id.
 * @param {string} uniqueId
 * @param {string} source
 * @returns {Promise<{claimed: true}|{claimed: false, row: object}>} row is the
 *   existing submission when the id was already used
 */
async function claim(uniqueId, source) {
  try {
    await prisma.aiSubmission.create({ data: { uniqueId, source } });
    return { claimed: true };
  } catch (e) {
    if (!isUniqueConstraintOn(e, "uniqueId", "AiSubmission_pkey")) throw e;
  }

  const row = await prisma.aiSubmission.findUnique({ where: { uniqueId } });
  if (!row) {
    // Released between our create and our read; the caller can send it again
    return { claimed: false, row: { threadTs: null, createdAt: new Date() } };
  }

  // An abandoned claim is taken over, once, by whoever updates it first
  if (!row.threadTs && Date.now() - row.createdAt.getTime() > STALE_CLAIM_MS) {
    const taken = await prisma.aiSubmission.updateMany({
      where: { uniqueId, threadTs: null, createdAt: row.createdAt },
      data: { createdAt: new Date(), source },
    });
    if (taken.count === 1) return { claimed: true };
  }
  return { claimed: false, row };
}

/**
 * Posts a contact from the AI dispatcher.
 *
 * @param {unknown} body The parsed JSON body
 * @returns {Promise<{httpStatus: number, body: object}>}
 *   Never throws for a problem with the data; throws for a failure of ours.
 */
export async function handleAiSubmission(body) {
  const checked = validate(body);
  if (!("values" in checked)) {
    const fields = [...checked.missing, ...Object.keys(checked.errors)];
    return respond(
      400,
      reply(checked.missing.length ? "missing_data" : "invalid_data", {
        uniqueId: checked.uniqueId,
        missing: checked.missing,
        errors: checked.errors,
        message: `Fix these fields and send the request again: ${[...new Set(fields)].join(", ")}.`,
      }),
    );
  }
  const v = checked.values;
  const uniqueId = v.unique_id;

  const claimResult = await claim(uniqueId, v.source);
  if (!claimResult.claimed) {
    const { row } = claimResult;
    if (row.threadTs) {
      return respond(
        200,
        reply("duplicate_not_posted", {
          uniqueId,
          threadTs: row.threadTs,
          channelId: row.channelId,
        }),
      );
    }
    return respond(
      409,
      reply("in_progress", {
        uniqueId,
        message:
          "This unique_id is being posted right now. Send the same request again in a few seconds to get its thread.",
      }),
    );
  }

  const contact = buildContact(v);
  const posted = await sendContactMessage(contact, `${CONTACT_TYPE} Contact`);
  if (!posted) {
    // Let the caller send it again
    await prisma.aiSubmission
      .deleteMany({ where: { uniqueId, threadTs: null } })
      .catch((e) => Sentry.captureException(e, { extra: { uniqueId } }));
    return respond(
      502,
      reply("slack_error", {
        uniqueId,
        message:
          "The contact could not be posted to Slack. Nothing was recorded, so send the same request again.",
      }),
    );
  }

  try {
    await prisma.aiSubmission.update({
      where: { uniqueId },
      data: { threadTs: posted.ts, channelId: posted.channel },
    });
  } catch (e) {
    // Posted, so the caller still gets its thread; only a repeat of this id
    // is at risk of being posted twice
    Sentry.captureException(e, { extra: { uniqueId, threadTs: posted.ts } });
    console.error("AiSubmit: Posted, but could not save the thread", e);
  }

  // The other places a contact goes; Slack has it already
  const original = JSON.stringify({ source: v.source, unique_id: uniqueId });
  events.emit("posthog-log-contact", contact, original);
  events.emit("trello-add-contact", contact);

  console.info(`AiSubmit: Posted ${uniqueId} from ${v.source}`);
  return respond(
    200,
    reply("posted", {
      uniqueId,
      threadTs: posted.ts,
      channelId: posted.channel,
    }),
  );
}
