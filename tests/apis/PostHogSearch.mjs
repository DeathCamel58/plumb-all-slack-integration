import { beforeEach, describe, expect, jest, test } from "@jest/globals";

const fetchMock = jest.fn();

jest.unstable_mockModule("node-fetch", () => ({ default: fetchMock }));
jest.unstable_mockModule("@sentry/node", () => ({
  captureException: jest.fn(),
}));
jest.unstable_mockModule("../../util/events.js", () => ({
  default: { emit: jest.fn(), on: jest.fn() },
}));
jest.unstable_mockModule("../../util/apis/GoogleMaps.js", () => ({
  searchPlace: jest.fn(),
}));
jest.unstable_mockModule("../../util/apis/CallRail.js", () => ({
  getCallDetails: jest.fn(),
}));

process.env.POSTHOG_PROJECT_ID = "123";
const { individualSearch } = await import("../../util/apis/PostHog.js");

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockResolvedValue({
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ results: [] }),
  });
});

const requestedUrl = () => new URL(fetchMock.mock.calls[0][0]);

describe("individualSearch", () => {
  test("a phone number's plus sign reaches PostHog as a plus sign", async () => {
    await individualSearch("+14045550123", "distinct_id");

    expect(requestedUrl().searchParams.get("distinct_id")).toBe("+14045550123");
    expect(fetchMock.mock.calls[0][0]).toContain("distinct_id=%2B14045550123");
  });

  test("characters that end or split a query string are kept in the value", async () => {
    await individualSearch("a&b=c#d e", "distinct_id");

    const url = requestedUrl();
    expect(url.searchParams.get("distinct_id")).toBe("a&b=c#d e");
    expect([...url.searchParams.keys()]).toEqual(["distinct_id"]);
  });

  test("a numeric id is searched as its text", async () => {
    await individualSearch(12345, "distinct_id");

    expect(requestedUrl().searchParams.get("distinct_id")).toBe("12345");
  });

  test("a property filter is still sent as JSON", async () => {
    const filter = [
      {
        key: "$initial_gclid",
        value: "abc+/=",
        operator: "exact",
        type: "person",
      },
    ];

    await individualSearch(filter, null);

    const url = requestedUrl();
    expect(JSON.parse(url.searchParams.get("properties"))).toEqual(filter);
  });
});
