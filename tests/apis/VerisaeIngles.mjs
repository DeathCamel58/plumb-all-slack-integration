import { jest } from "@jest/globals";

const eventsOnMock = jest.fn();
jest.unstable_mockModule("../../util/events.js", () => ({
  default: { emit: jest.fn(), on: eventsOnMock },
}));

const contactMade = jest.fn();
jest.unstable_mockModule("../../util/APICoordinator.js", () => ({
  contactMade,
}));

const captureException = jest.fn();
jest.unstable_mockModule("@sentry/node", () => ({ captureException }));

await import("../../util/apis/VerisaeIngles.js");
const handler = eventsOnMock.mock.calls.find(
  ([n]) => n === "verisae-ingles",
)[1];

describe("VerisaeIngles", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, "error").mockImplementation(() => {});
  });

  test("reports an email that does not match the new work order layout", async () => {
    await handler({
      payload: {
        subject: "FW: Reassign WO 1, Ingles Site Name : 0496 - FOI",
        "body-html": "<html><body><table><tbody></tbody></table></body></html>",
      },
    });

    expect(contactMade).not.toHaveBeenCalled();
    expect(captureException).toHaveBeenCalledTimes(1);
  });
});
