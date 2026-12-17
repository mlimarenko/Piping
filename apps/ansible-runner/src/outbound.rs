//! Outbound runner control: enrollment and heartbeat over one trusted HTTPS
//! origin. These modes open no listener and accept no inbound request; the
//! runner keeps its ordinary authenticated HTTP service separate.
//!
//! Enrollment reads the one-time grant from stdin and sends only the SHA-256 of
//! a locally generated credential. The raw credential never leaves the host
//! except as the heartbeat `Bearer` token, and it is persisted only after the
//! control plane answered with a generation. A failed attempt therefore leaves
//! an existing enrollment untouched.
//!
//! State is written only for a positive generation, and a heartbeat must be
//! answered for exactly that generation: an answer about some other credential
//! is a refusal, never a healthy runner.
//!
//! Ambiguous enrollment (the grant was spent but its answer never arrived) is
//! not retried automatically: the grant may already be consumed while local
//! state still names the previous credential or none. Re-enroll with a fresh
//! grant. Rotation overwrites the state file by atomic rename, so a crash
//! leaves either the old or the new complete state, never a partial one.
//!
//! One state root serves one runner at one origin. An enrollment that targets a
//! different identity is refused, and a private file lock spans the request and
//! the write, so a competing or delayed answer can never replace a newer stored
//! credential: the generation must advance.
//!
//! A successful heartbeat proves authenticated control connectivity and an
//! accepted contract version. It proves neither sandbox execution nor site
//! reachability.
//!
//! The same loop also consumes addressed work. A claimed run and a claimed Git
//! acquisition are each resolved locally before redemption; an acquisition whose
//! image is unavailable is redeemed with no image, so the control plane hands
//! over no credentials. A redeemed acquisition is executed inside a bounded
//! window under the existing acquisition sandbox and reports at most one result.
//! A malformed or interrupted redemption is never executed.

use std::fs::{self, File, OpenOptions};
use std::io::{IsTerminal, Read, Write};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, bail};
use piping_contracts::execution_image::{
    ImagePullPolicy, ResolveImageRequest, ResolveImageResponse,
};
use piping_contracts::outbound_runner::{
    ACQUISITION_BODY_LIMIT, ACQUISITION_LEASE_SECONDS, ACQUISITION_LEASE_STALE_REASON,
    AcquisitionOffer, AcquisitionResult, AcquisitionWork, ControlAction, EnrollRequest,
    HEARTBEAT_MAX_AGE_SECONDS, HeartbeatRequest, OutboundDispatchProgress, RedeemWork, RedeemedWork,
    ReportWork, RunOffer, RunnerGeneration, WorkOffer, WorkRedemption, WorkReport, https_origin,
    is_hex_value, sha256_hex,
};
use piping_contracts::playbook_runner::{
    AcquireFailureCode, AcquireProjectResponse, RUNNER_CONTRACT_VERSION, RunnerDispatchReceipt,
    RunnerJobRequest,
};
use reqwest::StatusCode;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

const OUTBOUND_DIR: &str = "outbound";
const ENROLLMENT_FILE: &str = "enrollment.json";
const ENROLLMENT_LOCK: &str = "enrollment.lock";
/// A complete enrollment is four short fields; anything larger is not ours.
const MAX_STATE_BYTES: u64 = 8 * 1024;
/// Both control answers are one small JSON document.
const MAX_RESPONSE_BYTES: usize = 8 * 1024;
/// 64 hex characters plus at most one line terminator.
const MAX_GRANT_INPUT: u64 = 66;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
/// Linux UAPI `O_NOFOLLOW`; the runner is a Linux OCI process.
const O_NOFOLLOW: i32 = 0o400000;

pub(crate) enum Mode {
    Enroll {
        origin: reqwest::Url,
        runner_id: Uuid,
    },
    Heartbeat,
    Service,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Enrollment {
    origin: String,
    runner_id: Uuid,
    /// The credential generation this host enrolled; shutdowns and rotations
    /// move it, and a heartbeat must be answered for exactly this value.
    generation: i64,
    credential: String,
}

/// Recognise the two outbound modes, leaving every other invocation to the
/// supervisor path. Values after a mode flag are refused rather than ignored: a
/// grant belongs on stdin, never in argv.
pub(crate) fn parse_mode<I>(args: I) -> anyhow::Result<Option<Mode>>
where
    I: IntoIterator<Item = String>,
{
    let mut args = args.into_iter();
    let Some(flag) = args.next() else {
        return Ok(None);
    };
    let mode = match flag.as_str() {
        "--enroll-outbound" => {
            let origin = args
                .next()
                .context("--enroll-outbound requires an HTTPS origin and a runner id")?;
            let runner_id = args
                .next()
                .context("--enroll-outbound requires an HTTPS origin and a runner id")?;
            let origin = https_origin(&origin).map_err(|error| anyhow::anyhow!("{error}"))?;
            let runner_id = Uuid::parse_str(&runner_id).context("invalid outbound runner id")?;
            if runner_id.is_nil() {
                bail!("invalid outbound runner id");
            }
            Mode::Enroll { origin, runner_id }
        }
        "--outbound-heartbeat" => Mode::Heartbeat,
        "--outbound-run" => Mode::Service,
        _ => return Ok(None),
    };
    if args.next().is_some() {
        bail!("{flag} accepts no further arguments");
    }
    Ok(Some(mode))
}

pub(crate) async fn run(mode: Mode, root: &Path) -> anyhow::Result<()> {
    match mode {
        Mode::Enroll { origin, runner_id } => {
            let grant = read_grant()?;
            let (generation, rotated) = enroll(&origin, runner_id, &grant, root).await?;
            println!(
                "enrolled outbound runner {runner_id} at {origin} (generation {}, {})",
                generation.generation,
                if rotated {
                    "credential rotated"
                } else {
                    "new credential stored"
                }
            );
        }
        Mode::Heartbeat => {
            let state = load_enrollment(root)?;
            let origin = https_origin(&state.origin).map_err(|error| anyhow::anyhow!("{error}"))?;
            let generation = heartbeat(
                &origin,
                state.runner_id,
                state.generation,
                &state.credential,
            )
            .await?;
            matching_generation(state.generation, &generation)?;
            println!(
                "outbound heartbeat accepted for runner {} (generation {})",
                state.runner_id, generation.generation
            );
        }
        Mode::Service => bail!("outbound service requires supervisor initialization"),
    }
    Ok(())
}

const JOB_RESPONSE_LIMIT: usize = 96 * 1024 * 1024;
const CONTROL_INTERVAL: Duration = Duration::from_secs(5);

/// One claimed unit, already redeemed and checked before any sandbox work.
enum Claimed {
    Run(Box<RunnerJobRequest>),
    Acquisition {
        acquisition_id: Uuid,
        redemption_sent_at: tokio::time::Instant,
        work: AcquisitionWork,
    },
}

#[derive(Clone, Copy)]
struct Control<'a> {
    client: &'a reqwest::Client,
    origin: &'a reqwest::Url,
    enrollment: &'a Enrollment,
    state: &'a Arc<crate::AppState>,
}

/// One service instance owns the enrollment while it is able to dispatch.
pub(crate) async fn serve(state: Arc<crate::AppState>, root: &Path) -> anyhow::Result<()> {
    let _lock = lock_enrollment(root)?;
    let enrollment = load_enrollment(root)?;
    let origin = https_origin(&enrollment.origin).map_err(|error| anyhow::anyhow!("{error}"))?;
    let client = reqwest::Client::builder()
        .https_only(true)
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(REQUEST_TIMEOUT)
        .build()
        .context("build the outbound control client")?;
    let control = Control {
        client: &client,
        origin: &origin,
        enrollment: &enrollment,
        state: &state,
    };
    let mut active: Option<RunnerDispatchReceipt> = None;
    let authority_window =
        Duration::from_secs(u64::from(HEARTBEAT_MAX_AGE_SECONDS)) - CONTROL_INTERVAL;
    let mut authority_until = tokio::time::Instant::now();
    let mut ticks = tokio::time::interval(CONTROL_INTERVAL);
    ticks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut shutdown = state.shutdown.subscribe();
    loop {
        if *shutdown.borrow() {
            return Ok(());
        }
        tokio::select! {
            _ = shutdown.changed() => return Ok(()),
            _ = ticks.tick() => {}
        }
        let sent_at = tokio::time::Instant::now();
        let deadline = if active.is_some() {
            authority_until
        } else {
            sent_at + authority_window
        };
        let iteration = async {
            let request = HeartbeatRequest {
                protocol_version: RUNNER_CONTRACT_VERSION,
                generation: enrollment.generation,
            };
            let generation: RunnerGeneration = control_post(
                control.client,
                control.origin,
                control.enrollment,
                ControlAction::Heartbeat,
                &request,
                MAX_RESPONSE_BYTES,
            )
            .await?
            .context("outbound heartbeat returned no generation")?;
            if generation.generation != enrollment.generation {
                bail!("outbound control generation mismatch");
            }
            authority_until = sent_at + authority_window;

            if let Some(receipt) = &active {
                let report = ReportWork {
                    protocol_version: RUNNER_CONTRACT_VERSION,
                    generation: enrollment.generation,
                    work: WorkReport::Run {
                        receipt: receipt.clone(),
                        request_start: false,
                    },
                };
                let progress: OutboundDispatchProgress = control_post(
                    control.client,
                    control.origin,
                    control.enrollment,
                    ControlAction::Progress,
                    &report,
                    MAX_RESPONSE_BYTES,
                )
                .await?
                .context("outbound progress returned no status")?;
                return Ok((None, progress.stop_required));
            }

            let claimed = claim_work(control, &request).await?;
            Ok((claimed, false))
        };
        let (claimed, stop_required) = tokio::time::timeout_at(deadline, iteration)
            .await
            .map_err(|_| anyhow::anyhow!("outbound control authority expired"))??;
        if *shutdown.borrow() {
            return Ok(());
        }
        if let Some(receipt) = &active
            && update_dispatch(&state, receipt, stop_required).await?
        {
            active = None;
        }
        match claimed {
            None => {}
            Some(Claimed::Run(job)) => {
                active = start_claimed_run(control, &mut shutdown, authority_until, job).await?;
                if active.is_none() {
                    return Ok(());
                }
            }
            Some(Claimed::Acquisition {
                acquisition_id,
                redemption_sent_at,
                work,
            }) => {
                execute_addressed_acquisition(
                    control,
                    authority_until,
                    acquisition_id,
                    redemption_sent_at,
                    work,
                )
                .await?;
            }
        }
    }
}

/// Accept one redeemed run through the existing fenced dispatch path. `None`
/// means shutdown arrived before the start permit was issued.
async fn start_claimed_run(
    control: Control<'_>,
    shutdown: &mut tokio::sync::watch::Receiver<bool>,
    authority_until: tokio::time::Instant,
    job: Box<RunnerJobRequest>,
) -> anyhow::Result<Option<RunnerDispatchReceipt>> {
    let expected = RunnerDispatchReceipt {
        dispatch_id: job.dispatch_id,
        run_group_id: job.run_group_id,
        dispatch_attempt: job.dispatch_attempt,
    };
    let (permit, gate) = tokio::sync::oneshot::channel();
    let (ready, sandbox_ready) = tokio::sync::oneshot::channel();
    let (_, axum::Json(receipt)) = crate::create_job_owned(
        Arc::clone(control.state),
        *job,
        Some(authority_until),
        Some(crate::OutboundStartGate {
            ready,
            decision: gate,
        }),
    )
    .await
    .map_err(|_| anyhow::anyhow!("outbound job creation was refused"))?;
    if receipt != expected {
        bail!("outbound dispatch receipt mismatch");
    }
    if *shutdown.borrow() {
        return Ok(None);
    }
    tokio::select! {
        _ = shutdown.changed() => return Ok(None),
        ready = tokio::time::timeout_at(authority_until, sandbox_ready) => {
            if !matches!(ready, Ok(Ok(()))) {
                bail!("outbound sandbox was not ready before authority expired");
            }
        }
    }
    let start_before = tokio::time::Instant::now() + Duration::from_secs(5);
    let progress: OutboundDispatchProgress = tokio::time::timeout_at(
        start_before.min(authority_until),
        control_post(
            control.client,
            control.origin,
            control.enrollment,
            ControlAction::Progress,
            &ReportWork {
                protocol_version: RUNNER_CONTRACT_VERSION,
                generation: control.enrollment.generation,
                work: WorkReport::Run {
                    receipt: receipt.clone(),
                    request_start: true,
                },
            },
            MAX_RESPONSE_BYTES,
        ),
    )
    .await
    .map_err(|_| anyhow::anyhow!("outbound start decision expired"))??
    .context("outbound start returned no decision")?;
    if *shutdown.borrow() {
        return Ok(None);
    }
    if progress.stop_required {
        update_dispatch(control.state, &receipt, true).await?;
        drop(permit);
    } else {
        permit
            .send(Some(start_before.min(authority_until)))
            .map_err(|_| anyhow::anyhow!("outbound start permit is no longer active"))?;
    }
    Ok(Some(receipt))
}

/// Run one redeemed acquisition inside the offered timeout and the current
/// heartbeat authority, then report at most one result. The acquisition keeps
/// its existing durable identity, sandbox and cleanup path.
async fn execute_addressed_acquisition(
    control: Control<'_>,
    authority_until: tokio::time::Instant,
    acquisition_id: Uuid,
    redemption_sent_at: tokio::time::Instant,
    work: AcquisitionWork,
) -> anyhow::Result<()> {
    let seconds = work.timeout_seconds;
    let start_before =
        (redemption_sent_at + Duration::from_secs(u64::from(seconds))).min(authority_until);
    if *control.state.shutdown.borrow() || tokio::time::Instant::now() >= start_before {
        return Ok(());
    }
    let result = reported_acquisition(
        crate::acquire_project_owned(
            Arc::clone(control.state),
            work.request,
            Some(crate::AcquisitionWindow {
                start_before,
                seconds,
            }),
        )
        .await,
    )?;
    if *control.state.shutdown.borrow() || tokio::time::Instant::now() >= authority_until {
        return Ok(());
    }
    let report = |result| ReportWork {
        protocol_version: RUNNER_CONTRACT_VERSION,
        generation: control.enrollment.generation,
        work: WorkReport::Acquisition {
            acquisition_id,
            result: Box::new(result),
        },
    };
    let mut payload = report(result);
    if serde_json::to_vec(&payload)
        .map_err(|_| anyhow::anyhow!("could not encode an acquisition report"))?
        .len()
        > ACQUISITION_BODY_LIMIT
    {
        payload = report(AcquisitionResult::Failed(
            AcquireFailureCode::SnapshotLimitExceeded,
        ));
    }
    // Send only one report. A lost acknowledgement must not cause another
    // attempt with these credentials or a duplicate result.
    let ack: Option<()> = tokio::time::timeout_at(
        authority_until,
        acquisition_control_post(
            control.client,
            control.origin,
            control.enrollment,
            ControlAction::Progress,
            &payload,
            MAX_RESPONSE_BYTES,
        ),
    )
    .await
    .map_err(|_| anyhow::anyhow!("outbound acquisition acknowledgement expired"))??;
    if ack.is_some() {
        bail!("outbound acquisition acknowledgement was not empty");
    }
    Ok(())
}

/// Convert one finished acquisition attempt into its single report. An
/// unconfirmed teardown is not a Git failure: aborting the loop lets the
/// supervisor shut down so reconciliation removes the workspace and any
/// Kubernetes job-scoped Secret. Any other generic runner error is still a
/// bounded Git failure.
fn reported_acquisition(
    outcome: Result<axum::Json<AcquireProjectResponse>, crate::AcquireApiError>,
) -> anyhow::Result<AcquisitionResult> {
    match outcome {
        Ok(axum::Json(response)) => Ok(AcquisitionResult::Acquired(response)),
        Err(crate::AcquireApiError::Acquisition(code)) => Ok(AcquisitionResult::Failed(code)),
        Err(crate::AcquireApiError::CleanupUnconfirmed) => {
            bail!("{}", crate::ACQUISITION_CLEANUP_UNCONFIRMED);
        }
        Err(crate::AcquireApiError::Api(_)) => {
            Ok(AcquisitionResult::Failed(AcquireFailureCode::GitFailed))
        }
    }
}

/// Claim and redeem one unit. The caller owns the heartbeat authority that
/// bounds this whole claim, redemption and result cycle.
async fn claim_work(
    control: Control<'_>,
    request: &HeartbeatRequest,
) -> anyhow::Result<Option<Claimed>> {
    let offer: Option<WorkOffer> = control_post(
        control.client,
        control.origin,
        control.enrollment,
        ControlAction::Claim,
        request,
        MAX_RESPONSE_BYTES,
    )
    .await?;
    let Some(offer) = offer else {
        return Ok(None);
    };
    match offer {
        WorkOffer::Run(offer) => redeem_run(control, offer).await,
        WorkOffer::Acquisition(offer) => redeem_acquisition(control, offer).await,
    }
}

/// Redeem one offered run. An unavailable image yields no work, and the control
/// plane must never answer with a job when the runner reported no image.
async fn redeem_run(control: Control<'_>, offer: RunOffer) -> anyhow::Result<Option<Claimed>> {
    let image_request = ResolveImageRequest {
        protocol_version: RUNNER_CONTRACT_VERSION,
        image: format!("{}@{}", offer.image, offer.image_digest),
        pull_policy: ImagePullPolicy::Never,
    };
    let image_ready = control
        .state
        .sandbox
        .resolve_image(&image_request)
        .await
        .is_ok_and(|image| image.image == offer.image && image.image_digest == offer.image_digest);
    let redeem = RedeemWork {
        protocol_version: RUNNER_CONTRACT_VERSION,
        generation: control.enrollment.generation,
        work: WorkRedemption::Run {
            offer: offer.clone(),
            image_ready,
        },
    };
    let redeemed: Option<RedeemedWork> = control_post(
        control.client,
        control.origin,
        control.enrollment,
        ControlAction::Redeem,
        &redeem,
        JOB_RESPONSE_LIMIT,
    )
    .await?;
    if !image_ready {
        if redeemed.is_some() {
            bail!("outbound redeem returned work for an unavailable image");
        }
        return Ok(None);
    }
    let Some(RedeemedWork::Run(job)) = redeemed else {
        bail!("outbound redeem returned no job");
    };
    if job.run_group_id != offer.run_group_id
        || job.lease_owner != offer.lease_owner
        || job.project.revision_id != offer.revision_id
        || job.launch.image != offer.image
        || job.launch.image_digest != offer.image_digest
        || https_origin(&job.callback_base_url).ok().as_ref() != Some(control.origin)
    {
        bail!("outbound job does not match the offer");
    }
    Ok(Some(Claimed::Run(job)))
}

/// Redeem one offered acquisition. The image is resolved locally from the offer;
/// an unavailable image is sent as `None` and the control plane then hands over
/// no credentials. A `204` (no image, denied operator or changed inputs) leaves
/// nothing to execute or report. Identity, exact immutable image and timeout are
/// checked before any sandbox work.
async fn redeem_acquisition(
    control: Control<'_>,
    offer: AcquisitionOffer,
) -> anyhow::Result<Option<Claimed>> {
    let resolved = control
        .state
        .sandbox
        .resolve_image(&offer.image)
        .await
        .ok()
        .filter(|image| image.validate_for(&offer.image).is_ok());
    let redeem = RedeemWork {
        protocol_version: RUNNER_CONTRACT_VERSION,
        generation: control.enrollment.generation,
        work: WorkRedemption::Acquisition {
            acquisition_id: offer.acquisition_id,
            image: resolved.clone(),
        },
    };
    let redemption_sent_at = tokio::time::Instant::now();
    let redeemed: Option<RedeemedWork> = acquisition_control_post(
        control.client,
        control.origin,
        control.enrollment,
        ControlAction::Redeem,
        &redeem,
        ACQUISITION_BODY_LIMIT,
    )
    .await?;
    // A `204` means no work follows: no local image, a now-denied operator, or
    // changed inputs. The waiting sync already receives the controlled failure,
    // so nothing is executed or reported.
    let Some(redeemed) = redeemed else {
        return Ok(None);
    };
    let Some(resolved) = resolved else {
        bail!("outbound redeem returned acquisition work without a resolved image");
    };
    let RedeemedWork::Acquisition(work) = redeemed else {
        bail!("outbound redeem returned a run for an acquisition offer");
    };
    validate_acquisition(offer.acquisition_id, &resolved, &work)?;
    Ok(Some(Claimed::Acquisition {
        acquisition_id: offer.acquisition_id,
        redemption_sent_at,
        work: *work,
    }))
}

fn validate_acquisition(
    acquisition_id: Uuid,
    image: &ResolveImageResponse,
    work: &AcquisitionWork,
) -> anyhow::Result<()> {
    if work.request.acquisition_id != acquisition_id
        || work.request.image != image.image
        || work.request.image_digest != image.image_digest
    {
        bail!("outbound acquisition does not match the offered identity or image");
    }
    if !(1..=ACQUISITION_LEASE_SECONDS).contains(&work.timeout_seconds) {
        bail!("outbound acquisition timeout is out of range");
    }
    Ok(())
}

async fn update_dispatch(
    state: &crate::AppState,
    receipt: &RunnerDispatchReceipt,
    stop_required: bool,
) -> anyhow::Result<bool> {
    let control = crate::get_control(state, receipt.dispatch_id)
        .await
        .map_err(|_| anyhow::anyhow!("outbound dispatch receipt is unavailable"))?;
    let mut data = control.data.lock().await;
    if data.receipt != *receipt {
        bail!("outbound dispatch receipt mismatch");
    }
    if stop_required && !crate::terminal(data.status) && !data.cancel_requested {
        data.cancel_requested = true;
        data.status = piping_contracts::playbook_runner::RunnerJobState::Canceling;
        control.cancel.send_replace(true);
        crate::save(state, &data)
            .await
            .map_err(|_| anyhow::anyhow!("outbound cancellation could not be persisted"))?;
    }
    Ok(crate::terminal(data.status))
}

async fn control_post<T: Serialize, R: serde::de::DeserializeOwned>(
    client: &reqwest::Client,
    origin: &reqwest::Url,
    enrollment: &Enrollment,
    action: ControlAction,
    body: &T,
    limit: usize,
) -> anyhow::Result<Option<R>> {
    control_post_inner(client, origin, enrollment, action, body, limit, false).await
}

async fn acquisition_control_post<T: Serialize, R: serde::de::DeserializeOwned>(
    client: &reqwest::Client,
    origin: &reqwest::Url,
    enrollment: &Enrollment,
    action: ControlAction,
    body: &T,
    limit: usize,
) -> anyhow::Result<Option<R>> {
    control_post_inner(client, origin, enrollment, action, body, limit, true).await
}

#[derive(serde::Deserialize)]
struct ControlRefusal {
    reason_code: String,
}

async fn control_post_inner<T: Serialize, R: serde::de::DeserializeOwned>(
    client: &reqwest::Client,
    origin: &reqwest::Url,
    enrollment: &Enrollment,
    action: ControlAction,
    body: &T,
    limit: usize,
    acquisition: bool,
) -> anyhow::Result<Option<R>> {
    let mut url = origin.clone();
    url.set_path(&action.path(enrollment.runner_id));
    let mut response = client
        .post(url)
        .bearer_auth(&enrollment.credential)
        .json(body)
        .send()
        .await
        .map_err(|_| anyhow::anyhow!("outbound control request failed"))?;
    let status = response.status();
    match status {
        StatusCode::NO_CONTENT => return Ok(None),
        StatusCode::OK => {}
        StatusCode::CONFLICT if acquisition => {}
        status => bail!("outbound control answered {}", status.as_u16()),
    }
    if response
        .content_length()
        .is_some_and(|length| length > limit as u64)
    {
        bail!("outbound control response exceeded its size limit");
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| anyhow::anyhow!("outbound control response read failed"))?
    {
        if chunk.len() > limit.saturating_sub(bytes.len()) {
            bail!("outbound control response exceeded its size limit");
        }
        bytes.extend_from_slice(&chunk);
    }
    if status == StatusCode::CONFLICT {
        let refusal: ControlRefusal = serde_json::from_slice(&bytes)
            .map_err(|_| anyhow::anyhow!("outbound control answered 409"))?;
        if refusal.reason_code == ACQUISITION_LEASE_STALE_REASON {
            return Ok(None);
        }
        bail!("outbound control answered 409");
    }
    serde_json::from_slice(&bytes)
        .map(Some)
        .map_err(|_| anyhow::anyhow!("outbound control response was invalid"))
}

/// Read exactly one grant. A terminal echoes its input and keeps it in scroll
/// history, so only a pipe is accepted. The reader is bounded so an accidental
/// file or pipe cannot be drained into the process, and the value is never
/// echoed back.
fn read_grant() -> anyhow::Result<String> {
    ensure_piped_stdin(std::io::stdin().is_terminal())?;
    let mut raw = Vec::new();
    std::io::stdin()
        .lock()
        .take(MAX_GRANT_INPUT + 1)
        .read_to_end(&mut raw)
        .context("read the enrollment grant from stdin")?;
    parse_grant(&raw)
}

fn ensure_piped_stdin(is_terminal: bool) -> anyhow::Result<()> {
    if is_terminal {
        bail!("refusing to read the enrollment grant from a terminal; pipe it on stdin");
    }
    Ok(())
}

fn parse_grant(raw: &[u8]) -> anyhow::Result<String> {
    let raw = raw.strip_suffix(b"\n").unwrap_or(raw);
    let raw = raw.strip_suffix(b"\r").unwrap_or(raw);
    let grant = std::str::from_utf8(raw).map_err(|_| invalid_grant())?;
    if !is_hex_value(grant) {
        return Err(invalid_grant());
    }
    Ok(grant.to_owned())
}

fn invalid_grant() -> anyhow::Error {
    anyhow::anyhow!("expected exactly one 64-character lowercase hex enrollment grant on stdin")
}

/// Two UUID v4 values carry 244 random bits; the wire shape is fixed at 64
/// lowercase hex characters, so they are concatenated in simple form.
fn new_credential() -> String {
    format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple())
}

/// Enroll and persist only on an answered request. The credential is generated
/// here so its hash and its stored form are the same value, and only a positive
/// generation that advances the stored one is persisted.
///
/// The lock is taken before the request and held until the state write, so two
/// local enrollments cannot interleave: a delayed answer can never overwrite
/// the generation a newer answer already stored.
async fn enroll(
    origin: &reqwest::Url,
    runner_id: Uuid,
    grant: &str,
    root: &Path,
) -> anyhow::Result<(RunnerGeneration, bool)> {
    let _lock = lock_enrollment(root)?;
    let current = read_enrollment(root)?;
    pinned_identity(current.as_ref(), origin, runner_id)?;
    let rotated = current.is_some();
    let credential = new_credential();
    let request = EnrollRequest {
        grant: grant.to_owned(),
        credential_sha256: sha256_hex(&credential),
    };
    let generation = post(origin, runner_id, ControlAction::Enroll, None, &request).await?;
    advancing_generation(current.as_ref(), &generation)?;
    save_enrollment(
        root,
        &Enrollment {
            origin: origin.to_string(),
            runner_id,
            generation: generation.generation,
            credential,
        },
    )?;
    Ok((generation, rotated))
}

/// Enrollment is the only place a credential generation appears, so it must be
/// a real one. A heartbeat must then be answered for exactly the stored value:
/// an answer about another credential says nothing about this runner.
fn positive_generation(generation: &RunnerGeneration) -> anyhow::Result<()> {
    if generation.generation <= 0 {
        bail!("outbound control reported no credential generation");
    }
    Ok(())
}

/// A stored enrollment may only move forward. An answer that is not newer than
/// the stored generation is stale or belongs to another credential, so the
/// state root stays pinned and the request is reported as failed.
fn advancing_generation(
    current: Option<&Enrollment>,
    generation: &RunnerGeneration,
) -> anyhow::Result<()> {
    positive_generation(generation)?;
    if let Some(current) = current
        && generation.generation <= current.generation
    {
        bail!(
            "outbound control answered generation {} while this runner holds generation {}; refusing to move backwards",
            generation.generation,
            current.generation
        );
    }
    Ok(())
}

/// A state root is enrolled for one runner at one origin. Repointing it with a
/// second grant would silently orphan the stored credential, so a different
/// identity is refused before any request is sent.
fn pinned_identity(
    current: Option<&Enrollment>,
    origin: &reqwest::Url,
    runner_id: Uuid,
) -> anyhow::Result<()> {
    let Some(current) = current else {
        return Ok(());
    };
    if current.runner_id != runner_id {
        bail!(
            "this state root is enrolled as runner {}; enroll another runner in its own state root",
            current.runner_id
        );
    }
    if current.origin != origin.as_str() {
        bail!(
            "this state root is enrolled at {}; enroll another origin in its own state root",
            current.origin
        );
    }
    Ok(())
}

fn matching_generation(expected: i64, generation: &RunnerGeneration) -> anyhow::Result<()> {
    positive_generation(generation)?;
    if generation.generation != expected {
        bail!(
            "outbound control answered for generation {} while this runner holds generation {expected}",
            generation.generation
        );
    }
    Ok(())
}

/// The stored generation is sent with the heartbeat, so the control plane can
/// tell this host which credential generation it is presenting. The answer must
/// still name exactly that generation before the runner reports health.
async fn heartbeat(
    origin: &reqwest::Url,
    runner_id: Uuid,
    generation: i64,
    credential: &str,
) -> anyhow::Result<RunnerGeneration> {
    let request = HeartbeatRequest {
        protocol_version: RUNNER_CONTRACT_VERSION,
        generation,
    };
    post(
        origin,
        runner_id,
        ControlAction::Heartbeat,
        Some(credential),
        &request,
    )
    .await
}

/// One HTTPS POST to the shared control path. The client trusts the platform
/// certificate store with ordinary hostname verification: there is no insecure
/// or custom-root escape here, and no proxy or redirect may carry the bearer
/// token elsewhere.
async fn post<T: Serialize>(
    origin: &reqwest::Url,
    runner_id: Uuid,
    action: ControlAction,
    credential: Option<&str>,
    body: &T,
) -> anyhow::Result<RunnerGeneration> {
    let mut url = origin.clone();
    url.set_path(&action.path(runner_id));
    let client = reqwest::Client::builder()
        .https_only(true)
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(REQUEST_TIMEOUT)
        .build()
        .context("build the outbound control client")?;
    let mut request = client.post(url).json(body);
    if let Some(credential) = credential {
        request = request.bearer_auth(credential);
    }
    let response = request
        .send()
        .await
        .context("send the outbound control request")?;
    ensure_control_status(response.status())?;
    read_generation(response).await
}

/// An unfollowed redirect is a refusal, not a success: the control endpoint
/// answers in place or not at all. Only the numeric status is reported, never
/// the response body.
fn ensure_control_status(status: StatusCode) -> anyhow::Result<()> {
    if status.is_redirection() {
        bail!(
            "outbound control answered with redirect {}; redirects are refused",
            status.as_u16()
        );
    }
    if !status.is_success() {
        bail!("outbound control answered {}", status.as_u16());
    }
    Ok(())
}

async fn read_generation(mut response: reqwest::Response) -> anyhow::Result<RunnerGeneration> {
    if response
        .content_length()
        .is_some_and(|length| length > MAX_RESPONSE_BYTES as u64)
    {
        bail!("outbound control response exceeded {MAX_RESPONSE_BYTES} bytes");
    }
    let mut body = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .context("read the outbound control response")?
    {
        if body.len() + chunk.len() > MAX_RESPONSE_BYTES {
            bail!("outbound control response exceeded {MAX_RESPONSE_BYTES} bytes");
        }
        body.extend_from_slice(&chunk);
    }
    decode_generation(&body)
}

/// A decode failure is reported as a fixed category. `serde_json` diagnostics
/// quote offending tokens, and a response body is control-plane content the
/// runner must never render into a log or an operator message.
fn decode_generation(body: &[u8]) -> anyhow::Result<RunnerGeneration> {
    serde_json::from_slice(body)
        .map_err(|_| anyhow::anyhow!("outbound control response is not a runner generation"))
}

fn enrollment_path(root: &Path) -> PathBuf {
    root.join(OUTBOUND_DIR).join(ENROLLMENT_FILE)
}

/// Serialises enrollment for one state root. The lock file is opened without
/// following a planted link and the lock is non-blocking, so a second
/// enrollment is refused rather than racing the first.
fn lock_enrollment(root: &Path) -> anyhow::Result<File> {
    let directory = private_outbound_directory(root)?;
    let path = directory.join(ENROLLMENT_LOCK);
    if let Ok(metadata) = fs::symlink_metadata(&path)
        && (!metadata.is_file() || metadata.file_type().is_symlink())
    {
        bail!("invalid outbound enrollment lock file");
    }
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .custom_flags(O_NOFOLLOW)
        .open(&path)
        .context("open the outbound enrollment lock")?;
    file.try_lock()
        .context("another enrollment owns this state root")?;
    Ok(file)
}

fn private_outbound_directory(root: &Path) -> anyhow::Result<PathBuf> {
    crate::store::private_directory(root).context("prepare the runner state root")?;
    let directory = root.join(OUTBOUND_DIR);
    crate::store::private_directory(&directory).context("prepare the outbound state directory")?;
    Ok(directory)
}

/// Replace the enrollment by rename so a crash keeps the previous complete
/// state, and never follow a planted link on the way.
fn save_enrollment(root: &Path, enrollment: &Enrollment) -> anyhow::Result<()> {
    let directory = private_outbound_directory(root)?;
    let path = directory.join(ENROLLMENT_FILE);
    let temporary = directory.join(format!(".{}.tmp", Uuid::now_v7()));
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .custom_flags(O_NOFOLLOW)
        .open(&temporary)
        .context("create the outbound enrollment file")?;
    let result = (|| {
        serde_json::to_writer(&mut file, enrollment).context("encode the outbound enrollment")?;
        file.write_all(b"\n")?;
        file.sync_all()?;
        fs::rename(&temporary, &path)?;
        File::open(&directory)?.sync_all()?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result
}

fn load_enrollment(root: &Path) -> anyhow::Result<Enrollment> {
    read_enrollment(root)?.ok_or_else(|| {
        anyhow::anyhow!(
            "no outbound enrollment at {}; run --enroll-outbound first",
            enrollment_path(root).display()
        )
    })
}

/// Read the stored enrollment, or `None` when nothing is enrolled yet. Any
/// present-but-invalid record is an error: absence is the only state that may
/// be treated as "not enrolled".
fn read_enrollment(root: &Path) -> anyhow::Result<Option<Enrollment>> {
    let path = enrollment_path(root);
    // A parent link would hide a substituted tree, so both ancestors are
    // verified before the file: a real state root and a private real outbound
    // directory. Only the file was already checked against its own link.
    for (component, private) in [(root.to_path_buf(), false), (root.join(OUTBOUND_DIR), true)] {
        match fs::symlink_metadata(&component) {
            Ok(metadata) => {
                if !metadata.is_dir() || metadata.file_type().is_symlink() {
                    bail!(
                        "outbound state path {} is not a real directory",
                        component.display()
                    );
                }
                if private && metadata.permissions().mode() & 0o077 != 0 {
                    bail!(
                        "outbound state directory {} is not private",
                        component.display()
                    );
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error.into()),
        }
    }
    let metadata = match fs::symlink_metadata(&path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    if !metadata.is_file() || metadata.file_type().is_symlink() {
        bail!("outbound enrollment is not a regular file");
    }
    if metadata.len() > MAX_STATE_BYTES {
        bail!("outbound enrollment is oversized");
    }
    if metadata.permissions().mode() & 0o077 != 0 {
        bail!("outbound enrollment is not private");
    }
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(O_NOFOLLOW)
        .open(&path)
        .context("open the outbound enrollment")?;
    let opened = file.metadata().context("inspect the outbound enrollment")?;
    if !opened.is_file() || opened.dev() != metadata.dev() || opened.ino() != metadata.ino() {
        bail!("outbound enrollment changed while opening");
    }
    let mut bytes = Vec::new();
    file.take(MAX_STATE_BYTES + 1)
        .read_to_end(&mut bytes)
        .context("read the outbound enrollment")?;
    if bytes.len() as u64 > MAX_STATE_BYTES {
        bail!("outbound enrollment is oversized");
    }
    let enrollment: Enrollment = serde_json::from_slice(&bytes)
        .map_err(|_| anyhow::anyhow!("outbound enrollment is invalid"))?;
    if enrollment.runner_id.is_nil()
        || enrollment.generation <= 0
        || !is_hex_value(&enrollment.credential)
    {
        bail!("outbound enrollment is invalid");
    }
    Ok(Some(enrollment))
}

#[cfg(test)]
mod tests {
    use std::os::unix::fs::symlink;

    use piping_contracts::playbook_runner::{AcquireAuth, AcquireProjectRequest};

    use super::*;

    fn acquisition_image() -> ResolveImageResponse {
        ResolveImageResponse {
            requested_image: format!("docker.io/library/busybox@sha256:{}", "a".repeat(64)),
            image: "docker.io/library/busybox".into(),
            image_digest: format!("sha256:{}", "a".repeat(64)),
        }
    }

    fn acquisition_work(
        acquisition_id: Uuid,
        image: &ResolveImageResponse,
        timeout_seconds: u32,
    ) -> AcquisitionWork {
        AcquisitionWork {
            request: AcquireProjectRequest {
                protocol_version: RUNNER_CONTRACT_VERSION,
                acquisition_id,
                url: "https://example.test/repo.git".into(),
                reference: "main".into(),
                auth: AcquireAuth::Anonymous,
                image: image.image.clone(),
                image_digest: image.image_digest.clone(),
            },
            timeout_seconds,
        }
    }

    #[test]
    fn addressed_acquisition_checks_identity_image_and_timeout() {
        let acquisition_id = Uuid::new_v4();
        let image = acquisition_image();
        let work = acquisition_work(acquisition_id, &image, 30);
        assert!(validate_acquisition(acquisition_id, &image, &work).is_ok());

        let mut altered = acquisition_work(Uuid::new_v4(), &image, 30);
        assert!(validate_acquisition(acquisition_id, &image, &altered).is_err());
        altered = acquisition_work(acquisition_id, &image, 30);
        altered.request.image = format!("{}-other", image.image);
        assert!(validate_acquisition(acquisition_id, &image, &altered).is_err());
        altered = acquisition_work(acquisition_id, &image, 30);
        altered.request.image_digest = format!("sha256:{}", "b".repeat(64));
        assert!(validate_acquisition(acquisition_id, &image, &altered).is_err());
        for timeout_seconds in [0, ACQUISITION_LEASE_SECONDS + 1] {
            let altered = acquisition_work(acquisition_id, &image, timeout_seconds);
            assert!(validate_acquisition(acquisition_id, &image, &altered).is_err());
        }
    }

    #[test]
    fn unconfirmed_cleanup_aborts_claiming_instead_of_reporting_a_git_failure() {
        assert!(reported_acquisition(Err(crate::AcquireApiError::CleanupUnconfirmed)).is_err());
        assert!(matches!(
            reported_acquisition(Err(crate::AcquireApiError::Acquisition(
                AcquireFailureCode::GitFailed
            ))),
            Ok(AcquisitionResult::Failed(AcquireFailureCode::GitFailed))
        ));
        assert!(matches!(
            reported_acquisition(Err(crate::AcquireApiError::Api(crate::ApiError(
                StatusCode::SERVICE_UNAVAILABLE,
                "fixture",
            )))),
            Ok(AcquisitionResult::Failed(AcquireFailureCode::GitFailed))
        ));
    }

    #[tokio::test]
    async fn stale_refusal_is_terminal_only_for_acquisition_posts() -> anyhow::Result<()> {
        let enrollment = Enrollment {
            origin: String::new(),
            runner_id: Uuid::new_v4(),
            generation: 1,
            credential: grant(),
        };
        let client = reqwest::Client::new();
        for (status, body, limit, accepted) in [
            (
                StatusCode::CONFLICT,
                r#"{"reason_code":"endpoint_acquisition_lease_stale"}"#,
                1024,
                true,
            ),
            (
                StatusCode::CONFLICT,
                r#"{"reason_code":"other"}"#,
                1024,
                false,
            ),
            (StatusCode::CONFLICT, "not json", 1024, false),
            (
                StatusCode::UNAUTHORIZED,
                r#"{"reason_code":"endpoint_acquisition_lease_stale"}"#,
                1024,
                false,
            ),
            (
                StatusCode::CONFLICT,
                r#"{"reason_code":"endpoint_acquisition_lease_stale"}"#,
                8,
                false,
            ),
        ] {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
            let origin = reqwest::Url::parse(&format!("http://{}", listener.local_addr()?))?;
            let app = axum::Router::new().fallback(move || async move { (status, body) });
            let server = tokio::spawn(async move { axum::serve(listener, app).await });
            for action in [ControlAction::Redeem, ControlAction::Progress] {
                let result: anyhow::Result<Option<()>> =
                    acquisition_control_post(&client, &origin, &enrollment, action, &(), limit)
                        .await;
                assert_eq!(matches!(result, Ok(None)), accepted);
            }
            let normal: anyhow::Result<Option<()>> = control_post(
                &client,
                &origin,
                &enrollment,
                ControlAction::Redeem,
                &(),
                1024,
            )
            .await;
            assert!(normal.is_err());
            server.abort();
        }
        Ok(())
    }

    fn grant() -> String {
        "0123456789abcdef".repeat(4)
    }

    fn runner_id() -> anyhow::Result<Uuid> {
        Uuid::parse_str("6f1d0f9e-1b2c-4d3e-8f40-5a6b7c8d9e0f").context("parse test runner id")
    }

    fn test_origin() -> anyhow::Result<reqwest::Url> {
        https_origin("https://runner.example").map_err(|error| anyhow::anyhow!("{error}"))
    }

    #[test]
    fn grant_reader_accepts_one_bare_or_newline_terminated_value() -> anyhow::Result<()> {
        let value = grant();
        assert_eq!(parse_grant(value.as_bytes())?, value);
        assert_eq!(parse_grant(format!("{value}\n").as_bytes())?, value);
        assert_eq!(parse_grant(format!("{value}\r\n").as_bytes())?, value);
        for rejected in [
            format!("{value}\n{value}\n"),
            format!("{value}0"),
            value[..63].to_owned(),
            value.to_uppercase(),
            format!(" {value}"),
            String::new(),
        ] {
            assert!(
                parse_grant(rejected.as_bytes()).is_err(),
                "accepted {rejected:?}"
            );
        }
        Ok(())
    }

    #[test]
    fn grant_error_never_echoes_the_value() {
        let rejected = format!("{}-not-hex", &grant()[..56]);
        let error = parse_grant(rejected.as_bytes())
            .err()
            .map(|error| error.to_string());
        assert!(error.is_some_and(|message| !message.contains(&rejected)));
    }

    #[test]
    fn credential_is_one_64_character_lowercase_hex_value() {
        let first = new_credential();
        assert!(is_hex_value(&first));
        assert_eq!(first.len(), 64);
        assert_ne!(first, new_credential());
    }

    #[test]
    fn modes_are_exact_and_keep_the_grant_out_of_argv() -> anyhow::Result<()> {
        let id = runner_id()?.to_string();
        assert!(matches!(parse_mode(Vec::<String>::new())?, None));
        assert!(matches!(parse_mode(vec!["--health-check".into()])?, None));
        assert!(matches!(
            parse_mode(vec!["--outbound-heartbeat".into()])?,
            Some(Mode::Heartbeat)
        ));
        assert!(parse_mode(vec!["--outbound-heartbeat".into(), grant()]).is_err());
        let enrolled = parse_mode(vec![
            "--enroll-outbound".into(),
            "https://runner.example".into(),
            id,
        ])?;
        assert!(matches!(
            enrolled,
            Some(Mode::Enroll { ref origin, .. }) if origin.as_str() == "https://runner.example/"
        ));
        assert!(
            parse_mode(vec![
                "--enroll-outbound".into(),
                "http://runner.example".into(),
                runner_id()?.to_string(),
            ])
            .is_err()
        );
        assert!(
            parse_mode(vec![
                "--enroll-outbound".into(),
                "https://runner.example".into(),
                Uuid::nil().to_string(),
            ])
            .is_err()
        );
        Ok(())
    }

    #[test]
    fn control_path_names_the_origin_and_no_redirect_is_success() -> anyhow::Result<()> {
        let mut url = test_origin()?;
        let id = runner_id()?;
        url.set_path(&ControlAction::Enroll.path(id));
        assert_eq!(
            url.as_str(),
            format!("https://runner.example/api/v1/playbooks/outbound-runners/{id}/enroll")
        );
        assert!(ensure_control_status(StatusCode::OK).is_ok());
        assert!(ensure_control_status(StatusCode::CREATED).is_ok());
        assert!(ensure_control_status(StatusCode::UNAUTHORIZED).is_err());
        assert!(ensure_control_status(StatusCode::INTERNAL_SERVER_ERROR).is_err());
        for redirect in [
            StatusCode::MOVED_PERMANENTLY,
            StatusCode::FOUND,
            StatusCode::TEMPORARY_REDIRECT,
            StatusCode::PERMANENT_REDIRECT,
        ] {
            assert!(ensure_control_status(redirect).is_err());
        }
        Ok(())
    }

    #[test]
    fn enrollment_round_trips_privately_and_refuses_links() -> anyhow::Result<()> {
        let root = tempfile::tempdir()?;
        let state = Enrollment {
            origin: "https://runner.example/".into(),
            runner_id: runner_id()?,
            generation: 7,
            credential: new_credential(),
        };
        save_enrollment(root.path(), &state)?;
        let path = enrollment_path(root.path());
        assert_eq!(fs::metadata(&path)?.permissions().mode() & 0o777, 0o600);
        assert_eq!(
            fs::metadata(root.path().join(OUTBOUND_DIR))?
                .permissions()
                .mode()
                & 0o777,
            0o700
        );
        let loaded = load_enrollment(root.path())?;
        assert_eq!(loaded.origin, state.origin);
        assert_eq!(loaded.runner_id, state.runner_id);
        assert_eq!(loaded.generation, state.generation);
        assert_eq!(loaded.credential, state.credential);

        // A world-readable state file is refused rather than trusted.
        fs::set_permissions(&path, fs::Permissions::from_mode(0o644))?;
        assert!(load_enrollment(root.path()).is_err());
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600))?;

        // A planted link is neither read nor replaced as its target.
        let elsewhere = tempfile::tempdir()?;
        let target = elsewhere.path().join("enrollment.json");
        fs::write(&target, &fs::read(&path)?)?;
        fs::remove_file(&path)?;
        symlink(&target, &path)?;
        assert!(load_enrollment(root.path()).is_err());
        Ok(())
    }

    #[test]
    fn enrollment_reads_no_state_through_a_linked_parent() -> anyhow::Result<()> {
        let root = tempfile::tempdir()?;
        save_enrollment(
            root.path(),
            &Enrollment {
                origin: "https://runner.example/".into(),
                runner_id: runner_id()?,
                generation: 1,
                credential: new_credential(),
            },
        )?;
        let elsewhere = tempfile::tempdir()?;
        let moved = elsewhere.path().join(OUTBOUND_DIR);
        fs::rename(root.path().join(OUTBOUND_DIR), &moved)?;
        symlink(&moved, root.path().join(OUTBOUND_DIR))?;
        assert!(load_enrollment(root.path()).is_err());

        // The state root itself is a parent too.
        let outer = tempfile::tempdir()?;
        let real_root = outer.path().join("data");
        fs::create_dir(&real_root)?;
        save_enrollment(
            &real_root,
            &Enrollment {
                origin: "https://runner.example/".into(),
                runner_id: runner_id()?,
                generation: 2,
                credential: new_credential(),
            },
        )?;
        let linked_root = outer.path().join("linked");
        symlink(&real_root, &linked_root)?;
        assert!(load_enrollment(&linked_root).is_err());
        Ok(())
    }

    #[test]
    fn enrollment_requires_a_complete_valid_record() -> anyhow::Result<()> {
        let root = tempfile::tempdir()?;
        private_outbound_directory(root.path())?;
        let message = load_enrollment(root.path())
            .err()
            .map(|error| error.to_string());
        assert!(message.is_some_and(|message| message.contains("--enroll-outbound")));

        let path = enrollment_path(root.path());
        let credential = new_credential();
        let id = runner_id()?;
        for record in [
            // Uppercase credential is not the agreed wire shape.
            format!(
                "{{\"origin\":\"https://runner.example/\",\"runner_id\":\"{id}\",\"generation\":1,\"credential\":\"{}\"}}",
                "A".repeat(64)
            ),
            // A zero generation enrolled nothing.
            format!(
                "{{\"origin\":\"https://runner.example/\",\"runner_id\":\"{id}\",\"generation\":0,\"credential\":\"{credential}\"}}"
            ),
            // An unknown field is a different record, not a newer one.
            format!(
                "{{\"origin\":\"https://runner.example/\",\"runner_id\":\"{id}\",\"generation\":1,\"credential\":\"{credential}\",\"extra\":1}}"
            ),
        ] {
            fs::write(&path, record)?;
            fs::set_permissions(&path, fs::Permissions::from_mode(0o600))?;
            assert!(load_enrollment(root.path()).is_err());
        }
        Ok(())
    }

    #[test]
    fn terminal_stdin_is_refused_before_the_grant_is_read() {
        assert!(ensure_piped_stdin(false).is_ok());
        assert!(ensure_piped_stdin(true).is_err());
    }

    #[test]
    fn only_a_positive_matching_generation_counts_as_enrolled_and_healthy() {
        assert!(positive_generation(&RunnerGeneration { generation: 0 }).is_err());
        assert!(positive_generation(&RunnerGeneration { generation: -1 }).is_err());
        assert!(positive_generation(&RunnerGeneration { generation: 3 }).is_ok());
        assert!(matching_generation(3, &RunnerGeneration { generation: 3 }).is_ok());
        assert!(matching_generation(3, &RunnerGeneration { generation: 4 }).is_err());
        assert!(matching_generation(3, &RunnerGeneration { generation: 0 }).is_err());
    }

    #[test]
    fn a_stale_answer_or_competing_enroll_cannot_replace_newer_state() -> anyhow::Result<()> {
        let root = tempfile::tempdir()?;
        // The lock covers the whole request/write window, so two local
        // enrollments cannot interleave and a delayed answer has no window to
        // land in after a newer write.
        let held = lock_enrollment(root.path())?;
        assert!(lock_enrollment(root.path()).is_err());
        drop(held);
        drop(lock_enrollment(root.path())?);

        let stored = Enrollment {
            origin: "https://runner.example/".into(),
            runner_id: runner_id()?,
            generation: 6,
            credential: new_credential(),
        };
        for stale in [5, 6] {
            assert!(
                advancing_generation(Some(&stored), &RunnerGeneration { generation: stale })
                    .is_err()
            );
        }
        assert!(advancing_generation(Some(&stored), &RunnerGeneration { generation: 7 }).is_ok());
        assert!(advancing_generation(None, &RunnerGeneration { generation: 1 }).is_ok());

        let origin = test_origin()?;
        assert!(pinned_identity(Some(&stored), &origin, stored.runner_id).is_ok());
        assert!(pinned_identity(Some(&stored), &origin, Uuid::new_v4()).is_err());
        let other =
            https_origin("https://other.example").map_err(|error| anyhow::anyhow!("{error}"))?;
        assert!(pinned_identity(Some(&stored), &other, stored.runner_id).is_err());
        Ok(())
    }

    #[test]
    fn an_unrecognised_control_answer_echoes_no_response_content() {
        let body = br#"{"generation":"control-secret-marker"}"#;
        let message = decode_generation(body)
            .err()
            .map(|error| format!("{error:#}"));
        assert!(message.is_some_and(|message| !message.contains("control-secret-marker")));
        assert!(decode_generation(br#"{"generation":5}"#).is_ok());
    }

    #[tokio::test]
    async fn heartbeat_needs_enrolled_state_before_any_request() -> anyhow::Result<()> {
        let root = tempfile::tempdir()?;
        let error = run(Mode::Heartbeat, root.path())
            .await
            .err()
            .map(|error| format!("{error:#}"));
        assert!(error.is_some_and(|message| message.contains("--enroll-outbound")));
        Ok(())
    }

    /// A disposable loopback socket speaks no TLS. Enrollment against it must
    /// fail the verified handshake and leave no state behind, so a mistyped or
    /// hijacked origin cannot be mistaken for an enrolled runner.
    #[tokio::test]
    async fn untrusted_origin_cannot_enroll_or_store_state() -> anyhow::Result<()> {
        use std::net::TcpListener;

        let listener = TcpListener::bind(("127.0.0.1", 0))?;
        let address = listener.local_addr()?;
        let server = std::thread::spawn(move || {
            if let Ok((stream, _)) = listener.accept() {
                drop(stream);
            }
        });
        let root = tempfile::tempdir()?;
        let origin = https_origin(&format!("https://{address}"))
            .map_err(|error| anyhow::anyhow!("{error}"))?;
        let result = enroll(&origin, runner_id()?, &grant(), root.path()).await;
        assert!(result.is_err());
        assert!(!enrollment_path(root.path()).exists());
        server.join().ok();
        Ok(())
    }
}
