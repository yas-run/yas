//! Native YAS Git semantics.
//!
//! This module deliberately stops at owned, typed family values.  The YAS
//! session dispatcher owns request ids, State subscriptions, Transfer credit,
//! and frame emission. Git work remains on the semantic `yas-git` engine.

use std::collections::{HashMap, VecDeque};
use std::ffi::OsString;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use yas_wire::codec::{Encode, Extensions};
use yas_wire::core::{RuntimeState, Status};
use yas_wire::fs as fs_wire;
use yas_wire::git as wire;

use super::{AppState, terminal_cwd, yas_fs};

#[derive(Clone)]
pub(crate) struct Runtime {
    inner: Arc<RuntimeInner>,
}

struct RuntimeInner {
    app: AppState,
    enabled: bool,
    /// Boot-owned opaque handle allocator. Handles are never derived from
    /// backend identifiers and are never reused during this server lifetime.
    next_repository: AtomicU64,
}

#[derive(Clone)]
pub(crate) struct Session {
    inner: Arc<SessionInner>,
}

struct SessionInner {
    runtime: Runtime,
    repositories: Mutex<HashMap<u64, Arc<Repository>>>,
    closed: AtomicBool,
}

/// An OPEN is published by the dispatcher only after it wins against CANCEL.
pub(crate) struct Opened {
    result: wire::OpenResult,
    repository: Repository,
}

pub(crate) struct PreparedFetch {
    pub(crate) request: wire::Fetch,
    repository: Arc<Repository>,
}

/// One-shot reads retain only the repository they depended on at dispatch.
/// A later CLOSE removes it from the session before a worker may first run.
pub(crate) struct PreparedRead<T> {
    pub(crate) request: T,
    repository: Option<Arc<Repository>>,
}

struct Repository {
    handle: yas_git::RepoHandle,
    object_algorithm: u8,
    revision: AtomicU64,
    diagnostic_path: Vec<u8>,
    log_cursors: Arc<LogCursors>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct QueryData {
    pub(crate) records: Vec<QueryItem>,
    pub(crate) next_cursor: wire::QueryCursor,
    pub(crate) total_hint: u64,
}

impl QueryData {
    /// A watch cannot fall back to a Transfer. Keep encoding failures in
    /// the same recoverable error path as a failed query reevaluation.
    pub(crate) fn encode_watched(self, body_limit: usize) -> Result<Vec<u8>, Error> {
        let mut records = Vec::with_capacity(self.records.len());
        for item in self.records {
            let QueryItem::Record(record) = item else {
                return Err(Error::new(
                    Status::Internal,
                    "Git watch expected inline content",
                ));
            };
            records.push(
                record
                    .encode_typed()
                    .map_err(|error| Error::new(Status::Internal, error.to_string()))?,
            );
        }
        let flags = if matches!(self.next_cursor, wire::QueryCursor::Start) {
            0
        } else {
            yas_wire::schema::git::QUERY_PAGE_MORE as u16
        };
        let value = wire::WatchedQueryValue {
            status: Status::Ok,
            detail: String::new(),
            page: Some(wire::QueryPage {
                next_cursor: self.next_cursor,
                total_hint: self.total_hint,
                flags,
                delivery: wire::PageDelivery::Inline(records),
                extensions: Extensions::default(),
            }),
        };
        encode_single_result(&value, body_limit)
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum QueryItem {
    Record(wire::QueryRecord),
    /// Content whose inline-vs-Transfer representation is selected by the
    /// session dispatcher after it reserves aggregate peer credit.
    Content(OwnedContent),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct OwnedContent {
    pub(crate) kind: ContentKind,
    pub(crate) object: wire::ObjectId,
    pub(crate) byte_len: u64,
    pub(crate) offset: u64,
    pub(crate) bytes: Vec<u8>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ContentKind {
    Blob,
    Patch,
}

// A request can be cancelled after dispatch while another Git or FS job
// occupies the blocking pool. Check again on the worker, including for
// operations such as OPEN, watch attachment and BLOB with no engine token.
async fn git_worker<T: Send + 'static>(
    cancel: yas_git::Cancel,
    work: impl FnOnce(&yas_git::Cancel) -> Result<T, Error> + Send + 'static,
) -> Result<T, Error> {
    tokio::task::spawn_blocking(move || {
        if cancel.is_cancelled() {
            return Err(Error::new(Status::Cancelled, "Git request cancelled"));
        }
        work(&cancel)
    })
    .await
    .map_err(|_| Error::new(Status::Internal, "Git worker failed"))?
}

/// Attach, ACK and detach can all wait for space in the repository
/// engine's bounded inbox. Keep those waits off the async workers, including
/// when a watch task is aborted by UNWATCH or connection teardown.
struct StateSubscription {
    handle: Option<Arc<yas_git::StateHandle>>,
    receiver: tokio::sync::mpsc::Receiver<yas_git::native::StateEvent>,
}

impl StateSubscription {
    async fn start(
        repository: yas_git::RepoHandle,
        options: yas_git::StateOptions,
        cancel: yas_git::Cancel,
    ) -> Result<Self, Error> {
        let (sender, receiver) = tokio::sync::mpsc::channel(8);
        let handle = git_worker(cancel, move |_| {
            Ok(repository.start_native_state(
                options,
                Box::new(move |event| sender.try_send(event).is_ok()),
            ))
        })
        .await?;
        Ok(Self {
            handle: Some(Arc::new(handle)),
            receiver,
        })
    }

    fn observe_events(
        &self,
        callback: Box<yas_fssync::backend::EventCallback>,
    ) -> Option<yas_fssync::backend::EventObserver> {
        Some(self.handle.as_ref()?.observe_events(callback))
    }

    async fn acknowledge(&self, state_id: u32) {
        let Some(handle) = self.handle.clone() else {
            return;
        };
        let _ = tokio::task::spawn_blocking(move || handle.ack(state_id)).await;
    }
}

impl Drop for StateSubscription {
    fn drop(&mut self) {
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            let handle = self.handle.take();
            runtime.spawn_blocking(move || drop(handle));
        }
    }
}

pub(crate) struct Watch {
    repository_handle: u64,
    repository_revision: u64,
    datasets: u16,
    object_algorithm: u8,
    state: StateSubscription,
}

/// One live, ref-dependent Git query backed by the repository state
/// engine.  The outer YAS session owns the common State subscription and
/// credit; this object only owns Git's semantic reevaluation stream.
pub(crate) struct QueryWatch {
    object_algorithm: u8,
    repository: yas_git::RepoHandle,
    log_cursors: Arc<LogCursors>,
    request: wire::Query,
    discover_path: Option<PathBuf>,
    cancel: yas_git::Cancel,
    state: StateSubscription,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct QueryWatchUpdate {
    pub(crate) update_id: u32,
    /// Non-OK reevaluations are recoverable values. The outer session wraps
    /// either branch in `WatchedQueryValue` and still waits for its ACK.
    pub(crate) result: Result<QueryData, Error>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum WatchEvent {
    Snapshot {
        state_id: u32,
        records: Vec<wire::EntityRecord>,
    },
    Closed(wire::Closed),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Error {
    pub(crate) status: Status,
    pub(crate) detail: String,
}

impl Error {
    fn new(status: Status, detail: impl Into<String>) -> Self {
        Self {
            status,
            detail: detail.into(),
        }
    }

    fn invalid(detail: impl Into<String>) -> Self {
        Self::new(Status::Invalid, detail)
    }

    fn unavailable() -> Self {
        Self::new(Status::Unavailable, "Git family is unavailable")
    }

    fn exhausted(detail: impl Into<String>) -> Self {
        Self::new(Status::ResourceExhausted, detail)
    }
}

/// OPEN, FETCH and watched queries have no Transfer delivery. Report
/// a typed failure if the value exceeds the codec or negotiated limit.
pub(crate) fn encode_single_result(
    value: &impl Encode,
    body_limit: usize,
) -> Result<Vec<u8>, Error> {
    match value.encode() {
        Ok(body) if body.len() <= body_limit => Ok(body),
        Ok(_) | Err(yas_wire::codec::Error::LimitExceeded { .. }) => {
            Err(Error::exhausted("Git result exceeds delivery limits"))
        }
        Err(error) => Err(Error::new(Status::Internal, error.to_string())),
    }
}

impl std::fmt::Display for Error {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.detail)
    }
}

impl Runtime {
    pub(crate) fn new(app: AppState) -> Self {
        let enabled = !std::env::var("YAS_GIT").is_ok_and(|value| value == "0");
        Self {
            inner: Arc::new(RuntimeInner {
                app,
                enabled,
                next_repository: AtomicU64::new(1),
            }),
        }
    }

    pub(crate) fn enabled(&self) -> bool {
        self.inner.enabled
    }

    pub(crate) fn runtime_state(&self) -> RuntimeState {
        if self.enabled() {
            RuntimeState::Available
        } else {
            RuntimeState::Unavailable
        }
    }

    pub(crate) fn limits(&self) -> wire::Limits {
        wire::Limits::HARD
    }

    pub(crate) fn session(&self) -> Result<Session, Error> {
        if !self.enabled() {
            return Err(Error::unavailable());
        }
        Ok(Session {
            inner: Arc::new(SessionInner {
                runtime: self.clone(),
                repositories: Mutex::new(HashMap::new()),
                closed: AtomicBool::new(false),
            }),
        })
    }
}

pub(crate) fn status_selection(options: &wire::WatchOptions) -> (bool, bool) {
    let selection = options
        .status_selection
        .unwrap_or(yas_wire::schema::git::WATCH_STATUS_SELECTION_FLAGS as u8);
    let untracked = selection & yas_wire::schema::git::WATCH_STATUS_UNTRACKED as u8 != 0;
    let ignored = selection & yas_wire::schema::git::WATCH_STATUS_IGNORED as u8 != 0;
    // The wire protocol rejects IGNORED without UNTRACKED, but a malformed
    // or hand-built request should not be silently downgraded to tracked-only.
    if ignored && !untracked {
        (true, true)
    } else {
        (untracked, ignored)
    }
}

pub(crate) fn settle_delays(options: &wire::WatchOptions) -> (u16, u16) {
    let defaults = yas_git::StateOptions::default();
    let resolve = |value: u16, default: std::time::Duration| {
        if value == 0 {
            default.as_millis() as u16
        } else {
            value
        }
    };
    (
        resolve(options.refs_settle_ms, defaults.refs_latency),
        resolve(options.status_settle_ms, defaults.status_latency),
    )
}

fn query_watch_state_options(
    body: &wire::QueryBody,
    options: &wire::WatchOptions,
) -> yas_git::StateOptions {
    // LOG depends on refs and operation pseudo-refs, plus the config files
    // that define upstreams and remotes. Those config files are watched
    // independently, so LOG does not need tracking/remotes records either.
    // Other query kinds keep the complete mutable projection as their
    // conservative invalidation source.
    let is_log = matches!(body, wire::QueryBody::Log { .. });
    let status = !is_log;
    let (refs_ms, status_ms) = settle_delays(options);
    yas_git::StateOptions {
        wants_state: true,
        status,
        untracked: status,
        ignored: status,
        refs_latency: std::time::Duration::from_millis(u64::from(refs_ms)),
        status_latency: std::time::Duration::from_millis(u64::from(status_ms)),
        tracking: !is_log,
        remotes: !is_log,
        ..Default::default()
    }
}

impl Session {
    /// Freeze a terminal-relative OPEN or DISCOVER source before the
    /// terminal can be closed. Keep filesystem-root resolution and the
    /// actual repository walk under normal worker admission.
    pub(crate) async fn capture_terminal_source(
        &self,
        source: &mut wire::RepositorySource,
    ) -> Result<(), Error> {
        debug_assert!(matches!(source, wire::RepositorySource::TerminalCwd { .. }));
        let path = self.resolve_source(source, None).await?;
        *source = wire::RepositorySource::PlatformPath(platform_path_bytes(&path)?);
        Ok(())
    }

    pub(crate) fn prepare_open(
        &self,
        request: wire::Open,
    ) -> Result<PreparedRead<wire::Open>, Error> {
        let repository = match &request.source {
            wire::RepositorySource::Submodule {
                parent_repository, ..
            } => Some(self.repository(*parent_repository)?),
            _ => None,
        };
        Ok(PreparedRead {
            request,
            repository,
        })
    }

    pub(crate) async fn open(
        &self,
        prepared: PreparedRead<wire::Open>,
        fs: Option<&yas_fs::OpenedRoots>,
        cancel: yas_git::Cancel,
    ) -> Result<Opened, Error> {
        self.ensure_open()?;
        if self.inner.repositories.lock().unwrap().len()
            >= wire::Limits::HARD.max_repositories_per_session as usize
        {
            return Err(Error::exhausted("Git repository limit reached"));
        }

        let opened = match &prepared.request.source {
            wire::RepositorySource::Submodule { path, .. } => {
                let parent = prepared
                    .repository
                    .ok_or_else(|| Error::invalid("missing parent repository"))?;
                let path = relative_path(path)?;
                git_worker(cancel, move |_| {
                    yas_git::native::open_submodule_path(&parent.handle, &path)
                        .map_err(native_error)
                })
                .await?
            }
            source => {
                let path = self.resolve_source(source, fs).await?;
                git_worker(cancel, move |_| {
                    yas_git::native::open_path(&path).map_err(native_error)
                })
                .await?
            }
        };

        let (handle, info) = opened;
        let repository_handle = self.next_repository_handle()?;
        let object_algorithm = match info.object_format {
            yas_git::native::ObjectFormat::Sha1 => yas_wire::schema::git::OBJECT_SHA1 as u8,
            yas_git::native::ObjectFormat::Sha256 => yas_wire::schema::git::OBJECT_SHA256 as u8,
        };
        let mut repository_flags = 0;
        for (present, flag) in [
            (info.bare, yas_wire::schema::git::REPOSITORY_BARE),
            (info.shallow, yas_wire::schema::git::REPOSITORY_SHALLOW),
            (info.sparse, yas_wire::schema::git::REPOSITORY_SPARSE),
            (info.linked, yas_wire::schema::git::REPOSITORY_LINKED),
            (info.writable, yas_wire::schema::git::REPOSITORY_WRITABLE),
            (info.fetchable, yas_wire::schema::git::REPOSITORY_FETCHABLE),
        ] {
            if present {
                repository_flags |= flag as u16;
            }
        }
        let canonical_worktree_path = info
            .worktree_path
            .as_deref()
            .map(platform_path_bytes)
            .transpose()?
            .unwrap_or_default();
        let canonical_git_dir = platform_path_bytes(&info.git_dir)?;
        let revision = 1;
        let repository = Repository {
            handle,
            object_algorithm,
            revision: AtomicU64::new(revision),
            log_cursors: Arc::default(),
            diagnostic_path: if canonical_worktree_path.is_empty() {
                canonical_git_dir.clone()
            } else {
                canonical_worktree_path.clone()
            },
        };
        let result = wire::OpenResult {
            repository_handle,
            repository_revision: revision,
            object_algorithm,
            repository_flags,
            canonical_worktree_path,
            canonical_git_dir,
            extensions: Extensions::default(),
        };
        Ok(Opened { result, repository })
    }

    pub(crate) fn publish_open(&self, opened: Opened, body_limit: usize) -> Result<Vec<u8>, Error> {
        self.ensure_open()?;
        // Validate both canonical paths before committing a handle the peer
        // would have no way to close.
        let body = encode_single_result(&opened.result, body_limit)?;
        let mut repositories = self.inner.repositories.lock().unwrap();
        // Other OPENs can finish between admission and publication.
        if repositories.len() >= wire::Limits::HARD.max_repositories_per_session as usize {
            return Err(Error::exhausted("Git repository limit reached"));
        }
        repositories.insert(opened.result.repository_handle, Arc::new(opened.repository));
        Ok(body)
    }

    pub(crate) fn close(&self, repository_handle: u64) -> Result<(), Error> {
        self.ensure_open()?;
        self.inner
            .repositories
            .lock()
            .unwrap()
            .remove(&repository_handle);
        Ok(())
    }

    pub(crate) fn repository_revision(&self, repository_handle: u64) -> Result<u64, Error> {
        Ok(self
            .repository(repository_handle)?
            .revision
            .load(Ordering::Acquire)
            .max(1))
    }

    pub(crate) fn repository_path(&self, repository_handle: u64) -> Result<Vec<u8>, Error> {
        Ok(self.repository(repository_handle)?.diagnostic_path.clone())
    }

    pub(crate) fn cancel_token(&self) -> yas_git::Cancel {
        yas_git::Cancel::default()
    }

    pub(crate) async fn watch(
        &self,
        repository_handle: u64,
        datasets: u16,
        options: &wire::WatchOptions,
        cancel: yas_git::Cancel,
    ) -> Result<Watch, Error> {
        self.ensure_open()?;
        if datasets == 0 || datasets & !(yas_wire::schema::git::WATCH_DATASETS as u16) != 0 {
            return Err(Error::invalid("invalid Git watch datasets"));
        }
        options
            .validate()
            .map_err(|_| Error::invalid("invalid Git watch options"))?;
        let repository = self.repository(repository_handle)?;
        let ref_prefixes = options
            .ref_prefixes
            .iter()
            .map(|value| {
                std::str::from_utf8(value)
                    .map(str::to_owned)
                    .map_err(|_| Error::invalid("Git ref prefix is not UTF-8"))
            })
            .collect::<Result<Vec<_>, _>>()?;
        let (refs_ms, status_ms) = settle_delays(options);
        let (untracked, ignored) = status_selection(options);
        let state_options = yas_git::StateOptions {
            wants_state: true,
            status: datasets & yas_wire::schema::git::WATCH_STATUS as u16 != 0,
            untracked,
            ignored,
            tracking: datasets & yas_wire::schema::git::WATCH_UPSTREAMS as u16 != 0,
            remotes: datasets & yas_wire::schema::git::WATCH_REMOTES as u16 != 0,
            ref_prefixes,
            refs_latency: std::time::Duration::from_millis(u64::from(refs_ms)),
            status_latency: std::time::Duration::from_millis(u64::from(status_ms)),
        };
        let state =
            StateSubscription::start(repository.handle.clone(), state_options, cancel).await?;
        Ok(Watch {
            repository_handle,
            repository_revision: repository.revision.load(Ordering::Acquire).max(1),
            datasets,
            object_algorithm: repository.object_algorithm,
            state,
        })
    }

    /// Start a watched typed query. The repository-state engine is the
    /// lossless invalidation source; after each acknowledged state change we
    /// re-evaluate the original typed query from its START cursor. This keeps
    /// WATCH_QUERY's page exactly aligned with one-shot QUERY for every query
    /// kind instead of maintaining a second set of Git readers.
    pub(crate) async fn watch_query(
        &self,
        request: &wire::WatchQuery,
        fs: Option<&yas_fs::OpenedRoots>,
        cancel: yas_git::Cancel,
    ) -> Result<QueryWatch, Error> {
        self.ensure_open()?;
        let (object_algorithm, repository_handle, log_cursors) = {
            let repository = self.repository(request.repository_handle)?;
            (
                repository.object_algorithm,
                repository.handle.clone(),
                repository.log_cursors.clone(),
            )
        };
        let discover_path = if let wire::QueryBody::Discover { source, .. } = &request.body {
            Some(self.resolve_source(source, fs).await?)
        } else {
            None
        };
        let query = wire::Query {
            repository_handle: request.repository_handle,
            max_records: request.max_records,
            cursor: wire::QueryCursor::Start,
            // Watched pages are always inline and state credit accounts for
            // the complete event, so this value is deliberately unused.
            initial_receive_credit: 0,
            body: request.body.clone(),
            extensions: if request.supports_log_tokens() {
                Extensions(vec![wire::log_token_extension()])
            } else if request.supports_patch_fragments() {
                Extensions(vec![wire::patch_fragment_extension()])
            } else {
                Extensions::default()
            },
        };
        let options = request
            .options()
            .map_err(|_| Error::invalid("invalid Git query watch timing"))?;
        let state = StateSubscription::start(
            repository_handle.clone(),
            query_watch_state_options(&request.body, &options),
            cancel.clone(),
        )
        .await?;
        Ok(QueryWatch {
            object_algorithm,
            repository: repository_handle,
            log_cursors,
            request: query,
            discover_path,
            cancel,
            state,
        })
    }

    pub(crate) fn prepare_query(
        &self,
        request: wire::Query,
    ) -> Result<PreparedRead<wire::Query>, Error> {
        let repository = if request.repository_handle == 0 {
            if !matches!(request.body, wire::QueryBody::Discover { .. }) {
                return Err(Error::invalid("Git query requires a repository"));
            }
            None
        } else {
            Some(self.repository(request.repository_handle)?)
        };
        Ok(PreparedRead {
            request,
            repository,
        })
    }

    pub(crate) async fn query(
        &self,
        prepared: PreparedRead<wire::Query>,
        fs: Option<&yas_fs::OpenedRoots>,
        delivery: yas_git::native::QueryDelivery,
        cancel: yas_git::Cancel,
    ) -> Result<QueryData, Error> {
        self.ensure_open()?;
        let PreparedRead {
            request,
            repository,
        } = prepared;
        let discover_path = if let wire::QueryBody::Discover { source, .. } = &request.body {
            Some(self.resolve_source(source, fs).await?)
        } else {
            None
        };
        git_worker(cancel, move |cancel| {
            let repo = repository.as_deref();
            run_query_with_cursors(
                repo.map(|repo| &repo.handle),
                repo.map_or(yas_wire::schema::git::OBJECT_SHA1 as u8, |repo| {
                    repo.object_algorithm
                }),
                &request,
                discover_path.as_deref(),
                delivery,
                cancel,
                repo.map(|repo| repo.log_cursors.as_ref()),
            )
        })
        .await
    }

    pub(crate) fn prepare_fetch(&self, request: wire::Fetch) -> Result<PreparedFetch, Error> {
        self.ensure_open()?;
        // A pipelined CLOSE can run before the first poll of the worker.
        let repository = self.repository(request.repository_handle)?;
        Ok(PreparedFetch {
            request,
            repository,
        })
    }
}

impl PreparedFetch {
    pub(crate) async fn run(&self, cancel: yas_git::Cancel) -> Result<wire::FetchResult, Error> {
        let Self {
            request,
            repository,
        } = self;
        let object_algorithm = repository.object_algorithm;
        let handle = repository.handle.clone();
        let remote = std::str::from_utf8(&request.remote)
            .map_err(|_| Error::invalid("Git remote is not UTF-8"))?
            .to_owned();
        let refspecs = request
            .refspecs
            .iter()
            .map(|value| {
                std::str::from_utf8(value)
                    .map(str::to_owned)
                    .map_err(|_| Error::invalid("Git refspec is not UTF-8"))
            })
            .collect::<Result<Vec<_>, _>>()?;
        let flags = map_u16_flags(request.flags, yas_wire::schema::git::FETCH_FLAGS, "FETCH")?;
        let timeout_ms = request.timeout_ms;
        let response = git_worker(cancel, move |cancel| {
            handle
                .native_fetch(&remote, &refspecs, flags, timeout_ms, cancel)
                .map_err(native_error)
        })
        .await?;
        let mut refs = Vec::new();
        for record in response.refs {
            let yas_git::native::FetchRef {
                forced,
                pruned,
                new_ref,
                tag_update,
                status,
                old_object,
                new_object,
                name,
                detail,
            } = record;
            refs.push(wire::FetchRefResult {
                flags: map_fetch_ref_flags(forced, pruned, new_ref, tag_update),
                status: native_status(status).code(),
                old: optional_oid(object_algorithm, old_object)?,
                new: optional_oid(object_algorithm, new_object)?,
                name,
                detail,
            });
        }
        let repository_revision = repository
            .revision
            .fetch_add(1, Ordering::AcqRel)
            .saturating_add(1);
        Ok(wire::FetchResult {
            repository_revision,
            refs,
            extensions: Extensions::default(),
        })
    }
}

impl Session {
    fn repository(&self, repository_handle: u64) -> Result<Arc<Repository>, Error> {
        self.inner
            .repositories
            .lock()
            .unwrap()
            .get(&repository_handle)
            .cloned()
            .ok_or_else(|| Error::new(Status::NotFound, "unknown Git repository"))
    }

    async fn resolve_source(
        &self,
        source: &wire::RepositorySource,
        fs: Option<&yas_fs::OpenedRoots>,
    ) -> Result<PathBuf, Error> {
        match source {
            wire::RepositorySource::PlatformPath(path) => platform_path(path),
            wire::RepositorySource::Fs { root_handle, path } => fs
                .ok_or_else(|| Error::new(Status::NotFound, "unknown FS session"))?
                .resolved_path(*root_handle, path)
                .await
                .map_err(|error| Error::new(Status::NotFound, error.to_string())),
            wire::RepositorySource::Submodule { .. } => {
                Err(Error::invalid("nested Git submodule source"))
            }
            wire::RepositorySource::TerminalCwd {
                terminal_handle,
                suffix,
            } => {
                let cwd = terminal_cwd(&self.inner.runtime.inner.app, *terminal_handle)
                    .await
                    .ok_or_else(|| {
                        Error::new(Status::NotFound, "terminal has no working directory")
                    })?;
                let mut path = PathBuf::from(cwd);
                append_path(&mut path, suffix)?;
                Ok(path)
            }
        }
    }

    fn ensure_open(&self) -> Result<(), Error> {
        if self.inner.closed.load(Ordering::Acquire) {
            Err(Error::new(Status::Unavailable, "Git session is closed"))
        } else {
            Ok(())
        }
    }

    fn next_repository_handle(&self) -> Result<u64, Error> {
        let candidate = self
            .inner
            .runtime
            .inner
            .next_repository
            .fetch_add(1, Ordering::Relaxed);
        if candidate == 0 || candidate == u64::MAX {
            return Err(Error::exhausted("Git repository handle space exhausted"));
        }
        Ok(candidate)
    }
}

impl Watch {
    pub(crate) fn observe_events(
        &self,
        callback: Box<yas_fssync::backend::EventCallback>,
    ) -> Option<yas_fssync::backend::EventObserver> {
        self.state.observe_events(callback)
    }

    pub(crate) async fn next(&mut self) -> Option<Result<WatchEvent, Error>> {
        match self.state.receiver.recv().await? {
            yas_git::native::StateEvent::Snapshot { state_id, records } => Some(
                convert_state_snapshot(self.datasets, self.object_algorithm, state_id, records)
                    .map(|records| WatchEvent::Snapshot { state_id, records }),
            ),
            yas_git::native::StateEvent::Closed(reason) => {
                Some(Ok(WatchEvent::Closed(wire::Closed {
                    repository_handle: self.repository_handle,
                    repository_revision: self.repository_revision,
                    reason: map_closed_reason(reason),
                    detail: "Git repository watch closed".to_string(),
                })))
            }
        }
    }

    pub(crate) async fn acknowledge(&self, state_id: u32) {
        self.state.acknowledge(state_id).await;
    }
}

impl QueryWatch {
    pub(crate) fn observe_events(
        &self,
        callback: Box<yas_fssync::backend::EventCallback>,
    ) -> Option<yas_fssync::backend::EventObserver> {
        self.state.observe_events(callback)
    }

    pub(crate) async fn next(&mut self, inline_bytes: usize) -> Option<QueryWatchUpdate> {
        let yas_git::native::StateEvent::Snapshot { state_id, .. } =
            self.state.receiver.recv().await?
        else {
            return None;
        };
        let repository = self.repository.clone();
        let object_algorithm = self.object_algorithm;
        let request = self.request.clone();
        let discover_path = self.discover_path.clone();
        let log_cursors = self.log_cursors.clone();
        let converted = git_worker(self.cancel.clone(), move |cancel| {
            run_query_with_cursors(
                Some(&repository),
                object_algorithm,
                &request,
                discover_path.as_deref(),
                yas_git::native::QueryDelivery {
                    inline_bytes,
                    transfer_bytes: 0,
                },
                cancel,
                Some(&log_cursors),
            )
        })
        .await
        .and_then(inline_watched_content);
        Some(QueryWatchUpdate {
            update_id: state_id,
            result: converted,
        })
    }

    pub(crate) async fn acknowledge(&self, update_id: u32) {
        self.state.acknowledge(update_id).await;
    }
}

impl Drop for QueryWatch {
    fn drop(&mut self) {
        // Aborting the watch task alone detaches any blocking reevaluation.
        self.cancel.cancel();
    }
}

/// WATCH_QUERY pages cannot contain Transfer descriptors because their state
/// credit accounts for the complete event. Convert content windows to inline
/// typed records, or surface a recoverable page error when the requested
/// window exceeds the negotiated v1 inline bound.
fn inline_watched_content(mut data: QueryData) -> Result<QueryData, Error> {
    let mut records = Vec::with_capacity(data.records.len());
    for item in data.records {
        match item {
            QueryItem::Record(record) => records.push(QueryItem::Record(record)),
            QueryItem::Content(content) => {
                if content.bytes.len() > yas_wire::schema::git::MAX_INLINE_BYTES as usize {
                    return Err(Error::exhausted(
                        "Git watched-query content exceeds the inline page limit",
                    ));
                }
                let next_offset = content
                    .offset
                    .checked_add(content.bytes.len() as u64)
                    .ok_or_else(|| Error::new(Status::Internal, "Git content offset overflow"))?;
                let record = wire::ContentRecord {
                    object: content.object,
                    byte_len: content.byte_len,
                    offset: content.offset,
                    next_offset,
                    delivery: wire::ContentDelivery::Inline(content.bytes),
                };
                records.push(QueryItem::Record(match content.kind {
                    ContentKind::Blob => wire::QueryRecord::Blob(record),
                    ContentKind::Patch => wire::QueryRecord::PatchContent(record),
                }));
            }
        }
    }
    data.records = records;
    Ok(data)
}

impl Drop for SessionInner {
    fn drop(&mut self) {
        self.closed.store(true, Ordering::Release);
        self.repositories.lock().unwrap().clear();
    }
}

fn native_error(error: yas_git::native::Failure) -> Error {
    Error::new(
        match error.status {
            yas_git::native::Status::Ok => Status::Ok,
            yas_git::native::Status::NotFound => Status::NotFound,
            yas_git::native::Status::WrongType | yas_git::native::Status::Invalid => {
                Status::Invalid
            }
            yas_git::native::Status::Permission => Status::Unavailable,
            yas_git::native::Status::ResourceExhausted => Status::ResourceExhausted,
            yas_git::native::Status::Cancelled => Status::Cancelled,
            yas_git::native::Status::Conflict => Status::Conflict,
            yas_git::native::Status::Timeout => Status::Timeout,
            yas_git::native::Status::Other => Status::Internal,
        },
        error.detail,
    )
}

fn native_status(status: yas_git::native::Status) -> Status {
    match status {
        yas_git::native::Status::Ok => Status::Ok,
        yas_git::native::Status::NotFound => Status::NotFound,
        yas_git::native::Status::WrongType | yas_git::native::Status::Invalid => Status::Invalid,
        yas_git::native::Status::Permission => Status::Unavailable,
        yas_git::native::Status::ResourceExhausted => Status::ResourceExhausted,
        yas_git::native::Status::Cancelled => Status::Cancelled,
        yas_git::native::Status::Conflict => Status::Conflict,
        yas_git::native::Status::Timeout => Status::Timeout,
        yas_git::native::Status::Other => Status::Internal,
    }
}

#[cfg(test)]
fn run_query(
    repository: Option<&yas_git::RepoHandle>,
    object_algorithm: u8,
    request: &wire::Query,
    discover_path: Option<&Path>,
    delivery: yas_git::native::QueryDelivery,
    cancel: &yas_git::Cancel,
) -> Result<QueryData, Error> {
    run_query_with_cursors(
        repository,
        object_algorithm,
        request,
        discover_path,
        delivery,
        cancel,
        None,
    )
}

fn run_query_with_cursors(
    repository: Option<&yas_git::RepoHandle>,
    object_algorithm: u8,
    request: &wire::Query,
    discover_path: Option<&Path>,
    delivery: yas_git::native::QueryDelivery,
    cancel: &yas_git::Cancel,
    log_cursors: Option<&LogCursors>,
) -> Result<QueryData, Error> {
    use wire::QueryBody;

    let max_records = match request.max_records {
        0 => wire::MAX_QUERY_RECORDS,
        limit => usize::from(limit).min(wire::MAX_QUERY_RECORDS),
    };
    let delivery = yas_git::native::QueryDelivery {
        inline_bytes: delivery.inline_bytes.min(wire::MAX_QUERY_BYTES),
        transfer_bytes: delivery.transfer_bytes.min(wire::MAX_QUERY_BYTES),
    };
    let listing = yas_git::native::ListingLimits {
        max_records,
        can_encode_path: |path| {
            fs_wire::Path::validate_components(path.split(|&byte| byte == b'/')).is_ok()
        },
        max_cursor_bytes: wire::MAX_CURSOR_BYTES,
        // Only a MESSAGE page replaces the inline count and reserved
        // u16s with a sensitive descriptor (42 fixed + 4 length + 8 extension).
        transfer_cursor_bytes: delivery.inline_bytes.saturating_sub(54 - 4),
        delivery,
    };

    match &request.body {
        QueryBody::Resolve { spec } => {
            let repository = repository.ok_or_else(|| Error::invalid("missing repository"))?;
            let spec = std::str::from_utf8(spec)
                .map_err(|_| Error::invalid("Git revision specification is not UTF-8"))?;
            let response = repository
                .native_resolve(spec, cancel)
                .map_err(native_error)?;
            let records = response
                .tips
                .into_iter()
                .map(|object| {
                    object_item(
                        object_algorithm,
                        object,
                        yas_wire::schema::git::OBJECT_ROLE_TIP,
                    )
                })
                .chain(response.hides.into_iter().map(|object| {
                    object_item(
                        object_algorithm,
                        object,
                        yas_wire::schema::git::OBJECT_ROLE_HIDE,
                    )
                }))
                .collect::<Result<Vec<_>, _>>()?;
            Ok(query_page(records, wire::QueryCursor::Start))
        }
        QueryBody::MergeBase { objects } => {
            let repository = repository.ok_or_else(|| Error::invalid("missing repository"))?;
            let objects = objects
                .iter()
                .map(engine_oid)
                .collect::<Result<Vec<_>, _>>()?;
            let bases = repository
                .native_merge_base(&objects, cancel)
                .map_err(native_error)?;
            let records = bases
                .into_iter()
                .map(|object| {
                    object_item(
                        object_algorithm,
                        object,
                        yas_wire::schema::git::OBJECT_ROLE_RESULT,
                    )
                })
                .collect::<Result<Vec<_>, _>>()?;
            Ok(query_page(records, wire::QueryCursor::Start))
        }
        QueryBody::Log { .. } => run_log(
            repository.ok_or_else(|| Error::invalid("missing repository"))?,
            object_algorithm,
            request,
            listing,
            cancel,
            log_cursors.filter(|_| request.supports_log_tokens()),
        ),
        QueryBody::Tree { tree, path } => {
            let repository = repository.ok_or_else(|| Error::invalid("missing repository"))?;
            let after = match &request.cursor {
                wire::QueryCursor::Start => Vec::new(),
                wire::QueryCursor::Path(path) => path.components.clone(),
                _ => return Err(Error::invalid("invalid Git TREE cursor")),
            };
            let response = repository
                .native_tree_for_delivery(
                    engine_oid(tree)?,
                    &path.components,
                    &after,
                    listing,
                    cancel,
                )
                .map_err(native_error)?;
            let mut out = Vec::new();
            let mut next = wire::QueryCursor::Start;
            for record in response.records {
                match record {
                    yas_git::native::TreeRecord::Entry {
                        kind,
                        mode,
                        object,
                        name,
                    } => out.push(QueryItem::Record(wire::QueryRecord::TreeEntry(
                        wire::TreeEntryRecord {
                            entry_kind: tree_kind(kind),
                            mode,
                            name,
                            object: required_oid(object_algorithm, object)?,
                        },
                    ))),
                    yas_git::native::TreeRecord::Cursor { after } => {
                        next = wire::QueryCursor::Path(fs_wire::Path { components: after });
                    }
                }
            }
            Ok(query_page(out, next))
        }
        QueryBody::Blob {
            object,
            path,
            offset,
            max_bytes,
            flags,
        } => {
            let repository = repository.ok_or_else(|| Error::invalid("missing repository"))?;
            let response = repository
                .native_blob(
                    engine_oid(object)?,
                    path.as_ref().map(|path| path.components.as_slice()),
                    *offset,
                    *max_bytes,
                    map_blob_flags(*flags)?,
                )
                .map_err(native_error)?;
            let item = QueryItem::Content(OwnedContent {
                kind: ContentKind::Blob,
                object: object.clone(),
                byte_len: response.byte_len,
                offset: *offset,
                bytes: response.bytes,
            });
            Ok(query_page(vec![item], wire::QueryCursor::Start))
        }
        QueryBody::Diff {
            left,
            right,
            path,
            rename_threshold,
            flags,
        } => {
            let repository = repository.ok_or_else(|| Error::invalid("missing repository"))?;
            let after = match &request.cursor {
                wire::QueryCursor::Start => Vec::new(),
                wire::QueryCursor::Path(path) => path.components.clone(),
                _ => return Err(Error::invalid("invalid Git DIFF cursor")),
            };
            let response = repository
                .native_diff_for_delivery(
                    &yas_git::native::DiffRequest {
                        flags: map_u16_flags(*flags, yas_wire::schema::git::DIFF_FLAGS, "DIFF")?,
                        rename_threshold: *rename_threshold,
                        old: native_endpoint(left)?,
                        new: native_endpoint(right)?,
                        path: path
                            .as_ref()
                            .map(|path| path.components.clone())
                            .unwrap_or_default(),
                        after,
                    },
                    listing,
                    cancel,
                )
                .map_err(native_error)?;
            let mut out = Vec::new();
            let mut next = wire::QueryCursor::Start;
            for record in response.records {
                match record {
                    yas_git::native::DiffRecord::Entry {
                        status,
                        similarity_percent,
                        binary,
                        submodule,
                        filtered,
                        old_mode,
                        new_mode,
                        old_object,
                        new_object,
                        old_path,
                        new_path,
                    } => out.push(QueryItem::Record(wire::QueryRecord::Diff(
                        wire::DiffRecord {
                            status: diff_status(status)?,
                            similarity_percent,
                            flags: map_diff_record_flags(binary, submodule, filtered),
                            old_path: old_path.map(|components| fs_wire::Path { components }),
                            new_path: new_path.map(|components| fs_wire::Path { components }),
                            old_mode,
                            new_mode,
                            old_object: optional_oid(object_algorithm, old_object)?,
                            new_object: optional_oid(object_algorithm, new_object)?,
                        },
                    ))),
                    yas_git::native::DiffRecord::Base(object) => out.push(object_item(
                        object_algorithm,
                        object,
                        yas_wire::schema::git::OBJECT_ROLE_RESULT,
                    )?),
                    yas_git::native::DiffRecord::Cursor(after) => {
                        next = wire::QueryCursor::Path(fs_wire::Path { components: after });
                        if !matches!(next.encode(), Ok(bytes) if bytes.len() <= wire::MAX_CURSOR_BYTES)
                        {
                            return Err(Error::exhausted("Git diff cursor exceeds page limits"));
                        }
                    }
                }
            }
            Ok(query_page(out, next))
        }
        QueryBody::Patch {
            left,
            right,
            path,
            context_lines,
            rename_threshold,
            max_bytes,
            flags,
        } => {
            let repository = repository.ok_or_else(|| Error::invalid("missing repository"))?;
            let (after, after_position, after_offset, after_snapshot) = match &request.cursor {
                wire::QueryCursor::Start => (Vec::new(), 0, 0, 0),
                wire::QueryCursor::Patch { path, position } => {
                    (path.components.clone(), *position, 0, 0)
                }
                wire::QueryCursor::PatchFragment {
                    path,
                    position,
                    offset,
                    snapshot,
                } => (path.components.clone(), *position, *offset, *snapshot),
                _ => return Err(Error::invalid("invalid Git PATCH cursor")),
            };
            let response = repository
                .native_patch_with_limits(
                    &yas_git::native::PatchRequest {
                        flags: *flags,
                        context_lines: *context_lines,
                        rename_threshold: *rename_threshold,
                        old: native_endpoint(left)?,
                        new: native_endpoint(right)?,
                        path: path
                            .as_ref()
                            .map(|path| path.components.clone())
                            .unwrap_or_default(),
                        max_bytes: *max_bytes,
                        after,
                        after_position,
                        after_offset,
                        after_snapshot,
                    },
                    listing,
                    wire::MAX_QUERY_BYTES,
                    cancel,
                )
                .map_err(native_error)?;
            let records = match response {
                yas_git::native::PatchResult::Text(data) => {
                    let object = match endpoint_content_object(right)
                        .or_else(|| endpoint_content_object(left))
                    {
                        Some(object) => object,
                        None => null_object(object_algorithm)?,
                    };
                    let byte_len = data.len() as u64;
                    return Ok(query_page(
                        vec![QueryItem::Content(OwnedContent {
                            kind: ContentKind::Patch,
                            object,
                            byte_len,
                            offset: 0,
                            bytes: data,
                        })],
                        wire::QueryCursor::Start,
                    ));
                }
                yas_git::native::PatchResult::Structured(records) => records,
            };
            let mut out = Vec::new();
            let mut next = wire::QueryCursor::Start;
            for record in records {
                match record {
                    yas_git::native::PatchRecord::File {
                        status,
                        similarity_percent,
                        binary,
                        filtered,
                        old_path,
                        new_path,
                    } => out.push(QueryItem::Record(wire::QueryRecord::PatchFile(
                        wire::PatchFileRecord {
                            status: diff_status(status)?,
                            similarity_percent,
                            flags: map_patch_file_flags(binary, filtered),
                            old_path: old_path.map(|components| fs_wire::Path { components }),
                            new_path: new_path.map(|components| fs_wire::Path { components }),
                        },
                    ))),
                    yas_git::native::PatchRecord::Row {
                        fragment,
                        old_line,
                        new_line,
                        old_text,
                        new_text,
                        old_spans,
                        new_spans,
                    } => {
                        let row = wire::PatchRowRecord {
                            old_line,
                            new_line,
                            old_text,
                            new_text,
                            old_spans: patch_spans(old_spans),
                            new_spans: patch_spans(new_spans),
                        };
                        let record =
                            match fragment {
                                Some((offset, more)) => wire::QueryRecord::PatchRowFragment(
                                    wire::PatchRowFragmentRecord { offset, more, row },
                                ),
                                None => wire::QueryRecord::PatchRow(row),
                            };
                        out.push(QueryItem::Record(record));
                    }
                    yas_git::native::PatchRecord::Gap { old_line, new_line } => {
                        out.push(QueryItem::Record(wire::QueryRecord::PatchGap(
                            wire::PatchGapRecord { old_line, new_line },
                        )))
                    }
                    yas_git::native::PatchRecord::Base(object) => out.push(QueryItem::Record(
                        wire::QueryRecord::PatchBase(wire::PatchBaseRecord {
                            object: required_oid(object_algorithm, object)?,
                        }),
                    )),
                    yas_git::native::PatchRecord::Cursor {
                        after,
                        position,
                        offset,
                        snapshot,
                    } => {
                        let path = fs_wire::Path { components: after };
                        next = if offset == 0 {
                            wire::QueryCursor::Patch { path, position }
                        } else {
                            wire::QueryCursor::PatchFragment {
                                path,
                                position,
                                offset,
                                snapshot,
                            }
                        };
                        let cleanup = repository.pending_patch_cleanup();
                        // A valid Git path may exceed the smaller cursor limit.
                        if !matches!(next.encode(), Ok(bytes) if bytes.len() <= wire::MAX_CURSOR_BYTES)
                        {
                            cleanup();
                            return Err(Error::exhausted("Git patch cursor exceeds page limits"));
                        }
                        if cancel.is_cancelled() {
                            cleanup();
                            return Err(Error::new(Status::Cancelled, "Git query cancelled"));
                        }
                        // A client may stop reading before the final page.
                        // Evict idle blobs without invalidating the cursor.
                        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
                            runtime.spawn(async move {
                                tokio::time::sleep(std::time::Duration::from_secs(30)).await;
                                cleanup();
                            });
                        }
                    }
                }
            }
            // The first fragment always has a continuation. A final
            // fragment is reachable only by replaying that cursor.
            if matches!(next, wire::QueryCursor::PatchFragment { .. })
                && !request.supports_patch_fragments()
            {
                return Err(Error::exhausted("Git patch row requires fragment support"));
            }
            Ok(query_page(out, next))
        }
        QueryBody::Index { path, flags } => {
            let repository = repository.ok_or_else(|| Error::invalid("missing repository"))?;
            // The repository engine enumerates the index. Staged is its natural
            // dataset; zero preserves its historical default.
            if *flags & !(yas_wire::schema::git::INDEX_STAGED as u16) != 0 {
                return Err(Error::new(
                    Status::Unsupported,
                    "unstaged, untracked, and ignored INDEX datasets are unavailable",
                ));
            }
            let after = match &request.cursor {
                wire::QueryCursor::Start => Vec::new(),
                wire::QueryCursor::Path(path) => path.components.clone(),
                _ => return Err(Error::invalid("invalid Git INDEX cursor")),
            };
            let response = repository
                .native_index_for_delivery(
                    path.as_ref()
                        .map(|path| path.components.as_slice())
                        .unwrap_or_default(),
                    &after,
                    listing,
                    cancel,
                )
                .map_err(native_error)?;
            let mut out = Vec::new();
            let mut next = wire::QueryCursor::Start;
            for record in response.records {
                match record {
                    yas_git::native::IndexRecord::Entry {
                        stage,
                        intent_to_add,
                        skip_worktree,
                        mode,
                        size,
                        modified_unix_ns,
                        object,
                        path,
                    } => out.push(QueryItem::Record(wire::QueryRecord::IndexEntry(
                        wire::IndexEntryRecord {
                            stage,
                            status: yas_wire::schema::git::INDEX_STATUS_UNMODIFIED as u8,
                            flags: map_index_flags(stage, intent_to_add, skip_worktree),
                            path: fs_wire::Path { components: path },
                            mode,
                            size,
                            modified_unix_ns: i64::try_from(modified_unix_ns).unwrap_or(i64::MAX),
                            object: required_oid(object_algorithm, object)?,
                        },
                    ))),
                    yas_git::native::IndexRecord::Cursor(after) => {
                        next = wire::QueryCursor::Path(fs_wire::Path { components: after });
                    }
                }
            }
            Ok(query_page(out, next))
        }
        QueryBody::Discover {
            max_depth, flags, ..
        } => {
            let path = discover_path.ok_or_else(|| Error::invalid("missing discovery source"))?;
            let after = match &request.cursor {
                wire::QueryCursor::Start => None,
                wire::QueryCursor::PlatformPath(path) => Some(platform_path(path)?),
                _ => return Err(Error::invalid("invalid Git DISCOVER cursor")),
            };
            let response = yas_git::native::discover_path(
                map_u16_flags(
                    *flags,
                    yas_wire::schema::git::DISCOVER_QUERY_FLAGS,
                    "DISCOVER",
                )?,
                u8::try_from(*max_depth).unwrap_or(u8::MAX),
                path,
                after.as_deref(),
                cancel,
            )
            .map_err(native_error)?;
            let mut out = Vec::new();
            let mut next = wire::QueryCursor::Start;
            for record in response.records {
                match record {
                    yas_git::native::DiscoveryRecord::Repository {
                        bare,
                        linked,
                        submodule,
                        object_format,
                        worktree_path,
                        git_dir,
                    } => {
                        let object_algorithm = match object_format {
                            yas_git::native::ObjectFormat::Sha1 => {
                                yas_wire::schema::git::OBJECT_SHA1 as u8
                            }
                            yas_git::native::ObjectFormat::Sha256 => {
                                yas_wire::schema::git::OBJECT_SHA256 as u8
                            }
                        };
                        out.push(QueryItem::Record(wire::QueryRecord::Discovery(
                            wire::DiscoveryRecord {
                                flags: map_discovery_flags(bare, linked, submodule),
                                object_algorithm,
                                worktree_path: worktree_path
                                    .as_deref()
                                    .map(platform_path_bytes)
                                    .transpose()?
                                    .unwrap_or_default(),
                                git_dir: platform_path_bytes(&git_dir)?,
                            },
                        )));
                    }
                    yas_git::native::DiscoveryRecord::Cursor(after) => {
                        next = wire::QueryCursor::PlatformPath(platform_path_bytes(&after)?);
                    }
                }
            }
            bounded_listing_page(out, next, listing, 0)
        }
        QueryBody::Blame {
            object,
            path,
            start_line,
            line_count,
            flags,
        } => {
            let repository = repository.ok_or_else(|| Error::invalid("missing repository"))?;
            let first_line = (*start_line).max(1);
            let start_line = match request.cursor {
                wire::QueryCursor::Start => first_line,
                wire::QueryCursor::Position(position) => u32::try_from(position)
                    .unwrap_or(u32::MAX)
                    .saturating_add(1),
                _ => return Err(Error::invalid("invalid Git BLAME cursor")),
            };
            // A continuation must end where the original range did.
            let line_count = match *line_count {
                0 => 0,
                count => {
                    let left = first_line.saturating_add(count).saturating_sub(start_line);
                    if left == 0 {
                        return Ok(query_page(Vec::new(), wire::QueryCursor::Start));
                    }
                    left.min(count)
                }
            };
            let response = repository
                .native_blame(
                    engine_oid(object)?,
                    &path.components,
                    start_line,
                    line_count,
                    map_u16_flags(*flags, yas_wire::schema::git::BLAME_FLAGS, "BLAME")?,
                    cancel,
                )
                .map_err(native_error)?;
            let mut out = Vec::new();
            let mut next = wire::QueryCursor::Start;
            for record in response.records {
                match record {
                    yas_git::native::BlameRecord::Range { start_line, .. }
                        if out.len() == max_records =>
                    {
                        next = wire::QueryCursor::Position(u64::from(start_line) - 1);
                        break;
                    }
                    yas_git::native::BlameRecord::Range {
                        flags,
                        commit,
                        start_line,
                        line_count,
                        original_start_line,
                        original_path,
                    } => out.push(QueryItem::Record(wire::QueryRecord::Blame(
                        wire::BlameRecord {
                            flags: u16::from(flags),
                            start_line,
                            end_line: start_line.saturating_add(line_count),
                            original_start_line,
                            commit: required_oid(object_algorithm, commit)?,
                            original_path: original_path
                                .map(|components| fs_wire::Path { components }),
                            author: Vec::new(),
                            summary: Vec::new(),
                        },
                    ))),
                    yas_git::native::BlameRecord::Cursor(position) => {
                        next = wire::QueryCursor::Position(position);
                    }
                }
            }
            bounded_listing_page(out, next, listing, 0)
        }
        QueryBody::Reflog { name, flags } => {
            let repository = repository.ok_or_else(|| Error::invalid("missing repository"))?;
            let name = std::str::from_utf8(name)
                .map_err(|_| Error::invalid("Git reflog name is not UTF-8"))?;
            let after_pos = match request.cursor {
                wire::QueryCursor::Start => 0,
                wire::QueryCursor::Position(position) => position,
                _ => return Err(Error::invalid("invalid Git REFLOG cursor")),
            };
            let response = repository
                .native_reflog(
                    name,
                    map_u16_flags(*flags, yas_wire::schema::git::REFLOG_FLAGS, "REFLOG")?,
                    max_records as u16,
                    after_pos,
                    cancel,
                )
                .map_err(native_error)?;
            let mut out = Vec::new();
            let mut next = wire::QueryCursor::Start;
            let mut index = after_pos;
            for record in response.records {
                match record {
                    yas_git::native::ReflogRecord::Entry {
                        flags,
                        old_object,
                        new_object,
                        committed_unix_seconds,
                        timezone_minutes,
                        message,
                    } => {
                        out.push(QueryItem::Record(wire::QueryRecord::Reflog(
                            wire::ReflogRecord {
                                flags: u16::from(flags),
                                index,
                                old_object: wire_oid(object_algorithm, old_object)?,
                                new_object: wire_oid(object_algorithm, new_object)?,
                                committer: Vec::new(),
                                committed_unix_seconds,
                                timezone_minutes,
                                message,
                            },
                        )));
                        index = index.saturating_add(1);
                    }
                    yas_git::native::ReflogRecord::Cursor(position) => {
                        next = wire::QueryCursor::Position(position);
                    }
                }
            }
            bounded_listing_page(out, next, listing, after_pos)
        }
        QueryBody::Worktrees => {
            let repository = repository.ok_or_else(|| Error::invalid("missing repository"))?;
            let after_pos = match request.cursor {
                wire::QueryCursor::Start => 0,
                wire::QueryCursor::Position(position) => position,
                _ => return Err(Error::invalid("invalid Git WORKTREES cursor")),
            };
            let response = repository
                .native_worktrees(after_pos, cancel)
                .map_err(native_error)?;
            let mut out = Vec::new();
            let mut next = wire::QueryCursor::Start;
            for record in response.records {
                match record {
                    yas_git::native::WorktreeRecord::Worktree {
                        bare,
                        main,
                        current,
                        locked,
                        prunable,
                        detached,
                        head,
                        path,
                        branch,
                        lock_reason,
                    } => out.push(QueryItem::Record(wire::QueryRecord::Worktree(
                        wire::WorktreeRecord {
                            flags: map_worktree_flags(
                                bare, main, current, locked, prunable, detached,
                            ),
                            path: path
                                .as_deref()
                                .map(platform_path_bytes)
                                .transpose()?
                                .unwrap_or_default(),
                            head: optional_oid(object_algorithm, head)?,
                            // A bare HEAD can be symbolic, but it has no checked-out branch.
                            branch: if bare { Vec::new() } else { branch },
                            lock_reason,
                        },
                    ))),
                    yas_git::native::WorktreeRecord::Cursor(position) => {
                        next = wire::QueryCursor::Position(position);
                    }
                }
            }
            bounded_listing_page(out, next, listing, after_pos)
        }
    }
}

// These readers cap their own work before the adapter knows the encoded
// sizes. Keep the last complete page that also leaves room for its cursor.
// The final record can fit even when a preceding cursor did not.
fn bounded_listing_page(
    mut records: Vec<QueryItem>,
    next: wire::QueryCursor,
    limits: yas_git::native::ListingLimits,
    after_pos: u64,
) -> Result<QueryData, Error> {
    if records.is_empty() {
        return Ok(query_page(records, next));
    }
    let mut bytes = 0;
    let mut boundary = None;
    for (i, item) in records.iter().take(limits.max_records).enumerate() {
        let QueryItem::Record(record) = item else {
            unreachable!()
        };
        // Native fields can exceed their wire limits. Preserve earlier
        // records and report exhaustion only when the oversized entry
        // is first on its page.
        let oversized = match record {
            wire::QueryRecord::Blame(range) => range.original_path.as_ref().is_some_and(|path| {
                fs_wire::Path::validate_components(path.components.iter().map(Vec::as_slice))
                    .is_err()
            }),
            wire::QueryRecord::Discovery(entry) => {
                entry.worktree_path.len().max(entry.git_dir.len())
                    > yas_wire::schema::git::MAX_PATH_BYTES as usize
            }
            wire::QueryRecord::Reflog(entry) => {
                entry.message.len() > yas_wire::schema::git::MAX_MESSAGE_BYTES as usize
            }
            wire::QueryRecord::Worktree(entry) => {
                entry.lock_reason.len() > yas_wire::schema::git::MAX_SUMMARY_BYTES as usize
                    || entry.branch.len() > wire::MAX_SPEC_BYTES
                    || entry.path.len() > yas_wire::schema::git::MAX_PATH_BYTES as usize
            }
            _ => false,
        };
        if oversized {
            break;
        }
        let typed = record
            .encode_typed()
            .map_err(|error| Error::new(Status::Internal, error.to_string()))?;
        bytes += 8 + typed.body.len();
        if !limits.fits_with_cursor(bytes, 0) {
            break;
        }
        let count = i + 1;
        let cursor = if count == records.len() {
            next.clone()
        } else {
            match record {
                wire::QueryRecord::Blame(range) => {
                    wire::QueryCursor::Position(u64::from(range.end_line - 1))
                }
                wire::QueryRecord::Reflog(_) | wire::QueryRecord::Worktree(_) => {
                    wire::QueryCursor::Position(after_pos + count as u64)
                }
                wire::QueryRecord::Discovery(repo) => {
                    wire::QueryCursor::PlatformPath(if repo.worktree_path.is_empty() {
                        repo.git_dir.clone()
                    } else {
                        repo.worktree_path.clone()
                    })
                }
                _ => unreachable!(),
            }
        };
        if let Ok(encoded) = cursor.encode()
            && limits.fits_with_cursor(bytes, encoded.len())
        {
            boundary = Some((count, cursor));
        }
    }
    let Some((count, cursor)) = boundary else {
        return Err(Error::exhausted("Git listing entry exceeds page limits"));
    };
    records.truncate(count);
    Ok(query_page(records, cursor))
}

// A token is only meaningful on the OPEN that issued it. Never reuse
// IDs across opens, even if an old continuation outlives a CLOSE.
static NEXT_LOG_TOKEN: AtomicU64 = AtomicU64::new(1);
const LOG_TOKEN_BYTES: usize = 12;
const MAX_LOG_CURSORS: usize = 32;
const MAX_LOG_CURSOR_BYTES: usize = 4 * 1024 * 1024;

#[derive(Default)]
struct LogCursors {
    entries: Mutex<VecDeque<(u64, Arc<LogResume>)>>,
}

#[derive(PartialEq, Eq)]
struct LogResume {
    body: Vec<u8>,
    tips: Vec<yas_git::native::Oid>,
    hides: Vec<yas_git::native::Oid>,
    follow_path: Option<yas_git::native::RepoPath>,
}

impl LogResume {
    fn retained_bytes(&self) -> usize {
        self.body.capacity()
            + (self.tips.capacity() + self.hides.capacity()) * size_of::<yas_git::native::Oid>()
            + self.follow_path.as_ref().map_or(0, |path| {
                path.capacity() * size_of::<Vec<u8>>()
                    + path.iter().map(Vec::capacity).sum::<usize>()
            })
    }
}

impl LogCursors {
    fn load(&self, id: u64, body: &wire::QueryBody) -> Result<Arc<LogResume>, Error> {
        let body = body
            .encode()
            .map_err(|_| Error::invalid("invalid Git LOG body"))?;
        let mut entries = self.entries.lock().unwrap();
        let index = entries
            .iter()
            .position(|(key, _)| *key == id)
            .ok_or_else(|| Error::new(Status::Stale, "expired Git log cursor"))?;
        if entries[index].1.body != body {
            return Err(Error::invalid("Git log cursor does not match query"));
        }
        let (_, resume) = entries.remove(index).unwrap();
        entries.push_back((id, resume.clone()));
        Ok(resume)
    }

    fn save(&self, resume: LogResume) -> Result<u64, Error> {
        let mut bytes = resume.retained_bytes();
        if bytes > MAX_LOG_CURSOR_BYTES {
            return Err(Error::exhausted("Git log frontier exceeds cache budget"));
        }
        let mut entries = self.entries.lock().unwrap();
        // Re-evaluating an unchanged watch or retrying a page must not
        // change its cursor or displace other walks.
        if let Some(index) = entries.iter().position(|(_, saved)| **saved == resume) {
            let entry = entries.remove(index).unwrap();
            let id = entry.0;
            entries.push_back(entry);
            return Ok(id);
        }
        let id = NEXT_LOG_TOKEN
            .try_update(Ordering::Relaxed, Ordering::Relaxed, |id| id.checked_add(1))
            .map_err(|_| Error::exhausted("Git log cursor IDs exhausted"))?;
        bytes += entries
            .iter()
            .map(|(_, saved)| saved.retained_bytes())
            .sum::<usize>();
        while entries.len() >= MAX_LOG_CURSORS || bytes > MAX_LOG_CURSOR_BYTES {
            bytes -= entries.pop_front().unwrap().1.retained_bytes();
        }
        entries.push_back((id, Arc::new(resume)));
        Ok(id)
    }
}

fn run_log(
    repository: &yas_git::RepoHandle,
    object_algorithm: u8,
    request: &wire::Query,
    limits: yas_git::native::ListingLimits,
    cancel: &yas_git::Cancel,
    cursors: Option<&LogCursors>,
) -> Result<QueryData, Error> {
    let wire::QueryBody::Log {
        spec,
        tips,
        hides,
        path,
        flags,
    } = &request.body
    else {
        unreachable!()
    };
    let flags = *flags;
    let objects =
        |ids: &[wire::ObjectId]| ids.iter().map(engine_oid).collect::<Result<Vec<_>, _>>();
    let (tips, hides, follow_path) = if let wire::QueryCursor::LogToken(id) = request.cursor {
        let saved = cursors
            .ok_or_else(|| Error::new(Status::Stale, "expired Git log cursor"))?
            .load(id, &request.body)?;
        (
            saved.tips.clone(),
            saved.hides.clone(),
            saved.follow_path.clone(),
        )
    } else {
        let (tips, hides) = if spec.is_empty() {
            (objects(tips)?, objects(hides)?)
        } else {
            let spec = std::str::from_utf8(spec)
                .map_err(|_| Error::invalid("Git revision specification is not UTF-8"))?;
            let response = repository
                .native_resolve(spec, cancel)
                .map_err(native_error)?;
            (response.tips, response.hides)
        };
        match &request.cursor {
            wire::QueryCursor::Start => (tips, hides, None),
            wire::QueryCursor::LogFrontier(ids) => (objects(ids)?, hides, None),
            wire::QueryCursor::LogFollow { objects: ids, path } => {
                (objects(ids)?, hides, Some(path.components.clone()))
            }
            _ => return Err(Error::invalid("invalid Git LOG cursor")),
        }
    };
    // A path lookup can emit a second record for every commit. Keep
    // the pair on one page, even at the protocol's maximum commit count.
    let limit = if path.is_some() && flags & yas_wire::schema::git::LOG_PATH_OIDS as u16 != 0 {
        request
            .max_records
            .min((wire::MAX_QUERY_RECORDS / 2) as u16)
    } else {
        request.max_records
    };
    let log = yas_git::native::LogRequest {
        flags: map_log_flags(flags)?,
        limit,
        path: path
            .as_ref()
            .map(|path| path.components.clone())
            .unwrap_or_default(),
        tips,
        hides,
    };
    let mut page = repository
        .native_log_with_limits(
            &log,
            follow_path.as_deref(),
            yas_git::native::LogLimits {
                listing: limits,
                compact_cursor_bytes: cursors.map(|_| LOG_TOKEN_BYTES),
                allow_follow_cursor: request.supports_log_tokens(),
                max_parents: yas_wire::schema::git::MAX_COMMIT_PARENTS as usize,
                max_identity_bytes: yas_wire::schema::git::MAX_IDENTITY_BYTES as usize,
                max_message_bytes: yas_wire::schema::git::MAX_MESSAGE_BYTES as usize,
            },
            cancel,
        )
        .map_err(native_error)?;
    if !page.compact_cursor {
        return convert_log_records(object_algorithm, page);
    }
    let saved = LogResume {
        body: request
            .body
            .encode()
            .map_err(|_| Error::invalid("invalid Git LOG body"))?,
        tips: std::mem::take(&mut page.frontier),
        hides: log.hides,
        follow_path: page.follow_path.take(),
    };
    page.more = false;
    let mut data = convert_log_records(object_algorithm, page)?;
    let id = cursors.expect("compact cursor enabled").save(saved)?;
    data.next_cursor = wire::QueryCursor::LogToken(id);
    Ok(data)
}

fn convert_log_records(
    object_algorithm: u8,
    page: yas_git::native::LogPage,
) -> Result<QueryData, Error> {
    let mut records = Vec::new();
    for record in page.records {
        match record {
            yas_git::native::LogRecord::Commit { message, .. }
                if message.len() > yas_wire::schema::git::MAX_MESSAGE_BYTES as usize =>
            {
                return Err(Error::exhausted(
                    "Git commit message exceeds the wire limit",
                ));
            }
            yas_git::native::LogRecord::Commit {
                lossy_encoding,
                object,
                tree,
                parents,
                authored_unix_seconds,
                author_timezone_minutes,
                committed_unix_seconds,
                committer_timezone_minutes,
                author_name,
                author_email,
                committer_name,
                committer_email,
                message,
            } => records.push(QueryItem::Record(wire::QueryRecord::Commit(
                wire::CommitRecord {
                    flags: if lossy_encoding {
                        yas_wire::schema::git::COMMIT_LOSSY_ENCODING as u16
                    } else {
                        0
                    },
                    object: required_oid(object_algorithm, object)?,
                    tree: required_oid(object_algorithm, tree)?,
                    parents: parents
                        .into_iter()
                        .map(|parent| required_oid(object_algorithm, parent))
                        .collect::<Result<Vec<_>, _>>()?,
                    authored_unix_seconds,
                    author_timezone_minutes,
                    committed_unix_seconds,
                    committer_timezone_minutes,
                    author_name,
                    author_email,
                    committer_name,
                    committer_email,
                    message,
                },
            ))),
            yas_git::native::LogRecord::PathAt {
                kind,
                mode,
                object,
                path,
            } => {
                let path = fs_wire::Path { components: path };
                // LOG_PATH_OIDS needs the name in the record itself.
                path.encode()
                    .map_err(|_| Error::exhausted("Git log path exceeds wire limits"))?;
                records.push(QueryItem::Record(wire::QueryRecord::LogPath(
                    wire::LogPathRecord {
                        entry_kind: tree_kind(kind),
                        mode,
                        object: optional_oid(object_algorithm, object)?,
                        path,
                    },
                )));
            }
        }
    }
    let next = if page.more {
        let objects = page
            .frontier
            .into_iter()
            .map(|object| required_oid(object_algorithm, object))
            .collect::<Result<Vec<_>, _>>()?;
        let cursor = match page.follow_path {
            Some(components) => wire::QueryCursor::LogFollow {
                objects,
                path: fs_wire::Path { components },
            },
            None => wire::QueryCursor::LogFrontier(objects),
        };
        // A legal set of input tips or merge parents can be too large
        // for the smaller cursor field. Never drop branches to make it fit.
        if !matches!(cursor.encode(), Ok(bytes) if bytes.len() <= wire::MAX_CURSOR_BYTES) {
            return Err(Error::exhausted("Git log frontier exceeds cursor limits"));
        }
        cursor
    } else {
        wire::QueryCursor::Start
    };
    Ok(query_page(records, next))
}

fn query_page(records: Vec<QueryItem>, next_cursor: wire::QueryCursor) -> QueryData {
    QueryData {
        records,
        next_cursor,
        total_hint: 0,
    }
}

fn convert_state_snapshot(
    datasets: u16,
    object_algorithm: u8,
    state_id: u32,
    records: Vec<yas_git::native::StateRecord>,
) -> Result<Vec<wire::EntityRecord>, Error> {
    use yas_wire::schema::git as native;
    let revision = u64::from(state_id.max(1));
    let mut converted = Vec::new();
    for record in records {
        let (key, body) = match record {
            yas_git::native::StateRecord::Head {
                detached,
                unborn,
                object,
                symbolic_target,
            } if datasets & native::WATCH_HEAD as u16 != 0 => {
                let mut mapped = 0;
                if detached {
                    mapped |= native::HEAD_DETACHED as u16;
                }
                if unborn {
                    mapped |= native::HEAD_UNBORN as u16;
                }
                (
                    b"HEAD".to_vec(),
                    wire::EntityBody::Head(wire::HeadEntityBody {
                        flags: mapped,
                        object: optional_oid(object_algorithm, object)?,
                        symbolic_target,
                    }),
                )
            }
            yas_git::native::StateRecord::Ref {
                peeled_valid,
                symbolic,
                object,
                peeled,
                name,
                symbolic_target,
            } if datasets & native::WATCH_REFS as u16 != 0 => {
                let mut mapped = 0;
                if peeled_valid {
                    mapped |= native::REF_PEELED as u16;
                }
                if symbolic {
                    mapped |= native::REF_SYMBOLIC as u16;
                }
                (
                    name,
                    wire::EntityBody::Ref(wire::RefEntityBody {
                        flags: mapped,
                        object: required_oid(object_algorithm, object)?,
                        peeled: if peeled_valid {
                            Some(required_oid(object_algorithm, peeled)?)
                        } else {
                            None
                        },
                        symbolic_target,
                    }),
                )
            }
            yas_git::native::StateRecord::Operation { kind, head, detail }
                if datasets & native::WATCH_OPERATION as u16 != 0 =>
            {
                let head = optional_oid(object_algorithm, head)?;
                (
                    b"operation".to_vec(),
                    wire::EntityBody::Operation(wire::OperationEntityBody {
                        operation_kind: kind,
                        flags: if head.is_some() {
                            native::OPERATION_HEAD_PRESENT as u8
                        } else {
                            0
                        },
                        head,
                        detail: detail.to_string(),
                    }),
                )
            }
            yas_git::native::StateRecord::Status {
                index_status,
                worktree_status,
                conflicted,
                object,
                old_path,
                path,
            } if datasets & native::WATCH_STATUS as u16 != 0 => {
                let content = optional_oid(object_algorithm, object)?;
                let old_path = old_path.map(|components| fs_wire::Path { components });
                let mut mapped = 0;
                if conflicted {
                    mapped |= native::STATE_STATUS_CONFLICTED as u16;
                }
                if content.is_some() {
                    mapped |= native::STATE_STATUS_CONTENT_PRESENT as u16;
                }
                if old_path.is_some() {
                    mapped |= native::STATE_STATUS_OLD_PATH_PRESENT as u16;
                }
                let path = fs_wire::Path { components: path };
                (
                    yas_wire::Encode::encode(&path)
                        .map_err(|_| Error::new(Status::Internal, "invalid Git status path"))?,
                    wire::EntityBody::Status(wire::StatusEntityBody {
                        index_status: status_kind(index_status)?,
                        worktree_status: status_kind(worktree_status)?,
                        flags: mapped,
                        content,
                        old_path,
                    }),
                )
            }
            yas_git::native::StateRecord::Upstream {
                gone,
                counts_valid,
                ahead,
                behind,
                name,
                upstream,
            } if datasets & native::WATCH_UPSTREAMS as u16 != 0 => {
                let mut mapped = 0;
                if gone {
                    mapped |= native::UPSTREAM_GONE as u16;
                }
                if counts_valid {
                    mapped |= native::UPSTREAM_COUNTS_VALID as u16;
                }
                (
                    name,
                    wire::EntityBody::Upstream(wire::UpstreamEntityBody {
                        flags: mapped,
                        ahead,
                        behind,
                        upstream,
                    }),
                )
            }
            yas_git::native::StateRecord::Stash {
                index,
                object,
                created_unix_seconds,
                timezone_minutes,
                message,
            } if datasets & native::WATCH_STASHES as u16 != 0 => (
                u32::from(index).to_le_bytes().to_vec(),
                wire::EntityBody::Stash(wire::StashEntityBody {
                    object: required_oid(object_algorithm, object)?,
                    created_unix_seconds,
                    timezone_minutes,
                    message,
                }),
            ),
            yas_git::native::StateRecord::Remote {
                default,
                name,
                fetch_url,
                push_url,
            } if datasets & native::WATCH_REMOTES as u16 != 0 => (
                name,
                wire::EntityBody::Remote(wire::RemoteEntityBody {
                    flags: if default {
                        native::REMOTE_DEFAULT as u16
                    } else {
                        0
                    },
                    fetch_url,
                    push_url,
                }),
            ),
            yas_git::native::StateRecord::WorktreeGeneration { count, digest }
                if datasets & native::WATCH_WORKTREE_GENERATION as u16 != 0 =>
            {
                (
                    b"worktrees".to_vec(),
                    wire::EntityBody::WorktreeGeneration(wire::WorktreeGenerationEntityBody {
                        count,
                        digest,
                    }),
                )
            }
            _ => continue,
        };
        converted.push(wire::EntityRecord {
            entity_kind: body.entity_kind(),
            key,
            revision,
            body,
            extensions: Extensions::default(),
        });
    }
    Ok(converted)
}

fn status_kind(status: u8) -> Result<u8, Error> {
    use yas_wire::schema::git as native;
    match status {
        b' ' | 0 => Ok(native::WORKTREE_STATUS_NONE as u8),
        b'A' => Ok(native::WORKTREE_STATUS_ADDED as u8),
        b'M' => Ok(native::WORKTREE_STATUS_MODIFIED as u8),
        b'D' => Ok(native::WORKTREE_STATUS_DELETED as u8),
        b'R' => Ok(native::WORKTREE_STATUS_RENAMED as u8),
        b'C' => Ok(native::WORKTREE_STATUS_COPIED as u8),
        b'T' => Ok(native::WORKTREE_STATUS_TYPE_CHANGED as u8),
        b'U' => Ok(native::WORKTREE_STATUS_UNMERGED as u8),
        b'?' => Ok(native::WORKTREE_STATUS_UNTRACKED as u8),
        b'!' => Ok(native::WORKTREE_STATUS_IGNORED as u8),
        _ => Err(Error::new(Status::Internal, "unknown Git status code")),
    }
}

fn map_closed_reason(reason: yas_git::native::ClosedReason) -> u8 {
    use yas_wire::schema::git as native;
    match reason {
        yas_git::native::ClosedReason::ClientRequest => native::CLOSED_CLIENT_REQUEST as u8,
        yas_git::native::ClosedReason::RepositoryGone => native::CLOSED_REPOSITORY_GONE as u8,
        yas_git::native::ClosedReason::PermissionLost => native::CLOSED_PERMISSION_LOST as u8,
        yas_git::native::ClosedReason::ResourceLimit => native::CLOSED_RESOURCE_LIMIT as u8,
        yas_git::native::ClosedReason::BackendFailed => native::CLOSED_BACKEND_FAILED as u8,
    }
}

fn object_item(algorithm: u8, object: yas_git::native::Oid, role: u64) -> Result<QueryItem, Error> {
    Ok(QueryItem::Record(wire::QueryRecord::Object(
        wire::ObjectRecord {
            role: role as u8,
            object: required_oid(algorithm, object)?,
        },
    )))
}

fn engine_oid(object: &wire::ObjectId) -> Result<yas_git::native::Oid, Error> {
    let expected = match object.algorithm {
        value if value == yas_wire::schema::git::OBJECT_SHA1 as u8 => 20,
        value if value == yas_wire::schema::git::OBJECT_SHA256 as u8 => 32,
        _ => return Err(Error::invalid("unsupported Git object algorithm")),
    };
    if object.bytes.len() != expected {
        return Err(Error::invalid("invalid Git object length"));
    }
    let mut value = [0; 32];
    value[..expected].copy_from_slice(&object.bytes);
    Ok(value)
}

fn required_oid(algorithm: u8, object: yas_git::native::Oid) -> Result<wire::ObjectId, Error> {
    optional_oid(algorithm, object)?
        .ok_or_else(|| Error::new(Status::Internal, "missing Git object ID"))
}

fn wire_oid(algorithm: u8, object: yas_git::native::Oid) -> Result<wire::ObjectId, Error> {
    let length = match algorithm {
        value if value == yas_wire::schema::git::OBJECT_SHA1 as u8 => 20,
        value if value == yas_wire::schema::git::OBJECT_SHA256 as u8 => 32,
        _ => {
            return Err(Error::new(
                Status::Internal,
                "unsupported Git object algorithm",
            ));
        }
    };
    if object[length..].iter().any(|byte| *byte != 0) {
        return Err(Error::new(Status::Internal, "malformed Git object ID"));
    }
    Ok(wire::ObjectId {
        algorithm,
        bytes: object[..length].to_vec(),
    })
}

fn optional_oid(
    algorithm: u8,
    object: yas_git::native::Oid,
) -> Result<Option<wire::ObjectId>, Error> {
    if object.iter().all(|byte| *byte == 0) {
        return Ok(None);
    }
    let length = match algorithm {
        value if value == yas_wire::schema::git::OBJECT_SHA1 as u8 => 20,
        value if value == yas_wire::schema::git::OBJECT_SHA256 as u8 => 32,
        _ => {
            return Err(Error::new(
                Status::Internal,
                "unsupported Git object algorithm",
            ));
        }
    };
    if object[length..].iter().any(|byte| *byte != 0) {
        return Err(Error::new(Status::Internal, "malformed Git object ID"));
    }
    Ok(Some(wire::ObjectId {
        algorithm,
        bytes: object[..length].to_vec(),
    }))
}

fn map_log_flags(flags: u16) -> Result<u8, Error> {
    let known = yas_wire::schema::git::LOG_FLAGS as u16;
    if flags & !known != 0 {
        return Err(Error::invalid("unknown Git LOG flags"));
    }
    u8::try_from(flags).map_err(|_| Error::invalid("Git LOG flags overflow"))
}

fn map_blob_flags(flags: u16) -> Result<u8, Error> {
    let known = yas_wire::schema::git::BLOB_FLAGS as u16;
    if flags & !known != 0 {
        return Err(Error::invalid("unknown Git BLOB flags"));
    }
    u8::try_from(flags).map_err(|_| Error::invalid("Git BLOB flags overflow"))
}

fn map_u16_flags(flags: u16, known: u64, operation: &str) -> Result<u8, Error> {
    if flags & !(known as u16) != 0 {
        return Err(Error::invalid(format!("unknown Git {operation} flags")));
    }
    u8::try_from(flags).map_err(|_| Error::invalid(format!("Git {operation} flags overflow")))
}

fn native_endpoint(endpoint: &wire::QueryEndpoint) -> Result<yas_git::native::Endpoint, Error> {
    Ok(match endpoint {
        wire::QueryEndpoint::Empty => yas_git::native::Endpoint::Empty,
        wire::QueryEndpoint::Commit(object) => {
            yas_git::native::Endpoint::Commit(engine_oid(object)?)
        }
        wire::QueryEndpoint::Tree(object) => yas_git::native::Endpoint::Tree(engine_oid(object)?),
        wire::QueryEndpoint::Index => yas_git::native::Endpoint::Index,
        wire::QueryEndpoint::Worktree => yas_git::native::Endpoint::Worktree,
        wire::QueryEndpoint::MergeBase(object) => {
            yas_git::native::Endpoint::MergeBase(engine_oid(object)?)
        }
    })
}

/// Content object for a text patch between two mutable endpoints (INDEX,
/// WORKTREE, EMPTY): the null ID, as `git diff` prints for the worktree side.
fn null_object(object_algorithm: u8) -> Result<wire::ObjectId, Error> {
    let len = match object_algorithm {
        value if value == yas_wire::schema::git::OBJECT_SHA1 as u8 => 20,
        value if value == yas_wire::schema::git::OBJECT_SHA256 as u8 => 32,
        _ => return Err(Error::new(Status::Internal, "unknown Git object algorithm")),
    };
    Ok(wire::ObjectId {
        algorithm: object_algorithm,
        bytes: vec![0; len],
    })
}

fn endpoint_content_object(endpoint: &wire::QueryEndpoint) -> Option<wire::ObjectId> {
    match endpoint {
        wire::QueryEndpoint::Commit(object)
        | wire::QueryEndpoint::Tree(object)
        | wire::QueryEndpoint::MergeBase(object) => Some(object.clone()),
        wire::QueryEndpoint::Empty | wire::QueryEndpoint::Index | wire::QueryEndpoint::Worktree => {
            None
        }
    }
}

fn diff_status(status: u8) -> Result<u8, Error> {
    use yas_wire::schema::git as native;
    match status {
        b'A' => Ok(native::DIFF_ADDED as u8),
        b'M' | b'T' | b'U' => Ok(native::DIFF_MODIFIED as u8),
        b'D' => Ok(native::DIFF_DELETED as u8),
        b'R' => Ok(native::DIFF_RENAMED as u8),
        b'C' => Ok(native::DIFF_COPIED as u8),
        _ => Err(Error::new(Status::Internal, "unknown Git diff status")),
    }
}

fn map_diff_record_flags(binary: bool, submodule: bool, filtered: bool) -> u16 {
    use yas_wire::schema::git as native;
    let mut mapped = 0;
    if binary {
        mapped |= native::DIFF_BINARY_RECORD as u16;
    }
    if submodule {
        mapped |= native::DIFF_SUBMODULE_RECORD as u16;
    }
    if filtered {
        mapped |= native::DIFF_FILTERED_RECORD as u16;
    }
    mapped
}

fn map_patch_file_flags(binary: bool, filtered: bool) -> u16 {
    use yas_wire::schema::git as native;
    let mut mapped = 0;
    if binary {
        mapped |= native::PATCH_FILE_BINARY as u16;
    }
    if filtered {
        mapped |= native::PATCH_FILE_FILTERED as u16;
    }
    mapped
}

fn patch_spans(spans: Vec<(u32, u32)>) -> Vec<wire::PatchSpan> {
    spans
        .into_iter()
        .map(|(start, length)| wire::PatchSpan { start, length })
        .collect()
}

fn map_index_flags(stage: u8, intent_to_add: bool, skip_worktree: bool) -> u16 {
    use yas_wire::schema::git as native;
    let mut mapped = 0;
    if stage != 0 {
        mapped |= native::INDEX_CONFLICTED as u16;
    }
    if intent_to_add {
        mapped |= native::INDEX_INTENT_TO_ADD as u16;
    }
    if skip_worktree {
        mapped |= native::INDEX_SKIP_WORKTREE as u16;
    }
    mapped
}

fn map_discovery_flags(bare: bool, linked: bool, submodule: bool) -> u16 {
    use yas_wire::schema::git as native;
    let mut mapped = 0;
    if bare {
        mapped |= native::DISCOVERY_BARE as u16;
    }
    if linked {
        mapped |= native::DISCOVERY_LINKED as u16;
    }
    if submodule {
        mapped |= native::DISCOVERY_SUBMODULE as u16;
    }
    mapped
}

fn map_worktree_flags(
    bare: bool,
    main: bool,
    current: bool,
    locked: bool,
    prunable: bool,
    detached: bool,
) -> u16 {
    use yas_wire::schema::git as native;
    let mut mapped = 0;
    for (present, flag) in [
        (bare, native::WORKTREE_BARE),
        (main, native::WORKTREE_MAIN),
        (current, native::WORKTREE_CURRENT),
        (locked, native::WORKTREE_LOCKED),
        (prunable, native::WORKTREE_PRUNABLE),
        (detached, native::WORKTREE_DETACHED),
    ] {
        if present {
            mapped |= flag as u16;
        }
    }
    mapped
}

fn map_fetch_ref_flags(forced: bool, pruned: bool, new_ref: bool, tag_update: bool) -> u16 {
    use yas_wire::schema::git as native;
    let mut mapped = 0;
    if forced {
        mapped |= native::FETCH_REF_FORCED as u16;
    }
    if pruned {
        mapped |= native::FETCH_REF_PRUNED as u16;
    }
    if new_ref {
        mapped |= native::FETCH_REF_NEW as u16;
    }
    if tag_update {
        mapped |= native::FETCH_REF_TAG_UPDATE as u16;
    }
    mapped
}

fn tree_kind(kind: yas_git::native::TreeKind) -> u8 {
    use yas_wire::schema::git as native;
    match kind {
        yas_git::native::TreeKind::Blob => native::TREE_BLOB as u8,
        yas_git::native::TreeKind::Tree => native::TREE_TREE as u8,
        yas_git::native::TreeKind::Commit => native::TREE_COMMIT as u8,
    }
}

fn platform_path(bytes: &[u8]) -> Result<PathBuf, Error> {
    if bytes.is_empty() || bytes.contains(&0) {
        return Err(Error::invalid("invalid Git platform path"));
    }
    Ok(PathBuf::from(platform_os(bytes)))
}

fn relative_path(path: &fs_wire::Path) -> Result<PathBuf, Error> {
    let mut result = PathBuf::new();
    append_path(&mut result, path)?;
    if result.as_os_str().is_empty() {
        return Err(Error::invalid("empty Git relative path"));
    }
    Ok(result)
}

fn append_path(path: &mut PathBuf, relative: &fs_wire::Path) -> Result<(), Error> {
    for component in &relative.components {
        let value = platform_os(component);
        let mut parts = Path::new(&value).components();
        match (parts.next(), parts.next()) {
            (Some(Component::Normal(part)), None) if part == value.as_os_str() => path.push(part),
            _ => return Err(Error::invalid("invalid Git path component")),
        }
    }
    Ok(())
}

#[cfg(unix)]
fn platform_os(bytes: &[u8]) -> OsString {
    use std::os::unix::ffi::OsStringExt;
    OsString::from_vec(bytes.to_vec())
}

#[cfg(unix)]
fn platform_path_bytes(path: &Path) -> Result<Vec<u8>, Error> {
    use std::os::unix::ffi::OsStrExt;
    let bytes = path.as_os_str().as_bytes();
    if bytes.is_empty() || bytes.contains(&0) {
        return Err(Error::new(Status::Internal, "invalid Git platform path"));
    }
    Ok(bytes.to_vec())
}

#[cfg(windows)]
fn platform_os(bytes: &[u8]) -> OsString {
    String::from_utf8_lossy(bytes).into_owned().into()
}

#[cfg(windows)]
fn platform_path_bytes(path: &Path) -> Result<Vec<u8>, Error> {
    let value = path.to_string_lossy().into_owned().into_bytes();
    if value.is_empty() || value.contains(&0) {
        return Err(Error::new(Status::Internal, "invalid Git platform path"));
    }
    Ok(value)
}

#[cfg(test)]
mod tests {
    use super::*;

    const FULL_PAGE: yas_git::native::QueryDelivery = yas_git::native::QueryDelivery {
        inline_bytes: wire::MAX_CURSOR_BYTES + 50,
        transfer_bytes: wire::MAX_QUERY_BYTES,
    };

    fn git(path: &Path, args: &[&str]) {
        let status = std::process::Command::new("git")
            .current_dir(path)
            .args(args)
            .env("GIT_AUTHOR_NAME", "YAS Test")
            .env("GIT_AUTHOR_EMAIL", "yas@example.invalid")
            .env("GIT_COMMITTER_NAME", "YAS Test")
            .env("GIT_COMMITTER_EMAIL", "yas@example.invalid")
            .status()
            .expect("run git");
        assert!(status.success(), "git {args:?} failed");
    }

    fn query(body: wire::QueryBody) -> wire::Query {
        wire::Query {
            repository_handle: 1,
            max_records: 128,
            cursor: wire::QueryCursor::Start,
            initial_receive_credit: 1024 * 1024,
            body,
            extensions: Extensions::default(),
        }
    }

    #[test]
    fn watch_status_selection_defaults_complete_and_narrows_on_request() {
        assert_eq!(
            status_selection(&wire::WatchOptions::default()),
            (true, true)
        );
        assert_eq!(
            status_selection(&wire::WatchOptions {
                status_selection: Some(yas_wire::schema::git::WATCH_STATUS_UNTRACKED as u8,),
                ..Default::default()
            }),
            (true, false)
        );
        assert_eq!(
            status_selection(&wire::WatchOptions {
                status_selection: Some(0),
                ..Default::default()
            }),
            (false, false)
        );
        // A malformed ignored-only value is hardened to the broader selection
        // instead of being silently downgraded to tracked-only.
        assert_eq!(
            status_selection(&wire::WatchOptions {
                status_selection: Some(yas_wire::schema::git::WATCH_STATUS_IGNORED as u8),
                ..Default::default()
            }),
            (true, true)
        );
    }

    #[test]
    fn component_paths_are_raw_and_traversal_safe() {
        let path = fs_wire::Path {
            components: vec![b"src".to_vec(), b"odd%name".to_vec()],
        };
        assert_eq!(relative_path(&path).unwrap(), PathBuf::from("src/odd%name"));
        for invalid in [b"..".as_slice(), b"a/b".as_slice(), b"".as_slice()] {
            assert!(
                relative_path(&fs_wire::Path {
                    components: vec![invalid.to_vec()],
                })
                .is_err()
            );
        }
    }

    #[test]
    fn log_frontier_reports_the_cursor_limit_without_dropping_tips() {
        for (algorithm, width) in [
            (yas_wire::schema::git::OBJECT_SHA1, 20),
            (yas_wire::schema::git::OBJECT_SHA256, 32),
        ] {
            let count = (wire::MAX_CURSOR_BYTES - 8) / (4 + width);
            let convert = |n: usize| {
                let frontier = (1..=n)
                    .map(|i| {
                        let mut id = [0; 32];
                        id[..width].fill(i as u8);
                        id
                    })
                    .collect();
                convert_log_records(
                    algorithm as u8,
                    yas_git::native::LogPage {
                        more: true,
                        compact_cursor: false,
                        frontier,
                        follow_path: None,
                        records: Vec::new(),
                    },
                )
            };
            assert!(matches!(convert(count).unwrap().next_cursor,
                wire::QueryCursor::LogFrontier(ids) if ids.len() == count));
            assert_eq!(
                convert(count + 1).unwrap_err().status,
                Status::ResourceExhausted
            );
        }
    }

    #[test]
    fn log_pages_can_cross_a_temporarily_oversized_frontier() {
        use std::io::Write;
        use std::process::{Command, Stdio};

        let directory = tempfile::tempdir().unwrap();
        let path = directory.path();
        git(path, &["init", "-q", "-b", "main"]);
        // A tip, a merge, then 171 independent roots. The immediate
        // frontier of the merge has one more SHA-1 ID than fits in 4 KiB.
        let mut import = Command::new("git")
            .current_dir(path)
            .args(["fast-import", "--quiet"])
            .stdin(Stdio::piped())
            .spawn()
            .unwrap();
        let mut input = import.stdin.take().unwrap();
        let commit = "commit refs/heads/main";
        let who = "committer Test <test@example.org>";
        for id in 1..=171 {
            writeln!(input, "reset refs/heads/main\n\n{commit}\nmark :{id}\n{who} 1700000000 +0000\ndata 3\n{id:03}\n").unwrap();
        }
        writeln!(input, "{commit}\n{who} 1700000001 +0000\ndata 5\nmerge").unwrap();
        for id in 1..171 {
            writeln!(input, "merge :{id}").unwrap();
        }
        writeln!(input, "\n{commit}\n{who} 1700000002 +0000\ndata 3\ntip\n").unwrap();
        drop(input);
        assert!(import.wait().unwrap().success());

        let (repository, _) = yas_git::native::open_path(path).unwrap();
        let mut request = query(wire::QueryBody::Log {
            spec: b"HEAD".to_vec(),
            tips: vec![],
            hides: vec![],
            path: None,
            flags: 0,
        });
        let cursors = LogCursors::default();
        let read = |request: &wire::Query| {
            run_query_with_cursors(
                Some(&repository),
                yas_wire::schema::git::OBJECT_SHA1 as u8,
                request,
                None,
                yas_git::native::QueryDelivery {
                    inline_bytes: 8192,
                    transfer_bytes: wire::MAX_QUERY_BYTES,
                },
                &yas_git::Cancel::default(),
                Some(&cursors),
            )
        };
        let mut seen = std::collections::BTreeSet::new();
        for (limit, count) in [(2, 1), (2, 2), (256, 170)] {
            request.max_records = limit;
            let page = read(&request).unwrap();
            assert_eq!(page.records.len(), count);
            for item in page.records {
                let QueryItem::Record(wire::QueryRecord::Commit(commit)) = item else {
                    panic!()
                };
                assert!(seen.insert(commit.object));
            }
            assert!(page.next_cursor.encode().unwrap().len() <= wire::MAX_CURSOR_BYTES);
            request.cursor = page.next_cursor;
            if seen.len() == 1 {
                // A one-commit page cannot cross the merge. Never return
                // an empty page with the same cursor or drop a branch.
                request.max_records = 1;
                assert_eq!(
                    read(&request).unwrap_err().status,
                    Status::ResourceExhausted
                );
            }
        }
        assert_eq!(seen.len(), 173);
        assert_eq!(request.cursor, wire::QueryCursor::Start);

        request.max_records = 1;
        request.extensions = Extensions(vec![wire::log_token_extension()]);
        request.cursor = read(&request).unwrap().next_cursor;
        assert!(matches!(request.cursor, wire::QueryCursor::LogFrontier(_)));
        let merge = read(&request).unwrap();
        assert_eq!(merge.records.len(), 1);
        assert_eq!(read(&request).unwrap(), merge);
        let wire::QueryCursor::LogToken(id) = merge.next_cursor else {
            panic!("wide merge needs a token");
        };
        assert_eq!(merge.next_cursor.encode().unwrap().len(), LOG_TOKEN_BYTES);
        assert!(matches!(LogCursors::default().load(id, &request.body),
            Err(error) if error.status == Status::Stale));

        // Replay implies support, and a narrower frontier becomes stateless.
        request.extensions = Extensions::default();
        request.cursor = merge.next_cursor;
        let root = read(&request).unwrap();
        assert_eq!(root.records.len(), 1);
        assert_eq!(read(&request).unwrap(), root);
        assert!(
            matches!(root.next_cursor, wire::QueryCursor::LogFrontier(ids) if ids.len() == 170)
        );
        request.max_records = 256;
        assert_eq!(read(&request).unwrap().records.len(), 171);
        if let wire::QueryBody::Log { flags, .. } = &mut request.body {
            *flags = yas_wire::schema::git::LOG_FIRST_PARENT as u16;
        }
        assert_eq!(read(&request).unwrap_err().status, Status::Invalid);
    }

    #[test]
    fn log_token_cache_bounds_retained_bytes_and_evicts_the_least_recently_used() {
        let cache = LogCursors::default();
        let body = wire::QueryBody::Log {
            spec: b"HEAD".to_vec(),
            tips: vec![],
            hides: vec![],
            path: None,
            flags: 0,
        };
        let save = |i, count| {
            cache.save(LogResume {
                body: body.encode().unwrap(),
                tips: vec![[i; 32]; count],
                hides: vec![[2; 32]],
                follow_path: Some(vec![b"previous".to_vec()]),
            })
        };
        let first = save(0, 1).unwrap();
        let second = save(1, 1).unwrap();
        for i in 2..MAX_LOG_CURSORS {
            save(i as u8, 1).unwrap();
        }
        let resume = cache.load(first, &body).unwrap();
        assert_eq!(resume.hides, vec![[2; 32]]);
        assert_eq!(resume.follow_path, Some(vec![b"previous".to_vec()]));
        save(99, 1).unwrap();
        assert!(cache.load(first, &body).is_ok());
        assert!(matches!(cache.load(second, &body), Err(error) if error.status == Status::Stale));
        let half = MAX_LOG_CURSOR_BYTES / 2 / size_of::<yas_git::native::Oid>();
        let large = save(100, half).unwrap();
        save(101, half).unwrap();
        assert!(matches!(cache.load(large, &body), Err(error) if error.status == Status::Stale));
        assert_eq!(
            save(102, 2 * half).unwrap_err().status,
            Status::ResourceExhausted
        );
    }

    #[test]
    fn log_preserves_the_page_before_an_oversized_identity() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path();
        git(path, &["init", "-q"]);
        let limit = yas_wire::schema::git::MAX_IDENTITY_BYTES as usize;
        for size in [limit + 1, limit] {
            let author = format!("{} <author@example.org>", "x".repeat(size));
            git(
                path,
                &[
                    "commit",
                    "--allow-empty",
                    "--author",
                    &author,
                    "-qm",
                    "change",
                ],
            );
        }
        let (repository, _) = yas_git::native::open_path(path).unwrap();
        let mut request = query(wire::QueryBody::Log {
            spec: b"HEAD".to_vec(),
            tips: vec![],
            hides: vec![],
            path: None,
            flags: 0,
        });
        let read = |request: &wire::Query| {
            run_query(
                Some(&repository),
                yas_wire::schema::git::OBJECT_SHA1 as u8,
                request,
                None,
                FULL_PAGE,
                &yas_git::Cancel::default(),
            )
        };
        let page = read(&request).unwrap();
        let [QueryItem::Record(wire::QueryRecord::Commit(commit))] = &page.records[..] else {
            panic!("expected only the commit that fits");
        };
        assert_eq!(commit.author_name.len(), limit);
        assert_eq!(
            page.next_cursor,
            wire::QueryCursor::LogFrontier(commit.parents.clone())
        );
        request.cursor = page.next_cursor;
        assert_eq!(
            read(&request).unwrap_err().status,
            Status::ResourceExhausted
        );
    }

    #[test]
    fn log_pages_resume_at_the_first_commit_outside_the_byte_budget() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path();
        git(path, &["init", "-q"]);
        for letter in *b"abc" {
            std::fs::write(
                path.join("message"),
                vec![letter; wire::MAX_QUERY_BYTES / 2],
            )
            .unwrap();
            git(path, &["commit", "-q", "--allow-empty", "-F", "message"]);
        }
        let (repository, _) = yas_git::native::open_path(path).unwrap();
        let mut request = query(wire::QueryBody::Log {
            spec: b"HEAD".to_vec(),
            tips: vec![],
            hides: vec![],
            path: None,
            flags: yas_wire::schema::git::LOG_FULL_MESSAGE as u16,
        });
        for letter in *b"cba" {
            let page = run_query(
                Some(&repository),
                yas_wire::schema::git::OBJECT_SHA1 as u8,
                &request,
                None,
                FULL_PAGE,
                &yas_git::Cancel::default(),
            )
            .unwrap();
            assert_eq!(page.records.len(), 1);
            let QueryItem::Record(wire::QueryRecord::Commit(commit)) = &page.records[0] else {
                panic!()
            };
            assert_eq!(commit.message[0], letter);
            assert_eq!(commit.message.len(), wire::MAX_QUERY_BYTES / 2 + 1);
            if letter == b'a' {
                assert_eq!(page.next_cursor, wire::QueryCursor::Start);
            } else {
                assert_eq!(
                    page.next_cursor,
                    wire::QueryCursor::LogFrontier(commit.parents.clone())
                );
            }
            request.cursor = page.next_cursor;
        }
    }

    #[test]
    fn log_follow_can_resume_when_a_merge_parent_has_a_directory_at_the_file_path() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path();
        git(path, &["init", "-q", "-b", "main"]);
        std::fs::write(path.join("item"), "first").unwrap();
        git(path, &["add", "item"]);
        git(path, &["commit", "-qm", "base"]);
        git(path, &["checkout", "-qb", "side"]);
        git(path, &["rm", "-q", "item"]);
        std::fs::create_dir(path.join("item")).unwrap();
        std::fs::write(path.join("item/nested"), "side").unwrap();
        git(path, &["add", "item/nested"]);
        git(path, &["commit", "-qm", "directory"]);
        git(path, &["checkout", "-q", "main"]);
        git(
            path,
            &[
                "merge", "-q", "--no-ff", "-s", "ours", "-m", "merge", "side",
            ],
        );

        // Stop just after the merge whether it is filtered out or emitted.
        for edited in [false, true] {
            if edited {
                std::fs::write(path.join("item"), "merged").unwrap();
                git(path, &["commit", "--amend", "-qam", "merge"]);
            }
            let (mut repository, _) = yas_git::native::open_path(path).unwrap();
            let mut request = query(wire::QueryBody::Log {
                spec: b"HEAD".to_vec(),
                tips: vec![],
                hides: vec![],
                path: Some(fs_wire::Path {
                    components: vec![b"item".to_vec()],
                }),
                flags: yas_wire::schema::git::LOG_FOLLOW as u16,
            });
            request.extensions = Extensions(vec![wire::log_token_extension()]);
            let read = |repository: &yas_git::RepoHandle, request: &wire::Query| {
                run_query(
                    Some(repository),
                    yas_wire::schema::git::OBJECT_SHA1 as u8,
                    request,
                    None,
                    FULL_PAGE,
                    &yas_git::Cancel::default(),
                )
                .unwrap()
            };
            let whole = read(&repository, &request);
            let budget = repository.budgets.clone();
            Arc::make_mut(&mut repository.budgets).walk_max = 1;
            let first = read(&repository, &request);
            assert_eq!(first.records.len(), usize::from(edited));
            request.cursor = first.next_cursor;
            repository.budgets = budget;
            let rest = read(&repository, &request);
            assert_eq!(rest.records, whole.records[first.records.len()..]);
        }
    }

    #[cfg(unix)]
    #[test]
    fn log_follow_keeps_a_nonportable_historical_name_in_a_token() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path();
        git(path, &["init", "-q"]);
        // A backslash is an ordinary byte in a Unix filename but cannot
        // occur in the component path of a LOG_FOLLOW cursor.
        std::fs::write(path.join(r"old\name"), "data").unwrap();
        git(path, &["add", "-A"]);
        git(path, &["commit", "-qm", "original"]);
        std::fs::rename(path.join(r"old\name"), path.join("new")).unwrap();
        git(path, &["add", "-A"]);
        git(path, &["commit", "-qm", "rename"]);
        let (repository, _) = yas_git::native::open_path(path).unwrap();
        let mut request = query(wire::QueryBody::Log {
            spec: b"HEAD".to_vec(),
            tips: vec![],
            hides: vec![],
            path: Some(fs_wire::Path {
                components: vec![b"new".to_vec()],
            }),
            flags: yas_wire::schema::git::LOG_FOLLOW as u16,
        });
        let cursors = LogCursors::default();
        let read = |request: &wire::Query| {
            run_query_with_cursors(
                Some(&repository),
                yas_wire::schema::git::OBJECT_SHA1 as u8,
                request,
                None,
                FULL_PAGE,
                &yas_git::Cancel::default(),
                Some(&cursors),
            )
        };
        let whole = read(&request).unwrap();
        assert_eq!(whole.records.len(), 2);
        request.max_records = 1;
        assert_eq!(
            read(&request).unwrap_err().status,
            Status::ResourceExhausted
        );
        request.extensions = Extensions(vec![wire::log_token_extension()]);
        let first = read(&request).unwrap();
        assert_eq!(first.records, whole.records[..1]);
        assert!(matches!(first.next_cursor, wire::QueryCursor::LogToken(_)));
        request.cursor = first.next_cursor;
        let rest = read(&request).unwrap();
        assert_eq!(rest.records, whole.records[1..]);
        assert_eq!(rest.next_cursor, wire::QueryCursor::Start);

        request.cursor = wire::QueryCursor::Start;
        if let wire::QueryBody::Log { flags, .. } = &mut request.body {
            *flags |= yas_wire::schema::git::LOG_PATH_OIDS as u16;
        }
        // The second commit cannot be represented, but its name must
        // not cause the rename and its valid path record to be discarded.
        request.max_records = 128;
        let rename = read(&request).unwrap();
        assert_eq!(rename.records.len(), 2);
        assert_eq!(rename.records[0], whole.records[0]);
        assert!(matches!(rename.next_cursor, wire::QueryCursor::LogToken(_)));
        request.cursor = rename.next_cursor;
        assert_eq!(
            read(&request).unwrap_err().status,
            Status::ResourceExhausted
        );
    }

    #[test]
    fn legacy_log_keeps_the_prefix_before_a_rename_requires_a_follow_cursor() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path();
        git(path, &["init", "-q"]);
        std::fs::write(path.join("old"), "data").unwrap();
        git(path, &["add", "old"]);
        git(path, &["commit", "-qm", "original"]);
        git(path, &["mv", "old", "new"]);
        git(path, &["commit", "-qm", "rename"]);
        std::fs::write(path.join("new"), "changed").unwrap();
        git(path, &["commit", "-qam", "edit"]);
        let (repository, _) = yas_git::native::open_path(path).unwrap();
        let mut request = query(wire::QueryBody::Log {
            spec: b"HEAD".to_vec(),
            tips: vec![],
            hides: vec![],
            path: Some(fs_wire::Path {
                components: vec![b"new".to_vec()],
            }),
            flags: yas_wire::schema::git::LOG_FOLLOW as u16,
        });
        let read = |request: &wire::Query| {
            run_query(
                Some(&repository),
                yas_wire::schema::git::OBJECT_SHA1 as u8,
                request,
                None,
                FULL_PAGE,
                &yas_git::Cancel::default(),
            )
        };
        let whole = read(&request).unwrap();
        assert_eq!(whole.records.len(), 3);
        request.max_records = 2;
        let first = read(&request).unwrap();
        assert_eq!(first.records, whole.records[..1]);
        assert!(matches!(
            first.next_cursor,
            wire::QueryCursor::LogFrontier(_)
        ));
        request.cursor = first.next_cursor;
        let last = read(&request).unwrap();
        assert_eq!(last.records, whole.records[1..]);
        assert_eq!(last.next_cursor, wire::QueryCursor::Start);
    }

    #[test]
    fn inline_log_budget_includes_path_records_and_the_followed_name_until_the_last_page() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path();
        git(path, &["init", "-q"]);
        for message in ["first", "second"] {
            std::fs::write(path.join("old-name"), message).unwrap();
            git(path, &["add", "old-name"]);
            git(path, &["commit", "-qm", message]);
        }
        git(path, &["mv", "old-name", "foo"]);
        git(path, &["commit", "-qm", "rename"]);
        let (repository, _) = yas_git::native::open_path(path).unwrap();
        let mut request = query(wire::QueryBody::Log {
            spec: b"HEAD".to_vec(),
            tips: vec![],
            hides: vec![],
            path: Some(fs_wire::Path {
                components: vec![b"foo".to_vec()],
            }),
            flags: (yas_wire::schema::git::LOG_PATH_OIDS | yas_wire::schema::git::LOG_FOLLOW)
                as u16,
        });
        let read = |request: &wire::Query, inline_bytes| {
            run_query(
                Some(&repository),
                yas_wire::schema::git::OBJECT_SHA1 as u8,
                request,
                None,
                yas_git::native::QueryDelivery {
                    inline_bytes,
                    transfer_bytes: 0,
                },
                &yas_git::Cancel::default(),
            )
        };
        request.max_records = 1;
        assert_eq!(
            read(&request, 4096).unwrap_err().status,
            Status::ResourceExhausted
        );
        request.extensions = Extensions(vec![wire::log_token_extension()]);
        for (message, name) in [
            ("rename", "foo"),
            ("second", "old-name"),
            ("first", "old-name"),
        ] {
            request.max_records = 1;
            let expected = read(&request, 4096).unwrap();
            let [
                QueryItem::Record(wire::QueryRecord::Commit(commit)),
                QueryItem::Record(wire::QueryRecord::LogPath(entry)),
            ] = &expected.records[..]
            else {
                panic!("expected commit and path")
            };
            assert_eq!(commit.message, message.as_bytes());
            assert_eq!(entry.path.components, [name.as_bytes()]);
            if message == "first" {
                assert_eq!(expected.next_cursor, wire::QueryCursor::Start);
            } else {
                assert!(
                    matches!(&expected.next_cursor, wire::QueryCursor::LogFollow { path, .. } if path.components == [b"old-name"])
                );
            }
            let mut size = expected.next_cursor.encode().unwrap().len();
            for item in &expected.records {
                let QueryItem::Record(record) = item else {
                    panic!()
                };
                size += record
                    .encode_typed()
                    .unwrap()
                    .encode_message()
                    .unwrap()
                    .len();
            }
            request.max_records = 128;
            assert_eq!(read(&request, size).unwrap(), expected);
            assert_eq!(
                read(&request, size - 1).unwrap_err().status,
                Status::ResourceExhausted
            );
            request.cursor = expected.next_cursor;
        }
    }

    #[test]
    fn large_commit_patch_pages_fit_both_wire_limits_and_resume_every_row() {
        let directory = tempfile::tempdir().unwrap();
        git(directory.path(), &["init", "-q"]);
        // Cross the record limit with short rows and the byte limit with
        // two rows that each fit individually, even in a small record count.
        let mut contents = b"line\n".repeat(wire::MAX_QUERY_RECORDS);
        for _ in 0..2 {
            contents.extend(std::iter::repeat_n(b'x', wire::MAX_QUERY_BYTES / 2));
            contents.push(b'\n');
        }
        std::fs::write(directory.path().join("large"), contents).unwrap();
        git(directory.path(), &["add", "large"]);
        git(directory.path(), &["commit", "-qm", "large"]);
        let (repository, _) = yas_git::native::open_path(directory.path()).unwrap();
        let algorithm = yas_wire::schema::git::OBJECT_SHA1 as u8;
        let cancel = yas_git::Cancel::default();
        let head = repository.native_resolve("HEAD", &cancel).unwrap().tips[0];
        let mut request = query(wire::QueryBody::Patch {
            left: wire::QueryEndpoint::Empty,
            right: wire::QueryEndpoint::Commit(required_oid(algorithm, head).unwrap()),
            path: None,
            context_lines: 0,
            rename_threshold: 0,
            max_bytes: 0,
            flags: 0,
        });
        request.max_records = 0;
        let mut rows = 0u32;
        for expected_count in [wire::MAX_QUERY_RECORDS, 3, 2] {
            let page = run_query(
                Some(&repository),
                algorithm,
                &request,
                None,
                FULL_PAGE,
                &cancel,
            )
            .unwrap();
            assert_eq!(page.records.len(), expected_count);
            let mut bytes = 0;
            for (index, item) in page.records.iter().enumerate() {
                let QueryItem::Record(record) = item else {
                    panic!("unexpected content")
                };
                bytes += record
                    .encode_typed()
                    .unwrap()
                    .encode_message()
                    .unwrap()
                    .len();
                match record {
                    wire::QueryRecord::PatchFile(_) => assert_eq!(index, 0),
                    wire::QueryRecord::PatchRow(row) => {
                        rows += 1;
                        assert_eq!(row.new_line, rows);
                    }
                    _ => panic!("unexpected patch record"),
                }
            }
            assert!(bytes <= wire::MAX_QUERY_BYTES);
            if let wire::QueryCursor::Patch { position, .. } = &page.next_cursor {
                assert_eq!(*position, u64::from(rows));
            }
            request.cursor = page.next_cursor;
        }
        assert_eq!(rows as usize, wire::MAX_QUERY_RECORDS + 2);
        assert_eq!(request.cursor, wire::QueryCursor::Start);
    }

    #[test]
    fn listings_resume_with_record_and_delivery_limits() {
        let directory = tempfile::tempdir().unwrap();
        let scan = directory.path().join("scan");
        std::fs::create_dir(&scan).unwrap();
        git(&scan, &["init", "-q", "--bare", "a-bare-repository"]);
        git(&scan, &["init", "-q", "b"]);
        let root = scan.join("b");
        for contents in ["first\n", "first\nsecond\n"] {
            std::fs::write(root.join("file"), contents).unwrap();
            git(&root, &["add", "file"]);
            git(&root, &["commit", "-qm", "test"]);
        }
        git(
            &root,
            &["worktree", "add", "-q", "--detach", "../../linked"],
        );
        let (repository, _) = yas_git::native::open_path(&root).unwrap();
        let algorithm = yas_wire::schema::git::OBJECT_SHA1 as u8;
        let read = |request: &wire::Query, delivery| {
            run_query(
                Some(&repository),
                algorithm,
                request,
                Some(&scan),
                delivery,
                &yas_git::Cancel::default(),
            )
        };
        for body in [
            wire::QueryBody::Blame {
                object: wire::ObjectId {
                    algorithm,
                    bytes: vec![0; 20],
                },
                path: fs_wire::Path {
                    components: vec![b"file".to_vec()],
                },
                start_line: 1,
                line_count: 0,
                flags: 0,
            },
            wire::QueryBody::Reflog {
                name: b"HEAD".to_vec(),
                flags: 0,
            },
            wire::QueryBody::Worktrees,
            wire::QueryBody::Discover {
                source: wire::RepositorySource::PlatformPath(platform_path_bytes(&scan).unwrap()),
                max_depth: 1,
                flags: yas_wire::schema::git::DISCOVER_BARE as u16,
            },
        ] {
            let mut request = query(body);
            let all = read(&request, FULL_PAGE).unwrap();
            assert_eq!(all.records.len(), 2);
            request.max_records = 1;
            let first = read(&request, FULL_PAGE).unwrap();
            assert_eq!(first.records, all.records[..1]);
            assert_ne!(first.next_cursor, wire::QueryCursor::Start);
            let QueryItem::Record(record) = &first.records[0] else {
                panic!()
            };
            let bytes = record
                .encode_typed()
                .unwrap()
                .encode_message()
                .unwrap()
                .len();
            let cursor = first.next_cursor.encode().unwrap().len();
            request.max_records = 0;
            for delivery in [
                yas_git::native::QueryDelivery {
                    inline_bytes: bytes + cursor,
                    transfer_bytes: 0,
                },
                yas_git::native::QueryDelivery {
                    inline_bytes: 50 + cursor,
                    transfer_bytes: bytes,
                },
            ] {
                assert_eq!(read(&request, delivery).unwrap(), first);
                let smaller = yas_git::native::QueryDelivery {
                    inline_bytes: delivery.inline_bytes - 1,
                    ..delivery
                };
                assert_eq!(
                    read(&request, smaller).unwrap_err().status,
                    Status::ResourceExhausted
                );
            }
            request.cursor = first.next_cursor;
            let last = read(&request, FULL_PAGE).unwrap();
            assert_eq!(last.records, all.records[1..]);
            assert_eq!(last.next_cursor, wire::QueryCursor::Start);
        }
    }

    #[test]
    fn discovery_reports_a_missing_cursor_repository() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path();
        git(root, &["init", "-q", "--bare", "a"]);
        git(root, &["init", "-q", "b"]);
        let mut request = query(wire::QueryBody::Discover {
            source: wire::RepositorySource::PlatformPath(platform_path_bytes(root).unwrap()),
            max_depth: 1,
            flags: yas_wire::schema::git::DISCOVER_BARE as u16,
        });
        request.repository_handle = 0;
        request.max_records = 1;
        let read = |request: &wire::Query| {
            run_query(
                None,
                yas_wire::schema::git::OBJECT_SHA1 as u8,
                request,
                Some(root),
                FULL_PAGE,
                &yas_git::Cancel::default(),
            )
        };
        request.cursor = read(&request).unwrap().next_cursor;
        assert!(matches!(request.cursor, wire::QueryCursor::PlatformPath(_)));
        assert_eq!(read(&request).unwrap().records.len(), 1);
        std::fs::rename(root.join("a"), root.join("renamed")).unwrap();
        assert_eq!(read(&request).unwrap_err().status, Status::Conflict);
    }

    #[test]
    fn worktrees_can_encode_a_bare_main_repository() {
        let directory = tempfile::tempdir().unwrap();
        git(directory.path(), &["init", "-q", "--bare"]);
        let (repository, _) = yas_git::native::open_path(directory.path()).unwrap();
        let page = run_query(
            Some(&repository),
            yas_wire::schema::git::OBJECT_SHA1 as u8,
            &query(wire::QueryBody::Worktrees),
            None,
            FULL_PAGE,
            &yas_git::Cancel::default(),
        )
        .unwrap();
        let [QueryItem::Record(wire::QueryRecord::Worktree(entry))] = &page.records[..] else {
            panic!("expected a bare worktree");
        };
        assert!(entry.path.is_empty() && entry.branch.is_empty());
        assert_ne!(entry.flags & yas_wire::schema::git::WORKTREE_BARE as u16, 0);
    }

    #[test]
    fn worktrees_return_a_valid_prefix_before_an_oversized_lock_reason() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path();
        git(root, &["init", "-q"]);
        git(root, &["commit", "--allow-empty", "-qm", "base"]);
        git(root, &["worktree", "add", "-q", "--detach", "linked"]);
        // Avoid platform command-line limits on git worktree lock --reason.
        let lock = root.join(".git/worktrees/linked/locked");
        let limit = yas_wire::schema::git::MAX_SUMMARY_BYTES as usize;
        std::fs::write(&lock, "x".repeat(limit + 1)).unwrap();
        let (repository, _) = yas_git::native::open_path(root).unwrap();
        let mut request = query(wire::QueryBody::Worktrees);
        let read = |request: &wire::Query| {
            run_query(
                Some(&repository),
                yas_wire::schema::git::OBJECT_SHA1 as u8,
                request,
                None,
                FULL_PAGE,
                &yas_git::Cancel::default(),
            )
        };
        let page = read(&request).unwrap();
        let [QueryItem::Record(wire::QueryRecord::Worktree(entry))] = &page.records[..] else {
            panic!("expected the main worktree");
        };
        assert_ne!(entry.flags & yas_wire::schema::git::WORKTREE_MAIN as u16, 0);
        assert_eq!(page.next_cursor, wire::QueryCursor::Position(1));
        request.cursor = page.next_cursor;
        assert_eq!(
            read(&request).unwrap_err().status,
            Status::ResourceExhausted
        );

        std::fs::write(&lock, "x".repeat(limit)).unwrap();
        let page = read(&request).unwrap();
        let [QueryItem::Record(wire::QueryRecord::Worktree(entry))] = &page.records[..] else {
            panic!("expected the locked worktree");
        };
        assert_eq!(entry.lock_reason.len(), limit);
        assert_eq!(page.next_cursor, wire::QueryCursor::Start);
    }

    #[test]
    fn reflog_returns_a_valid_prefix_before_an_oversized_record() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path();
        git(root, &["init", "-q"]);
        git(root, &["commit", "--allow-empty", "-qm", "base"]);
        let log = root.join(".git/logs/HEAD");
        let line = std::fs::read_to_string(&log).unwrap();
        let prefix = line.split_once('\t').unwrap().0;
        let oversized = "x".repeat(yas_wire::schema::git::MAX_MESSAGE_BYTES as usize + 1);
        std::fs::write(&log, format!("{line}{prefix}\t{oversized}\n")).unwrap();
        let (repository, _) = yas_git::native::open_path(root).unwrap();
        let mut request = query(wire::QueryBody::Reflog {
            name: b"HEAD".to_vec(),
            flags: yas_wire::schema::git::REFLOG_OLDEST_FIRST as u16,
        });
        let read = |request: &wire::Query| {
            run_query(
                Some(&repository),
                yas_wire::schema::git::OBJECT_SHA1 as u8,
                request,
                None,
                FULL_PAGE,
                &yas_git::Cancel::default(),
            )
        };
        let page = read(&request).unwrap();
        assert_eq!(page.records.len(), 1);
        assert_eq!(page.next_cursor, wire::QueryCursor::Position(1));
        request.cursor = page.next_cursor;
        assert_eq!(
            read(&request).unwrap_err().status,
            Status::ResourceExhausted
        );
    }

    #[test]
    fn reflog_pages_keep_indices_and_order_in_both_directions() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path();
        git(root, &["init", "-q"]);
        for n in 0..5 {
            git(root, &["commit", "--allow-empty", "-qm", &n.to_string()]);
        }
        let (repository, _) = yas_git::native::open_path(root).unwrap();
        for oldest in [false, true] {
            let mut request = query(wire::QueryBody::Reflog {
                name: b"HEAD".to_vec(),
                flags: if oldest {
                    yas_wire::schema::git::REFLOG_OLDEST_FIRST as u16
                } else {
                    0
                },
            });
            request.max_records = 2;
            let mut index = 0;
            for count in [2, 2, 1] {
                let page = run_query(
                    Some(&repository),
                    yas_wire::schema::git::OBJECT_SHA1 as u8,
                    &request,
                    None,
                    FULL_PAGE,
                    &yas_git::Cancel::default(),
                )
                .unwrap();
                assert_eq!(page.records.len(), count);
                for item in page.records {
                    let QueryItem::Record(wire::QueryRecord::Reflog(entry)) = item else {
                        panic!("expected a reflog record");
                    };
                    assert_eq!(entry.index, index);
                    let step = if oldest { index } else { 4 - index };
                    assert!(entry.message.ends_with(step.to_string().as_bytes()));
                    index += 1;
                }
                request.cursor = page.next_cursor;
                if index < 5 {
                    assert_eq!(request.cursor, wire::QueryCursor::Position(index));
                }
            }
            assert_eq!(request.cursor, wire::QueryCursor::Start);
        }
    }

    #[test]
    fn blame_pages_stop_at_the_record_limit_and_the_requested_range() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path();
        git(root, &["init", "-q"]);
        let mut lines = ["base\n"; 8];
        for (step, line) in [None, Some(1), Some(3), Some(5)].into_iter().enumerate() {
            if let Some(line) = line {
                lines[line] = "changed\n";
            }
            std::fs::write(root.join("file"), lines.concat()).unwrap();
            git(root, &["add", "file"]);
            git(root, &["commit", "-qm", &step.to_string()]);
        }
        let (repository, _) = yas_git::native::open_path(root).unwrap();
        for (line_count, end) in [(0, 9), (5, 7)] {
            let mut request = query(wire::QueryBody::Blame {
                object: wire::ObjectId {
                    algorithm: yas_wire::schema::git::OBJECT_SHA1 as u8,
                    bytes: vec![0; 20],
                },
                path: fs_wire::Path {
                    components: vec![b"file".to_vec()],
                },
                start_line: 2,
                line_count,
                flags: 0,
            });
            request.max_records = 2;
            let mut expected = 2;
            loop {
                let page = run_query(
                    Some(&repository),
                    yas_wire::schema::git::OBJECT_SHA1 as u8,
                    &request,
                    None,
                    FULL_PAGE,
                    &yas_git::Cancel::default(),
                )
                .unwrap();
                assert!((1..=2).contains(&page.records.len()));
                for item in &page.records {
                    let QueryItem::Record(wire::QueryRecord::Blame(range)) = item else {
                        panic!("expected a blame range");
                    };
                    assert_eq!(range.start_line, expected);
                    expected = range.end_line;
                }
                if page.next_cursor == wire::QueryCursor::Start {
                    break;
                }
                request.cursor = page.next_cursor;
            }
            assert_eq!(expected, end);
        }
    }

    #[test]
    fn oversized_first_row_round_trips_as_byte_contiguous_messages() {
        use yas_wire::codec::Decode;
        let directory = tempfile::tempdir().unwrap();
        git(directory.path(), &["init", "-q"]);
        let text = "a🌍".repeat(2 * wire::MAX_QUERY_BYTES / 5 + 1);
        std::fs::write(directory.path().join("large"), format!("{text}\ntail\n")).unwrap();
        git(directory.path(), &["add", "large"]);
        git(directory.path(), &["commit", "-qm", "large"]);
        let (repository, _) = yas_git::native::open_path(directory.path()).unwrap();
        let algorithm = yas_wire::schema::git::OBJECT_SHA1 as u8;
        let cancel = yas_git::Cancel::default();
        let head = repository.native_resolve("HEAD", &cancel).unwrap().tips[0];
        let mut request = query(wire::QueryBody::Patch {
            left: wire::QueryEndpoint::Empty,
            right: wire::QueryEndpoint::Commit(required_oid(algorithm, head).unwrap()),
            path: None,
            context_lines: 0,
            rename_threshold: 0,
            max_bytes: 0,
            flags: 0,
        });
        request.initial_receive_credit = wire::MAX_QUERY_BYTES as u64;
        request.extensions = Extensions(vec![wire::patch_fragment_extension()]);
        let mut joined = Vec::new();
        for index in 0..4 {
            let page = run_query(
                Some(&repository),
                algorithm,
                &request,
                None,
                FULL_PAGE,
                &cancel,
            )
            .unwrap();
            let [
                QueryItem::Record(header @ wire::QueryRecord::PatchFile(_)),
                QueryItem::Record(record),
            ] = page.records.as_slice()
            else {
                panic!("expected header and one row or fragment");
            };
            let bytes = record.encode_typed().unwrap().encode_message().unwrap();
            assert!(
                header
                    .encode_typed()
                    .unwrap()
                    .encode_message()
                    .unwrap()
                    .len()
                    + bytes.len()
                    <= wire::MAX_QUERY_BYTES
            );
            let record = wire::TypedRecord::decode_message(&bytes).unwrap();
            if index < 3 {
                assert!(record.required);
                let Some(wire::QueryRecord::PatchRowFragment(fragment)) =
                    wire::QueryRecord::decode_typed(&record).unwrap()
                else {
                    panic!("expected row fragment");
                };
                assert_eq!(fragment.offset, joined.len() as u64);
                assert_eq!(fragment.more, index < 2);
                assert_eq!(fragment.row.new_line, 1);
                assert_eq!(
                    fragment.row.new_spans,
                    [wire::PatchSpan {
                        start: 0,
                        length: fragment.row.new_text.len() as u32
                    }]
                );
                joined.extend_from_slice(&fragment.row.new_text);
                if fragment.more {
                    assert!(
                        matches!(page.next_cursor, wire::QueryCursor::PatchFragment { position: 0, offset, .. } if offset == joined.len() as u64)
                    );
                } else {
                    assert!(matches!(
                        page.next_cursor,
                        wire::QueryCursor::Patch { position: 1, .. }
                    ));
                }
            } else {
                assert!(matches!(wire::QueryRecord::decode_typed(&record).unwrap(),
                    Some(wire::QueryRecord::PatchRow(row)) if row.new_line == 2 && row.new_text == b"tail"));
                assert_eq!(page.next_cursor, wire::QueryCursor::Start);
            }
            request.cursor = page.next_cursor;
            request = wire::Query::decode(&request.encode().unwrap()).unwrap();
        }
        assert_eq!(joined, text.as_bytes());
    }

    #[cfg(unix)]
    #[test]
    fn structured_listings_stop_before_a_name_outside_the_wire_path_format() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path();
        git(path, &["init", "-q"]);
        std::fs::write(path.join("a"), "ok\n").unwrap();
        std::fs::write(path.join(r"z\file"), "first\nsecond\n").unwrap();
        git(path, &["add", "."]);
        git(path, &["commit", "-qm", "base"]);
        // This path is valid in a file record, but its encoded cursor is
        // over 4 KiB. When z\\file stops the page, resume after a.
        let long = vec!["b".repeat(214); 19].join("/");
        let oid = std::process::Command::new("git")
            .current_dir(path)
            .args(["rev-parse", ":a"])
            .output()
            .unwrap();
        let oid = String::from_utf8(oid.stdout).unwrap();
        git(
            path,
            &[
                "update-index",
                "--add",
                "--cacheinfo",
                "100644",
                oid.trim(),
                &long,
            ],
        );
        let (repository, _) = yas_git::native::open_path(path).unwrap();
        let cancel = yas_git::Cancel::default();
        let algorithm = yas_wire::schema::git::OBJECT_SHA1 as u8;
        let head = || {
            let id = repository.native_resolve("HEAD", &cancel).unwrap().tips[0];
            required_oid(algorithm, id).unwrap()
        };
        let check = |body, records| {
            let mut request = query(body);
            let read = |q: &wire::Query| {
                run_query(Some(&repository), algorithm, q, None, FULL_PAGE, &cancel)
            };
            let first = read(&request).unwrap();
            assert_eq!(first.records.len(), records, "{:?}", request.body);
            assert_ne!(first.next_cursor, wire::QueryCursor::Start);
            first.next_cursor.encode().unwrap();
            request.cursor = first.next_cursor;
            assert_eq!(
                read(&request).unwrap_err().status,
                Status::ResourceExhausted
            );
        };
        check(
            wire::QueryBody::Tree {
                tree: head(),
                path: fs_wire::Path::default(),
            },
            1,
        );
        check(
            wire::QueryBody::Index {
                path: None,
                flags: 0,
            },
            1,
        );
        check(
            wire::QueryBody::Diff {
                left: wire::QueryEndpoint::Index,
                right: wire::QueryEndpoint::Empty,
                path: None,
                rename_threshold: 0,
                flags: 0,
            },
            1,
        );
        check(
            wire::QueryBody::Patch {
                left: wire::QueryEndpoint::Empty,
                right: wire::QueryEndpoint::Index,
                path: None,
                context_lines: 3,
                rename_threshold: 0,
                max_bytes: 0,
                flags: 0,
            },
            2,
        );

        std::fs::rename(path.join(r"z\file"), path.join("new")).unwrap();
        git(path, &["add", "-A"]);
        git(path, &["commit", "-qm", "rename"]);
        std::fs::write(path.join("new"), "changed\nsecond\n").unwrap();
        git(path, &["commit", "-qam", "edit"]);
        check(
            wire::QueryBody::Blame {
                object: head(),
                path: fs_wire::Path {
                    components: vec![b"new".to_vec()],
                },
                start_line: 1,
                line_count: 0,
                flags: yas_wire::schema::git::BLAME_FOLLOW_RENAMES as u16,
            },
            1,
        );
    }

    #[test]
    fn tree_and_index_resume_at_record_and_encoded_byte_limits() {
        use yas_wire::Decode;

        let directory = tempfile::tempdir().unwrap();
        let path = directory.path();
        git(path, &["init", "-q"]);
        std::fs::create_dir(path.join("lib")).unwrap();
        for name in ["lib.rs", "lib/child", "z"] {
            std::fs::write(path.join(name), name).unwrap();
        }
        git(path, &["add", "."]);
        git(path, &["commit", "-qm", "base"]);
        let (repository, _) = yas_git::native::open_path(path).unwrap();
        let cancel = yas_git::Cancel::default();
        let algorithm = yas_wire::schema::git::OBJECT_SHA1 as u8;
        let head = repository.native_resolve("HEAD", &cancel).unwrap().tips[0];
        let tree = wire::QueryBody::Tree {
            tree: required_oid(algorithm, head).unwrap(),
            path: fs_wire::Path { components: vec![] },
        };
        let index = wire::QueryBody::Index {
            path: None,
            flags: 0,
        };
        let read = |request: &wire::Query, inline_bytes, transfer_bytes| {
            let delivery = yas_git::native::QueryDelivery {
                inline_bytes,
                transfer_bytes,
            };
            run_query(
                Some(&repository),
                algorithm,
                request,
                None,
                delivery,
                &cancel,
            )
        };
        // A tree directory sorts like "lib/" but its cursor must be a valid path.
        for (body, middle) in [(tree, "lib"), (index, "lib/child")] {
            let mut request = query(body);
            for name in ["lib.rs", middle, "z"] {
                request.max_records = 1;
                let page = read(&request, 4096, 0).unwrap();
                let [QueryItem::Record(record)] = &page.records[..] else {
                    panic!("expected one listing entry, got {:?}", page.records);
                };
                let expected = fs_wire::Path {
                    components: name.split('/').map(|s| s.as_bytes().to_vec()).collect(),
                };
                match record {
                    wire::QueryRecord::TreeEntry(entry) => assert_eq!(entry.name, name.as_bytes()),
                    wire::QueryRecord::IndexEntry(entry) => assert_eq!(entry.path, expected),
                    _ => panic!("unexpected listing entry"),
                }
                let cursor = if name == "z" {
                    wire::QueryCursor::Start
                } else {
                    wire::QueryCursor::Path(expected)
                };
                assert_eq!(page.next_cursor, cursor);
                let bytes = record
                    .encode_typed()
                    .unwrap()
                    .encode_message()
                    .unwrap()
                    .len()
                    + cursor.encode().unwrap().len();
                request.max_records = 0;
                assert_eq!(read(&request, bytes, 0).unwrap(), page);
                // Offering transfer credit must not shrink a page that
                // fits inline, even if a descriptor would be larger.
                assert_eq!(read(&request, bytes, 1).unwrap(), page);
                assert_eq!(
                    read(&request, bytes - 1, 0).unwrap_err().status,
                    Status::ResourceExhausted
                );
                request.cursor = cursor;
                request = wire::Query::decode(&request.encode().unwrap()).unwrap();
            }
        }
    }

    #[test]
    fn index_path_cursor_keeps_conflict_stages_together() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path();
        git(path, &["init", "-q"]);
        std::fs::write(path.join("a"), "first").unwrap();
        for message in ["base", "ours", "theirs"] {
            std::fs::write(path.join("file"), message).unwrap();
            git(path, &["add", "."]);
            git(path, &["commit", "-qm", message]);
        }
        git(path, &["read-tree", "--empty"]);
        git(path, &["read-tree", "-i", "-m", "HEAD~2", "HEAD~1", "HEAD"]);
        let (repository, _) = yas_git::native::open_path(path).unwrap();
        let read = |request: &wire::Query| {
            run_query(
                Some(&repository),
                yas_wire::schema::git::OBJECT_SHA1 as u8,
                request,
                None,
                yas_git::native::QueryDelivery {
                    inline_bytes: 4096,
                    transfer_bytes: 0,
                },
                &yas_git::Cancel::default(),
            )
        };
        let mut request = query(wire::QueryBody::Index {
            path: None,
            flags: 0,
        });
        request.max_records = 2;
        let first = read(&request).unwrap();
        assert_eq!(first.records.len(), 1);
        assert!(
            matches!(&first.next_cursor, wire::QueryCursor::Path(path) if path.components == [b"a"])
        );
        request.cursor = first.next_cursor;
        assert_eq!(
            read(&request).unwrap_err().status,
            Status::ResourceExhausted
        );
        request.max_records = 3;
        let last = read(&request).unwrap();
        assert_eq!(last.next_cursor, wire::QueryCursor::Start);
        assert_eq!(last.records.len(), 3);
        for (item, stage) in last.records.iter().zip(1..=3) {
            assert!(
                matches!(item, QueryItem::Record(wire::QueryRecord::IndexEntry(entry))
                if entry.path.components == [b"file"] && entry.stage == stage)
            );
        }
    }

    #[test]
    fn file_diff_resumes_at_record_and_encoded_byte_limits() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path();
        git(path, &["init", "-q"]);
        for name in ["a", "bb", "c"] {
            std::fs::write(path.join(name), name).unwrap();
        }
        git(path, &["add", "."]);
        let (repository, _) = yas_git::native::open_path(path).unwrap();
        let mut request = query(wire::QueryBody::Diff {
            left: wire::QueryEndpoint::Index,
            right: wire::QueryEndpoint::Empty,
            path: None,
            rename_threshold: 0,
            flags: 0,
        });
        let read = |request: &wire::Query, delivery| {
            run_query(
                Some(&repository),
                yas_wire::schema::git::OBJECT_SHA1 as u8,
                request,
                None,
                delivery,
                &yas_git::Cancel::default(),
            )
        };
        let inline = |inline_bytes| yas_git::native::QueryDelivery {
            inline_bytes,
            transfer_bytes: 0,
        };
        request.max_records = 1;
        let first = read(&request, inline(wire::MAX_QUERY_BYTES)).unwrap();
        let [QueryItem::Record(record @ wire::QueryRecord::Diff(entry))] = &first.records[..]
        else {
            panic!("expected a single deletion, got {:?}", first.records);
        };
        let file = |name: &[u8]| fs_wire::Path {
            components: vec![name.to_vec()],
        };
        assert_eq!(entry.old_path, Some(file(b"a")));
        assert_eq!(entry.new_path, None);
        assert_eq!(first.next_cursor, wire::QueryCursor::Path(file(b"a")));
        let bytes = record
            .encode_typed()
            .unwrap()
            .encode_message()
            .unwrap()
            .len();
        let cursor = first.next_cursor.encode().unwrap().len();
        // The second name is one byte too long to use as a cursor
        // in this Result. Break after the first file, then send both
        // remaining files in a final page without a cursor.
        request.max_records = 2;
        let transfer = yas_git::native::QueryDelivery {
            inline_bytes: cursor + 50,
            transfer_bytes: wire::MAX_QUERY_BYTES,
        };
        assert_eq!(read(&request, transfer).unwrap(), first);
        request.cursor = first.next_cursor.clone();
        let rest = read(&request, transfer).unwrap();
        assert_eq!(rest.records.len(), 2);
        assert_eq!(rest.next_cursor, wire::QueryCursor::Start);
        request.cursor = wire::QueryCursor::Start;
        request.max_records = 0;
        assert_eq!(read(&request, inline(bytes + cursor)).unwrap(), first);
        assert_eq!(
            read(&request, inline(bytes + cursor - 1))
                .unwrap_err()
                .status,
            Status::ResourceExhausted
        );
        request.cursor = first.next_cursor;
        let second = read(
            &request,
            yas_git::native::QueryDelivery {
                inline_bytes: cursor + 51,
                transfer_bytes: bytes + 1,
            },
        )
        .unwrap();
        assert_eq!(second.next_cursor, wire::QueryCursor::Path(file(b"bb")));
        request.cursor = second.next_cursor;
        let last = read(&request, inline(bytes)).unwrap();
        assert_eq!(last.next_cursor, wire::QueryCursor::Start);
        assert!(
            matches!(&last.records[..], [QueryItem::Record(wire::QueryRecord::Diff(entry))] if entry.old_path == Some(file(b"c")))
        );
    }

    #[test]
    fn structured_patch_of_a_deletion_encodes() {
        let directory = tempfile::tempdir().unwrap();
        git(directory.path(), &["init", "-q"]);
        std::fs::write(directory.path().join("gone.txt"), b"gone\n").unwrap();
        git(directory.path(), &["add", "gone.txt"]);
        std::fs::remove_file(directory.path().join("gone.txt")).unwrap();
        let (repository, _) = yas_git::native::open_path(directory.path()).unwrap();
        let page = run_query(
            Some(&repository),
            yas_wire::schema::git::OBJECT_SHA1 as u8,
            &query(wire::QueryBody::Patch {
                left: wire::QueryEndpoint::Index,
                right: wire::QueryEndpoint::Worktree,
                path: None,
                context_lines: 3,
                rename_threshold: 0,
                max_bytes: 1024 * 1024,
                flags: 0,
            }),
            None,
            FULL_PAGE,
            &yas_git::Cancel::default(),
        )
        .unwrap();
        let [QueryItem::Record(file), QueryItem::Record(row)] = page.records.as_slice() else {
            panic!("unexpected deletion patch page: {:?}", page.records);
        };
        assert_eq!(
            file,
            &wire::QueryRecord::PatchFile(wire::PatchFileRecord {
                status: yas_wire::schema::git::DIFF_DELETED as u8,
                similarity_percent: 0,
                flags: 0,
                old_path: Some(fs_wire::Path {
                    components: vec![b"gone.txt".to_vec()],
                }),
                new_path: None,
            })
        );
        file.encode_typed().unwrap();
        row.encode_typed().unwrap();
    }

    #[test]
    fn typed_queries_cover_repository_reads_without_exposing_legacy_packets() {
        let directory = tempfile::tempdir().unwrap();
        git(directory.path(), &["init", "-q"]);
        std::fs::write(directory.path().join("hello.txt"), b"hello\n").unwrap();
        git(directory.path(), &["add", "hello.txt"]);
        git(directory.path(), &["commit", "-qm", "initial"]);

        let (repository, info) = yas_git::native::open_path(directory.path()).unwrap();
        let algorithm = match info.object_format {
            yas_git::native::ObjectFormat::Sha1 => yas_wire::schema::git::OBJECT_SHA1 as u8,
            yas_git::native::ObjectFormat::Sha256 => yas_wire::schema::git::OBJECT_SHA256 as u8,
        };
        let cancel = yas_git::Cancel::default();

        let log = run_query(
            Some(&repository),
            algorithm,
            &query(wire::QueryBody::Log {
                spec: b"HEAD".to_vec(),
                tips: Vec::new(),
                hides: Vec::new(),
                path: None,
                flags: 0,
            }),
            None,
            FULL_PAGE,
            &cancel,
        )
        .unwrap();
        let commit = log
            .records
            .iter()
            .find_map(|record| match record {
                QueryItem::Record(wire::QueryRecord::Commit(commit)) => Some(commit.clone()),
                _ => None,
            })
            .expect("commit record");

        let tree = run_query(
            Some(&repository),
            algorithm,
            &query(wire::QueryBody::Tree {
                tree: commit.tree,
                path: fs_wire::Path {
                    components: Vec::new(),
                },
            }),
            None,
            FULL_PAGE,
            &cancel,
        )
        .unwrap();
        let blob = tree
            .records
            .iter()
            .find_map(|record| match record {
                QueryItem::Record(wire::QueryRecord::TreeEntry(entry))
                    if entry.name == b"hello.txt" =>
                {
                    Some(entry.object.clone())
                }
                _ => None,
            })
            .expect("tree entry");
        let blob_page = run_query(
            Some(&repository),
            algorithm,
            &query(wire::QueryBody::Blob {
                object: blob,
                path: None,
                offset: 0,
                max_bytes: 1024,
                flags: 0,
            }),
            None,
            FULL_PAGE,
            &cancel,
        )
        .unwrap();
        assert!(matches!(
            blob_page.records.as_slice(),
            [QueryItem::Content(OwnedContent { bytes, .. })] if bytes == b"hello\n"
        ));

        std::fs::write(directory.path().join("hello.txt"), b"hello native YAS\n").unwrap();
        let patch = run_query(
            Some(&repository),
            algorithm,
            &query(wire::QueryBody::Patch {
                left: wire::QueryEndpoint::Commit(commit.object.clone()),
                right: wire::QueryEndpoint::Worktree,
                path: None,
                context_lines: 3,
                rename_threshold: 50,
                max_bytes: 1024 * 1024,
                flags: 0,
            }),
            None,
            FULL_PAGE,
            &cancel,
        )
        .unwrap();
        assert!(
            patch
                .records
                .iter()
                .any(|record| matches!(record, QueryItem::Record(wire::QueryRecord::PatchRow(_))))
        );

        let text = run_query(
            Some(&repository),
            algorithm,
            &query(wire::QueryBody::Patch {
                left: wire::QueryEndpoint::Index,
                right: wire::QueryEndpoint::Worktree,
                path: None,
                context_lines: 3,
                rename_threshold: 50,
                max_bytes: 1024 * 1024,
                flags: yas_wire::schema::git::PATCH_TEXT as u16,
            }),
            None,
            FULL_PAGE,
            &cancel,
        )
        .unwrap();
        match text.records.as_slice() {
            [QueryItem::Content(OwnedContent { object, bytes, .. })] => {
                assert!(object.bytes.iter().all(|byte| *byte == 0));
                let text = String::from_utf8_lossy(bytes);
                assert!(text.contains("-hello\n+hello native YAS\n"), "{text}");
            }
            other => panic!("unexpected index/worktree patch page: {other:?}"),
        }

        for body in [
            wire::QueryBody::Index {
                path: None,
                flags: yas_wire::schema::git::INDEX_STAGED as u16,
            },
            wire::QueryBody::Blame {
                object: commit.object.clone(),
                path: fs_wire::Path {
                    components: vec![b"hello.txt".to_vec()],
                },
                start_line: 1,
                line_count: 1,
                flags: 0,
            },
            wire::QueryBody::Reflog {
                name: b"HEAD".to_vec(),
                flags: 0,
            },
            wire::QueryBody::Worktrees,
        ] {
            let page = run_query(
                Some(&repository),
                algorithm,
                &query(body),
                None,
                FULL_PAGE,
                &cancel,
            )
            .unwrap();
            assert!(!page.records.is_empty());
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn watched_non_log_query_re_evaluates_after_acknowledged_state_change() {
        let directory = tempfile::tempdir().unwrap();
        git(directory.path(), &["init", "-q"]);
        std::fs::write(directory.path().join("hello.txt"), b"hello\n").unwrap();
        git(directory.path(), &["add", "hello.txt"]);
        git(directory.path(), &["commit", "-qm", "initial"]);

        let (repository, info) = yas_git::native::open_path(directory.path()).unwrap();
        let object_algorithm = match info.object_format {
            yas_git::native::ObjectFormat::Sha1 => yas_wire::schema::git::OBJECT_SHA1 as u8,
            yas_git::native::ObjectFormat::Sha256 => yas_wire::schema::git::OBJECT_SHA256 as u8,
        };
        let request = query(wire::QueryBody::Index {
            path: None,
            flags: yas_wire::schema::git::INDEX_STAGED as u16,
        });
        let state = StateSubscription::start(
            repository.clone(),
            query_watch_state_options(&request.body, &wire::WatchOptions::default()),
            yas_git::Cancel::default(),
        )
        .await
        .unwrap();
        let mut watch = QueryWatch {
            log_cursors: Arc::default(),
            object_algorithm,
            repository,
            request,
            discover_path: None,
            cancel: yas_git::Cancel::default(),
            state,
        };
        let update = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            watch.next(wire::MAX_QUERY_BYTES),
        )
        .await
        .expect("watched log timeout")
        .expect("watched log closed");
        assert!(update.update_id > 0);
        let page = update.result.expect("watched log result");
        assert!(
            page.records.iter().any(|record| matches!(
                record,
                QueryItem::Record(wire::QueryRecord::IndexEntry(_))
            ))
        );
        watch.acknowledge(update.update_id).await;

        std::fs::write(directory.path().join("hello.txt"), b"changed\n").unwrap();
        git(directory.path(), &["add", "hello.txt"]);
        let replacement = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            watch.next(wire::MAX_QUERY_BYTES),
        )
        .await
        .expect("watched index replacement timeout")
        .expect("watched index closed");
        assert!(replacement.update_id > update.update_id);
        assert!(replacement.result.is_ok());
        watch.acknowledge(replacement.update_id).await;
        let cancel = watch.cancel.clone();
        assert!(!cancel.is_cancelled());
        drop(watch);
        assert!(cancel.is_cancelled());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn watched_log_tracks_ref_changes_without_collecting_worktree_status() {
        let directory = tempfile::tempdir().unwrap();
        git(directory.path(), &["init", "-q"]);
        std::fs::write(directory.path().join("hello.txt"), b"hello\n").unwrap();
        std::fs::write(directory.path().join(".gitignore"), b"generated/\n").unwrap();
        git(directory.path(), &["add", "."]);
        git(directory.path(), &["commit", "-qm", "initial"]);
        std::fs::create_dir(directory.path().join("generated")).unwrap();
        std::fs::write(directory.path().join("generated/ignored"), b"ignored\n").unwrap();

        let (repository, info) = yas_git::native::open_path(directory.path()).unwrap();
        let request = query(wire::QueryBody::Log {
            spec: b"HEAD".to_vec(),
            tips: Vec::new(),
            hides: Vec::new(),
            path: None,
            flags: 0,
        });
        let state = StateSubscription::start(
            repository.clone(),
            query_watch_state_options(&request.body, &wire::WatchOptions::default()),
            yas_git::Cancel::default(),
        )
        .await
        .unwrap();
        let mut watch = QueryWatch {
            log_cursors: Arc::default(),
            object_algorithm: yas_wire::schema::git::OBJECT_SHA1 as u8,
            repository,
            request,
            discover_path: None,
            cancel: yas_git::Cancel::default(),
            state,
        };
        let update = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            watch.next(wire::MAX_QUERY_BYTES),
        )
        .await
        .expect("watched log timeout")
        .expect("watched log closed");
        assert!(update.result.unwrap().records.iter().any(|record| matches!(
            record,
            QueryItem::Record(wire::QueryRecord::Commit(commit)) if commit.message == b"initial"
        )));
        watch.acknowledge(update.update_id).await;
        assert_eq!(yas_git::debug_status_recomputes(&info.git_dir), 0);
        assert!(
            yas_git::debug_worktree_watches(&info.git_dir)
                .unwrap_or_default()
                .is_empty()
        );

        std::fs::write(directory.path().join("hello.txt"), b"updated\n").unwrap();
        std::fs::write(
            directory.path().join("generated/ignored"),
            b"generated again\n",
        )
        .unwrap();
        git(directory.path(), &["add", "hello.txt"]);
        git(directory.path(), &["commit", "-qm", "updated"]);
        let replacement = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            watch.next(wire::MAX_QUERY_BYTES),
        )
        .await
        .expect("watched log replacement timeout")
        .expect("watched log closed");
        assert!(replacement.update_id > update.update_id);
        assert!(replacement.result.unwrap().records.iter().any(|record| matches!(
            record,
            QueryItem::Record(wire::QueryRecord::Commit(commit)) if commit.message == b"updated"
        )));
        assert_eq!(yas_git::debug_status_recomputes(&info.git_dir), 0);
        drop(watch);
    }

    #[test]
    fn state_snapshot_maps_every_native_dataset() {
        let oid = {
            let mut value = [0; 32];
            value[..20].fill(7);
            value
        };
        let records = vec![
            yas_git::native::StateRecord::Head {
                detached: false,
                unborn: false,
                object: oid,
                symbolic_target: b"refs/heads/main".to_vec(),
            },
            yas_git::native::StateRecord::Ref {
                peeled_valid: false,
                symbolic: false,
                object: oid,
                peeled: [0; 32],
                name: b"refs/heads/main".to_vec(),
                symbolic_target: Vec::new(),
            },
            yas_git::native::StateRecord::Operation {
                kind: 4,
                head: oid,
                detail: "onto main".to_owned(),
            },
            yas_git::native::StateRecord::Status {
                index_status: b'M',
                worktree_status: b' ',
                conflicted: false,
                object: oid,
                old_path: None,
                path: vec![b"hello.txt".to_vec()],
            },
            yas_git::native::StateRecord::Upstream {
                gone: false,
                counts_valid: true,
                ahead: 1,
                behind: 2,
                name: b"refs/heads/main".to_vec(),
                upstream: b"refs/remotes/origin/main".to_vec(),
            },
            yas_git::native::StateRecord::Stash {
                index: 0,
                object: oid,
                created_unix_seconds: 123,
                timezone_minutes: 60,
                message: b"wip".to_vec(),
            },
            yas_git::native::StateRecord::Remote {
                default: true,
                name: b"origin".to_vec(),
                fetch_url: b"ssh://example.invalid/repo".to_vec(),
                push_url: Vec::new(),
            },
            yas_git::native::StateRecord::WorktreeGeneration {
                count: 1,
                digest: 2,
            },
        ];
        let mapped = convert_state_snapshot(
            yas_wire::schema::git::WATCH_DATASETS as u16,
            yas_wire::schema::git::OBJECT_SHA1 as u8,
            7,
            records,
        )
        .unwrap();
        assert_eq!(mapped.len(), 8);
        assert!(mapped.iter().all(|record| record.revision == 7));
    }

    #[cfg(unix)]
    #[test]
    fn native_platform_paths_round_trip_non_utf8() {
        let bytes = b"/tmp/git-\xff";
        let path = platform_path(bytes).unwrap();
        assert_eq!(platform_path_bytes(&path).unwrap(), bytes);
    }
}

#[cfg(all(not(unix), not(windows)))]
fn platform_os(bytes: &[u8]) -> OsString {
    String::from_utf8_lossy(bytes).into_owned().into()
}
