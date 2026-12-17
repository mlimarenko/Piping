import { render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/shared/i18n";
import { ApiError } from "@/shared/api/client";
import { AllPermissions } from "@/test/permissions";
import { RepeatManagedLaunchDialog } from "./ManagedLaunchPreparation";
import { PLAYBOOK_TAB_ROUTES } from "./playbookNavigation";
import type * as Api from "./api";

const mock = vi.hoisted(() => ({ draft: vi.fn(), job: vi.fn(), project: vi.fn(), schema: vi.fn(), env: vi.fn() }));
vi.mock("./api", async original => ({
  ...await original<typeof Api>(),
  getRepeatManagedLaunchDraft: mock.draft,
  getJobTemplate: mock.job,
  getProject: mock.project,
  getJobTemplateVarsSchema: mock.schema,
  getExecutionEnvironment: mock.env,
}));

const nativeJob = {
  id: "job-native", enabled: true, name: "Native check", project_id: "project-1",
  playbook_paths: ["site.yml"], workdir: ".", execution_environment_id: "env-1",
  inventory: { kind: "native" as const, sources: ["inventory.ini"] },
  revision: { kind: "current" as const },
  options: { argv: [], env: {}, extra_vars: {}, secret_refs: {}, timeout_seconds: 60 },
};

const project = {
  id: "project-1", name: "Operations", source: { kind: "editable" as const },
  current_revision_id: "rev-1", created_at: "", updated_at: "",
};

function nativeDraft() {
  return {
    blocked_reason: "native_inventory", extra_vars: {}, omitted_targets: 0,
    project_id: null, source: null, targets: [],
  };
}

function show(nativeTemplateId?: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}><MemoryRouter><AllPermissions>
    <RepeatManagedLaunchDialog groupId="group-1" nativeTemplateId={nativeTemplateId}
      onClose={vi.fn()} returnFocus={() => null} />
  </AllPermissions></MemoryRouter></QueryClientProvider>);
}

beforeEach(() => {
  mock.draft.mockReset();
  mock.job.mockReset();
  mock.project.mockReset();
  mock.schema.mockReset();
  mock.env.mockReset();
  mock.draft.mockResolvedValue(nativeDraft());
  mock.job.mockResolvedValue(nativeJob);
  mock.project.mockResolvedValue(project);
  mock.schema.mockResolvedValue({ project_revision_id: "rev-1", source: { kind: "none" }, source_commit_oid: null });
  mock.env.mockResolvedValue({ id: "env-1", name: "Packaged Ansible", enabled: true } as never);
});

describe("native repeat preparation", () => {
  it("reopens the saved native confirmation instead of a managed source picker", async () => {
    show("job-native");
    expect(await screen.findByRole("heading", { name: i18n.t("playbooks.repeatLaunch.title") })).toBeInTheDocument();
    expect(await screen.findByText("Native check")).toBeInTheDocument();
    expect(await screen.findByText("Packaged Ansible")).toBeInTheDocument();
    expect(screen.getByText("inventory.ini")).toBeInTheDocument();
    expect(screen.queryByText(i18n.t("playbooks.managedLaunch.source"))).not.toBeInTheDocument();
  });

  it("offers a recovery route when the saved native job is unavailable", async () => {
    mock.job.mockRejectedValue(new ApiError({ status: 404, message: "gone" }));
    show("job-native");
    expect(await screen.findByText(i18n.t("playbooks.repeatLaunch.nativeRecovery"))).toBeInTheDocument();
    expect(await screen.findByText(i18n.t("playbooks.catalog.noLongerVisible"))).toBeInTheDocument();
    expect(screen.queryByText(i18n.t("playbooks.managedLaunch.source"))).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: i18n.t("navItems.jobTemplates") }))
      .toHaveAttribute("href", PLAYBOOK_TAB_ROUTES["job-templates"]);
  });

  it("does not guess a saved job when the caller has no native template anchor", async () => {
    show();
    expect(await screen.findByText(i18n.t("playbooks.repeatLaunch.nativeRecovery"))).toBeInTheDocument();
    expect(mock.job).not.toHaveBeenCalled();
    expect(screen.queryByText(i18n.t("playbooks.managedLaunch.source"))).not.toBeInTheDocument();
  });
});
