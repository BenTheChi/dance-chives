import { currentTimezoneName, TIMEZONE_ALIASES } from "./timezone-aliases";

describe("currentTimezoneName", () => {
  it("replaces the old names that broke publishing in September", () => {
    expect(currentTimezoneName("Asia/Saigon")).toBe("Asia/Ho_Chi_Minh");
    expect(currentTimezoneName("Asia/Calcutta")).toBe("Asia/Kolkata");
    expect(currentTimezoneName("Europe/Kiev")).toBe("Europe/Kyiv");
    expect(currentTimezoneName("America/Buenos_Aires")).toBe(
      "America/Argentina/Buenos_Aires"
    );
    expect(currentTimezoneName("Asia/Katmandu")).toBe("Asia/Kathmandu");
  });

  it("leaves current names alone", () => {
    expect(currentTimezoneName("America/Los_Angeles")).toBe("America/Los_Angeles");
    expect(currentTimezoneName("UTC")).toBe("UTC");
  });

  it("never maps to a name that is itself old", () => {
    for (const target of Object.values(TIMEZONE_ALIASES)) {
      expect(TIMEZONE_ALIASES[target]).toBeUndefined();
    }
  });
});
