import { TEventCard } from "@/types/event";
import { getCountryName } from "@/lib/utils/countries";
import { hasCityGap } from "@/lib/utils/event-gaps";

/** Fields the events list can be ordered by. Order here drives the picker. */
export const EVENT_SORT_FIELDS = [
  "date",
  "title",
  "city",
  "country",
  "videoCount",
  "sectionCount",
  "eventType",
] as const;

export type EventSortField = (typeof EVENT_SORT_FIELDS)[number];
export type EventSortDirection = "asc" | "desc";

export interface EventSortState {
  field: EventSortField;
  direction: EventSortDirection;
}

/**
 * Date descending is the server's own ordering — "soonest first" for future
 * events, "most recent first" for past ones. Both read as closest-to-today,
 * so this is the neutral default for either list.
 */
export const DEFAULT_EVENT_SORT: EventSortState = {
  field: "date",
  direction: "desc",
};

/**
 * Direction a column starts at when first selected. Text columns open A–Z;
 * dates open at the server's existing newest-first order.
 */
export function defaultDirectionFor(
  field: EventSortField
): EventSortDirection {
  // Counts open largest-first: "which events have the most footage" is the
  // question worth asking of them, and it matches the date column's habit of
  // opening on the most interesting end rather than alphabetically.
  if (field === "date" || field === "videoCount" || field === "sectionCount") {
    return "desc";
  }
  return "asc";
}

const FIELD_LABELS: Record<EventSortField, string> = {
  date: "Date",
  title: "Title",
  eventType: "Type",
  city: "City",
  country: "Country",
  videoCount: "Videos",
  sectionCount: "Sections",
};

export function sortFieldLabel(field: EventSortField): string {
  return FIELD_LABELS[field];
}

/**
 * Direction labels are field-specific: "Newer first" means nothing for a
 * title, and "A–Z" means nothing for a date.
 */
const DIRECTION_LABELS: Record<
  EventSortField,
  Record<EventSortDirection, string>
> = {
  date: { desc: "Newer first", asc: "Older first" },
  title: { asc: "A–Z", desc: "Z–A" },
  eventType: { asc: "A–Z", desc: "Z–A" },
  city: { asc: "A–Z", desc: "Z–A" },
  country: { asc: "A–Z", desc: "Z–A" },
  videoCount: { desc: "Most first", asc: "Fewest first" },
  sectionCount: { desc: "Most first", asc: "Fewest first" },
};

export function directionLabelsFor(
  field: EventSortField
): Record<EventSortDirection, string> {
  return DIRECTION_LABELS[field];
}

/**
 * Sorts a list that is already in the server's closest-to-today order.
 *
 * Date is therefore a pass-through (or a straight reverse), and the other
 * fields fall back to that incoming order to break ties, which keeps events
 * sharing a title/type/city in chronological order.
 */
export function sortEvents(
  events: TEventCard[],
  sort: EventSortState
): TEventCard[] {
  if (sort.field === "date") {
    return sort.direction === "desc" ? events : [...events].reverse();
  }

  // Counts are numbers, not text: comparing them through the collator would
  // order 100 before 20. Handled before the text path rather than inside it.
  if (sort.field === "videoCount" || sort.field === "sectionCount") {
    const multiplier = sort.direction === "asc" ? 1 : -1;
    const countFor = (event: TEventCard): number =>
      (sort.field === "videoCount" ? event.videoCount : event.sectionCount) ?? 0;

    return [...events]
      .map((event, index) => ({ event, index }))
      .sort((a, b) => {
        const difference = countFor(a.event) - countFor(b.event);
        if (difference !== 0) return difference * multiplier;
        return a.index - b.index;
      })
      .map(({ event }) => event);
  }

  const collator = new Intl.Collator(undefined, {
    sensitivity: "base",
    numeric: true,
  });

  const valueFor = (event: TEventCard): string => {
    switch (sort.field) {
      case "title":
        return event.title || "";
      case "eventType":
        return event.eventType || "";
      case "city":
        // A country-only event carries its country's name in `city`.
        return hasCityGap(event.cityId, event.city) ? "" : event.city;
      case "country":
        return getCountryName(event.countryCode);
      default:
        return "";
    }
  };

  const multiplier = sort.direction === "asc" ? 1 : -1;

  return [...events]
    .map((event, index) => ({ event, index }))
    .sort((a, b) => {
      const valueA = valueFor(a.event);
      const valueB = valueFor(b.event);

      // Blanks sort last in both directions rather than clumping at whichever
      // end the collator happens to place the empty string.
      if (!valueA && !valueB) return a.index - b.index;
      if (!valueA) return 1;
      if (!valueB) return -1;

      const comparison = collator.compare(valueA, valueB);
      if (comparison !== 0) return comparison * multiplier;

      return a.index - b.index;
    })
    .map(({ event }) => event);
}
