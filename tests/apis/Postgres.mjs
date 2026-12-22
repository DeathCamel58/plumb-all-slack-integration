import { beforeEach, describe, expect, jest, test } from "@jest/globals";

const eventsEmitMock = jest.fn();
const eventsOnMock = jest.fn();

function modelMock() {
  return {
    findMany: jest.fn(),
    findUnique: jest.fn(),
    upsert: jest.fn(),
    update: jest.fn(),
    create: jest.fn(),
    createMany: jest.fn(),
    deleteMany: jest.fn(),
    updateMany: jest.fn(),
  };
}

const prismaMock = {
  client: modelMock(),
  expense: modelMock(),
  invoice: modelMock(),
  job: modelMock(),
  jobsOnInvoices: modelMock(),
  lineItem: modelMock(),
  productOrService: modelMock(),
  request: modelMock(),
  visit: modelMock(),
  payment: modelMock(),
  property: modelMock(),
  quote: modelMock(),
  quotesOnJobs: modelMock(),
  timeSheetEntry: modelMock(),
  user: modelMock(),
};
// Non-enumerable, so loops over the models skip it
Object.defineProperty(prismaMock, "$transaction", {
  value: (arg) =>
    typeof arg === "function" ? arg(prismaMock) : Promise.all(arg),
});
Object.defineProperty(prismaMock, "$queryRaw", { value: jest.fn() });

jest.unstable_mockModule("../../util/events.js", () => ({
  default: {
    emit: eventsEmitMock,
    on: eventsOnMock,
  },
}));

jest.unstable_mockModule("../../util/prismaClient.js", () => ({
  default: prismaMock,
}));

jest.unstable_mockModule("../../util/apis/Jobber.js", () => ({
  getUserData: jest.fn(),
  getPropertyData: jest.fn(),
  getJobData: jest.fn(),
  getInvoiceData: jest.fn(),
  getClientData: jest.fn(),
  getQuoteData: jest.fn(),
  getPaymentData: jest.fn(),
  getVisitData: jest.fn(),
  getRequestData: jest.fn(),
  getTimesheetData: jest.fn(),
}));

const { customFieldsJson, USER_REFRESH_MS } =
  await import("../../util/apis/Postgres.js");
const Jobber = await import("../../util/apis/Jobber.js");

const handlerFor = (event) =>
  eventsOnMock.mock.calls.find(([name]) => name === event)[1];

const jobCreateUpdate = handlerFor("db-JOB_CREATE_UPDATE");
const quoteCreateUpdate = handlerFor("db-QUOTE_CREATE_UPDATE");
const timesheetCreateUpdate = handlerFor("db-TIMESHEET_CREATE_UPDATE");
const timesheetDestroy = handlerFor("db-TIMESHEET_DESTROY");
const visitCreateUpdate = handlerFor("db-VISIT_CREATE_UPDATE");
const clientDestroy = handlerFor("db-CLIENT_DESTROY");
const jobDestroy = handlerFor("db-JOB_DESTROY");
const propertyDestroy = handlerFor("db-PROPERTY_DESTROY");
const expenseCreateUpdate = handlerFor("db-EXPENSE_CREATE_UPDATE");
const expenseDestroy = handlerFor("db-EXPENSE_DESTROY");
const invoiceCreateUpdate = handlerFor("db-INVOICE_CREATE_UPDATE");
const invoiceDestroy = handlerFor("db-INVOICE_DESTROY");
const paymentDestroy = handlerFor("db-PAYMENT_DESTROY");

/**
 * Builds a P2002 in the shape @prisma/adapter-pg produces. The driver adapter
 * does not set `meta.target`, and Postgres reports camelCase columns quoted.
 */
function uniqueViolation(...fields) {
  const error = new Error("Unique constraint failed");
  error.code = "P2002";
  error.meta = {
    driverAdapterError: {
      cause: { kind: "UniqueConstraintViolation", constraint: { fields } },
    },
  };
  return error;
}

/**
 * Builds a P2002 in the shape @prisma/adapter-pg 7.10+ produces, which names
 * the violated constraint instead of its columns.
 */
function uniqueIndexViolation(index) {
  const error = new Error("Unique constraint failed");
  error.code = "P2002";
  error.meta = {
    driverAdapterError: {
      cause: { kind: "UniqueConstraintViolation", constraint: { index } },
    },
  };
  return error;
}

const mockClient = {
  companyName: "Test Co",
  createdAt: "2026-01-01T00:00:00Z",
  firstName: "Test",
  id: "client-1",
  isArchivable: true,
  isArchived: false,
  isCompany: true,
  isLead: false,
  lastName: "Client",
  name: "Test Client",
  title: null,
  updatedAt: "2026-01-02T00:00:00Z",
  jobberWebUri: "https://jobber.example/client-1",
};

const mockJob = {
  allowReviewRequest: true,
  client: mockClient,
  completedAt: "2026-01-03T00:00:00Z",
  createdAt: "2026-01-01T00:00:00Z",
  endAt: "2026-01-03T01:00:00Z",
  id: "job-1",
  instructions: null,
  invoices: { nodes: [] },
  jobNumber: 1234,
  jobStatus: "active",
  jobType: "ONE_OFF",
  jobberWebUri: "https://jobber.example/job-1",
  property: { id: "property-1" },
  salesperson: null,
  startAt: "2026-01-03T00:00:00Z",
  title: "Test Job",
  total: 100,
  uninvoicedTotal: 0,
  updatedAt: "2026-01-02T00:00:00Z",
  willClientBeAutomaticallyCharged: false,
};

const mockQuote = {
  amounts: {
    depositAmount: 0,
    discountAmount: 0,
    nonTaxAmount: 0,
    outstandingDepositAmount: 0,
    subtotal: 100,
    taxAmount: 0,
    total: 100,
  },
  approvedAt: null,
  changesRequestedAt: null,
  client: { id: "client-1" },
  clientHubUri: "https://clienthub.example/quote-1",
  clientHubViewedAt: null,
  contractDisclaimer: null,
  convertedAt: null,
  createdAt: "2026-01-01T00:00:00Z",
  depositAmountUnallocated: 0,
  id: "quote-1",
  jobberWebUri: "https://jobber.example/quote-1",
  jobs: { nodes: [] },
  message: null,
  property: { id: "property-1" },
  quoteNumber: "42",
  quoteStatus: "draft",
  salesperson: null,
  title: "Test Quote",
  totalTaxAmount: 0,
  updatedAt: "2026-01-02T00:00:00Z",
};

beforeEach(() => {
  for (const model of Object.values(prismaMock)) {
    for (const method of Object.values(model)) {
      method.mockReset();
      method.mockResolvedValue(undefined);
    }
  }
  // Every `ensure*Exists` lookup finds an existing row, so nothing recurses out
  // to the Jobber API.
  for (const model of Object.values(prismaMock)) {
    model.findMany.mockResolvedValue([{ id: "exists" }]);
  }
});

describe("jobCreateUpdate", () => {
  test("recovers from a jobNumber conflict by updating that row", async () => {
    prismaMock.job.upsert.mockRejectedValue(uniqueViolation('"jobNumber"'));

    await jobCreateUpdate(mockJob);

    expect(prismaMock.job.update).toHaveBeenCalledTimes(1);
    const args = prismaMock.job.update.mock.calls[0][0];
    expect(args.where).toEqual({ jobNumber: 1234 });
    // The surviving row takes over the incoming id
    expect(args.data.id).toBe("job-1");
  });

  test("recovers when the conflict names the index instead of the column", async () => {
    prismaMock.job.upsert.mockRejectedValue(uniqueIndexViolation("jobs_pk"));

    await jobCreateUpdate(mockJob);

    expect(prismaMock.job.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { jobNumber: 1234 } }),
    );
  });

  test("recovers from a concurrent insert of the same job", async () => {
    prismaMock.job.upsert.mockRejectedValue(uniqueViolation("id"));

    await jobCreateUpdate(mockJob);

    const args = prismaMock.job.update.mock.calls[0][0];
    expect(args.where).toEqual({ id: "job-1" });
    expect(args.data.id).toBeUndefined();
  });

  test("recovers when a concurrent insert names the primary key", async () => {
    prismaMock.job.upsert.mockRejectedValue(uniqueIndexViolation("Job_pkey"));

    await jobCreateUpdate(mockJob);

    const args = prismaMock.job.update.mock.calls[0][0];
    expect(args.where).toEqual({ id: "job-1" });
    expect(args.data.id).toBeUndefined();
  });

  test("still handles the legacy meta.target shape", async () => {
    const error = new Error("Unique constraint failed");
    error.code = "P2002";
    error.meta = { target: ["jobNumber"] };
    prismaMock.job.upsert.mockRejectedValue(error);

    await jobCreateUpdate(mockJob);

    expect(prismaMock.job.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { jobNumber: 1234 } }),
    );
  });

  test("rethrows unrelated errors", async () => {
    const error = new Error("connection lost");
    error.code = "P1001";
    prismaMock.job.upsert.mockRejectedValue(error);

    await expect(jobCreateUpdate(mockJob)).rejects.toThrow("connection lost");
    expect(prismaMock.job.update).not.toHaveBeenCalled();
  });
});

describe("quoteCreateUpdate", () => {
  test("recovers from a concurrent insert of the same quote", async () => {
    prismaMock.quote.upsert.mockRejectedValue(uniqueViolation("id"));

    await quoteCreateUpdate(mockQuote);

    expect(prismaMock.quote.update).toHaveBeenCalledTimes(1);
    const args = prismaMock.quote.update.mock.calls[0][0];
    expect(args.where).toEqual({ id: "quote-1" });
    expect(args.data.id).toBeUndefined();
  });

  test("recovers when a concurrent insert names the primary key", async () => {
    prismaMock.quote.upsert.mockRejectedValue(
      uniqueIndexViolation("Quote_pkey"),
    );

    await quoteCreateUpdate(mockQuote);

    const args = prismaMock.quote.update.mock.calls[0][0];
    expect(args.where).toEqual({ id: "quote-1" });
  });

  test("recovers when the duplicate names the quote number's index and this quote now exists", async () => {
    prismaMock.quote.upsert.mockRejectedValue(
      uniqueIndexViolation("quotes_pk"),
    );
    prismaMock.quote.findUnique.mockResolvedValue({ id: "quote-1" });

    await quoteCreateUpdate(mockQuote);

    expect(prismaMock.quote.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "quote-1" } }),
    );
    const args = prismaMock.quote.update.mock.calls[0][0];
    expect(args.where).toEqual({ id: "quote-1" });
    expect(args.data.id).toBeUndefined();
  });

  test("saves an existing quote without its number when another quote holds the new number", async () => {
    prismaMock.quote.upsert.mockRejectedValue(
      uniqueIndexViolation("quotes_pk"),
    );
    prismaMock.quote.findUnique.mockResolvedValue({ id: "quote-1" });
    prismaMock.quote.update
      .mockRejectedValueOnce(uniqueIndexViolation("quotes_pk"))
      .mockResolvedValueOnce({});
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});

    await quoteCreateUpdate(mockQuote);
    warn.mockRestore();

    expect(prismaMock.quote.update).toHaveBeenCalledTimes(2);
    const [first, second] = prismaMock.quote.update.mock.calls.map(
      ([args]) => args,
    );
    expect(first.data.quoteNumber).toBeDefined();
    expect(second.where).toEqual({ id: "quote-1" });
    expect(second.data.quoteNumber).toBeUndefined();
    expect(second.data.title).toBe(first.data.title);
  });

  test("rethrows a quote number held by a different quote", async () => {
    prismaMock.quote.upsert.mockRejectedValue(
      uniqueIndexViolation("quotes_pk"),
    );
    prismaMock.quote.findUnique.mockResolvedValue(null);

    await expect(quoteCreateUpdate(mockQuote)).rejects.toMatchObject({
      code: "P2002",
    });
    expect(prismaMock.quote.update).not.toHaveBeenCalled();
  });

  test("rethrows a conflict on any other field", async () => {
    prismaMock.quote.upsert.mockRejectedValue(uniqueViolation('"title"'));

    await expect(quoteCreateUpdate(mockQuote)).rejects.toMatchObject({
      code: "P2002",
    });
    expect(prismaMock.quote.update).not.toHaveBeenCalled();
    expect(prismaMock.quote.findUnique).not.toHaveBeenCalled();
  });
});

// A "General" entry with no note or job, as in PLUMB-ALL-SLACK-INTEGRATION-54.
const mockTimesheet = {
  approved: false,
  approvedBy: null,
  client: null,
  createdAt: "2026-10-08T12:00:00Z",
  endAt: "2026-10-08T13:00:00Z",
  finalDuration: 3600,
  id: "timesheet-1",
  job: null,
  label: "General",
  labourRate: 25,
  note: null,
  paidBy: null,
  startAt: "2026-10-08T12:00:00Z",
  ticking: false,
  updatedAt: "2026-10-08T13:00:00Z",
  user: { id: "user-1" },
  visit: null,
  visitDurationTotal: null,
};

describe("timesheetCreateUpdate", () => {
  test("stores a null note as null", async () => {
    await timesheetCreateUpdate(mockTimesheet);

    const { create, update } =
      prismaMock.timeSheetEntry.upsert.mock.calls[0][0];
    expect(create.note).toBeNull();
    expect(update.note).toBeNull();
    expect(create.endAt).toEqual(new Date("2026-10-08T13:00:00Z"));
  });

  test("stores a running timer's missing endAt as null, not the epoch", async () => {
    await timesheetCreateUpdate({
      ...mockTimesheet,
      endAt: null,
      ticking: true,
    });

    const { create } = prismaMock.timeSheetEntry.upsert.mock.calls[0][0];
    expect(create.endAt).toBeNull();
    expect(create.startAt).toEqual(new Date("2026-10-08T12:00:00Z"));
  });

  test("updates instead when TIMESHEET_CREATE and TIMESHEET_UPDATE race", async () => {
    prismaMock.timeSheetEntry.upsert.mockRejectedValue(
      uniqueIndexViolation("TimeSheetEntry_pkey"),
    );

    await timesheetCreateUpdate(mockTimesheet);

    const args = prismaMock.timeSheetEntry.update.mock.calls[0][0];
    expect(args.where).toEqual({ id: "timesheet-1" });
    expect(args.data.id).toBeUndefined();
  });

  test("catches a failed upsert instead of rejecting", async () => {
    const consoleError = jest
      .spyOn(console, "error")
      .mockImplementation(() => {});
    prismaMock.timeSheetEntry.upsert.mockRejectedValue(new Error("boom"));

    await expect(timesheetCreateUpdate(mockTimesheet)).resolves.toBeUndefined();
    expect(consoleError).toHaveBeenCalled();
    consoleError.mockRestore();
  });
});

describe("timesheetDestroy", () => {
  test("catches a failed delete instead of rejecting", async () => {
    const consoleError = jest
      .spyOn(console, "error")
      .mockImplementation(() => {});
    prismaMock.timeSheetEntry.deleteMany.mockRejectedValue(new Error("boom"));

    await expect(timesheetDestroy("timesheet-1")).resolves.toBeUndefined();
    expect(consoleError).toHaveBeenCalled();
    consoleError.mockRestore();
  });
});

describe("clientDestroy", () => {
  /** Records the order of every delete/update across models. */
  let calls;

  beforeEach(() => {
    calls = [];
    for (const [name, model] of Object.entries(prismaMock)) {
      model.findMany.mockReset().mockResolvedValue([]);
      model.deleteMany
        .mockReset()
        .mockImplementation(
          async () => (calls.push(`${name}.delete`), { count: 1 }),
        );
      model.updateMany
        .mockReset()
        .mockImplementation(
          async () => (calls.push(`${name}.update`), { count: 0 }),
        );
    }
    prismaMock.quote.findMany.mockResolvedValue([{ id: "quote-1" }]);
    prismaMock.job.findMany.mockResolvedValue([{ id: "job-1" }]);
    prismaMock.invoice.findMany.mockResolvedValue([{ id: "invoice-1" }]);
  });

  test("saves again the work a merge moved to another client before deleting", async () => {
    // What jobCreateUpdate looks up already exists
    for (const model of ["client", "property", "user"]) {
      prismaMock[model].findMany.mockResolvedValue([{ id: "exists" }]);
    }
    Jobber.getJobData.mockReset().mockResolvedValueOnce(mockJob);

    await clientDestroy("client-1");

    expect(Jobber.getJobData).toHaveBeenCalledWith("job-1");
    const [saved] = prismaMock.job.upsert.mock.invocationCallOrder;
    const [deleted] = prismaMock.job.deleteMany.mock.invocationCallOrder;
    expect(saved).toBeLessThan(deleted);
  });

  test("deletes nothing when Jobber can't say what still exists", async () => {
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    Jobber.getQuoteData.mockReset().mockRejectedValueOnce(new Error("down"));

    await clientDestroy("client-1");

    expect(calls).toEqual([]);
    errorSpy.mockRestore();
  });

  test("deletes link rows and payments before the quotes, jobs and invoices they point at", async () => {
    await clientDestroy("client-1");

    const before = (a, b) =>
      expect(calls.indexOf(a)).toBeLessThan(calls.indexOf(b));
    before("quotesOnJobs.delete", "quote.delete");
    before("quotesOnJobs.delete", "job.delete");
    before("jobsOnInvoices.delete", "job.delete");
    before("jobsOnInvoices.delete", "invoice.delete");
    before("payment.delete", "invoice.delete");
    before("timeSheetEntry.update", "job.delete");
    before("expense.update", "job.delete");
    before("property.delete", "client.delete");
    expect(calls.at(-1)).toBe("client.delete");

    expect(prismaMock.quotesOnJobs.deleteMany).toHaveBeenCalledWith({
      where: {
        OR: [{ quoteId: { in: ["quote-1"] } }, { jobId: { in: ["job-1"] } }],
      },
    });
    expect(prismaMock.payment.deleteMany).toHaveBeenCalledWith({
      where: {
        OR: [{ client: "client-1" }, { invoice: { in: ["invoice-1"] } }],
      },
    });
  });

  test("keeps timesheets and expenses, clearing their client and job", async () => {
    await clientDestroy("client-1");

    expect(prismaMock.timeSheetEntry.updateMany).toHaveBeenCalledWith({
      where: { client: "client-1" },
      data: { client: null },
    });
    expect(prismaMock.timeSheetEntry.updateMany).toHaveBeenCalledWith({
      where: { job: { in: ["job-1"] } },
      data: { job: null },
    });
    expect(prismaMock.expense.updateMany).toHaveBeenCalledWith({
      where: { linkedJob: { in: ["job-1"] } },
      data: { linkedJob: null },
    });
    expect(prismaMock.timeSheetEntry.deleteMany).not.toHaveBeenCalled();
    expect(prismaMock.expense.deleteMany).not.toHaveBeenCalled();
  });

  test("catches a failed delete instead of rejecting", async () => {
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    prismaMock.quote.deleteMany.mockRejectedValue(new Error("FK violation"));

    await expect(clientDestroy("client-1")).resolves.toBeUndefined();
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });
});

describe("jobDestroy", () => {
  beforeEach(() => {
    for (const model of Object.values(prismaMock)) {
      model.deleteMany.mockReset().mockResolvedValue({ count: 1 });
      model.updateMany.mockReset().mockResolvedValue({ count: 0 });
    }
  });

  test("is wired to JOB_DESTROY and deletes the job, not an invoice", async () => {
    await jobDestroy("job-1");

    expect(prismaMock.job.deleteMany).toHaveBeenCalledWith({
      where: { id: "job-1" },
    });
    expect(prismaMock.invoice.deleteMany).not.toHaveBeenCalled();
    expect(prismaMock.quotesOnJobs.deleteMany).toHaveBeenCalledWith({
      where: { jobId: "job-1" },
    });
    expect(prismaMock.jobsOnInvoices.deleteMany).toHaveBeenCalledWith({
      where: { jobId: "job-1" },
    });
  });

  test("keeps timesheets and expenses, clearing their job", async () => {
    await jobDestroy("job-1");

    expect(prismaMock.timeSheetEntry.updateMany).toHaveBeenCalledWith({
      where: { job: "job-1" },
      data: { job: null },
    });
    expect(prismaMock.expense.updateMany).toHaveBeenCalledWith({
      where: { linkedJob: "job-1" },
      data: { linkedJob: null },
    });
  });

  test("catches a failed delete instead of rejecting", async () => {
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    prismaMock.job.deleteMany.mockRejectedValue(new Error("FK violation"));

    await expect(jobDestroy("job-1")).resolves.toBeUndefined();
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });
});

describe("propertyDestroy", () => {
  beforeEach(() => {
    for (const model of Object.values(prismaMock)) {
      model.deleteMany.mockReset().mockResolvedValue({ count: 1 });
    }
  });

  test("is wired to PROPERTY_DESTROY and deletes the property", async () => {
    await propertyDestroy("property-1");

    expect(prismaMock.property.deleteMany).toHaveBeenCalledWith({
      where: { id: "property-1" },
    });
  });

  test("saves again the jobs a merge moved to another property first", async () => {
    Jobber.getJobData.mockReset().mockResolvedValueOnce(mockJob);

    await propertyDestroy("property-1");

    expect(prismaMock.job.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { property: "property-1" } }),
    );
    const [saved] = prismaMock.job.upsert.mock.invocationCallOrder;
    const [deleted] = prismaMock.property.deleteMany.mock.invocationCallOrder;
    expect(saved).toBeLessThan(deleted);
  });

  test("EXPENSE_DESTROY only deletes the expense", async () => {
    await expenseDestroy("expense-1");

    expect(prismaMock.expense.deleteMany).toHaveBeenCalled();
    expect(prismaMock.property.deleteMany).not.toHaveBeenCalled();
  });

  test("catches a failed delete instead of rejecting", async () => {
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    prismaMock.property.deleteMany.mockRejectedValue(new Error("FK violation"));

    await expect(propertyDestroy("property-1")).resolves.toBeUndefined();
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });
});

describe("customFieldsJson", () => {
  test("flattens every custom field type to label/type/value", () => {
    expect(
      customFieldsJson([
        { __typename: "CustomFieldText", label: "Referred By", valueText: "" },
        {
          __typename: "CustomFieldNumeric",
          label: "Tank size",
          valueNumeric: 1000,
          unit: "gal",
        },
        {
          __typename: "CustomFieldTrueFalse",
          label: "Gate code",
          valueTrueFalse: false,
        },
        {
          __typename: "CustomFieldLink",
          label: "Photos",
          valueLink: { text: "Album", url: "https://example.com" },
        },
      ]),
    ).toEqual([
      { label: "Referred By", type: "CustomFieldText", value: "" },
      {
        label: "Tank size",
        type: "CustomFieldNumeric",
        value: 1000,
        unit: "gal",
      },
      { label: "Gate code", type: "CustomFieldTrueFalse", value: false },
      {
        label: "Photos",
        type: "CustomFieldLink",
        value: { text: "Album", url: "https://example.com" },
      },
    ]);
  });

  test("leaves the column unchanged when the query didn't include them", () => {
    expect(customFieldsJson(undefined)).toBeUndefined();
  });
});

describe("quoteCreateUpdate fields", () => {
  test("reads approval dates from lastTransitioned and tax from taxDetails", async () => {
    await quoteCreateUpdate({
      ...mockQuote,
      lastTransitioned: {
        approvedAt: "2026-02-01T00:00:00Z",
        changesRequestedAt: null,
        convertedAt: "2026-02-02T00:00:00Z",
      },
      taxDetails: { totalTaxAmount: 7.5 },
    });

    const { create } = prismaMock.quote.upsert.mock.calls[0][0];
    expect(create.approvedAt).toEqual(new Date("2026-02-01T00:00:00Z"));
    expect(create.changesRequestedAt).toBeNull();
    expect(create.convertedAt).toEqual(new Date("2026-02-02T00:00:00Z"));
    expect(create.totalTaxAmount).toBe(7.5);
  });

  test("replaces the quote's line items", async () => {
    await quoteCreateUpdate({
      ...mockQuote,
      lineItems: {
        nodes: [
          {
            id: "qli-1",
            name: "Install toilet",
            quantity: 1,
            unitPrice: 450,
            totalPrice: 450,
            linkedProductOrService: { id: "pos-1" },
          },
        ],
      },
    });

    expect(prismaMock.lineItem.deleteMany).toHaveBeenCalledWith({
      where: { quoteId: "quote-1" },
    });
    const { data } = prismaMock.lineItem.createMany.mock.calls[0][0];
    expect(data).toEqual([
      expect.objectContaining({
        id: "qli-1",
        kind: "quote",
        quoteId: "quote-1",
        productOrServiceId: "pos-1",
        totalPrice: 450,
      }),
    ]);
  });
});

describe("jobCreateUpdate fields", () => {
  test("stores an unfinished job's missing completedAt as null, not the epoch", async () => {
    await jobCreateUpdate({ ...mockJob, completedAt: null });

    const { create } = prismaMock.job.upsert.mock.calls[0][0];
    expect(create.completedAt).toBeNull();
  });

  test("stores job costing and the linked quote", async () => {
    await jobCreateUpdate({
      ...mockJob,
      quote: { id: "quote-1" },
      jobCosting: { labourCost: 120, profitAmount: 300, totalRevenue: 500 },
    });

    const { create } = prismaMock.job.upsert.mock.calls[0][0];
    expect(create).toEqual(
      expect.objectContaining({
        quoteId: "quote-1",
        labourCost: 120,
        profitAmount: 300,
        totalRevenue: 500,
      }),
    );
  });
});

describe("user refresh", () => {
  beforeEach(() => {
    Jobber.getUserData.mockReset();
  });

  const timesheet = {
    id: "ts-1",
    finalDuration: 60,
    user: { id: "user-1" },
  };

  test("doesn't refetch a user synced recently", async () => {
    prismaMock.user.findUnique.mockResolvedValue({ syncedAt: new Date() });

    await timesheetCreateUpdate(timesheet);

    expect(Jobber.getUserData).not.toHaveBeenCalled();
  });

  test("refetches a user last synced more than a day ago", async () => {
    prismaMock.user.findUnique.mockResolvedValue({
      syncedAt: new Date(Date.now() - USER_REFRESH_MS - 1000),
    });
    Jobber.getUserData.mockResolvedValue({
      id: "user-1",
      createdAt: "2025-01-01T00:00:00Z",
      email: { raw: "tech@example.com" },
      isAccountAdmin: false,
      isAccountOwner: false,
      name: { first: "Pat", last: "Tech", full: "Pat Tech" },
      phone: { friendly: "(555) 555-5555" },
      status: "ACTIVATED",
    });

    await timesheetCreateUpdate(timesheet);

    expect(Jobber.getUserData).toHaveBeenCalledWith("user-1");
    const { create } = prismaMock.user.upsert.mock.calls[0][0];
    expect(create).toEqual(
      expect.objectContaining({ firstName: "Pat", syncedAt: expect.any(Date) }),
    );
  });
});

describe("visitCreateUpdate", () => {
  test("stores the visit with its job and assigned users", async () => {
    await visitCreateUpdate({
      id: "visit-1",
      job: { id: "job-1" },
      client: { id: "client-1" },
      startAt: "2026-03-01T14:00:00Z",
      completedAt: null,
      assignedUsers: { nodes: [{ id: "user-1" }, { id: "user-2" }] },
    });

    const { where, create } = prismaMock.visit.upsert.mock.calls[0][0];
    expect(where).toEqual({ id: "visit-1" });
    expect(create).toEqual(
      expect.objectContaining({
        id: "visit-1",
        jobId: "job-1",
        completedAt: null,
        startAt: new Date("2026-03-01T14:00:00Z"),
        assignedUserIds: ["user-1", "user-2"],
      }),
    );
  });
});

describe("expense upsert", () => {
  test("saves an expense Jobber returns without enteredBy", async () => {
    await expenseCreateUpdate({
      id: "expense-1",
      createdAt: "2020-01-10T14:21:49Z",
      date: "2020-01-10T05:00:00Z",
      updatedAt: "2020-01-10T14:21:49Z",
      title: "Gas",
      description: null,
      total: 50.02,
      enteredBy: null,
      paidBy: null,
      reimbursableTo: null,
      linkedJob: null,
    });

    const { create } = prismaMock.expense.upsert.mock.calls[0][0];
    expect(create).toEqual(
      expect.objectContaining({ id: "expense-1", enteredBy: null }),
    );
  });
});

const mockInvoice = {
  amounts: {
    depositAmount: 0,
    discountAmount: 0,
    invoiceBalance: 100,
    paymentsTotal: 0,
    subtotal: 100,
    total: 100,
  },
  client: mockClient,
  createdAt: "2026-01-04T00:00:00Z",
  id: "invoice-1",
  invoiceNumber: "7",
  invoiceStatus: "awaiting_payment",
  jobberWebUri: "https://jobber.example/invoice-1",
  jobs: { nodes: [{ id: "job-1" }] },
  salesperson: null,
  updatedAt: "2026-01-04T00:00:00Z",
};

describe("invoice job refresh", () => {
  beforeEach(() => {
    Jobber.getJobData.mockReset();
  });

  test("saves a linked job again even when it's already stored", async () => {
    Jobber.getJobData.mockResolvedValue({
      ...mockJob,
      jobStatus: "archived",
      uninvoicedTotal: 0,
    });

    await invoiceCreateUpdate(mockInvoice);

    expect(Jobber.getJobData).toHaveBeenCalledWith("job-1");
    const { update } = prismaMock.job.upsert.mock.calls[0][0];
    expect(update.jobStatus).toBe("archived");
    expect(prismaMock.jobsOnInvoices.create).toHaveBeenCalled();
  });

  test("doesn't link a job Jobber no longer has", async () => {
    Jobber.getJobData.mockResolvedValue(null);

    await invoiceCreateUpdate(mockInvoice);

    expect(prismaMock.job.upsert).not.toHaveBeenCalled();
    expect(prismaMock.jobsOnInvoices.create).not.toHaveBeenCalled();
  });

  test("saves the invoice's jobs again after deleting it", async () => {
    prismaMock.jobsOnInvoices.findMany.mockResolvedValue([
      { invoiceId: "invoice-1", jobId: "job-1" },
    ]);
    Jobber.getJobData.mockResolvedValue({
      ...mockJob,
      jobStatus: "requires_invoicing",
    });

    await invoiceDestroy("invoice-1");

    expect(prismaMock.invoice.deleteMany).toHaveBeenCalledWith({
      where: { id: "invoice-1" },
    });
    expect(Jobber.getJobData).toHaveBeenCalledWith("job-1");
    const { update } = prismaMock.job.upsert.mock.calls[0][0];
    expect(update.jobStatus).toBe("requires_invoicing");
  });
});

describe("paymentDestroy", () => {
  const gid = (value) => Buffer.from(value).toString("base64");

  beforeEach(() => {
    prismaMock.$queryRaw.mockReset();
  });

  test("deletes the stored payment matching the webhook's number", async () => {
    const stored = gid("gid://Jobber/CheckPaymentRecord/327736034");
    prismaMock.$queryRaw.mockResolvedValue([{ id: stored }]);

    await paymentDestroy(gid("gid://Jobber/PaymentRecord/327736034"));

    expect(prismaMock.$queryRaw.mock.calls[0]).toContain(
      "%PaymentRecord/327736034",
    );
    expect(prismaMock.payment.deleteMany).toHaveBeenCalledWith({
      where: { id: { in: [stored] } },
    });
  });

  test("does nothing when no payment has that number", async () => {
    prismaMock.$queryRaw.mockResolvedValue([]);

    await paymentDestroy(gid("gid://Jobber/PaymentRecord/1"));

    expect(prismaMock.payment.deleteMany).not.toHaveBeenCalled();
  });

  test("ignores an id without a payment number", async () => {
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});

    await paymentDestroy(gid("gid://Jobber/Invoice/1"));

    expect(prismaMock.$queryRaw).not.toHaveBeenCalled();
    expect(prismaMock.payment.deleteMany).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  test("catches a failed delete instead of rejecting", async () => {
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    prismaMock.$queryRaw.mockRejectedValue(new Error("DB down"));

    await expect(
      paymentDestroy(gid("gid://Jobber/PaymentRecord/1")),
    ).resolves.toBeUndefined();
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });
});
