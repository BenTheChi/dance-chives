import type { TEventCard } from "@/types/event";
import { sortEvents } from "./event-sort";

const events = [
  { id: "vn", city: "Vietnam", cityId: "unknown", countryCode: "VN" },
  { id: "none", city: "", countryCode: undefined },
  { id: "osaka", city: "Osaka", cityId: "x", countryCode: "JP" },
  { id: "zurich", city: "Zurich", cityId: "y", countryCode: "CH" },
] as TEventCard[];
const order = (field: "city" | "country", direction: "asc" | "desc") =>
  sortEvents(events, { field, direction }).map((e) => e.id);

it("sorts by country name, unknown last either way", () => {
  expect(order("country", "asc")).toEqual(["osaka", "zurich", "vn", "none"]);
  expect(order("country", "desc")).toEqual(["vn", "zurich", "osaka", "none"]);
});

it("does not file a country-only event among the cities", () => {
  expect(order("city", "asc")).toEqual(["osaka", "zurich", "vn", "none"]);
  expect(order("city", "desc")).toEqual(["zurich", "osaka", "vn", "none"]);
});
