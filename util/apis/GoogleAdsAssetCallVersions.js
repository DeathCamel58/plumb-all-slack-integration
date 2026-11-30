import * as Sentry from "@sentry/node";
import prisma from "../prismaClient.js";
import { uploadConversionAdjustment } from "./GoogleAdsConversions.js";

/**
 * Earlier versions of a call-asset value, and retracting them.
 *
 * Google Ads books a restatement of a conversion that already carries a value
 * as an extra conversion (a $875.05 conversion restated to $13,275.05 showed
 * as 2 conversions worth $26,550.10). So a call's value is never restated: a
 * changed value is uploaded as a new version of the conversion, and the version
 * it replaces is retracted afterwards. Version 1 keeps the plain call id as its
 * transactionId, so rows from before versions existed still work.
 */

/** The new version gets this long to land before the one it replaces is retracted */
export const RETRACT_DELAY_MS = 60 * 60 * 1000;

/** Google Ads only adjusts conversions that are at least about a day old */
export const MIN_ADJUSTABLE_AGE_MS = 25 * 60 * 60 * 1000;

/** How long a failed retraction keeps being retried */
const RETRY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

const RETRY_INTERVAL_MS = 60 * 60 * 1000;

/**
 * @param {string} callId CallRail resource_id
 * @param {number} [version] Defaults to 1
 * @returns {string} The transactionId (orderId) the version is uploaded with
 */
export function assetTransactionId(callId, version = 1) {
  return !version || version <= 1 ? callId : `${callId}-v${version}`;
}

/**
 * @param {Date|string|null} uploadedAt When the version being replaced was sent
 * @param {number} [now] Epoch ms
 * @returns {Date} The earliest time the replaced version may be retracted
 */
export function retractAfterFor(uploadedAt, now = Date.now()) {
  const earliest = now + RETRACT_DELAY_MS;
  const old = uploadedAt ? new Date(uploadedAt).getTime() : NaN;
  const adjustable = Number.isFinite(old) ? old + MIN_ADJUSTABLE_AGE_MS : 0;
  return new Date(Math.max(earliest, adjustable));
}

/**
 * Retracts replaced versions that are due. A version is only retracted after
 * the version that replaced it has been accepted (it is recorded only then).
 * @param {object} [options]
 * @param {string} [options.callId] Only this call's versions
 * @param {boolean} [options.validateOnly] Ask Google to check the retraction without applying it
 * @param {boolean} [options.ignoreDelay] Retract now (a bad lead), not at retractAfter
 * @returns {Promise<Array<{transactionId: string, status: "retracted"|"validated"|"pending"}>>}
 */
export async function retractSupersededVersions({
  callId,
  validateOnly = false,
  ignoreDelay = false,
} = {}) {
  const conversionActionId =
    process.env.GOOGLE_ADS_ASSET_VALUE_CONVERSION_ACTION_ID;
  const results = [];
  if (!conversionActionId) return results;

  const now = new Date();
  const rows = await prisma.googleAdsAssetCallVersion.findMany({
    where: {
      retractedAt: null,
      retractRequestedAt: { gte: new Date(now.getTime() - RETRY_WINDOW_MS) },
      ...(ignoreDelay ? {} : { retractAfter: { lte: now } }),
      ...(callId ? { callId } : {}),
    },
  });

  for (const row of rows) {
    try {
      const result = await uploadConversionAdjustment({
        gclid: row.gclid,
        conversionDateTime: row.conversionDateTime,
        orderId: row.transactionId,
        conversionActionId,
        adjustmentType: "RETRACTION",
        validateOnly,
      });

      if (result !== true) {
        results.push({ transactionId: row.transactionId, status: "pending" });
        continue;
      }
      if (validateOnly) {
        results.push({ transactionId: row.transactionId, status: "validated" });
        continue;
      }

      await prisma.googleAdsAssetCallVersion.update({
        where: {
          callId_version: { callId: row.callId, version: row.version },
        },
        data: { retractedAt: new Date() },
      });
      console.log(
        `GoogleAds: Retracted replaced call-asset version ${row.transactionId}`,
      );
      results.push({ transactionId: row.transactionId, status: "retracted" });
    } catch (e) {
      Sentry.captureException(e, {
        extra: { callId: row.callId, version: row.version },
      });
      console.error(
        `GoogleAds: Failed to retract replaced call-asset version ${row.transactionId}:`,
        e,
      );
      results.push({ transactionId: row.transactionId, status: "pending" });
    }
  }
  return results;
}

/**
 * Hourly job: retracts every replaced version that has come due.
 * @returns {Promise<void>}
 */
export async function retryPendingVersionRetractions() {
  try {
    await retractSupersededVersions();
  } catch (e) {
    Sentry.captureException(e);
    console.error("GoogleAds: Retrying replaced call-asset retractions:", e);
  }
}

setInterval(retryPendingVersionRetractions, RETRY_INTERVAL_MS).unref();
