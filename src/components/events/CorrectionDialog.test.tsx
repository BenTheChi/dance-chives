/**
 * @jest-environment jsdom
 */
import "@testing-library/jest-dom";
import { render, screen } from "@testing-library/react";
import { CorrectionDialog } from "./CorrectionDialog";

jest.mock("@/lib/server_actions/contribution_actions", () => ({
  applyCityCorrection: jest.fn(),
  applyDateCorrection: jest.fn(),
  applyStyleCorrection: jest.fn(),
}));

describe("CorrectionDialog", () => {
  it.each([
    ["city", "Where was this event?"],
    ["country", "Which country was this event in?"],
    ["date", "When was this event?"],
    ["styles", "Which styles were danced?"],
  ] as const)("opens the %s correction", (kind, title) => {
    render(<CorrectionDialog eventId="e1" kind={kind} onClose={jest.fn()} />);

    expect(screen.getByText(title)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save" })).toBeInTheDocument();
  });
});
