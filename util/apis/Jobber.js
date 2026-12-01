import fetch from "node-fetch";
import crypto from "crypto";
import fs from "fs";
import events from "../events.js";
import * as Sentry from "@sentry/node";

const JOBBER_BASE_URL = "https://api.getjobber.com/api/graphql";

/** Every custom field type, with its label and value */
const CUSTOM_FIELDS = `
        customFields {
            __typename
            ... on CustomFieldText { label valueText }
            ... on CustomFieldNumeric { label valueNumeric unit }
            ... on CustomFieldTrueFalse { label valueTrueFalse }
            ... on CustomFieldDropdown { label valueDropdown }
            ... on CustomFieldLink { label valueLink { text url } }
            ... on CustomFieldArea { label unit valueArea { length width } }
        }`;

/** Line item fields shared by quotes, jobs and invoices */
const LINE_ITEM_FIELDS = `
                id
                name
                description
                category
                quantity
                unitPrice
                totalPrice
                taxable
                createdAt
                updatedAt
                linkedProductOrService { id }`;
let JOBBER_ACCESS_TOKEN;

/**
 * Sleeps for a period of time
 * @param ms The number of milliseconds to do nothing for.
 * @returns {Promise<unknown>}
 */
export function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Saves the new refresh token to file
 * @param refresh_token The new refresh token
 */
export function saveNewToken(refresh_token) {
  // Save the refresh token to file
  let file =
    process.env.ENV_LOCATION || "/root/plumb-all-slack-integration/.env";
  // Jobber invalidates the old refresh token, so switch to the new one right
  // away, and read the file synchronously so two saves can't interleave
  const oldToken = process.env.JOBBER_REFRESH_TOKEN;
  process.env.JOBBER_REFRESH_TOKEN = refresh_token;
  let data;
  try {
    data = fs.readFileSync(file, "utf8");
  } catch (err) {
    Sentry.captureException(err);
    return console.error(err);
  }

  let result = data.replace(oldToken, refresh_token);

  // Write data into a new file
  fs.writeFileSync(`${file}2`, result, "utf8");

  // Ensure the new file isn't empty, then delete the original, and move new into the original's place
  if (fs.statSync(`${file}2`)["size"] > 0) {
    fs.unlinkSync(file);
    fs.renameSync(`${file}2`, file);
  } else {
    console.error(
      "Jobber: ERROR: New file is empty. Dumping variables and arguments to assist with debugging.",
    );
    console.info(`\trefresh_token:\t${refresh_token}`);
    console.info(`\tdata:\t${data}`);
  }
}

/**
 * Takes in a Jobber webhook request, and checks if it's authentic
 * @param req The request
 * @returns {boolean} Is the webhook authentic?
 */
export function verifyWebhook(req) {
  if (process.env.DEBUG === "TRUE") {
    return true;
  }

  // Ensure Slack's signature headers exist
  if ("x-jobber-hmac-sha256" in req.headers) {
    // Get the signature
    let jobberSignature = req.headers["x-jobber-hmac-sha256"];
    let body = req.body;

    let mySignature = crypto
      .createHmac("sha256", process.env.JOBBER_APP_SECRET)
      .update(body, "utf8")
      .digest("base64");

    if (
      crypto.timingSafeEqual(
        Buffer.from(mySignature, "utf8"),
        Buffer.from(jobberSignature, "utf8"),
      )
    ) {
      return true;
    } else {
      console.warn(
        `Jobber: Webhook signature invalid.\n\tExpecting: ${mySignature}\n\tReceived: ${jobberSignature}`,
      );
    }
  }

  // This is not signed properly
  return false;
}

/**
 * Sets the JOBBER_AUTHORIZATION_CODE
 * @param code The new authorization code
 */
export async function setAuthorization(code) {
  process.env.JOBBER_AUTHORIZATION_CODE = code;
  let success = false;
  let retries = 0;
  const MAX_RETRIES = 5;
  while (!success && retries < MAX_RETRIES) {
    retries++;
    try {
      let response = await fetch(
        `https://api.getjobber.com/api/oauth/token?client_id=${process.env.JOBBER_CLIENT_ID}&client_secret=${process.env.JOBBER_APP_SECRET}&grant_type=authorization_code&code=${process.env.JOBBER_AUTHORIZATION_CODE}`,
        {
          method: "post",
        },
      );

      if (response.status === 200) {
        success = true;
        let data = await response.text();
        data = JSON.parse(data);
        JOBBER_ACCESS_TOKEN = data.access_token;

        saveNewToken(data.refresh_token);
      }
      if (response.status === 401) {
        console.error(
          `Jobber: Got ${response.status} while refreshing access token. Requesting authorization!`,
        );
        await requestAuthorization();
      }
    } catch (e) {
      console.error(
        `Jobber: Failure in setAuthorization (attempt ${retries}/${MAX_RETRIES})`,
      );
      Sentry.captureException(e);
      console.error(e);
      if (retries < MAX_RETRIES) {
        await sleep(1000 * retries);
      }
    }
  }
  if (!success) {
    Sentry.captureMessage("Jobber: Max retries exceeded in setAuthorization");
    console.error("Jobber: Max retries exceeded in setAuthorization");
  }
}

export function waitForEvent(eventName, emitter) {
  return new Promise((resolve) => {
    emitter.once(eventName, (data) => {
      resolve(data);
    });
  });
}

let waitingForAuthorization = false;

// The `state` sent with the authorization link in Slack. Jobber returns it
// with the code, which proves the redirect answers a link we sent.
let pendingAuthorizationState = null;

/**
 * Checks the `state` Jobber returned with an authorization code against the
 * one in the link we sent. A match is used up, so the link works once.
 * @param {unknown} state The `state` query parameter of the redirect
 * @returns {boolean} Does it match the link we're waiting on?
 */
export function consumeAuthorizationState(state) {
  if (!pendingAuthorizationState || typeof state !== "string") return false;

  const expected = Buffer.from(pendingAuthorizationState, "utf8");
  const received = Buffer.from(state, "utf8");
  if (
    expected.length !== received.length ||
    !crypto.timingSafeEqual(expected, received)
  ) {
    return false;
  }

  pendingAuthorizationState = null;
  return true;
}

/**
 * Sends a message to slack that the user can click on to get authorization
 * @returns {Promise<void>}
 */
export async function requestAuthorization() {
  if (!waitingForAuthorization) {
    let redirect_URI = `${process.env.WEB_URL}/jobber/authorize`;
    redirect_URI = encodeURIComponent(redirect_URI);
    let STATE = crypto.randomBytes(16).toString("hex");
    pendingAuthorizationState = STATE;
    let message = `Error from the call bot. *Super technical error code*: :robot_face::frowning::thumbsdown:\nI\'ve lost my access to Jobber and I need some help.\nI need an admin in Jobber to click on --><https://api.getjobber.com/api/oauth/authorize?client_id=${process.env.JOBBER_CLIENT_ID}&redirect_uri=${redirect_URI}&state=${STATE}|this link><-- and click \`ALLOW ACCESS\`.`;
    events.emit(
      "slackbot-send-message",
      message,
      "Call Bot Jobber Authorization",
    );
    console.info("Jobber: Sent Jobber authorization request to Slack!");

    waitingForAuthorization = true;
  }

  // Wait for the event that's fired when the authorization is updated
  await waitForEvent("jobber-AUTHORIZATION", events);

  console.log("Jobber: Got the authorization!");
  waitingForAuthorization = false;
}

/**
 * Updates the access token when it's found to be invalid.
 * @returns {Promise<void>}
 */
export async function getRefreshToken() {
  let success = false;
  let data;
  let retries = 0;
  const MAX_RETRIES = 5;
  while (!success && retries < MAX_RETRIES) {
    retries++;
    try {
      let response = await fetch(`https://api.getjobber.com/api/oauth/token`, {
        method: "post",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
        },
        body: `client_id=${process.env.JOBBER_CLIENT_ID}&client_secret=${process.env.JOBBER_APP_SECRET}&grant_type=authorization_code&code=${process.env.JOBBER_AUTHORIZATION_CODE}`,
      });

      switch (response.status) {
        case 200:
          success = true;
          data = await response.text();
          data = JSON.parse(data);
          JOBBER_ACCESS_TOKEN = data.access_token;

          saveNewToken(data.refresh_token);
          break;
        case 429:
          console.error(
            `Jobber: Got 429 while refreshing access token. This is likely because of some sort of limiting!`,
          );
          if (retries < MAX_RETRIES) await sleep(1000 * retries);
          break;
        case 401:
        default:
          console.error(
            `Jobber: Got ${response.status} while refreshing access token. Requesting authorization!`,
          );
          await requestAuthorization();
          break;
      }
    } catch (e) {
      console.error(
        `Jobber: Failure in getRefreshToken (attempt ${retries}/${MAX_RETRIES})`,
      );
      Sentry.captureException(e);
      console.error(e);
      if (retries < MAX_RETRIES) {
        await sleep(1000 * retries);
      }
    }
  }
  if (!success) {
    Sentry.captureMessage("Jobber: Max retries exceeded in getRefreshToken");
    console.error("Jobber: Max retries exceeded in getRefreshToken");
  }
}

let refreshInFlight = null;

/**
 * Updates the access token when it's found to be invalid. Requests that fail
 * together share one refresh: each refresh uses up the refresh token, so a
 * second one sent alongside it would be rejected.
 * @returns {Promise<void>}
 */
export function refreshAccessToken() {
  refreshInFlight ??= refreshAccessTokenOnce().finally(() => {
    refreshInFlight = null;
  });
  return refreshInFlight;
}

async function refreshAccessTokenOnce() {
  let success = false;
  let data;
  let retries = 0;
  const MAX_RETRIES = 5;
  while (!success && retries < MAX_RETRIES) {
    retries++;
    try {
      let response = await fetch(`https://api.getjobber.com/api/oauth/token`, {
        method: "post",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
        },
        body: `client_id=${process.env.JOBBER_CLIENT_ID}&client_secret=${process.env.JOBBER_APP_SECRET}&grant_type=refresh_token&refresh_token=${process.env.JOBBER_REFRESH_TOKEN}`,
      });

      switch (response.status) {
        case 200:
          success = true;
          data = await response.text();
          data = JSON.parse(data);
          JOBBER_ACCESS_TOKEN = data.access_token;

          saveNewToken(data.refresh_token);
          break;
        case 429:
          console.error(
            `Jobber: Got 429 while refreshing access token. This is likely because of some sort of limiting!`,
          );
          if (retries < MAX_RETRIES) await sleep(1000 * retries);
          break;
        case 401:
        default:
          console.error(
            `Jobber: Got ${response.status} while refreshing access token. Requesting authorization!`,
          );
          await requestAuthorization();
          break;
      }
    } catch (e) {
      console.error(
        `Jobber: Failure in refreshAccessToken (attempt ${retries}/${MAX_RETRIES})`,
      );
      Sentry.captureException(e);
      console.error(e);
      if (retries < MAX_RETRIES) {
        await sleep(1000 * retries);
      }
    }
  }
  if (!success) {
    Sentry.captureMessage("Jobber: Max retries exceeded in refreshAccessToken");
    console.error("Jobber: Max retries exceeded in refreshAccessToken");
  }
}

/**
 * Fires a graphql request
 * @param query The query to make
 * @returns {Promise<*>} The GraphQL query data
 */
export async function makeRequest(query) {
  let success = false;
  let response;
  let retries = 0;
  const MAX_RETRIES = 5;
  while (!success && retries < MAX_RETRIES) {
    retries++;
    const accessToken = JOBBER_ACCESS_TOKEN;
    try {
      response = await fetch(JOBBER_BASE_URL, {
        method: "post",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessToken}`,
          "X-JOBBER-GRAPHQL-VERSION": "2026-09-25",
        },
        body: `{"query":${JSON.stringify(query)}}`,
      });

      switch (response.status) {
        // HTTP: OK
        case 200:
          success = true;
          break;
        // HTTP: Unauthorized
        case 401:
          console.error(
            `Jobber: Got ${response.status} from the Jobber API. Refreshing access token and trying again!`,
          );
          // Another request may have refreshed it while this one was out
          if (accessToken === JOBBER_ACCESS_TOKEN) {
            await refreshAccessToken();
          }
          break;
        // HTTP: All Others
        default:
          console.error(
            `Jobber: Got ${response.status} while running query. Body follows.`,
          );
          let text = await response.text();
          console.error(text);
          if (retries < MAX_RETRIES) await sleep(1000 * retries);
          break;
      }
    } catch (e) {
      console.error(
        `Jobber: Failure in makeRequest (attempt ${retries}/${MAX_RETRIES})`,
      );
      Sentry.captureException(e);
      console.error(e);
      if (retries < MAX_RETRIES) {
        await sleep(1000 * retries);
      }
    }
  }
  if (!success) {
    Sentry.captureMessage("Jobber: Max retries exceeded in makeRequest");
    throw new Error("Jobber: Max retries exceeded in makeRequest");
  }

  let data = await response.text();
  data = JSON.parse(data);

  return data.data;
}

/**
 * Runs Jobber Invoice query for given itemID, and returns the data
 * @param itemID The itemID in the webhook
 * @returns {Promise<*>} The data for the invoice, or null if Jobber no longer has it
 */
export async function getInvoiceData(itemID) {
  let query = `
query InvoiceQuery {
    invoice (id: "${itemID}") {
        amounts {
            depositAmount
            discountAmount
            invoiceBalance
            paymentsTotal
            subtotal
            total
            legacyDiscountAmount
            nonTaxAmount
            taxAmount
            tipsTotal
        }
        billingAddress {
            city
            country
            postalCode
            province
            street
            street1
            street2
        }
        allowReviewRequest
        clientHubUri
        dateViewedInClientHub
        waitingForFinancedPayment
        voidDetails {
            voidedAt
            voidReasonCode
            voidReasonDetails
        }
        lineItems (first: 100) {
            nodes {${LINE_ITEM_FIELDS}
                originalCost
                date
                jobLineItem { id }
            }
        }
        client {
            id
        }
        createdAt
        ${CUSTOM_FIELDS}
        dueDate
        id
        invoiceNet
        invoiceNumber
        invoiceStatus
        issuedDate
        jobberWebUri
        jobs {
            nodes {
                id
                jobNumber
            }
        }
        # lineItems {
        #     nodes {
        #         id
        #     }
        # }
        message
        # paymentRecords {
        #     nodes {
        #         amount
        #         entryDate
        #         id
        #     }
        # }
        properties {
            nodes {
                id
            }
        }
        receivedDate
        salesperson {
            id
            name {
                full
            }
        }
        subject
        # taxRate {
        #     id
        # }
        updatedAt
        visits {
            nodes {
                id
            }
        }
    }
}
        `;

  let invoiceResponse = await makeRequest(query);
  // Jobber returns null for one that's been deleted (or merged away)
  if (!invoiceResponse["invoice"]) {
    return null;
  }

  invoiceResponse["invoice"].client = await getClientData(
    invoiceResponse["invoice"].client.id,
  );
  invoiceResponse["invoice"].clientTags = await getClientTags(
    invoiceResponse["invoice"].client.id,
  );

  return invoiceResponse["invoice"];
}

/**
 * Gets the tag labels on a client (e.g. "Billout")
 *
 * Kept out of getClientData so a failure here can't stop a webhook from being
 * processed; the commission report only needs the tags on invoice events.
 * @param clientID The client's Jobber ID
 * @returns {Promise<string[]|null>} The tag labels, or null if they couldn't be fetched
 */
export async function getClientTags(clientID) {
  let query = `
query ClientTagsQuery {
  client (id: "${clientID}") {
    tags {
      nodes {
        label
      }
    }
  }
}
        `;

  try {
    let clientResponse = await makeRequest(query);
    return clientResponse.client.tags.nodes.map((tag) => tag.label);
  } catch (e) {
    console.error("Jobber: Couldn't get client tags:", e.message);
    return null;
  }
}

/**
 * Runs Jobber Invoice query and returns the data
 * @param filterValue The invoice number to filter by
 * @returns {Promise<*>} The data for the invoice
 */
export async function getInvoiceSearchData(filterValue) {
  // The invoiceNumber filter is an exact match, and takes the number base64 encoded
  let encodedNumber = Buffer.from(filterValue.toString()).toString("base64");
  let query = `
query InvoiceQuery {
  invoices (filter: {invoiceNumber: "${encodedNumber}"}, first: 1) {
    nodes {
      id
    }
  }
}
        `;

  let invoiceResponse = await makeRequest(query);

  let match = invoiceResponse?.invoices?.nodes[0];
  if (!match) {
    return null;
  }

  return await getInvoiceData(match.id);
}

/**
 * Runs Jobber Quote query for given itemID, and returns the data
 * @param itemID The itemID in the webhook
 * @returns {Promise<*>} The data for the quote, or null if Jobber no longer has it
 */
export async function getQuoteData(itemID) {
  let query = `
query QuoteQuery {
    quote (id: "${itemID}") {
        amounts {
            depositAmount
            discountAmount
            nonTaxAmount
            outstandingDepositAmount
            subtotal
            taxAmount
            total
        }
        client {
            id
        }
        clientHubUri
        clientHubViewedAt
        contractDisclaimer
        createdAt
        depositAmountUnallocated
        id
        jobberWebUri
        jobs {
            nodes {
                id
            }
        }
        lastTransitioned {
            approvedAt
            changesRequestedAt
            convertedAt
        }
        sentAt
        transitionedAt
        eligibleForFinancing
        request {
            id
        }
        lineItems (first: 100) {
            nodes {${LINE_ITEM_FIELDS}
                unitCost
                totalCost
                markup
                optional
                recommended
                textOnly
                sortOrder
            }
        }
        message
        property {
            id
        }
        quoteNumber
        quoteStatus
        # request
        salesperson {
            id
        }
        taxDetails {
            totalTaxAmount
        }
        title
        updatedAt
        ${CUSTOM_FIELDS}
    }
}
        `;

  let quoteResponse = await makeRequest(query);
  // Jobber returns null for one that's been deleted (or merged away)
  if (!quoteResponse["quote"]) {
    return null;
  }

  quoteResponse["quote"].client = await getClientData(
    quoteResponse["quote"].client.id,
  );

  return quoteResponse["quote"];
}

/**
 * Runs Jobber Quote query and returns the data
 * @param filterType The filter attribute name
 * @param filterValue The filter attribute value
 * @returns {Promise<*>} The data for the quote
 */
export async function getQuoteSearchData(filterType, filterValue) {
  let query = `
query QuoteQuery {
  quotes (filter: {${filterType}: {eq: ${filterValue}}}, first: 1, sort: {key: QUOTE_NUMBER, direction: ASCENDING}) {
    nodes {
      id
    }
  }
}
        `;

  let quoteResponse = await makeRequest(query);

  if (
    quoteResponse !== undefined &&
    "quotes" in quoteResponse &&
    quoteResponse.quotes.nodes.length > 0
  ) {
    quoteResponse = await getQuoteData(quoteResponse.quotes.nodes[0].id);
  } else {
    return null;
  }

  return quoteResponse;
}

/**
 * Runs Jobber job query for given itemID, and returns the data
 * @param itemID The itemID in the webhook
 * @returns {Promise<*>} The data for the job
 */
export async function getJobData(itemID) {
  let query = `
query JobQuery {
    job (id: "${itemID}") {
        allowReviewRequest
        billingType
        bookingConfirmationSentAt
        completedAndUninvoicedVisitsCount
        completedAndUninvoicedVisitsTotal
        client {
            id
        }
        completedAt
        createdAt
        ${CUSTOM_FIELDS}
        defaultVisitTitle
        endAt
        #expenses
        id
        instructions
        invoices {
            nodes {
                id
            }
        }
        invoicedTotal
        jobBalanceTotals {
            outstandingAmount
        }
        jobCosting {
            expenseCost
            labourCost
            labourDuration
            lineItemCost
            profitAmount
            profitPercentage
            totalCost
            totalRevenue
        }
        jobNumber
        jobStatus
        jobType
        jobberWebUri
        lineItems (first: 100) {
            nodes {${LINE_ITEM_FIELDS}
                unitCost
                totalCost
            }
        }
        nextDateToSendReviewSms
        #noteAttachments
        #notes
        #paymentRecords
        property {
            id
        }
        quote {
            id
        }
        request {
            id
        }
        salesperson {
            id
        }
        source
        startAt
        #timeSheetEntries
        title
        total
        uninvoicedTotal
        updatedAt
        #visitSchedule
        #visits
        #visitsInfo
        willClientBeAutomaticallyCharged
    }
}
        `;

  let jobResponse = await makeRequest(query);

  if (jobResponse["job"]) {
    jobResponse["job"].client = await getClientData(
      jobResponse["job"].client.id,
    );
  }

  return jobResponse["job"];
}

/**
 * Runs Jobber Job query and returns the data
 * @param filterValue The job number to filter by
 * @returns {Promise<*>} The data for the job
 */
export async function getJobSearchData(filterValue) {
  let query = `
query JobQuery {
  jobs (searchTerm: "${filterValue}", first: 25, sort: {key: JOB_NUMBER, direction: ASCENDING}) {
    nodes {
      id
      jobNumber
    }
  }
}
        `;

  let jobResponse = await makeRequest(query);

  // The search also matches other text (e.g. an address with the same number), so find the exact job number
  let match = jobResponse?.jobs?.nodes.find(
    (job) => job.jobNumber.toString() === filterValue.toString(),
  );
  if (!match) {
    return null;
  }

  return await getJobData(match.id);
}

/**
 * Runs Jobber Client query for given itemID, and returns the data
 * @param itemID The itemID in the webhook
 * @returns {Promise<*>} The data for the client
 */
export async function getClientData(itemID) {
  let query = `
query ClientQuery {
  client (id: "${itemID}") {
    name
    companyName
    createdAt
    defaultEmails
    phones {
      number
      primary
      description
      smsAllowed
    }
    emails {
      address
      primary
      description
    }
    firstName
    isArchivable
    isArchived
    isCompany
    id
    isLead
    lastName
    name
    jobberWebUri
    secondaryName
    title
    billingAddress {
      street
      street1
      street2
      city
      province
      postalCode
      country
    }
    updatedAt
    balance
    leadSource
    utmMedium
    sourceAttribution {
      displayLeadSource
      sourceText
      metadata
    }
    receivesFollowUps
    receivesInvoiceFollowUps
    receivesQuoteFollowUps
    receivesReminders
    receivesReviewRequests
    tags {
      nodes {
        label
      }
    }
    ${CUSTOM_FIELDS}
  }
}
        `;

  let clientResponse = await makeRequest(query);

  return clientResponse.client;
}

/**
 * Runs Jobber payment query for given itemID, and returns the data
 * @param itemID The itemID in the webhook
 * @returns {Promise<*>} The data for the payment, or null if Jobber no longer has it
 */
export async function getPaymentData(itemID) {
  let query = `
query PaymentQuery {
    paymentRecord (id: "${itemID}") {
        __typename
        rawAmount
        refundableAmount
        ... on JobberPaymentsCreditCardPaymentRecord {
            tipAmount
        }
        ... on JobberPaymentsACHPaymentRecord {
            tipAmount
        }
        adjustmentType
        amount
        canEdit
        client {
            id
        }
        details
        entryDate
        id
        invoice {
            id
        }
        paymentOrigin
        paymentType
        quote {
            id
        }
        sentAt
    }
}
        `;

  let paymentResponse = await makeRequest(query);
  // Jobber returns null for one that's been deleted (or merged away)
  if (!paymentResponse["paymentRecord"]) {
    return null;
  }

  paymentResponse["paymentRecord"].client = await getClientData(
    paymentResponse["paymentRecord"].client.id,
  );

  return paymentResponse["paymentRecord"];
}

/**
 * Runs Jobber payment query for given itemID, and returns the data
 * @param itemID The itemID in the webhook
 * @returns {Promise<*>} The data for the payment
 */
export async function getPayoutData(itemID) {
  let query = `
query PayoutQuery {
    payoutRecord (id: "${itemID}") {
        arrivalDate
        created
        currency
        feeAmount
        grossAmount
        id
        identifier
        netAmount
        payoutMethod
        status
        type
        id
    }
}
        `;

  let payoutResponse = await makeRequest(query);

  return payoutResponse["payoutRecord"];
}

/**
 * Runs Jobber property query for given itemID, and returns the data
 * @param itemID The itemID in the webhook
 * @returns {Promise<*>} The data for the property, or null if Jobber no longer has it
 */
export async function getPropertyData(itemID) {
  let query = `
query PropertyQuery {
    property (id: "${itemID}") {
        address {
            city
            coordinates {
                latitude
                longitude
            }
            country
            id
            postalCode
            province
            street
            street1
            street2
        }
        client {
            id
        }
        createdAt
        name
        ${CUSTOM_FIELDS}
        id
        isBillingAddress
        jobberWebUri
        routingOrder
        taxRate {
            id
        }
    }
}
        `;

  let propertyResponse = await makeRequest(query);
  // Jobber returns null for one that's been deleted (or merged away)
  if (!propertyResponse["property"]) {
    return null;
  }

  propertyResponse["property"].client = await getClientData(
    propertyResponse["property"].client.id,
  );

  return propertyResponse["property"];
}

/**
 * Runs Jobber visit query for given itemID, and returns the data
 * @param itemID The itemID in the webhook
 * @returns {Promise<*>} The data for the visit, or null if Jobber no longer has it
 */
export async function getVisitData(itemID) {
  let query = `
query VisitQuery {
    visit (id: "${itemID}") {
        allDay
        client {
            id
        }
        completedAt
        createdAt
        createdBy {
            id
            name {
                full
            }
        }
        completedBy
        clientConfirmed
        isRecurring
        job {
            id
        }
        property {
            id
        }
        invoice {
            id
        }
        arrivalWindow {
            startAt
            endAt
        }
        assignedUsers (first: 50) {
            nodes {
                id
            }
        }
        duration
        endAt
        instructions
        isComplete
        isDefaultTitle
        isLastScheduledVisit
        overrideOrder
        startAt
        title
        visitStatus
        id
    }
}
        `;

  let visitResponse = await makeRequest(query);
  // Jobber returns null for one that's been deleted (or merged away)
  if (!visitResponse["visit"]) {
    return null;
  }

  visitResponse["visit"].client = await getClientData(
    visitResponse["visit"].client.id,
  );

  return visitResponse["visit"];
}

/**
 * Runs Jobber request query for given itemID, and returns the data
 * @param itemID The itemID in the webhook
 * @returns {Promise<*>} The data for the request, or null if Jobber no longer has it
 */
export async function getRequestData(itemID) {
  let query = `
query RequestQuery {
    request (id: "${itemID}") {
        client {
            id
        }
        companyName
        contactName
        createdAt
        email
        jobberWebUri
        phone
        property {
            id
            address {
                street
                city
                province
                postalCode
            }
        }
        referringClient {
            id
            name
        }
        requestStatus
        source
        title
        updatedAt
        id
        isArchivable
        isScheduled
        amounts {
            total
        }
        salesperson {
            id
        }
    }
}
        `;

  let requestResponse = await makeRequest(query);
  // Jobber returns null for one that's been deleted (or merged away)
  if (!requestResponse["request"]) {
    return null;
  }

  requestResponse["request"].client = await getClientData(
    requestResponse["request"].client.id,
  );

  return requestResponse["request"];
}

/**
 * Runs Jobber product or service query for given itemID, and returns the data
 * @param itemID The itemID in the webhook
 * @returns {Promise<*>} The data for the product or service (null if deleted)
 */
export async function getProductOrServiceData(itemID) {
  let query = `
query ProductOrServiceQuery {
    product (id: "${itemID}") {
        id
        name
        description
        category
        defaultUnitCost
        internalUnitCost
        markup
        durationMinutes
        taxable
        visible
        ${CUSTOM_FIELDS}
    }
}
        `;

  let productResponse = await makeRequest(query);

  return productResponse?.product ?? null;
}

/**
 * Runs Jobber timesheet query for given itemID, and returns the data
 * @param itemID The itemID in the webhook
 * @returns {Promise<*>} The data for the timesheet
 */
export async function getTimesheetData(itemID) {
  let query = `
query RequestQuery {
    timeSheetEntry (id: "${itemID}") {
        approved
        approvedBy {
          id
        }
        client {
          id
        }
        createdAt
        endAt
        finalDuration
        id
        job {
          id
        }
        label
        labourRate
        note
        paidBy {
          id
        }
        startAt
        ticking
        updatedAt
        user {
          id
        }
        targetItem {
          __typename
          ... on Visit {
            id
          }
        }
        targetDurationTotal
        payable
        timeSheetCategory
    }
}
        `;

  let timesheetResponse = await makeRequest(query);

  let timesheet = timesheetResponse["timeSheetEntry"];
  if (timesheet) {
    // API 2026-09-25 replaced visit/visitDurationTotal with targetItem/targetDurationTotal.
    // targetItem can also be a Job or Assessment; only a Visit maps to the old fields.
    timesheet.targetType = timesheet.targetItem?.__typename ?? null;
    const isVisit = timesheet.targetType === "Visit";
    timesheet.visit = isVisit ? { id: timesheet.targetItem.id } : null;
    timesheet.visitDurationTotal = isVisit
      ? timesheet.targetDurationTotal
      : null;
    delete timesheet.targetItem;
    delete timesheet.targetDurationTotal;
  }
  return timesheet;
}

/**
 * Runs Jobber expense query for given itemID, and returns the data
 * @param itemID The itemID in the webhook
 * @returns {Promise<*>} The data for the payment
 */
export async function getExpenseData(itemID) {
  let query = `
query ExpenseQuery {
    expense (id: "${itemID}") {
        createdAt
        date
        description
        enteredBy {
            id
        }
        id
        linkedJob {
            id
        }
        paidBy {
            id
        }
        reimbursableTo {
            id
        }
        title
        total
        updatedAt
    }
}
        `;

  let expenseResponse = await makeRequest(query);

  // Jobber can return a null expense (e.g. the expense was deleted between the
  // webhook firing and this query). Bail out instead of dereferencing null.
  if (!expenseResponse || !expenseResponse.expense) {
    console.warn(`Jobber: getExpenseData found no expense for id ${itemID}`);
    return null;
  }

  // Get the employee data and fill those fields
  if (
    expenseResponse.expense.enteredBy &&
    expenseResponse.expense.enteredBy.id
  ) {
    expenseResponse.expense.enteredBy = await getUserData(
      expenseResponse.expense.enteredBy.id,
    );
  }
  if (expenseResponse.expense.paidBy && expenseResponse.expense.paidBy.id) {
    expenseResponse.expense.paidBy = await getUserData(
      expenseResponse.expense.paidBy.id,
    );
  }
  if (
    expenseResponse.expense.reimbursableTo &&
    expenseResponse.expense.reimbursableTo.id
  ) {
    expenseResponse.expense.reimbursableTo = await getUserData(
      expenseResponse.expense.reimbursableTo.id,
    );
  }

  return expenseResponse["expense"];
}

/**
 * Runs Jobber user query for given itemID, and returns the data
 * @param itemID The user ID
 * @returns {Promise<*>} The data for the payment
 */
export async function getUserData(itemID) {
  let query = `
query UserQuery {
    user (id: "${itemID}") {
        id
        createdAt
        email {
            isValid
            raw
        }
        isAccountAdmin
        isAccountOwner
        lastLoginAt
        name {
            first
            last
            full
        }
        phone {
            areaCode
            countryCode
            friendly
            isValid
            raw
        }
        status
        uuid
        assignedColor
        timezone
        address {
            street
            city
            province
            postalCode
            country
        }
        ${CUSTOM_FIELDS}
    }
}
        `;

  let userResponse = await makeRequest(query);

  return userResponse["user"];
}

/**
 * Queries the Jobber API to get a list of open jobs, and performs tasks necessary to assign blame to people
 */
export async function findOpenJobBlame() {
  let jobs = {};
  let openJobStatusTypes = [
    // 'requires_invoicing',
    "late",
    "action_required",
    "on_hold",
    "unscheduled",
    "active",
  ];

  for (let jobStatus of openJobStatusTypes) {
    let query = `
query OpenJobQuery {
    jobs (filter: {status: ${jobStatus}}) {
        nodes {
            id
            jobNumber
            title
            startAt
            client {
                name
            }
            total
            customFields {
                ... on CustomFieldText {
                    label
                    valueText
                }
            }
            salesperson {
              name {
                full
              }
            }
            visits (first: 1) {
                nodes {
                    assignedUsers (first: 1) {
                        nodes {
                            name {
                                full
                            }
                        }
                    }
                }
            }
            quote {
                id
            }
            invoices (first: 1) {
                nodes {
                    id
                }
            }
        }
    }
}
        `;

    let jobResponse = await makeRequest(query);

    for (let job of jobResponse.jobs.nodes) {
      // Skip jobs that haven't started yet
      if (job.startAt && new Date(job.startAt) > new Date()) {
        continue;
      }

      // Use a number of different techniques to attempt to identify the user who created the job
      let user = "unknown";
      if (job.salesperson !== null && job.salesperson.name !== null) {
        user = job.salesperson.name.full;
      }
      if (user === "unknown" || user === "Joshua Waldrep") {
        if (
          job.visits.nodes.length > 0 &&
          job.visits.nodes[0].assignedUsers.nodes.length > 0 &&
          job.visits.nodes[0].assignedUsers.nodes[0].name.full
        ) {
          // First, check if the visit is assigned to user
          user = job.visits.nodes[0].assignedUsers.nodes[0].name.full;
        } else if (job.customFields.length > 0) {
          // Second, check if user put their name on the job
          for (let customField of job.customFields) {
            if (
              customField.label === "Technician Name" &&
              customField.valueText !== ""
            ) {
              user = customField.valueText;
            }
          }
        } else {
          // Fetch a linked quote and check if they put their name on it
          let quote;
          if (job.quote) {
            quote = await getQuoteData(job.quote.id);
          }

          if (quote.customFields.length > 0) {
            // Second, check if user put their name on the job
            for (let customField of quote.customFields) {
              if (
                customField.label === "Technician Name" &&
                customField.valueText !== ""
              ) {
                user = customField.valueText;
              }
            }
          }

          // Fetch a linked invoice and check if they put their name on it
          let invoice;
          if (job.invoices.nodes.length > 0 && user === "unknown") {
            invoice = await getInvoiceData(job.invoices.nodes[0].id);
          }

          if (invoice.customFields.length > 0) {
            // Second, check if user put their name on the job
            for (let customField of invoice.customFields) {
              if (
                customField.label === "Technician Name" &&
                customField.valueText !== ""
              ) {
                user = customField.valueText;
              }
            }
          }
        }
      }

      if (!(user in jobs)) {
        jobs[user] = {};
      }

      if (!(`${job.jobNumber}` in jobs[user])) {
        jobs[user][job.jobNumber] = job;
      }
    }
  }

  return jobs;
}

/**
 * Queries the Jobber API to get a list of jobs
 * @param user The salesperson to filter by
 * @return {Promise<ProfileNode[]|*[]>}
 */
export async function findUserJobs(user = null) {
  let invoices = {};

  const date = new Date();
  date.setDate(date.getDate() - 30);

  let query = `
query jobQuery {
    jobs (sort: {key: UPDATED_AT, direction: DESCENDING}, filter: {createdAt: {after: "${date.toISOString()}"}}) {
        nodes {
            id
            jobNumber
            title
            total
            client {
                name
            }
            salesperson {
              name {
                full
              }
            }
            jobStatus
        }
    }
}
  `;

  let jobResponse = await makeRequest(query);

  if (user) {
    // There's a salesperson we're filtering for
    let jobs = [];

    for (let job of jobResponse.jobs.nodes) {
      if (job.salesperson !== null && job.salesperson.name.full === user) {
        jobs.push(job);
      }
    }

    return jobs;
  } else {
    return jobResponse.jobs.nodes;
  }
}

/**
 * Queries the Jobber API to get a list of invoices
 * @param user The salesperson to filter by
 * @return {Promise<ProfileNode[]|*[]>}
 */
export async function findUserInvoices(user = null) {
  let invoices = {};

  const date = new Date();
  date.setDate(date.getDate() - 30);

  let query = `
query invoiceQuery {
    invoices (sort: {key: CREATED_AT, direction: DESCENDING}, filter: {createdAt: {after: "${date.toISOString()}"}}) {
        nodes {
            id
            invoiceNumber
            subject
            amounts {
              total
            }
            client {
                name
            }
            salesperson {
              name {
                full
              }
            }
            jobberWebUri
        }
    }
}
  `;

  let invoiceResponse = await makeRequest(query);

  if (user) {
    // There's a salesperson we're filtering for
    let invoices = [];

    for (let invoice of invoiceResponse.invoices.nodes) {
      if (
        invoice.salesperson !== null &&
        invoice.salesperson.name.full === user
      ) {
        invoices.push(invoice);
      }
    }

    return invoices;
  } else {
    return invoiceResponse.invoices.nodes;
  }
}

/**
 * Escapes a value as a GraphQL string literal
 * @param {string} value
 * @returns {string}
 */
function gqlString(value) {
  return JSON.stringify(String(value));
}

/**
 * Throws when a Jobber mutation reports user errors
 * @param {string} what The mutation, for the message
 * @param {{userErrors?: Array<{message: string}>}|undefined} payload
 */
function assertNoUserErrors(what, payload) {
  if (!payload) {
    throw new Error(`Jobber: ${what} returned no payload`);
  }
  if (payload.userErrors?.length) {
    throw new Error(
      `Jobber: ${what} failed: ${payload.userErrors.map((e) => e.message).join("; ")}`,
    );
  }
}

/**
 * Finds a Jobber client by phone, then by email
 * @param {string} phoneE164 The phone number in E.164 format
 * @param {string|null} email
 * @returns {Promise<{id: string, clientProperties: Array<{id: string, street1: string|null, postalCode: string|null}>}|null>}
 */
async function findClientByPhoneOrEmail(phoneE164, email) {
  const fields = `
    id
    phones { normalizedPhoneNumber number }
    emails { address }
    clientProperties(first: 50) { nodes { id address { street1 postalCode } } }`;
  const shape = (client) => ({
    id: client.id,
    clientProperties: client.clientProperties.nodes.map((p) => ({
      id: p.id,
      street1: p.address?.street1 ?? null,
      postalCode: p.address?.postalCode ?? null,
    })),
  });
  const last10 = phoneE164.replace(/\D/g, "").slice(-10);

  let data = await makeRequest(`
query ClientByPhone {
  clients(searchTerm: ${gqlString(last10)}, first: 10) { nodes { ${fields} } }
}`);
  let match = data.clients.nodes.find((c) =>
    c.phones.some(
      (p) =>
        (p.normalizedPhoneNumber ?? p.number ?? "")
          .replace(/\D/g, "")
          .slice(-10) === last10,
    ),
  );
  if (match) return shape(match);

  if (email) {
    data = await makeRequest(`
query ClientByEmail {
  clients(searchTerm: ${gqlString(email)}, first: 10) { nodes { ${fields} } }
}`);
    match = data.clients.nodes.find((c) =>
      c.emails.some((e) => e.address?.toLowerCase() === email.toLowerCase()),
    );
    if (match) return shape(match);
  }
  return null;
}

/**
 * Creates a Jobber work request for a customer, reusing the client (matched by
 * phone, then email) and the property (matched by street and ZIP) when they
 * already exist. Nothing is scheduled.
 * @param {object} params
 * @param {string} params.name Customer name
 * @param {string} params.phone Phone in E.164 format
 * @param {string|null} params.email
 * @param {{street1: string, city: string, province: string, postalCode: string}} params.address
 * @param {boolean} params.smsAllowed Whether the customer consented to texts
 * @param {string} params.title The request title
 * @param {string} params.note The request note (details, source and flags)
 * @param {string|null} [params.sourceText] Where the customer came from, recorded on a new client
 * @param {Array<{label: string, answerText: string}>} [params.details] Answers for the request's "Service details" form
 * @param {string[]} [params.attachmentUrls] Public links to photos for Jobber to fetch and attach to the note
 * @returns {Promise<{requestId: string, clientId: string, url: string|null, attached: boolean}>}
 */
export async function createServiceRequest({
  name,
  phone,
  email,
  address,
  smsAllowed,
  title,
  note,
  sourceText = null,
  details = [],
  attachmentUrls = [],
}) {
  let client = await findClientByPhoneOrEmail(phone, email);

  if (!client) {
    const parts = name.trim().split(/\s+/);
    const firstName = parts.shift();
    const lastName = parts.join(" ");
    const emails = email
      ? `emails: [{ address: ${gqlString(email)}, primary: true }]`
      : "";
    const sourceAttribution = sourceText
      ? `sourceAttribution: { sourceText: ${gqlString(sourceText)} }`
      : "";
    const data = await makeRequest(`
mutation CreateBookingClient {
  clientCreate(input: {
    firstName: ${gqlString(firstName)}
    lastName: ${gqlString(lastName)}
    phones: [{ number: ${gqlString(phone)}, primary: true, smsAllowed: ${smsAllowed} }]
    ${emails}
    ${sourceAttribution}
  }) {
    client { id }
    userErrors { message }
  }
}`);
    assertNoUserErrors("clientCreate", data.clientCreate);
    client = { id: data.clientCreate.client.id, clientProperties: [] };
  }

  const sameProperty = client.clientProperties.find(
    (p) =>
      p.street1?.trim().toLowerCase() === address.street1.toLowerCase() &&
      p.postalCode?.slice(0, 5) === address.postalCode,
  );
  let propertyId = sameProperty?.id;

  if (!propertyId) {
    const data = await makeRequest(`
mutation CreateBookingProperty {
  propertyCreate(clientId: ${gqlString(client.id)}, input: {
    properties: [{ address: {
      street1: ${gqlString(address.street1)}
      city: ${gqlString(address.city)}
      province: ${gqlString(address.province)}
      postalCode: ${gqlString(address.postalCode)}
      country: "US"
    } }]
  }) {
    properties { id }
    userErrors { message }
  }
}`);
    assertNoUserErrors("propertyCreate", data.propertyCreate);
    propertyId = data.propertyCreate.properties[0].id;
  }

  const createRequest = async (withDetails) => {
    const requestDetails =
      withDetails && details.length
        ? `requestDetails: { form: { sections: [{ label: "Service details", items: [${details
            .map(
              (d) =>
                `{ label: ${gqlString(d.label)}, answerText: ${gqlString(d.answerText)} }`,
            )
            .join(", ")}] }] } }`
        : "";
    const created = await makeRequest(`
mutation CreateBookingRequest {
  requestCreate(input: {
    clientId: ${gqlString(client.id)}
    propertyId: ${gqlString(propertyId)}
    title: ${gqlString(title)}
    ${requestDetails}
  }) {
    request { id jobberWebUri }
    userErrors { message }
  }
}`);
    assertNoUserErrors("requestCreate", created.requestCreate);
    return created;
  };

  let created;
  try {
    created = await createRequest(true);
  } catch (e) {
    if (!details.length) throw e;
    // The customer matters more than the form: the note still has everything
    Sentry.captureException(e);
    console.error("Jobber: Retrying the booking request without the form", e);
    created = await createRequest(false);
  }
  const request = created.requestCreate.request;

  let attached = false;
  try {
    ({ attached } = await addRequestNote({
      requestId: request.id,
      note,
      attachmentUrls,
    }));
  } catch (e) {
    // The request exists; staff are told the details in Slack too
    Sentry.captureException(e);
    console.error("Jobber: Failed to add the note to the booking request", e);
  }

  return {
    requestId: request.id,
    clientId: client.id,
    url: request.jobberWebUri ?? null,
    attached,
  };
}

/**
 * Adds a note to a Jobber request, with photos for Jobber to fetch and attach.
 * If Jobber rejects the photos, the note is added without them.
 * @param {object} params
 * @param {string} params.requestId The Jobber request id
 * @param {string} params.note The note text
 * @param {string[]} [params.attachmentUrls] Public links to photos
 * @returns {Promise<{attached: boolean}>} Whether Jobber accepted the photos
 */
export async function addRequestNote({ requestId, note, attachmentUrls = [] }) {
  const addNote = async (withAttachments) => {
    const attachments = withAttachments
      ? `attachments: [${attachmentUrls.map((u) => `{ url: ${gqlString(u)} }`).join(", ")}]`
      : "";
    const noted = await makeRequest(`
mutation CreateRequestNote {
  requestCreateNote(requestId: ${gqlString(requestId)}, input: { message: ${gqlString(note)} ${attachments} }) {
    userErrors { message }
  }
}`);
    assertNoUserErrors("requestCreateNote", noted.requestCreateNote);
  };

  try {
    await addNote(attachmentUrls.length > 0);
    return { attached: attachmentUrls.length > 0 };
  } catch (e) {
    if (!attachmentUrls.length) throw e;
    // The photos are linked in the note text too
    Sentry.captureException(e);
    console.error("Jobber: Retrying the note without photos", e);
    await addNote(false);
    return { attached: false };
  }
}

/**
 * Reads what the booking API needs to know about a request before adding to it
 * @param {string} requestId The Jobber request id
 * @returns {Promise<{title: string, status: string, url: string|null, name: string|null, phone: string|null, address: string|null}|null>}
 *   null when the request doesn't exist
 */
export async function getRequestForUpdate(requestId) {
  const data = await makeRequest(`
query RequestForUpdate {
  request(id: ${gqlString(requestId)}) {
    title
    requestStatus
    jobberWebUri
    client { name phones { number } }
    property { address { street city province postalCode } }
  }
}`);
  const request = data?.request;
  if (!request) return null;
  const a = request.property?.address;
  return {
    title: request.title ?? "",
    status: String(request.requestStatus ?? ""),
    url: request.jobberWebUri ?? null,
    name: request.client?.name ?? null,
    phone: request.client?.phones?.[0]?.number ?? null,
    address: a ? `${a.street}, ${a.city}, ${a.province} ${a.postalCode}` : null,
  };
}

/**
 * The file names attached to a request's notes
 * @param {string} requestId The Jobber request id
 * @returns {Promise<string[]>}
 */
export async function getRequestAttachmentNames(requestId) {
  const data = await makeRequest(`
query RequestAttachments {
  request(id: ${gqlString(requestId)}) {
    noteAttachments(first: 50) { nodes { fileName } }
  }
}`);
  return (data?.request?.noteAttachments?.nodes ?? []).map((n) => n.fileName);
}
