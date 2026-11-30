import {
  afterEach,
  beforeEach,
  describe,
  expect,
  jest,
  test,
} from "@jest/globals";

const sentryMock = { captureException: jest.fn() };
const uploadClickConversionMock = jest.fn();
const uploadConversionAdjustmentMock = jest.fn();
const model = {
  create: jest.fn(),
  findUnique: jest.fn(),
  update: jest.fn(),
  updateMany: jest.fn(),
  deleteMany: jest.fn(),
};
const versionModel = { create: jest.fn() };
const prismaMock = {
  googleAdsAssetCallValue: model,
  googleAdsAssetCallVersion: versionModel,
  $transaction: jest.fn(async (ops) => Promise.all(ops)),
};

// Relative to now, since a call older than Google's 90-day limit isn't uploaded
const START_TIME = new Date(
  Date.now() - 10 * 24 * 60 * 60 * 1000,
).toISOString();
const EVENT_TS = START_TIME.replace(/\.\d+Z$/, "Z");

jest.unstable_mockModule("@sentry/node", () => sentryMock);
jest.unstable_mockModule("../../util/prismaClient.js", () => ({
  default: prismaMock,
}));
jest.unstable_mockModule("../../util/apis/GoogleAdsClickTracking.js", () => ({
  STALE_CLAIM_MS: 10 * 60 * 1000,
}));
jest.unstable_mockModule("../../util/apis/GoogleAdsConversions.js", () => ({
  toEventTimestamp: (startTime) =>
    startTime === START_TIME ? EVENT_TS : `ts(${startTime})`,
  uploadClickConversion: uploadClickConversionMock,
  uploadConversionAdjustment: uploadConversionAdjustmentMock,
}));

const { sendAssetCallValue } =
  await import("../../util/apis/GoogleAdsAssetCallValues.js");

const ASSET_ACTION = "customers/6490233839/conversionActions/555000111";
const GCLID = "CjwKCAjwAssetGCLID";
const CALL_ID = "CALasset0000000000000000000000001";

/** P2002 as thrown under adapter-pg. */
function uniqueViolation() {
  const e = new Error("Unique constraint failed");
  e.code = "P2002";
  e.meta = {
    modelName: "GoogleAdsAssetCallValue",
    driverAdapterError: {
      cause: {
        kind: "UniqueConstraintViolation",
        constraint: { fields: ['"callId"'] },
      },
    },
  };
  return e;
}

function storedRow(overrides = {}) {
  return {
    callId: CALL_ID,
    gclid: GCLID,
    conversionDateTime: EVENT_TS,
    value: "970.00", // Prisma Decimal stringifies like this
    uploadedAt: new Date("2026-09-24T12:00:00Z"),
    requestId: "req-1",
    restatedAt: null,
    createdAt: new Date("2026-09-24T11:59:58Z"),
    ...overrides,
  };
}

const send = (value, overrides = {}) =>
  sendAssetCallValue({
    gclid: GCLID,
    callId: CALL_ID,
    startTime: START_TIME,
    value,
    ...overrides,
  });

describe("GoogleAdsAssetCallValues", () => {
  let logSpy, warnSpy, errorSpy;

  beforeEach(() => {
    for (const fn of Object.values(model)) fn.mockReset();
    model.updateMany.mockResolvedValue({ count: 1 });
    versionModel.create.mockReset();
    prismaMock.$transaction.mockClear();
    uploadClickConversionMock.mockReset();
    uploadClickConversionMock.mockResolvedValue({
      success: true,
      requestId: "req-1",
      validateOnly: false,
    });
    uploadConversionAdjustmentMock.mockReset();
    uploadConversionAdjustmentMock.mockResolvedValue(true);
    sentryMock.captureException.mockReset();
    process.env.GOOGLE_ADS_ASSET_VALUE_CONVERSION_ACTION_ID = ASSET_ACTION;
    logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
    warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    logSpy.mockRestore();
    warnSpy.mockRestore();
    errorSpy.mockRestore();
  });

  test("First value → claims the row, uploads with the value and asset action, marks it uploaded", async () => {
    model.findUnique.mockResolvedValue(null);
    model.create.mockResolvedValue({});

    await send(970);

    expect(model.create).toHaveBeenCalledWith({
      data: {
        callId: CALL_ID,
        gclid: GCLID,
        conversionDateTime: EVENT_TS,
        value: 970,
        uploadedAt: null,
      },
    });
    expect(uploadClickConversionMock).toHaveBeenCalledWith({
      gclid: GCLID,
      conversionDateTime: START_TIME,
      transactionId: CALL_ID,
      conversionValue: 970,
      conversionActionId: ASSET_ACTION,
    });
    expect(model.update).toHaveBeenCalledWith({
      where: { callId: CALL_ID },
      data: { uploadedAt: expect.any(Date), requestId: "req-1" },
    });
    expect(uploadConversionAdjustmentMock).not.toHaveBeenCalled();
  });

  test("Same value again → no API call", async () => {
    model.findUnique.mockResolvedValue(storedRow());

    await send(970);

    expect(uploadClickConversionMock).not.toHaveBeenCalled();
    expect(uploadConversionAdjustmentMock).not.toHaveBeenCalled();
    expect(model.create).not.toHaveBeenCalled();
    expect(model.update).not.toHaveBeenCalled();
  });

  describe("a changed value", () => {
    test("is uploaded as a new version at the new total, never restated", async () => {
      model.findUnique.mockResolvedValue(storedRow());

      await send(1250);

      expect(uploadConversionAdjustmentMock).not.toHaveBeenCalled();
      expect(uploadClickConversionMock).toHaveBeenCalledWith({
        gclid: GCLID,
        conversionDateTime: EVENT_TS,
        transactionId: `${CALL_ID}-v2`,
        conversionValue: 1250,
        conversionActionId: ASSET_ACTION,
      });
    });

    test("claims the current version before uploading", async () => {
      model.findUnique.mockResolvedValue(storedRow());

      await send(1250);

      expect(model.updateMany).toHaveBeenCalledWith({
        where: {
          callId: CALL_ID,
          version: 1,
          OR: [
            { pendingVersion: null },
            { pendingAt: { lt: expect.any(Date) } },
          ],
        },
        data: { pendingVersion: 2, pendingAt: expect.any(Date) },
      });
      expect(model.updateMany.mock.invocationCallOrder[0]).toBeLessThan(
        uploadClickConversionMock.mock.invocationCallOrder[0],
      );
    });

    test("records the replaced version for retraction and moves the row to the new one", async () => {
      model.findUnique.mockResolvedValue(storedRow());

      await send(1250);

      expect(versionModel.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          callId: CALL_ID,
          version: 1,
          transactionId: CALL_ID,
          gclid: GCLID,
          conversionDateTime: EVENT_TS,
          value: "970.00",
          retractRequestedAt: expect.any(Date),
          retractAfter: expect.any(Date),
        }),
      });
      expect(model.update).toHaveBeenCalledWith({
        where: { callId: CALL_ID },
        data: {
          version: 2,
          value: 1250,
          uploadedAt: expect.any(Date),
          requestId: "req-1",
          restatedAt: expect.any(Date),
          pendingVersion: null,
          pendingAt: null,
        },
      });
      expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
    });

    test("never retracts the old version in the same call, so it's still there if the new one fails to land", async () => {
      model.findUnique.mockResolvedValue(storedRow());

      await send(1250);

      expect(uploadConversionAdjustmentMock).not.toHaveBeenCalled();
      const { retractAfter } = versionModel.create.mock.calls[0][0].data;
      expect(retractAfter.getTime()).toBeGreaterThanOrEqual(
        Date.now() + 59 * 60 * 1000,
      );
    });

    test("waits until the replaced version is a day old before retracting it", async () => {
      const justUploaded = new Date(Date.now() - 2 * 60 * 60 * 1000);
      model.findUnique.mockResolvedValue(
        storedRow({ uploadedAt: justUploaded }),
      );

      await send(1250);

      const { retractAfter } = versionModel.create.mock.calls[0][0].data;
      expect(retractAfter.getTime()).toBeGreaterThanOrEqual(
        justUploaded.getTime() + 25 * 60 * 60 * 1000,
      );
    });

    test("a later change builds on the current version", async () => {
      model.findUnique.mockResolvedValue(storedRow({ version: 2 }));

      await send(1400);

      expect(model.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ version: 2 }),
          data: { pendingVersion: 3, pendingAt: expect.any(Date) },
        }),
      );
      expect(uploadClickConversionMock).toHaveBeenCalledWith(
        expect.objectContaining({ transactionId: `${CALL_ID}-v3` }),
      );
      expect(versionModel.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          version: 2,
          transactionId: `${CALL_ID}-v2`,
        }),
      });
    });

    test("to $0 uploads a $0 version", async () => {
      model.findUnique.mockResolvedValue(storedRow());

      await send(0);

      expect(uploadClickConversionMock).toHaveBeenCalledWith(
        expect.objectContaining({ conversionValue: 0 }),
      );
    });

    test.each([
      [{ success: false, requestId: null, validateOnly: false }, "fails"],
      [{ success: true, requestId: "r", validateOnly: true }, "is a dry run"],
    ])(
      "whose upload %o (%s) leaves the row alone and gives the claim back",
      async (result) => {
        model.findUnique.mockResolvedValue(storedRow());
        uploadClickConversionMock.mockResolvedValue(result);

        await send(1250);

        expect(versionModel.create).not.toHaveBeenCalled();
        expect(model.update).not.toHaveBeenCalled();
        expect(model.updateMany).toHaveBeenLastCalledWith({
          where: { callId: CALL_ID, pendingVersion: 2 },
          data: { pendingVersion: null, pendingAt: null },
        });
      },
    );

    test("whose upload throws gives the claim back and is reported", async () => {
      model.findUnique.mockResolvedValue(storedRow());
      uploadClickConversionMock.mockRejectedValue(new Error("network"));

      await send(1250);

      expect(model.updateMany).toHaveBeenLastCalledWith({
        where: { callId: CALL_ID, pendingVersion: 2 },
        data: { pendingVersion: null, pendingAt: null },
      });
      expect(sentryMock.captureException).toHaveBeenCalledTimes(1);
    });

    test("is skipped when someone else already holds the claim", async () => {
      model.findUnique.mockResolvedValue(storedRow());
      model.updateMany.mockResolvedValue({ count: 0 });

      await send(1250);

      expect(uploadClickConversionMock).not.toHaveBeenCalled();
      expect(versionModel.create).not.toHaveBeenCalled();
    });

    test("seen by two webhooks at once is uploaded only once", async () => {
      model.findUnique.mockResolvedValue(storedRow());
      model.updateMany
        .mockResolvedValueOnce({ count: 1 })
        .mockResolvedValue({ count: 0 });

      await Promise.all([send(1250), send(1250)]);

      expect(uploadClickConversionMock).toHaveBeenCalledTimes(1);
      expect(versionModel.create).toHaveBeenCalledTimes(1);
    });

    test("on a call past Google's 90-day limit is not uploaded", async () => {
      const old = new Date(Date.now() - 95 * 24 * 60 * 60 * 1000).toISOString();
      model.findUnique.mockResolvedValue(
        storedRow({ conversionDateTime: old }),
      );

      await send(1250);

      expect(model.updateMany).not.toHaveBeenCalled();
      expect(uploadClickConversionMock).not.toHaveBeenCalled();
    });
  });

  test.each([
    [{ success: false, requestId: null, validateOnly: false }, "fails"],
    [{ success: true, requestId: "req-1", validateOnly: true }, "is a dry run"],
  ])(
    "Upload %o (%s) → claim deleted so the next webhook retries",
    async (result) => {
      model.findUnique.mockResolvedValue(null);
      model.create.mockResolvedValue({});
      uploadClickConversionMock.mockResolvedValue(result);

      await send(970);

      expect(model.deleteMany).toHaveBeenCalledWith({
        where: { callId: CALL_ID, uploadedAt: null },
      });
      expect(model.update).not.toHaveBeenCalled();
    },
  );

  test("P2002 on claim → no upload", async () => {
    model.findUnique.mockResolvedValue(null);
    model.create.mockRejectedValue(uniqueViolation());

    await send(970);

    expect(uploadClickConversionMock).not.toHaveBeenCalled();
    expect(sentryMock.captureException).not.toHaveBeenCalled();
  });

  test("Env unset → no DB or API calls", async () => {
    delete process.env.GOOGLE_ADS_ASSET_VALUE_CONVERSION_ACTION_ID;

    await send(970);

    for (const fn of Object.values(model)) expect(fn).not.toHaveBeenCalled();
    expect(uploadClickConversionMock).not.toHaveBeenCalled();
    expect(uploadConversionAdjustmentMock).not.toHaveBeenCalled();
  });

  test("No call id → no DB or API calls", async () => {
    await send(970, { callId: undefined });

    expect(model.findUnique).not.toHaveBeenCalled();
    expect(uploadClickConversionMock).not.toHaveBeenCalled();
  });

  test("Fresh un-uploaded claim → skipped as in progress", async () => {
    model.findUnique.mockResolvedValue(
      storedRow({ uploadedAt: null, createdAt: new Date() }),
    );

    await send(970);

    expect(model.deleteMany).not.toHaveBeenCalled();
    expect(uploadClickConversionMock).not.toHaveBeenCalled();
  });

  test("Stale un-uploaded claim → conditionally deleted, then re-claimed and uploaded", async () => {
    model.findUnique.mockResolvedValue(
      storedRow({
        uploadedAt: null,
        createdAt: new Date(Date.now() - 11 * 60 * 1000),
      }),
    );
    model.deleteMany.mockResolvedValue({ count: 1 });
    model.create.mockResolvedValue({});

    await send(970);

    expect(model.deleteMany).toHaveBeenCalledWith({
      where: {
        callId: CALL_ID,
        uploadedAt: null,
        createdAt: { lt: expect.any(Date) },
      },
    });
    expect(model.create).toHaveBeenCalledTimes(1);
    expect(uploadClickConversionMock).toHaveBeenCalledTimes(1);
  });

  test("DB error → Sentry captures, never throws", async () => {
    model.findUnique.mockRejectedValue(new Error("connection reset"));

    await expect(send(970)).resolves.toBeUndefined();
    expect(sentryMock.captureException).toHaveBeenCalledTimes(1);
  });
});
