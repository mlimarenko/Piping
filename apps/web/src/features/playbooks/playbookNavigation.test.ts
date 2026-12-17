import { describe, expect, it } from "vitest";
import { matchPath } from "react-router";
import { PLAYBOOK_TAB_ROUTES, isPlaybookSettingsTab, playbookRunGroupHref, playbooksTabFromPath } from "./playbookNavigation";
import { JOB_TEMPLATE_EDITOR_EDIT_PATH, jobTemplateEditorEditHref } from "./playbookEditorRoutes";
import { visibleNavigation } from "@/app/navigation";
import type { PermissionsValue } from "@/shared/auth/permissionsContext";

describe("automation navigation", () => {
  it("offers assignment settings to an assignment-only reader", () => {
    const permissions: PermissionsValue = { roles: [], userId: null, scopeKey: "test:playbook-assignment", hasRole: () => false, can: (action, resource) => action === "READ" && resource === "PLAYBOOK_ASSIGNMENT", canAny: () => false, isAdmin: false };
    expect(visibleNavigation(permissions).flatMap(section => section.items).some(item => item.path === PLAYBOOK_TAB_ROUTES.assignments)).toBe(true);
    expect(playbooksTabFromPath(PLAYBOOK_TAB_ROUTES.assignments)).toBe("assignments");
  });
  it("routes job edits and keeps run selection in the URL", () => {
    const edit = jobTemplateEditorEditHref("job-123");
    expect(matchPath(JOB_TEMPLATE_EDITOR_EDIT_PATH, edit)?.params.jobId).toBe("job-123");
    const run = new URL(playbookRunGroupHref("group-1"), "https://example.invalid");
    expect(playbooksTabFromPath(run.pathname)).toBe("runs");
    expect(run.searchParams.get("group")).toBe("group-1");
    expect(run.searchParams.has("name")).toBe(false);
    const selected = new URL(playbookRunGroupHref("group-1", "run-9"), "https://example.invalid");
    expect(selected.searchParams.get("group")).toBe("group-1");
    expect(selected.searchParams.get("run")).toBe("run-9");
  });
  it("groups direct project and job routes under settings", () => {
    expect(playbooksTabFromPath("/playbooks/projects")).toBe("projects");
    expect(playbooksTabFromPath("/playbooks/jobs")).toBe("job-templates");
    expect(isPlaybookSettingsTab("projects")).toBe(true);
    expect(isPlaybookSettingsTab("job-templates")).toBe(true);
    expect(isPlaybookSettingsTab("catalog")).toBe(false);
    expect(Object.values(PLAYBOOK_TAB_ROUTES)).not.toContain("/playbooks/settings/service-principals");
  });
});
