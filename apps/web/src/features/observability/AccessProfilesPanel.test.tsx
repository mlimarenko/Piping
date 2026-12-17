import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/shared/i18n";
import { PermissionsContext, type PermissionsValue } from "@/shared/auth/permissionsContext";
import { AllPermissions } from "@/test/permissions";
import AccessProfilesPanel from "./AccessProfilesPanel";
import type * as ObsApi from "./api";

const mocks = vi.hoisted(() => ({
  listAccessProfiles: vi.fn(),
  createAccessProfile: vi.fn(),
  updateAccessProfile: vi.fn(),
  deleteAccessProfile: vi.fn(),
  previewAccessProfile: vi.fn(),
}));

vi.mock("./api", async (importOriginal) => {
  const actual = await importOriginal<typeof ObsApi>();
  return {
    ...actual,
    listAccessProfiles: mocks.listAccessProfiles,
    createAccessProfile: mocks.createAccessProfile,
    updateAccessProfile: mocks.updateAccessProfile,
    deleteAccessProfile: mocks.deleteAccessProfile,
    previewAccessProfile: mocks.previewAccessProfile,
  };
});

function mount(permissions?: PermissionsValue) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      {permissions ? <PermissionsContext.Provider value={permissions}><AccessProfilesPanel /></PermissionsContext.Provider>
        : <AllPermissions><AccessProfilesPanel /></AllPermissions>}
    </QueryClientProvider>,
  );
}

async function choose(label: string, value: string) {
  const trigger = screen.getByRole("combobox", { name: new RegExp(`^${label}\\b`) });
  trigger.focus();
  fireEvent.keyDown(trigger, { key: "ArrowDown" });
  const option = await screen.findByRole("option", { name: value });
  fireEvent.keyDown(option, { key: "Enter" });
  await waitFor(() => expect(trigger).toHaveFocus());
}

beforeEach(async () => {
  vi.clearAllMocks();
  await i18n.changeLanguage("en");
  mocks.listAccessProfiles.mockResolvedValue([]);
  mocks.previewAccessProfile.mockResolvedValue({
    resolved_target: "web-01.nodes.piping.space:9440",
    resolved_path: "/node/metrics",
    resolved_url: "https://web-01.nodes.piping.space:9440/node/metrics",
    collector_scrape_config: "scrape_configs:\n  - job_name: piping-mtls-gateway\n    scheme: https",
  });
  mocks.createAccessProfile.mockResolvedValue({
    id: "ap-1",
    name: "mTLS Gateway",
    slug: "mtls-gateway",
    description: "",
    mode: "mtls_gateway",
    target_source: "host_name",
    scheme: "https",
    port: 9440,
    metrics_path_template: "/{job}/metrics",
    labels: {},
    tls_ca_file: null,
    tls_cert_file: null,
    tls_key_file: null,
    tls_server_name: null,
    tls_insecure_skip_verify: false,
    enabled: true,
    created_at: "2026-11-22T00:00:00Z",
    updated_at: "2026-11-22T00:00:00Z",
  });
});

describe("AccessProfilesPanel (PIP-258)", () => {
  it("previews and creates an mTLS gateway access profile and blocks incompatible combinations", async () => {
    mount();

    fireEvent.change(screen.getByLabelText("Access profile name"), {
      target: { value: "mTLS Gateway" },
    });
    fireEvent.change(screen.getByLabelText("Access profile slug"), {
      target: { value: "mtls-gateway" },
    });
    await choose("Transport mode", "mtls_gateway");

    await choose("Target source", "primary_ip");
    expect(screen.getByTestId("access-profile-error")).toHaveTextContent(
      "mTLS gateway mode requires target source host_name or fqdn.",
    );
    expect(screen.getByTestId("access-profile-save-btn")).toBeDisabled();

    await choose("Target source", "host_name");
    await choose("Scheme", "http");
    expect(screen.getByTestId("access-profile-error")).toHaveTextContent(
      "mTLS gateway mode requires scheme https.",
    );
    expect(screen.getByTestId("access-profile-save-btn")).toBeDisabled();
    await choose("Scheme", "https");
    fireEvent.click(screen.getByTestId("access-profile-preview-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("access-profile-preview-output")).toHaveTextContent(
        "https://web-01.nodes.piping.space:9440/node/metrics",
      );
    });

    fireEvent.click(screen.getByTestId("access-profile-save-btn"));
    await waitFor(() => {
      expect(mocks.createAccessProfile).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "mTLS Gateway",
          slug: "mtls-gateway",
          mode: "mtls_gateway",
          target_source: "host_name",
          scheme: "https",
        }),
      );
    });
  });

  it("does not expose access profile editing without the update capability", async () => {
    mount({
      roles: ["viewer"], isAdmin: false, userId: "reader", scopeKey: "test:reader",
      can: (action, resource) => action === "READ" && resource === "MONITORING",
      canAny: () => false, hasRole: role => role === "viewer",
    });
    await waitFor(() => expect(mocks.listAccessProfiles).toHaveBeenCalledOnce());
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
    expect(screen.queryByTestId("access-profile-save-btn")).not.toBeInTheDocument();
    expect(mocks.createAccessProfile).not.toHaveBeenCalled();
  });
});
