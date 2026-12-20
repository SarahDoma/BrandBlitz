import "@testing-library/jest-dom/vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DigestSettings } from "./DigestSettings";

const { apiGetMock, apiPutMock } = vi.hoisted(() => ({
  apiGetMock: vi.fn(),
  apiPutMock: vi.fn(),
}));

vi.mock("@/lib/api", () => ({
  createApiClient: () => ({
    get: apiGetMock,
    put: apiPutMock,
  }),
}));

const brandId = "b1111111-1111-1111-1111-111111111111";

describe("DigestSettings (#1479)", () => {
  beforeEach(() => {
    apiGetMock.mockReset();
    apiPutMock.mockReset();
  });

  it("loads current preferences from the API", async () => {
    apiGetMock.mockResolvedValue({
      data: { preferences: { enabled: true, frequency: "daily" } },
    });

    render(<DigestSettings brandId={brandId} apiToken="token" />);

    await waitFor(() => {
      expect(apiGetMock).toHaveBeenCalledWith(`/brands/${brandId}/digest-preferences`);
    });
    expect(screen.getByLabelText("Enable email digest")).toBeChecked();
    expect(screen.getByLabelText("Frequency")).toHaveValue("daily");
  });

  it("saves preferences through the PUT endpoint", async () => {
    apiGetMock.mockResolvedValue({
      data: { preferences: { enabled: false, frequency: "weekly" } },
    });
    apiPutMock.mockResolvedValue({
      data: { preferences: { enabled: true, frequency: "weekly" } },
    });

    render(<DigestSettings brandId={brandId} apiToken="token" />);

    await waitFor(() => {
      expect(screen.getByLabelText("Enable email digest")).toBeInTheDocument();
    });

    await userEvent.click(screen.getByLabelText("Enable email digest"));
    await userEvent.click(screen.getByRole("button", { name: "Save Preferences" }));

    await waitFor(() => {
      expect(apiPutMock).toHaveBeenCalledWith(`/brands/${brandId}/digest-preferences`, {
        enabled: true,
        frequency: "weekly",
      });
    });
    expect(screen.getByText(/Preferences saved successfully/i)).toBeInTheDocument();
  });

  it("shows an error when loading fails", async () => {
    apiGetMock.mockRejectedValue(new Error("boom"));

    render(<DigestSettings brandId={brandId} apiToken="token" />);

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent("Couldn't load digest preferences.");
    });
  });

  it("shows an error when saving fails", async () => {
    apiGetMock.mockResolvedValue({
      data: { preferences: { enabled: false, frequency: "weekly" } },
    });
    apiPutMock.mockRejectedValue(new Error("boom"));

    render(<DigestSettings brandId={brandId} apiToken="token" />);

    await waitFor(() => {
      expect(screen.getByLabelText("Enable email digest")).toBeInTheDocument();
    });
    await userEvent.click(screen.getByRole("button", { name: "Save Preferences" }));

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(
        "Couldn't save digest preferences. Please try again."
      );
    });
  });
});
