import { beforeEach, describe, expect, jest, test } from "@jest/globals";

const sentryMock = { captureException: jest.fn() };
const markCallNotALeadMock = jest.fn();
const uploadConversionAdjustmentMock = jest.fn();
const removeCallValueFromClickMock = jest.fn();
const clickModel = {
  findFirst: jest.fn(),
  findMany: jest.fn(),
  update: jest.fn(),
  updateMany: jest.fn(),
};
const assetModel = {
  findFirst: jest.fn(),
  findMany: jest.fn(),
  update: jest.fn(),
  updateMany: jest.fn(),
};
const versionModel = { findMany: jest.fn(), update: jest.fn() };

jest.unstable_mockModule("@sentry/node", () => sentryMock);
jest.unstable_mockModule("../../util/prismaClient.js", () => ({
  default: {
    googleAdsClickConversion: clickModel,
    googleAdsAssetCallValue: assetModel,
    googleAdsAssetCallVersion: versionModel,
  },
}));
jest.unstable_mockModule("../../util/apis/CallRail.js", () => ({
  markCallNotALead: markCallNotALeadMock,
}));
jest.unstable_mockModule("../../util/apis/GoogleAdsConversions.js", () => ({
  uploadConversionAdjustment: uploadConversionAdjustmentMock,
}));
jest.unstable_mockModule("../../util/apis/GoogleAdsClickTracking.js", () => ({
  removeCallValueFromClick: removeCallValueFromClickMock,
}));

const { callIdFromCallRailMessage, markCallBadLead, retryPendingRetractions } =
  await import("../../util/apis/CallRailBadLead.js");

const CLICK_ACTION = "customers/1/conversionActions/7135140411";
const ASSET_ACTION = "customers/1/conversionActions/555";

/** Each test uses its own call id, since handled calls are remembered */
let callNumber = 0;
const nextCallId = () => `CAL0${(++callNumber).toString(16)}`;

function clickRow(callId, overrides = {}) {
  return {
    gclid: "Cj0-click",
    transactionId: callId,
    conversionDateTime: "2026-10-29T09:10:11-04:00",
    uploadedAt: new Date("2026-10-29T13:11:00Z"),
    retractRequestedAt: null,
    retractedAt: null,
    ...overrides,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
  delete process.env.GOOGLE_ADS_RETRACTION_VALIDATE_ONLY;
  process.env.GOOGLE_ADS_CONVERSION_ACTION_ID = CLICK_ACTION;
  process.env.GOOGLE_ADS_ASSET_VALUE_CONVERSION_ACTION_ID = ASSET_ACTION;
  markCallNotALeadMock.mockResolvedValue({ id: "updated" });
  clickModel.findFirst.mockResolvedValue(null);
  assetModel.findFirst.mockResolvedValue(null);
  clickModel.updateMany.mockResolvedValue({ count: 1 });
  assetModel.updateMany.mockResolvedValue({ count: 1 });
  versionModel.findMany.mockResolvedValue([]);
  removeCallValueFromClickMock.mockResolvedValue(null);
});

describe("callIdFromCallRailMessage", () => {
  test("reads the call id from a New Call post's link", () => {
    expect(
      callIdFromCallRailMessage(
        "&gt; *New Call* - <https://app.callrail.com/analytics/a/1/events/PER01a?event_id=CAL01a1892776bb7d&amp;event_type=call|Plumb-All> (4s)",
      ),
    ).toBe("CAL01a1892776bb7d");
  });

  test("text message posts and other messages have no call", () => {
    expect(
      callIdFromCallRailMessage(
        "&gt; *Text Message Received* - Plumb-All\n&gt;From: *<https://app.callrail.com/x?event_id=MSG01a&amp;event_type=sms_thread|+1>*",
      ),
    ).toBeNull();
    expect(callIdFromCallRailMessage("hello")).toBeNull();
    expect(callIdFromCallRailMessage(undefined)).toBeNull();
  });
});

describe("markCallBadLead", () => {
  test("marks the call not a lead and retracts its click conversion", async () => {
    const callId = nextCallId();
    clickModel.findFirst.mockResolvedValue(clickRow(callId));
    uploadConversionAdjustmentMock.mockResolvedValue(true);

    const result = await markCallBadLead({ callId, trigger: "X reaction" });

    expect(markCallNotALeadMock).toHaveBeenCalledWith(
      callId,
      "Marked not a lead from Slack (X reaction)",
    );
    expect(clickModel.findFirst).toHaveBeenCalledWith({
      where: { transactionId: callId },
    });
    expect(clickModel.updateMany).toHaveBeenCalledWith({
      where: { gclid: "Cj0-click", retractRequestedAt: null },
      data: { retractRequestedAt: expect.any(Date) },
    });
    expect(uploadConversionAdjustmentMock).toHaveBeenCalledWith({
      gclid: "Cj0-click",
      conversionDateTime: "2026-10-29T09:10:11-04:00",
      orderId: callId,
      conversionActionId: CLICK_ACTION,
      adjustmentType: "RETRACTION",
      validateOnly: false,
    });
    expect(clickModel.update).toHaveBeenCalledWith({
      where: { gclid: "Cj0-click" },
      data: { retractedAt: expect.any(Date) },
    });
    expect(result).toEqual({
      duplicate: false,
      callRail: "marked",
      conversions: [{ label: "call conversion", status: "retracted" }],
      validateOnly: false,
    });
  });

  test("a call-asset call's value is retracted on the asset action", async () => {
    const callId = nextCallId();
    assetModel.findFirst.mockResolvedValue({
      callId,
      gclid: "Cj0-asset",
      conversionDateTime: "2026-10-29T09:10:11-04:00",
      uploadedAt: new Date(),
      retractedAt: null,
    });
    uploadConversionAdjustmentMock.mockResolvedValue(true);

    const result = await markCallBadLead({ callId, trigger: "X reaction" });

    expect(uploadConversionAdjustmentMock).toHaveBeenCalledWith(
      expect.objectContaining({
        orderId: callId,
        conversionActionId: ASSET_ACTION,
        adjustmentType: "RETRACTION",
      }),
    );
    expect(result.conversions).toEqual([
      { label: "call-asset value", status: "retracted" },
    ]);
  });

  test("a call-asset value that changed is retracted by its current version's id", async () => {
    const callId = nextCallId();
    assetModel.findFirst.mockResolvedValue({
      callId,
      version: 3,
      gclid: "Cj0-asset",
      conversionDateTime: "2026-10-29T09:10:11-04:00",
      uploadedAt: new Date(),
      retractedAt: null,
    });
    uploadConversionAdjustmentMock.mockResolvedValue(true);

    await markCallBadLead({ callId, trigger: "X reaction" });

    expect(uploadConversionAdjustmentMock).toHaveBeenCalledWith(
      expect.objectContaining({
        orderId: `${callId}-v3`,
        conversionActionId: ASSET_ACTION,
      }),
    );
  });

  test("earlier call-asset versions that weren't retracted yet go too, without waiting", async () => {
    const callId = nextCallId();
    assetModel.findFirst.mockResolvedValue({
      callId,
      version: 2,
      gclid: "Cj0-asset",
      conversionDateTime: "2026-10-29T09:10:11-04:00",
      uploadedAt: new Date(),
      retractedAt: null,
    });
    versionModel.findMany.mockResolvedValue([
      {
        callId,
        version: 1,
        transactionId: callId,
        gclid: "Cj0-asset",
        conversionDateTime: "2026-10-29T09:10:11-04:00",
        retractedAt: null,
      },
    ]);
    uploadConversionAdjustmentMock.mockResolvedValue(true);

    const result = await markCallBadLead({ callId, trigger: "X reaction" });

    expect(versionModel.findMany).toHaveBeenCalledWith({
      where: {
        retractedAt: null,
        retractRequestedAt: { gte: expect.any(Date) },
        callId,
      },
    });
    expect(uploadConversionAdjustmentMock).toHaveBeenCalledWith(
      expect.objectContaining({
        orderId: callId,
        adjustmentType: "RETRACTION",
      }),
    );
    expect(result.conversions).toEqual([
      { label: "call-asset value", status: "retracted" },
      {
        label: `call-asset earlier version ${callId}`,
        status: "retracted",
      },
    ]);
  });

  describe("a repeat call on a click", () => {
    const repeatCall = {
      id: "updated",
      gclid: "Cj0-click",
      start_time: "2026-10-30T10:00:00.000-04:00",
    };

    test("has its value taken back off the click's conversion", async () => {
      const callId = nextCallId();
      markCallNotALeadMock.mockResolvedValue(repeatCall);
      removeCallValueFromClickMock.mockResolvedValue("removed");

      const result = await markCallBadLead({ callId, trigger: "x reaction" });

      expect(removeCallValueFromClickMock).toHaveBeenCalledWith({
        gclid: "Cj0-click",
        startTime: "2026-10-30T10:00:00.000-04:00",
        callId,
        validateOnly: false,
      });
      expect(result.conversions).toEqual([
        { label: "repeat-call value", status: "removed" },
      ]);
    });

    test("a click with nothing to take back adds nothing to the result", async () => {
      markCallNotALeadMock.mockResolvedValue(repeatCall);

      const result = await markCallBadLead({
        callId: nextCallId(),
        trigger: "x reaction",
      });

      expect(result.conversions).toEqual([]);
    });

    test("validate-only mode is passed on", async () => {
      process.env.GOOGLE_ADS_RETRACTION_VALIDATE_ONLY = "true";
      markCallNotALeadMock.mockResolvedValue(repeatCall);
      removeCallValueFromClickMock.mockResolvedValue("validated");

      const result = await markCallBadLead({
        callId: nextCallId(),
        trigger: "x reaction",
      });

      expect(removeCallValueFromClickMock.mock.calls[0][0].validateOnly).toBe(
        true,
      );
      expect(result.conversions[0].status).toBe("validated");
    });

    test("a failure is reported, not thrown, and doesn't stop the other retractions", async () => {
      const callId = nextCallId();
      markCallNotALeadMock.mockResolvedValue(repeatCall);
      removeCallValueFromClickMock.mockRejectedValue(new Error("db down"));
      assetModel.findFirst.mockResolvedValue({
        callId,
        gclid: "Cj0-click",
        conversionDateTime: "2026-10-30T10:00:00-04:00",
        uploadedAt: new Date("2026-10-30T14:01:00Z"),
        retractRequestedAt: null,
        retractedAt: null,
        version: 1,
      });
      uploadConversionAdjustmentMock.mockResolvedValue(true);

      const result = await markCallBadLead({ callId, trigger: "x reaction" });

      expect(sentryMock.captureException).toHaveBeenCalled();
      expect(result.conversions).toEqual([
        { label: "call-asset value", status: "retracted" },
        { label: "repeat-call value", status: "failed" },
      ]);
    });

    test("a call CallRail returned no click for is left alone", async () => {
      markCallNotALeadMock.mockResolvedValue({ id: "updated" });

      await markCallBadLead({ callId: nextCallId(), trigger: "x reaction" });

      expect(removeCallValueFromClickMock).not.toHaveBeenCalled();
    });
  });

  test("a call without a conversion (no click, or a repeat call) only changes CallRail", async () => {
    const result = await markCallBadLead({
      callId: nextCallId(),
      trigger: "X reaction",
    });

    expect(markCallNotALeadMock).toHaveBeenCalled();
    expect(uploadConversionAdjustmentMock).not.toHaveBeenCalled();
    expect(result.conversions).toEqual([]);
  });

  test("a conversion that never uploaded has nothing to retract", async () => {
    const callId = nextCallId();
    clickModel.findFirst.mockResolvedValue(
      clickRow(callId, { uploadedAt: null }),
    );

    const result = await markCallBadLead({ callId, trigger: "X reaction" });

    expect(uploadConversionAdjustmentMock).not.toHaveBeenCalled();
    expect(result.conversions).toEqual([]);
  });

  test("a rejected retraction stays stored to retry", async () => {
    const callId = nextCallId();
    clickModel.findFirst.mockResolvedValue(clickRow(callId));
    uploadConversionAdjustmentMock.mockResolvedValue("CONVERSION_NOT_FOUND");

    const result = await markCallBadLead({ callId, trigger: "X reaction" });

    expect(clickModel.updateMany).toHaveBeenCalled();
    expect(clickModel.update).not.toHaveBeenCalled();
    expect(result.conversions).toEqual([
      { label: "call conversion", status: "pending" },
    ]);
  });

  test("validate-only mode checks the retraction but stores nothing", async () => {
    process.env.GOOGLE_ADS_RETRACTION_VALIDATE_ONLY = "TRUE";
    const callId = nextCallId();
    clickModel.findFirst.mockResolvedValue(clickRow(callId));
    uploadConversionAdjustmentMock.mockResolvedValue(true);

    const result = await markCallBadLead({ callId, trigger: "X reaction" });

    expect(uploadConversionAdjustmentMock).toHaveBeenCalledWith(
      expect.objectContaining({ validateOnly: true }),
    );
    expect(clickModel.updateMany).not.toHaveBeenCalled();
    expect(clickModel.update).not.toHaveBeenCalled();
    expect(result.validateOnly).toBe(true);
    expect(result.conversions).toEqual([
      { label: "call conversion", status: "validated" },
    ]);
  });

  test("an already retracted conversion isn't sent again", async () => {
    const callId = nextCallId();
    clickModel.findFirst.mockResolvedValue(
      clickRow(callId, { retractedAt: new Date() }),
    );

    const result = await markCallBadLead({ callId, trigger: "X reaction" });

    expect(uploadConversionAdjustmentMock).not.toHaveBeenCalled();
    expect(result.conversions).toEqual([
      { label: "call conversion", status: "already retracted" },
    ]);
  });

  test("a reaction and a deletion of the same post only act once", async () => {
    const callId = nextCallId();

    await markCallBadLead({ callId, trigger: "X reaction" });
    const second = await markCallBadLead({
      callId,
      trigger: "call post deleted",
    });

    expect(second.duplicate).toBe(true);
    expect(markCallNotALeadMock).toHaveBeenCalledTimes(1);
  });

  test("a CallRail failure is reported and can be retried", async () => {
    const callId = nextCallId();
    markCallNotALeadMock.mockRejectedValueOnce(new Error("CallRail 422"));

    const first = await markCallBadLead({ callId, trigger: "X reaction" });
    const second = await markCallBadLead({ callId, trigger: "X reaction" });

    expect(first.callRail).toBe("failed");
    expect(sentryMock.captureException).toHaveBeenCalled();
    expect(second.duplicate).toBe(false);
    expect(second.callRail).toBe("marked");
  });

  test("a database error is reported, not thrown", async () => {
    const callId = nextCallId();
    clickModel.findFirst.mockRejectedValue(new Error("db down"));

    const result = await markCallBadLead({ callId, trigger: "X reaction" });

    expect(result.conversions).toEqual([
      { label: "call conversion", status: "failed" },
    ]);
    expect(sentryMock.captureException).toHaveBeenCalled();
  });
});

describe("retryPendingRetractions", () => {
  test("resends stored retractions from the last week and records success", async () => {
    clickModel.findMany.mockResolvedValue([clickRow("CALpending")]);
    assetModel.findMany.mockResolvedValue([]);
    uploadConversionAdjustmentMock.mockResolvedValue(true);

    await retryPendingRetractions();

    expect(clickModel.findMany).toHaveBeenCalledWith({
      where: {
        retractedAt: null,
        retractRequestedAt: { not: null, gte: expect.any(Date) },
      },
    });
    expect(uploadConversionAdjustmentMock).toHaveBeenCalledWith(
      expect.objectContaining({
        orderId: "CALpending",
        adjustmentType: "RETRACTION",
        validateOnly: false,
      }),
    );
    expect(clickModel.update).toHaveBeenCalledWith({
      where: { gclid: "Cj0-click" },
      data: { retractedAt: expect.any(Date) },
    });
  });
});
