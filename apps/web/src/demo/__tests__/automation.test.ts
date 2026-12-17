import { setupServer } from "msw/node";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { handlers } from "../handlers";
import { SYNTHETIC_RUN_GROUP_ID } from "../native-run-fixture";

const server = setupServer(...handlers);
const url = (path: string) => `${window.location.origin}/api/v1/playbooks/${path}`;
beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
afterAll(() => server.close());

describe("synthetic automation demo", () => {
  it("replays only the requested dispatch and distinguishes an empty journal from a missing owner", async () => {
    const path = `run-groups/${SYNTHETIC_RUN_GROUP_ID}`;
    const group = await (await fetch(url(path))).json();
    const first = await (await fetch(url(`${path}/console?limit=1`))).json();
    expect(first).toMatchObject({ dispatch_id: group.run_group.dispatch_id, next_sequence: 1, complete: false });
    expect(first.chunks).toHaveLength(1);
    const next = await (await fetch(url(`${path}/console?from_sequence=1&dispatch_id=${first.dispatch_id}`))).json();
    expect(next.chunks[0].sequence).toBe(1);
    expect(next.complete).toBe(true);
    expect((await fetch(url(`${path}/console?dispatch_id=${crypto.randomUUID()}`))).status).toBe(409);
    for (const resource of [`${path}/events`, `runs/${group.runs[0].id}/events`, `runs/${group.runs[0].id}/artifacts`]) {
      expect(await (await fetch(url(`${resource}?limit=10&offset=2`))).json()).toEqual({ items: [], total: 0, limit: 10, offset: 2 });
    }
    for (const resource of ["run-groups/missing/console", "run-groups/missing/events", "runs/missing/events", "runs/missing/artifacts"]) {
      expect((await fetch(url(resource))).status).toBe(404);
    }
  });

  it("lets the demo user browse project revisions and launch either inventory kind", async () => {
    const me = await (await fetch(`${window.location.origin}/api/v1/auth/me`)).json();
    for (const action of ["READ", "CREATE"]) {
      expect(me.capabilities).toContainEqual({ action, resource_type: "PLAYBOOK_PROJECT_REVISION" });
    }
    for (const action of ["EXECUTE_NATIVE", "DELEGATE_CREDENTIALS"]) {
      expect(me.capabilities).toContainEqual({ action, resource_type: "PLAYBOOK_JOB_TEMPLATE" });
    }
    const projects = await (await fetch(url("projects"))).json();
    const project = projects.items[0];
    const revision = await fetch(url(`projects/${project.id}/revisions/${project.current_revision_id}`));
    expect(revision.status).toBe(200);
    expect((await revision.json()).entries.some((entry: { path: string }) => entry.path === "site.yml")).toBe(true);
  });

  it("browses and saves immutable project revisions, preserving bytes, modes and links", async () => {
    const projects = await (await fetch(url("projects"))).json();
    const jobs = await (await fetch(url("job-templates"))).json();
    const project = projects.items[0];
    expect(project.name).toContain("Synthetic");
    expect(jobs.items[0].project_id).toBe(project.id);
    const revisionUrl = url(`projects/${project.id}/revisions`);
    const original = await (await fetch(`${revisionUrl}/${project.current_revision_id}`)).json();
    expect(original.entries[0].path).toBe("site.yml");
    const entries = [
      { path: "bin/check", content: { kind: "file", bytes: [0, 255, 10], executable: true } },
      { path: "link", content: { kind: "symlink", target: "bin/check" } },
    ];
    const save = (base_revision_id: string, changes: unknown[]) => fetch(revisionUrl, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ base_revision_id, changes }) });
    const response = await save(original.revision_id, entries.map(entry => ({ operation: "put", entry })));
    expect(response.status).toBe(201);
    const revision = await response.json();
    expect(revision.entries.slice(-2)).toEqual(entries);
    expect((await (await fetch(`${revisionUrl}/${original.revision_id}`)).json()).entries).toEqual(original.entries);
    expect((await save(original.revision_id, [])).status).toBe(409);
    expect((await save(revision.revision_id, [{ operation: "put", entry: { path: "../bad", content: { kind: "file", bytes: [256], executable: false } } }])).status).toBe(400);
    expect((await fetch(url(`projects/missing/revisions/${revision.revision_id}`))).status).toBe(404);
  });

  it("creates projects, simulates Git sync and forks immutable data", async () => {
    const send = (path: string, body: unknown) => fetch(url(path), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const editable = await (await send("projects", { name: "Editable", source: { kind: "editable" } })).json();
    expect(editable.current_revision_id).toBeTruthy();
    expect((await (await fetch(url(`projects/${editable.id}/revisions/${editable.current_revision_id}`))).json()).entries).toEqual([]);
    const git = await (await send("projects", { name: "Synthetic Git", source: { kind: "git", url: "https://example.invalid/repo", reference: "main", auth: { kind: "anonymous" } } })).json();
    expect(git.description).toContain("no Git repository is contacted");
    expect(git.current_revision_id).toBeNull();
    const sync = () => send(`projects/${git.id}/sync`, { execution_environment_id: "00000000-0000-4000-8000-000000000205", base_revision_id: null });
    const revision = await (await sync()).json();
    expect(new TextDecoder().decode(new Uint8Array(revision.entries[0].content.bytes))).toContain("no Git repository was contacted");
    expect((await sync()).status).toBe(409);
    const fork = await (await send(`projects/${git.id}/fork`, { name: "Fork", revision_id: revision.revision_id })).json();
    expect(fork.description).toContain("Synthetic demo");
    expect(fork.source.kind).toBe("editable");
    expect((await (await fetch(url(`projects/${fork.id}/revisions/${fork.current_revision_id}`))).json()).entries).toEqual(revision.entries);
  });

  it("supports job, schedule and assignment CRUD and validates managed launch selection", async () => {
    const request = (path: string, method = "GET", body?: unknown) => fetch(url(path), { method, ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }) });
    const projectId = "00000000-0000-4000-8000-000000000196";
    const setId = "00000000-0000-4000-8000-000000000201";
    const targetId = "00000000-0000-4000-8001-000000000001";
    const hostResponse = await fetch(`${window.location.origin}/api/v1/connections/targets/${targetId}`);
    expect(hostResponse.status).toBe(200);
    expect((await hostResponse.json()).name).toBe("web-prod-01");
    const preview = await (await request(`target-sets/${setId}/preview`)).json();
    expect(preview.items.map((item: { target_id: string }) => item.target_id)).toContain(targetId);
    const template = { name: "Synthetic managed job", project_id: projectId, execution_environment_id: "00000000-0000-4000-8000-000000000205", workdir: ".", playbook_paths: ["site.yml"], revision: { kind: "current" }, inventory: { kind: "managed", target_set_id: setId }, options: { argv: [], env: {}, extra_vars: {}, secret_refs: {}, timeout_seconds: 60 } };
    const created = await request("job-templates", "POST", template);
    expect(created.status).toBe(201);
    const job = await created.json();
    expect((await (await request(`job-templates/${job.id}`, "PATCH", { name: "Updated synthetic job" })).json()).name).toBe("Updated synthetic job");
    const before = await (await request("run-groups")).json();
    for (const target_ids of [[], [targetId, targetId], ["00000000-0000-4000-8001-000000000002"], [targetId, "00000000-0000-4000-8001-000000000002"]]) expect((await request(`job-templates/${job.id}/launch`, "POST", { target_ids })).status).toBe(400);
    expect((await (await request("run-groups")).json()).total).toBe(before.total);
    const launchResponse = await request(`job-templates/${job.id}/launch`, "POST", { target_ids: [targetId] });
    expect(launchResponse.status).toBe(201);
    const launch = await launchResponse.json();
    expect(launch.run_group.metadata.synthetic).toBe(true);
    expect(launch.run_group.launch_spec.targets.map((target: { target_id: string }) => target.target_id)).toEqual([targetId]);
    expect(launch.runs[0].metadata.notice).toContain("No execution");
    const output = await (await request(`run-groups/${launch.run_group.id}/console`)).json();
    expect(output).toMatchObject({ dispatch_id: launch.run_group.dispatch_id, chunks: [], next_sequence: 0, complete: true });
    const assignmentResponse = await request("assignments", "POST", { job_template_id: job.id, target_set_id: setId, scope_kind: "connection_target", scope_id: targetId });
    expect(assignmentResponse.status).toBe(201);
    const assignment = await assignmentResponse.json();
    expect((await (await request(`targets/${targetId}/assignments`)).json()).items[0].job_template.id).toBe(job.id);
    expect((await (await request(`assignments/${assignment.id}`, "PATCH", { visible: false })).json()).visible).toBe(false);
    const schedule = await (await request("schedules", "POST", { name: "Synthetic schedule", template_id: job.id, cron_expression: "0 9 * * 1", targets: { kind: "fixed", targets: [] } })).json();
    expect(schedule.targets.kind).toBe("fixed");
    expect((await (await request(`schedules/${schedule.id}`, "PATCH", { enabled: false })).json()).enabled).toBe(false);
    for (const path of [`assignments/${assignment.id}`, `schedules/${schedule.id}`, `job-templates/${job.id}`]) {
      expect((await request(path, "DELETE")).status).toBe(204);
      expect((await request(path)).status).toBe(404);
    }
    expect((await request("unknown/action", "POST", {})).status).toBe(501);
    expect((await request("schedules/anything/occurrences")).status).toBe(501);
    expect((await request("job-templates/00000000-0000-4000-8000-000000000197/launch", "POST", { target_ids: [targetId] })).status).toBe(400);
    expect((await request("target-sets", "POST", { name: "Dynamic", mode: "dynamic", selector: {} })).status).toBe(501);
  });

  it("previews a managed selection without queueing and confirms only the reviewed proof", async () => {
    const request = (path: string, method = "GET", body?: unknown) => fetch(url(path), { method, ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }) });
    const projectId = "00000000-0000-4000-8000-000000000196";
    const environmentId = "00000000-0000-4000-8000-000000000205";
    const templateId = "00000000-0000-4000-8000-000000000220";
    const memberId = "00000000-0000-4000-8001-000000000001";
    const outsiderId = "00000000-0000-4000-8001-000000000003";
    const revisionId = (await (await request(`projects/${projectId}`)).json()).current_revision_id as string;
    const card = (await (await request("catalog?source=own")).json()).items.find((item: { id: string }) => item.id === templateId);
    expect(card).toMatchObject({ name: "Synthetic managed check", configuration: { status: "configured" } });

    const launch = { source: { kind: "template", template_id: templateId, revision_id: revisionId }, target_ids: [memberId] };
    const groups = async () => (await (await request("run-groups")).json()).total as number;
    const before = await groups();
    const previewResponse = await request("managed-launches/preview", "POST", launch);
    expect(previewResponse.status).toBe(200);
    const preview = await previewResponse.json();
    expect(preview).toMatchObject({ revision_id: revisionId, execution_environment_id: environmentId, image_digest: "synthetic-demo", playbook_paths: ["site.yml"] });
    expect(preview.targets.map((target: { target_id: string }) => target.target_id)).toEqual([memberId]);
    expect(preview.launch_digest).toBeTruthy();
    expect(await groups()).toBe(before);

    expect((await request("managed-launches/preview", "POST", { ...launch, target_ids: [memberId, outsiderId] })).status).toBe(400);
    expect((await request("managed-launches/preview", "POST", { ...launch, target_ids: [memberId, memberId] })).status).toBe(400);
    expect((await request("managed-launches/preview", "POST", { ...launch, source: { ...launch.source, revision_id: "00000000-0000-4000-8000-000000000217" } })).status).toBe(409);
    expect((await request("managed-launches", "POST", { launch, expected_launch_digest: "synthetic-launch:stale" })).status).toBe(409);
    expect(await groups()).toBe(before);

    const confirmed = await request("managed-launches", "POST", { launch, expected_launch_digest: preview.launch_digest });
    expect(confirmed.status).toBe(201);
    const created = await confirmed.json();
    expect(created.run_group).toMatchObject({ template_id: templateId, trigger_kind: "manual", status: "succeeded" });
    expect(created.run_group.launch_spec).toMatchObject({ project_id: projectId, revision_id: revisionId, execution_environment_id: environmentId, image_digest: "synthetic-demo", playbook_paths: ["site.yml"], inventory: { kind: "managed", target_set_id: "00000000-0000-4000-8000-000000000201" } });
    expect(created.runs.map((run: { target_id: string }) => run.target_id)).toEqual([memberId]);
    expect(created.runs[0].metadata.notice).toContain("No execution");
  });

  it("anchors a one-off project launch to its revision and rejects a selection that stopped matching", async () => {
    const request = (path: string, method = "GET", body?: unknown) => fetch(url(path), { method, ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }) });
    const projectId = "00000000-0000-4000-8000-000000000196";
    const environmentId = "00000000-0000-4000-8000-000000000205";
    const targetId = "00000000-0000-4000-8001-000000000003";
    const revisionId = (await (await request(`projects/${projectId}`)).json()).current_revision_id as string;
    const launch = { source: { kind: "project", project_id: projectId, revision_id: revisionId, playbook_path: "site.yml", execution_environment_id: environmentId }, target_ids: [targetId] };
    const previewResponse = await request("managed-launches/preview", "POST", launch);
    expect(previewResponse.status).toBe(200);
    const preview = await previewResponse.json();
    expect(preview).toMatchObject({ revision_id: revisionId, execution_environment_id: environmentId, playbook_paths: ["site.yml"] });
    const confirmed = await request("managed-launches", "POST", { launch, expected_launch_digest: preview.launch_digest });
    expect(confirmed.status).toBe(201);
    const created = await confirmed.json();
    expect(created.run_group.template_id).toBeNull();
    expect(created.run_group.project_id).toBe(projectId);
    expect(created.runs[0].target_id).toBe(targetId);
    expect((await request("managed-launches/preview", "POST", { ...launch, source: { ...launch.source, playbook_path: "missing.yml" } })).status).toBe(400);
    expect((await request("managed-launches/preview", "POST", { ...launch, target_ids: ["00000000-0000-4000-8001-000000000099"] })).status).toBe(400);
    expect((await request("managed-launches/preview", "POST", { launch })).status).toBe(400);

    const set = await (await request("target-sets", "POST", { name: "Synthetic launch receipt targets", mode: "static", members: [{ target_id: targetId, source_kind: "device", target_kind: "connection_target", sort_order: 0 }] })).json();
    const template = await (await request("job-templates", "POST", { name: "Synthetic receipt job", project_id: projectId, execution_environment_id: environmentId, workdir: ".", playbook_paths: ["site.yml"], revision: { kind: "current" }, inventory: { kind: "managed", target_set_id: set.target_set.id }, options: { argv: [], env: {}, extra_vars: {}, secret_refs: {}, timeout_seconds: 60 } })).json();
    const receipt = { source: { kind: "template", template_id: template.id, revision_id: revisionId }, target_ids: [targetId] };
    const reviewed = await (await request("managed-launches/preview", "POST", receipt)).json();
    expect((await request(`target-sets/${set.target_set.id}`, "PUT", { name: set.target_set.name, mode: "static", members: [] })).status).toBe(200);
    expect((await request("managed-launches", "POST", { launch: receipt, expected_launch_digest: reviewed.launch_digest })).status).toBe(409);
  });
});
