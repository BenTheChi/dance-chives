/**
 * @jest-environment jsdom
 */
import "@testing-library/jest-dom";
import { fireEvent, render, screen, within } from "@testing-library/react";
import type { TEventCard } from "@/types/event";
import { EventTableView } from "./EventTableView";

const mockPush = jest.fn();
const mockSession = jest.fn();
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: mockPush }) }));
jest.mock("next-auth/react", () => ({ useSession: () => mockSession() }));
jest.mock("@/lib/server_actions/contribution_actions", () => ({}));

const event = (over: Partial<TEventCard>): TEventCard => ({
  id: "e1",
  title: "Jam",
  date: "01/02/2026",
  city: "Vietnam",
  cityId: "unknown",
  countryCode: "VN",
  styles: ["Breaking"],
  ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
  mockSession.mockReturnValue({ data: { user: { id: "u1" } } });
});

it("lets a member add a city in place, without opening the event", () => {
  render(<EventTableView events={[event({})]} />);

  fireEvent.click(screen.getByRole("button", { name: "Add city" }));
  const dialog = screen.getByRole("dialog");
  expect(dialog).toHaveTextContent("Where was this event?");

  fireEvent.click(within(dialog).getByText("Where was this event?"));
  expect(mockPush).not.toHaveBeenCalled();
});

it("sends a visitor to sign in", () => {
  mockSession.mockReturnValue({ data: null });
  render(<EventTableView events={[event({})]} />);
  expect(screen.getByRole("link", { name: "Add city" })).toHaveAttribute(
    "href",
    "/login",
  );
});

it("shows the country whether or not the city is known", () => {
  render(
    <EventTableView
      events={[
        event({}),
        event({ id: "e2", city: "Osaka", cityId: "x", countryCode: "JP" }),
        event({ id: "e3", city: "", countryCode: undefined }),
      ]}
    />,
  );
  expect(screen.getByAltText("Vietnam")).toBeInTheDocument();
  expect(screen.getByAltText("Japan")).toBeInTheDocument();
  expect(screen.getAllByRole("img", { name: /Vietnam|Japan/ })).toHaveLength(2);
});

it("offers to add a country only while there is no city to take it from", () => {
  render(
    <EventTableView
      events={[
        event({ countryCode: undefined }),
        event({ id: "e2", city: "Online", cityId: "online", countryCode: undefined }),
      ]}
    />,
  );
  expect(screen.getAllByRole("button", { name: "Add country" })).toHaveLength(1);
});
