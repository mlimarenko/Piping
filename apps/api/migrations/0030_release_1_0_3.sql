-- Piping.App 1.0.3
SET TRANSACTION ISOLATION LEVEL READ COMMITTED;


-- PIP-802: a one-off explicit launch is anchored by its project instead of a
-- saved job template. Every run group keeps exactly one anchor, and a project
-- anchor is only the manual explicit managed selection with no saved target
-- set. Existing template run groups keep their anchor and need no backfill.
ALTER TABLE playbook_run_group
    ADD COLUMN project_id uuid REFERENCES playbook_project(id) ON DELETE RESTRICT,
    ALTER COLUMN template_id DROP NOT NULL,
    ADD CONSTRAINT playbook_run_group_anchor_exactly_one CHECK (
        (template_id IS NOT NULL) <> (project_id IS NOT NULL)
    ),
    ADD CONSTRAINT playbook_run_group_project_anchor_explicit CHECK (
        project_id IS NULL OR (trigger_kind = 'manual' AND target_set_id IS NULL)
    );

-- Both anchor columns and the resolved launch snapshot stay immutable.
CREATE OR REPLACE FUNCTION reject_run_launch_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.launch_spec IS DISTINCT FROM OLD.launch_spec
        OR NEW.template_id IS DISTINCT FROM OLD.template_id
        OR NEW.project_id IS DISTINCT FROM OLD.project_id THEN
        RAISE EXCEPTION 'resolved run launches are immutable';
    END IF;
    RETURN NEW;
END $$;

DROP TRIGGER run_group_launch_immutable ON playbook_run_group;
CREATE TRIGGER run_group_launch_immutable
    BEFORE UPDATE OF launch_spec, template_id, project_id
    ON playbook_run_group FOR EACH ROW EXECUTE FUNCTION reject_run_launch_mutation();


-- Revocation keeps the runner UUID and generation without retaining a site FK.
CREATE TABLE playbook_outbound_runner (
    id uuid PRIMARY KEY,
    site_id uuid REFERENCES dcim_site (id) ON DELETE RESTRICT,
    credential_generation bigint NOT NULL DEFAULT 1
        CONSTRAINT playbook_outbound_runner_generation_check
        CHECK (credential_generation >= 1),
    grant_sha256 text,
    grant_expires_at timestamptz,
    credential_sha256 text,
    granted_by_user_id uuid REFERENCES identity_user (id) ON DELETE SET NULL,
    last_seen_at timestamptz,
    last_seen_protocol_version integer,
    revoked_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT playbook_outbound_runner_grant_shape CHECK (
        (grant_sha256 IS NULL) = (grant_expires_at IS NULL)
        AND (grant_sha256 IS NULL
             OR grant_sha256 ~ '^[0-9a-f]{64}$')
    ),
    CONSTRAINT playbook_outbound_runner_credential_shape CHECK (
        credential_sha256 IS NULL
        OR credential_sha256 ~ '^[0-9a-f]{64}$'
    ),
    CONSTRAINT playbook_outbound_runner_grant_or_credential CHECK (
        grant_sha256 IS NULL OR credential_sha256 IS NULL
    ),
    CONSTRAINT playbook_outbound_runner_site_scope CHECK (
        (site_id IS NULL) = (revoked_at IS NOT NULL)
    ),
    CONSTRAINT playbook_outbound_runner_revoked_is_empty CHECK (
        revoked_at IS NULL
        OR (grant_sha256 IS NULL AND credential_sha256 IS NULL)
    ),
    CONSTRAINT playbook_outbound_runner_health_requires_credential CHECK (
        (last_seen_at IS NULL) = (last_seen_protocol_version IS NULL)
        AND (last_seen_at IS NULL OR credential_sha256 IS NOT NULL)
    )
);

CREATE INDEX playbook_outbound_runner_site_idx
    ON playbook_outbound_runner (site_id);

-- Retain verifiers across revocation and key rotation to prevent reinstalling them.
CREATE TABLE playbook_outbound_runner_verifier (
    digest text PRIMARY KEY,
    runner_id uuid NOT NULL REFERENCES playbook_outbound_runner (id) ON DELETE RESTRICT,
    kind text NOT NULL,
    registered_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT playbook_outbound_runner_verifier_digest_shape CHECK (
        digest ~ '^[0-9a-f]{64}$'
    ),
    CONSTRAINT playbook_outbound_runner_verifier_kind CHECK (
        kind IN ('grant', 'credential')
    )
);


-- PIP-468: one native row may be addressed by one binding per source domain.
--
-- N:1 bindings are read-only in this milestone. The schema admits one binding
-- per (domain, target entity, local row), so a native object can be reached
-- through several source domains while a single domain still holds exactly one
-- external identity for each target model. The target entity stays in the key:
-- v75 already allowed one local UUID to name both a Site and a Region binding
-- inside one domain. Existing rows keep their bytes: the new key is strictly
-- weaker than the removed single-binding key, so no row is rewritten and no
-- additional writer is activated.

ALTER TABLE sync_inventory_binding
    DROP CONSTRAINT sync_inventory_binding_target_local_key;

ALTER TABLE sync_inventory_binding
    ADD CONSTRAINT sync_inventory_binding_domain_local_key
    UNIQUE (domain_id, target_entity, local_id);

-- Cross-domain reads resolve one native row to its several bindings.
CREATE INDEX idx_sync_inventory_binding_local_target
    ON sync_inventory_binding (target_entity, local_id);


-- PIP-468: one durable barrier per native row for outbound CREATE.
--
-- Two source domains can both observe an unbound native row and both send a
-- remote POST before either binding exists. Without field authority only one
-- writer may create; the claim is keyed by the native row, acquired before the
-- POST and released only by a successful binding commit. A process failure
-- leaves the claim in place, which is the required uncertain outcome: no second
-- domain may POST for the same row.
--
-- v75 recorded the attempt before the POST, but did not store its returned
-- remote ID on the event. Replay against a different binding could also set
-- `succeeded`. Neither that status nor a current binding identifies the result.

CREATE TABLE sync_inventory_create_claim (
    target_entity text NOT NULL,
    local_id uuid NOT NULL,
    source_id uuid REFERENCES sync_provider (id) ON DELETE RESTRICT,
    domain_id uuid REFERENCES sync_domain (id) ON DELETE RESTRICT,
    event_id uuid,
    claim_generation bigint,
    owner_kind text NOT NULL CHECK (owner_kind IN ('event', 'legacy_uncertain')),
    created_at timestamp with time zone NOT NULL DEFAULT now(),
    PRIMARY KEY (target_entity, local_id),
    CHECK (
        (owner_kind = 'event'
            AND source_id IS NOT NULL AND domain_id IS NOT NULL
            AND event_id IS NOT NULL AND claim_generation IS NOT NULL)
        OR
        (owner_kind = 'legacy_uncertain'
            AND source_id IS NULL AND domain_id IS NULL
            AND event_id IS NULL AND claim_generation IS NULL)
    )
);

CREATE INDEX idx_sync_inventory_create_claim_event
    ON sync_inventory_create_claim (event_id);

-- Leave historical events as recorded. Hold further creates once per native
-- row, without picking an owner from the set of old transports.
INSERT INTO sync_inventory_create_claim (target_entity, local_id, owner_kind)
SELECT DISTINCT 'piping.inventory.site', (e.payload->>'local_id')::uuid, 'legacy_uncertain'
FROM sync_outbound_event e
WHERE e.resource_type = 'dcim.sites'
  AND lower(e.operation) = 'create'
  AND e.attempts > 0
  AND pg_input_is_valid(e.payload->>'local_id', 'uuid');


-- Keep publications out of the gap between the ownership check and retirement.
LOCK TABLE mapping_configurations IN SHARE ROW EXCLUSIVE MODE;

-- Do not choose an owner when the executable rule and its drafts disagree.
DO $$
DECLARE
    ambiguous uuid;
BEGIN
    SELECT logical_id INTO ambiguous
    FROM mapping_configurations
    WHERE status IN ('active', 'draft')
    GROUP BY logical_id
    HAVING count(DISTINCT source_provider_id) > 1
    LIMIT 1;

    IF ambiguous IS NOT NULL THEN
        RAISE EXCEPTION
            'mapping_configurations: ambiguous source provider for logical %',
            ambiguous;
    END IF;
END $$;

-- Drafts do not revoke a publication. A later retirement does.
WITH latest AS (
    SELECT DISTINCT ON (logical_id) logical_id, version_id
    FROM mapping_configurations
    WHERE status <> 'draft'
    ORDER BY logical_id, version_id DESC
)
UPDATE mapping_configurations AS mc
SET status = 'retired', retired_at = now()
FROM latest
WHERE mc.logical_id = latest.logical_id
  AND mc.status = 'active'
  AND mc.version_id < latest.version_id;

CREATE UNIQUE INDEX mapping_configurations_one_active_per_logical
    ON mapping_configurations (logical_id)
    WHERE status = 'active';


-- PIP-467: durable receipt for an explicit source-to-native link command.
--
-- The command id is the client's idempotency key. A repeated command returns
-- the receipt and audit id recorded here; a different payload under the same id
-- is refused. The row is written in the same transaction as the binding and the
-- audit event, so a crash cannot leave one without the others.

CREATE TABLE sync_binding_command (
    command_id uuid PRIMARY KEY,
    principal_kind text NOT NULL CHECK (principal_kind IN ('user', 'api_token', 'service_principal', 'system')),
    principal_id uuid NOT NULL,
    request_digest text NOT NULL CHECK (request_digest ~ '^[0-9a-f]{64}$'),
    operation text NOT NULL CHECK (operation IN ('link')),
    provider_id uuid NOT NULL REFERENCES sync_provider (id) ON DELETE RESTRICT,
    domain_id uuid NOT NULL REFERENCES sync_domain (id) ON DELETE RESTRICT,
    rule_ref text NOT NULL CHECK (rule_ref <> ''),
    source_entity text NOT NULL CHECK (source_entity <> ''),
    external_id text NOT NULL CHECK (external_id <> ''),
    target_entity text NOT NULL CHECK (target_entity <> ''),
    local_id uuid NOT NULL,
    receipt jsonb NOT NULL,
    audit_id uuid NOT NULL,
    created_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE INDEX idx_sync_binding_command_identity
    ON sync_binding_command (domain_id, source_entity, external_id);
CREATE INDEX idx_sync_binding_command_target
    ON sync_binding_command (target_entity, local_id);


-- PIP-830: distinguish a project-provisioned SCM credential from a named
-- secret that a project merely references, and bind the credential to the
-- normalized Git destination it was authorized for.
--
-- The usage binding remains the authoritative link between a project and its
-- credential. `provisioned_by_consumer` records that the binding was created
-- together with the secret by the project itself, so acquisition can authorize
-- it through the project's ExecuteNative authority instead of per-secret
-- delegation. `destination` pins the exact normalized project URL; a URL change
-- therefore cannot inherit the old credential's project-owned authority.
-- Referenced credentials keep provisioned_by_consumer = false and retain their
-- per-secret Execute and DelegateCredentials checks.

ALTER TABLE secret_usage_binding
    ADD COLUMN destination text,
    ADD COLUMN provisioned_by_consumer boolean NOT NULL DEFAULT false;

-- Backfill the destination for project bindings that predate this migration.
UPDATE secret_usage_binding binding
SET destination = project.source->>'url'
FROM playbook_project project
WHERE binding.consumer_type = 'playbook_project'
  AND binding.consumer_id = project.id
  AND binding.field_key = 'scm_credential'
  AND binding.owner_scope_type = 'playbook_project'
  AND binding.owner_scope_id = binding.consumer_id;

ALTER TABLE secret_usage_binding
    ADD CONSTRAINT chk_secret_usage_binding_project_destination CHECK (
        (consumer_type <> 'playbook_project' AND destination IS NULL)
        OR (consumer_type = 'playbook_project'
            AND field_key = 'scm_credential'
            AND owner_scope_type = 'playbook_project'
            AND owner_scope_id = consumer_id
            AND destination IS NOT NULL
            AND destination <> '')
    ),
    ADD CONSTRAINT chk_secret_usage_binding_provisioned_project CHECK (
        NOT provisioned_by_consumer
        OR (consumer_type = 'playbook_project'
            AND field_key = 'scm_credential'
            AND owner_scope_type = 'playbook_project'
            AND owner_scope_id = consumer_id)
    );


-- PIP-832: persist the explicitly selected site runner on the canonical
-- schedule row. The reference is nullable, so every existing schedule keeps the
-- bundled-runner path and no target snapshot is copied or rewritten.
DO $$
BEGIN
    IF EXISTS (
        SELECT 1
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'playbook_schedule'
          AND column_name = 'outbound_runner'
    ) THEN
        RAISE EXCEPTION 'PIP-832: playbook_schedule.outbound_runner already exists';
    END IF;
END $$;

ALTER TABLE playbook_schedule
    ADD COLUMN outbound_runner jsonb,
    ADD CONSTRAINT chk_playbook_schedule_outbound_runner CHECK (
        outbound_runner IS NULL OR (
            jsonb_typeof(outbound_runner) = 'object'
            AND outbound_runner ? 'runner_id'
            AND outbound_runner ? 'generation'
            AND jsonb_typeof(outbound_runner->'runner_id') = 'string'
            AND jsonb_typeof(outbound_runner->'generation') = 'number'
            AND outbound_runner - 'runner_id' - 'generation' = '{}'::jsonb
            AND (outbound_runner->>'runner_id') ~
                '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
            AND (outbound_runner->>'generation') ~ '^[1-9][0-9]*$'
            AND (outbound_runner->>'generation')::bigint >= 1
        )
    );

-- Preservation guard: the DDL above only adds a nullable reference; no row may
-- silently switch away from the bundled runner during the migration.
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM playbook_schedule WHERE outbound_runner IS NOT NULL) THEN
        RAISE EXCEPTION 'PIP-832: existing schedules must keep their bundled-runner path';
    END IF;
END $$;

-- PIP-832: give every registered runner a human name. Existing rows, including
-- revoked tombstones, receive a deterministic site-based name. Verifier rows and
-- grant/credential columns are untouched.
DO $$
BEGIN
    IF EXISTS (
        SELECT 1
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'playbook_outbound_runner'
          AND column_name = 'name'
    ) THEN
        RAISE EXCEPTION 'PIP-832: playbook_outbound_runner.name already exists';
    END IF;
END $$;

ALTER TABLE playbook_outbound_runner ADD COLUMN name text;

WITH ranked AS (
    SELECT
        runner.id,
        left(
            btrim(regexp_replace(
                COALESCE(site.name, 'Retired site'),
                '[[:cntrl:]]',
                ' ',
                'g'
            )),
            80
        ) AS base,
        row_number() OVER (
            PARTITION BY runner.site_id
            ORDER BY runner.created_at, runner.id
        ) AS position
    FROM playbook_outbound_runner AS runner
    LEFT JOIN dcim_site AS site ON site.id = runner.site_id
)
UPDATE playbook_outbound_runner AS runner
SET name = ranked.base || ' runner ' || ranked.position
FROM ranked
WHERE runner.id = ranked.id;

ALTER TABLE playbook_outbound_runner
    ALTER COLUMN name SET NOT NULL,
    ADD CONSTRAINT chk_playbook_outbound_runner_name CHECK (
        btrim(name) <> ''
        AND char_length(name) <= 100
        AND name !~ '[[:cntrl:]]'
    );

CREATE UNIQUE INDEX playbook_outbound_runner_site_name_unique
    ON playbook_outbound_runner (site_id, name)
    WHERE site_id IS NOT NULL;


CREATE TABLE playbook_outbound_git_acquisition (
    runner_id uuid PRIMARY KEY REFERENCES playbook_outbound_runner (id) ON DELETE CASCADE,
    acquisition_id uuid NOT NULL UNIQUE,
    site_id uuid NOT NULL,
    generation bigint NOT NULL CHECK (generation > 0),
    project_id uuid NOT NULL,
    base_revision_id uuid,
    project_updated_at timestamptz NOT NULL,
    environment_id uuid NOT NULL,
    environment_updated_at timestamptz NOT NULL,
    user_id uuid NOT NULL,
    api_token_id uuid,
    request_id text NOT NULL,
    request_ip text,
    image_request jsonb NOT NULL,
    expires_at timestamptz NOT NULL,
    phase text NOT NULL CHECK (phase IN ('queued', 'offered', 'redeemed', 'finished')),
    credential_version text CHECK (credential_version ~ '^[0-9a-f]{64}$'),
    outcome jsonb,
    CHECK (phase IN ('redeemed', 'finished') OR credential_version IS NULL),
    CHECK ((phase = 'finished') = (outcome IS NOT NULL))
);

