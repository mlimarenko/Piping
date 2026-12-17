//! Observability list-labels + alerts poller.
//!
//! Each tick queries Prometheus fleet vectors and bounded Zabbix host batches,
//! then caches attributed values per host so list reads make no external calls.
//! An independent alert phase queries the effective alert sources and caches
//! per-host active alerts the same way.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use chrono::Utc;
use sqlx::PgPool;
use uuid::Uuid;

use piping_inventory_domain::config::MonitoringConfig;
use piping_inventory_domain::errors::AppError;
use piping_inventory_domain::inventory::domain::DiscoveryHostFilters;
use piping_inventory_domain::inventory::infrastructure::persistence::SqlxDiscoveryRepository;
use piping_inventory_domain::observability::{EventFields, LogLevel, log_event};
use piping_inventory_domain::secrets::application::SecretStore;

use super::super::domain::alerts::{
    AlertProvider, HostAlert, alert_provider_for_source_type, correlate_alerts_by_host,
    parse_alerts_for_provider,
};
use super::super::domain::correlation::{
    build_host_correlation_index, correlation_label_for_source, correlation_match_for_source,
    demux_vector_by_host_label, is_list_capable_query,
};
use super::super::domain::host::{
    DiscoveryHost, MonitoringMetricDescriptor, MonitoringQuerySourceConfig,
    descriptor_native_ping_max_age_seconds, descriptor_native_ping_source_key,
    descriptor_query_type, descriptor_source_type, is_zabbix_source_type,
    native_ping_max_age_from_options, native_ping_source_key, source_type_matches_descriptor,
};
use super::super::domain::source::{
    NativePingSample, ResolvedMetricQuerySource, parse_native_ping_matrix,
    zabbix_envelope_sample_times, zabbix_max_age_seconds,
};
use super::super::infrastructure::persistence::{self, AlertSourceAssignment, HostScopeIds};
use super::super::infrastructure::providers::{
    ZABBIX_BATCH_HOST_LIMIT, ZabbixHostIdUse, fetch_active_alerts, fetch_latest_prometheus_metric,
    fetch_latest_zabbix_metrics, fetch_zabbix_trigger_hosts, metric_query_http_client,
    stable_zabbix_host_id,
};
use super::host_cache::{
    CachedHostAlerts, CachedHostLabels, CachedHostMetric, advance_observability_tick_cursor,
    alert_cache_generation, host_alerts_cache_key, host_labels_cache_key, read_host_labels,
};
use super::latest_scalar::{self, LatestScalar, ScalarKey};
use super::read_model::{
    assignment_matches_host, collect_scope_ids, enrich_hosts_with_monitoring,
    fetch_discovery_hosts, scope_precedence,
};
use super::source_resolution::resolve_metric_query_source;

/// Maximum hosts enumerated per poller tick.
const OBSERVABILITY_POLLER_HOST_FETCH_LIMIT: u32 = 5000;

/// Descriptors sampled for one host in one tick.
///
/// The per-host window for configured list metrics. The optional native ping
/// is sampled separately so it cannot lengthen this rotation.
const OBSERVABILITY_POLLER_WINDOW_SIZE: usize = 64;

/// The fair-window phase of one observability list-poll tick.
///
/// Every host is sampled at the same phase of its own selected list, so a
/// selection of `N` descriptors is visited completely over
/// `ceil(N / OBSERVABILITY_POLLER_WINDOW_SIZE)` ticks: a contiguous window of at
/// most 64 selected descriptors per tick, with no descriptor repeated inside a
/// window and none skipped across a cycle.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
struct TickWindow {
    cursor: u64,
}

impl TickWindow {
    fn at(cursor: u64) -> Self {
        Self { cursor }
    }

    /// The selected descriptors this tick samples for `host`, as
    /// `(read-model position, descriptor)` pairs in configured order. The
    /// position is the order the read model and the cache payload use.
    fn selected<'a>(
        &self,
        host: &'a DiscoveryHost,
    ) -> impl Iterator<Item = (usize, &'a MonitoringMetricDescriptor)> {
        let configured_count = host.monitoring.configured_list_metrics().count();
        let (start, len) = selected_window_bounds(configured_count, self.cursor);
        let ping = host
            .monitoring
            .list_ping
            .iter()
            .filter(|descriptor| descriptor_native_ping_source_key(descriptor).is_some())
            .map(move |descriptor| (configured_count, descriptor));
        host.monitoring
            .configured_list_metrics()
            .enumerate()
            .skip(start)
            .take(len)
            .chain(ping)
    }
}

/// The half-open range of selected positions one tick samples.
///
/// A non-multiple tail is shorter; an empty selection samples nothing.
fn selected_window_bounds(selected_count: usize, cursor: u64) -> (usize, usize) {
    if selected_count == 0 {
        return (0, 0);
    }
    let window_count = selected_count.div_ceil(OBSERVABILITY_POLLER_WINDOW_SIZE);
    let phase =
        usize::try_from(cursor % u64::try_from(window_count).unwrap_or(u64::MAX)).unwrap_or(0);
    let start = phase.saturating_mul(OBSERVABILITY_POLLER_WINDOW_SIZE);
    let len = selected_count
        .saturating_sub(start)
        .min(OBSERVABILITY_POLLER_WINDOW_SIZE);
    (start, len)
}

/// Maximum cached alerts retained per host per tick (bounds the Redis payload
/// and the per-host alert list shipped to the browser).
const OBSERVABILITY_POLLER_MAX_ALERTS_PER_HOST: usize = 64;

/// A distinct fleet query to execute once and demux across hosts.
#[derive(Debug, Clone)]
struct DistinctListQuery {
    source_type: String,
    query_type: String,
    value_type: Option<String>,
    query: String,
    /// Present only for the synthetic native list-ping descriptor. It is part
    /// of the query identity so an ordinary registered query with identical
    /// text is a separate group and a separate cache identity.
    native_ping_max_age_seconds: Option<u64>,
}

/// A fleet query paired with the effective source and hosts that selected it.
///
/// The same `(source_type, query)` may occur more than once when different
/// host scopes resolve to different source URLs. Each group is queried once,
/// and its result is correlated only within `host_ids`.
#[derive(Debug, Clone)]
struct ScopedListQuery {
    query: DistinctListQuery,
    source: Option<MonitoringQuerySourceConfig>,
    source_identity: String,
    identity: SourceIdentity,
    host_ids: Vec<Uuid>,
}

type CachedMetricsByHost = HashMap<Uuid, BTreeMap<usize, CachedHostMetric>>;
type ScalarProjection = HashMap<(Uuid, Uuid), (ScalarKey, Option<LatestScalar>)>;

/// Report one recurring source failure again after this many consecutive
/// failed ticks. The first failure of a streak always reports, so a source that
/// goes down and stays down costs one line per ten ticks instead of one per
/// tick, while a fresh outage is never hidden behind an old one.
pub const SOURCE_FAILURE_REPEAT_EVERY: u64 = 10;

/// Bounded infrastructure stages that are not an external source configuration.
///
/// Every variant is a fixed poller operation; none carries a URL, host or
/// caller-supplied string.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum SourceStage {
    AlertGeneration,
    AlertAssignments,
    ScalarWrite,
    CacheSerialize,
    CacheWrite,
    AlertCacheSerialize,
    AlertCacheWrite,
    ZabbixUnconfigured,
}

impl SourceStage {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::AlertGeneration => "alert_generation",
            Self::AlertAssignments => "alert_assignments",
            Self::ScalarWrite => "scalar_write",
            Self::CacheSerialize => "cache_serialize",
            Self::CacheWrite => "cache_write",
            Self::AlertCacheSerialize => "alert_cache_serialize",
            Self::AlertCacheWrite => "alert_cache_write",
            Self::ZabbixUnconfigured => "zabbix_unconfigured",
        }
    }
}

/// Stable identity of one polled configuration or bounded stage.
///
/// Two sources of the same type are distinct subjects because the identity is
/// the opaque persisted id, not the human source type. No URL, options,
/// credential reference, host id or query text is part of the key.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum SourceIdentity {
    /// `monitoring_query_source.id` of a metric source.
    QuerySource(Uuid),
    /// `monitoring_alert_source.id` of an alert source.
    AlertSource(Uuid),
    /// Settings/default metric source that has no persisted row. There is at
    /// most one default per source type, so the type is a bounded fallback.
    DefaultQuerySource(String),
    /// Fixed infrastructure stage.
    Stage(SourceStage),
}

impl SourceIdentity {
    /// Stable, bounded key for the health registry, logs and noise budget.
    /// Contains the opaque id, never a URL, options or credential reference.
    pub fn source_key(&self) -> String {
        match self {
            Self::QuerySource(id) => format!("query_source:{id}"),
            Self::AlertSource(id) => format!("alert_source:{id}"),
            Self::DefaultQuerySource(source_type) => {
                format!("default_query_source:{}", source_type.to_ascii_lowercase())
            }
            Self::Stage(stage) => format!("stage:{}", stage.as_str()),
        }
    }
}

/// Fixed failure code owned by the failing operation. No error text, exception,
/// URL, response body or credential is carried into the log signal.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum SourceFailureReason {
    HttpClient,
    HttpRequest,
    SourceResolution,
    SourceUnavailable,
    ZabbixQuery,
    ZabbixMapping,
    CacheSerialize,
    CacheWrite,
    ScalarWrite,
    AlertGeneration,
    AlertAssignments,
    AlertCacheSerialize,
    AlertCacheWrite,
}

impl SourceFailureReason {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::HttpClient => "http_client",
            Self::HttpRequest => "http_request",
            Self::SourceResolution => "source_resolution",
            Self::SourceUnavailable => "source_unavailable",
            Self::ZabbixQuery => "zabbix_query",
            Self::ZabbixMapping => "zabbix_mapping",
            Self::CacheSerialize => "cache_serialize",
            Self::CacheWrite => "cache_write",
            Self::ScalarWrite => "scalar_write",
            Self::AlertGeneration => "alert_generation",
            Self::AlertAssignments => "alert_assignments",
            Self::AlertCacheSerialize => "alert_cache_serialize",
            Self::AlertCacheWrite => "alert_cache_write",
        }
    }
}

/// Failures observed for one identity in a single tick.
///
/// `occurrences` counts failed fetches; `reason` is the first fixed code. No
/// raw error text is stored, so no URL, secret or response body can reach the
/// signal.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SourceFailure {
    pub source_type: String,
    pub reason: SourceFailureReason,
    pub occurrences: usize,
}

/// Accumulates per-source facts during one tick.
///
/// The poller only records completed fetches/writes and fixed failures; the
/// worker loop owns cross-tick health and writes the failure/recovery events.
/// That keeps one writer of the signal and lets the tick still report every
/// other source it managed to poll.
#[derive(Debug, Default)]
struct SourceFailureRecorder {
    completed: BTreeMap<SourceIdentity, String>,
    failures: BTreeMap<SourceIdentity, SourceFailure>,
}

impl SourceFailureRecorder {
    /// Record a completed fetch or write. Only this makes a source eligible for
    /// recovery: a skipped, cached-miss or unresolved source completes nothing.
    fn completed(&mut self, identity: SourceIdentity, source_type: &str) {
        self.completed
            .insert(identity, source_type.to_ascii_lowercase());
    }

    fn fail(&mut self, identity: SourceIdentity, source_type: &str, reason: SourceFailureReason) {
        let failure = self
            .failures
            .entry(identity)
            .or_insert_with(|| SourceFailure {
                source_type: source_type.to_ascii_lowercase(),
                reason,
                occurrences: 0,
            });
        failure.occurrences += 1;
    }

    fn finish(self, summary: &mut ObservabilityPollSummary) {
        summary.completed_sources = self.completed;
        summary.source_failures = self.failures;
    }
}

/// Summary of a single poller tick, returned to the worker loop for logging.
#[derive(Debug, Clone, Default)]
pub struct ObservabilityPollSummary {
    pub hosts_scanned: usize,
    pub distinct_queries: usize,
    pub cache_keys_written: usize,
    pub skipped_templated: usize,
    pub alert_sources_queried: usize,
    pub alert_cache_keys_written: usize,
    /// Identities with at least one completed fetch/write this tick, keyed to
    /// their bounded source type for the outcome metric.
    pub completed_sources: BTreeMap<SourceIdentity, String>,
    /// Per-identity failures collapsed for this tick.
    pub source_failures: BTreeMap<SourceIdentity, SourceFailure>,
    /// Effective query-source ids loaded for the complete (non-truncated) host
    /// catalog. `None` means the catalog cannot prove absence, so the registry
    /// must keep every identity.
    pub known_query_source_ids: Option<BTreeSet<Uuid>>,
    /// Effective alert-source ids from the same complete catalog. `None` means
    /// the alert catalog was not loaded or cannot prove absence.
    pub known_alert_source_ids: Option<BTreeSet<Uuid>>,
}

impl ObservabilityPollSummary {
    /// Whether every source this tick touched answered successfully.
    pub fn is_healthy(&self) -> bool {
        self.source_failures.is_empty()
    }

    /// One bounded outcome per actually attempted identity; a failure in the
    /// same tick wins over a success of the same identity.
    ///
    /// Infrastructure stages share the fixed `infrastructure` label: their
    /// concrete name belongs to the transition log, not to the metric, so the
    /// metric cannot grow a series from a stage or descriptor string.
    pub fn source_outcomes(&self) -> Vec<(&str, &'static str)> {
        let mut outcomes = BTreeMap::<&SourceIdentity, (&str, &'static str)>::new();
        for (identity, source_type) in &self.completed_sources {
            outcomes.insert(identity, (metric_source_type(identity, source_type), "ok"));
        }
        for (identity, failure) in &self.source_failures {
            outcomes.insert(
                identity,
                (metric_source_type(identity, &failure.source_type), "failed"),
            );
        }
        outcomes.into_values().collect()
    }
}

fn metric_source_type<'a>(identity: &SourceIdentity, source_type: &'a str) -> &'a str {
    if matches!(identity, SourceIdentity::Stage(_)) {
        "infrastructure"
    } else {
        source_type
    }
}

/// Cross-tick source health owned by the poller worker loop.
///
/// Bounded by the number of distinct configured sources and fixed stages; it
/// stores no URLs, hosts or error text. A source stays degraded while it keeps
/// failing even when other sources are healthy, and it is only declared
/// recovered after a tick in which the same identity completed a fetch/write.
#[derive(Debug, Default)]
pub struct SourceHealthRegistry {
    failing: BTreeMap<SourceIdentity, FailingSource>,
}

#[derive(Debug, Clone)]
struct FailingSource {
    source_type: String,
    consecutive_failures: u64,
}

/// A health transition worth logging exactly once.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SourceHealthTransition {
    /// First failure of a streak, or a bounded repeat report.
    Failed {
        identity: SourceIdentity,
        source_type: String,
        reason: SourceFailureReason,
        consecutive_failures: u64,
        occurrences: usize,
    },
    /// The same identity completed a fetch/write after a failure streak.
    Recovered {
        identity: SourceIdentity,
        source_type: String,
        consecutive_failures: u64,
    },
}

impl SourceHealthTransition {
    pub const fn event_name(&self) -> &'static str {
        match self {
            Self::Failed { .. } => "monitoring.observability.list_poll.source_failed",
            Self::Recovered { .. } => "monitoring.observability.list_poll.source_recovered",
        }
    }

    pub const fn status(&self) -> &'static str {
        match self {
            Self::Failed { .. } => "failed",
            Self::Recovered { .. } => "recovered",
        }
    }

    pub fn identity(&self) -> &SourceIdentity {
        match self {
            Self::Failed { identity, .. } | Self::Recovered { identity, .. } => identity,
        }
    }

    pub fn source_type(&self) -> &str {
        match self {
            Self::Failed { source_type, .. } | Self::Recovered { source_type, .. } => source_type,
        }
    }

    pub fn source_key(&self) -> String {
        self.identity().source_key()
    }

    pub const fn consecutive_failures(&self) -> u64 {
        match self {
            Self::Failed {
                consecutive_failures,
                ..
            }
            | Self::Recovered {
                consecutive_failures,
                ..
            } => *consecutive_failures,
        }
    }

    pub fn reason(&self) -> Option<SourceFailureReason> {
        match self {
            Self::Failed { reason, .. } => Some(*reason),
            Self::Recovered { .. } => None,
        }
    }

    /// The bounded context carried by the log event.
    ///
    /// Only the identity key, bounded source type, fixed reason code and
    /// counters: stable across sources and free of URLs, credentials, host ids
    /// and freeform error text.
    pub fn context(&self) -> BTreeMap<String, String> {
        let mut context = BTreeMap::new();
        context.insert("source_type".to_string(), self.source_type().to_string());
        context.insert("source_key".to_string(), self.source_key());
        context.insert(
            "consecutive_failures".to_string(),
            self.consecutive_failures().to_string(),
        );
        if let Self::Failed {
            reason,
            occurrences,
            ..
        } = self
        {
            context.insert("reason".to_string(), reason.as_str().to_string());
            context.insert("failures_in_tick".to_string(), occurrences.to_string());
        }
        context
    }
}

impl SourceHealthRegistry {
    /// Fold one tick's facts into the registry and return the transitions that
    /// deserve a log line.
    ///
    /// Failures report on the first failed tick and then once every
    /// [`SOURCE_FAILURE_REPEAT_EVERY`] consecutive failed ticks. Recovery is
    /// reported only when the same identity completed a fetch/write this tick
    /// and has no failure; a source skipped by the host window, resolved from a
    /// negative cache, or not written keeps its degraded state.
    pub fn observe(&mut self, summary: &ObservabilityPollSummary) -> Vec<SourceHealthTransition> {
        let mut transitions = Vec::new();
        for (identity, failure) in &summary.source_failures {
            let state = self
                .failing
                .entry(identity.clone())
                .or_insert_with(|| FailingSource {
                    source_type: failure.source_type.clone(),
                    consecutive_failures: 0,
                });
            state.consecutive_failures = state.consecutive_failures.saturating_add(1);
            let consecutive = state.consecutive_failures;
            if consecutive == 1 || consecutive.is_multiple_of(SOURCE_FAILURE_REPEAT_EVERY) {
                transitions.push(SourceHealthTransition::Failed {
                    identity: identity.clone(),
                    source_type: state.source_type.clone(),
                    reason: failure.reason,
                    consecutive_failures: consecutive,
                    occurrences: failure.occurrences,
                });
            }
        }

        for identity in summary.completed_sources.keys() {
            if summary.source_failures.contains_key(identity) {
                continue;
            }
            if let Some(state) = self.failing.remove(identity) {
                transitions.push(SourceHealthTransition::Recovered {
                    identity: identity.clone(),
                    source_type: state.source_type,
                    consecutive_failures: state.consecutive_failures,
                });
            }
        }
        transitions
    }

    /// State after folding a tick, for the tick-level log.
    ///
    /// `is_healthy` is false while any identity is still degraded, including
    /// one the current host window did not attempt. That is what keeps a
    /// skipped source from being displayed as `ok`.
    pub fn snapshot(&self) -> SourceHealthSnapshot {
        let source_types = self
            .failing
            .values()
            .map(|state| state.source_type.clone())
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect();
        SourceHealthSnapshot {
            is_healthy: self.failing.is_empty(),
            failing_sources: self.failing.len(),
            source_types,
        }
    }

    /// Drop identities that the complete effective catalog proved gone.
    ///
    /// Only persisted query/alert ids are eligible, and only when the tick
    /// loaded a non-truncated catalog. A skipped window keeps its entry; this is
    /// not a recovery and emits no transition. Stages and settings fallbacks are
    /// never catalog-pruned.
    pub fn retain_known_catalog(&mut self, summary: &ObservabilityPollSummary) {
        if let Some(known) = &summary.known_query_source_ids {
            self.failing.retain(|identity, _| match identity {
                SourceIdentity::QuerySource(id) => known.contains(id),
                _ => true,
            });
        }
        if let Some(known) = &summary.known_alert_source_ids {
            self.failing.retain(|identity, _| match identity {
                SourceIdentity::AlertSource(id) => known.contains(id),
                _ => true,
            });
        }
    }
}

/// Bounded tick-level health facts, safe for log fields: no ids, URLs or error
/// text. The per-identity ids stay in the transition events.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SourceHealthSnapshot {
    pub is_healthy: bool,
    pub failing_sources: usize,
    pub source_types: Vec<String>,
}

/// Run one observability list-labels poller tick.
///
/// Enumerates in-scope hosts, collects distinct list-capable metric queries,
/// executes each distinct (source, query) once, demultiplexes the result by
/// the source's correlation label, and writes per-host cached values to Redis
/// with a TTL of `3 * interval_seconds`. Never lets one bad source abort the
/// whole tick — per-source errors are recorded in the summary and skipped.
pub async fn poll_observability_list_metrics(
    db_pool: &PgPool,
    redis: &redis::aio::ConnectionManager,
    discovery: &SqlxDiscoveryRepository,
    secret_store: &dyn SecretStore,
    monitoring_config: &MonitoringConfig,
) -> Result<ObservabilityPollSummary, AppError> {
    let mut summary = ObservabilityPollSummary::default();
    let mut failures = SourceFailureRecorder::default();
    let tick_generation = latest_scalar::generation(db_pool).await?;
    let alert_generation_stage = SourceIdentity::Stage(SourceStage::AlertGeneration);
    let alert_generation = match alert_cache_generation(db_pool).await {
        Ok(value) => {
            failures.completed(alert_generation_stage.clone(), "alert_generation");
            Some(value)
        }
        Err(_) => {
            failures.fail(
                alert_generation_stage,
                "alert_generation",
                SourceFailureReason::AlertGeneration,
            );
            None
        }
    };
    let tick_started_at = Utc::now();
    let mut redis = redis.clone();
    // One shared cursor makes the per-host windows fair across ticks. It is the
    // only scheduling state: no per-host bookkeeping, no second sampler.
    let window = TickWindow::at(advance_observability_tick_cursor(&mut redis).await?);

    let filters = DiscoveryHostFilters {
        fetch_limit: OBSERVABILITY_POLLER_HOST_FETCH_LIMIT,
        ..DiscoveryHostFilters::host_only()
    };
    // Unfiltered fleet read: the poller is trusted infrastructure caching for
    // everyone; per-caller row visibility applies where the cache is READ.
    let raw_hosts = fetch_discovery_hosts(discovery, &filters, None).await?;
    let hosts = enrich_hosts_with_monitoring(db_pool, monitoring_config, raw_hosts).await?;
    summary.hosts_scanned = hosts.len();
    // The enriched hosts are the poller's authoritative effective catalog. A
    // truncated fleet cannot prove that an absent source was removed, so only a
    // complete read may prune stale health identities.
    if hosts.len() < OBSERVABILITY_POLLER_HOST_FETCH_LIMIT as usize {
        summary.known_query_source_ids = Some(
            hosts
                .iter()
                .flat_map(|host| host.monitoring.query_sources.iter())
                .filter_map(|source| source.query_source_id)
                .collect(),
        );
    }

    let (scoped_queries, skipped) = collect_scoped_list_queries(&hosts, window);
    summary.skipped_templated += skipped.templated;

    if summary.skipped_templated > 0 {
        log_observability_poller_debug(
            "monitoring.observability.list_poll.skipped_templated",
            summary.skipped_templated,
        );
    }

    summary.distinct_queries = scoped_queries.len();
    // Execute each distinct query once and accumulate per-host metric values.
    let mut per_host = CachedMetricsByHost::new();
    let mut scalars = ScalarProjection::new();
    let mut resolved_sources = HashMap::<String, Option<ResolvedMetricQuerySource>>::new();
    let mut failed_zabbix_sources = HashSet::new();
    // Index hosts by id so an attributed metric can be enriched with that
    // host's descriptor display fields (per-set `label_override`/`unit_override`
    // make the descriptor host-specific).
    let host_by_id: HashMap<Uuid, &DiscoveryHost> =
        hosts.iter().map(|host| (host.host_id, host)).collect();

    for scoped_query in &scoped_queries {
        if is_zabbix_source_type(&scoped_query.query.source_type) {
            if failed_zabbix_sources.contains(&scoped_query.source_identity) {
                continue;
            }
            let Some(source) = resolve_list_query_source(
                scoped_query,
                monitoring_config,
                secret_store,
                &mut resolved_sources,
                &mut failures,
            )
            .await
            else {
                continue;
            };
            match poll_zabbix_list_query(scoped_query, &source, &host_by_id, window).await {
                Ok((metrics, projected)) => {
                    failures.completed(scoped_query.identity.clone(), &source.source_type);
                    for (host_id, metrics) in metrics {
                        per_host.entry(host_id).or_default().extend(metrics);
                    }
                    scalars.extend(projected);
                }
                Err(_) => {
                    failures.fail(
                        scoped_query.identity.clone(),
                        &source.source_type,
                        SourceFailureReason::ZabbixQuery,
                    );
                    failed_zabbix_sources.insert(scoped_query.source_identity.clone());
                }
            }
            continue;
        }
        let Some((source, prom_json)) = fetch_list_query_metric(
            scoped_query,
            monitoring_config,
            secret_store,
            &mut resolved_sources,
            &mut failures,
        )
        .await
        else {
            continue;
        };

        let label = correlation_label_for_source(&source.options);
        let match_strategy = correlation_match_for_source(&source.options);
        let scoped_hosts = scoped_query
            .host_ids
            .iter()
            .filter_map(|host_id| host_by_id.get(host_id).copied())
            .cloned()
            .collect::<Vec<_>>();
        let host_index = build_host_correlation_index(&scoped_hosts, &match_strategy);

        if let Some(max_age_seconds) = scoped_query.query.native_ping_max_age_seconds {
            cache_native_ping_metrics(
                &scoped_query.query,
                &prom_json,
                &label,
                &scoped_hosts,
                window,
                max_age_seconds,
                &mut per_host,
            );
            continue;
        }

        project_correlated_scalars(
            scoped_query,
            &prom_json,
            &label,
            &match_strategy,
            &scoped_hosts,
            monitoring_config.list_poll_interval_ms,
            window,
            &mut scalars,
        );

        cache_correlated_metrics(
            &scoped_query.query,
            demux_vector_by_host_label(&prom_json, &label),
            &host_index,
            &host_by_id,
            window,
            &mut per_host,
        );
    }

    let (scalar_keys, scalar_values): (Vec<_>, Vec<_>) = scalars.into_values().unzip();
    let scalar_values = scalar_values.into_iter().flatten().collect::<Vec<_>>();
    // Always run the write, even with no keys: it is what purges an expired or
    // previous-generation scalar. A purge-only pass or a lost generation race
    // is not a completed scalar write and must not clear a degraded stage.
    let stage = SourceIdentity::Stage(SourceStage::ScalarWrite);
    match latest_scalar::write(
        db_pool,
        tick_generation,
        tick_started_at,
        &scalar_keys,
        &scalar_values,
    )
    .await
    {
        Ok(committed) => {
            if scalar_write_completed(committed, !scalar_keys.is_empty()) {
                failures.completed(stage, "scalar_write");
            }
        }
        Err(_) => {
            failures.fail(stage, "scalar_write", SourceFailureReason::ScalarWrite);
        }
    }

    let interval_secs = (monitoring_config.list_poll_interval_ms / 1000).max(1);
    // 6× interval keeps the cache key alive across a missed poller tick (e.g.
    // a transiently failing source) so the read endpoint never serves an
    // empty/stale entry while metrics are merely between refreshes.
    let ttl_secs = interval_secs.saturating_mul(6);
    let now = Utc::now();
    let updated_at = now.to_rfc3339();
    // Merge, never overwrite: a host's payload must keep the values sampled in
    // earlier ticks, because this tick only resolved one window of its
    // selection. One MGET reads every previous payload of the write set.
    let write_host_ids = per_host.keys().copied().collect::<Vec<_>>();
    let previous_payloads = read_host_labels(&mut redis, &write_host_ids).await?;
    let mut previous_by_host: HashMap<Uuid, CachedHostLabels> = write_host_ids
        .iter()
        .copied()
        .zip(previous_payloads)
        .filter_map(|(host_id, payload)| payload.map(|payload| (host_id, payload)))
        .collect();
    // Serialize every payload first, then write through pipelined `SETEX`
    // batches: one Redis round trip per few hundred keys instead of one per
    // host. At the poller's 5,000-host cap that is ~10 round trips per phase
    // per tick instead of up to 5,000 sequential writes, every tick.
    let mut cache_entries = Vec::with_capacity(per_host.len());
    for (host_id, fresh) in per_host {
        let Some(host) = host_by_id.get(&host_id) else {
            continue;
        };
        let previous = previous_by_host.remove(&host_id);
        let payload = CachedHostLabels {
            metrics: merge_cached_metrics(host, previous.as_ref(), fresh, now, interval_secs),
            updated_at: updated_at.clone(),
        };
        match serde_json::to_string(&payload) {
            Ok(serialized) => {
                failures.completed(
                    SourceIdentity::Stage(SourceStage::CacheSerialize),
                    "cache_serialize",
                );
                cache_entries.push((host_labels_cache_key(host_id), serialized));
            }
            Err(_) => {
                failures.fail(
                    SourceIdentity::Stage(SourceStage::CacheSerialize),
                    "cache_serialize",
                    SourceFailureReason::CacheSerialize,
                );
            }
        }
    }
    summary.cache_keys_written += report_cache_write_results(
        SourceIdentity::Stage(SourceStage::CacheWrite),
        "cache_write",
        SourceFailureReason::CacheWrite,
        piping_inventory_domain::cache::redis::cache::set_many(
            &mut redis,
            &cache_entries,
            ttl_secs,
        )
        .await,
        &mut failures,
    );

    // Independent, resilient alert phase: a failure here never affects the
    // metrics cache write above and never aborts the tick.
    poll_observability_alerts(ObservabilityAlertPoll {
        db_pool,
        generation: alert_generation,
        secret_store,
        monitoring_config,
        hosts: &hosts,
        redis: &mut redis,
        ttl_secs,
        updated_at: &updated_at,
        summary: &mut summary,
        failures: &mut failures,
    })
    .await;

    failures.finish(&mut summary);
    Ok(summary)
}

fn matches_list_query(descriptor: &MonitoringMetricDescriptor, query: &DistinctListQuery) -> bool {
    descriptor.show_in_list
        && descriptor.query == query.query
        && descriptor_source_type(descriptor).eq_ignore_ascii_case(&query.source_type)
        && descriptor_query_type(descriptor) == query.query_type
        && descriptor_native_ping_max_age_seconds(descriptor) == query.native_ping_max_age_seconds
        && (!is_zabbix_source_type(&query.source_type) || descriptor.value_type == query.value_type)
}

fn cached_descriptor_value(
    descriptor: &MonitoringMetricDescriptor,
    value: serde_json::Value,
) -> CachedHostMetric {
    CachedHostMetric {
        metric_query_id: descriptor.metric_query_id,
        source_type: descriptor.source_type.clone(),
        query_type: descriptor.query_type.clone(),
        query: descriptor.query.clone(),
        value,
        label: descriptor.label.clone(),
        unit: descriptor.unit.clone(),
        value_type: descriptor.value_type.clone(),
        widget_type: descriptor.widget_type.clone(),
        list_render: descriptor.list_render.clone(),
        options: descriptor.options.clone(),
        category: descriptor.category.clone(),
        semantic: descriptor.semantic.clone(),
        // A Prometheus-compatible series carries no native clock, so both stay
        // null: the payload age is the only freshness signal, never a fetch
        // time invented at cache-write time.
        observed_at: None,
        expires_at: None,
        // Stamped by the merge that writes this fresh window.
        cached_at: None,
    }
}

async fn poll_zabbix_list_query(
    scoped: &ScopedListQuery,
    source: &ResolvedMetricQuerySource,
    host_by_id: &HashMap<Uuid, &DiscoveryHost>,
    window: TickWindow,
) -> Result<(CachedMetricsByHost, ScalarProjection), String> {
    let client = metric_query_http_client(source.pinned_resolution.as_ref())?;
    let hosts = scoped
        .host_ids
        .iter()
        .filter_map(|id| host_by_id.get(id).copied())
        .cloned()
        .collect::<Vec<_>>();
    let Some(descriptor) = hosts
        .iter()
        .flat_map(|host| window.selected(host).map(|(_, descriptor)| descriptor))
        .find(|descriptor| matches_list_query(descriptor, &scoped.query))
    else {
        return Ok((HashMap::new(), HashMap::new()));
    };
    let ttl = chrono::Duration::seconds(zabbix_max_age_seconds(&source.options)? as i64);
    let mut metrics = CachedMetricsByHost::new();
    let mut scalars = ScalarProjection::new();
    for batch in hosts.chunks(ZABBIX_BATCH_HOST_LIMIT) {
        let response = fetch_latest_zabbix_metrics(&client, source, descriptor, batch).await?;
        if response.len() != batch.len()
            || batch
                .iter()
                .any(|host| !response.contains_key(&host.host_id))
        {
            return Err("Zabbix batch did not account for every requested host".to_string());
        }
        let now = Utc::now();
        for host in batch {
            let value = response
                .get(&host.host_id)
                .and_then(|result| result.as_ref().ok())
                .map(|(value, _)| value);
            project_zabbix_host_metric(
                &scoped.query,
                host,
                value,
                now,
                ttl,
                window,
                &mut metrics,
                &mut scalars,
            );
        }
    }
    Ok((metrics, scalars))
}

fn project_zabbix_host_metric(
    query: &DistinctListQuery,
    host: &DiscoveryHost,
    value: Option<&serde_json::Value>,
    now: chrono::DateTime<Utc>,
    ttl: chrono::Duration,
    window: TickWindow,
    metrics: &mut CachedMetricsByHost,
    scalars: &mut ScalarProjection,
) {
    // An authoritative missing/invalid mapping clears old values, unlike a transport failure.
    let cache = metrics.entry(host.host_id).or_default();
    let source_id = host
        .monitoring
        .query_sources
        .iter()
        .find(|source| source_type_matches_descriptor(&source.source_type, &query.source_type))
        .and_then(|source| source.query_source_id);
    let attributed = value.filter(|value| {
        value.get("provider").and_then(|value| value.as_str()) == Some("zabbix")
            && value
                .pointer("/host/piping_host_id")
                .and_then(|value| value.as_str())
                .and_then(|value| Uuid::parse_str(value).ok())
                == Some(host.host_id)
    });
    let sample_times = attributed.and_then(|value| zabbix_envelope_sample_times(value, ttl, now));
    let series = sample_times.and_then(|(observed_at, _)| {
        let raw = attributed?.get("value")?.as_str()?;
        if raw.len() > 4096 {
            return None;
        }
        Some(serde_json::json!({"value": [observed_at.timestamp(), raw]}))
    });
    for (order, descriptor) in window
        .selected(host)
        .filter(|(_, descriptor)| matches_list_query(descriptor, query))
    {
        let valid_value = series.as_ref().is_some_and(|_| {
            value
                .and_then(|value| value.get("value"))
                .and_then(|raw| raw.as_str())
                .is_some_and(|raw| {
                    matches!(descriptor.value_type.as_deref(), Some("text" | "log"))
                        || raw.parse::<f64>().is_ok_and(|number| number.is_finite())
                })
        });
        if valid_value && let Some(value) = value {
            let mut metric = cached_descriptor_value(descriptor, value.clone());
            // Preserve the source's own sample clock and expiry: a Zabbix value
            // is already old when it is fetched, and the cache must not present
            // the fetch time as its observation time.
            if let Some((observed_at, expires_at)) = sample_times {
                metric.observed_at = Some(observed_at.to_rfc3339());
                metric.expires_at = Some(expires_at.to_rfc3339());
            }
            cache.insert(order, metric);
        }
        let key = descriptor
            .metric_query_id
            .and_then(|metric_query_id| match host.kind.as_str() {
                "device" => Some(ScalarKey {
                    device_id: Some(host.host_id),
                    virtual_machine_id: None,
                    metric_query_id,
                }),
                "virtual_machine" => Some(ScalarKey {
                    device_id: None,
                    virtual_machine_id: Some(host.host_id),
                    metric_query_id,
                }),
                _ => None,
            });
        if let Some(key) = key {
            let scalar = source_id
                .zip(series.as_ref())
                .and_then(|(source_id, series)| {
                    scalar_from_series(&key, source_id, descriptor, series, now, ttl)
                });
            scalars.insert((host.host_id, key.metric_query_id), (key, scalar));
        }
    }
}

/// Identity that decides whether a previous cached metric survives a merge.
///
/// Same rule the read model applies: a persisted `metric_query_id` owns the
/// identity. An id-less descriptor is identified by source family (Prometheus
/// and VictoriaMetrics are one expression family), query type, query text,
/// value type and display label — the cached payload carries no separate name,
/// so the label is the display fallback on both sides.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
enum CachedMetricIdentity {
    Persistent(Uuid),
    Structural {
        source_family: String,
        query_type: String,
        query: String,
        value_type: String,
        label: String,
        /// Present only for the synthetic native list-ping descriptor, so an
        /// ordinary id-less descriptor with identical text cannot collide.
        native_ping_max_age_seconds: Option<u64>,
    },
}

fn metric_source_family(source_type: Option<&str>) -> String {
    let source_type = source_type
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("prometheus");
    if super::super::domain::host::is_prometheus_compatible_source_type(source_type) {
        "prometheus".to_string()
    } else {
        source_type.to_ascii_lowercase()
    }
}

fn metric_value_type_family(value_type: Option<&str>) -> String {
    value_type
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_ascii_lowercase)
        .unwrap_or_else(|| "auto".to_string())
}

fn structural_metric_identity(
    source_type: Option<&str>,
    query_type: &str,
    query: &str,
    value_type: Option<&str>,
    label: Option<&str>,
    native_ping_max_age_seconds: Option<u64>,
) -> CachedMetricIdentity {
    CachedMetricIdentity::Structural {
        source_family: metric_source_family(source_type),
        query_type: query_type.trim().to_ascii_lowercase(),
        query: query.to_string(),
        value_type: metric_value_type_family(value_type),
        label: label.map(str::trim).unwrap_or_default().to_string(),
        native_ping_max_age_seconds,
    }
}

fn descriptor_identity(descriptor: &MonitoringMetricDescriptor) -> CachedMetricIdentity {
    if let Some(metric_query_id) = descriptor.metric_query_id {
        return CachedMetricIdentity::Persistent(metric_query_id);
    }
    structural_metric_identity(
        Some(descriptor_source_type(descriptor)),
        descriptor_query_type(descriptor),
        &descriptor.query,
        descriptor.value_type.as_deref(),
        descriptor.label.as_deref(),
        descriptor_native_ping_max_age_seconds(descriptor),
    )
}

fn cached_metric_identity(metric: &CachedHostMetric) -> CachedMetricIdentity {
    if let Some(metric_query_id) = metric.metric_query_id {
        return CachedMetricIdentity::Persistent(metric_query_id);
    }
    structural_metric_identity(
        metric.source_type.as_deref(),
        metric.query_type.as_deref().unwrap_or_default(),
        &metric.query,
        metric.value_type.as_deref(),
        metric.label.as_deref(),
        native_ping_max_age_from_options(&metric.options),
    )
}

/// Merge this tick's fresh window into the host's previous payload.
///
/// The payload is the host's whole configured selection, not one tick's window:
/// previous metrics are retained while their descriptor is still selected and
/// `show_in_list`, dropped when it is not, and overlaid by the fresh value with
/// the same identity. A metric sampled in an earlier tick therefore keeps its
/// value (and its source-native timestamps) while this tick refreshes another
/// window. The result follows the descriptor's configured order.
///
/// Retention bounds the "retained" half: one full window rotation plus the
/// existing 6× payload TTL, measured on each metric's own `cached_at`. Without
/// it, a value whose source stopped answering would stay evergreen as long as
/// any other window kept the payload fresh. This is cache age only — native
/// `observed_at`/`expires_at` are never synthesized from it.
fn merge_cached_metrics(
    host: &DiscoveryHost,
    previous: Option<&CachedHostLabels>,
    mut fresh: BTreeMap<usize, CachedHostMetric>,
    now: chrono::DateTime<Utc>,
    interval_secs: u64,
) -> Vec<CachedHostMetric> {
    let selected_count = host.monitoring.configured_list_metrics().count();
    let rotation_ticks = selected_count.div_ceil(OBSERVABILITY_POLLER_WINDOW_SIZE);
    let retention = chrono::Duration::seconds(
        i64::try_from(
            interval_secs.saturating_mul(u64::try_from(rotation_ticks + 6).unwrap_or(u64::MAX)),
        )
        .unwrap_or(i64::MAX),
    );
    let retention_cutoff = now - retention;
    let fresh_at = now.to_rfc3339();

    let mut previous_by_identity: HashMap<CachedMetricIdentity, CachedHostMetric> = previous
        .map(|payload| {
            payload
                .metrics
                .iter()
                .filter(|metric| cached_at_within_retention(metric, retention_cutoff))
                .map(|metric| (cached_metric_identity(metric), metric.clone()))
                .collect()
        })
        .unwrap_or_default();

    host.monitoring
        .list_metrics()
        .enumerate()
        .filter_map(|(order, descriptor)| {
            if let Some(mut metric) = fresh.remove(&order) {
                metric.cached_at = Some(fresh_at.clone());
                return Some(metric);
            }
            previous_by_identity.remove(&descriptor_identity(descriptor))
        })
        .collect()
}

/// Whether a retained metric is still inside the host's retention horizon.
///
/// A payload written before `cached_at` existed has no age to judge, so it is
/// kept until the poller rewrites it (the same rollover rule the optional
/// native timestamps follow). An unparsable value is treated the same way: the
/// poller owns the format and rewrites it next time this identity is sampled.
fn cached_at_within_retention(metric: &CachedHostMetric, cutoff: chrono::DateTime<Utc>) -> bool {
    match metric
        .cached_at
        .as_deref()
        .and_then(|raw| chrono::DateTime::parse_from_rfc3339(raw).ok())
    {
        Some(cached_at) => cached_at.with_timezone(&Utc) >= cutoff,
        None => true,
    }
}

async fn fetch_list_query_metric(
    scoped_query: &ScopedListQuery,
    monitoring_config: &MonitoringConfig,
    secret_store: &dyn SecretStore,
    resolved_sources: &mut HashMap<String, Option<ResolvedMetricQuerySource>>,
    failures: &mut SourceFailureRecorder,
) -> Option<(ResolvedMetricQuerySource, serde_json::Value)> {
    let source = resolve_list_query_source(
        scoped_query,
        monitoring_config,
        secret_store,
        resolved_sources,
        failures,
    )
    .await?;

    let client = match metric_query_http_client(source.pinned_resolution.as_ref()) {
        Ok(client) => client,
        Err(_) => {
            failures.fail(
                scoped_query.identity.clone(),
                &source.source_type,
                SourceFailureReason::HttpClient,
            );
            return None;
        }
    };
    match fetch_latest_prometheus_metric(&client, &source, &scoped_query.query.query).await {
        Ok(value) => {
            failures.completed(scoped_query.identity.clone(), &source.source_type);
            Some((source, value))
        }
        Err(_) => {
            failures.fail(
                scoped_query.identity.clone(),
                &source.source_type,
                SourceFailureReason::HttpRequest,
            );
            None
        }
    }
}

async fn resolve_list_query_source(
    scoped_query: &ScopedListQuery,
    monitoring_config: &MonitoringConfig,
    secret_store: &dyn SecretStore,
    resolved_sources: &mut HashMap<String, Option<ResolvedMetricQuerySource>>,
    failures: &mut SourceFailureRecorder,
) -> Option<ResolvedMetricQuerySource> {
    if let Some(source) = resolved_sources.get(&scoped_query.source_identity) {
        return source.clone();
    }

    let query_sources = scoped_query.source.as_slice();

    let source = match resolve_metric_query_source(
        monitoring_config,
        secret_store,
        query_sources,
        &scoped_query.query.source_type,
    )
    .await
    {
        Ok(source) => source,
        Err(_) => {
            let source_type = scoped_query
                .source
                .as_ref()
                .map(|source| source.source_type.as_str())
                .unwrap_or(&scoped_query.query.source_type);
            failures.fail(
                scoped_query.identity.clone(),
                source_type,
                SourceFailureReason::SourceResolution,
            );
            None
        }
    };
    resolved_sources.insert(scoped_query.source_identity.clone(), source.clone());
    source
}

/// Apply the host-attribution rule after a fleet response has been demultiplexed.
///
/// Correlation alone is insufficient: a value is cached only when that host's
/// resolved metric set contains the same list descriptor. Descriptor order is
/// significant. The descriptor source type is part of the match because the
/// same query text may deliberately be attached to multiple backends.
fn cache_correlated_metrics(
    query: &DistinctListQuery,
    demuxed: HashMap<String, serde_json::Value>,
    host_index: &HashMap<String, Uuid>,
    host_by_id: &HashMap<Uuid, &DiscoveryHost>,
    window: TickWindow,
    per_host: &mut CachedMetricsByHost,
) {
    for (correlation_key, host_id) in host_index {
        let Some(host) = host_by_id.get(host_id) else {
            continue;
        };
        let value = demuxed.get(correlation_key);
        for (order, descriptor) in window
            .selected(host)
            .filter(|(_, descriptor)| matches_list_query(descriptor, query))
        {
            // A successful query with no series must clear an old availability
            // reading even if other metrics keep the host's cache entry alive.
            if value.is_none() && descriptor.semantic.as_deref() != Some("availability") {
                continue;
            }
            let metric = cached_descriptor_value(descriptor, value.cloned().unwrap_or_default());
            per_host.entry(*host_id).or_default().insert(order, metric);
        }
    }
}

/// Project a raw native-ping range matrix into the selected list descriptor.
///
/// The sample clock is the series' own newest verified timestamp; nothing here
/// stamps a query or fetch time. A non-authoritative response writes nothing,
/// so a failed source keeps its previous samples until their native expiry.
/// An authoritative matrix — including an empty one — writes a value for every
/// scoped host whose window samples this descriptor: a missing, malformed or
/// expired sample becomes a present null tombstone, which the consumer renders
/// as no data instead of a stale reachability claim.
fn cache_native_ping_metrics(
    query: &DistinctListQuery,
    response: &serde_json::Value,
    correlation_label: &str,
    scoped_hosts: &[DiscoveryHost],
    window: TickWindow,
    max_age_seconds: u64,
    per_host: &mut CachedMetricsByHost,
) {
    let Some(samples) =
        parse_native_ping_matrix(response, correlation_label, max_age_seconds, Utc::now())
    else {
        return;
    };
    for host in scoped_hosts {
        let Some((descriptor_order, descriptor)) = window
            .selected(host)
            .find(|(_, descriptor)| matches_list_query(descriptor, query))
        else {
            continue;
        };
        let correlation_key = host.host_id.to_string();
        let metric = match samples.get(&correlation_key).copied() {
            Some(sample) => {
                let mut metric = cached_descriptor_value(
                    descriptor,
                    native_ping_vector_envelope(correlation_label, &correlation_key, sample),
                );
                metric.observed_at = Some(sample.observed_at.to_rfc3339());
                metric.expires_at = Some(sample.expires_at.to_rfc3339());
                metric
            }
            None => cached_descriptor_value(descriptor, serde_json::Value::Null),
        };
        per_host
            .entry(host.host_id)
            .or_default()
            .insert(descriptor_order, metric);
    }
}

/// The list rendering contract for a native ping sample is the same
/// single-series vector envelope a scrape query produces, so the web renderer
/// reads `value[1]` unchanged. Reachable is `"1"`, total loss is `"0"`.
fn native_ping_vector_envelope(
    correlation_label: &str,
    correlation_key: &str,
    sample: NativePingSample,
) -> serde_json::Value {
    let mut metric = serde_json::Map::new();
    metric.insert(
        correlation_label.to_string(),
        serde_json::Value::String(correlation_key.to_string()),
    );
    serde_json::json!({
        "status": "success",
        "data": {
            "resultType": "vector",
            "result": [{
                "metric": metric,
                "value": [
                    sample.observed_at.timestamp(),
                    if sample.reachable { "1" } else { "0" },
                ],
            }],
        }
    })
}

fn project_correlated_scalars(
    scoped: &ScopedListQuery,
    response: &serde_json::Value,
    correlation_label: &str,
    match_strategy: &str,
    hosts: &[DiscoveryHost],
    interval_ms: u64,
    window: TickWindow,
    output: &mut HashMap<(Uuid, Uuid), (ScalarKey, Option<LatestScalar>)>,
) {
    if response.get("status").and_then(|v| v.as_str()) != Some("success")
        || response
            .pointer("/data/resultType")
            .and_then(|v| v.as_str())
            != Some("vector")
    {
        return;
    }
    let Some(series) = response.pointer("/data/result").and_then(|v| v.as_array()) else {
        return;
    };
    let mut by_key = HashMap::<&str, Vec<&serde_json::Value>>::new();
    for item in series {
        if let Some(key) = item
            .get("metric")
            .and_then(|m| m.get(correlation_label))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|v| !v.is_empty())
        {
            by_key.entry(key).or_default().push(item);
        }
    }
    let mut host_keys = HashMap::<String, Vec<&DiscoveryHost>>::new();
    for host in hosts {
        for key in
            build_host_correlation_index(std::slice::from_ref(host), match_strategy).into_keys()
        {
            host_keys.entry(key).or_default().push(host);
        }
    }
    let now = Utc::now();
    let ttl = chrono::Duration::seconds(
        i64::try_from((interval_ms / 1000).max(1).saturating_mul(6)).unwrap_or(i64::MAX / 1000),
    );
    for (correlation_key, matching_hosts) in host_keys {
        for host in &matching_hosts {
            let source_id = host
                .monitoring
                .query_sources
                .iter()
                .find(|source| {
                    source_type_matches_descriptor(&source.source_type, &scoped.query.source_type)
                })
                .and_then(|source| source.query_source_id);
            let Some(source_id) = source_id else {
                continue;
            };
            for descriptor in window
                .selected(host)
                .map(|(_, descriptor)| descriptor)
                .filter(|d| {
                    d.query == scoped.query.query
                        && d.query_type.as_deref().is_none_or(|kind| kind == "promql")
                        && descriptor_source_type(d).eq_ignore_ascii_case(&scoped.query.source_type)
                })
            {
                let Some(metric_id) = descriptor.metric_query_id else {
                    continue;
                };
                let key = match host.kind.as_str() {
                    "device" => ScalarKey {
                        device_id: Some(host.host_id),
                        virtual_machine_id: None,
                        metric_query_id: metric_id,
                    },
                    "virtual_machine" => ScalarKey {
                        device_id: None,
                        virtual_machine_id: Some(host.host_id),
                        metric_query_id: metric_id,
                    },
                    _ => continue,
                };
                let value = by_key
                    .get(correlation_key.as_str())
                    .filter(|items| items.len() == 1 && matching_hosts.len() == 1)
                    .and_then(|items| {
                        scalar_from_series(&key, source_id, descriptor, items[0], now, ttl)
                    });
                output.insert((host.host_id, metric_id), (key, value));
            }
        }
    }
}

fn scalar_from_series(
    key: &ScalarKey,
    source_id: Uuid,
    descriptor: &super::super::domain::host::MonitoringMetricDescriptor,
    series: &serde_json::Value,
    now: chrono::DateTime<Utc>,
    ttl: chrono::Duration,
) -> Option<LatestScalar> {
    let sample = series.get("value")?.as_array()?;
    if sample.len() != 2 {
        return None;
    }
    let timestamp = sample[0].as_f64()?;
    if !timestamp.is_finite() || timestamp < 0.0 || timestamp > i64::MAX as f64 {
        return None;
    }
    let observed_at = chrono::DateTime::from_timestamp(
        timestamp.trunc() as i64,
        (timestamp.fract() * 1_000_000_000.0) as u32,
    )?;
    let expires_at = observed_at.checked_add_signed(ttl)?;
    if observed_at > now || expires_at <= now {
        return None;
    }
    let raw = sample[1].as_str()?;
    let mut value = LatestScalar {
        key: key.clone(),
        query_source_id: source_id,
        value_type: "number",
        text_value: None,
        number_value: None,
        boolean_value: None,
        label: descriptor
            .label
            .clone()
            .or_else(|| Some(descriptor.name.clone()))
            .filter(|s| s.len() <= 1024),
        observed_at,
        expires_at,
    };
    match descriptor.value_type.as_deref() {
        Some("text" | "log") => {
            if raw.len() > 4096 {
                return None;
            }
            value.value_type = "text";
            value.text_value = Some(raw.to_owned());
        }
        _ if descriptor.list_render == "boolean" => {
            value.value_type = "boolean";
            value.boolean_value = Some(match raw {
                "0" | "false" => false,
                "1" | "true" => true,
                _ => return None,
            });
        }
        _ => {
            let number: f64 = raw.parse().ok()?;
            if !number.is_finite() {
                return None;
            }
            value.number_value = Some(number);
        }
    }
    Some(value)
}

/// Borrowed inputs and output sinks for one observability alert poll phase.
struct ObservabilityAlertPoll<'a> {
    db_pool: &'a PgPool,
    generation: Option<i64>,
    secret_store: &'a dyn SecretStore,
    monitoring_config: &'a MonitoringConfig,
    hosts: &'a [DiscoveryHost],
    redis: &'a mut redis::aio::ConnectionManager,
    ttl_secs: u64,
    updated_at: &'a str,
    summary: &'a mut ObservabilityPollSummary,
    failures: &'a mut SourceFailureRecorder,
}

/// Resolve, query, parse, correlate, and cache active alerts for the in-scope
/// hosts. Each alert source is queried once; per-source failures are recorded and
/// skipped so one unreachable source never aborts the tick.
async fn poll_observability_alerts(poll: ObservabilityAlertPoll<'_>) {
    let ObservabilityAlertPoll {
        db_pool,
        generation,
        secret_store,
        monitoring_config,
        hosts,
        redis,
        ttl_secs,
        updated_at,
        summary,
        failures,
    } = poll;
    let Some(generation) = generation else {
        return;
    };
    if hosts.is_empty() {
        // A complete empty fleet has an empty effective alert catalog. A
        // generation/read failure returned above and leaves the set `None`.
        if summary.known_query_source_ids.is_some() {
            summary.known_alert_source_ids = Some(BTreeSet::new());
        }
        return;
    }

    let (host_ids, site_ids, tenant_ids, role_ids) = collect_scope_ids(hosts);
    let scopes = HostScopeIds {
        host_ids: &host_ids,
        site_ids: &site_ids,
        tenant_ids: &tenant_ids,
        role_ids: &role_ids,
    };
    let alert_generation_stage = SourceIdentity::Stage(SourceStage::AlertGeneration);
    let assignments =
        match persistence::fetch_alert_source_assignments_for_hosts(db_pool, scopes).await {
            Ok(assignments) => {
                failures.completed(
                    SourceIdentity::Stage(SourceStage::AlertAssignments),
                    "alert_assignments",
                );
                assignments
            }
            Err(_) => {
                failures.fail(
                    SourceIdentity::Stage(SourceStage::AlertAssignments),
                    "alert_assignments",
                    SourceFailureReason::AlertAssignments,
                );
                return;
            }
        };
    // Resolve the effective alert sources per host, mirroring
    // `effective_query_sources` scope resolution: each source is queried once but
    // its alerts are only attributed to the hosts the source is scoped to.
    let sources = effective_alert_sources(hosts, &assignments);
    if summary.known_query_source_ids.is_some() {
        // The prune set is the effective catalog over the whole fleet, not the
        // enabled assignment list: a global source shadowed by a more specific
        // one for every host is no longer effective and must be retired.
        summary.known_alert_source_ids = Some(
            sources
                .iter()
                .filter_map(|scoped| match &scoped.identity {
                    SourceIdentity::AlertSource(id) => Some(*id),
                    _ => None,
                })
                .collect(),
        );
    }

    let hosts_by_id = hosts
        .iter()
        .map(|host| (host.host_id, host))
        .collect::<HashMap<_, _>>();

    // Accumulate per-host alerts across all sources, then write once per host.
    let expected_sources = alert_source_counts_by_host(&sources);
    let mut completed_sources = HashMap::<Uuid, usize>::new();
    let mut per_host = HashMap::<Uuid, Vec<HostAlert>>::new();

    for scoped in &sources {
        let Some(fetched) =
            fetch_source_alerts(monitoring_config, secret_store, scoped, hosts, failures).await
        else {
            continue;
        };
        failures.completed(scoped.identity.clone(), &scoped.source.source_type);
        summary.alert_sources_queried += 1;
        record_completed_alert_source(scoped, &fetched, &mut completed_sources, &mut per_host);
        accumulate_scoped_alerts(scoped, &hosts_by_id, fetched, &mut per_host);
    }

    // Same serialize-first, pipelined-batch pattern as the metrics phase: a
    // handful of round trips per tick instead of one `SETEX` per host.
    let complete_alerts =
        complete_alerts_by_host(hosts, &expected_sources, &completed_sources, &mut per_host);
    match alert_cache_generation(db_pool).await {
        Ok(current) => {
            failures.completed(alert_generation_stage.clone(), "alert_generation");
            if current != generation {
                return;
            }
        }
        Err(_) => {
            failures.fail(
                alert_generation_stage,
                "alert_generation",
                SourceFailureReason::AlertGeneration,
            );
            return;
        }
    }
    let mut cache_entries = Vec::with_capacity(complete_alerts.len());
    for (host_id, alerts) in complete_alerts {
        let payload = CachedHostAlerts {
            alerts,
            updated_at: updated_at.to_string(),
        };
        match serde_json::to_string(&payload) {
            Ok(serialized) => {
                failures.completed(
                    SourceIdentity::Stage(SourceStage::AlertCacheSerialize),
                    "alert_cache_serialize",
                );
                cache_entries.push((host_alerts_cache_key(host_id, generation), serialized));
            }
            Err(_) => {
                failures.fail(
                    SourceIdentity::Stage(SourceStage::AlertCacheSerialize),
                    "alert_cache_serialize",
                    SourceFailureReason::AlertCacheSerialize,
                );
            }
        }
    }
    summary.alert_cache_keys_written += report_cache_write_results(
        SourceIdentity::Stage(SourceStage::AlertCacheWrite),
        "alert_cache_write",
        SourceFailureReason::AlertCacheWrite,
        piping_inventory_domain::cache::redis::cache::set_many(redis, &cache_entries, ttl_secs)
            .await,
        failures,
    );
}

struct FetchedSourceAlerts {
    match_strategy: String,
    alerts_by_correlation: HashMap<String, Vec<HostAlert>>,
    unconfigured_hosts: HashSet<Uuid>,
}

fn record_completed_alert_source(
    scoped: &ScopedAlertSource,
    fetched: &FetchedSourceAlerts,
    completed_sources: &mut HashMap<Uuid, usize>,
    per_host: &mut HashMap<Uuid, Vec<HostAlert>>,
) {
    for host_id in &scoped.host_ids {
        if fetched.unconfigured_hosts.contains(host_id) {
            continue;
        }
        *completed_sources.entry(*host_id).or_default() += 1;
        per_host.entry(*host_id).or_default();
    }
}

async fn fetch_source_alerts(
    monitoring_config: &MonitoringConfig,
    secret_store: &dyn SecretStore,
    scoped: &ScopedAlertSource,
    hosts: &[DiscoveryHost],
    failures: &mut SourceFailureRecorder,
) -> Option<FetchedSourceAlerts> {
    let source_config = &scoped.source;
    let provider = alert_provider_for_source_type(&source_config.source_type)?;
    let resolved = match resolve_metric_query_source(
        monitoring_config,
        secret_store,
        std::slice::from_ref(source_config),
        &source_config.source_type,
    )
    .await
    {
        Ok(Some(resolved)) => resolved,
        Ok(None) => {
            failures.fail(
                scoped.identity.clone(),
                &source_config.source_type,
                SourceFailureReason::SourceUnavailable,
            );
            return None;
        }
        Err(_) => {
            failures.fail(
                scoped.identity.clone(),
                &source_config.source_type,
                SourceFailureReason::SourceResolution,
            );
            return None;
        }
    };
    let client = match metric_query_http_client(resolved.pinned_resolution.as_ref()) {
        Ok(client) => client,
        Err(_) => {
            failures.fail(
                scoped.identity.clone(),
                &source_config.source_type,
                SourceFailureReason::HttpClient,
            );
            return None;
        }
    };
    let alerts_json = match fetch_active_alerts(&client, &resolved, provider).await {
        Ok(value) => value,
        Err(_) => {
            failures.fail(
                scoped.identity.clone(),
                &source_config.source_type,
                SourceFailureReason::HttpRequest,
            );
            return None;
        }
    };

    if provider == AlertProvider::Zabbix {
        return match correlate_zabbix_source(
            &client,
            &resolved,
            scoped,
            hosts,
            &alerts_json,
            failures,
        )
        .await
        {
            Ok((alerts_by_correlation, unconfigured_hosts)) => Some(FetchedSourceAlerts {
                match_strategy: "host_id".to_string(),
                alerts_by_correlation,
                unconfigured_hosts,
            }),
            Err(_) => {
                failures.fail(
                    scoped.identity.clone(),
                    &source_config.source_type,
                    SourceFailureReason::ZabbixQuery,
                );
                None
            }
        };
    }

    let normalized = parse_alerts_for_provider(provider, &alerts_json);
    let label = correlation_label_for_source(&resolved.options);
    Some(FetchedSourceAlerts {
        match_strategy: correlation_match_for_source(&resolved.options),
        alerts_by_correlation: correlate_alerts_by_host(&normalized, &label),
        unconfigured_hosts: HashSet::new(),
    })
}

async fn correlate_zabbix_source(
    client: &reqwest::Client,
    source: &ResolvedMetricQuerySource,
    scoped: &ScopedAlertSource,
    hosts: &[DiscoveryHost],
    problems: &serde_json::Value,
    failures: &mut SourceFailureRecorder,
) -> Result<(HashMap<String, Vec<HostAlert>>, HashSet<Uuid>), String> {
    let (index, unconfigured_hosts) = stable_zabbix_owner_index(source, scoped, hosts)?;
    let mapping_stage = SourceIdentity::Stage(SourceStage::ZabbixUnconfigured);
    if unconfigured_hosts.is_empty() {
        failures.completed(mapping_stage, "zabbix_unconfigured");
    } else {
        failures.fail(
            mapping_stage,
            "zabbix_unconfigured",
            SourceFailureReason::ZabbixMapping,
        );
    }
    let rows = problems
        .as_array()
        .ok_or_else(|| "Zabbix problem.get result was not an array".to_string())?;
    let mut trigger_ids = std::collections::BTreeSet::new();
    for problem in rows {
        let source_kind = problem
            .get("source")
            .and_then(serde_json::Value::as_str)
            .ok_or_else(|| "Zabbix problem has no source type".to_string())?;
        let object_kind = problem
            .get("object")
            .and_then(serde_json::Value::as_str)
            .ok_or_else(|| "Zabbix problem has no object type".to_string())?;
        if source_kind != "0" || object_kind != "0" {
            continue;
        }
        let id = problem
            .get("objectid")
            .and_then(serde_json::Value::as_str)
            .filter(|id| !id.is_empty() && id.bytes().all(|b| b.is_ascii_digit()))
            .ok_or_else(|| "Zabbix problem has an invalid trigger identity".to_string())?;
        trigger_ids.insert(id.to_string());
    }
    let trigger_ids = trigger_ids.into_iter().collect::<Vec<_>>();
    let trigger_hosts = fetch_zabbix_trigger_hosts(client, source, &trigger_ids).await?;
    Ok((
        attribute_zabbix_problems(problems, &trigger_hosts, &index),
        unconfigured_hosts,
    ))
}

fn stable_zabbix_owner_index(
    source: &ResolvedMetricQuerySource,
    scoped: &ScopedAlertSource,
    hosts: &[DiscoveryHost],
) -> Result<(HashMap<String, Option<Uuid>>, HashSet<Uuid>), String> {
    if hosts.len() >= OBSERVABILITY_POLLER_HOST_FETCH_LIMIT as usize {
        return Err("Zabbix host mapping cannot prove uniqueness on a truncated fleet".to_string());
    }
    let source_id = source.query_source_id.ok_or_else(|| {
        "Zabbix alert source requires a configured host mapping source".to_string()
    })?;
    // Resolve all objects using this source, not just the alert scope. A host
    // shared with an out-of-scope object is still ambiguous and must not leak.
    let scoped_ids: HashSet<Uuid> = scoped.host_ids.iter().copied().collect();
    let mut unconfigured_hosts = scoped_ids.clone();
    let mut groups = BTreeMap::<String, (serde_json::Value, Vec<DiscoveryHost>)>::new();
    for host in hosts {
        let Some(mapping) = effective_zabbix_mapping(host, source_id) else {
            continue;
        };
        let key = mapping.options.to_string();
        groups
            .entry(key)
            .or_insert_with(|| (mapping.options.clone(), Vec::new()))
            .1
            .push(host.clone());
    }
    let mut index = HashMap::<String, Option<Uuid>>::new();
    for (_, (options, group)) in groups {
        let mut mapping_source = source.clone();
        mapping_source.options = options;
        for host in &group {
            let Ok(Some(host_id)) =
                stable_zabbix_host_id(&mapping_source, host, ZabbixHostIdUse::Alert)
            else {
                continue;
            };
            unconfigured_hosts.remove(&host.host_id);
            match index.entry(host_id) {
                std::collections::hash_map::Entry::Vacant(entry) => {
                    entry.insert(Some(host.host_id));
                }
                std::collections::hash_map::Entry::Occupied(mut entry) => {
                    if let Some(owner) = *entry.get()
                        && scoped_ids.contains(&owner)
                    {
                        unconfigured_hosts.insert(owner);
                    }
                    if scoped_ids.contains(&host.host_id) {
                        unconfigured_hosts.insert(host.host_id);
                    }
                    entry.insert(None);
                }
            }
        }
    }

    Ok((index, unconfigured_hosts))
}

fn attribute_zabbix_problems(
    problems: &serde_json::Value,
    trigger_hosts: &HashMap<String, Vec<String>>,
    index: &HashMap<String, Option<Uuid>>,
) -> HashMap<String, Vec<HostAlert>> {
    let Some(rows) = problems.as_array() else {
        return HashMap::new();
    };
    let normalized = parse_alerts_for_provider(AlertProvider::Zabbix, problems);
    let mut attributed = HashMap::<String, Vec<HostAlert>>::new();
    let mut ambiguous_trigger = 0;
    let mut ambiguous_owner = 0;
    let mut unmapped = 0;
    for (problem, alert) in rows.iter().zip(normalized) {
        if problem.get("source").and_then(serde_json::Value::as_str) != Some("0")
            || problem.get("object").and_then(serde_json::Value::as_str) != Some("0")
        {
            continue;
        }
        let Some(trigger) = problem.get("objectid").and_then(serde_json::Value::as_str) else {
            continue;
        };
        let Some([zabbix_host]) = trigger_hosts.get(trigger).map(Vec::as_slice) else {
            ambiguous_trigger += 1;
            continue;
        };
        let host = match index.get(zabbix_host) {
            Some(Some(host)) => host,
            Some(None) => {
                ambiguous_owner += 1;
                continue;
            }
            None => {
                unmapped += 1;
                continue;
            }
        };
        attributed
            .entry(host.to_string())
            .or_default()
            .push(HostAlert {
                severity: alert.severity,
                name: alert.name,
                summary: alert.summary,
                since: alert.since,
            });
    }
    for (reason, count) in [
        (
            "monitoring.zabbix.alert.ambiguous_trigger_hosts",
            ambiguous_trigger,
        ),
        (
            "monitoring.zabbix.alert.ambiguous_host_mapping",
            ambiguous_owner,
        ),
        ("monitoring.zabbix.alert.unmapped_host", unmapped),
    ] {
        if count > 0 {
            log_observability_poller_debug(reason, count);
        }
    }
    attributed
}

fn effective_zabbix_mapping(
    host: &DiscoveryHost,
    source_id: Uuid,
) -> Option<&MonitoringQuerySourceConfig> {
    host.monitoring.query_sources.iter().find(|candidate| {
        candidate.source_type.eq_ignore_ascii_case("zabbix")
            && candidate.query_source_id == Some(source_id)
    })
}

/// Attribute fetched alerts only to hosts for which this source is effective.
///
/// Building the correlation index from `scoped.host_ids` is the boundary that
/// prevents a valid correlation label from leaking a site/tenant/host-scoped
/// source's alerts onto an out-of-scope host. The existing per-host cap applies
/// across sources because `per_host` already contains earlier contributions.
fn accumulate_scoped_alerts(
    scoped: &ScopedAlertSource,
    hosts_by_id: &HashMap<Uuid, &DiscoveryHost>,
    fetched: FetchedSourceAlerts,
    per_host: &mut HashMap<Uuid, Vec<HostAlert>>,
) {
    let scoped_hosts = scoped
        .host_ids
        .iter()
        .filter_map(|host_id| hosts_by_id.get(host_id).copied())
        .cloned()
        .collect::<Vec<_>>();
    let host_index = build_host_correlation_index(&scoped_hosts, &fetched.match_strategy);

    for (correlation_key, alerts) in fetched.alerts_by_correlation {
        let Some(host_id) = host_index.get(&correlation_key) else {
            continue;
        };
        let entry = per_host.entry(*host_id).or_default();
        let remaining = OBSERVABILITY_POLLER_MAX_ALERTS_PER_HOST.saturating_sub(entry.len());
        if remaining == 0 {
            continue;
        }
        entry.extend(alerts.into_iter().take(remaining));
    }
}

fn alert_source_counts_by_host(sources: &[ScopedAlertSource]) -> HashMap<Uuid, usize> {
    let mut counts = HashMap::new();
    for source in sources {
        for host_id in &source.host_ids {
            *counts.entry(*host_id).or_default() += 1;
        }
    }
    counts
}

/// Return authoritative alert values only for hosts whose entire effective
/// source set completed. A successful empty source result becomes an empty
/// cache payload (clearing resolved alerts); any failed source keeps the host
/// out of this write batch so "unknown" is not rewritten as "no alerts".
fn complete_alerts_by_host(
    hosts: &[DiscoveryHost],
    expected_sources: &HashMap<Uuid, usize>,
    completed_sources: &HashMap<Uuid, usize>,
    per_host: &mut HashMap<Uuid, Vec<HostAlert>>,
) -> Vec<(Uuid, Vec<HostAlert>)> {
    hosts
        .iter()
        .filter_map(|host| {
            let expected = expected_sources.get(&host.host_id).copied().unwrap_or(0);
            let completed = completed_sources.get(&host.host_id).copied().unwrap_or(0);
            (completed == expected).then(|| {
                (
                    host.host_id,
                    per_host.remove(&host.host_id).unwrap_or_default(),
                )
            })
        })
        .collect()
}

/// A scope-resolved alert source paired with the set of hosts it is the
/// effective source for. The poller queries each source once and only attributes
/// the returned alerts to `host_ids`, so a scoped alert source contributes alerts
/// only to hosts within its scope (global → all hosts; site/tenant/role → hosts
/// in that scope; connection_target/device/vm → that host).
#[derive(Debug, Clone)]
struct ScopedAlertSource {
    /// Opaque `monitoring_alert_source.id` of the concrete configuration.
    identity: SourceIdentity,
    source: MonitoringQuerySourceConfig,
    host_ids: Vec<Uuid>,
}

/// One effective alert source selected for a host.
#[derive(Debug, Clone)]
struct EffectiveAlertSource {
    alert_source_id: Uuid,
    source: MonitoringQuerySourceConfig,
}

/// Resolve the effective alert sources for a set of hosts and assignments,
/// mirroring `effective_query_sources` exactly: per host, filter assignments by
/// `assignment_matches_host` (honoring `scope_id`), sort by
/// `(scope_precedence, weight, id)`, and keep the most-specific assignment per
/// source type (last-insert-wins). Hosts are then grouped by the resolved source
/// so each distinct source is queried once while alert attribution stays scoped:
/// a global source and a site-scoped source of the same type coexist, and each
/// host gets the alerts of whichever source is effective for it.
fn effective_alert_sources(
    hosts: &[DiscoveryHost],
    assignments: &[AlertSourceAssignment],
) -> Vec<ScopedAlertSource> {
    // Group hosts by the identity of their resolved source so each distinct
    // source is queried once. The identity carries the connection parameters
    // that drive the HTTP call; two assignments that resolve to the same source
    // for different hosts share one query and one correlation pass.
    let mut by_identity: HashMap<String, ScopedAlertSource> = HashMap::new();
    let mut order: Vec<String> = Vec::new();

    for host in hosts {
        for resolved in host_effective_alert_sources(host, assignments) {
            let identity = alert_source_identity(resolved.alert_source_id, &resolved.source);
            let entry = by_identity.entry(identity.clone()).or_insert_with(|| {
                order.push(identity.clone());
                ScopedAlertSource {
                    identity: SourceIdentity::AlertSource(resolved.alert_source_id),
                    source: resolved.source,
                    host_ids: Vec::new(),
                }
            });
            if !entry.host_ids.contains(&host.host_id) {
                entry.host_ids.push(host.host_id);
            }
        }
    }

    order
        .into_iter()
        .filter_map(|identity| by_identity.remove(&identity))
        .collect()
}

/// Resolve the effective alert source per source type for a single host,
/// mirroring the per-host resolution in `effective_query_sources`.
fn host_effective_alert_sources(
    host: &DiscoveryHost,
    assignments: &[AlertSourceAssignment],
) -> Vec<EffectiveAlertSource> {
    let mut selected = assignments
        .iter()
        .filter(|assignment| {
            assignment_matches_host(host, &assignment.scope_type, assignment.scope_id)
        })
        .cloned()
        .collect::<Vec<_>>();
    selected.sort_by_key(|assignment| {
        (
            scope_precedence(&assignment.scope_type),
            assignment.weight,
            assignment.id,
        )
    });

    let mut by_source_type = HashMap::<String, EffectiveAlertSource>::new();
    for assignment in selected {
        by_source_type.insert(
            assignment.source.source_type.to_ascii_lowercase(),
            EffectiveAlertSource {
                alert_source_id: assignment.alert_source_id,
                source: assignment.source,
            },
        );
    }
    let mut sources = by_source_type.into_values().collect::<Vec<_>>();
    sources.sort_by_key(|resolved| resolved.source.source_type.clone());
    sources
}

/// Build a stable grouping identity for an alert source so assignments that
/// resolve to the same concrete alert configuration share one fleet query.
/// `alert_source_id` is part of it because two configuration rows with equal
/// connection parameters are still distinct health subjects. The string is
/// internal and never used as a log or noise key.
fn alert_source_identity(alert_source_id: Uuid, source: &MonitoringQuerySourceConfig) -> String {
    serde_json::json!({
        "alert_source_id": alert_source_id,
        "source_type": source.source_type.to_ascii_lowercase(),
        "query_source_id": source.query_source_id,
        "query_url": source.query_url,
        "credential_secret_id": source.credential_secret_id,
        "timeout_ms": source.timeout_ms,
        "options": source.options,
    })
    .to_string()
}

fn log_observability_poller_debug(event: &str, count: usize) {
    log_event(
        LogLevel::Debug,
        event,
        EventFields::default()
            .with_operation("observability_list_poll")
            .with_status("ok")
            .with_context("count", count.to_string()),
    );
}

/// Count the keys written, and log each distinct failure ONCE with how many
/// keys it covered.
///
/// `set_many` pipelines up to `SET_MANY_CHUNK` (500) `SETEX` commands per round
/// trip and, when the round trip itself fails, honestly reports that failure
/// against every key in the chunk. Logging that result per key turns ONE
/// transport failure into up to 500 identical ERROR lines — on a 4k-host fleet,
/// thousands per tick. That is how a single timeout reads as a catastrophe, and
/// on 2026-08-06 that same amplification (then `MISCONF`, from a full disk) is
/// what filled the disk it was complaining about.
///
/// The per-key result contract stays as it is: each of those keys really did
/// fail, and `cache_keys_written` depends on counting them individually. Only
/// the log is collapsed.
/// How many descriptors the distinct-query scan declined to poll, and why.
#[derive(Debug, Default, PartialEq, Eq)]
struct SkippedDescriptors {
    templated: usize,
}

/// Merge one host into its source-scoped query group. A group keeps the first
/// descriptor encounter position, while repeated descriptors for the same
/// host do not duplicate its correlation work.
fn merge_scoped_list_query(
    group_indexes: &mut HashMap<String, usize>,
    groups: &mut Vec<ScopedListQuery>,
    group_identity: String,
    host_id: Uuid,
    new_group: impl FnOnce() -> ScopedListQuery,
) {
    if let Some(index) = group_indexes.get(&group_identity).copied() {
        if !groups[index].host_ids.contains(&host_id) {
            groups[index].host_ids.push(host_id);
        }
        return;
    }

    group_indexes.insert(group_identity, groups.len());
    groups.push(new_group());
}

/// Source-scoped `(source_type, query)` groups worth polling, plus what was
/// skipped.
///
/// The whole point of the poller is that a query shared by a thousand hosts is
/// executed once per effective source and demultiplexed. The returned `Vec`
/// preserves first descriptor encounter order; each host's final cache order
/// is independently restored from descriptor positions before truncation.
fn collect_scoped_list_queries(
    hosts: &[DiscoveryHost],
    window: TickWindow,
) -> (Vec<ScopedListQuery>, SkippedDescriptors) {
    let mut group_indexes = HashMap::<String, usize>::new();
    let mut groups = Vec::<ScopedListQuery>::new();
    let mut skipped = SkippedDescriptors::default();
    for host in hosts {
        for (_, descriptor) in window.selected(host) {
            let source_type = descriptor_source_type(descriptor).to_ascii_lowercase();
            if !is_zabbix_source_type(&source_type) && !is_list_capable_query(&descriptor.query) {
                skipped.templated += 1;
                continue;
            }
            let query_type = descriptor_query_type(descriptor).to_string();
            let value_type = is_zabbix_source_type(&source_type)
                .then(|| descriptor.value_type.clone())
                .flatten();
            let native_ping_max_age_seconds = descriptor_native_ping_max_age_seconds(descriptor);

            let source = host
                .monitoring
                .query_sources
                .iter()
                .find(|source| source_type_matches_descriptor(&source.source_type, &source_type))
                .cloned();
            if native_ping_max_age_seconds.is_some() {
                // The opt-in descriptor is emitted even without a qualified
                // source so the browser can render gray. Such a descriptor has
                // no source key, and a key that does not match this host's
                // first effective source is equally unfetchable: never fall
                // back to another or global source.
                let Some(descriptor_key) = descriptor_native_ping_source_key(descriptor) else {
                    continue;
                };
                let Some(source_key) = source.as_ref().and_then(native_ping_source_key) else {
                    continue;
                };
                if descriptor_key != source_key {
                    continue;
                }
            }
            let source_identity = list_source_identity(&source_type, source.as_ref());
            // Health identity is the opaque persisted id, not the type: two
            // sources of the same type must remain separate subjects. A
            // settings/default source has no row, so its bounded type is the
            // fallback.
            let identity = source
                .as_ref()
                .and_then(|source| source.query_source_id)
                .map(SourceIdentity::QuerySource)
                .unwrap_or_else(|| SourceIdentity::DefaultQuerySource(source_type.clone()));
            let group_identity = serde_json::json!({
                "source": source_identity,
                "query": descriptor.query,
                "query_type": query_type,
                "value_type": value_type,
                "native_ping_max_age_seconds": native_ping_max_age_seconds,
            })
            .to_string();

            merge_scoped_list_query(
                &mut group_indexes,
                &mut groups,
                group_identity,
                host.host_id,
                || ScopedListQuery {
                    query: DistinctListQuery {
                        source_type,
                        query_type,
                        value_type,
                        query: descriptor.query.clone(),
                        native_ping_max_age_seconds,
                    },
                    source,
                    source_identity,
                    identity,
                    host_ids: vec![host.host_id],
                },
            );
        }
    }
    (groups, skipped)
}

fn list_source_identity(
    requested_source_type: &str,
    source: Option<&MonitoringQuerySourceConfig>,
) -> String {
    serde_json::json!({
        "requested_source_type": requested_source_type,
        "source": source.map(|source| serde_json::json!({
            "query_source_id": source.query_source_id,
            "source_type": source.source_type.to_ascii_lowercase(),
            "query_url": source.query_url,
            "credential_secret_id": source.credential_secret_id,
            "timeout_ms": source.timeout_ms,
            "options": source.options,
        })),
    })
    .to_string()
}

fn summarize_cache_write_results(results: Vec<Result<(), String>>) -> (usize, Vec<String>) {
    let mut written = 0usize;
    let mut failures: BTreeMap<String, usize> = BTreeMap::new();
    for result in results {
        match result {
            Ok(()) => written += 1,
            Err(error) => *failures.entry(error).or_default() += 1,
        }
    }
    let messages = failures
        .into_iter()
        .map(|(error, count)| {
            if count > 1 {
                format!("{error} (affected {count} cache keys in one batch)")
            } else {
                error
            }
        })
        .collect();
    (written, messages)
}

fn report_cache_write_results(
    identity: SourceIdentity,
    source_type: &str,
    reason: SourceFailureReason,
    results: Vec<Result<(), String>>,
    failures: &mut SourceFailureRecorder,
) -> usize {
    let (written, messages) = summarize_cache_write_results(results);
    if !messages.is_empty() {
        failures.fail(identity, source_type, reason);
    } else if written > 0 {
        failures.completed(identity, source_type);
    }
    written
}

/// A scalar write completes the stage only when its transaction committed and
/// it carried at least one key. `Ok(true)` with no keys is the purge-only pass
/// (still required for expiry), and `Ok(false)` lost the generation race; both
/// prove neither success nor failure for the stage.
fn scalar_write_completed(committed: bool, has_keys: bool) -> bool {
    committed && has_keys
}

#[cfg(test)]
mod tests {
    use serde_json::Value;

    use super::super::super::domain::host::{
        MonitoringMetricDescriptor, NATIVE_PING_MAX_AGE_OPTION,
        native_ping_availability_descriptor, sample_host,
    };
    use super::*;

    fn source_identity(id: u128) -> SourceIdentity {
        SourceIdentity::QuerySource(Uuid::from_u128(id))
    }

    fn source_tick(
        completed: &[(SourceIdentity, &str)],
        failed: &[(SourceIdentity, &str, SourceFailureReason, usize)],
    ) -> ObservabilityPollSummary {
        let mut summary = ObservabilityPollSummary::default();
        for (identity, source_type) in completed {
            summary
                .completed_sources
                .insert(identity.clone(), (*source_type).to_string());
        }
        for (identity, source_type, reason, occurrences) in failed {
            summary.source_failures.insert(
                identity.clone(),
                SourceFailure {
                    source_type: (*source_type).to_string(),
                    reason: *reason,
                    occurrences: *occurrences,
                },
            );
        }
        summary
    }

    #[test]
    fn source_failure_recorder_collapses_one_tick_and_counts_only_completed_work() {
        let mut recorder = SourceFailureRecorder::default();
        let completed = source_identity(1);
        let failed = source_identity(2);
        recorder.completed(completed.clone(), "prometheus");
        recorder.fail(failed.clone(), "vmalert", SourceFailureReason::HttpRequest);
        recorder.fail(failed.clone(), "vmalert", SourceFailureReason::HttpRequest);

        let mut summary = ObservabilityPollSummary::default();
        recorder.finish(&mut summary);

        assert_eq!(summary.completed_sources[&completed], "prometheus");
        let failure = &summary.source_failures[&failed];
        assert_eq!(failure.occurrences, 2);
        assert_eq!(failure.reason, SourceFailureReason::HttpRequest);
        assert_eq!(failure.source_type, "vmalert");
        assert!(!summary.is_healthy());
        assert_eq!(
            summary.source_outcomes(),
            vec![("prometheus", "ok"), ("vmalert", "failed")]
        );
    }

    #[test]
    fn scalar_write_completion_requires_commit_and_data() {
        assert!(scalar_write_completed(true, true));
        assert!(
            !scalar_write_completed(false, true),
            "a lost generation race is not a successful write"
        );
        assert!(
            !scalar_write_completed(true, false),
            "a purge-only pass is not a successful scalar write"
        );
    }

    #[test]
    fn source_failure_outcome_wins_over_success_for_the_same_identity() {
        let identity = source_identity(7);
        let mut recorder = SourceFailureRecorder::default();
        recorder.completed(identity.clone(), "vmalert");
        recorder.fail(identity, "vmalert", SourceFailureReason::HttpRequest);

        let mut summary = ObservabilityPollSummary::default();
        recorder.finish(&mut summary);
        assert_eq!(summary.source_outcomes(), vec![("vmalert", "failed")]);
    }

    #[test]
    fn source_health_reports_failure_bounded_repeat_and_recovery() {
        let mut health = SourceHealthRegistry::default();
        let vmalert = source_identity(2);
        let prometheus = source_identity(1);

        let first = health.observe(&source_tick(
            &[(prometheus.clone(), "prometheus")],
            &[(
                vmalert.clone(),
                "vmalert",
                SourceFailureReason::HttpRequest,
                3,
            )],
        ));
        assert_eq!(
            first,
            vec![SourceHealthTransition::Failed {
                identity: vmalert.clone(),
                source_type: "vmalert".to_string(),
                reason: SourceFailureReason::HttpRequest,
                consecutive_failures: 1,
                occurrences: 3,
            }]
        );

        // A permanent outage must not become one line per tick.
        for _ in 0..(SOURCE_FAILURE_REPEAT_EVERY - 2) {
            assert!(
                health
                    .observe(&source_tick(
                        &[(prometheus.clone(), "prometheus")],
                        &[(
                            vmalert.clone(),
                            "vmalert",
                            SourceFailureReason::HttpRequest,
                            1,
                        )],
                    ))
                    .is_empty()
            );
        }
        let repeat = health.observe(&source_tick(
            &[(prometheus.clone(), "prometheus")],
            &[(
                vmalert.clone(),
                "vmalert",
                SourceFailureReason::HttpRequest,
                1,
            )],
        ));
        assert_eq!(
            repeat,
            vec![SourceHealthTransition::Failed {
                identity: vmalert.clone(),
                source_type: "vmalert".to_string(),
                reason: SourceFailureReason::HttpRequest,
                consecutive_failures: SOURCE_FAILURE_REPEAT_EVERY,
                occurrences: 1,
            }]
        );

        // Only the same identity completing a fetch ends its degradation.
        let recovered = health.observe(&source_tick(
            &[
                (prometheus.clone(), "prometheus"),
                (vmalert.clone(), "vmalert"),
            ],
            &[],
        ));
        assert_eq!(
            recovered,
            vec![SourceHealthTransition::Recovered {
                identity: vmalert.clone(),
                source_type: "vmalert".to_string(),
                consecutive_failures: SOURCE_FAILURE_REPEAT_EVERY,
            }]
        );
        assert!(
            health
                .observe(&source_tick(
                    &[(prometheus, "prometheus"), (vmalert, "vmalert")],
                    &[],
                ))
                .is_empty()
        );
    }

    #[test]
    fn source_health_keeps_same_type_sources_distinct() {
        let mut health = SourceHealthRegistry::default();
        let a = SourceIdentity::QuerySource(Uuid::from_u128(0xa));
        let b = SourceIdentity::QuerySource(Uuid::from_u128(0xb));

        // A fails; B of the same type completes. B's success must not recover A.
        let first = health.observe(&source_tick(
            &[(b.clone(), "vmalert")],
            &[(a.clone(), "vmalert", SourceFailureReason::HttpRequest, 1)],
        ));
        assert_eq!(first.len(), 1);
        assert_eq!(first[0].identity(), &a);

        let next = health.observe(&source_tick(&[(b.clone(), "vmalert")], &[]));
        assert!(next.is_empty(), "B's health is not A's recovery");

        // A completing its own fetch recovers A only.
        let recovered = health.observe(&source_tick(&[(a.clone(), "vmalert")], &[]));
        assert_eq!(
            recovered,
            vec![SourceHealthTransition::Recovered {
                identity: a,
                source_type: "vmalert".to_string(),
                consecutive_failures: 1,
            }]
        );
        assert!(
            health
                .observe(&source_tick(&[(b, "vmalert")], &[]))
                .is_empty()
        );
    }

    #[test]
    fn recovery_requires_a_completed_fetch_not_an_attempt() {
        let mut health = SourceHealthRegistry::default();
        let a = source_identity(1);
        health.observe(&source_tick(
            &[],
            &[(a.clone(), "prometheus", SourceFailureReason::HttpRequest, 1)],
        ));

        // A resolved-but-unavailable source (`Ok(None)`) and a host window
        // that skipped it both produce no completed fetch and no failure.
        // Neither is recovery.
        assert!(health.observe(&source_tick(&[], &[])).is_empty());
        assert!(health.observe(&source_tick(&[], &[])).is_empty());

        let recovered = health.observe(&source_tick(&[(a, "prometheus")], &[]));
        assert_eq!(
            recovered,
            vec![SourceHealthTransition::Recovered {
                identity: source_identity(1),
                source_type: "prometheus".to_string(),
                consecutive_failures: 1,
            }]
        );
    }

    #[test]
    fn source_health_keeps_degradation_across_unpolled_window() {
        let mut health = SourceHealthRegistry::default();
        let vmalert = source_identity(1);
        let prometheus = source_identity(2);
        health.observe(&source_tick(
            &[(prometheus.clone(), "prometheus")],
            &[(
                vmalert.clone(),
                "vmalert",
                SourceFailureReason::HttpRequest,
                1,
            )],
        ));

        // The host window omitted vmalert this tick. Prometheus being healthy
        // is not evidence that vmalert recovered.
        let transitions = health.observe(&source_tick(&[(prometheus.clone(), "prometheus")], &[]));
        assert!(transitions.is_empty());

        // It is still degraded until it is attempted and completes.
        let transitions = health.observe(&source_tick(
            &[(prometheus, "prometheus"), (vmalert.clone(), "vmalert")],
            &[],
        ));
        assert_eq!(
            transitions,
            vec![SourceHealthTransition::Recovered {
                identity: vmalert,
                source_type: "vmalert".to_string(),
                consecutive_failures: 1,
            }]
        );
    }

    #[test]
    fn source_health_reports_each_failing_source_without_losing_others() {
        let mut health = SourceHealthRegistry::default();
        let a = source_identity(1);
        let b = source_identity(2);
        let transitions = health.observe(&source_tick(
            &[],
            &[
                (a.clone(), "prometheus", SourceFailureReason::HttpRequest, 1),
                (b.clone(), "vmalert", SourceFailureReason::HttpRequest, 2),
            ],
        ));
        assert_eq!(transitions.len(), 2);
        assert_eq!(transitions[0].identity(), &a);
        assert_eq!(transitions[1].identity(), &b);
        assert!(
            transitions
                .iter()
                .all(|transition| matches!(transition, SourceHealthTransition::Failed { .. }))
        );
    }

    #[test]
    fn source_health_context_is_stable_across_failure_and_recovery() {
        let mut health = SourceHealthRegistry::default();
        let identity = SourceIdentity::AlertSource(Uuid::from_u128(42));
        let failure = health
            .observe(&source_tick(
                &[],
                &[(
                    identity.clone(),
                    "alertmanager",
                    SourceFailureReason::HttpRequest,
                    1,
                )],
            ))
            .remove(0);
        let recovered = health
            .observe(&source_tick(&[(identity, "alertmanager")], &[]))
            .remove(0);

        assert_eq!(
            failure.context().keys().cloned().collect::<Vec<_>>(),
            vec![
                "consecutive_failures".to_string(),
                "failures_in_tick".to_string(),
                "reason".to_string(),
                "source_key".to_string(),
                "source_type".to_string(),
            ]
        );
        assert_eq!(
            recovered.context().keys().cloned().collect::<Vec<_>>(),
            vec![
                "consecutive_failures".to_string(),
                "source_key".to_string(),
                "source_type".to_string(),
            ]
        );
        assert_eq!(
            failure.context()["source_key"],
            format!("alert_source:{}", Uuid::from_u128(42))
        );
        assert_eq!(failure.context()["reason"], "http_request");
        assert_eq!(
            failure.event_name(),
            "monitoring.observability.list_poll.source_failed"
        );
        assert_eq!(
            recovered.event_name(),
            "monitoring.observability.list_poll.source_recovered"
        );
        assert_eq!(failure.status(), "failed");
        assert_eq!(recovered.status(), "recovered");
        assert_eq!(failure.reason(), Some(SourceFailureReason::HttpRequest));
        assert_eq!(recovered.reason(), None);
    }

    #[test]
    fn source_health_context_values_never_contain_url_or_secret() {
        let mut health = SourceHealthRegistry::default();
        let failure = health
            .observe(&source_tick(
                &[],
                &[(
                    SourceIdentity::QuerySource(Uuid::from_u128(42)),
                    "vmalert",
                    SourceFailureReason::HttpRequest,
                    1,
                )],
            ))
            .remove(0);
        for value in failure.context().values() {
            assert!(!value.contains("http://"));
            assert!(!value.contains("://"));
            assert!(!value.contains('@'));
            assert!(!value.contains("secret"));
            assert!(!value.contains("token"));
        }
    }

    #[test]
    fn source_health_snapshot_stays_degraded_when_window_skips_current_source() {
        let mut health = SourceHealthRegistry::default();
        let a = source_identity(1);
        let b = source_identity(2);
        health.observe(&source_tick(
            &[],
            &[(a.clone(), "vmalert", SourceFailureReason::HttpRequest, 1)],
        ));

        // The next window attempted only B and completed. A was not tested, so
        // the tick must not display `ok` even though this window saw no failure.
        let transitions = health.observe(&source_tick(&[(b, "vmalert")], &[]));
        assert!(transitions.is_empty());
        let snapshot = health.snapshot();
        assert!(!snapshot.is_healthy);
        assert_eq!(snapshot.failing_sources, 1);
        assert_eq!(snapshot.source_types, vec!["vmalert".to_string()]);

        // A completing its own fetch makes the tick healthy again.
        health.observe(&source_tick(&[(a, "vmalert")], &[]));
        let snapshot = health.snapshot();
        assert!(snapshot.is_healthy);
        assert_eq!(snapshot.failing_sources, 0);
        assert!(snapshot.source_types.is_empty());
    }

    #[test]
    fn source_health_prunes_only_confirmed_catalog_removals() {
        let mut health = SourceHealthRegistry::default();
        let a = SourceIdentity::QuerySource(Uuid::from_u128(1));
        let b = SourceIdentity::QuerySource(Uuid::from_u128(2));
        let alert = SourceIdentity::AlertSource(Uuid::from_u128(3));
        health.observe(&source_tick(
            &[],
            &[
                (a.clone(), "vmalert", SourceFailureReason::HttpRequest, 1),
                (
                    alert.clone(),
                    "alertmanager",
                    SourceFailureReason::HttpRequest,
                    1,
                ),
            ],
        ));

        // A complete catalog still lists A and the alert; the window only
        // polled B. Both degraded entries must survive the skip.
        let mut skipped = source_tick(&[(b.clone(), "prometheus")], &[]);
        skipped.known_query_source_ids =
            Some(BTreeSet::from([Uuid::from_u128(1), Uuid::from_u128(2)]));
        skipped.known_alert_source_ids = Some(BTreeSet::from([Uuid::from_u128(3)]));
        assert!(health.observe(&skipped).is_empty());
        health.retain_known_catalog(&skipped);
        assert_eq!(health.snapshot().failing_sources, 2);

        // A has disappeared from the complete catalog: drop it silently. The
        // alert is still listed and must remain.
        let mut disabled = source_tick(&[(b, "prometheus")], &[]);
        disabled.known_query_source_ids = Some(BTreeSet::from([Uuid::from_u128(2)]));
        disabled.known_alert_source_ids = Some(BTreeSet::from([Uuid::from_u128(3)]));
        assert!(health.observe(&disabled).is_empty());
        health.retain_known_catalog(&disabled);
        let snapshot = health.snapshot();
        assert_eq!(snapshot.failing_sources, 1);
        assert_eq!(snapshot.source_types, vec!["alertmanager".to_string()]);

        // A truncated/unknown catalog proves nothing and keeps the entry.
        let mut unproven = source_tick(&[], &[]);
        unproven.known_query_source_ids = None;
        unproven.known_alert_source_ids = None;
        health.retain_known_catalog(&unproven);
        assert_eq!(health.snapshot().failing_sources, 1);

        // The alert disappears too: no recovery event, it is simply retired.
        let mut alert_removed = source_tick(&[], &[]);
        alert_removed.known_query_source_ids = Some(BTreeSet::new());
        alert_removed.known_alert_source_ids = Some(BTreeSet::new());
        assert!(health.observe(&alert_removed).is_empty());
        health.retain_known_catalog(&alert_removed);
        assert!(health.snapshot().is_healthy);
    }

    #[test]
    fn shadowed_global_alert_source_is_pruned_from_the_effective_catalog() {
        let site_id = Uuid::from_u128(0x5174);
        let mut host = sample_host();
        host.host_id = Uuid::from_u128(1);
        host.site_id = Some(site_id);

        let global_id = Uuid::from_u128(100);
        let site_source_id = Uuid::from_u128(200);
        let source = |name: &str, url: &str| MonitoringQuerySourceConfig {
            query_source_id: None,
            name: Some(name.to_string()),
            source_type: "alertmanager".to_string(),
            query_url: Some(url.to_string()),
            credential_secret_id: None,
            timeout_ms: Some(5000),
            options: Value::Object(Default::default()),
        };
        let assignments = vec![
            AlertSourceAssignment {
                id: Uuid::from_u128(10),
                alert_source_id: global_id,
                source: source("global", "http://10.0.0.1:9093"),
                scope_type: "global".to_string(),
                scope_id: None,
                weight: 0,
            },
            AlertSourceAssignment {
                id: Uuid::from_u128(20),
                alert_source_id: site_source_id,
                source: source("site", "http://10.0.0.2:9093"),
                scope_type: "site".to_string(),
                scope_id: Some(site_id),
                weight: 0,
            },
        ];

        let sources = effective_alert_sources(std::slice::from_ref(&host), &assignments);
        assert_eq!(sources.len(), 1);
        assert_eq!(
            sources[0].identity,
            SourceIdentity::AlertSource(site_source_id),
            "the site source shadows the global one for every host"
        );
        let known: BTreeSet<Uuid> = sources
            .iter()
            .filter_map(|scoped| match &scoped.identity {
                SourceIdentity::AlertSource(id) => Some(*id),
                _ => None,
            })
            .collect();
        assert_eq!(known, BTreeSet::from([site_source_id]));

        let mut health = SourceHealthRegistry::default();
        health.observe(&source_tick(
            &[],
            &[(
                SourceIdentity::AlertSource(global_id),
                "alertmanager",
                SourceFailureReason::HttpRequest,
                1,
            )],
        ));
        assert_eq!(health.snapshot().failing_sources, 1);

        let mut tick = source_tick(&[], &[]);
        tick.known_query_source_ids = Some(BTreeSet::new());
        tick.known_alert_source_ids = Some(known);
        health.retain_known_catalog(&tick);
        assert!(
            health.snapshot().is_healthy,
            "a shadowed global source is retired, not left degraded forever"
        );
    }

    #[test]
    fn source_outcomes_use_bounded_types_without_identity_ids() {
        let mut recorder = SourceFailureRecorder::default();
        recorder.completed(source_identity(1), "vmalert");
        recorder.fail(
            source_identity(2),
            "vmalert",
            SourceFailureReason::HttpRequest,
        );
        recorder.completed(
            SourceIdentity::Stage(SourceStage::CacheWrite),
            "cache_write",
        );

        let mut summary = ObservabilityPollSummary::default();
        recorder.finish(&mut summary);
        assert_eq!(
            summary.source_outcomes(),
            vec![
                ("vmalert", "ok"),
                ("vmalert", "failed"),
                ("infrastructure", "ok")
            ]
        );
        for (source_type, _) in summary.source_outcomes() {
            assert!(!source_type.contains("query_source"));
            assert!(!source_type.contains(':'));
        }
    }

    #[test]
    fn source_identity_keys_are_bounded_and_never_contain_urls() {
        let source = SourceIdentity::DefaultQuerySource("vmalert".to_string());
        assert_eq!(source.source_key(), "default_query_source:vmalert");
        assert_eq!(
            SourceIdentity::Stage(SourceStage::CacheWrite).source_key(),
            "stage:cache_write"
        );
        assert_eq!(
            SourceIdentity::QuerySource(Uuid::from_u128(5)).source_key(),
            format!("query_source:{}", Uuid::from_u128(5))
        );
        for key in [
            source.source_key(),
            SourceIdentity::Stage(SourceStage::CacheWrite).source_key(),
            SourceIdentity::QuerySource(Uuid::from_u128(5)).source_key(),
        ] {
            assert!(!key.contains("http"));
            assert!(!key.contains("://"));
            assert!(!key.contains('@'));
        }
    }

    #[test]
    fn zabbix_problem_identity_is_single_trigger_host_and_unambiguous_owner() {
        let owner = Uuid::from_u128(101);
        let wrong = Uuid::from_u128(102);
        let problems = serde_json::json!([
            {"source":"0","object":"0","objectid":"1","name":"actual","severity":"4",
             "tags":[{"tag":"node","value":wrong.to_string()}]},
            {"source":"0","object":"0","objectid":"2","name":"multi","severity":"2"},
            {"source":"0","object":"0","objectid":"3","name":"duplicate","severity":"3"},
            {"source":"0","object":"0","objectid":"4","name":"missing","severity":"5"}
        ]);
        let triggers = HashMap::from([
            ("1".to_string(), vec!["11".to_string()]),
            ("2".to_string(), vec!["11".to_string(), "12".to_string()]),
            ("3".to_string(), vec!["13".to_string()]),
            ("4".to_string(), Vec::new()),
        ]);
        let owners = HashMap::from([
            ("11".to_string(), Some(owner)),
            ("12".to_string(), Some(wrong)),
            ("13".to_string(), None),
        ]);
        let result = attribute_zabbix_problems(&problems, &triggers, &owners);
        assert_eq!(result.len(), 1);
        let alerts = &result[&owner.to_string()];
        assert_eq!(alerts.len(), 1);
        assert_eq!(alerts[0].name, "actual");
        assert_eq!(alerts[0].severity, "high");
        assert!(!result.contains_key(&wrong.to_string()));
    }

    #[test]
    fn zabbix_mapping_requires_effective_linked_source_even_with_same_url() {
        let host = zabbix_test_host();
        let selected = Uuid::from_u128(21);
        assert!(effective_zabbix_mapping(&host, selected).is_some());
        assert!(effective_zabbix_mapping(&host, Uuid::from_u128(22)).is_none());
    }

    fn alert_mapping_source() -> ResolvedMetricQuerySource {
        ResolvedMetricQuerySource {
            source_type: "zabbix".into(),
            query_url: "https://zabbix.example/api_jsonrpc.php".into(),
            query_source_id: Some(Uuid::from_u128(21)),
            token: None,
            info: super::super::super::domain::source::LatestMetricSourceInfo {
                name: None,
                source_type: Some("zabbix".into()),
                configured_from: "test".into(),
                query_url: "https://zabbix.example/api_jsonrpc.php".into(),
                credential_ref: None,
            },
            timeout_ms: 5000,
            options: serde_json::json!({}),
            pinned_resolution: None,
        }
    }

    #[test]
    fn zabbix_alert_stable_ids_refuse_dynamic_missing_and_ambiguous_mapping() {
        let source = alert_mapping_source();
        let mut host = zabbix_test_host();
        host.host_name = "42".into();
        let scoped = ScopedAlertSource {
            identity: SourceIdentity::AlertSource(Uuid::from_u128(9)),
            source: host.monitoring.query_sources[0].clone(),
            host_ids: vec![host.host_id],
        };
        for options in [
            serde_json::json!({"zabbix_host":"db-01","host_match":"host_name"}),
            serde_json::json!({"host_match":"host_address"}),
            serde_json::json!({"zabbix_hostid":"$host_name"}),
            serde_json::json!({"zabbix_hostid":"0"}),
            serde_json::json!({"zabbix_hostid":"18446744073709551616"}),
        ] {
            host.monitoring.query_sources[0].options = options;
            let (index, unconfigured) =
                stable_zabbix_owner_index(&source, &scoped, &[host.clone()]).unwrap();
            assert!(index.is_empty());
            assert!(unconfigured.contains(&host.host_id));
        }

        host.monitoring.query_sources[0].options = serde_json::json!({"zabbix_hostid":"00042"});
        let other = Uuid::from_u128(22);
        host.monitoring.query_sources[0].query_source_id = Some(other);
        let (_, unconfigured) =
            stable_zabbix_owner_index(&source, &scoped, &[host.clone()]).unwrap();
        assert!(unconfigured.contains(&host.host_id));
        host.monitoring.query_sources[0].query_source_id = source.query_source_id;
        let mut retired = host.clone();
        retired.monitoring.managed_bindings.push(
            super::super::super::domain::host::ManagedHostBinding {
                query_source_id: Uuid::from_u128(21),
                binding_id: Uuid::from_u128(998),
                zabbix_hostid: Some("99".into()),
                state: "retired".into(),
                retired: true,
            },
        );
        let (_, unconfigured) = stable_zabbix_owner_index(&source, &scoped, &[retired]).unwrap();
        assert!(unconfigured.contains(&host.host_id));

        let mut duplicate = host.clone();
        duplicate.host_id = Uuid::from_u128(2);
        // Even an out-of-scope object makes the shared host ID ambiguous.
        let (index, unconfigured) =
            stable_zabbix_owner_index(&source, &scoped, &[host, duplicate]).unwrap();
        assert_eq!(unconfigured, HashSet::from([scoped.host_ids[0]]));
        assert_eq!(index.get("42"), Some(&None));
        let alerts = attribute_zabbix_problems(
            &serde_json::json!([{"source":"0","object":"0","objectid":"1","name":"problem","severity":"4"}]),
            &HashMap::from([("1".to_string(), vec!["42".to_string()])]),
            &index,
        );
        assert!(alerts.is_empty());
    }

    #[test]
    fn zabbix_alert_stable_ids_support_fleet_and_managed_precedence() {
        let source = alert_mapping_source();
        let mut hosts = (1..=475)
            .map(|number| {
                let mut host = zabbix_test_host();
                host.host_id = Uuid::from_u128(number);
                host.monitoring.query_sources[0].options =
                    serde_json::json!({"zabbix_hostid": (number + 10_000).to_string()});
                host
            })
            .collect::<Vec<_>>();
        hosts[0].monitoring.managed_bindings.push(
            super::super::super::domain::host::ManagedHostBinding {
                query_source_id: Uuid::from_u128(21),
                binding_id: Uuid::from_u128(999),
                zabbix_hostid: Some("99".into()),
                state: "active".into(),
                retired: false,
            },
        );
        let scoped = ScopedAlertSource {
            identity: SourceIdentity::AlertSource(Uuid::from_u128(9)),
            source: hosts[0].monitoring.query_sources[0].clone(),
            host_ids: hosts.iter().map(|host| host.host_id).collect(),
        };
        let (index, unconfigured) = stable_zabbix_owner_index(&source, &scoped, &hosts).unwrap();
        assert!(unconfigured.is_empty());
        assert_eq!(index.len(), 475);
        assert_eq!(index.get("99"), Some(&Some(hosts[0].host_id)));
        assert!(!index.contains_key("10001"));
        assert_eq!(index.get("10475"), Some(&Some(hosts[474].host_id)));
        let attributed = attribute_zabbix_problems(
            &serde_json::json!([{"source":"0","object":"0","objectid":"1","name":"problem","severity":"4"}]),
            &HashMap::from([("1".to_string(), vec!["10475".to_string()])]),
            &index,
        );
        assert_eq!(
            attributed[&hosts[474].host_id.to_string()][0].severity,
            "high"
        );
    }

    #[test]
    fn zabbix_alert_unconfigured_host_does_not_clear_its_cache_or_block_other_hosts() {
        let source = alert_mapping_source();
        let mut configured = zabbix_test_host();
        configured.monitoring.query_sources[0].options = serde_json::json!({"zabbix_hostid":"42"});
        let mut missing = zabbix_test_host();
        missing.host_id = Uuid::from_u128(2);
        let hosts = vec![configured.clone(), missing.clone()];
        let scoped = ScopedAlertSource {
            identity: SourceIdentity::AlertSource(Uuid::from_u128(9)),
            source: configured.monitoring.query_sources[0].clone(),
            host_ids: vec![configured.host_id, missing.host_id],
        };
        let (index, unconfigured_hosts) =
            stable_zabbix_owner_index(&source, &scoped, &hosts).unwrap();
        assert_eq!(index.get("42"), Some(&Some(configured.host_id)));
        assert_eq!(unconfigured_hosts, HashSet::from([missing.host_id]));
        let fetched = FetchedSourceAlerts {
            match_strategy: "host_id".into(),
            alerts_by_correlation: HashMap::new(),
            unconfigured_hosts,
        };
        let mut completed = HashMap::new();
        let mut per_host = HashMap::new();
        record_completed_alert_source(&scoped, &fetched, &mut completed, &mut per_host);
        let expected = alert_source_counts_by_host(std::slice::from_ref(&scoped));
        let written = complete_alerts_by_host(&hosts, &expected, &completed, &mut per_host);
        assert_eq!(written.len(), 1);
        assert_eq!(written[0].0, configured.host_id);
    }

    fn zabbix_test_host() -> DiscoveryHost {
        let mut descriptor = list_descriptor("agent.ping", "zabbix", true);
        descriptor.metric_query_id = Some(Uuid::from_u128(11));
        descriptor.label = Some("Agent".to_string());
        let mut host = host_with(vec![descriptor]);
        host.host_id = Uuid::from_u128(1);
        host.kind = "device".to_string();
        let mut source = query_source("zabbix", "zabbix", "https://zabbix.example/api_jsonrpc.php");
        source.query_source_id = Some(Uuid::from_u128(21));
        host.monitoring.query_sources = vec![source];
        host
    }

    fn zabbix_test_value(host_id: Uuid, clock: i64, raw: &str) -> Value {
        serde_json::json!({
            "provider": "zabbix",
            "host": {"piping_host_id": host_id, "zabbix_hostid": "101"},
            "value": raw,
            "clock": clock.to_string()
        })
    }

    #[test]
    fn zabbix_queries_batch_by_source_selector_and_value_contract() {
        let mut first = zabbix_test_host();
        first.monitoring.metrics[0].query = "metric.$host".to_string();
        let mut by_name = first.monitoring.metrics[0].clone();
        by_name.query_type = Some("zabbix_item_name".to_string());
        let mut text = first.monitoring.metrics[0].clone();
        text.value_type = Some("text".to_string());
        first.monitoring.metrics.extend([by_name, text]);
        let mut second = first.clone();
        second.host_id = Uuid::from_u128(2);
        let mut third = first.clone();
        third.host_id = Uuid::from_u128(3);
        third.monitoring.query_sources[0].query_url =
            Some("https://another.example/api_jsonrpc.php".to_string());
        let (groups, skipped) =
            collect_scoped_list_queries(&[first, second, third], TickWindow::default());
        assert_eq!(skipped, SkippedDescriptors::default());
        assert_eq!(groups.len(), 6);
        assert!(
            groups[..3]
                .iter()
                .all(|group| group.host_ids == vec![Uuid::from_u128(1), Uuid::from_u128(2)])
        );
        assert!(
            groups[3..]
                .iter()
                .all(|group| group.host_ids == vec![Uuid::from_u128(3)])
        );
    }

    #[test]
    fn zabbix_batch_identity_preserves_distinct_sources_with_identical_settings() {
        let first = zabbix_test_host();
        let mut second = first.clone();
        second.host_id = Uuid::from_u128(2);
        second.monitoring.query_sources[0].query_source_id = Some(Uuid::from_u128(22));
        let mut third = first.clone();
        third.host_id = Uuid::from_u128(3);
        let (groups, skipped) =
            collect_scoped_list_queries(&[first, second, third], TickWindow::default());
        assert_eq!(skipped, SkippedDescriptors::default());
        assert_eq!(groups.len(), 2);
        assert_eq!(
            groups[0].host_ids,
            vec![Uuid::from_u128(1), Uuid::from_u128(3)]
        );
        assert_eq!(groups[1].host_ids, vec![Uuid::from_u128(2)]);
        assert_eq!(
            groups[0]
                .source
                .as_ref()
                .and_then(|source| source.query_source_id),
            Some(Uuid::from_u128(21))
        );
        assert_eq!(
            groups[1]
                .source
                .as_ref()
                .and_then(|source| source.query_source_id),
            Some(Uuid::from_u128(22))
        );
    }

    #[test]
    fn zabbix_projection_preserves_descriptor_ids_and_display_order() {
        let now = chrono::DateTime::from_timestamp(1_700_000_000, 0).unwrap();
        let mut host = zabbix_test_host();
        let mut duplicate = host.monitoring.metrics[0].clone();
        duplicate.metric_query_id = Some(Uuid::from_u128(12));
        duplicate.label = Some("Second".to_string());
        host.monitoring.metrics.push(duplicate);
        let (groups, _) = collect_scoped_list_queries(&[host.clone()], TickWindow::default());
        let mut metrics = CachedMetricsByHost::new();
        let mut scalars = ScalarProjection::new();
        project_zabbix_host_metric(
            &groups[0].query,
            &host,
            Some(&zabbix_test_value(
                host.host_id,
                now.timestamp() - 10,
                "1.25",
            )),
            now,
            chrono::Duration::seconds(300),
            TickWindow::default(),
            &mut metrics,
            &mut scalars,
        );
        let values =
            merge_cached_metrics(&host, None, metrics.remove(&host.host_id).unwrap(), now, 10);
        assert_eq!(values.len(), 2);
        assert_eq!(values[0].label.as_deref(), Some("Agent"));
        assert_eq!(values[1].label.as_deref(), Some("Second"));
        assert_eq!(scalars.len(), 2);
        assert!(
            scalars
                .values()
                .all(|(_, scalar)| scalar
                    .as_ref()
                    .is_some_and(|scalar| scalar.number_value == Some(1.25)
                        && scalar.query_source_id == Uuid::from_u128(21)
                        && scalar.expires_at.timestamp() == now.timestamp() + 290))
        );
    }

    #[test]
    fn zabbix_missing_stale_or_misattributed_values_clear_projection_without_refreshing() {
        let now = chrono::DateTime::from_timestamp(1_700_000_000, 0).unwrap();
        let host = zabbix_test_host();
        let (groups, _) = collect_scoped_list_queries(&[host.clone()], TickWindow::default());
        for value in [
            None,
            Some(zabbix_test_value(Uuid::from_u128(2), now.timestamp(), "1")),
            Some(zabbix_test_value(host.host_id, now.timestamp() - 300, "1")),
            Some(zabbix_test_value(host.host_id, now.timestamp() + 1, "1")),
            Some(zabbix_test_value(host.host_id, now.timestamp(), "NaN")),
            Some(zabbix_test_value(host.host_id, 0, "1")),
        ] {
            let mut metrics = CachedMetricsByHost::new();
            let mut scalars = ScalarProjection::new();
            project_zabbix_host_metric(
                &groups[0].query,
                &host,
                value.as_ref(),
                now,
                chrono::Duration::seconds(300),
                TickWindow::default(),
                &mut metrics,
                &mut scalars,
            );
            assert!(metrics[&host.host_id].is_empty());
            assert_eq!(scalars.len(), 1);
            assert!(scalars.values().all(|(_, scalar)| scalar.is_none()));
        }
    }

    #[test]
    fn zabbix_explicit_text_and_non_inventory_hosts_keep_list_values() {
        let now = chrono::DateTime::from_timestamp(1_700_000_000, 0).unwrap();
        let mut host = zabbix_test_host();
        host.kind = "connection_target".to_string();
        host.monitoring.metrics[0].value_type = Some("text".to_string());
        let (groups, _) = collect_scoped_list_queries(&[host.clone()], TickWindow::default());
        let mut metrics = CachedMetricsByHost::new();
        let mut scalars = ScalarProjection::new();
        project_zabbix_host_metric(
            &groups[0].query,
            &host,
            Some(&zabbix_test_value(host.host_id, now.timestamp(), "ready")),
            now,
            chrono::Duration::seconds(300),
            TickWindow::default(),
            &mut metrics,
            &mut scalars,
        );
        assert_eq!(metrics[&host.host_id].len(), 1);
        assert!(scalars.is_empty());
    }

    #[test]
    fn scalar_projection_preserves_duplicate_query_ids_and_rejects_ambiguous_vectors() {
        let mut host = sample_host();
        host.host_id = Uuid::now_v7();
        let source_id = Uuid::now_v7();
        host.monitoring.query_sources = vec![MonitoringQuerySourceConfig {
            query_source_id: Some(source_id),
            source_type: "prometheus".into(),
            ..Default::default()
        }];
        let mut one = list_descriptor("up", "prometheus", true);
        one.metric_query_id = Some(Uuid::now_v7());
        let mut two = one.clone();
        two.metric_query_id = Some(Uuid::now_v7());
        host.monitoring.metrics = vec![one, two];
        let (groups, _) = collect_scoped_list_queries(&[host.clone()], TickWindow::default());
        assert_eq!(groups.len(), 1);
        let series = serde_json::json!({"metric": {"piping_target_id": host.host_id.to_string()}, "value": [Utc::now().timestamp(), "1.25"]});
        let mut projected = HashMap::new();
        let response = |results| serde_json::json!({"status":"success", "data":{"resultType":"vector", "result":results}});
        project_correlated_scalars(
            &groups[0],
            &response(vec![series.clone()]),
            "piping_target_id",
            "host_id",
            &[host.clone()],
            10000,
            TickWindow::default(),
            &mut projected,
        );
        assert_eq!(projected.len(), 2);
        assert!(
            projected
                .values()
                .all(|(_, v)| v.as_ref().and_then(|v| v.number_value) == Some(1.25))
        );
        projected.clear();
        project_correlated_scalars(
            &groups[0],
            &response(vec![series.clone(), series]),
            "piping_target_id",
            "host_id",
            &[host],
            10000,
            TickWindow::default(),
            &mut projected,
        );
        assert_eq!(projected.len(), 2);
        assert!(projected.values().all(|(_, v)| v.is_none()));
    }

    #[test]
    fn scalar_samples_enforce_type_size_and_observation_expiry() {
        let key = ScalarKey {
            device_id: Some(Uuid::now_v7()),
            virtual_machine_id: None,
            metric_query_id: Uuid::now_v7(),
        };
        let mut descriptor = list_descriptor("up", "prometheus", true);
        let now = Utc::now();
        let ttl = chrono::Duration::seconds(60);
        let sample = |time, value| serde_json::json!({"value": [time, value]});
        let parse = |descriptor: &MonitoringMetricDescriptor, value: &Value| {
            scalar_from_series(&key, Uuid::nil(), descriptor, value, now, ttl)
        };
        assert!(parse(&descriptor, &sample(now.timestamp(), "NaN".to_string())).is_none());
        assert!(parse(&descriptor, &sample(now.timestamp() - 61, "1".to_string())).is_none());
        descriptor.value_type = Some("text".into());
        assert!(parse(&descriptor, &sample(now.timestamp(), "a".repeat(4097))).is_none());
        assert_eq!(
            parse(&descriptor, &sample(now.timestamp(), "ready".to_string()))
                .unwrap()
                .text_value
                .as_deref(),
            Some("ready")
        );
        descriptor.value_type = None;
        descriptor.list_render = "boolean".into();
        assert_eq!(
            parse(&descriptor, &sample(now.timestamp(), "1".to_string()))
                .unwrap()
                .boolean_value,
            Some(true)
        );
    }

    #[test]
    fn successful_empty_deletes_bounded_pairs_but_provider_error_leaves_them_untouched() {
        let mut host = sample_host();
        host.host_id = Uuid::now_v7();
        host.monitoring.query_sources = vec![MonitoringQuerySourceConfig {
            query_source_id: Some(Uuid::now_v7()),
            source_type: "prometheus".into(),
            ..Default::default()
        }];
        host.monitoring.metrics = (0..70)
            .map(|_| {
                let mut metric = list_descriptor("up", "prometheus", true);
                metric.metric_query_id = Some(Uuid::now_v7());
                metric
            })
            .collect();
        let (groups, _) = collect_scoped_list_queries(&[host.clone()], TickWindow::default());
        let mut projected = HashMap::new();
        let error =
            serde_json::json!({"status":"error", "data":{"resultType":"vector", "result":[]}});
        project_correlated_scalars(
            &groups[0],
            &error,
            "piping_target_id",
            "host_id",
            &[host.clone()],
            10000,
            TickWindow::default(),
            &mut projected,
        );
        assert!(projected.is_empty());
        let empty =
            serde_json::json!({"status":"success", "data":{"resultType":"vector", "result":[]}});
        project_correlated_scalars(
            &groups[0],
            &empty,
            "piping_target_id",
            "host_id",
            &[host],
            10000,
            TickWindow::default(),
            &mut projected,
        );
        assert_eq!(projected.len(), OBSERVABILITY_POLLER_WINDOW_SIZE);
        assert!(projected.values().all(|(_, value)| value.is_none()));
    }

    /// A list-capable descriptor. `sample_host()` carries no metrics, so this
    /// builds the descriptor directly — only the three fields the skip rules
    /// actually read vary.
    fn list_descriptor(
        query: &str,
        source: &str,
        show_in_list: bool,
    ) -> MonitoringMetricDescriptor {
        MonitoringMetricDescriptor {
            name: "m".to_string(),
            label: None,
            query: query.to_string(),
            unit: None,
            value_type: None,
            widget_type: None,
            description: None,
            source_type: Some(source.to_string()),
            query_type: Some(if is_zabbix_source_type(source) {
                "zabbix_item_key".to_string()
            } else {
                "promql".to_string()
            }),
            options: Value::Object(Default::default()),
            show_in_list,
            list_render: "value".to_string(),
            metric_query_id: None,
            category: None,
            semantic: None,
        }
    }

    fn host_with(metrics: Vec<MonitoringMetricDescriptor>) -> DiscoveryHost {
        let mut host = sample_host();
        host.monitoring.metrics = metrics;
        host
    }

    fn query_source(name: &str, source_type: &str, query_url: &str) -> MonitoringQuerySourceConfig {
        MonitoringQuerySourceConfig {
            query_source_id: None,
            name: Some(name.to_string()),
            source_type: source_type.to_string(),
            query_url: Some(query_url.to_string()),
            credential_secret_id: None,
            timeout_ms: Some(5000),
            options: Value::Object(Default::default()),
        }
    }

    #[test]
    fn a_query_shared_by_many_hosts_is_polled_once() {
        // This is the poller's whole reason to exist: one fleet-wide query
        // instead of one per host. If dedup regressed, the fleet would be
        // hammered N times over and nothing else here would notice.
        let hosts = vec![
            host_with(vec![list_descriptor(
                "up{job=\"node\"}",
                "prometheus",
                true,
            )]),
            host_with(vec![list_descriptor(
                "up{job=\"node\"}",
                "prometheus",
                true,
            )]),
            host_with(vec![list_descriptor(
                "up{job=\"node\"}",
                "PROMETHEUS",
                true,
            )]),
        ];

        let (distinct, skipped) = collect_scoped_list_queries(&hosts, TickWindow::default());

        assert_eq!(
            distinct.len(),
            1,
            "same query and source — including a differently-cased source — is one poll"
        );
        assert_eq!(skipped, SkippedDescriptors::default());
    }

    #[test]
    fn scoped_query_merge_deduplicates_hosts_without_reordering_groups() {
        let first_host = Uuid::from_u128(1);
        let second_host = Uuid::from_u128(2);
        let mut group_indexes = HashMap::new();
        let mut groups = Vec::new();
        let group = |query: &str, host_id| ScopedListQuery {
            query: DistinctListQuery {
                source_type: "prometheus".to_string(),
                query_type: "promql".to_string(),
                value_type: None,
                query: query.to_string(),
                native_ping_max_age_seconds: None,
            },
            source: None,
            source_identity: "global-prometheus".to_string(),
            identity: SourceIdentity::DefaultQuerySource("prometheus".to_string()),
            host_ids: vec![host_id],
        };

        merge_scoped_list_query(
            &mut group_indexes,
            &mut groups,
            "first".to_string(),
            first_host,
            || group("up", first_host),
        );
        merge_scoped_list_query(
            &mut group_indexes,
            &mut groups,
            "second".to_string(),
            second_host,
            || group("load", second_host),
        );
        merge_scoped_list_query(
            &mut group_indexes,
            &mut groups,
            "first".to_string(),
            second_host,
            || group("up", second_host),
        );
        merge_scoped_list_query(
            &mut group_indexes,
            &mut groups,
            "first".to_string(),
            second_host,
            || group("up", second_host),
        );

        assert_eq!(groups.len(), 2);
        assert_eq!(groups[0].query.query, "up");
        assert_eq!(groups[1].query.query, "load");
        assert_eq!(groups[0].host_ids, vec![first_host, second_host]);
    }

    #[test]
    fn only_templated_prometheus_queries_are_skipped() {
        let hosts = vec![host_with(vec![
            list_descriptor("up{job=\"node\"}", "prometheus", false),
            list_descriptor("cpu{host=\"$host\"}", "prometheus", true),
            list_descriptor("agent.ping", "zabbix", true),
            list_descriptor("up{job=\"node\"}", "prometheus", true),
        ])];

        let (distinct, skipped) = collect_scoped_list_queries(&hosts, TickWindow::default());

        assert_eq!(
            distinct.len(),
            2,
            "Zabbix and plain fleet queries are polled"
        );
        assert_eq!(
            skipped,
            SkippedDescriptors { templated: 1 },
            "a descriptor not marked show_in_list is not a skip — it was never a candidate"
        );
    }

    #[test]
    fn empty_vector_clears_availability_but_not_unrelated_list_metrics() {
        let mut status = list_descriptor("agent_ok", "prometheus", true);
        status.semantic = Some("availability".into());
        let host = host_with(vec![
            status,
            list_descriptor("agent_ok", "prometheus", true),
        ]);
        let mut per_host = HashMap::new();
        cache_correlated_metrics(
            &DistinctListQuery {
                source_type: "prometheus".into(),
                query_type: "promql".into(),
                value_type: None,
                query: "agent_ok".into(),
                native_ping_max_age_seconds: None,
            },
            HashMap::new(),
            &HashMap::from([("missing".into(), host.host_id)]),
            &HashMap::from([(host.host_id, &host)]),
            TickWindow::default(),
            &mut per_host,
        );
        assert_eq!(per_host[&host.host_id].len(), 1);
        assert!(per_host[&host.host_id][&0].value.is_null());
    }

    #[test]
    fn correlated_metric_ignores_hidden_descriptors() {
        let host_id = Uuid::from_u128(1);
        let mut hidden = list_descriptor("up", "prometheus", false);
        hidden.label = Some("not selected".to_string());
        let mut selected = list_descriptor("up", "prometheus", true);
        selected.label = Some("selected".to_string());
        let mut host = host_with(vec![hidden, selected]);
        host.host_id = host_id;

        let query = DistinctListQuery {
            source_type: "prometheus".to_string(),
            query_type: "promql".to_string(),
            value_type: None,
            query: "up".to_string(),
            native_ping_max_age_seconds: None,
        };
        let host_index = HashMap::from([("correlated-host".to_string(), host_id)]);
        let host_by_id = HashMap::from([(host_id, &host)]);
        let mut per_host = HashMap::new();

        cache_correlated_metrics(
            &query,
            HashMap::from([("correlated-host".to_string(), serde_json::json!(1))]),
            &host_index,
            &host_by_id,
            TickWindow::default(),
            &mut per_host,
        );

        let metrics = per_host.get(&host_id).expect("correlated host cache entry");
        assert_eq!(metrics.len(), 1);
        assert_eq!(
            metrics
                .values()
                .next()
                .and_then(|metric| metric.label.as_deref()),
            Some("selected"),
            "a non-list descriptor must not supply display overrides"
        );
    }

    fn native_ping_source() -> MonitoringQuerySourceConfig {
        MonitoringQuerySourceConfig {
            query_source_id: Some(Uuid::from_u128(70)),
            name: Some("vm".to_string()),
            source_type: "prometheus".to_string(),
            query_url: Some("https://vm.example/api/v1/query".to_string()),
            credential_secret_id: None,
            timeout_ms: None,
            options: serde_json::json!({
                "correlation": {"label": "piping_target_id", "match": "host_id"},
            }),
        }
    }

    #[test]
    fn native_ping_does_not_change_the_registered_poll_window() {
        let mut host = host_with(
            (0..OBSERVABILITY_POLLER_WINDOW_SIZE)
                .map(|index| list_descriptor(&format!("registered.{index}"), "zabbix", true))
                .collect(),
        );
        let ordinary: Vec<_> = TickWindow::at(1)
            .selected(&host)
            .map(|(_, descriptor)| descriptor.query.clone())
            .collect();
        assert_eq!(ordinary.len(), OBSERVABILITY_POLLER_WINDOW_SIZE);

        host.monitoring.list_ping = Some(native_ping_availability_descriptor(120, None));
        for tick in [0, 1] {
            let (groups, _) =
                collect_scoped_list_queries(std::slice::from_ref(&host), TickWindow::at(tick));
            assert_eq!(
                groups
                    .iter()
                    .map(|group| &group.query.query)
                    .collect::<Vec<_>>(),
                ordinary.iter().collect::<Vec<_>>(),
                "an unbound ping must never consume an ordinary polling window"
            );
        }

        let source = native_ping_source();
        host.monitoring.list_ping = Some(native_ping_availability_descriptor(120, Some(&source)));
        host.monitoring.query_sources = vec![source];
        for tick in [0, 1] {
            let (groups, _) =
                collect_scoped_list_queries(std::slice::from_ref(&host), TickWindow::at(tick));
            assert_eq!(
                groups
                    .iter()
                    .filter(|group| group.query.native_ping_max_age_seconds.is_none())
                    .map(|group| &group.query.query)
                    .collect::<Vec<_>>(),
                ordinary.iter().collect::<Vec<_>>()
            );
            assert_eq!(
                groups
                    .iter()
                    .filter(|group| group.query.native_ping_max_age_seconds == Some(120))
                    .count(),
                1,
                "the bound ping is sampled once on every tick"
            );
        }
    }

    #[test]
    fn native_ping_marker_keeps_an_identical_registered_query_separate() {
        let mut registered = list_descriptor("ping_loss_ratio[120s]", "prometheus", true);
        registered.metric_query_id = Some(Uuid::from_u128(71));
        registered.label = Some("Registered".to_string());
        let source = native_ping_source();
        let synthetic = native_ping_availability_descriptor(120, Some(&source));
        let mut host = host_with(vec![registered]);
        host.monitoring.list_ping = Some(synthetic);
        host.monitoring.query_sources = vec![source];

        let (groups, _) = collect_scoped_list_queries(&[host], TickWindow::default());

        assert_eq!(groups.len(), 2, "the marker is part of the group identity");
        assert_eq!(
            groups
                .iter()
                .filter(|group| group.query.native_ping_max_age_seconds == Some(120))
                .count(),
            1
        );
        assert_eq!(
            groups
                .iter()
                .filter(|group| group.query.native_ping_max_age_seconds.is_none())
                .count(),
            1
        );
    }

    #[test]
    fn unbound_or_mismatched_native_ping_descriptors_are_not_grouped() {
        let mut host = host_with(Vec::new());
        host.monitoring.list_ping = Some(native_ping_availability_descriptor(120, None));
        let (unbound, _) =
            collect_scoped_list_queries(std::slice::from_ref(&host), TickWindow::default());
        assert!(unbound.is_empty(), "an unbound marker has no fetch");

        let source = native_ping_source();
        host.monitoring.query_sources = vec![source.clone()];
        let mut other_source = source;
        other_source.query_url = Some("https://other.example/api/v1/query".to_string());
        host.monitoring.list_ping = Some(native_ping_availability_descriptor(
            120,
            Some(&other_source),
        ));

        let (mismatched, _) = collect_scoped_list_queries(&[host], TickWindow::default());
        assert!(
            mismatched.is_empty(),
            "a key bound to another source must never query this host's source"
        );
    }

    #[test]
    fn native_ping_matrix_caches_the_newest_native_clock_with_expiry() {
        let now = Utc::now().timestamp();
        let host_id = Uuid::from_u128(72);
        let source = native_ping_source();
        let mut host = host_with(Vec::new());
        host.monitoring.list_ping = Some(native_ping_availability_descriptor(120, Some(&source)));
        host.host_id = host_id;
        let query = DistinctListQuery {
            source_type: "prometheus".to_string(),
            query_type: "promql".to_string(),
            value_type: None,
            query: "ping_loss_ratio[120s]".to_string(),
            native_ping_max_age_seconds: Some(120),
        };
        let timestamp = now - 10;
        let response = serde_json::json!({
            "status": "success",
            "data": {
                "resultType": "matrix",
                "result": [{
                    "metric": {"piping_target_id": host_id.to_string()},
                    "values": [
                        [timestamp - 5, "0"],
                        [timestamp, "1"],
                        [timestamp, "0"],
                    ],
                }],
            },
        });
        let mut per_host = CachedMetricsByHost::new();

        cache_native_ping_metrics(
            &query,
            &response,
            "piping_target_id",
            std::slice::from_ref(&host),
            TickWindow::default(),
            120,
            &mut per_host,
        );

        let metric = per_host[&host_id].values().next().expect("cached metric");
        let observed_at = chrono::DateTime::from_timestamp(timestamp, 0).unwrap();
        assert_eq!(metric.observed_at.clone(), Some(observed_at.to_rfc3339()));
        assert_eq!(
            metric.expires_at.clone(),
            Some((observed_at + chrono::Duration::seconds(120)).to_rfc3339())
        );
        assert_eq!(
            metric
                .value
                .pointer("/data/result/0/value/1")
                .and_then(serde_json::Value::as_str),
            Some("1"),
            "a reply at the newest clock wins a same-clock total loss"
        );
        assert_eq!(
            metric
                .value
                .pointer("/data/result/0/value/0")
                .and_then(serde_json::Value::as_i64),
            Some(timestamp)
        );
        assert!(metric.metric_query_id.is_none());
        assert_eq!(
            metric
                .options
                .get(NATIVE_PING_MAX_AGE_OPTION)
                .and_then(serde_json::Value::as_u64),
            Some(120)
        );
        assert!(
            metric.options.get("native_ping_source_key").is_some(),
            "the cache payload carries the source binding"
        );
    }

    #[test]
    fn malformed_native_ping_matrix_caches_nothing() {
        let host_id = Uuid::from_u128(73);
        let source = native_ping_source();
        let mut host = host_with(Vec::new());
        host.monitoring.list_ping = Some(native_ping_availability_descriptor(120, Some(&source)));
        host.host_id = host_id;
        let query = DistinctListQuery {
            source_type: "prometheus".to_string(),
            query_type: "promql".to_string(),
            value_type: None,
            query: "ping_loss_ratio[120s]".to_string(),
            native_ping_max_age_seconds: Some(120),
        };
        let mut per_host = CachedMetricsByHost::new();

        cache_native_ping_metrics(
            &query,
            &serde_json::json!({
                "status": "success",
                "data": {"resultType": "vector", "result": []},
            }),
            "piping_target_id",
            std::slice::from_ref(&host),
            TickWindow::default(),
            120,
            &mut per_host,
        );

        assert!(
            per_host.is_empty(),
            "a non-authoritative response retains the old sample"
        );
    }

    #[test]
    fn authoritative_empty_native_ping_matrix_clears_the_previous_value() {
        let now = Utc::now().timestamp();
        let host_id = Uuid::from_u128(74);
        let source = native_ping_source();
        let mut host = host_with(Vec::new());
        host.monitoring.list_ping = Some(native_ping_availability_descriptor(120, Some(&source)));
        host.host_id = host_id;
        let query = DistinctListQuery {
            source_type: "prometheus".to_string(),
            query_type: "promql".to_string(),
            value_type: None,
            query: "ping_loss_ratio[120s]".to_string(),
            native_ping_max_age_seconds: Some(120),
        };
        let mut per_host = CachedMetricsByHost::new();
        let positive = serde_json::json!({
            "status": "success",
            "data": {
                "resultType": "matrix",
                "result": [{
                    "metric": {"piping_target_id": host_id.to_string()},
                    "values": [[now - 5, "0"]],
                }],
            },
        });
        cache_native_ping_metrics(
            &query,
            &positive,
            "piping_target_id",
            std::slice::from_ref(&host),
            TickWindow::default(),
            120,
            &mut per_host,
        );
        let previous = CachedHostLabels {
            metrics: vec![per_host[&host_id].values().next().unwrap().clone()],
            updated_at: "previous".to_string(),
        };

        cache_native_ping_metrics(
            &query,
            &serde_json::json!({
                "status": "success",
                "data": {"resultType": "matrix", "result": []},
            }),
            "piping_target_id",
            std::slice::from_ref(&host),
            TickWindow::default(),
            120,
            &mut per_host,
        );
        let merged = merge_cached_metrics(
            &host,
            Some(&previous),
            per_host.remove(&host_id).expect("fresh clearing entry"),
            Utc::now(),
            10,
        );

        assert_eq!(merged.len(), 1);
        assert!(
            merged[0].value.is_null(),
            "the tombstone replaces the old reachability claim"
        );
        assert_eq!(merged[0].observed_at, None);
        assert_eq!(merged[0].expires_at, None);
    }

    #[test]
    fn authoritative_empty_native_ping_matrix_clears_every_sampled_host() {
        let now = Utc::now().timestamp();
        let source = native_ping_source();
        let descriptor = native_ping_availability_descriptor(120, Some(&source));
        let mut first = host_with(Vec::new());
        first.host_id = Uuid::from_u128(75);
        first.monitoring.list_ping = Some(descriptor.clone());
        let mut second = host_with(Vec::new());
        second.host_id = Uuid::from_u128(76);
        second.monitoring.list_ping = Some(descriptor);
        let hosts = vec![first, second];
        let query = DistinctListQuery {
            source_type: "prometheus".to_string(),
            query_type: "promql".to_string(),
            value_type: None,
            query: "ping_loss_ratio[120s]".to_string(),
            native_ping_max_age_seconds: Some(120),
        };
        let response = serde_json::json!({
            "status": "success",
            "data": {
                "resultType": "matrix",
                "result": [
                    {
                        "metric": {"piping_target_id": hosts[0].host_id.to_string()},
                        "values": [[now - 1_000, "0"]],
                    },
                    {
                        "metric": {"piping_target_id": hosts[1].host_id.to_string()},
                        "values": [[now - 5]],
                    },
                ],
            },
        });
        let mut per_host = CachedMetricsByHost::new();

        cache_native_ping_metrics(
            &query,
            &response,
            "piping_target_id",
            &hosts,
            TickWindow::default(),
            120,
            &mut per_host,
        );

        assert_eq!(per_host.len(), hosts.len());
        for host in &hosts {
            let metric = per_host[&host.host_id]
                .values()
                .next()
                .expect("an explicit no-sample entry");
            assert!(metric.value.is_null());
            assert_eq!(metric.observed_at, None);
            assert_eq!(metric.expires_at, None);
        }
    }

    #[test]
    fn correlated_metrics_match_the_descriptor_source_type() {
        let host_id = Uuid::from_u128(1);
        let mut prometheus = list_descriptor("node_load1", "prometheus", true);
        prometheus.label = Some("central".to_string());
        let mut victoriametrics = list_descriptor("node_load1", "victoriametrics", true);
        victoriametrics.label = Some("site-local".to_string());
        let mut host = host_with(vec![prometheus, victoriametrics]);
        host.host_id = host_id;

        let host_index = HashMap::from([("correlated-host".to_string(), host_id)]);
        let host_by_id = HashMap::from([(host_id, &host)]);
        let mut per_host = CachedMetricsByHost::new();

        for (source_type, value) in [("victoriametrics", 2), ("prometheus", 1)] {
            cache_correlated_metrics(
                &DistinctListQuery {
                    source_type: source_type.to_string(),
                    query_type: "promql".to_string(),
                    value_type: None,
                    query: "node_load1".to_string(),
                    native_ping_max_age_seconds: None,
                },
                HashMap::from([("correlated-host".to_string(), serde_json::json!(value))]),
                &host_index,
                &host_by_id,
                TickWindow::default(),
                &mut per_host,
            );
        }

        let metrics = merge_cached_metrics(
            &host,
            None,
            per_host
                .remove(&host_id)
                .expect("both source-specific metrics are cached"),
            Utc::now(),
            10,
        );
        assert_eq!(metrics.len(), 2);
        assert_eq!(metrics[0].label.as_deref(), Some("central"));
        assert_eq!(metrics[0].value, serde_json::json!(1));
        assert_eq!(metrics[1].label.as_deref(), Some("site-local"));
        assert_eq!(metrics[1].value, serde_json::json!(2));
    }

    /// A host whose selection is `count` list descriptors in configured order,
    /// each with a distinct persistent identity.
    fn selected_host(count: usize) -> DiscoveryHost {
        let mut host = host_with(
            (0..count)
                .map(|index| {
                    let mut descriptor =
                        list_descriptor(&format!("metric_{index:03}"), "prometheus", true);
                    descriptor.metric_query_id = Some(Uuid::from_u128(index as u128 + 1));
                    descriptor.label = Some(format!("Metric {index:03}"));
                    descriptor
                })
                .collect(),
        );
        host.host_id = Uuid::from_u128(1);
        host
    }

    fn window_orders(host: &DiscoveryHost, cursor: u64) -> Vec<usize> {
        TickWindow::at(cursor)
            .selected(host)
            .map(|(order, _)| order)
            .collect()
    }

    #[test]
    fn selected_windows_cover_every_descriptor_exactly_once_per_cycle() {
        let host = selected_host(130);
        let first = window_orders(&host, 0);
        let second = window_orders(&host, 1);
        let third = window_orders(&host, 2);
        assert_eq!(first.len(), OBSERVABILITY_POLLER_WINDOW_SIZE);
        assert_eq!(second.len(), OBSERVABILITY_POLLER_WINDOW_SIZE);
        assert_eq!(third.len(), 2, "a non-multiple tail is shorter");
        assert_eq!(first.first(), Some(&0));
        assert_eq!(first.last(), Some(&63));
        assert_eq!(second.first(), Some(&64));
        assert_eq!(second.last(), Some(&127));
        assert_eq!(third, vec![128, 129]);

        let mut union = first
            .iter()
            .chain(&second)
            .chain(&third)
            .copied()
            .collect::<Vec<_>>();
        union.sort_unstable();
        assert_eq!(union, (0..130).collect::<Vec<_>>());
        assert_eq!(window_orders(&host, 3), first, "the cycle repeats");
    }

    #[test]
    fn merge_keeps_previous_windows_and_overlays_only_fresh_identities() {
        let host = selected_host(130);
        let now = Utc::now();
        let previous = CachedHostLabels {
            metrics: host
                .monitoring
                .metrics
                .iter()
                .enumerate()
                .map(|(index, descriptor)| {
                    let mut metric = cached_descriptor_value(descriptor, serde_json::json!(index));
                    metric.observed_at = Some(format!("observed-{index}"));
                    metric.expires_at = Some(format!("expires-{index}"));
                    metric
                })
                .collect(),
            updated_at: "previous".to_string(),
        };

        // Tick 1 samples descriptors 64..128 only.
        let mut fresh = BTreeMap::new();
        for (order, descriptor) in TickWindow::at(1).selected(&host) {
            fresh.insert(
                order,
                cached_descriptor_value(descriptor, serde_json::json!(1_000 + order)),
            );
        }
        let merged = merge_cached_metrics(&host, Some(&previous), fresh, now, 10);
        assert_eq!(merged.len(), 130, "a window never erases the other windows");
        assert_eq!(
            merged
                .iter()
                .map(|metric| metric.label.clone().unwrap_or_default())
                .collect::<Vec<_>>(),
            (0..130)
                .map(|index| format!("Metric {index:03}"))
                .collect::<Vec<_>>(),
            "the payload follows the descriptor order, not the tick order"
        );
        for (index, metric) in merged.iter().enumerate() {
            let refreshed = (64..128).contains(&index);
            assert_eq!(
                metric.value,
                serde_json::json!(if refreshed { 1_000 + index } else { index }),
                "only the fresh window is overwritten at index {index}"
            );
            if refreshed {
                assert_eq!(metric.observed_at, None);
                assert_eq!(metric.expires_at, None);
            } else {
                assert_eq!(metric.observed_at, Some(format!("observed-{index}")));
                assert_eq!(metric.expires_at, Some(format!("expires-{index}")));
            }
        }

        // A descriptor the operator deselected must disappear, wherever it sat.
        let mut deselected = host.clone();
        deselected.monitoring.metrics[7].show_in_list = false;
        let mut fresh = BTreeMap::new();
        for (order, descriptor) in TickWindow::at(0).selected(&deselected) {
            fresh.insert(
                order,
                cached_descriptor_value(descriptor, serde_json::json!(order)),
            );
        }
        let merged = merge_cached_metrics(&deselected, Some(&previous), fresh, now, 10);
        assert_eq!(merged.len(), 129);
        assert!(
            merged
                .iter()
                .all(|metric| metric.label.as_deref() != Some("Metric 007")),
            "a deselected metric is not retained"
        );
    }

    #[test]
    fn retained_metric_expires_on_cache_age_while_another_window_refreshes_the_payload() {
        let host = selected_host(130);
        let now = Utc::now();
        let interval_secs = 10;
        // one rotation (3 ticks for 130 descriptors) + the existing 6x payload TTL
        let retention_secs = 90;
        let previous_metrics = host
            .monitoring
            .metrics
            .iter()
            .enumerate()
            .map(|(index, descriptor)| {
                let mut metric = cached_descriptor_value(descriptor, serde_json::json!(index));
                // Every previous value was fetched by the tick that sampled it;
                // the stale one is a Prometheus value whose source stopped
                // answering, the fresh-by-age one is still inside the horizon.
                metric.cached_at = Some(
                    (now - chrono::Duration::seconds(if index == 0 {
                        retention_secs + 1
                    } else {
                        1
                    }))
                    .to_rfc3339(),
                );
                metric
            })
            .collect::<Vec<_>>();
        let still_fresh_cached_at = previous_metrics[1].cached_at.clone();
        let previous = CachedHostLabels {
            metrics: previous_metrics,
            updated_at: "previous".to_string(),
        };

        // Only the second window is sampled this tick; the payload as a whole is
        // rewritten, which is exactly what used to make an unrefreshed value
        // evergreen.
        let mut fresh = BTreeMap::new();
        for (order, descriptor) in TickWindow::at(1).selected(&host) {
            fresh.insert(
                order,
                cached_descriptor_value(descriptor, serde_json::json!(1_000 + order)),
            );
        }
        let merged = merge_cached_metrics(&host, Some(&previous), fresh, now, interval_secs);

        assert_eq!(merged.len(), 129, "the aged-out metric is dropped");
        assert!(
            merged
                .iter()
                .all(|metric| metric.label.as_deref() != Some("Metric 000")),
            "a value nobody refreshed within the retention horizon must not survive \
             merely because another window rewrote the payload"
        );
        let retained = merged
            .iter()
            .find(|metric| metric.label.as_deref() == Some("Metric 001"))
            .expect("a value inside the horizon is retained");
        assert_eq!(
            retained.cached_at, still_fresh_cached_at,
            "merge preserves the retained value's own cache age"
        );
        assert_eq!(retained.observed_at, None);
        assert_eq!(retained.expires_at, None);
        let refreshed = &merged[64];
        assert_eq!(refreshed.cached_at, Some(now.to_rfc3339()));
        assert_eq!(refreshed.observed_at, None);
        assert_eq!(refreshed.expires_at, None);
    }

    #[test]
    fn zabbix_native_clock_survives_the_cache_and_prometheus_has_no_native_clock() {
        let now = chrono::DateTime::from_timestamp(1_700_000_000, 0).unwrap();
        let host = zabbix_test_host();
        let groups = collect_scoped_list_queries(&[host.clone()], TickWindow::default()).0;
        let mut metrics = CachedMetricsByHost::new();
        let mut scalars = ScalarProjection::new();
        project_zabbix_host_metric(
            &groups[0].query,
            &host,
            Some(&zabbix_test_value(host.host_id, now.timestamp() - 10, "1")),
            now,
            chrono::Duration::seconds(300),
            TickWindow::default(),
            &mut metrics,
            &mut scalars,
        );
        let cached = &metrics[&host.host_id][&0];
        assert_eq!(
            cached.observed_at.as_deref(),
            Some((now - chrono::Duration::seconds(10)).to_rfc3339().as_str()),
            "the source's own clock is the observation time"
        );
        assert_eq!(
            cached.expires_at.as_deref(),
            Some((now + chrono::Duration::seconds(290)).to_rfc3339().as_str())
        );

        let mut prometheus = host_with(vec![{
            let mut descriptor = list_descriptor("up", "prometheus", true);
            descriptor.metric_query_id = Some(Uuid::from_u128(77));
            descriptor
        }]);
        prometheus.host_id = Uuid::from_u128(2);
        let host_index = HashMap::from([("correlated-host".to_string(), prometheus.host_id)]);
        let host_by_id = HashMap::from([(prometheus.host_id, &prometheus)]);
        let mut per_host = CachedMetricsByHost::new();
        cache_correlated_metrics(
            &DistinctListQuery {
                source_type: "prometheus".to_string(),
                query_type: "promql".to_string(),
                value_type: None,
                query: "up".to_string(),
                native_ping_max_age_seconds: None,
            },
            HashMap::from([("correlated-host".to_string(), serde_json::json!(1))]),
            &host_index,
            &host_by_id,
            TickWindow::default(),
            &mut per_host,
        );
        let cached = per_host[&prometheus.host_id].values().next().unwrap();
        assert_eq!(cached.observed_at, None);
        assert_eq!(cached.expires_at, None);
    }

    #[test]
    fn list_queries_are_grouped_by_each_hosts_effective_source() {
        let mut first = host_with(vec![list_descriptor("up", "victoriametrics", true)]);
        first.host_id = Uuid::from_u128(1);
        first.monitoring.query_sources = vec![query_source(
            "site-a",
            "victoriametrics",
            "http://site-a.example/api/v1/query",
        )];
        let mut second = host_with(vec![list_descriptor("up", "victoriametrics", true)]);
        second.host_id = Uuid::from_u128(2);
        second.monitoring.query_sources = vec![query_source(
            "site-b",
            "victoriametrics",
            "http://site-b.example/api/v1/query",
        )];

        let (groups, skipped) =
            collect_scoped_list_queries(&[first, second], TickWindow::default());

        assert_eq!(skipped, SkippedDescriptors::default());
        assert_eq!(
            groups.len(),
            2,
            "each scoped backend must receive its own fleet query"
        );
        assert_eq!(groups[0].host_ids, vec![Uuid::from_u128(1)]);
        assert_eq!(groups[1].host_ids, vec![Uuid::from_u128(2)]);
        assert_eq!(
            groups[0]
                .source
                .as_ref()
                .and_then(|source| source.query_url.as_deref()),
            Some("http://site-a.example/api/v1/query")
        );
        assert_eq!(
            groups[1]
                .source
                .as_ref()
                .and_then(|source| source.query_url.as_deref()),
            Some("http://site-b.example/api/v1/query")
        );
    }

    #[test]
    fn one_failed_batch_is_one_log_line_not_five_hundred() {
        // `set_many` pipelines 500 SETEX per round trip and, when that round
        // trip fails, reports the failure against every key in the chunk —
        // truthfully, since none of them was written. Logged per key that is
        // 500 identical ERROR lines from ONE timeout.
        let results = (0..500)
            .map(|_| Err("timed out".to_string()))
            .collect::<Vec<_>>();

        let (written, messages) = summarize_cache_write_results(results);

        assert_eq!(written, 0);
        assert_eq!(
            messages.len(),
            1,
            "one transport failure must produce one log line, whatever the batch size"
        );
        assert!(
            messages[0].contains("500"),
            "collapsing must not hide the scale: the line has to say how many keys were lost, \
             got {:?}",
            messages[0]
        );
    }

    #[test]
    fn distinct_failures_stay_distinct_and_successes_are_counted() {
        // Collapsing is by message, not blanket: two different faults in one
        // batch are two different problems and must both be visible.
        let results = vec![
            Ok(()),
            Err("timed out".to_string()),
            Ok(()),
            Err("MISCONF".to_string()),
            Err("timed out".to_string()),
        ];

        let (written, messages) = summarize_cache_write_results(results);

        assert_eq!(written, 2, "successful keys are still counted individually");
        assert_eq!(messages.len(), 2, "two distinct faults, two lines");
        assert!(
            messages
                .iter()
                .any(|m| m.starts_with("MISCONF") && !m.contains("affected")),
            "a fault that hit one key must not be dressed up with a count: {messages:?}"
        );
    }

    #[test]
    fn effective_alert_sources_scopes_per_host() {
        // A global alert source and a site-scoped alert source of the same type
        // (different URLs) must coexist: the site host resolves to the site
        // source, and an out-of-site host falls back to the global source.
        // This mirrors the per-host `effective_query_sources` resolution and
        // proves a scoped alert source never contributes to out-of-scope hosts.
        let site_id = Uuid::from_u128(0x5174);
        let site_host_id = Uuid::from_u128(1);
        let other_host_id = Uuid::from_u128(2);

        let mut site_host = sample_host();
        site_host.host_id = site_host_id;
        site_host.site_id = Some(site_id);
        let mut other_host = sample_host();
        other_host.host_id = other_host_id;
        other_host.site_id = None;
        let hosts = vec![site_host, other_host];

        let global_source = MonitoringQuerySourceConfig {
            query_source_id: None,
            name: Some("global-am".to_string()),
            source_type: "alertmanager".to_string(),
            query_url: Some("http://10.0.0.1:9093".to_string()),
            credential_secret_id: None,
            timeout_ms: Some(5000),
            options: Value::Object(Default::default()),
        };
        let site_source = MonitoringQuerySourceConfig {
            query_source_id: None,
            name: Some("site-am".to_string()),
            source_type: "alertmanager".to_string(),
            query_url: Some("http://10.0.0.2:9093".to_string()),
            credential_secret_id: None,
            timeout_ms: Some(5000),
            options: Value::Object(Default::default()),
        };
        let assignments = vec![
            AlertSourceAssignment {
                id: Uuid::from_u128(10),
                alert_source_id: Uuid::from_u128(100),
                source: global_source,
                scope_type: "global".to_string(),
                scope_id: None,
                weight: 0,
            },
            AlertSourceAssignment {
                id: Uuid::from_u128(20),
                alert_source_id: Uuid::from_u128(200),
                source: site_source,
                scope_type: "site".to_string(),
                scope_id: Some(site_id),
                weight: 0,
            },
        ];

        let resolved = effective_alert_sources(&hosts, &assignments);

        // Two distinct sources are returned (global + site), each scoped to its
        // own host population.
        assert_eq!(resolved.len(), 2);
        let site_scoped = resolved
            .iter()
            .find(|scoped| scoped.source.name.as_deref() == Some("site-am"))
            .expect("site source resolved");
        assert_eq!(site_scoped.host_ids, vec![site_host_id]);

        let global_scoped = resolved
            .iter()
            .find(|scoped| scoped.source.name.as_deref() == Some("global-am"))
            .expect("global source resolved");
        // The site host is covered by the more-specific site source, so the
        // global source only contributes to the out-of-site host.
        assert_eq!(global_scoped.host_ids, vec![other_host_id]);
    }

    #[test]
    fn alert_correlation_cannot_cross_the_source_scope() {
        let scoped_host_id = Uuid::from_u128(1);
        let outside_host_id = Uuid::from_u128(2);
        let mut scoped_host = sample_host();
        scoped_host.host_id = scoped_host_id;
        let mut outside_host = sample_host();
        outside_host.host_id = outside_host_id;
        let hosts = [scoped_host, outside_host];
        let hosts_by_id = hosts
            .iter()
            .map(|host| (host.host_id, host))
            .collect::<HashMap<_, _>>();
        let scoped = ScopedAlertSource {
            identity: SourceIdentity::AlertSource(Uuid::from_u128(9)),
            source: MonitoringQuerySourceConfig::default(),
            host_ids: vec![scoped_host_id],
        };
        let alert = |name: &str| HostAlert {
            severity: "warning".to_string(),
            name: name.to_string(),
            summary: None,
            since: None,
        };
        let fetched = FetchedSourceAlerts {
            match_strategy: "host_id".to_string(),
            unconfigured_hosts: HashSet::new(),
            alerts_by_correlation: HashMap::from([
                (scoped_host_id.to_string(), vec![alert("in scope")]),
                (outside_host_id.to_string(), vec![alert("outside scope")]),
            ]),
        };
        let mut per_host = HashMap::new();

        accumulate_scoped_alerts(&scoped, &hosts_by_id, fetched, &mut per_host);

        let scoped_alerts = per_host
            .get(&scoped_host_id)
            .expect("in-scope alert is attributed");
        assert_eq!(scoped_alerts.len(), 1);
        assert_eq!(scoped_alerts[0].name, "in scope");
        assert!(
            !per_host.contains_key(&outside_host_id),
            "a valid host correlation key cannot override the source's scope"
        );
    }

    #[test]
    fn cleared_alerts_are_written_only_after_complete_source_results() {
        let cleared_host_id = Uuid::from_u128(1);
        let unknown_host_id = Uuid::from_u128(2);
        let unconfigured_host_id = Uuid::from_u128(3);
        let hosts = [
            host_with_id(cleared_host_id),
            host_with_id(unknown_host_id),
            host_with_id(unconfigured_host_id),
        ];
        let expected_sources = HashMap::from([(cleared_host_id, 1), (unknown_host_id, 1)]);
        let completed_sources = HashMap::from([(cleared_host_id, 1)]);
        let mut per_host = HashMap::from([(cleared_host_id, Vec::new())]);

        let complete =
            complete_alerts_by_host(&hosts, &expected_sources, &completed_sources, &mut per_host);
        let complete = complete.into_iter().collect::<HashMap<_, _>>();

        assert!(
            complete.get(&cleared_host_id).is_some_and(Vec::is_empty),
            "an authoritative empty response must overwrite a previously active alert"
        );
        assert!(
            !complete.contains_key(&unknown_host_id),
            "a failed source must stay distinguishable from an empty source"
        );
        assert!(
            complete
                .get(&unconfigured_host_id)
                .is_some_and(Vec::is_empty),
            "removing the last source must also clear its former cache entry"
        );
    }

    fn host_with_id(host_id: Uuid) -> DiscoveryHost {
        let mut host = sample_host();
        host.host_id = host_id;
        host
    }
}
