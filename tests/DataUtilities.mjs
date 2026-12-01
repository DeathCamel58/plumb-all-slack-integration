import assert from "assert";
import * as DataUtilities from "../util/DataUtilities.js";
import { describe, it, expect } from "@jest/globals";

// We can group similar tests inside a `describe` block
describe("Data Utilities", () => {
  // Test Phone Number Cleanup
  describe("Phone Number Cleanup", () => {
    it("Normalize Phone Number (spaces)", () => {
      let normalized = DataUtilities.normalizePhoneNumber(
        "2 3 4 5 6 7 8 9 0 1",
      );
      assert.equal(normalized, "(234) 567-8901");
    });
    it("Normalize Phone Number (leading and trailing spaces)", () => {
      let normalized = DataUtilities.normalizePhoneNumber(" 2345678901 ");
      assert.equal(normalized, "(234) 567-8901");
    });
    it("Normalize Phone Number (hyphens)", () => {
      let normalized = DataUtilities.normalizePhoneNumber("234-567-8901");
      assert.equal(normalized, "(234) 567-8901");
    });
    it("Normalize Phone Number (+1 prefix)", () => {
      let normalized = DataUtilities.normalizePhoneNumber("+1 123-456-7890");
      assert.equal(normalized, "(123) 456-7890");
    });
    it("Normalize Phone Number (extension)", () => {
      let normalized = DataUtilities.normalizePhoneNumber("234-567-8901 7102");
      assert.equal(normalized, "(234) 567-8901 x7102");
    });
    it("Normalize Phone Number (bad number)", () => {
      let normalized = DataUtilities.normalizePhoneNumber("TEST STRING");
      assert.equal(normalized, null);
    });
  });
  // Test toE164
  describe("toE164", () => {
    it("10-digit number gets +1 prefix", () => {
      assert.equal(DataUtilities.toE164("2345678901"), "+12345678901");
    });
    it("Formatted US number with dashes", () => {
      assert.equal(DataUtilities.toE164("234-567-8901"), "+12345678901");
    });
    it("Formatted US number with parens", () => {
      assert.equal(DataUtilities.toE164("(234) 567-8901"), "+12345678901");
    });
    it("11-digit number starting with 1", () => {
      assert.equal(DataUtilities.toE164("12345678901"), "+12345678901");
    });
    it("Already E.164 formatted number passes through", () => {
      assert.equal(DataUtilities.toE164("+12345678901"), "+12345678901");
    });
    it("Null input returns null", () => {
      assert.equal(DataUtilities.toE164(null), null);
    });
    it("Empty string returns null", () => {
      assert.equal(DataUtilities.toE164(""), null);
    });
    it("Invalid short number returns null", () => {
      assert.equal(DataUtilities.toE164("12345"), null);
    });
    it("Number with 'x' extension strips the extension", () => {
      assert.equal(DataUtilities.toE164("(941) 260-3400 x242"), "+19412603400");
    });
    it("Number with 'ext' extension strips the extension", () => {
      assert.equal(
        DataUtilities.toE164("234-567-8901 ext. 12"),
        "+12345678901",
      );
    });
    it("Number with no-space extension strips the extension", () => {
      assert.equal(DataUtilities.toE164("2345678901x99"), "+12345678901");
    });
  });

  // Test Interleave
  describe("Interleaving", () => {
    it("Add null between", () => {
      let array = ["This", "is", "a", "test"];
      let newArray = DataUtilities.interleave(array, null);
      expect(newArray).toEqual(["This", null, "is", null, "a", null, "test"]);
    });
    it("Add string between", () => {
      let array = ["This", "is", "a", "test"];
      let newArray = DataUtilities.interleave(array, "TEST");
      expect(newArray).toEqual([
        "This",
        "TEST",
        "is",
        "TEST",
        "a",
        "TEST",
        "test",
      ]);
    });
    it("Add dictionary between", () => {
      let array = ["This", "is", "a", "test"];
      let dict = { value: "test" };
      let newArray = DataUtilities.interleave(array, dict);
      expect(newArray).toEqual([
        "This",
        { value: "test" },
        "is",
        { value: "test" },
        "a",
        { value: "test" },
        "test",
      ]);
    });
  });
});

describe("isSenderOnDomain", () => {
  it.each([
    "dispatch@plumb-all.com",
    "Dispatch <dispatch@plumb-all.com>",
    '"Plumb-All, Inc." <Dispatch@Plumb-All.com>',
    "bounce@mg.plumb-all.com",
    "  dispatch@plumb-all.com  ",
  ])("accepts %s", (sender) => {
    expect(DataUtilities.isSenderOnDomain(sender, "plumb-all.com")).toBe(true);
  });

  it.each([
    "x@plumb-all.com.evil.test",
    "plumb-all.com@evil.test",
    "x@evil-plumb-all.com",
    "Plumb-All plumb-all.com <x@evil.test>",
    "plumb-all.com",
    "@plumb-all.com",
    "",
    undefined,
    null,
    42,
  ])("rejects %s", (sender) => {
    expect(DataUtilities.isSenderOnDomain(sender, "plumb-all.com")).toBe(false);
  });
});
