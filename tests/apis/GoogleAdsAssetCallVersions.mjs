import { beforeEach, describe, expect, jest, test } from "@jest/globals";

const sentryMock = { captureException: jest.fn() };
const uploadConversionAdjustmentMock = jest.fn();
const versionModel = { findMany: jest.fn(), update: jest.fn() };

jest.unstable_mockModule("@sentry/node", () => sentryMock);
jest.unstable_mockModule("../../util/prismaClient.js", () => ({
  default: { googleAdsAssetCallVersion: versionModel },
}));
jest.unstable_mockModule("../../util/apis/GoogleAdsConversions.js", () => ({
  uploadConversionAdjustment: uploadConversionAdjustmentMock,
}));

const {
  assetTransactionId,
  retractAfterFor,
  retractSupersededVersions,
  retryPendingVersionRetractions,
} = await import("../../util/apis/GoogleAdsAssetCallVersions.js");

const ASSET_ACTION = "customers/1/conversionActions/555";
const HOUR = 60 * 60 * 1000;

function versionRow(overrides = {}) {
  return {
    callId: "CALv",
    version: 1,
    transactionId: "CALv",
    gclid: "Cj0-asset",
    conversionDateTime: "2026-10-16T12:44:33-04:00",
    value: "875.05",
    uploadedAt: new Date("2026-10-20T20:43:32Z"),
    retractRequestedAt: new Date(),
    retractAfter: new Date(Date.now() - HOUR),
    retractedAt: null,
    ...overrides,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
  process.env.GOOGLE_ADS_ASSET_VALUE_CONVERSION_ACTION_ID = ASSET_ACTION;
  versionModel.findMany.mockResolvedValue([]);
  uploadConversionAdjustmentMock.mockResolvedValue(true);
});

describe("assetTransactionId", () => {
  test("version 1 keeps the plain call id, later versions get a suffix", () => {
    expect(assetTransactionId("CALx")).toBe("CALx");
    expect(assetTransactionId("CALx", 1)).toBe("CALx");
    expect(assetTransactionId("CALx", undefined)).toBe("CALx");
    expect(assetTransactionId("CALx", 2)).toBe("CALx-v2");
    expect(assetTransactionId("CALx", 10)).toBe("CALx-v10");
  });
});

describe("retractAfterFor", () => {
  test("is an hour out for an old version", () => {
    const now = Date.now();
    const at = retractAfterFor(new Date(now - 40 * HOUR), now);
    expect(at.getTime()).toBe(now + HOUR);
  });

  test("waits until a young version is 25 hours old", () => {
    const now = Date.now();
    const uploaded = new Date(now - 3 * HOUR);
    const at = retractAfterFor(uploaded, now);
    expect(at.getTime()).toBe(uploaded.getTime() + 25 * HOUR);
  });

  test("is an hour out when the upload time is unknown", () => {
    const now = Date.now();
    expect(retractAfterFor(null, now).getTime()).toBe(now + HOUR);
  });
});

describe("retractSupersededVersions", () => {
  test("retracts a due version by its own transactionId and records it", async () => {
    versionModel.findMany.mockResolvedValue([
      versionRow({ version: 2, transactionId: "CALv-v2" }),
    ]);

    const results = await retractSupersededVersions();

    expect(uploadConversionAdjustmentMock).toHaveBeenCalledWith(
      expect.objectContaining({
        orderId: "CALv-v2",
        adjustmentType: "RETRACTION",
        conversionActionId: ASSET_ACTION,
        validateOnly: false,
      }),
    );
    expect(versionModel.update).toHaveBeenCalledWith({
      where: { callId_version: { callId: "CALv", version: 2 } },
      data: { retractedAt: expect.any(Date) },
    });
    expect(results).toEqual([
      { transactionId: "CALv-v2", status: "retracted" },
    ]);
  });

  test("only asks for versions that are due, unretracted and recent", async () => {
    await retractSupersededVersions();

    expect(versionModel.findMany).toHaveBeenCalledWith({
      where: {
        retractedAt: null,
        retractRequestedAt: { gte: expect.any(Date) },
        retractAfter: { lte: expect.any(Date) },
      },
    });
  });

  test("a bad lead retracts one call's versions without waiting", async () => {
    await retractSupersededVersions({ callId: "CALv", ignoreDelay: true });

    expect(versionModel.findMany).toHaveBeenCalledWith({
      where: {
        retractedAt: null,
        retractRequestedAt: { gte: expect.any(Date) },
        callId: "CALv",
      },
    });
  });

  test("a rejected retraction stays stored to be retried", async () => {
    versionModel.findMany.mockResolvedValue([versionRow()]);
    uploadConversionAdjustmentMock.mockResolvedValue("CONVERSION_NOT_FOUND");

    const results = await retractSupersededVersions();

    expect(versionModel.update).not.toHaveBeenCalled();
    expect(results).toEqual([{ transactionId: "CALv", status: "pending" }]);
  });

  test("validateOnly checks the retraction and records nothing", async () => {
    versionModel.findMany.mockResolvedValue([versionRow()]);

    const results = await retractSupersededVersions({ validateOnly: true });

    expect(uploadConversionAdjustmentMock).toHaveBeenCalledWith(
      expect.objectContaining({ validateOnly: true }),
    );
    expect(versionModel.update).not.toHaveBeenCalled();
    expect(results).toEqual([{ transactionId: "CALv", status: "validated" }]);
  });

  test("one failure doesn't stop the next version", async () => {
    versionModel.findMany.mockResolvedValue([
      versionRow({ callId: "CALa", transactionId: "CALa" }),
      versionRow({ callId: "CALb", transactionId: "CALb" }),
    ]);
    versionModel.update
      .mockRejectedValueOnce(new Error("db down"))
      .mockResolvedValue({});

    const results = await retractSupersededVersions();

    expect(results.map((r) => r.status)).toEqual(["pending", "retracted"]);
    expect(sentryMock.captureException).toHaveBeenCalledTimes(1);
  });

  test("does nothing when the call-asset action isn't configured", async () => {
    delete process.env.GOOGLE_ADS_ASSET_VALUE_CONVERSION_ACTION_ID;

    expect(await retractSupersededVersions()).toEqual([]);
    expect(versionModel.findMany).not.toHaveBeenCalled();
  });
});

describe("retryPendingVersionRetractions", () => {
  test("never throws, so the hourly job keeps running", async () => {
    versionModel.findMany.mockRejectedValue(new Error("db down"));

    await expect(retryPendingVersionRetractions()).resolves.toBeUndefined();
    expect(sentryMock.captureException).toHaveBeenCalledTimes(1);
  });
});
