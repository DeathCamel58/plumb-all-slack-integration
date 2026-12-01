import crypto from "crypto";
import Contact from "../contact.js";
import { toE164, normalizePhoneNumber } from "../DataUtilities.js";
import * as GoogleMaps from "./GoogleMaps.js";
import * as CallRail from "./CallRail.js";
import events from "../events.js";

import fetch from "node-fetch";
import * as Sentry from "@sentry/node";

// PostHog rate-limits its private API (person and HogQL lookups), not
// capture. Lookups share a small concurrency limit, and a 429 pauses them all.
const MAX_CONCURRENT_READS = 2;
const MAX_RATE_LIMIT_WAITS = 4;
const MAX_RATE_LIMIT_DELAY_MS = 60 * 1000;
let activeReads = 0;
const readWaiters = [];
let readsPausedUntil = 0;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function acquireReadSlot() {
  if (activeReads >= MAX_CONCURRENT_READS) {
    // releaseReadSlot hands its slot straight to the next waiter
    await new Promise((resolve) => readWaiters.push(resolve));
  } else {
    activeReads++;
  }
}

function releaseReadSlot() {
  const next = readWaiters.shift();
  if (next) {
    next();
  } else {
    activeReads--;
  }
}

/**
 * Fetches from PostHog's private API within the shared lookup limit. On a 429
 * it waits as long as Retry-After says (or backs off exponentially), pausing
 * every other lookup too, so a burst of webhooks doesn't keep hitting the limit.
 * @returns {Promise<Response>} The response; a 429 only once the waits are used up
 */
export async function rateLimitedFetch(url, options) {
  await acquireReadSlot();
  try {
    for (let wait = 1; ; wait++) {
      const pause = readsPausedUntil - Date.now();
      if (pause > 0) {
        await sleep(pause);
      }

      const response = await fetch(url, options);
      if (response.status !== 429 || wait > MAX_RATE_LIMIT_WAITS) {
        return response;
      }

      const retryAfter = Number(response.headers?.get?.("retry-after"));
      const delay = Math.min(
        retryAfter > 0 ? retryAfter * 1000 : 5000 * 2 ** (wait - 1),
        MAX_RATE_LIMIT_DELAY_MS,
      );
      readsPausedUntil = Math.max(readsPausedUntil, Date.now() + delay);
      console.warn(
        `PostHog: Rate limited, pausing lookups for ${delay / 1000}s (wait ${wait}/${MAX_RATE_LIMIT_WAITS})`,
      );
    }
  } finally {
    releaseReadSlot();
  }
}

// Jobber sends a webhook per job, visit, invoice, etc., each carrying its
// client, so a burst of changes logs the same client over and over. A client
// whose details haven't changed since it was last logged is skipped.
const LOGGED_CLIENT_TTL_MS = 60 * 60 * 1000;
const loggedClients = new Map();

/** Forgets which clients were logged, so the next logClient sends them again. */
export function clearLoggedClients() {
  loggedClients.clear();
}

/**
 * Sends a raw request to PostHog's API
 * @param url The endpoint url. E.g. `contact/`
 * @param httpMethod The HTTP method type. E.g. `post`
 * @param data The data to send to the endpoint
 * @returns {Promise<void>}
 */
export async function useAPI(url, httpMethod, data) {
  let query = JSON.stringify(data);
  let response = [];
  try {
    let options = {
      method: httpMethod,
      headers: {
        "Content-Type": "application/json",
      },
    };
    if (data !== null && data !== undefined) {
      options.body = query;
    }
    response = await fetch(`${process.env.POSTHOG_HOST}/${url}`, options);
    switch (response.status) {
      // HTTP: OK
      case 200:
        // Do nothing
        break;
      // HTTP Bad Request
      case 400:
      default:
        console.error(
          `PostHog: Received status ${response.status} from PostHog. Body follows.`,
        );
        let text = await response.text();
        console.error(text);
    }
  } catch (e) {
    console.error(`PostHog: Failure in useAPI`);
    Sentry.captureException(e);
    console.error(e);
  }
}

/**
 * Runs an individual search against the PostHog API
 * @param searchQuery The query to make
 * @param parameter The parameter to use in the URL. Defaults to `properties`.
 * @returns {Promise<*>} The parsed API response
 */
export async function individualSearch(searchQuery, parameter) {
  // Encoded either way: a phone distinct id like "+14045550123" would
  // otherwise reach PostHog as " 14045550123", since "+" means a space in a URL
  let query = encodeURIComponent(
    parameter ? String(searchQuery) : JSON.stringify(searchQuery),
  );
  let url = `https://app.posthog.com/api/projects/${process.env.POSTHOG_PROJECT_ID}/persons/?${parameter ? parameter : "properties"}=${query}`;

  const maxRetries = 3;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    let response;
    try {
      response = await rateLimitedFetch(url, {
        method: "get",
        headers: { Authorization: `Bearer ${process.env.POSTHOG_API_TOKEN}` },
      });
    } catch (e) {
      console.error(
        `PostHog: Error when making API call (attempt ${attempt}/${maxRetries}): ${e}`,
      );
      if (attempt === maxRetries) {
        Sentry.captureException(e);
        return [];
      }
      continue;
    }

    if (!response.ok) {
      console.error(
        `PostHog: API returned status ${response.status} (attempt ${attempt}/${maxRetries})`,
      );
      // rateLimitedFetch has already waited out a 429
      if (response.status === 429 || attempt === maxRetries) {
        Sentry.captureException(
          new Error(
            `PostHog: API returned status ${response.status} after ${maxRetries} attempts`,
          ),
        );
        return [];
      }
      continue;
    }

    let data;
    try {
      data = await response.text();
    } catch (e) {
      console.error(
        `PostHog: Error reading response body (attempt ${attempt}/${maxRetries}): ${e}`,
      );
      if (attempt === maxRetries) {
        Sentry.captureException(e);
        return [];
      }
      continue;
    }

    try {
      return JSON.parse(data);
    } catch (e) {
      console.error(
        `PostHog: Failed to parse JSON (attempt ${attempt}/${maxRetries}): ${e}`,
      );
      console.error(`PostHog: JSON data was:\n${data}`);
      if (attempt === maxRetries) {
        Sentry.captureException(e);
        return [];
      }
    }
  }

  return [];
}

/**
 * Searches for PostHog persons that have a phone number in their `phones` array,
 * `phone`, or `alternatePhone` properties using a HogQL query.
 * @param {string} phone The phone number to search for
 * @returns {Promise<string[]>} Array of matching distinct_ids
 */
export async function searchByPhone(phone) {
  if (!phone) return [];

  const maxRetries = 3;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    let response;
    try {
      // Extract digits for format-agnostic matching
      // e.g. "(678) 914-1874" -> "6789141874", "+16789141874" -> "16789141874"
      let digits = phone.replace(/\D/g, "");
      // Strip leading 1 for US numbers to get the 10-digit core
      let digits10 =
        digits.length === 11 && digits.startsWith("1")
          ? digits.slice(1)
          : digits;
      // Escape single quotes in the original phone for HogQL
      let safePhone = phone.replace(/'/g, "\\'");
      response = await rateLimitedFetch(
        `${process.env.POSTHOG_HOST}/api/projects/${process.env.POSTHOG_PROJECT_ID}/query/`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${process.env.POSTHOG_API_TOKEN}`,
          },
          body: JSON.stringify({
            query: {
              kind: "HogQLQuery",
              query: `SELECT distinct_id FROM person_distinct_ids WHERE replaceRegexpAll(person.properties.phone, '[^0-9]', '') LIKE '%${digits10}' OR replaceRegexpAll(person.properties.alternatePhone, '[^0-9]', '') LIKE '%${digits10}' OR replaceRegexpAll(toString(person.properties.phones), '[^0-9,]', '') LIKE '%${digits10}%' LIMIT 20`,
            },
          }),
        },
      );
    } catch (e) {
      console.error(
        `PostHog: HogQL phone search error (attempt ${attempt}/${maxRetries}): ${e}`,
      );
      if (attempt === maxRetries) {
        Sentry.captureException(e);
        return [];
      }
      continue;
    }

    if (!response.ok) {
      console.error(
        `PostHog: HogQL query returned status ${response.status} (attempt ${attempt}/${maxRetries})`,
      );
      // rateLimitedFetch has already waited out a 429
      if (response.status === 429 || attempt === maxRetries) {
        Sentry.captureException(
          new Error(
            `PostHog: HogQL query returned status ${response.status} after ${maxRetries} attempts`,
          ),
        );
        return [];
      }
      continue;
    }

    try {
      let data = await response.json();
      // Results are arrays of [distinct_id]
      return (data.results || []).map((row) => row[0]);
    } catch (e) {
      console.error(
        `PostHog: HogQL response parse error (attempt ${attempt}/${maxRetries}): ${e}`,
      );
      if (attempt === maxRetries) {
        Sentry.captureException(e);
        return [];
      }
    }
  }

  return [];
}

/**
 * Searches for a user based on a value and key.
 * @param key The key to search within
 * @param value The value to search for
 * @returns {Promise<*|null>} Matched users, null if none
 */
export async function searchByKey(key, value) {
  if (value !== null && value !== undefined) {
    /*
          TODO: Figure out how to do a case-insensitive search
          Ref: https://posthog.com/docs/api/persons#get-api-projects-project_id-persons
          One of their libraries has this: https://github.com/PostHog/posthog/blob/a074f9643fdc09419c8d8de3d7d036b7f8a1341c/rust/feature-flags/src/properties/property_models.rs#L5-L23
         */
    let query = [
      {
        key: key,
        value: value,
        operator: "exact",
        type: "person",
      },
    ];
    let results;
    try {
      results = await individualSearch(query, null);
    } catch (e) {
      Sentry.captureException(e);
      console.error(`PostHog: searchByKey error for ${key}:`, e);
      return null;
    }
    if (!results || !results.results || results.results.length === 0) {
      return null;
    } else {
      return results;
    }
  } else {
    return null;
  }
}

/**
 * Searches PostHog for a Contact
 * @param contact The contact to search for
 * @returns {undefined|string} The id of the first matching PostHog Person, or `undefined` if none
 */
export async function searchForUser(contact) {
  // If contact doesn't have data to search with, return undefined
  if (
    contact.name === undefined &&
    contact.email === undefined &&
    contact.phone === undefined &&
    contact.alternatePhone === undefined &&
    contact.address === undefined
  ) {
    return undefined;
  }

  // This will store all found IDs that match (can store the same one multiple times)
  let potentialIDs = [];

  // Search all contact parts in parallel — these are independent queries
  let [nameResults, emailResults, phoneIds, altPhoneIds, addressResults] =
    await Promise.all([
      searchByKey("name", contact.name),
      searchByKey("email", contact.email),
      searchByPhone(contact.phone),
      searchByPhone(contact.alternatePhone),
      searchByKey("address", contact.address),
    ]);

  if (nameResults !== null) {
    for (let result of nameResults.results) {
      potentialIDs.push(result["distinct_ids"][0]);
    }
  }
  if (emailResults !== null) {
    for (let result of emailResults.results) {
      potentialIDs.push(result["distinct_ids"][0]);
    }
  }
  for (let id of phoneIds) {
    potentialIDs.push(id);
  }
  for (let id of altPhoneIds) {
    potentialIDs.push(id);
  }
  if (addressResults !== null) {
    for (let result of addressResults.results) {
      potentialIDs.push(result["distinct_ids"][0]);
    }
  }

  if (potentialIDs.length === 0) {
    return undefined;
  }

  // Count occurrences in the array of possible, and return the most frequent one
  // This is because a person will likely match more searches if they match
  let counts = potentialIDs.reduce((a, c) => {
    a[c] = (a[c] || 0) + 1;
    return a;
  }, {});
  let maxCount = Math.max(...Object.values(counts));
  let mostFrequent = Object.keys(counts).filter((k) => counts[k] === maxCount);

  return mostFrequent[0];
}

/**
 * Gets the data at an index of a place's address_components
 * @param place Place to find data for
 * @param addressComponentIndex Index of address_components
 * @param key Key to get value from
 * @returns {string} The data, or empty string
 */
export function getPlaceLocationPart(place, addressComponentIndex, key) {
  // Guard against empty/malformed place data
  if (!place || !place[0] || !place[0].address_components) {
    return "";
  }
  // Check that the index exists in address_components
  if (place[0].address_components.length > addressComponentIndex) {
    // Check if we should return long_name or short_name
    if (key in place[0].address_components[addressComponentIndex]) {
      return place[0].address_components[addressComponentIndex][key];
    }
  }
  return "";
}

/**
 * Merges new phone numbers into an existing phones array, deduplicating by
 * normalized digits. Returns the merged array with original formatting preserved.
 * @param {string[]} existingPhones - Current phones array from PostHog
 * @param {string[]} newPhones - New phone numbers to add
 * @returns {string[]} Merged array with no duplicates
 */
function mergePhoneArrays(existingPhones, newPhones) {
  let seen = new Set();
  let merged = [];

  for (let phone of [...existingPhones, ...newPhones]) {
    let normalized = normalizePhoneNumber(phone);
    if (!normalized) continue;

    let digits = normalized.replace(/\D/g, "");
    if (!seen.has(digits)) {
      seen.add(digits);
      merged.push(normalized);
    }
  }

  return merged;
}

/**
 * Fetches the existing phones array for a PostHog person by distinct_id.
 * @param {string} distinctId
 * @returns {Promise<string[]>} The existing phones array, or empty array
 */
async function getExistingPhones(distinctId) {
  try {
    let result = await individualSearch(distinctId, "distinct_id");
    if (result?.results?.length > 0) {
      let phones = result.results[0].properties?.phones;
      if (Array.isArray(phones)) return phones;
    }
  } catch (e) {
    // Best-effort; don't block on failure
  }
  return [];
}

/**
 * Resolves an address to geo data via Google Maps for PostHog person properties
 * @param {string|null|undefined} address The address to resolve
 * @returns {Promise<object>} Geo properties object (empty if no address or lookup fails)
 */
async function resolveGeoData(address) {
  // An address with no parts, like ", , " or "N/A, , ", isn't worth a lookup
  if (!/[a-z0-9]/i.test(String(address ?? "").replace(/\bN\/A\b/gi, ""))) {
    return {};
  }

  let place = await GoogleMaps.searchPlace(address);
  if (place === null || place === undefined || place.length === 0) {
    console.error(`PostHog: No place found for ${address} on Google Maps.`);
    return {};
  }

  return {
    $geoip_city_name: getPlaceLocationPart(place, 2, "long_name"),
    $geoip_country_code: getPlaceLocationPart(place, 5, "short_name"),
    $geoip_country_name: getPlaceLocationPart(place, 5, "long_name"),
    $geoip_postal_code: getPlaceLocationPart(place, 6, "long_name"),
    $geoip_subdivision_1_name: getPlaceLocationPart(place, 3, "long_name"),
    $initial_geoip_city_name: getPlaceLocationPart(place, 2, "long_name"),
    $initial_geoip_country_code: getPlaceLocationPart(place, 5, "short_name"),
    $initial_geoip_country_name: getPlaceLocationPart(place, 5, "long_name"),
    $initial_geoip_postal_code: getPlaceLocationPart(place, 6, "long_name"),
    $initial_geoip_subdivision_1_name: getPlaceLocationPart(
      place,
      3,
      "long_name",
    ),
  };
}

/**
 * Logs the contact to PostHog, updating the client if they already exist.
 * Used for non-Jobber contacts (website forms, Google Ads leads, etc.)
 * that don't have a stable Jobber client ID.
 * @param contact The client to log to PostHog
 * @returns {Promise<string>} The ID of the client in PostHog
 */
export async function sendClientToPostHog(contact) {
  // Search for the person in PostHog
  let id;
  // Use E.164 phone as a stable distinct_id when available, to prevent
  // duplicates from race conditions (e.g. SASO call + outbound call within seconds).
  // This will be merged into the Jobber client ID later by logClient's merge step.
  let phoneE164 = contact.phone ? toE164(contact.phone) : null;
  if (!phoneE164 && contact.alternatePhone) {
    phoneE164 = toE164(contact.alternatePhone);
  }
  id = phoneE164 || crypto.randomBytes(16).toString("hex");

  let posthogPerson = await searchForUser(contact);
  let existingPhones = [];
  let isJobberPerson = false;
  let existingAddress = null;
  let existingCallrailSource = null;

  // If this is a new person, add them to PostHog
  if (posthogPerson === undefined) {
    console.info(`PostHog: Adding ${contact.name || id} to PostHog`);
  } else {
    id = posthogPerson;
    console.info(
      `PostHog: Matched ${contact.name || contact.phone || id} to PostHog ID ${id}`,
    );

    // Get the matched person in PostHog
    let fullPostHogPerson = await individualSearch(`${id}`, "distinct_id");
    if (
      fullPostHogPerson &&
      fullPostHogPerson.results &&
      fullPostHogPerson.results.length > 0
    ) {
      fullPostHogPerson = fullPostHogPerson.results[0];

      // Capture existing phones for merging
      if (Array.isArray(fullPostHogPerson.properties?.phones)) {
        existingPhones = fullPostHogPerson.properties.phones;
      }

      // Track the existing address so we can skip geo resolution if unchanged
      existingAddress = fullPostHogPerson.properties?.address ?? null;
      existingCallrailSource =
        fullPostHogPerson.properties?.callrailSource ?? null;

      // If this person already has Jobber data, don't overwrite core fields
      // (name, phone, email, address) — Jobber is the source of truth
      if (fullPostHogPerson.properties?.jobberWebUri) {
        isJobberPerson = true;
      }

      // If the person is the same as what we would set, don't send to PostHog. This cuts down on unnecessary events.
      let same = true;
      if (
        contact.name !== fullPostHogPerson.properties.name ||
        contact.phone !== fullPostHogPerson.properties.phone ||
        contact.email !== fullPostHogPerson.properties.email ||
        contact.address !== fullPostHogPerson.properties.address
      ) {
        same = false;
      }
      if (same) {
        return id;
      }
    } else {
      // Person matched by search but not yet indexed by distinct_id lookup —
      // this can happen with newly created persons. Proceed with $identify.
      console.info(
        `PostHog: Person ${id} not yet available via distinct_id lookup, will identify anyway.`,
      );
    }
  }

  // Only resolve geo data if the address is new or changed, to avoid
  // unnecessary Google Maps API calls for existing persons.
  let clientData = {};
  let addressChanged = contact.address && contact.address !== existingAddress;
  if (addressChanged || posthogPerson === undefined) {
    clientData = await resolveGeoData(contact.address);
  }

  // Identify the user to allow PostHog to display client details properly.
  // Only include non-null fields to avoid overwriting existing data with nulls
  // (e.g. when a Twilio call logs only a phone number).
  // If the person already has Jobber data, don't overwrite core fields —
  // Jobber is the source of truth for name, phone, email, address.
  if (!isJobberPerson) {
    if (contact.name) clientData.name = contact.name;
    if (contact.phone) clientData.phone = contact.phone;
    if (contact.email) clientData.email = contact.email;
    if (contact.address) clientData.address = contact.address;
  }
  // Always update contact source and CallRail source regardless
  if (contact.type) clientData.latestContactSource = contact.type;

  // Look up CallRail details using the actual calling number, but only if
  // the person doesn't already have a CallRail source (avoids redundant API calls).
  // A stored value of "none" means we already checked and found nothing.
  let callrailGclid = null;
  if (!existingCallrailSource) {
    let callrailPhone = contact.alternatePhone || contact.phone;
    if (callrailPhone) {
      let details = await CallRail.getCallDetails(callrailPhone);
      if (details.source) {
        clientData.callrailSource = details.source;
      } else {
        clientData.callrailSource = "none";
      }
      callrailGclid = details.gclid;
    }
  }

  // Merge any new phone numbers into the existing phones array
  let newPhones = [];
  if (contact.phone) newPhones.push(contact.phone);
  if (contact.alternatePhone) newPhones.push(contact.alternatePhone);
  if (newPhones.length > 0 || existingPhones.length > 0) {
    clientData.phones = mergePhoneArrays(existingPhones, newPhones);
  }
  let identifyData = {
    api_key: process.env.POSTHOG_TOKEN,
    distinct_id: id,
    event: "$identify",
    $set: clientData,
  };

  await useAPI("capture/", "post", identifyData);

  // If CallRail provided a GCLID, try to merge this contact with the
  // anonymous website visitor who clicked the Google Ad (same GCLID).
  if (callrailGclid) {
    try {
      let gclidPerson = await individualSearch(
        [
          {
            key: "$initial_gclid",
            value: callrailGclid,
            operator: "exact",
            type: "person",
          },
        ],
        null,
      );
      if (gclidPerson?.results?.length > 0) {
        let visitorId = gclidPerson.results[0].distinct_ids?.[0];
        if (visitorId && visitorId !== id) {
          console.log(
            `PostHog: Merging website visitor ${visitorId} with contact ${id} via GCLID ${callrailGclid}`,
          );
          await useAPI("capture/", "post", {
            api_key: process.env.POSTHOG_TOKEN,
            event: "$create_alias",
            properties: {
              distinct_id: id,
              alias: visitorId,
            },
          });
        }
      }
    } catch (e) {
      // GCLID merge is best-effort; don't block on failure
      console.warn("PostHog: GCLID merge failed:", e.message);
    }
  }

  return id;
}

/**
 * Logs a contact to PostHog
 * @param contact The Contact that was parsed
 * @param originalMessage The message that was parsed into a contact.
 */
export async function logContact(contact, originalMessage) {
  // Jobber requests come with their client, so log them under its Jobber ID
  // rather than matching people by name, email or phone
  let id = contact.jobberClient
    ? await logClient(contact.jobberClient)
    : await sendClientToPostHog(contact);

  // Create an event for the person in PostHog
  let captureData = {
    api_key: process.env.POSTHOG_TOKEN,
    event: "contact made",
    properties: {
      distinct_id: id,
      type: contact.type,
      message: contact.message,
      originalMessage: originalMessage,
      source: contact.source,
      hasPhone: Boolean(contact.phone || contact.alternatePhone),
      $set: { latestContactSource: contact.type },
    },
  };
  await useAPI("capture/", "post", captureData);

  // Send all queued data to PostHog
}
events.on("posthog-log-contact", logContact);

/**
 * Records a CallRail call's marketing source in PostHog, from CallRail's
 * post-call webhook. The webhook already carries the source, so this never
 * calls the (paid) CallRail API.
 *
 * Each call becomes a "callrail call" event with its source, so every call is
 * attributed, not just a caller's first one. The caller's person also gets
 * latestCallrailSource and firstCallrailSource, and callrailSource is filled
 * in when it was missing or "none" (the paid lookup in sendClientToPostHog
 * found nothing).
 *
 * Never throws.
 * @param {object} call - The CallRail post-call webhook body
 */
export async function logCallRailCall(call) {
  try {
    const phone = toE164(call?.customer_phone_number);
    if (!phone) {
      return;
    }

    const ids = await searchByPhone(phone);
    // Same fallback identity sendClientToPostHog uses for a new caller
    const id = ids[0] || phone;
    // source is the caller's marketing source (Google Ads, Google Organic,
    // Direct, ...); source_name is the tracking number's name (e.g. "Website
    // pool"), which says nothing about where a website caller came from
    const source = call.source || call.source_name || null;

    let existingSource = null;
    if (ids[0]) {
      const person = await individualSearch(id, "distinct_id");
      existingSource = person?.results?.[0]?.properties?.callrailSource ?? null;
    }

    const set = {};
    const setOnce = {};
    if (source) {
      set.latestCallrailSource = source;
      setOnce.firstCallrailSource = source;
      if (!existingSource || existingSource === "none") {
        set.callrailSource = source;
      }
    }
    if (call.medium) set.latestCallrailMedium = call.medium;

    await useAPI("capture/", "post", {
      api_key: process.env.POSTHOG_TOKEN,
      distinct_id: id,
      event: "$identify",
      $set: set,
      $set_once: setOnce,
    });

    await useAPI("capture/", "post", {
      api_key: process.env.POSTHOG_TOKEN,
      event: "callrail call",
      ...(call.start_time ? { timestamp: call.start_time } : {}),
      properties: {
        distinct_id: id,
        source,
        medium: call.medium || null,
        campaign: call.campaign || null,
        firstCall: call.first_call === true,
        answered: call.answered === true,
        durationSeconds: Number(call.duration) || 0,
        direction: call.direction || null,
        hasGclid: Boolean(call.gclid),
        trackingNumber: call.tracking_phone_number || null,
        trackerName: call.source_name || null,
        callId: call.resource_id || null,
      },
    });
  } catch (e) {
    Sentry.captureException(e);
    console.error("PostHog: Error logging CallRail call:", e);
  }
}
events.on("posthog-log-callrail-call", logCallRailCall);

/**
 * Logs a created client in Jobber to PostHog.
 * Uses the Jobber client ID as the distinct_id to guarantee a stable identity
 * and avoid duplicate persons from race conditions or search mismatches.
 * @param jobberClient The Jobber client object (with phones, emails, billingAddress, etc.)
 * @returns {Promise<string>} The Jobber client ID used as PostHog distinct_id
 */
export async function logClient(jobberClient) {
  let id = jobberClient.id;
  let fingerprint = JSON.stringify([
    jobberClient.name,
    jobberClient.emails,
    jobberClient.phones,
    jobberClient.billingAddress,
    jobberClient.jobberWebUri,
    jobberClient.isCompany,
    jobberClient.companyName,
    jobberClient.leadSource,
  ]);

  // Reuse a recent or in-flight log of the same details
  let logged = loggedClients.get(id);
  if (logged?.fingerprint === fingerprint) {
    if (logged.pending) {
      return logged.pending;
    }
    if (Date.now() - logged.at < LOGGED_CLIENT_TTL_MS) {
      console.log(
        `PostHog: Client ${id} is unchanged since it was last logged`,
      );
      return id;
    }
  }

  let entry = { fingerprint, at: 0, pending: null };
  let forget = () => {
    if (loggedClients.get(id) === entry) {
      loggedClients.delete(id);
    }
  };
  entry.pending = sendJobberClient(jobberClient).then(
    (remember) => {
      entry.pending = null;
      entry.at = Date.now();
      if (!remember) {
        forget();
      }
      return id;
    },
    (e) => {
      forget();
      throw e;
    },
  );
  loggedClients.set(id, entry);
  return entry.pending;
}

/**
 * Whether a name is specific enough to merge people by. Yelp leads come in as
 * "Mike R." or just "Mike", which many different customers share.
 * @param {string | null | undefined} name
 * @returns {boolean}
 */
function isDistinctiveName(name) {
  let words = name?.trim().split(/\s+/) ?? [];
  return words.length >= 2 && words.at(-1).replace(/\.$/, "").length > 1;
}

/**
 * Sends a Jobber client to PostHog for logClient.
 * @returns {Promise<boolean>} Whether the person lookup succeeded, so the
 *   client can be skipped until its details change
 */
async function sendJobberClient(jobberClient) {
  let defaultEmail;
  if ("emails" in jobberClient) {
    for (let i = 0; i < jobberClient.emails.length; i++) {
      if (jobberClient.emails[i]["primary"]) {
        defaultEmail = jobberClient.emails[i].address;
      }
    }
  }

  let defaultPhone;
  if ("phones" in jobberClient) {
    if (jobberClient.phones.length > 0) {
      defaultPhone = jobberClient.phones[0].number;
      for (let i = 0; i < jobberClient.phones.length; i++) {
        if (jobberClient.phones[i]["primary"]) {
          defaultPhone = jobberClient.phones[i].number;
        }
      }
    }
  }

  let address = "";
  if (jobberClient["billingAddress"] !== null) {
    if ("street" in jobberClient["billingAddress"]) {
      address += `${jobberClient["billingAddress"]["street"]} `;
    }
    if ("city" in jobberClient["billingAddress"]) {
      address += `${jobberClient["billingAddress"]["city"]} `;
    }
    if ("province" in jobberClient["billingAddress"]) {
      address += `${jobberClient["billingAddress"]["province"]} `;
    }
    if ("postalCode" in jobberClient["billingAddress"]) {
      address += `${jobberClient["billingAddress"]["postalCode"]}`;
    }
  }

  let id = jobberClient.id;
  let resolvedAddress = address !== "" ? address : null;

  // Only resolve geo data if the address is new or changed, to avoid
  // unnecessary Google Maps API calls for existing persons.
  let existingPerson = await individualSearch(`${id}`, "distinct_id");
  // A failed lookup returns [], with no results list. Then the person's
  // phones aren't known, so they're left alone instead of overwritten.
  let lookupFailed = !Array.isArray(existingPerson?.results);
  let existingAddress = null;
  let existingPhones = [];
  if (existingPerson?.results?.length > 0) {
    existingAddress = existingPerson.results[0].properties?.address ?? null;
    if (Array.isArray(existingPerson.results[0].properties?.phones)) {
      existingPhones = existingPerson.results[0].properties.phones;
    }
  }

  let clientData = {};
  if (resolvedAddress && resolvedAddress !== existingAddress) {
    clientData = await resolveGeoData(resolvedAddress);
  }

  clientData.name = jobberClient.name;
  clientData.phone = defaultPhone ? normalizePhoneNumber(defaultPhone) : null;
  clientData.email = defaultEmail || null;
  clientData.address = resolvedAddress;
  clientData.jobberWebUri = jobberClient.jobberWebUri || null;
  clientData.isCompany = jobberClient.isCompany || false;
  clientData.companyName = jobberClient.companyName || null;
  // Only some queries ask Jobber for the lead source, so don't clear it when missing
  if ("leadSource" in jobberClient) {
    // Jobber's Yelp integration sends "Yelp Leads " with a trailing space
    clientData.leadSource = jobberClient.leadSource?.trim() || null;
  }

  // Merge Jobber phone numbers with any existing phones in PostHog
  // (e.g. a Twilio caller ID that Jobber doesn't know about)
  let jobberPhones =
    "phones" in jobberClient ? jobberClient.phones.map((p) => p.number) : [];
  if (!lookupFailed) {
    clientData.phones = mergePhoneArrays(existingPhones, jobberPhones);
  }

  let identifyData = {
    api_key: process.env.POSTHOG_TOKEN,
    distinct_id: id,
    event: "$identify",
    $set: clientData,
  };

  await useAPI("capture/", "post", identifyData);

  // Search for old duplicate persons (created with random hex IDs) and merge them
  try {
    let duplicateIds = new Set();

    let searchFields = [
      ["name", isDistinctiveName(jobberClient.name) ? jobberClient.name : null],
      ["email", defaultEmail],
      ["phone", defaultPhone],
    ];

    for (let [key, value] of searchFields) {
      let results = await searchByKey(key, value);
      if (results !== null) {
        for (let result of results.results) {
          // If this person already has our Jobber ID, they're already merged — skip
          if (result["distinct_ids"].includes(id)) {
            continue;
          }
          for (let distinctId of result["distinct_ids"]) {
            duplicateIds.add(distinctId);
          }
        }
      }
    }

    // Also search by all client phones via HogQL (finds persons in phone, alternatePhone, and phones array)
    for (let phoneEntry of jobberClient.phones || []) {
      let phoneIds = await searchByPhone(phoneEntry.number);
      for (let phoneId of phoneIds) {
        if (phoneId !== id) {
          duplicateIds.add(phoneId);
        }
      }
    }

    // Skip distinct_ids already on this person so we don't re-merge them
    let ownIds = new Set([
      id,
      ...(existingPerson?.results?.[0]?.["distinct_ids"] || []),
    ]);

    for (let duplicateId of duplicateIds) {
      if (ownIds.has(duplicateId)) continue;
      console.info(
        `PostHog: Merging duplicate person ${duplicateId} into ${id}`,
      );
      await useAPI("capture/", "post", {
        api_key: process.env.POSTHOG_TOKEN,
        event: "$merge_dangerously",
        distinct_id: id,
        properties: {
          alias: duplicateId,
        },
      });
    }
  } catch (e) {
    Sentry.captureException(e);
    console.error("PostHog: Error merging duplicate persons:", e);
  }

  return !lookupFailed;
}

/**
 * Logs a user in Jobber to PostHog
 * @param jobberUser The user in Jobber
 */
export async function logEmployee(jobberUser) {
  // Identify the user to allow PostHog to display employee details properly
  let userData = {
    name: jobberUser.name.full,
    phone:
      normalizePhoneNumber(jobberUser.phone.friendly) ||
      jobberUser.phone.friendly,
    email: jobberUser.email.raw,
    uuid: jobberUser.uuid,
    id: jobberUser.id,
  };

  let identifyData = {
    api_key: process.env.POSTHOG_TOKEN,
    distinct_id: jobberUser.uuid,
    event: "$identify",
    $set: userData,
  };

  await useAPI("capture/", "post", identifyData);

  return jobberUser.uuid;
}

async function logInvoiceEvent(eventName, jobberInvoice, clientID) {
  let jobs = jobberInvoice.jobs ? jobberInvoice.jobs.nodes : [];
  let captureData = {
    api_key: process.env.POSTHOG_TOKEN,
    event: eventName,
    properties: {
      distinct_id: clientID,
      subject: jobberInvoice.subject,
      invoiceNumber: jobberInvoice.invoiceNumber,
      depositAmount: jobberInvoice["amounts"].depositAmount,
      discountAmount: jobberInvoice["amounts"].discountAmount,
      invoiceBalance: jobberInvoice["amounts"].invoiceBalance,
      paymentsTotal: jobberInvoice["amounts"].paymentsTotal,
      subtotal: jobberInvoice["amounts"].subtotal,
      total: jobberInvoice["amounts"].total,
      // Used by the commission report
      invoiceId: jobberInvoice.id,
      invoiceStatus: jobberInvoice.invoiceStatus,
      issuedDate: jobberInvoice.issuedDate,
      // Jobber sets this when the invoice is paid in full
      receivedDate: jobberInvoice.receivedDate,
      salespersonId: jobberInvoice.salesperson
        ? jobberInvoice.salesperson.id
        : null,
      salespersonName: jobberInvoice.salesperson?.name
        ? jobberInvoice.salesperson.name.full
        : null,
      // Same IDs as linkedJob on expense events
      jobIds: jobs.map((job) => job.id),
      jobNumbers: jobs.map((job) => job.jobNumber),
      clientTags: jobberInvoice.clientTags ?? null,
    },
  };
  await useAPI("capture/", "post", captureData);
}

/**
 * Logs a created Invoice in Jobber to PostHog
 * @param jobberInvoice The Invoice that was parsed
 * @param clientID The client ID to use for the event
 */
export async function logInvoice(jobberInvoice, clientID) {
  await logInvoiceEvent("invoice made", jobberInvoice, clientID);
}

/**
 * Logs an updated Invoice in Jobber to PostHog, e.g. when it's paid
 * @param jobberInvoice The Invoice that was parsed
 * @param clientID The client ID to use for the event
 */
export async function logInvoiceUpdate(jobberInvoice, clientID) {
  await logInvoiceEvent("invoice updated", jobberInvoice, clientID);
}

/**
 * Logs a created quote in Jobber to PostHog
 * @param jobberQuote The quote that was parsed
 * @param clientID The client ID to use for the event
 */
export async function logQuote(jobberQuote, clientID) {
  // Create an event for quote in PostHog
  let captureData = {
    api_key: process.env.POSTHOG_TOKEN,
    event: "quote made",
    properties: {
      distinct_id: clientID,
      quoteNumber: jobberQuote.quoteNumber,
      quoteStatus: jobberQuote.quoteStatus,
      depositAmount: jobberQuote["amounts"].depositAmount,
      discountAmount: jobberQuote["amounts"].discountAmount,
      outstandingDepositAmount: jobberQuote["amounts"].outstandingDepositAmount,
      subtotal: jobberQuote["amounts"].subtotal,
      total: jobberQuote["amounts"].total,
    },
  };
  await useAPI("capture/", "post", captureData);
}

/**
 * Logs a created quote in Jobber to PostHog
 * @param jobberQuote The quote that was parsed
 * @param clientID The client ID to use for the event
 */
export async function logQuoteUpdate(jobberQuote, clientID) {
  // Check if the quote is not accepted
  if (jobberQuote.quoteStatus === "approved") {
    // Create an event for quote in PostHog
    let captureData = {
      api_key: process.env.POSTHOG_TOKEN,
      event: "quote accepted",
      properties: {
        distinct_id: clientID,
        quoteNumber: jobberQuote.quoteNumber,
        quoteStatus: jobberQuote.quoteStatus,
        depositAmount: jobberQuote["amounts"].depositAmount,
        discountAmount: jobberQuote["amounts"].discountAmount,
        outstandingDepositAmount:
          jobberQuote["amounts"].outstandingDepositAmount,
        subtotal: jobberQuote["amounts"].subtotal,
        total: jobberQuote["amounts"].total,
      },
    };
    await useAPI("capture/", "post", captureData);
  }
}

/**
 * Logs a created job in Jobber to PostHog
 * @param jobberJob The job that was parsed
 * @param clientID The client ID to use for the event
 */
export async function logJob(jobberJob, clientID) {
  // Create an event for job in PostHog
  let captureData = {
    api_key: process.env.POSTHOG_TOKEN,
    event: "job made",
    properties: {
      distinct_id: clientID,
      jobNumber: jobberJob.jobNumber,
      jobStatus: jobberJob.jobStatus,
      title: jobberJob.title,
      total: jobberJob.total,
    },
  };
  await useAPI("capture/", "post", captureData);
}

/**
 * Logs an edited job in Jobber to PostHog
 * @param jobberJob The job that was parsed
 * @param clientID The client ID to use for the event
 */
export async function logJobUpdate(jobberJob, clientID) {
  // Create an event for job in PostHog
  let captureData = {
    api_key: process.env.POSTHOG_TOKEN,
    event: "job updated",
    properties: {
      distinct_id: clientID,
      jobNumber: jobberJob.jobNumber,
      jobStatus: jobberJob.jobStatus,
      title: jobberJob.title,
      total: jobberJob.total,
    },
  };
  await useAPI("capture/", "post", captureData);
}

async function logPaymentEvent(eventName, jobberPayment, clientID) {
  let captureData = {
    api_key: process.env.POSTHOG_TOKEN,
    event: eventName,
    properties: {
      distinct_id: clientID,
      adjustmentType: jobberPayment.adjustmentType,
      amount: jobberPayment.amount,
      details: jobberPayment.details,
      paymentOrigin: jobberPayment.paymentOrigin,
      paymentType: jobberPayment.paymentType,
    },
  };
  await useAPI("capture/", "post", captureData);
}

/**
 * Logs a created payment in Jobber to PostHog
 * @param jobberPayment The payment that was parsed
 * @param clientID The client ID to use for the event
 */
export async function logPayment(jobberPayment, clientID) {
  await logPaymentEvent("payment made", jobberPayment, clientID);
}

/**
 * Logs a payment update in Jobber to PostHog
 * @param jobberPayment The payment that was parsed
 * @param clientID The client ID to use for the event
 */
export async function logPaymentUpdate(jobberPayment, clientID) {
  await logPaymentEvent("payment updated", jobberPayment, clientID);
}

async function logPayoutEvent(eventName, jobberPayout) {
  let captureData = {
    api_key: process.env.POSTHOG_TOKEN,
    event: eventName,
    properties: {
      distinct_id: "jobber-service",
      arrivalDate: jobberPayout.arrivalDate,
      created: jobberPayout.created,
      currency: jobberPayout.currency,
      feeAmount: jobberPayout.feeAmount,
      grossAmount: jobberPayout.grossAmount,
      id: jobberPayout.id,
      identifier: jobberPayout.identifier,
      netAmount: jobberPayout.netAmount,
      payoutMethod: jobberPayout.payoutMethod,
      status: jobberPayout.status,
      type: jobberPayout.type,
    },
  };
  await useAPI("capture/", "post", captureData);
}

/**
 * Logs a created payout in Jobber to PostHog
 * @param jobberPayout The payout that was parsed
 */
export async function logPayout(jobberPayout) {
  await logPayoutEvent("payout made", jobberPayout);
}

/**
 * Logs a payout update in Jobber to PostHog
 * @param jobberPayout The payout that was parsed
 */
export async function logPayoutUpdate(jobberPayout) {
  await logPayoutEvent("payout updated", jobberPayout);
}

async function logPropertyEvent(eventName, jobberProperty, clientID) {
  let captureData = {
    api_key: process.env.POSTHOG_TOKEN,
    event: eventName,
    properties: {
      distinct_id: clientID,
      isBillingAddress: jobberProperty.isBillingAddress,
      jobberWebUri: jobberProperty.jobberWebUri,
      routingOrder: jobberProperty.routingOrder,
      taxRate: jobberProperty.taxRate,
    },
  };
  await useAPI("capture/", "post", captureData);
}

/**
 * Logs a property create in Jobber to PostHog
 * @param jobberProperty The property that was parsed
 * @param clientID The client ID to use for the event
 */
export async function logProperty(jobberProperty, clientID) {
  await logPropertyEvent("property made", jobberProperty, clientID);
}

/**
 * Logs a property update in Jobber to PostHog
 * @param jobberProperty The property that was parsed
 * @param clientID The client ID to use for the event
 */
export async function logPropertyUpdate(jobberProperty, clientID) {
  await logPropertyEvent("property updated", jobberProperty, clientID);
}

async function logVisitEvent(eventName, jobberVisit, clientID) {
  let name;
  if (jobberVisit.createdBy !== null && jobberVisit.createdBy !== undefined) {
    if (
      jobberVisit.createdBy.name !== null &&
      jobberVisit.createdBy.name !== undefined
    ) {
      name = jobberVisit.createdBy.name.full;
    }
  }

  let captureData = {
    api_key: process.env.POSTHOG_TOKEN,
    event: eventName,
    properties: {
      distinct_id: clientID,
      allDay: jobberVisit.allDay,
      completedAt: jobberVisit.completedAt,
      createdAt: jobberVisit.createdAt,
      createdBy: name,
      duration: jobberVisit.duration,
      endAt: jobberVisit.endAt,
      instructions: jobberVisit.instructions,
      isComplete: jobberVisit.isComplete,
      isDefaultTitle: jobberVisit.isDefaultTitle,
      isLastScheduledVisit: jobberVisit.isLastScheduledVisit,
      overrideOrder: jobberVisit.overrideOrder,
      startAt: jobberVisit.startAt,
      title: jobberVisit.title,
      visitStatus: jobberVisit.visitStatus,
    },
  };
  await useAPI("capture/", "post", captureData);
}

/**
 * Logs a visit create in Jobber to PostHog
 * @param jobberVisit The visit that was parsed
 * @param clientID The client ID to use for the event
 */
export async function logVisit(jobberVisit, clientID) {
  await logVisitEvent("visit made", jobberVisit, clientID);
}

/**
 * Logs a visit update in Jobber to PostHog
 * @param jobberVisit The visit that was parsed
 * @param clientID The client ID to use for the event
 */
export async function logVisitUpdate(jobberVisit, clientID) {
  await logVisitEvent("visit updated", jobberVisit, clientID);
}

/**
 * Logs a visit completion in Jobber to PostHog
 * @param jobberVisit The visit that was parsed
 * @param clientID The client ID to use for the event
 */
export async function logVisitComplete(jobberVisit, clientID) {
  await logVisitEvent("visit completed", jobberVisit, clientID);
}

async function logExpenseEvent(eventName, jobberExpense, userID) {
  let captureData = {
    api_key: process.env.POSTHOG_TOKEN,
    event: eventName,
    properties: {
      distinct_id: userID,
      createdAt: jobberExpense.createdAt,
      date: jobberExpense.date,
      description: jobberExpense.description,
      id: jobberExpense.id,
      linkedJob: jobberExpense.linkedJob ? jobberExpense.linkedJob.id : null,
      paidBy: jobberExpense.paidBy ? jobberExpense.paidBy.id : null,
      reimbursableTo: jobberExpense.reimbursableTo
        ? jobberExpense.reimbursableTo.id
        : null,
      title: jobberExpense.title,
      total: jobberExpense.total,
      updatedAt: jobberExpense.updatedAt,
    },
  };
  await useAPI("capture/", "post", captureData);
}

/**
 * Logs an expense creation in Jobber to PostHog
 * @param jobberExpense The expense that was parsed
 * @param userID The user ID to use for the event
 */
export async function logExpenseCreate(jobberExpense, userID) {
  await logExpenseEvent("expense created", jobberExpense, userID);
}

/**
 * Logs an expense update in Jobber to PostHog
 * @param jobberExpense The expense that was parsed
 * @param userID The user ID to use for the event
 */
export async function logExpenseUpdate(jobberExpense, userID) {
  await logExpenseEvent("expense updated", jobberExpense, userID);
}

/**
 * Logs a deleted expense in Jobber to PostHog, so reports can leave it out
 * @param expenseID The Jobber ID of the deleted expense
 */
export async function logExpenseDestroy(expenseID) {
  let captureData = {
    api_key: process.env.POSTHOG_TOKEN,
    event: "expense deleted",
    properties: {
      // The expense details are gone by now, so there's no user to attach it to
      distinct_id: expenseID,
      id: expenseID,
    },
  };
  await useAPI("capture/", "post", captureData);
}

/**
 * Logs a request update in Jobber to PostHog
 * @param jobberRequest The request that was parsed
 * @param clientID The client ID to use for the event
 */
export async function logRequestUpdate(jobberRequest, clientID) {
  // Create an event for request in PostHog

  let name;
  if (
    jobberRequest.createdBy !== null &&
    jobberRequest.createdBy !== undefined
  ) {
    if (
      jobberRequest.createdBy.name !== null &&
      jobberRequest.createdBy.name !== undefined
    ) {
      name = jobberRequest.createdBy.name.full;
    }
  }

  let address = null;
  if (
    jobberRequest.client.billingAddress !== null &&
    jobberRequest.client.billingAddress !== undefined
  ) {
    address = `${jobberRequest.client.billingAddress.street}, ${jobberRequest.client.billingAddress.city} ${jobberRequest.client.billingAddress.province}, ${jobberRequest.client.billingAddress.postalCode}`;
  }
  if (jobberRequest.property !== null && jobberRequest.property !== undefined) {
    if (
      jobberRequest.property.address !== null &&
      jobberRequest.property.address !== undefined
    ) {
      address = `${jobberRequest.property.address.street}, ${jobberRequest.property.address.city} ${jobberRequest.property.address.province}, ${jobberRequest.property.address.postalCode}`;
    }
  }

  let captureData = {
    api_key: process.env.POSTHOG_TOKEN,
    event: "request updated",
    properties: {
      distinct_id: clientID,
      companyName: jobberRequest.companyName,
      contactName: jobberRequest.contactName,
      createdAt: jobberRequest.createdAt,
      email: jobberRequest.email,
      jobberWebUri: jobberRequest.jobberWebUri,
      phone: jobberRequest.phone,
      address: jobberRequest.address,
      referringClient: jobberRequest.referringClient
        ? jobberRequest.referringClient.name
        : null,
      requestStatus: jobberRequest.requestStatus,
      source: jobberRequest.source,
      title: jobberRequest.title,
      updatedAt: jobberRequest.updatedAt,
    },
  };
  await useAPI("capture/", "post", captureData);
}

/**
 * Logs an inbound call to PostHog
 * @param {object} callData
 * @param {string} callData.from - Customer phone number
 * @param {string} callData.to - Twilio number that was called
 * @param {string} callData.routedTo - Employee number or fallback the call was routed to
 * @param {string|null} callData.assignedEmployee - Slack user ID of assigned employee
 * @param {string|null} callData.assignedEmployeeName - Name of assigned employee
 */
export async function logInboundCall(callData) {
  let id = await sendClientToPostHog(
    new Contact(null, null, callData.from, null, null, null, null),
  );

  let captureData = {
    api_key: process.env.POSTHOG_TOKEN,
    event: "inbound call",
    properties: {
      distinct_id: id,
      from: callData.from,
      to: callData.to,
      routedTo: callData.routedTo,
      assignedEmployee: callData.assignedEmployee,
      assignedEmployeeName: callData.assignedEmployeeName,
    },
  };
  await useAPI("capture/", "post", captureData);
}

/**
 * Logs a missed call to PostHog
 * @param {object} callData
 * @param {string} callData.from - Customer phone number
 * @param {string} callData.to - Twilio number that was called
 * @param {string} callData.reason - Why the call was missed
 */
export async function logMissedCall(callData) {
  let id = await sendClientToPostHog(
    new Contact(null, null, callData.from, null, null, null, null),
  );

  let captureData = {
    api_key: process.env.POSTHOG_TOKEN,
    event: "missed call",
    properties: {
      distinct_id: id,
      from: callData.from,
      to: callData.to,
      reason: callData.reason,
    },
  };
  await useAPI("capture/", "post", captureData);
}

/**
 * Logs an outbound call the customer never answered to PostHog
 * @param {object} callData
 * @param {string} callData.customerPhone - Customer phone number
 * @param {string} [callData.twilioNumber] - Twilio number the employee called from
 * @param {string} callData.reason - Twilio dial status (no-answer, busy, failed, canceled)
 */
export async function logOutboundCallNotConnected(callData) {
  let id = await sendClientToPostHog(
    new Contact(null, null, callData.customerPhone, null, null, null, null),
  );

  let captureData = {
    api_key: process.env.POSTHOG_TOKEN,
    event: "outbound call not connected",
    properties: {
      distinct_id: id,
      customerPhone: callData.customerPhone,
      twilioNumber: callData.twilioNumber,
      reason: callData.reason,
    },
  };
  await useAPI("capture/", "post", captureData);
}

/**
 * Logs a voicemail to PostHog
 * @param {object} callData
 * @param {string} callData.from - Customer phone number
 * @param {string} callData.to - Twilio number that was called
 * @param {number} callData.duration - Voicemail duration in seconds
 */
export async function logVoicemail(callData) {
  let id = await sendClientToPostHog(
    new Contact(null, null, callData.from, null, null, null, null),
  );

  let captureData = {
    api_key: process.env.POSTHOG_TOKEN,
    event: "voicemail left",
    properties: {
      distinct_id: id,
      from: callData.from,
      to: callData.to,
      duration: callData.duration,
    },
  };
  await useAPI("capture/", "post", captureData);
}

/**
 * Logs an outbound call to PostHog
 * @param {object} callData
 * @param {string} callData.customerPhone - Customer phone number
 * @param {string} callData.employeePhone - Employee phone number
 * @param {string} callData.twilioNumber - Twilio number used for the call
 * @param {string} callData.callSid - Twilio call SID
 */
export async function logOutboundCall(callData) {
  let id = await sendClientToPostHog(
    new Contact(null, null, callData.customerPhone, null, null, null, null),
  );

  let captureData = {
    api_key: process.env.POSTHOG_TOKEN,
    event: "outbound call",
    properties: {
      distinct_id: id,
      customerPhone: callData.customerPhone,
      employeePhone: callData.employeePhone,
      twilioNumber: callData.twilioNumber,
      callSid: callData.callSid,
    },
  };
  await useAPI("capture/", "post", captureData);
}

/**
 * Logs an inbound SMS to PostHog
 * @param {object} smsData
 * @param {string} smsData.from - Customer phone number
 * @param {string} smsData.to - Twilio number that received the message
 * @param {string|null} smsData.body - Message body
 * @param {number} smsData.mediaCount - Number of media attachments
 * @param {string|null} smsData.assignedEmployee - Slack user ID of assigned employee
 */
export async function logInboundSms(smsData) {
  let id = await sendClientToPostHog(
    new Contact(null, null, smsData.from, null, null, null, null),
  );

  let captureData = {
    api_key: process.env.POSTHOG_TOKEN,
    event: "inbound sms",
    properties: {
      distinct_id: id,
      from: smsData.from,
      to: smsData.to,
      body: smsData.body,
      mediaCount: smsData.mediaCount,
      assignedEmployee: smsData.assignedEmployee,
    },
  };
  await useAPI("capture/", "post", captureData);
}

/**
 * Logs an outbound SMS to PostHog
 * @param {object} smsData
 * @param {string} smsData.customerPhone - Customer phone number
 * @param {string} smsData.employeePhone - Employee phone number
 * @param {string} smsData.twilioNumber - Twilio number used
 * @param {string|null} smsData.body - Message body
 * @param {boolean} smsData.hasMedia - Whether media was attached
 */
export async function logOutboundSms(smsData) {
  let id = await sendClientToPostHog(
    new Contact(null, null, smsData.customerPhone, null, null, null, null),
  );

  let captureData = {
    api_key: process.env.POSTHOG_TOKEN,
    event: "outbound sms",
    properties: {
      distinct_id: id,
      customerPhone: smsData.customerPhone,
      employeePhone: smsData.employeePhone,
      twilioNumber: smsData.twilioNumber,
      body: smsData.body,
      hasMedia: smsData.hasMedia,
    },
  };
  await useAPI("capture/", "post", captureData);
}

/**
 * Logs a call recording completion to PostHog
 * @param {object} recordingData
 * @param {string} recordingData.customerPhone - Customer phone number
 * @param {string} recordingData.ourNumber - Twilio number used
 * @param {string} recordingData.direction - Call direction (inbound/outbound)
 * @param {number} recordingData.duration - Recording duration in seconds
 * @param {string} recordingData.callSid - Twilio call SID
 */
export async function logCallRecording(recordingData) {
  let id = await sendClientToPostHog(
    new Contact(
      null,
      null,
      recordingData.customerPhone,
      null,
      null,
      null,
      null,
    ),
  );

  let captureData = {
    api_key: process.env.POSTHOG_TOKEN,
    event: "call recorded",
    properties: {
      distinct_id: id,
      customerPhone: recordingData.customerPhone,
      ourNumber: recordingData.ourNumber,
      direction: recordingData.direction,
      duration: recordingData.duration,
      callSid: recordingData.callSid,
    },
  };
  await useAPI("capture/", "post", captureData);
}
