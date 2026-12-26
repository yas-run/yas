//! Native YAS filesystem semantics.
//!
//! This module owns session roots, watches, staging files and durable
//! mutations.  It intentionally does not allocate YAS request or Transfer
//! identifiers: `yas.rs` supplies correlation and flow control around these
//! owned semantic values.

use std::collections::{BTreeMap, BTreeSet, HashMap, VecDeque};
use std::ffi::{OsStr, OsString};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read as _, Write as _};
use std::path::{Component, Path as OsPath, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex, Weak};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use ignore::WalkBuilder;
use regex::bytes::{Regex, RegexBuilder};
use tokio::sync::mpsc;
use yas_fssync as sync;
use yas_wire::Encode;
use yas_wire::codec::Extensions;
use yas_wire::core::RuntimeState;
use yas_wire::fs as wire;
use yas_wire::schema;

use super::AppState;

const WATCH_QUEUE: usize = 4;
const DEFAULT_QUERY_RESULTS: usize = 256;
const MAX_REPLAYS: usize = 1_024;
const MAX_FETCH_BYTES: u64 = schema::fs::MAX_STAGED_BYTES;

#[derive(Clone)]
pub(crate) struct Runtime {
    inner: Arc<RuntimeInner>,
}

struct RuntimeInner {
    app: AppState,
    enabled: bool,
    writes_enabled: bool,
    limits: wire::Limits,
    next_root: AtomicU64,
    roots: StdMutex<HashMap<PathBuf, Weak<Root>>>,
}

#[derive(Clone)]
pub(crate) struct Session {
    inner: Arc<SessionInner>,
}

struct SessionInner {
    runtime: Runtime,
    // Copy on write, so dispatch can capture the roots without copying them.
    opened: StdMutex<Arc<HashMap<u64, OpenedRoot>>>,
    watches: StdMutex<HashMap<u32, WatchControl>>,
    stages: StdMutex<HashMap<u64, Upload>>,
    next_watch: AtomicU64,
    next_stage: AtomicU64,
    staging_root: StdMutex<Option<PathBuf>>,
    replay: StdMutex<ReplayCache>,
    /// Serialize PUBLISH replay lookup, publication and recording, not legacy FS operations.
    publication: tokio::sync::Mutex<()>,
    closed: AtomicBool,
}

struct Root {
    handle: u64,
    path: PathBuf,
    canonical_path: Vec<u8>,
    single_file: bool,
    /// Native publication retains the authorized directory identity even if its path moves.
    /// Failure to open this optional handle does not change legacy root admission.
    #[cfg(unix)]
    publication_dir: Option<File>,
    revision: AtomicU64,
    entries: StdMutex<BTreeMap<wire::Path, EntryVersion>>,
    operation_echoes: StdMutex<BTreeMap<wire::Path, [u8; 16]>>,
}

#[derive(Clone)]
pub(crate) struct OpenedRoot {
    root: Arc<Root>,
    // A boot-scoped root handle can be reused after CLOSE while another
    // session or background worker still holds the underlying Root.
    lifetime: Arc<()>,
    read_only: bool,
    cross_filesystem: bool,
}

/// The roots that were open when a request arrived.
#[derive(Clone)]
pub(crate) struct OpenedRoots(Arc<HashMap<u64, OpenedRoot>>);

impl OpenedRoots {
    /// Resolve an existing YAS FS component path for another typed server
    /// family. The result has passed the same final-symlink confinement check
    /// as FS reads; callers must not append unvalidated components to it.
    pub(crate) async fn resolved_path(
        &self,
        root_handle: u64,
        path: &wire::Path,
    ) -> Result<PathBuf, Error> {
        let root = Arc::clone(&self.0.get(&root_handle).ok_or(Error::NotFound)?.root);
        let path = path.clone();
        tokio::task::spawn_blocking(move || confined_existing(&root, &path, true, "open"))
            .await
            .map_err(|_| Error::Internal)?
    }
}

#[derive(Clone, Debug)]
struct EntryVersion {
    signature: [u8; 32],
    revision: u64,
}

struct WatchControl {
    root_handle: u64,
    command: Arc<StdMutex<Option<sync::WatchHandle>>>,
}

fn check_watch_limit(watches: &HashMap<u32, WatchControl>, root_handle: u64) -> Result<(), Error> {
    let count = watches
        .values()
        .filter(|watch| watch.root_handle == root_handle)
        .count();
    if count >= wire::Limits::HARD.max_watches_per_root as usize {
        return Err(Error::ResourceExhausted);
    }
    Ok(())
}

pub(crate) struct Watch {
    id: u32,
    root_handle: u64,
    lifetime: Arc<()>,
    command: Arc<StdMutex<Option<sync::WatchHandle>>>,
    receiver: mpsc::Receiver<Result<WatchUpdate, Error>>,
    owner: Weak<SessionInner>,
}

#[derive(Clone, Debug)]
pub(crate) struct WatchUpdate {
    /// Native watcher update token. The YAS State revision is assigned by the
    /// session adapter; ACK this token only after that State revision is ACKed.
    pub(crate) update_id: u32,
    pub(crate) reset: bool,
    pub(crate) snapshot_end: bool,
    pub(crate) mutations: Vec<wire::StateMutation>,
}

// The session lock only protects the queue and ownership handoff. A worker
// exclusively owns the file during each batch, even when CLOSE or RESET races it.
struct Upload {
    root_handle: u64,
    byte_len: u64,
    stage: Option<Box<Stage>>,
    pending: Vec<u8>,
    closing: bool,
    sealed: tokio::sync::watch::Sender<bool>,
}

pub(crate) struct StageBatch {
    stage: Box<Stage>,
    bytes: Vec<u8>,
    seal: bool,
}

impl Upload {
    fn take_batch(&mut self) -> Option<StageBatch> {
        if self.pending.is_empty() && !self.closing {
            return None;
        }
        let stage = self.stage.take()?;
        Some(StageBatch {
            stage,
            bytes: std::mem::take(&mut self.pending),
            seal: self.closing,
        })
    }
}

struct Stage {
    root: Arc<Root>,
    path: wire::Path,
    precondition: wire::Precondition,
    flags: u16,
    mode: u32,
    byte_len: u64,
    content_hash: [u8; 32],
    temp_path: PathBuf,
    file: Option<File>,
    hasher: blake3::Hasher,
    received: u64,
    sealed: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum ReplayValue {
    Commit(wire::CommitResult),
    Apply(wire::ApplyResult),
    Publish(wire::PublishResult),
}

#[derive(Default)]
struct ReplayCache {
    pending: HashMap<[u8; 16], Weak<tokio::sync::Mutex<()>>>,
    values: HashMap<[u8; 16], ([u8; 32], ReplayValue)>,
    order: VecDeque<[u8; 16]>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct FileContent {
    pub(crate) bytes: Vec<u8>,
    pub(crate) content_hash: [u8; 32],
    pub(crate) modified_unix_ns: i64,
}

/// The worker owns this temporary file until the request reaches dispatch.
/// Dropping a cancelled completion removes the file without reserving quota.
pub(crate) struct PreparedStage {
    stage: Box<Stage>,
    lifetime: Arc<()>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct StageInfo {
    pub(crate) staging_handle: u64,
    pub(crate) byte_len: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct QueryData {
    pub(crate) records: Vec<wire::QueryRecord>,
    pub(crate) next_cursor: Vec<u8>,
    pub(crate) total_hint: u64,
    pub(crate) truncated: bool,
}

impl QueryData {
    pub(crate) fn typed_records(&self) -> Result<Vec<wire::TypedRecord>, Error> {
        self.records
            .iter()
            .map(|record| record.to_typed_record().map_err(|_| Error::Internal))
            .collect()
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Error {
    Unavailable,
    NotFound,
    Permission,
    Conflict(wire::ConflictDetail),
    /// A conflict for which observing the current destination would itself be unsafe/unbounded.
    #[cfg_attr(not(unix), expect(dead_code, reason = "native PUBLISH is Unix-only"))]
    PreconditionFailed,
    ResourceExhausted,
    TooLarge,
    Unsupported,
    Invalid(&'static str),
    Io(String),
    Closed,
    Internal,
    /// An error caused by an OS error, with its errno and operation. Match on
    /// [`Error::kind`], never on this variant's absence.
    Os(Box<OsFailure>),
}

/// The family error an OS error maps to, and that OS error.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct OsFailure {
    pub(crate) error: Error,
    pub(crate) os: wire::OsError,
}

impl Error {
    /// The error as the family maps it, without OS detail. Every status
    /// mapping and `match` uses this, so OS detail never changes behaviour.
    pub(crate) fn kind(&self) -> &Self {
        match self {
            Self::Os(failure) => &failure.error,
            error => error,
        }
    }

    /// The OS error behind this error, if it came from one.
    pub(crate) fn os_error(&self) -> Option<&wire::OsError> {
        match self {
            Self::Os(failure) => Some(&failure.os),
            _ => None,
        }
    }

    fn with_os(self, os: wire::OsError) -> Self {
        match self {
            Self::Os(mut failure) => {
                failure.os = os;
                Self::Os(failure)
            }
            error => Self::Os(Box::new(OsFailure { error, os })),
        }
    }
}

impl std::fmt::Display for Error {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Unavailable => formatter.write_str("FS family is unavailable"),
            Self::NotFound => formatter.write_str("filesystem entry not found"),
            Self::Permission => formatter.write_str("filesystem operation is not permitted"),
            Self::Conflict(_) | Self::PreconditionFailed => {
                formatter.write_str("filesystem precondition failed")
            }
            Self::ResourceExhausted => formatter.write_str("filesystem resource limit reached"),
            Self::TooLarge => formatter.write_str("filesystem value is too large"),
            Self::Unsupported => formatter.write_str("filesystem operation is unsupported"),
            Self::Invalid(detail) => formatter.write_str(detail),
            Self::Io(detail) => formatter.write_str(detail),
            Self::Closed => formatter.write_str("filesystem session is closed"),
            Self::Internal => formatter.write_str("filesystem internal error"),
            Self::Os(failure) => failure.error.fmt(formatter),
        }
    }
}

impl Runtime {
    pub(crate) fn new(app: AppState) -> Self {
        let enabled = !std::env::var("YAS_FS").is_ok_and(|value| value == "0");
        let writes_enabled = !std::env::var("YAS_FS_WRITE").is_ok_and(|value| value == "0");
        let mut limits = wire::Limits::HARD;
        // PUBLISH promises a synced parent directory, not the no-op directory sync on Windows.
        #[cfg(not(unix))]
        {
            limits.capabilities &= !(schema::fs::CAPABILITY_PUBLISH as u32);
        }
        limits.max_catalog_entries = u32::try_from(sync::SyncOptions::default().max_entries)
            .unwrap_or(u32::MAX)
            .clamp(1, wire::Limits::HARD.max_catalog_entries);
        Self {
            inner: Arc::new(RuntimeInner {
                app,
                enabled,
                writes_enabled,
                limits,
                next_root: AtomicU64::new(1),
                roots: StdMutex::new(HashMap::new()),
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
        self.inner.limits
    }

    pub(crate) fn session(&self, owner_session: [u8; 16]) -> Result<Session, Error> {
        if !self.enabled() {
            return Err(Error::Unavailable);
        }
        if owner_session.iter().all(|byte| *byte == 0) {
            return Err(Error::Invalid("zero FS owner session"));
        }
        Ok(Session {
            inner: Arc::new(SessionInner {
                runtime: self.clone(),
                opened: StdMutex::default(),
                watches: StdMutex::new(HashMap::new()),
                stages: StdMutex::new(HashMap::new()),
                next_watch: AtomicU64::new(1),
                next_stage: AtomicU64::new(1),
                staging_root: StdMutex::new(None),
                replay: StdMutex::new(ReplayCache::default()),
                publication: tokio::sync::Mutex::new(()),
                closed: AtomicBool::new(false),
            }),
        })
    }

    fn root(&self, path: PathBuf) -> Result<Arc<Root>, Error> {
        let mut roots = self.inner.roots.lock().unwrap();
        roots.retain(|_, root| root.strong_count() != 0);
        let metadata = fs::symlink_metadata(&path).map_err(os_io("lstat"))?;
        #[cfg(unix)]
        let publication_dir = publication_directory(&path);
        if let Some(root) = roots.get(&path).and_then(Weak::upgrade) {
            #[cfg(unix)]
            let same = match (&root.publication_dir, &publication_dir) {
                (Some(previous), Some(current)) => {
                    use std::os::unix::fs::MetadataExt;
                    previous
                        .metadata()
                        .ok()
                        .zip(current.metadata().ok())
                        .is_some_and(|(a, b)| (a.dev(), a.ino()) == (b.dev(), b.ino()))
                }
                // An unpinned root cannot prove identity for a fresh admission.
                _ => false,
            };
            #[cfg(not(unix))]
            let same = true;
            if same {
                return Ok(root);
            }
        }
        let handle = next_nonzero(&self.inner.next_root).ok_or(Error::ResourceExhausted)?;
        let root = Arc::new(Root {
            handle,
            canonical_path: os_path_bytes(&path),
            single_file: !metadata.is_dir(),
            #[cfg(unix)]
            publication_dir,
            path: path.clone(),
            revision: AtomicU64::new(1),
            entries: StdMutex::new(BTreeMap::new()),
            operation_echoes: StdMutex::new(BTreeMap::new()),
        });
        roots.insert(path, Arc::downgrade(&root));
        Ok(root)
    }
}

impl Session {
    pub(crate) async fn prepare_open(
        &self,
        request: &wire::Open,
        cwd_lookup: Option<tokio::sync::oneshot::Sender<()>>,
    ) -> Result<OpenedRoot, Error> {
        self.ensure_open()?;
        if self.inner.opened.lock().unwrap().len()
            >= wire::Limits::HARD.max_roots_per_session as usize
        {
            return Err(Error::ResourceExhausted);
        }
        let path = self.resolve_source(&request.source).await?;
        drop(cwd_lookup);
        let runtime = self.inner.runtime.clone();
        let root = tokio::task::spawn_blocking(move || runtime.root(canonical_root(path)?))
            .await
            .map_err(|_| Error::Internal)??;
        let read_only = request.flags & schema::fs::OPEN_READ_ONLY as u16 != 0
            || !self.inner.runtime.inner.writes_enabled;
        Ok(OpenedRoot {
            root,
            lifetime: Arc::new(()),
            read_only,
            cross_filesystem: request.flags & schema::fs::OPEN_CROSS_FILESYSTEM as u16 != 0,
        })
    }

    /// Only publish after the dispatcher has matched the pending OPEN. A
    /// cancelled reopen must leave an existing handle and its uploads alone.
    pub(crate) fn publish_open(
        &self,
        mut opened: OpenedRoot,
        body_limit: usize,
    ) -> Result<Vec<u8>, Error> {
        let root = &opened.root;
        let mut roots = self.inner.opened.lock().unwrap();
        if let Some(current) = roots.get(&root.handle) {
            opened.lifetime = Arc::clone(&current.lifetime);
        } else if roots.len() >= wire::Limits::HARD.max_roots_per_session as usize {
            return Err(Error::ResourceExhausted);
        }
        let result = wire::OpenResult {
            root_handle: root.handle,
            root_revision: root.revision.load(Ordering::Acquire).max(1),
            path_model: path_model(),
            case_behavior: case_behavior(),
            canonical_path: root.canonical_path.clone(),
            extensions: Extensions::default(),
        };
        // An undeliverable OPEN must not change the flags of an existing
        // root or consume a slot for a handle the peer never received.
        if result.canonical_path.len() > wire::MAX_PATH_BYTES {
            return Err(Error::ResourceExhausted);
        }
        let body = result.encode().map_err(|_| Error::Internal)?;
        if body.len() > body_limit {
            return Err(Error::ResourceExhausted);
        }
        let handle = root.handle;
        Arc::make_mut(&mut *roots).insert(handle, opened);
        Ok(body)
    }

    /// Close one opened root and return every staged upload invalidated by it.
    ///
    /// The native wire runtime owns the published Transfer descriptors for
    /// these stages. Returning the handles lets it retire those descriptors
    /// only after the correlated CLOSE Result is physically written.
    pub(crate) fn close(&self, root_handle: u64) -> Result<Vec<u64>, Error> {
        self.ensure_open()?;
        let removed = Arc::make_mut(&mut *self.inner.opened.lock().unwrap()).remove(&root_handle);
        if removed.is_none() {
            // CLOSE is explicitly idempotent. An already-closed or never-open
            // handle owns no resources in this session.
            return Ok(Vec::new());
        }
        let watch_ids = self
            .inner
            .watches
            .lock()
            .unwrap()
            .iter()
            .filter_map(|(&id, watch)| (watch.root_handle == root_handle).then_some(id))
            .collect::<Vec<_>>();
        for id in watch_ids {
            self.unwatch(id);
        }
        let mut invalidated_stages = Vec::new();
        self.inner
            .stages
            .lock()
            .unwrap()
            .retain(|staging_handle, stage| {
                let keep = stage.root_handle != root_handle;
                if !keep {
                    invalidated_stages.push(*staging_handle);
                }
                keep
            });
        invalidated_stages.sort_unstable();
        Ok(invalidated_stages)
    }

    /// Capture the open roots before a request leaves the dispatcher. A
    /// CLOSE sent right after it must not decide whether the request works.
    pub(crate) fn roots(&self) -> OpenedRoots {
        OpenedRoots(self.inner.opened.lock().unwrap().clone())
    }

    pub(crate) async fn watch(
        &self,
        opened: OpenedRoot,
        request: &wire::Watch,
    ) -> Result<Watch, Error> {
        let root = opened.root.clone();
        let flags = request.flags;
        let recursive = flags & schema::fs::WATCH_RECURSIVE as u16 != 0;
        let has_enumeration_policy = flags
            & ((schema::fs::WATCH_GITIGNORE
                | schema::fs::WATCH_DOT_IGNORE
                | schema::fs::WATCH_EXCLUDE_GIT) as u16)
            != 0
            || !request.ignore_patterns.is_empty();
        if root.single_file && (recursive || has_enumeration_policy) {
            return Err(Error::Invalid(
                "recursive or ignored WATCH on a single-file FS root",
            ));
        }
        check_watch_limit(&self.inner.watches.lock().unwrap(), request.root_handle)?;
        let mut patterns = sync::IgnoreSpec::parse_patterns(&request.ignore_patterns);
        if flags & schema::fs::WATCH_INCLUDE_HIDDEN as u16 == 0 {
            patterns.push(".*".to_owned());
            patterns.push("**/.*".to_owned());
        }
        if patterns.len() > sync::MAX_IGNORE_PATTERNS {
            return Err(Error::TooLarge);
        }
        let ignores = sync::IgnoreSpec {
            gitignore: flags & schema::fs::WATCH_GITIGNORE as u16 != 0,
            dot_ignore: flags & schema::fs::WATCH_DOT_IGNORE as u16 != 0,
            exclude_git: flags & schema::fs::WATCH_EXCLUDE_GIT as u16 != 0,
            patterns,
        };
        let shared_root = root.clone();
        let cross_filesystem = opened.cross_filesystem;
        let shared = tokio::task::spawn_blocking(move || {
            if shared_root.single_file {
                sync::open_single_root(shared_root.path.clone())
            } else {
                sync::open_root(sync::RootKey {
                    path: shared_root.path.clone(),
                    recursive,
                    cross_filesystem,
                    ignores,
                })
            }
        })
        .await
        .map_err(|_| Error::Internal)?
        .map_err(sync_open_error)?;
        let id = self.next_watch_id()?;
        let (sender, receiver) = mpsc::channel(WATCH_QUEUE);
        let inline_max = request.inline_max.min(wire::Limits::HARD.max_inline_bytes) as usize;
        let include_content = flags & schema::fs::WATCH_CONTENT as u16 != 0;
        let callback_root = root.clone();
        let sink: sync::WatchSink = Box::new(move |event| {
            let update = translate_watch_event(&callback_root, event, inline_max, include_content);
            sender.blocking_send(update).is_ok()
        });
        let mut options = sync::SyncOptions {
            recursive,
            content: include_content,
            cross_filesystem,
            inline_max: inline_max as u64,
            window_bytes: wire::MAX_QUERY_BYTES,
            max_entries: self.inner.runtime.limits().max_catalog_entries as usize,
            ..sync::SyncOptions::default()
        };
        if request.settle_ms != 0 {
            options.latency = Duration::from_millis(u64::from(request.settle_ms));
        }
        let handle = tokio::task::spawn_blocking(move || sync::start_watch(&shared, options, sink))
            .await
            .map_err(|_| Error::Internal)?;
        let command = Arc::new(StdMutex::new(Some(handle)));
        Ok(Watch {
            id,
            root_handle: request.root_handle,
            lifetime: opened.lifetime,
            command,
            receiver,
            owner: Arc::downgrade(&self.inner),
        })
    }

    /// CLOSE and other WATCH requests can finish while the native watch
    /// starts. Revalidate both constraints before returning a subscription.
    pub(crate) fn publish_watch(&self, watch: &Watch) -> Result<Vec<u8>, Error> {
        let opened = self.opened(watch.root_handle)?;
        if !Arc::ptr_eq(&opened.lifetime, &watch.lifetime) {
            return Err(Error::NotFound);
        }
        let mut watches = self.inner.watches.lock().unwrap();
        check_watch_limit(&watches, watch.root_handle)?;
        watches.insert(
            watch.id,
            WatchControl {
                root_handle: watch.root_handle,
                command: Arc::clone(&watch.command),
            },
        );
        Ok(opened.root.canonical_path.clone())
    }

    pub(crate) fn unwatch(&self, subscription_id: u32) {
        let Some(control) = self.inner.watches.lock().unwrap().remove(&subscription_id) else {
            return;
        };
        if let Some(handle) = control.command.lock().unwrap().take() {
            let _ = handle.command(sync::WatchCommand::Stop);
        }
    }
}

impl OpenedRoot {
    pub(crate) async fn fetch(self, request: wire::Fetch) -> Result<FileContent, Error> {
        tokio::task::spawn_blocking(move || {
            fetch_content(&self.root, &request.path, request.expected_hash)
        })
        .await
        .map_err(|_| Error::Internal)?
    }

    pub(crate) async fn read(self, request: wire::Read) -> Result<QueryData, Error> {
        tokio::task::spawn_blocking(move || read_questions(&self.root, &request.questions))
            .await
            .map_err(|_| Error::Internal)?
    }

    pub(crate) async fn search(self, request: wire::Search) -> Result<QueryData, Error> {
        tokio::task::spawn_blocking(move || search_root(&self.root, &request))
            .await
            .map_err(|_| Error::Internal)?
    }

    pub(crate) async fn index(self, request: wire::Index) -> Result<QueryData, Error> {
        tokio::task::spawn_blocking(move || index_root(&self.root, &request))
            .await
            .map_err(|_| Error::Internal)?
    }

    pub(crate) async fn grep(self, request: wire::Grep) -> Result<QueryData, Error> {
        tokio::task::spawn_blocking(move || grep_root(&self.root, &request))
            .await
            .map_err(|_| Error::Internal)?
    }
}

impl Session {
    pub(crate) async fn prepare_stage(
        &self,
        opened: OpenedRoot,
        request: wire::StageWrite,
    ) -> Result<PreparedStage, Error> {
        if opened.read_only {
            return Err(Error::Permission);
        }
        if request.in_place() && request.flags & schema::fs::STAGE_CREATE_PARENTS as u16 != 0 {
            return Err(Error::Invalid("FS STAGE_IN_PLACE with CREATE_PARENTS"));
        }
        let session = self.clone();
        let stage = tokio::task::spawn_blocking(move || {
            check_precondition(&opened.root, &request.path, &request.precondition)?;
            let directory = session.staging_root()?.join("uploads");
            fs::create_dir_all(&directory).map_err(os_io("mkdir"))?;
            set_private_directory(&directory)?;
            let temp_path = unique_temp_path(&directory, "upload")?;
            let file = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&temp_path)
                .map_err(os_io("open"))?;
            Ok::<_, Error>(Box::new(Stage {
                root: opened.root,
                path: request.path,
                precondition: request.precondition,
                flags: request.flags,
                mode: request.mode,
                byte_len: request.byte_len,
                content_hash: request.content_hash,
                temp_path,
                file: Some(file),
                hasher: blake3::Hasher::new(),
                received: 0,
                sealed: false,
            }))
        })
        .await
        .map_err(|_| Error::Internal)??;
        Ok(PreparedStage {
            stage,
            lifetime: opened.lifetime,
        })
    }

    /// Register the upload only after matching the pending STAGE_WRITE.
    pub(crate) fn publish_stage(&self, prepared: PreparedStage) -> Result<StageInfo, Error> {
        let PreparedStage { stage, lifetime } = prepared;
        let root_handle = stage.root.handle;
        let byte_len = stage.byte_len;
        // CLOSE or a read-only reopen can win while the worker is preparing
        // the file or while its completion waits in the dispatch queue.
        let roots = self.inner.opened.lock().unwrap();
        let root = roots
            .get(&root_handle)
            .filter(|root| Arc::ptr_eq(&root.lifetime, &lifetime))
            .ok_or(Error::NotFound)?;
        if root.read_only {
            return Err(Error::Permission);
        }
        let mut stages = self.inner.stages.lock().unwrap();
        if stages.len() >= wire::Limits::HARD.max_stages_per_session as usize
            || stages
                .values()
                .map(|stage| stage.byte_len)
                .sum::<u64>()
                .checked_add(byte_len)
                .is_none_or(|total| total > wire::Limits::HARD.max_staged_bytes)
        {
            return Err(Error::ResourceExhausted);
        }
        let staging_handle =
            next_nonzero(&self.inner.next_stage).ok_or(Error::ResourceExhausted)?;
        stages.insert(
            staging_handle,
            Upload {
                root_handle,
                byte_len,
                stage: Some(stage),
                pending: Vec::new(),
                closing: false,
                sealed: tokio::sync::watch::channel(false).0,
            },
        );
        Ok(StageInfo {
            staging_handle,
            byte_len,
        })
    }

    /// The transfer has checked offsets, length and receive credit. Coalesce
    /// small frames behind at most one running write per upload.
    pub(crate) fn queue_stage(
        &self,
        staging_handle: u64,
        data: Vec<u8>,
        seal: bool,
    ) -> Result<Option<StageBatch>, Error> {
        let mut stages = self.inner.stages.lock().unwrap();
        let upload = stages.get_mut(&staging_handle).ok_or(Error::NotFound)?;
        if upload.closing {
            return Err(Error::Invalid("closed FS staged write"));
        }
        if upload.pending.is_empty() {
            upload.pending = data;
        } else {
            upload.pending.extend_from_slice(&data);
        }
        upload.closing = seal;
        Ok(upload.take_batch())
    }

    pub(crate) async fn write_batch(
        &self,
        staging_handle: u64,
        batch: StageBatch,
    ) -> Result<(u64, Option<StageBatch>), Error> {
        let (stage, written) = tokio::task::spawn_blocking(move || batch.write())
            .await
            .unwrap_or(Err(Error::Internal))
            // Wake any COMMIT waiting for the seal, even after disconnect.
            .inspect_err(|_| self.abort_stage(staging_handle))?;
        let mut stages = self.inner.stages.lock().unwrap();
        let upload = stages.get_mut(&staging_handle).ok_or(Error::NotFound)?;
        let sealed = stage.sealed;
        upload.stage = Some(stage);
        let next = if sealed {
            upload.sealed.send_replace(true);
            None
        } else {
            upload.take_batch()
        };
        Ok((written, next))
    }

    pub(crate) fn abort_stage(&self, staging_handle: u64) {
        self.inner.stages.lock().unwrap().remove(&staging_handle);
    }

    pub(crate) async fn commit(&self, request: &wire::Commit) -> Result<wire::CommitResult, Error> {
        self.ensure_open()?;
        let _operation = self.operation_lock(request.operation_id).lock_owned().await;
        let fingerprint = request_fingerprint(request)?;
        if let Some(value) = self.replay(&request.operation_id, fingerprint)? {
            return match value {
                ReplayValue::Commit(value) => Ok(value),
                ReplayValue::Apply(_) | ReplayValue::Publish(_) => {
                    Err(Error::Conflict(wire::ConflictDetail {
                        path: wire::Path::default(),
                        current_present: false,
                        current_entry_revision: 0,
                        modified_unix_ns: 0,
                        current_hash: None,
                    }))
                }
            };
        }
        // COMMIT can arrive immediately after the final Transfer CLOSE.
        // Wait only in the pending request, never in the session dispatcher.
        let mut sealed = {
            let stages = self.inner.stages.lock().unwrap();
            let upload = stages.get(&request.staging_handle).ok_or(Error::NotFound)?;
            if !upload.closing {
                return Err(Error::Invalid("unsealed FS staged write"));
            }
            upload.sealed.subscribe()
        };
        sealed
            .wait_for(|ready| *ready)
            .await
            .map_err(|_| Error::NotFound)?;
        let stage = self
            .inner
            .stages
            .lock()
            .unwrap()
            .remove(&request.staging_handle)
            .and_then(|upload| upload.stage)
            .ok_or(Error::NotFound)?;
        let operation_id = request.operation_id;
        let flags = request.flags;
        let result = tokio::task::spawn_blocking(move || commit_stage(*stage, operation_id, flags))
            .await
            .map_err(|_| Error::Internal)??;
        self.remember_replay(
            request.operation_id,
            fingerprint,
            ReplayValue::Commit(result.clone()),
        );
        Ok(result)
    }

    pub(crate) async fn apply(
        &self,
        request: &wire::Apply,
        body_limit: usize,
    ) -> Result<wire::ApplyResult, Error> {
        self.ensure_open()?;
        let opened = self.opened(request.root_handle)?;
        if opened.read_only {
            return Err(Error::Permission);
        }
        if request.flags & schema::fs::APPLY_ALL_OR_NONE as u16 != 0 {
            return Err(Error::Unsupported);
        }
        let _operation = self.operation_lock(request.operation_id).lock_owned().await;
        let fingerprint = request_fingerprint(request)?;
        if let Some(value) = self.replay(&request.operation_id, fingerprint)? {
            return match value {
                ReplayValue::Apply(value) => Ok(value),
                ReplayValue::Commit(_) | ReplayValue::Publish(_) => {
                    Err(Error::Invalid("FS operation ID reused"))
                }
            };
        }
        // APPLY has no continuation. Reserve the revision, count and
        // extension length (16), plus every item with empty detail (26).
        // Even a conflict can report a hash. Only unconditional removal
        // always returns a hashless result.
        let fixed = 16 + 26 * request.items.len();
        let possible_hashes = request
            .items
            .iter()
            .filter(|item| {
                !matches!(
                    item,
                    wire::ApplyItem::Remove {
                        precondition: wire::Precondition::Any,
                        ..
                    }
                )
            })
            .count();
        if fixed + 32 * possible_hashes > body_limit {
            return Err(Error::ResourceExhausted);
        }
        let root = opened.root;
        let items = request.items.clone();
        let operation_id = request.operation_id;
        let mut result =
            tokio::task::spawn_blocking(move || apply_items(&root, operation_id, &items))
                .await
                .map_err(|_| Error::Internal)??;
        // Preserve all item outcomes. Prefer typed OS errors to free-form
        // diagnostics and cache exactly the reply the peer can receive.
        let hashes = result
            .items
            .iter()
            .filter(|item| item.content_hash.is_some())
            .count();
        let mut remaining = body_limit - fixed - 32 * hashes;
        let extensions = result
            .extensions
            .0
            .iter()
            .map(|ext| 8 + ext.value.len())
            .sum::<usize>();
        if extensions <= remaining {
            remaining -= extensions;
        } else {
            result.extensions = Extensions::default();
        }
        for item in &mut result.items {
            if item.detail.len() > remaining {
                item.detail.clear();
            }
            remaining -= item.detail.len();
        }
        self.remember_replay(
            request.operation_id,
            fingerprint,
            ReplayValue::Apply(result.clone()),
        );
        Ok(result)
    }

    /// A bounded, verified copy of a caller-owned adjacent file. The result distinguishes
    /// publication from durability: failure to sync the directory cannot undo the rename.
    pub(crate) async fn publish(
        &self,
        request: &wire::Publish,
    ) -> Result<wire::PublishResult, Error> {
        let _operation = self.operation_lock(request.operation_id).lock_owned().await;
        let _publication = self.inner.publication.lock().await;
        self.ensure_open()?;
        if !self
            .inner
            .runtime
            .inner
            .limits
            .supports(schema::fs::CAPABILITY_PUBLISH)
        {
            return Err(Error::Unsupported);
        }
        let opened = self.opened(request.root_handle)?;
        if opened.read_only {
            return Err(Error::Permission);
        }
        let fingerprint = request_fingerprint(request)?;
        if let Some(value) = self.replay(&request.operation_id, fingerprint)? {
            return match value {
                ReplayValue::Publish(value) => Ok(value),
                _ => Err(Error::Invalid("FS operation ID reused")),
            };
        }
        let root = opened.root;
        let request = request.clone();
        let operation_id = request.operation_id;
        let result = tokio::task::spawn_blocking(move || {
            publish_file(&root, &request, |parent| {
                parent.sync_all().map_err(os_io("fsync"))
            })
        })
        .await
        .map_err(|_| Error::Internal)??;
        self.remember_replay(
            operation_id,
            fingerprint,
            ReplayValue::Publish(result.clone()),
        );
        Ok(result)
    }

    async fn resolve_source(&self, source: &wire::RootSource) -> Result<PathBuf, Error> {
        match source {
            wire::RootSource::PlatformPath(path) => platform_path(path),
            wire::RootSource::TerminalCwd {
                terminal_handle,
                suffix,
            } => {
                let cwd = super::terminal_cwd(&self.inner.runtime.inner.app, *terminal_handle)
                    .await
                    .ok_or(Error::NotFound)?;
                let mut path = PathBuf::from(cwd);
                append_wire_path(&mut path, suffix)?;
                Ok(path)
            }
            wire::RootSource::ProcessCwd(process_handle) => {
                let server = self.inner.runtime.inner.app.process_server.clone();
                let handle = *process_handle;
                tokio::task::spawn_blocking(move || server.native_cwd(handle))
                    .await
                    .map_err(|_| Error::Internal)?
                    .ok_or(Error::NotFound)
                    .and_then(|bytes| platform_path(&bytes))
            }
            wire::RootSource::Staging => {
                let session = self.clone();
                tokio::task::spawn_blocking(move || session.staging_root())
                    .await
                    .map_err(|_| Error::Internal)?
            }
        }
    }

    fn staging_root(&self) -> Result<PathBuf, Error> {
        let mut slot = self.inner.staging_root.lock().unwrap();
        if let Some(path) = slot.as_ref() {
            return Ok(path.clone());
        }
        let base = std::env::temp_dir();
        for attempt in 0..32u64 {
            let mut random = [0u8; 8];
            getrandom::fill(&mut random).map_err(|_| Error::Internal)?;
            let suffix = u64::from_le_bytes(random) ^ attempt ^ u64::from(std::process::id());
            let path = base.join(format!("yas-fs-{}-{suffix:016x}", std::process::id()));
            match fs::create_dir(&path) {
                Ok(()) => {
                    set_private_directory(&path)?;
                    *slot = Some(path.clone());
                    return Ok(path);
                }
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
                Err(error) => return Err(os_io("mkdir")(error)),
            }
        }
        Err(Error::ResourceExhausted)
    }

    pub(crate) fn is_current(&self, opened: &OpenedRoot) -> bool {
        self.opened(opened.root.handle)
            .is_ok_and(|current| Arc::ptr_eq(&current.lifetime, &opened.lifetime))
    }

    // Capture this at dispatch. Reads retain the root even after CLOSE.
    // WATCH and STAGE_WRITE also check the lifetime before publication.
    pub(crate) fn opened(&self, root_handle: u64) -> Result<OpenedRoot, Error> {
        self.ensure_open()?;
        self.inner
            .opened
            .lock()
            .unwrap()
            .get(&root_handle)
            .cloned()
            .ok_or(Error::NotFound)
    }

    fn ensure_open(&self) -> Result<(), Error> {
        if self.inner.closed.load(Ordering::Acquire) {
            Err(Error::Closed)
        } else {
            Ok(())
        }
    }

    // Hold the ID from replay lookup through recording the result. A COMMIT
    // waiting for its upload to seal must not block unrelated operations.
    fn operation_lock(&self, id: [u8; 16]) -> Arc<tokio::sync::Mutex<()>> {
        let mut replay = self.inner.replay.lock().unwrap();
        replay.pending.retain(|_, lock| lock.strong_count() != 0);
        let entry = replay.pending.entry(id).or_default();
        entry.upgrade().unwrap_or_else(|| {
            let lock = Arc::new(tokio::sync::Mutex::new(()));
            *entry = Arc::downgrade(&lock);
            lock
        })
    }

    fn replay(&self, id: &[u8; 16], fingerprint: [u8; 32]) -> Result<Option<ReplayValue>, Error> {
        let replay = self.inner.replay.lock().unwrap();
        let Some((known, value)) = replay.values.get(id) else {
            return Ok(None);
        };
        if *known != fingerprint {
            return Err(Error::Invalid(
                "FS operation ID reused with a different request",
            ));
        }
        Ok(Some(value.clone()))
    }

    fn remember_replay(&self, id: [u8; 16], fingerprint: [u8; 32], value: ReplayValue) {
        let mut replay = self.inner.replay.lock().unwrap();
        if replay.values.contains_key(&id) {
            return;
        }
        replay.values.insert(id, (fingerprint, value));
        replay.order.push_back(id);
        while replay.order.len() > MAX_REPLAYS {
            if let Some(oldest) = replay.order.pop_front() {
                replay.values.remove(&oldest);
            }
        }
    }

    fn next_watch_id(&self) -> Result<u32, Error> {
        for _ in 0..u16::MAX {
            let candidate = next_nonzero(&self.inner.next_watch).ok_or(Error::ResourceExhausted)?;
            let candidate = u32::try_from(candidate).map_err(|_| Error::ResourceExhausted)?;
            if candidate <= u32::from(u16::MAX)
                && !self.inner.watches.lock().unwrap().contains_key(&candidate)
            {
                return Ok(candidate);
            }
        }
        Err(Error::ResourceExhausted)
    }
}

impl StageBatch {
    fn write(self) -> Result<(Box<Stage>, u64), Error> {
        let Self {
            mut stage,
            bytes,
            seal,
        } = self;
        let written = bytes.len() as u64;
        let next = stage.received.checked_add(written).ok_or(Error::TooLarge)?;
        if next > stage.byte_len {
            return Err(Error::TooLarge);
        }
        stage
            .file
            .as_mut()
            .ok_or(Error::Closed)?
            .write_all(&bytes)
            .map_err(os_io("write"))?;
        stage.hasher.update(&bytes);
        stage.received = next;
        if seal {
            if next != stage.byte_len {
                return Err(Error::Invalid("incomplete FS staged write"));
            }
            if stage.hasher.finalize().as_bytes() != &stage.content_hash {
                return Err(Error::Conflict(conflict_detail(&stage.root, &stage.path)));
            }
            if let Some(mut file) = stage.file.take() {
                file.flush().map_err(os_io("write"))?;
            }
            stage.sealed = true;
        }
        Ok((stage, written))
    }
}

/// Delete files off the async workers. Tokio drops queued blocking jobs
/// without running them at shutdown, so the job runs from its own Drop.
pub(crate) fn cleanup_files(cleanup: impl FnOnce() + Send + 'static) {
    struct Cleanup<F: FnOnce()>(Option<F>);
    impl<F: FnOnce()> Drop for Cleanup<F> {
        fn drop(&mut self) {
            if let Some(cleanup) = self.0.take() {
                cleanup();
            }
        }
    }
    let cleanup = Cleanup(Some(cleanup));
    if let Ok(runtime) = tokio::runtime::Handle::try_current() {
        runtime.spawn_blocking(move || drop(cleanup));
    }
}

impl Drop for SessionInner {
    fn drop(&mut self) {
        self.closed.store(true, Ordering::Release);
        for watch in self.watches.get_mut().unwrap().values_mut() {
            if let Some(handle) = watch.command.lock().unwrap().take() {
                let _ = handle.command(sync::WatchCommand::Stop);
            }
        }
        self.stages.get_mut().unwrap().clear();
        if let Some(path) = self.staging_root.get_mut().unwrap().take() {
            cleanup_files(move || {
                let _ = fs::remove_dir_all(path);
            });
        }
    }
}

impl Drop for Stage {
    fn drop(&mut self) {
        let file = self.file.take();
        let path = std::mem::take(&mut self.temp_path);
        cleanup_files(move || {
            drop(file);
            let _ = fs::remove_file(path);
        });
    }
}

impl Watch {
    pub(crate) fn observe_events(
        &self,
        callback: Box<sync::backend::EventCallback>,
    ) -> Option<sync::backend::EventObserver> {
        self.command
            .lock()
            .unwrap()
            .as_ref()
            .map(|watch| watch.observe_events(callback))
    }

    pub(crate) fn root_handle(&self) -> u64 {
        self.root_handle
    }

    pub(crate) async fn recv(&mut self) -> Option<Result<WatchUpdate, Error>> {
        self.receiver.recv().await
    }

    pub(crate) fn ack(&self, update_id: u32) -> Result<(), Error> {
        let command = self.command.lock().unwrap();
        command
            .as_ref()
            .filter(|handle| handle.command(sync::WatchCommand::Ack(update_id)))
            .map(|_| ())
            .ok_or(Error::Closed)
    }

    pub(crate) fn close(&self) {
        if let Some(handle) = self.command.lock().unwrap().take() {
            let _ = handle.command(sync::WatchCommand::Stop);
        }
        if let Some(owner) = self.owner.upgrade() {
            owner.watches.lock().unwrap().remove(&self.id);
        }
    }
}

impl Drop for Watch {
    fn drop(&mut self) {
        self.close();
    }
}

fn next_nonzero(counter: &AtomicU64) -> Option<u64> {
    counter
        .try_update(Ordering::AcqRel, Ordering::Acquire, |current| {
            current.checked_add(1).filter(|next| *next != 0)
        })
        .ok()
        .filter(|value| *value != 0)
}

fn map_io(error: io::Error) -> Error {
    match error.kind() {
        io::ErrorKind::NotFound => Error::NotFound,
        io::ErrorKind::PermissionDenied => Error::Permission,
        _ => Error::Io(error.to_string()),
    }
}

/// Map an OS error as `map_io` does and keep its errno and `operation`.
fn os_io(operation: &'static str) -> impl Fn(io::Error) -> Error {
    move |error| {
        let os = error.raw_os_error().map(|code| os_error(code, operation));
        let mapped = map_io(error);
        match os {
            Some(os) => mapped.with_os(os),
            None => mapped,
        }
    }
}

fn os_error(code: i32, operation: &'static str) -> wire::OsError {
    wire::OsError {
        code,
        name: errno_name(code, operation).to_owned(),
        operation: operation.to_owned(),
    }
}

/// Symbolic names of the common OS errors, first name first where two share
/// a number (`ENOTSUP` and `EOPNOTSUPP` on Linux).
#[cfg(unix)]
const ERRNO_NAMES: &[(i32, &str)] = &[
    (libc::EPERM, "EPERM"),
    (libc::ENOENT, "ENOENT"),
    (libc::ESRCH, "ESRCH"),
    (libc::EINTR, "EINTR"),
    (libc::EIO, "EIO"),
    (libc::ENXIO, "ENXIO"),
    (libc::E2BIG, "E2BIG"),
    (libc::ENOEXEC, "ENOEXEC"),
    (libc::EBADF, "EBADF"),
    (libc::ECHILD, "ECHILD"),
    (libc::EAGAIN, "EAGAIN"),
    (libc::ENOMEM, "ENOMEM"),
    (libc::EACCES, "EACCES"),
    (libc::EFAULT, "EFAULT"),
    (libc::EBUSY, "EBUSY"),
    (libc::EEXIST, "EEXIST"),
    (libc::EXDEV, "EXDEV"),
    (libc::ENODEV, "ENODEV"),
    (libc::ENOTDIR, "ENOTDIR"),
    (libc::EISDIR, "EISDIR"),
    (libc::EINVAL, "EINVAL"),
    (libc::ENFILE, "ENFILE"),
    (libc::EMFILE, "EMFILE"),
    (libc::ENOTTY, "ENOTTY"),
    (libc::ETXTBSY, "ETXTBSY"),
    (libc::EFBIG, "EFBIG"),
    (libc::ENOSPC, "ENOSPC"),
    (libc::ESPIPE, "ESPIPE"),
    (libc::EROFS, "EROFS"),
    (libc::EMLINK, "EMLINK"),
    (libc::EPIPE, "EPIPE"),
    (libc::EDOM, "EDOM"),
    (libc::ERANGE, "ERANGE"),
    (libc::EDEADLK, "EDEADLK"),
    (libc::ENAMETOOLONG, "ENAMETOOLONG"),
    (libc::ENOLCK, "ENOLCK"),
    (libc::ENOSYS, "ENOSYS"),
    (libc::ENOTEMPTY, "ENOTEMPTY"),
    (libc::ELOOP, "ELOOP"),
    (libc::EWOULDBLOCK, "EWOULDBLOCK"),
    (libc::ENOTSUP, "ENOTSUP"),
    (libc::EOPNOTSUPP, "EOPNOTSUPP"),
    (libc::EOVERFLOW, "EOVERFLOW"),
    (libc::ECANCELED, "ECANCELED"),
    (libc::EILSEQ, "EILSEQ"),
    (libc::EDQUOT, "EDQUOT"),
    (libc::ESTALE, "ESTALE"),
    (libc::ETIMEDOUT, "ETIMEDOUT"),
    (libc::ECONNREFUSED, "ECONNREFUSED"),
    (libc::ECONNRESET, "ECONNRESET"),
    (libc::EADDRINUSE, "EADDRINUSE"),
    (libc::ENOTCONN, "ENOTCONN"),
];

#[cfg(unix)]
fn errno_name(code: i32, _operation: &str) -> &'static str {
    ERRNO_NAMES
        .iter()
        .find(|(value, _)| *value == code)
        .map_or("UNKNOWN", |(_, name)| name)
}

#[cfg(windows)]
fn errno_name(code: i32, operation: &str) -> &'static str {
    win32_errno_name(code, operation).unwrap_or("UNKNOWN")
}

#[cfg(not(any(unix, windows)))]
fn errno_name(_code: i32, _operation: &str) -> &'static str {
    "UNKNOWN"
}

/// The name libuv gives a Win32 or Winsock error code (`uv_translate_sys_error`),
/// so the one Node reports for it; a Windows server keeps the code itself.
/// `ERROR_DIRECTORY` is ENOTDIR while listing a directory, as libuv's scandir
/// and opendir say, and ENOENT otherwise. `ERROR_INVALID_FUNCTION` is EISDIR:
/// reading a directory's handle fails with it.
#[cfg_attr(not(windows), allow(dead_code))]
fn win32_errno_name(code: i32, operation: &str) -> Option<&'static str> {
    Some(match code {
        1 => "EISDIR",
        267 if operation == "readdir" => "ENOTDIR",
        2 | 3 | 15 | 123 | 126 | 161 | 203 | 267 | 4392 | 11001 | 11004 => "ENOENT",
        4 | 10024 => "EMFILE",
        5 | 1314 => "EPERM",
        6 | 1004 => "EBADF",
        8 | 14 => "ENOMEM",
        13 | 87 | 122 | 1464 | 10022 | 10046 => "EINVAL",
        17 => "EXDEV",
        19 => "EROFS",
        23 | 31 | 110 | 156 | 205 | 1101 | 1102 | 1103 | 1104 | 1106 | 1111 | 1117 | 1129
        | 1165 | 1166 | 1393 => "EIO",
        32 | 33 | 231 => "EBUSY",
        39 | 82 | 112 | 277 | 1100 => "ENOSPC",
        50 => "ENOTSUP",
        64 | 10054 => "ECONNRESET",
        80 | 183 => "EEXIST",
        109 => "EOF",
        111 | 206 => "ENAMETOOLONG",
        121 | 10060 => "ETIMEDOUT",
        145 => "ENOTEMPTY",
        193 => "EFTYPE",
        208 => "E2BIG",
        230 | 233 | 10058 => "EPIPE",
        232 | 10035 => "EAGAIN",
        740 | 1920 | 10013 => "EACCES",
        995 | 10004 => "ECANCELED",
        998 | 10014 => "EFAULT",
        1113 => "ECHARSET",
        1921 => "ELOOP",
        1225 | 10061 => "ECONNREFUSED",
        1227 | 10048 => "EADDRINUSE",
        1231 | 10051 => "ENETUNREACH",
        1232 | 10065 => "EHOSTUNREACH",
        1236 | 10053 => "ECONNABORTED",
        2250 | 10057 => "ENOTCONN",
        10037 => "EALREADY",
        10038 => "ENOTSOCK",
        10040 => "EMSGSIZE",
        10043 => "EPROTONOSUPPORT",
        10044 => "ESOCKTNOSUPPORT",
        10047 => "EAFNOSUPPORT",
        10049 => "EADDRNOTAVAIL",
        10055 => "ENOBUFS",
        10056 => "EISCONN",
        _ => return None,
    })
}

/// The OS error of a directory read, or opened for writing, when the server
/// finds it is one before any system call fails: EISDIR on POSIX, and on
/// Windows `ERROR_INVALID_FUNCTION`, what ReadFile of a directory fails with
/// (EISDIR by its name).
#[cfg(unix)]
const EISDIR: Option<i32> = Some(libc::EISDIR);
#[cfg(windows)]
const EISDIR: Option<i32> = Some(1);
#[cfg(not(any(unix, windows)))]
const EISDIR: Option<i32> = None;

/// Attach the OS error a check made without a system call stands for (a
/// directory read or opened for writing is EISDIR on POSIX).
fn synthetic_os(error: Error, code: Option<i32>, operation: &'static str) -> Error {
    match code {
        Some(code) => error.with_os(os_error(code, operation)),
        None => error,
    }
}

fn canonical_root(path: PathBuf) -> Result<PathBuf, Error> {
    let metadata = fs::symlink_metadata(&path).map_err(os_io("lstat"))?;
    if metadata.file_type().is_symlink() {
        let parent = path
            .parent()
            .ok_or(Error::Invalid("FS symlink root has no parent"))?;
        let name = path
            .file_name()
            .ok_or(Error::Invalid("FS symlink root has no name"))?;
        return Ok(fs::canonicalize(parent)
            .map_err(os_io("realpath"))?
            .join(name));
    }
    fs::canonicalize(path).map_err(os_io("realpath"))
}

#[cfg(unix)]
fn platform_path(bytes: &[u8]) -> Result<PathBuf, Error> {
    use std::os::unix::ffi::OsStringExt;
    if bytes.is_empty() || bytes.contains(&0) {
        return Err(Error::Invalid("invalid FS platform path"));
    }
    Ok(PathBuf::from(OsString::from_vec(bytes.to_vec())))
}

#[cfg(windows)]
fn platform_path(bytes: &[u8]) -> Result<PathBuf, Error> {
    let path = std::str::from_utf8(bytes).map_err(|_| Error::Invalid("invalid UTF-8 FS path"))?;
    if path.is_empty() || path.contains('\0') {
        return Err(Error::Invalid("invalid FS platform path"));
    }
    Ok(PathBuf::from(path))
}

#[cfg(all(not(unix), not(windows)))]
fn platform_path(bytes: &[u8]) -> Result<PathBuf, Error> {
    let path = std::str::from_utf8(bytes).map_err(|_| Error::Invalid("invalid UTF-8 FS path"))?;
    Ok(PathBuf::from(path))
}

#[cfg(unix)]
fn component_os(bytes: &[u8]) -> OsString {
    use std::os::unix::ffi::OsStringExt;
    OsString::from_vec(bytes.to_vec())
}

#[cfg(windows)]
fn component_os(bytes: &[u8]) -> OsString {
    String::from_utf8_lossy(bytes).into_owned().into()
}

#[cfg(all(not(unix), not(windows)))]
fn component_os(bytes: &[u8]) -> OsString {
    String::from_utf8_lossy(bytes).into_owned().into()
}

#[cfg(unix)]
fn component_bytes(value: &OsStr) -> Vec<u8> {
    use std::os::unix::ffi::OsStrExt;
    value.as_bytes().to_vec()
}

#[cfg(windows)]
fn component_bytes(value: &OsStr) -> Vec<u8> {
    value.to_string_lossy().as_bytes().to_vec()
}

#[cfg(all(not(unix), not(windows)))]
fn component_bytes(value: &OsStr) -> Vec<u8> {
    value.to_string_lossy().as_bytes().to_vec()
}

fn os_path_bytes(path: &OsPath) -> Vec<u8> {
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStrExt;
        path.as_os_str().as_bytes().to_vec()
    }
    #[cfg(not(unix))]
    path.to_string_lossy().as_bytes().to_vec()
}

const fn path_model() -> u8 {
    #[cfg(windows)]
    {
        schema::fs::PATH_WINDOWS_UTF8 as u8
    }
    #[cfg(not(windows))]
    {
        schema::fs::PATH_POSIX_BYTES as u8
    }
}

const fn case_behavior() -> u8 {
    #[cfg(windows)]
    {
        schema::fs::CASE_PRESERVING_INSENSITIVE as u8
    }
    #[cfg(not(windows))]
    {
        schema::fs::CASE_SENSITIVE as u8
    }
}

fn append_wire_path(path: &mut PathBuf, relative: &wire::Path) -> Result<(), Error> {
    for component in &relative.components {
        #[cfg(windows)]
        {
            let name = std::str::from_utf8(component)
                .map_err(|_| Error::Invalid("invalid UTF-8 FS path component"))?;
            if let Some(problem) = windows_name_problem(name) {
                return Err(Error::Invalid(problem));
            }
        }
        let value = component_os(component);
        let mut parts = OsPath::new(&value).components();
        match (parts.next(), parts.next()) {
            (Some(Component::Normal(part)), None) if part == value.as_os_str() => path.push(part),
            _ => return Err(Error::Invalid("invalid FS path component")),
        }
    }
    Ok(())
}

/// Why Windows programs could not use `name` as a file name, if they could not. Every path the
/// server touches is verbatim (`\\?\C:\…`), which would create names that the Win32 path rules
/// (Explorer, cmd, Git, Node) turn into something else: `nul` or `com1.txt` into a device,
/// `a.` or `a ` into `a`, `a:b` into a stream of `a`. Such components are refused rather
/// than creating files nothing else can open or delete.
#[cfg_attr(not(windows), allow(dead_code))]
fn windows_name_problem(name: &str) -> Option<&'static str> {
    if name.ends_with(['.', ' ']) {
        return Some("a name Windows can't keep: it ends with a dot or a space");
    }
    if name
        .chars()
        .any(|c| c < ' ' || matches!(c, '<' | '>' | ':' | '"' | '|' | '?' | '*'))
    {
        return Some("a character Windows doesn't allow in a name");
    }
    // A device name stays one with an extension, and with spaces before it.
    let stem = name
        .split('.')
        .next()
        .unwrap_or(name)
        .trim_end_matches(' ')
        .to_ascii_uppercase();
    let device = matches!(
        stem.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) || ["COM", "LPT"].iter().any(|prefix| {
        stem.strip_prefix(prefix).is_some_and(|number| {
            matches!(
                number,
                "0" | "1"
                    | "2"
                    | "3"
                    | "4"
                    | "5"
                    | "6"
                    | "7"
                    | "8"
                    | "9"
                    | "\u{b9}"
                    | "\u{b2}"
                    | "\u{b3}"
            )
        })
    });
    device.then_some("a name Windows reserves for a device")
}

fn relative_path(root: &Root, absolute: &OsPath) -> Result<wire::Path, Error> {
    let relative = if root.single_file {
        if absolute != root.path {
            return Err(Error::Invalid("path is outside single-file FS root"));
        }
        OsPath::new("")
    } else {
        absolute
            .strip_prefix(&root.path)
            .map_err(|_| Error::Invalid("path is outside FS root"))?
    };
    let mut components = Vec::new();
    for component in relative.components() {
        match component {
            Component::Normal(value) => components.push(component_bytes(value)),
            _ => return Err(Error::Invalid("invalid relative FS path")),
        }
    }
    Ok(wire::Path { components })
}

fn joined_path(root: &Root, relative: &wire::Path) -> Result<PathBuf, Error> {
    if root.single_file {
        if relative.components.is_empty() {
            return Ok(root.path.clone());
        }
        return Err(Error::Invalid(
            "single-file root only accepts the empty path",
        ));
    }
    let mut path = root.path.clone();
    append_wire_path(&mut path, relative)?;
    Ok(path)
}

/// Confine an existing target, following the final symlink only when asked.
/// OS errors carry `operation`: the operation the request performs, which
/// is what an OS error resolving its path means to the caller.
fn confined_existing(
    root: &Root,
    relative: &wire::Path,
    follow_final: bool,
    operation: &'static str,
) -> Result<PathBuf, Error> {
    let target = joined_path(root, relative)?;
    if target == root.path {
        return Ok(target);
    }
    let parent = target
        .parent()
        .ok_or(Error::Invalid("FS target has no parent"))?;
    let parent = fs::canonicalize(parent).map_err(os_io(operation))?;
    if !parent.starts_with(&root.path) {
        return Err(Error::Permission);
    }
    let metadata = fs::symlink_metadata(&target).map_err(os_io(operation))?;
    if follow_final && metadata.file_type().is_symlink() {
        let canonical = fs::canonicalize(&target).map_err(os_io(operation))?;
        if !canonical.starts_with(&root.path) {
            return Err(Error::Permission);
        }
        return Ok(canonical);
    }
    Ok(target)
}

fn unix_ns(time: SystemTime) -> i64 {
    match time.duration_since(UNIX_EPOCH) {
        Ok(duration) => i64::try_from(duration.as_nanos()).unwrap_or(i64::MAX),
        Err(error) => -i64::try_from(error.duration().as_nanos()).unwrap_or(i64::MAX),
    }
}

fn metadata_time(metadata: &fs::Metadata) -> i64 {
    metadata.modified().map(unix_ns).unwrap_or(0)
}

#[cfg(unix)]
fn metadata_mode(metadata: &fs::Metadata) -> u32 {
    use std::os::unix::fs::PermissionsExt;
    metadata.permissions().mode()
}

#[cfg(not(unix))]
fn metadata_mode(_metadata: &fs::Metadata) -> u32 {
    0
}

fn fetch_content(
    root: &Root,
    path: &wire::Path,
    expected_hash: Option<[u8; 32]>,
) -> Result<FileContent, Error> {
    // Follow the final link. A caller asking for a path's content
    // means the file, not the sixty bytes of text that say where the
    // file is — and the mirror already reports a symlink as a symlink,
    // with its target, so nothing needs this to answer that question.
    // A target outside the root is still refused, as everywhere else.
    // OS errors resolving the path carry "open", as open(2) of it would.
    let absolute = confined_existing(root, path, true, "open")?;
    let (bytes, modified_unix_ns) = read_content_bounded(&absolute, MAX_FETCH_BYTES, true)?;
    let content_hash = *blake3::hash(&bytes).as_bytes();
    if expected_hash.is_some_and(|expected| expected != content_hash) {
        return Err(conflict_for(root, path));
    }
    Ok(FileContent {
        bytes,
        content_hash,
        modified_unix_ns,
    })
}

fn read_link_bytes(path: &OsPath) -> Result<Vec<u8>, Error> {
    let target = fs::read_link(path).map_err(os_io("readlink"))?;
    Ok(os_path_bytes(&target))
}

fn read_content_bounded(
    path: &OsPath,
    maximum: u64,
    follow_final: bool,
) -> Result<(Vec<u8>, i64), Error> {
    let metadata = if follow_final {
        fs::metadata(path)
    } else {
        fs::symlink_metadata(path)
    }
    .map_err(os_io("open"))?;
    if metadata.file_type().is_symlink() && !follow_final {
        let bytes = read_link_bytes(path)?;
        if bytes.len() as u64 > maximum {
            return Err(Error::TooLarge);
        }
        return Ok((bytes, metadata_time(&metadata)));
    }
    if !metadata.is_file() {
        let error = Error::Invalid("FS content target is not a file");
        return Err(if metadata.is_dir() {
            synthetic_os(error, EISDIR, "read")
        } else {
            error
        });
    }
    if metadata.len() > maximum {
        return Err(Error::TooLarge);
    }
    let file = File::open(path).map_err(os_io("open"))?;
    let mut bytes = Vec::with_capacity(usize::try_from(metadata.len()).unwrap_or(0));
    file.take(maximum.saturating_add(1))
        .read_to_end(&mut bytes)
        .map_err(os_io("read"))?;
    if bytes.len() as u64 > maximum {
        return Err(Error::TooLarge);
    }
    Ok((bytes, metadata_time(&metadata)))
}

fn hash_file(path: &OsPath) -> Result<[u8; 32], Error> {
    let mut file = File::open(path).map_err(os_io("open"))?;
    let mut hasher = blake3::Hasher::new();
    let mut buffer = [0u8; 64 * 1024];
    loop {
        let read = file.read(&mut buffer).map_err(os_io("read"))?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(*hasher.finalize().as_bytes())
}

fn entry_signature(entry: &wire::EntryRecord) -> [u8; 32] {
    let mut hasher = blake3::Hasher::new();
    hasher.update(&(entry.path.components.len() as u64).to_le_bytes());
    for component in &entry.path.components {
        hasher.update(&(component.len() as u64).to_le_bytes());
        hasher.update(component);
    }
    hasher.update(&[entry.flags]);
    hasher.update(&entry.mode.to_le_bytes());
    hasher.update(&entry.modified_unix_ns.to_le_bytes());
    match &entry.body {
        wire::EntryBody::File {
            byte_len,
            content_hash,
            ..
        } => {
            hasher.update(&[schema::fs::ENTRY_FILE as u8]);
            hasher.update(&byte_len.to_le_bytes());
            hasher.update(content_hash);
        }
        wire::EntryBody::Directory => {
            hasher.update(&[schema::fs::ENTRY_DIRECTORY as u8]);
        }
        wire::EntryBody::Symlink {
            content_hash,
            target,
        } => {
            hasher.update(&[schema::fs::ENTRY_SYMLINK as u8]);
            hasher.update(content_hash);
            hasher.update(&(target.len() as u64).to_le_bytes());
            hasher.update(target);
        }
    }
    *hasher.finalize().as_bytes()
}

fn observe_entry(root: &Root, mut entry: wire::EntryRecord) -> wire::EntryRecord {
    entry.entry_revision = 1;
    let signature = entry_signature(&entry);
    let mut entries = root.entries.lock().unwrap();
    let revision = match entries.get(&entry.path) {
        Some(previous) if previous.signature == signature => previous.revision,
        _ => root
            .revision
            .fetch_add(1, Ordering::AcqRel)
            .saturating_add(1)
            .max(1),
    };
    entry.entry_revision = revision;
    entries.insert(
        entry.path.clone(),
        EntryVersion {
            signature,
            revision,
        },
    );
    entry
}

fn observe_remove(root: &Root, path: &wire::Path) -> u64 {
    let mut entries = root.entries.lock().unwrap();
    let previous = entries.remove(path).map(|entry| entry.revision);
    previous.unwrap_or_else(|| {
        root.revision
            .fetch_add(1, Ordering::AcqRel)
            .saturating_add(1)
            .max(1)
    })
}

/// EXECUTABLE, READ_ONLY and HIDDEN, from the metadata and the name.
fn entry_flags(path: &wire::Path, metadata: &fs::Metadata) -> u8 {
    let mut flags = 0u8;
    if metadata_mode(metadata) & 0o111 != 0 {
        flags |= schema::fs::ENTRY_EXECUTABLE as u8;
    }
    if metadata.permissions().readonly() {
        flags |= schema::fs::ENTRY_READ_ONLY as u8;
    }
    if path
        .components
        .last()
        .is_some_and(|component| component.first() == Some(&b'.'))
    {
        flags |= schema::fs::ENTRY_HIDDEN as u8;
    }
    flags
}

fn stat_entry(
    root: &Root,
    path: &wire::Path,
    inline_max: usize,
    include_content: bool,
) -> Result<wire::EntryRecord, Error> {
    let absolute = confined_existing(root, path, false, "lstat")?;
    let metadata = fs::symlink_metadata(&absolute).map_err(os_io("lstat"))?;
    let file_type = metadata.file_type();
    let mut flags = entry_flags(path, &metadata);
    let mode = metadata_mode(&metadata);
    let body = if file_type.is_file() {
        let byte_len = metadata.len();
        let content_hash = hash_file(&absolute)?;
        let inline_content = if include_content && byte_len <= inline_max as u64 {
            Some(read_content_bounded(&absolute, inline_max as u64, false)?.0)
        } else {
            None
        };
        wire::EntryBody::File {
            byte_len,
            content_hash,
            inline_content,
        }
    } else if file_type.is_dir() {
        wire::EntryBody::Directory
    } else if file_type.is_symlink() {
        let target = read_link_bytes(&absolute)?;
        if fs::metadata(&absolute).is_ok_and(|metadata| metadata.is_dir()) {
            flags |= schema::fs::ENTRY_SYMLINK_DIRECTORY as u8;
        }
        wire::EntryBody::Symlink {
            content_hash: *blake3::hash(&target).as_bytes(),
            target,
        }
    } else {
        return Err(Error::Unsupported);
    };
    Ok(observe_entry(
        root,
        wire::EntryRecord {
            path: path.clone(),
            entry_revision: 1,
            flags,
            mode,
            modified_unix_ns: metadata_time(&metadata),
            body,
            extensions: Extensions::default(),
        },
    ))
}

fn translate_watch_event(
    root: &Root,
    event: sync::WatchEvent,
    inline_max: usize,
    include_content: bool,
) -> Result<WatchUpdate, Error> {
    let sync::WatchEvent::Update(update) = event else {
        let sync::WatchEvent::Closed(reason) = event else {
            unreachable!()
        };
        return Err(match reason {
            sync::CloseReason::RootGone => Error::NotFound,
            sync::CloseReason::PermissionLost => Error::Permission,
            sync::CloseReason::ResourceExhausted => Error::ResourceExhausted,
            sync::CloseReason::BackendFailed => Error::Unavailable,
            sync::CloseReason::ProtocolViolation => Error::Internal,
        });
    };
    let update_id = update.update_id;
    if update_id == 0 {
        return Err(Error::Internal);
    }
    let mut mutations = Vec::new();
    for record in update.records {
        match record {
            sync::WatchRecord::Upsert { path } => {
                let path = watch_path(&path)?;
                match stat_entry(root, &path, inline_max, include_content) {
                    Ok(mut entry) => {
                        if let Some(operation_id) =
                            root.operation_echoes.lock().unwrap().remove(&path)
                            && let Ok(extension) = wire::operation_id_extension(operation_id)
                        {
                            entry.extensions = Extensions(vec![extension]);
                        }
                        mutations.push(wire::StateMutation::Complete(entry));
                    }
                    Err(error) if *error.kind() == Error::NotFound => {
                        let operation_id = root.operation_echoes.lock().unwrap().remove(&path);
                        mutations.push(wire::StateMutation::Remove(wire::RemoveRecord {
                            path: path.clone(),
                            removed_revision: observe_remove(root, &path),
                            operation_id,
                        }));
                    }
                    Err(Error::Unsupported) => {}
                    Err(error) => return Err(error),
                }
            }
            sync::WatchRecord::Delete { path } => {
                let path = watch_path(&path)?;
                let operation_id = root.operation_echoes.lock().unwrap().remove(&path);
                mutations.push(wire::StateMutation::Remove(wire::RemoveRecord {
                    removed_revision: observe_remove(root, &path),
                    path,
                    operation_id,
                }));
            }
            sync::WatchRecord::Move { from, to } => {
                let from = watch_path(&from)?;
                let to = watch_path(&to)?;
                let operation_id = {
                    let mut echoes = root.operation_echoes.lock().unwrap();
                    echoes.remove(&to).or_else(|| echoes.remove(&from))
                };
                root.revision.fetch_add(1, Ordering::AcqRel);
                {
                    let mut entries = root.entries.lock().unwrap();
                    if let Some(version) = entries.remove(&from) {
                        entries.insert(to.clone(), version);
                    }
                }
                mutations.push(wire::StateMutation::Move(wire::MoveRecord {
                    from,
                    to,
                    operation_id,
                }));
            }
        }
    }
    Ok(WatchUpdate {
        update_id,
        reset: update.reset,
        snapshot_end: update.snapshot_end,
        mutations,
    })
}

#[cfg(unix)]
fn watch_component(component: &str) -> Result<Vec<u8>, Error> {
    sync::unescape_to_bytes(component).ok_or(Error::Internal)
}

#[cfg(windows)]
fn watch_component(component: &str) -> Result<Vec<u8>, Error> {
    let wide = sync::unescape_to_wide(component).ok_or(Error::Internal)?;
    String::from_utf16(&wide)
        .map(|value| value.into_bytes())
        .map_err(|_| Error::Internal)
}

#[cfg(all(not(unix), not(windows)))]
fn watch_component(component: &str) -> Result<Vec<u8>, Error> {
    sync::unescape_to_bytes(component).ok_or(Error::Internal)
}

fn watch_path(path: &str) -> Result<wire::Path, Error> {
    if path.is_empty() {
        return Ok(wire::Path::default());
    }
    let components = path
        .split('/')
        .map(watch_component)
        .collect::<Result<Vec<_>, _>>()?;
    if components.iter().any(|component| component.is_empty()) {
        return Err(Error::Internal);
    }
    Ok(wire::Path { components })
}

fn sync_open_error(error: sync::OpenError) -> Error {
    match error.kind {
        sync::OpenErrorKind::NotFound => Error::NotFound,
        sync::OpenErrorKind::Permission => Error::Permission,
        sync::OpenErrorKind::ResourceExhausted => Error::ResourceExhausted,
        sync::OpenErrorKind::Invalid => Error::Invalid("invalid FS watch root"),
        sync::OpenErrorKind::Io => Error::Io(error.detail),
    }
}

fn status_for(error: &Error) -> u16 {
    match error.kind() {
        Error::NotFound => schema::core::status::NOT_FOUND,
        Error::Permission => schema::core::status::IO,
        Error::Conflict(_) | Error::PreconditionFailed => schema::core::status::CONFLICT,
        Error::ResourceExhausted | Error::TooLarge => schema::core::status::RESOURCE_EXHAUSTED,
        Error::Unsupported => schema::core::status::UNSUPPORTED,
        Error::Invalid(_) => schema::core::status::INVALID,
        Error::Unavailable | Error::Closed => schema::core::status::UNAVAILABLE,
        Error::Io(_) | Error::Internal => schema::core::status::INTERNAL,
        Error::Os(failure) => status_for(&failure.error),
    }
}

fn read_questions(root: &Root, questions: &[wire::ReadQuestion]) -> Result<QueryData, Error> {
    let mut records = Vec::with_capacity(questions.len());
    let mut bytes_used = 0usize;
    for (index, question) in questions.iter().enumerate() {
        let answer = read_question(root, question);
        let record = match answer {
            Ok(content) => wire::QueryReadRecord {
                question_index: u16::try_from(index).map_err(|_| Error::TooLarge)?,
                status: schema::core::status::OK,
                path: Some(question.path.clone()),
                content,
            },
            Err(error) => wire::QueryReadRecord {
                question_index: u16::try_from(index).map_err(|_| Error::TooLarge)?,
                status: status_for(&error),
                path: None,
                // Only the opt-in kinds answer failures with their OS error:
                // older clients require empty content on every failure.
                content: match error.os_error() {
                    Some(os) if question.answers_os_errors() => {
                        os.encode().map_err(|_| Error::Internal)?
                    }
                    _ => Vec::new(),
                },
            },
        };
        let record = wire::QueryRecord::Read(record);
        let cost = query_record_size(&record)?;
        if bytes_used.saturating_add(cost) > wire::MAX_QUERY_BYTES {
            return Err(Error::TooLarge);
        }
        bytes_used += cost;
        records.push(record);
    }
    Ok(QueryData {
        records,
        next_cursor: Vec::new(),
        total_hint: questions.len() as u64,
        truncated: false,
    })
}

fn read_question(root: &Root, question: &wire::ReadQuestion) -> Result<Vec<u8>, Error> {
    let no_follow = question.flags & schema::fs::READ_NO_FOLLOW as u16 != 0;
    match question.kind {
        kind if kind == schema::fs::READ_STAT as u16 => stat_entry(root, &question.path, 0, false)?
            .encode()
            .map_err(|_| Error::Internal),
        kind if kind == schema::fs::READ_HASH as u16 => {
            let absolute = confined_existing(root, &question.path, !no_follow, "open")?;
            let metadata = fs::symlink_metadata(&absolute).map_err(os_io("lstat"))?;
            let hash = if metadata.file_type().is_symlink() && no_follow {
                *blake3::hash(&read_link_bytes(&absolute)?).as_bytes()
            } else {
                hash_file(&absolute)?
            };
            Ok(hash.to_vec())
        }
        kind if kind == schema::fs::READ_LINK_TARGET as u16 => {
            let absolute = confined_existing(root, &question.path, false, "readlink")?;
            read_link_bytes(&absolute)
        }
        kind if kind == schema::fs::READ_CONTENT as u16 => {
            let absolute = confined_existing(root, &question.path, !no_follow, "open")?;
            read_content_bounded(&absolute, wire::MAX_QUERY_BYTES as u64, !no_follow)
                .map(|value| value.0)
        }
        kind if kind == schema::fs::READ_LIST as u16 && !no_follow => {
            list_directory(root, &question.path)
        }
        kind if kind == schema::fs::READ_REALPATH as u16 && !no_follow => {
            real_path(root, &question.path)
        }
        kind if kind == schema::fs::READ_STAT_ONLY as u16 => {
            stat_only(root, &question.path, !no_follow)
        }
        _ => Err(Error::Invalid("unknown FS READ question")),
    }
}

fn entry_kind(file_type: fs::FileType) -> u8 {
    if file_type.is_symlink() {
        schema::fs::ENTRY_SYMLINK as u8
    } else if file_type.is_dir() {
        schema::fs::ENTRY_DIRECTORY as u8
    } else if file_type.is_file() {
        schema::fs::ENTRY_FILE as u8
    } else {
        schema::fs::ENTRY_OTHER as u8
    }
}

/// `READ_LIST`: one directory level, following a final symlink to the
/// directory like readdir(3), each kind from the entry itself (Node Dirent).
fn list_directory(root: &Root, path: &wire::Path) -> Result<Vec<u8>, Error> {
    let directory = confined_existing(root, path, true, "readdir")?;
    let mut entries = Vec::new();
    let mut bytes = 0usize;
    for entry in fs::read_dir(&directory).map_err(os_io("readdir"))? {
        let entry = entry.map_err(os_io("readdir"))?;
        // d_type, or lstat when the filesystem does not report it. An entry
        // removed since readdir returned it is skipped, as a later readdir
        // would not return it.
        let kind = match entry.file_type() {
            Ok(file_type) => entry_kind(file_type),
            Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
            Err(error) => return Err(os_io("lstat")(error)),
        };
        let entry = wire::ListEntry {
            kind,
            name: component_bytes(&entry.file_name()),
        };
        bytes = bytes.saturating_add(entry.encoded_len());
        if bytes > wire::MAX_QUERY_BYTES {
            return Err(Error::TooLarge);
        }
        entries.push(entry);
    }
    wire::ListEntry::encode_list(&entries).map_err(|_| Error::Internal)
}

/// `READ_REALPATH`: the canonical platform path, every symlink resolved,
/// confined like every other path.
fn real_path(root: &Root, path: &wire::Path) -> Result<Vec<u8>, Error> {
    let resolved = confined_existing(root, path, true, "realpath")?;
    let canonical = fs::canonicalize(&resolved).map_err(os_io("realpath"))?;
    if !root.single_file && !canonical.starts_with(&root.path) {
        return Err(Error::Permission);
    }
    Ok(os_path_bytes(&canonical))
}

/// `READ_STAT_ONLY`: metadata without reading or hashing content.
fn stat_only(root: &Root, path: &wire::Path, follow: bool) -> Result<Vec<u8>, Error> {
    let operation = if follow { "stat" } else { "lstat" };
    let absolute = confined_existing(root, path, follow, operation)?;
    let metadata = if follow {
        fs::metadata(&absolute)
    } else {
        fs::symlink_metadata(&absolute)
    }
    .map_err(os_io(operation))?;
    wire::StatOnly {
        kind: entry_kind(metadata.file_type()),
        mode: metadata_mode(&metadata),
        size: metadata.len(),
        modified_unix_ns: metadata_time(&metadata),
    }
    .encode()
    .map_err(|_| Error::Internal)
}

fn decode_cursor(cursor: &[u8]) -> Result<usize, Error> {
    match cursor {
        [] => Ok(0),
        bytes if bytes.len() == 8 => usize::try_from(u64::from_le_bytes(bytes.try_into().unwrap()))
            .map_err(|_| Error::Invalid("FS query cursor overflow")),
        _ => Err(Error::Invalid("malformed FS query cursor")),
    }
}

fn encode_cursor(index: usize, total: usize) -> Vec<u8> {
    if index >= total {
        Vec::new()
    } else {
        (index as u64).to_le_bytes().to_vec()
    }
}

fn enumerate_paths(
    root: &Root,
    include_ignored: bool,
) -> Result<Vec<(wire::Path, bool, bool)>, Error> {
    if root.single_file {
        return Ok(vec![(wire::Path::default(), false, false)]);
    }
    let visible = if include_ignored {
        let mut builder = WalkBuilder::new(&root.path);
        builder
            .hidden(false)
            .follow_links(false)
            .require_git(false)
            .filter_entry(not_git_dir);
        let mut visible = BTreeSet::new();
        for entry in builder.build() {
            let entry = entry.map_err(|error| Error::Io(error.to_string()))?;
            if entry.path() != root.path {
                visible.insert(relative_path(root, entry.path())?);
            }
        }
        Some(visible)
    } else {
        None
    };

    let mut builder = WalkBuilder::new(&root.path);
    builder.hidden(false).follow_links(false).require_git(false);
    if include_ignored {
        builder
            .ignore(false)
            .git_ignore(false)
            .git_global(false)
            .git_exclude(false);
    } else {
        builder.filter_entry(not_git_dir);
    }
    let mut paths = Vec::new();
    for entry in builder.build() {
        let entry = entry.map_err(|error| Error::Io(error.to_string()))?;
        if entry.path() == root.path {
            continue;
        }
        let relative = relative_path(root, entry.path())?;
        let is_dir = entry.file_type().is_some_and(|kind| kind.is_dir());
        let ignored = visible
            .as_ref()
            .is_some_and(|visible| !visible.contains(&relative));
        paths.push((relative, is_dir, ignored));
        if paths.len() > wire::Limits::HARD.max_query_records as usize * 16 {
            return Err(Error::ResourceExhausted);
        }
    }
    paths.sort_by(|left, right| left.0.cmp(&right.0));
    Ok(paths)
}

/// Dotfiles stay visible; `.git` is pruned like an ignored directory
/// (docs/design/fs-grep.md). With ignored paths included it is walked and
/// marked ignored.
fn not_git_dir(entry: &ignore::DirEntry) -> bool {
    entry.depth() == 0 || entry.file_name() != ".git"
}

fn path_flat(path: &wire::Path) -> Vec<u8> {
    let mut bytes = Vec::new();
    for (index, component) in path.components.iter().enumerate() {
        if index != 0 {
            bytes.push(b'/');
        }
        bytes.extend_from_slice(component);
    }
    bytes
}

fn ascii_fold(bytes: &[u8]) -> Vec<u8> {
    bytes.iter().map(u8::to_ascii_lowercase).collect()
}

fn fuzzy_score(path: &[u8], query: &[u8], prefix: bool) -> Option<(usize, usize)> {
    if prefix {
        return path.starts_with(query).then_some((0, path.len()));
    }
    let mut at = 0usize;
    let mut first = None;
    for wanted in query {
        let offset = path[at..].iter().position(|byte| byte == wanted)?;
        at += offset;
        first.get_or_insert(at);
        at += 1;
    }
    Some((at.saturating_sub(first.unwrap_or(0)), path.len()))
}

fn search_root(root: &Root, request: &wire::Search) -> Result<QueryData, Error> {
    let include_ignored = request.flags & schema::fs::SEARCH_INCLUDE_IGNORED as u16 != 0;
    let case_sensitive = request.flags & schema::fs::SEARCH_CASE_SENSITIVE as u16 != 0;
    let prefix = request.flags & schema::fs::SEARCH_PREFIX as u16 != 0;
    let query = if case_sensitive {
        request.query.clone()
    } else {
        ascii_fold(&request.query)
    };
    let mut candidates = enumerate_paths(root, include_ignored)?
        .into_iter()
        .filter_map(|(path, is_dir, ignored)| {
            let flat = path_flat(&path);
            let comparable = if case_sensitive {
                flat
            } else {
                ascii_fold(&flat)
            };
            fuzzy_score(&comparable, &query, prefix).map(|score| (score, path, is_dir, ignored))
        })
        .collect::<Vec<_>>();
    candidates.sort_by(|left, right| left.0.cmp(&right.0).then_with(|| left.1.cmp(&right.1)));
    page_paths(
        candidates
            .into_iter()
            .map(|(_, path, directory, ignored)| (path, directory, ignored))
            .collect(),
        decode_cursor(&request.cursor)?,
        request.max_results,
    )
}

fn index_root(root: &Root, request: &wire::Index) -> Result<QueryData, Error> {
    let include_files = request.flags & schema::fs::INDEX_INCLUDE_FILES as u16 != 0;
    let include_directories = request.flags & schema::fs::INDEX_INCLUDE_DIRECTORIES as u16 != 0;
    let include_ignored = request.flags & schema::fs::INDEX_INCLUDE_IGNORED as u16 != 0;
    let paths = enumerate_paths(root, include_ignored)?
        .into_iter()
        .filter(|(_, directory, _)| {
            (*directory && include_directories) || (!*directory && include_files)
        })
        .collect();
    page_paths(paths, decode_cursor(&request.cursor)?, request.max_results)
}

fn page_paths(
    paths: Vec<(wire::Path, bool, bool)>,
    start: usize,
    requested: u16,
) -> Result<QueryData, Error> {
    let total = paths.len();
    let maximum = if requested == 0 {
        DEFAULT_QUERY_RESULTS
    } else {
        requested as usize
    }
    .min(wire::MAX_QUERY_RECORDS);
    let start = start.min(total);
    let mut records = Vec::new();
    let mut bytes_used = 0usize;
    for (path, directory, ignored) in paths.iter().skip(start).take(maximum) {
        let mut flags = 0u16;
        if *directory {
            flags |= schema::fs::QUERY_PATH_DIRECTORY as u16;
        }
        if *ignored {
            flags |= schema::fs::QUERY_PATH_IGNORED as u16;
        }
        let record = wire::QueryRecord::Path(wire::QueryPathRecord {
            path: path.clone(),
            flags,
        });
        let cost = query_record_size(&record)?;
        if bytes_used.saturating_add(cost) > wire::MAX_QUERY_BYTES {
            if records.is_empty() {
                return Err(Error::TooLarge);
            }
            break;
        }
        bytes_used += cost;
        records.push(record);
    }
    let end = start.saturating_add(records.len());
    Ok(QueryData {
        records,
        next_cursor: encode_cursor(end, total),
        total_hint: total as u64,
        truncated: end < total,
    })
}

fn query_record_size(record: &wire::QueryRecord) -> Result<usize, Error> {
    // A transferred page carries one 12-byte QueryRecordBatch envelope
    // per typed record. Receivers bound the entire stream to MAX_QUERY_BYTES.
    record
        .to_typed_record()
        .map(|record| record.body.len() + 8 + 12)
        .map_err(|_| Error::Internal)
}

fn build_grep_regex(request: &wire::Grep) -> Result<Regex, Error> {
    let pattern = if request.flags & schema::fs::GREP_REGEX as u16 != 0 {
        std::str::from_utf8(&request.query)
            .map_err(|_| Error::Invalid("FS GREP regex is not UTF-8"))?
            .to_owned()
    } else {
        regex::escape(
            std::str::from_utf8(&request.query)
                .map_err(|_| Error::Invalid("FS GREP query is not UTF-8"))?,
        )
    };
    let pattern = if request.flags & schema::fs::GREP_WORD as u16 != 0 {
        format!(r"(?-u:\b(?:{pattern})\b)")
    } else {
        pattern
    };
    RegexBuilder::new(&pattern)
        .case_insensitive(request.flags & schema::fs::GREP_CASE_SENSITIVE as u16 == 0)
        .build()
        .map_err(|_| Error::Invalid("invalid FS GREP regular expression"))
}

fn grep_root(root: &Root, request: &wire::Grep) -> Result<QueryData, Error> {
    let regex = build_grep_regex(request)?;
    let include_ignored = request.flags & schema::fs::GREP_INCLUDE_IGNORED as u16 != 0;
    let paths = enumerate_paths(root, include_ignored)?;
    let (start_path, start_match) = decode_grep_cursor(&request.cursor)?;
    let start_path = start_path.min(paths.len());
    let max_results = if request.max_results == 0 {
        DEFAULT_QUERY_RESULTS
    } else {
        request.max_results as usize
    }
    .min(wire::MAX_QUERY_RECORDS);
    if max_results < 2 {
        return Err(Error::Invalid(
            "FS GREP max_results cannot hold a file and match record",
        ));
    }
    // Zero caps nothing: the page budget bounds each page and the cursor
    // resumes inside a file, so no match is silently dropped.
    let max_per_file = if request.max_per_file == 0 {
        usize::MAX
    } else {
        request.max_per_file as usize
    };
    let mut records = Vec::new();
    let mut bytes_used = 0usize;
    let mut next = None;
    for (path_index, (path, directory, ignored)) in paths.iter().enumerate().skip(start_path) {
        if *directory {
            continue;
        }
        let absolute = joined_path(root, path)?;
        let metadata = match fs::metadata(&absolute) {
            Ok(metadata)
                if metadata.is_file() && metadata.len() <= wire::MAX_QUERY_BYTES as u64 =>
            {
                metadata
            }
            _ => continue,
        };
        let _ = metadata;
        let bytes = match fs::read(&absolute) {
            Ok(bytes) => bytes,
            Err(_) => continue,
        };
        let Ok(text) = std::str::from_utf8(&bytes) else {
            continue;
        };
        let resume_match = if path_index == start_path {
            start_match
        } else {
            0
        };
        let mut matches = regex
            .find_iter(text.as_bytes())
            .take(max_per_file)
            .skip(resume_match)
            .peekable();
        if matches.peek().is_none() {
            continue;
        }
        if records.len().saturating_add(2) > max_results {
            next = Some((path_index, resume_match));
            break;
        }
        let file_index = records
            .iter()
            .filter(|record| matches!(record, wire::QueryRecord::GrepFile(_)))
            .count() as u32;
        let mut file_record = wire::QueryRecord::GrepFile(wire::QueryGrepFileRecord {
            file_index,
            match_count: 0,
            flags: if *ignored {
                schema::fs::QUERY_GREP_FILE_IGNORED as u16
            } else {
                0
            },
            path: path.clone(),
        });
        let file_cost = query_record_size(&file_record)?;
        let mut included = Vec::new();
        let mut included_cost = 0usize;
        // Matches arrive in order, so one forward pass over the file places
        // them all; records are built only while the page has room.
        let mut lines = LineCursor::new(text);
        while let Some(found) = matches.peek() {
            if records
                .len()
                .saturating_add(1)
                .saturating_add(included.len())
                >= max_results
            {
                break;
            }
            let (line, column) = lines.advance(found.start());
            let display = lines.current_line();
            let (end_line, end_column) = lines.advance(found.end());
            let record = wire::QueryRecord::GrepMatch(wire::QueryGrepMatchRecord {
                file_index,
                line,
                column,
                end_line,
                end_column,
                text: display,
            });
            let cost = query_record_size(&record)?;
            if bytes_used
                .saturating_add(file_cost)
                .saturating_add(included_cost)
                .saturating_add(cost)
                > wire::MAX_QUERY_BYTES
            {
                break;
            }
            included_cost += cost;
            included.push(record);
            matches.next();
        }
        if included.is_empty() {
            if records.is_empty() {
                return Err(Error::TooLarge);
            }
            next = Some((path_index, resume_match));
            break;
        }
        if let wire::QueryRecord::GrepFile(value) = &mut file_record {
            value.match_count = included.len() as u32;
        }
        bytes_used = bytes_used
            .saturating_add(file_cost)
            .saturating_add(included_cost);
        let consumed = included.len();
        records.push(file_record);
        records.extend(included);
        if matches.peek().is_some() {
            next = Some((path_index, resume_match.saturating_add(consumed)));
            break;
        }
    }
    let truncated = next.is_some();
    Ok(QueryData {
        records,
        next_cursor: next.map_or_else(Vec::new, |(path, found)| encode_grep_cursor(path, found)),
        total_hint: 0,
        truncated,
    })
}

fn decode_grep_cursor(cursor: &[u8]) -> Result<(usize, usize), Error> {
    match cursor {
        [] => Ok((0, 0)),
        bytes if bytes.len() == 8 => Ok((decode_cursor(bytes)?, 0)),
        bytes if bytes.len() == 16 => {
            let path = u64::from_le_bytes(bytes[..8].try_into().unwrap());
            let found = u64::from_le_bytes(bytes[8..].try_into().unwrap());
            Ok((
                usize::try_from(path)
                    .map_err(|_| Error::Invalid("FS GREP path cursor overflow"))?,
                usize::try_from(found)
                    .map_err(|_| Error::Invalid("FS GREP match cursor overflow"))?,
            ))
        }
        _ => Err(Error::Invalid("malformed FS GREP cursor")),
    }
}

fn encode_grep_cursor(path: usize, found: usize) -> Vec<u8> {
    let mut cursor = Vec::with_capacity(16);
    cursor.extend_from_slice(&(path as u64).to_le_bytes());
    cursor.extend_from_slice(&(found as u64).to_le_bytes());
    cursor
}

/// Line and column of increasing byte offsets in one text.
struct LineCursor<'a> {
    text: &'a str,
    offset: usize,
    line: usize,
    line_start: usize,
}

impl<'a> LineCursor<'a> {
    fn new(text: &'a str) -> Self {
        Self {
            text,
            offset: 0,
            line: 0,
            line_start: 0,
        }
    }

    /// Moves to `offset`, which must not be before the previous one.
    fn advance(&mut self, offset: usize) -> (u32, u32) {
        let offset = offset.min(self.text.len()).max(self.offset);
        let bytes = &self.text.as_bytes()[self.offset..offset];
        for newline in memchr::memchr_iter(b'\n', bytes) {
            self.line += 1;
            self.line_start = self.offset + newline + 1;
        }
        self.offset = offset;
        (
            u32::try_from(self.line).unwrap_or(u32::MAX),
            u32::try_from(offset - self.line_start).unwrap_or(u32::MAX),
        )
    }

    /// The current line as `str::lines` yields it.
    fn current_line(&self) -> String {
        let rest = &self.text[self.line_start..];
        let line = match memchr::memchr(b'\n', rest.as_bytes()) {
            Some(end) => rest[..end].strip_suffix('\r').unwrap_or(&rest[..end]),
            None => rest,
        };
        line_display(line)
    }
}

fn line_display(value: &str) -> String {
    let mut end = value.len().min(schema::fs::MAX_GREP_LINE_BYTES as usize);
    while !value.is_char_boundary(end) {
        end = end.saturating_sub(1);
    }
    value[..end].to_owned()
}

static MUTATION_LOCK: StdMutex<()> = StdMutex::new(());

fn request_fingerprint(value: &impl Encode) -> Result<[u8; 32], Error> {
    let bytes = value
        .encode()
        .map_err(|_| Error::Invalid("invalid FS request"))?;
    Ok(*blake3::hash(&bytes).as_bytes())
}

fn unique_temp_path(directory: &OsPath, prefix: &str) -> Result<PathBuf, Error> {
    for attempt in 0..32u64 {
        let mut random = [0u8; 8];
        getrandom::fill(&mut random).map_err(|_| Error::Internal)?;
        let suffix = u64::from_le_bytes(random) ^ attempt;
        let path = directory.join(format!(".{prefix}-{suffix:016x}.tmp"));
        if fs::symlink_metadata(&path).is_err() {
            return Ok(path);
        }
    }
    Err(Error::ResourceExhausted)
}

fn conflict_detail(root: &Root, path: &wire::Path) -> wire::ConflictDetail {
    let current = stat_entry(root, path, 0, false).ok();
    wire::ConflictDetail {
        path: path.clone(),
        current_present: current.is_some(),
        current_entry_revision: current.as_ref().map_or(0, |entry| entry.entry_revision),
        modified_unix_ns: current.as_ref().map_or(0, |entry| entry.modified_unix_ns),
        current_hash: current.as_ref().and_then(entry_hash),
    }
}

fn entry_hash(entry: &wire::EntryRecord) -> Option<[u8; 32]> {
    match entry.body {
        wire::EntryBody::File { content_hash, .. }
        | wire::EntryBody::Symlink { content_hash, .. } => Some(content_hash),
        wire::EntryBody::Directory => None,
    }
}

fn check_precondition(
    root: &Root,
    path: &wire::Path,
    precondition: &wire::Precondition,
) -> Result<(), Error> {
    match precondition {
        wire::Precondition::Any => Ok(()),
        wire::Precondition::Absent => {
            let target = joined_path(root, path)?;
            match fs::symlink_metadata(&target) {
                Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
                _ => Err(Error::Conflict(conflict_detail(root, path))),
            }
        }
        wire::Precondition::Revision(expected) => {
            let current = stat_entry(root, path, 0, false)
                .map_err(|_| Error::Conflict(conflict_detail(root, path)))?;
            if current.entry_revision == *expected {
                Ok(())
            } else {
                Err(Error::Conflict(conflict_detail(root, path)))
            }
        }
        wire::Precondition::Hash(expected) => {
            let current = stat_entry(root, path, 0, false)
                .map_err(|_| Error::Conflict(conflict_detail(root, path)))?;
            if entry_hash(&current).is_some_and(|hash| hash == *expected) {
                Ok(())
            } else {
                Err(Error::Conflict(conflict_detail(root, path)))
            }
        }
    }
}

/// Confine the target of a mutation. OS errors resolving its parent carry
/// `operation`, the operation the mutation performs.
fn mutation_target(
    root: &Root,
    path: &wire::Path,
    create_parents: bool,
    operation: &'static str,
) -> Result<PathBuf, Error> {
    let target = joined_path(root, path)?;
    if target == root.path && !root.single_file {
        return Err(Error::Invalid("cannot replace an FS directory root"));
    }
    let parent = target
        .parent()
        .ok_or(Error::Invalid("FS target has no parent"))?;
    if create_parents {
        create_parents_confined(root, parent)?;
    }
    let canonical_parent = fs::canonicalize(parent).map_err(os_io(operation))?;
    let allowed = if root.single_file {
        root.path
            .parent()
            .is_some_and(|value| canonical_parent == value)
    } else {
        canonical_parent.starts_with(&root.path)
    };
    if !allowed {
        return Err(Error::Permission);
    }
    Ok(target)
}

fn create_parents_confined(root: &Root, parent: &OsPath) -> Result<(), Error> {
    if root.single_file {
        return Ok(());
    }
    let relative = parent
        .strip_prefix(&root.path)
        .map_err(|_| Error::Permission)?;
    let mut current = root.path.clone();
    for component in relative.components() {
        let Component::Normal(component) = component else {
            return Err(Error::Invalid("invalid FS parent path"));
        };
        current.push(component);
        match fs::symlink_metadata(&current) {
            Ok(metadata) if metadata.is_dir() && !metadata.file_type().is_symlink() => {}
            Ok(_) => return Err(Error::Permission),
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                fs::create_dir(&current).map_err(os_io("mkdir"))?;
            }
            Err(error) => return Err(os_io("lstat")(error)),
        }
    }
    let canonical = fs::canonicalize(parent).map_err(os_io("realpath"))?;
    if !canonical.starts_with(&root.path) {
        return Err(Error::Permission);
    }
    Ok(())
}

fn commit_stage(
    stage: Stage,
    operation_id: [u8; 16],
    flags: u16,
) -> Result<wire::CommitResult, Error> {
    let _mutation = MUTATION_LOCK.lock().unwrap();
    check_precondition(&stage.root, &stage.path, &stage.precondition)?;
    let create_parents = stage.flags & schema::fs::STAGE_CREATE_PARENTS as u16 != 0;
    let target = mutation_target(&stage.root, &stage.path, create_parents, "open")?;
    if stage.flags & schema::fs::STAGE_IN_PLACE as u16 != 0 {
        return commit_in_place(&stage, &target, operation_id, flags);
    }
    if fs::symlink_metadata(&target).is_ok_and(|metadata| metadata.is_dir()) {
        return Err(Error::Conflict(conflict_detail(&stage.root, &stage.path)));
    }
    let parent = target
        .parent()
        .ok_or(Error::Invalid("FS target has no parent"))?;
    atomic_replace(
        &target,
        stage.mode,
        flags & schema::fs::COMMIT_SYNC_DATA as u16 != 0,
        |file| {
            let mut source = File::open(&stage.temp_path)?;
            io::copy(&mut source, file).map(|_| ())
        },
    )?;
    if flags & schema::fs::COMMIT_SYNC_DIRECTORY as u16 != 0 {
        sync_directory(parent)?;
    }
    stage
        .root
        .operation_echoes
        .lock()
        .unwrap()
        .insert(stage.path.clone(), operation_id);
    let entry = stat_entry(&stage.root, &stage.path, 0, false)?;
    Ok(wire::CommitResult {
        root_revision: stage.root.revision.load(Ordering::Acquire).max(1),
        entry_revision: entry.entry_revision,
        modified_unix_ns: entry.modified_unix_ns,
        content_hash: entry_hash(&entry).ok_or(Error::Internal)?,
    })
}

/// Where a write through `target` lands: `target` itself, or the file its
/// final symlinks lead to, created there when missing as open(2) with
/// O_CREAT would. The destination is confined like every other path.
fn in_place_destination(root: &Root, target: &OsPath) -> Result<PathBuf, Error> {
    let confine = |path: PathBuf| {
        if root.single_file || path.starts_with(&root.path) {
            Ok(path)
        } else {
            Err(Error::Permission)
        }
    };
    let mut current = target.to_path_buf();
    // Linux follows at most 40 links; canonicalize reports the loop below.
    for _ in 0..40 {
        match fs::symlink_metadata(&current) {
            Ok(metadata) if metadata.file_type().is_symlink() => {
                let link = fs::read_link(&current).map_err(os_io("open"))?;
                let parent = current
                    .parent()
                    .ok_or(Error::Invalid("FS target has no parent"))?;
                current = parent.join(link);
            }
            Ok(_) => return confine(fs::canonicalize(&current).map_err(os_io("open"))?),
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                let name = current
                    .file_name()
                    .ok_or(Error::Invalid("FS in-place target has no name"))?
                    .to_owned();
                let parent = current
                    .parent()
                    .ok_or(Error::Invalid("FS target has no parent"))?;
                let parent = fs::canonicalize(parent).map_err(os_io("open"))?;
                return confine(parent.join(name));
            }
            Err(error) => return Err(os_io("open")(error)),
        }
    }
    Err(fs::canonicalize(target).map_or_else(os_io("open"), |_| {
        Error::Invalid("FS in-place symlink chain is too long")
    }))
}

/// COMMIT of a `STAGE_IN_PLACE` stage: its staged bytes written in place.
fn commit_in_place(
    stage: &Stage,
    target: &OsPath,
    operation_id: [u8; 16],
    flags: u16,
) -> Result<wire::CommitResult, Error> {
    let mut source = File::open(&stage.temp_path).map_err(os_io("open"))?;
    let written = write_in_place(
        &stage.root,
        &stage.path,
        target,
        InPlace {
            mode: stage.mode,
            content_hash: stage.content_hash,
            operation_id,
            flags,
        },
        |file| io::copy(&mut source, file).map(|_| ()),
    )?;
    Ok(wire::CommitResult {
        root_revision: stage.root.revision.load(Ordering::Acquire).max(1),
        entry_revision: written.entry_revision,
        modified_unix_ns: written.modified_unix_ns,
        content_hash: stage.content_hash,
    })
}

/// How an in-place write goes: the mode a file it creates gets (0: 0o666),
/// the content's hash, the operation marking the entry, and COMMIT flags
/// (`COMMIT_SYNC_DATA`, `COMMIT_SYNC_DIRECTORY`; APPLY gives none).
struct InPlace {
    /// Read on Unix alone: a file Windows creates takes its directory's ACL.
    #[cfg_attr(not(unix), allow(dead_code))]
    mode: u32,
    content_hash: [u8; 32],
    operation_id: [u8; 16],
    flags: u16,
}

/// What an in-place write reports: the entry written (through a symlink
/// inside the root, the link's destination) and the file's modification time.
struct WrittenInPlace {
    entry_revision: u64,
    modified_unix_ns: i64,
}

/// An in-place write (COMMIT of a `STAGE_IN_PLACE` stage, APPLY WRITE_INLINE
/// with `APPLY_ITEM_IN_PLACE`): open(2) `target` write-only with
/// O_CREAT|O_TRUNC through a final symlink and `write` the bytes, as Node's
/// writeFile does. The file keeps its inode, owner and mode; no temporary
/// file, no rename, so a failure can leave it truncated or partly written.
fn write_in_place(
    root: &Root,
    path: &wire::Path,
    target: &OsPath,
    how: InPlace,
    write: impl FnOnce(&mut File) -> io::Result<()>,
) -> Result<WrittenInPlace, Error> {
    let destination = in_place_destination(root, target)?;
    let is_directory = || synthetic_os(conflict_for(root, path), EISDIR, "open");
    if fs::metadata(&destination).is_ok_and(|metadata| metadata.is_dir()) {
        return Err(is_directory());
    }
    let mut options = OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(if how.mode != 0 { how.mode } else { 0o666 });
    }
    let mut file = match options.open(target) {
        Ok(file) => file,
        // open(2) of a directory for writing (Windows says ERROR_ACCESS_DENIED).
        #[cfg(unix)]
        Err(error) if error.raw_os_error() == Some(libc::EISDIR) => {
            return Err(is_directory());
        }
        Err(error) => return Err(os_io("open")(error)),
    };
    write(&mut file).map_err(os_io("write"))?;
    file.flush().map_err(os_io("write"))?;
    if how.flags & schema::fs::COMMIT_SYNC_DATA as u16 != 0 {
        file.sync_all().map_err(os_io("fsync"))?;
    }
    drop(file);
    if how.flags & schema::fs::COMMIT_SYNC_DIRECTORY as u16 != 0
        && let Some(parent) = destination.parent()
    {
        sync_directory(parent)?;
    }
    // Report the file written: through a symlink inside the root that is
    // the link's destination entry, not the link.
    let written = if root.single_file {
        path.clone()
    } else {
        relative_path(root, &destination).unwrap_or_else(|_| path.clone())
    };
    mark_operation(root, &written, how.operation_id);
    // The bytes are known and verified, so nothing is read back: a
    // write-only file answers as Node's writeFile would.
    let metadata = fs::metadata(&destination).map_err(os_io("stat"))?;
    let named = fs::symlink_metadata(joined_path(root, &written)?).map_err(os_io("lstat"))?;
    let entry_revision = if named.is_file() {
        observe_entry(
            root,
            wire::EntryRecord {
                path: written.clone(),
                entry_revision: 1,
                flags: entry_flags(&written, &named),
                mode: metadata_mode(&named),
                modified_unix_ns: metadata_time(&named),
                body: wire::EntryBody::File {
                    byte_len: named.len(),
                    content_hash: how.content_hash,
                    inline_content: None,
                },
                extensions: Extensions::default(),
            },
        )
        .entry_revision
    } else {
        // A single-file root that is itself a symlink: the link's entry.
        stat_entry(root, &written, 0, false)?.entry_revision
    };
    Ok(WrittenInPlace {
        entry_revision,
        modified_unix_ns: metadata_time(&metadata),
    })
}

fn apply_items(
    root: &Root,
    operation_id: [u8; 16],
    items: &[wire::ApplyItem],
) -> Result<wire::ApplyResult, Error> {
    let _mutation = MUTATION_LOCK.lock().unwrap();
    let mut results = Vec::with_capacity(items.len());
    let mut os_errors = Vec::new();
    for (index, item) in items.iter().enumerate() {
        let outcome = apply_one(root, operation_id, item);
        // A conflict carries one only where a check stood for a system call
        // (an in-place write onto a directory is EISDIR, as COMMIT's).
        if let Err(error) = &outcome
            && let Some(os) = error.os_error()
        {
            os_errors.push((index as u16, os.clone()));
        }
        let result = match outcome {
            Ok(entry) => wire::ApplyItemResult {
                index: index as u16,
                status: schema::core::status::OK,
                entry_revision: entry.entry_revision,
                modified_unix_ns: entry.modified_unix_ns,
                content_hash: entry_hash(&entry),
                detail: String::new(),
            },
            Err(error) => match error.kind() {
                Error::Conflict(detail) => wire::ApplyItemResult {
                    index: index as u16,
                    status: schema::core::status::CONFLICT,
                    entry_revision: detail.current_entry_revision,
                    modified_unix_ns: detail.modified_unix_ns,
                    content_hash: detail.current_hash,
                    detail: "filesystem precondition failed".to_owned(),
                },
                _ => wire::ApplyItemResult {
                    index: index as u16,
                    status: status_for(&error),
                    entry_revision: 0,
                    modified_unix_ns: 0,
                    content_hash: None,
                    detail: bounded_detail(&error.to_string()),
                },
            },
        };
        results.push(result);
    }
    // Optional, so clients that predate it skip it; each item's status is unchanged.
    let extensions = match wire::ApplyResult::os_errors_extension(&os_errors) {
        Ok(Some(extension)) => Extensions(vec![extension]),
        _ => Extensions::default(),
    };
    Ok(wire::ApplyResult {
        root_revision: root.revision.load(Ordering::Acquire).max(1),
        items: results,
        extensions,
    })
}

fn apply_one(
    root: &Root,
    operation_id: [u8; 16],
    item: &wire::ApplyItem,
) -> Result<wire::EntryRecord, Error> {
    match item {
        wire::ApplyItem::WriteInline {
            path,
            precondition,
            create_parents: false,
            mode,
            content,
            in_place: true,
        } => {
            check_precondition(root, path, precondition)?;
            let target = mutation_target(root, path, false, "open")?;
            let content_hash = *blake3::hash(content).as_bytes();
            let written = write_in_place(
                root,
                path,
                &target,
                InPlace {
                    mode: *mode,
                    content_hash,
                    operation_id,
                    flags: 0,
                },
                |file| file.write_all(content),
            )?;
            Ok(wire::EntryRecord {
                path: path.clone(),
                entry_revision: written.entry_revision,
                flags: 0,
                mode: 0,
                modified_unix_ns: written.modified_unix_ns,
                body: wire::EntryBody::File {
                    byte_len: content.len() as u64,
                    content_hash,
                    inline_content: None,
                },
                extensions: Extensions::default(),
            })
        }
        wire::ApplyItem::WriteInline { in_place: true, .. } => {
            Err(Error::Invalid("FS APPLY in-place write creating parents"))
        }
        wire::ApplyItem::WriteInline {
            path,
            precondition,
            create_parents,
            mode,
            content,
            in_place: false,
        } => {
            check_precondition(root, path, precondition)?;
            atomic_write(root, path, *create_parents, *mode, content)?;
            mark_operation(root, path, operation_id);
            stat_entry(root, path, 0, false)
        }
        wire::ApplyItem::Mkdir {
            path,
            precondition,
            create_parents,
            mode,
        } => {
            check_precondition(root, path, precondition)?;
            let target = mutation_target(root, path, *create_parents, "mkdir")?;
            let mut builder = fs::DirBuilder::new();
            set_directory_builder_mode(&mut builder, *mode);
            match builder.create(&target) {
                Ok(()) => {}
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists && target.is_dir() => {}
                Err(error) => return Err(os_io("mkdir")(error)),
            }
            mark_operation(root, path, operation_id);
            stat_entry(root, path, 0, false)
        }
        wire::ApplyItem::Remove {
            path,
            precondition,
            flags,
        } => {
            check_precondition(root, path, precondition)?;
            let target = mutation_target(root, path, false, "unlink")?;
            // Resolving the request's path is the request's operation.
            let metadata = fs::symlink_metadata(&target).map_err(os_io("unlink"))?;
            if metadata.is_dir() {
                if flags & schema::fs::REMOVE_RECURSIVE as u16 != 0 {
                    fs::remove_dir_all(&target).map_err(os_io("rmdir"))?;
                } else {
                    fs::remove_dir(&target).map_err(os_io("rmdir"))?;
                }
            } else {
                fs::remove_file(&target).map_err(os_io("unlink"))?;
            }
            let revision = observe_remove(root, path);
            mark_operation(root, path, operation_id);
            Ok(removed_placeholder(path.clone(), revision))
        }
        wire::ApplyItem::Rename {
            from,
            to,
            precondition,
            create_parents,
        } => {
            check_precondition(root, from, precondition)?;
            let source = confined_existing(root, from, false, "rename")?;
            let target = mutation_target(root, to, *create_parents, "rename")?;
            fs::rename(source, target).map_err(os_io("rename"))?;
            observe_remove(root, from);
            mark_operation(root, to, operation_id);
            stat_entry(root, to, 0, false)
        }
        wire::ApplyItem::Symlink {
            path,
            target,
            precondition,
            create_parents,
        } => {
            check_precondition(root, path, precondition)?;
            let link = mutation_target(root, path, *create_parents, "symlink")?;
            atomic_symlink(target, &link)?;
            mark_operation(root, path, operation_id);
            stat_entry(root, path, 0, false)
        }
        wire::ApplyItem::Hardlink {
            source,
            target,
            precondition,
            create_parents,
        } => {
            check_precondition(root, target, precondition)?;
            let source_path = confined_existing(root, source, false, "link")?;
            if !fs::symlink_metadata(&source_path).is_ok_and(|metadata| metadata.is_file()) {
                return Err(Error::Invalid("FS hardlink source is not a file"));
            }
            let target_path = mutation_target(root, target, *create_parents, "link")?;
            atomic_hardlink(&source_path, &target_path)?;
            mark_operation(root, target, operation_id);
            stat_entry(root, target, 0, false)
        }
    }
}

fn mark_operation(root: &Root, path: &wire::Path, operation_id: [u8; 16]) {
    root.operation_echoes
        .lock()
        .unwrap()
        .insert(path.clone(), operation_id);
}

fn removed_placeholder(path: wire::Path, revision: u64) -> wire::EntryRecord {
    wire::EntryRecord {
        path,
        entry_revision: revision.max(1),
        flags: 0,
        mode: 0,
        modified_unix_ns: 0,
        body: wire::EntryBody::Directory,
        extensions: Extensions::default(),
    }
}

fn atomic_write(
    root: &Root,
    path: &wire::Path,
    create_parents: bool,
    mode: u32,
    content: &[u8],
) -> Result<(), Error> {
    let target = mutation_target(root, path, create_parents, "open")?;
    if fs::symlink_metadata(&target).is_ok_and(|metadata| metadata.is_dir()) {
        return Err(Error::Conflict(conflict_detail(root, path)));
    }
    atomic_replace(&target, mode, false, |file| file.write_all(content))
}

#[cfg(unix)]
fn publication_directory(path: &OsPath) -> Option<File> {
    use std::os::unix::fs::OpenOptionsExt;
    OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(path)
        .ok()
}

#[cfg(unix)]
#[path = "yas_fs_publish.rs"]
mod publication;
#[cfg(unix)]
use publication::publish_file;
#[cfg(all(test, unix))]
use publication::publish_file_with_open_hook;

#[cfg(not(unix))]
fn publish_file(
    _root: &Root,
    _request: &wire::Publish,
    _sync_parent: impl FnOnce(&File) -> Result<(), Error>,
) -> Result<wire::PublishResult, Error> {
    Err(Error::Unsupported)
}

fn atomic_replace(
    target: &OsPath,
    mode: u32,
    sync_data: bool,
    write: impl FnOnce(&mut File) -> io::Result<()>,
) -> Result<(), Error> {
    let parent = target
        .parent()
        .ok_or(Error::Invalid("FS target has no parent"))?;
    let mut builder = tempfile::Builder::new();
    builder.prefix(".yas-write-");
    #[cfg(unix)]
    let permissions = {
        use std::os::unix::fs::PermissionsExt;
        let permissions = if mode != 0 {
            Some(fs::Permissions::from_mode(mode))
        } else {
            match fs::symlink_metadata(target) {
                Ok(metadata) if metadata.is_file() => Some(metadata.permissions()),
                Ok(_) => None,
                Err(error) if error.kind() == io::ErrorKind::NotFound => None,
                Err(error) => return Err(os_io("lstat")(error)),
            }
        };
        // Creation must never expose bytes with broader permissions than the destination.
        builder.permissions(
            permissions
                .clone()
                .unwrap_or_else(|| fs::Permissions::from_mode(0o666)),
        );
        permissions
    };
    #[cfg(not(unix))]
    let _ = mode;
    let mut temp = builder.tempfile_in(parent).map_err(os_io("open"))?;
    write(temp.as_file_mut()).map_err(os_io("write"))?;
    temp.as_file_mut().flush().map_err(os_io("write"))?;
    #[cfg(unix)]
    if let Some(permissions) = permissions {
        temp.as_file()
            .set_permissions(permissions)
            .map_err(os_io("chmod"))?;
    }
    if sync_data {
        temp.as_file().sync_all().map_err(os_io("fsync"))?;
    }
    temp.persist(target)
        .map_err(|error| os_io("rename")(error.error))?;
    Ok(())
}

fn atomic_hardlink(source: &OsPath, target: &OsPath) -> Result<(), Error> {
    let parent = target
        .parent()
        .ok_or(Error::Invalid("FS target has no parent"))?;
    let temp = unique_temp_path(parent, "yas-hardlink")?;
    let result = fs::hard_link(source, &temp)
        .map_err(os_io("link"))
        .and_then(|()| fs::rename(&temp, target).map_err(os_io("rename")));
    if result.is_err() {
        let _ = fs::remove_file(temp);
    }
    result
}

#[cfg(unix)]
fn atomic_symlink(target: &[u8], link: &OsPath) -> Result<(), Error> {
    use std::os::unix::ffi::OsStringExt;
    use std::os::unix::fs::symlink;
    let parent = link
        .parent()
        .ok_or(Error::Invalid("FS target has no parent"))?;
    let temp = unique_temp_path(parent, "yas-symlink")?;
    let result = symlink(OsString::from_vec(target.to_vec()), &temp)
        .map_err(os_io("symlink"))
        .and_then(|()| fs::rename(&temp, link).map_err(os_io("rename")));
    if result.is_err() {
        let _ = fs::remove_file(temp);
    }
    result
}

#[cfg(windows)]
fn atomic_symlink(target: &[u8], link: &OsPath) -> Result<(), Error> {
    use std::os::windows::fs::symlink_file;
    let target =
        std::str::from_utf8(target).map_err(|_| Error::Invalid("invalid UTF-8 symlink"))?;
    let parent = link
        .parent()
        .ok_or(Error::Invalid("FS target has no parent"))?;
    let temp = unique_temp_path(parent, "yas-symlink")?;
    let result = symlink_file(target, &temp)
        .map_err(os_io("symlink"))
        .and_then(|()| fs::rename(&temp, link).map_err(os_io("rename")));
    if result.is_err() {
        let _ = fs::remove_file(temp);
    }
    result
}

#[cfg(all(not(unix), not(windows)))]
fn atomic_symlink(_target: &[u8], _link: &OsPath) -> Result<(), Error> {
    Err(Error::Unsupported)
}

#[cfg(unix)]
fn set_directory_builder_mode(builder: &mut fs::DirBuilder, mode: u32) {
    use std::os::unix::fs::DirBuilderExt;
    if mode != 0 {
        builder.mode(mode);
    }
}

#[cfg(not(unix))]
fn set_directory_builder_mode(_builder: &mut fs::DirBuilder, _mode: u32) {}

#[cfg(unix)]
fn sync_directory(path: &OsPath) -> Result<(), Error> {
    File::open(path)
        .and_then(|file| file.sync_all())
        .map_err(os_io("fsync"))
}

#[cfg(not(unix))]
fn sync_directory(_path: &OsPath) -> Result<(), Error> {
    Ok(())
}

fn bounded_detail(detail: &str) -> String {
    let mut end = detail.len().min(4096);
    while !detail.is_char_boundary(end) {
        end = end.saturating_sub(1);
    }
    detail[..end].to_owned()
}

fn conflict_for(root: &Root, path: &wire::Path) -> Error {
    Error::Conflict(conflict_detail(root, path))
}

#[cfg(unix)]
fn set_private_directory(path: &OsPath) -> Result<(), Error> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(path, fs::Permissions::from_mode(0o700)).map_err(os_io("chmod"))
}

#[cfg(not(unix))]
fn set_private_directory(_path: &OsPath) -> Result<(), Error> {
    Ok(())
}

#[cfg(all(test, unix))]
#[path = "yas_fs_publish_tests.rs"]
mod publish_tests;

#[cfg(all(test, any(unix, windows)))]
#[path = "yas_fs_publish_session_tests.rs"]
mod publish_session_tests;

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    use yas_wire::Decode as _;

    struct TestDir(PathBuf);

    impl TestDir {
        fn new() -> Self {
            let base = std::env::temp_dir();
            for attempt in 0..32u64 {
                let path = base.join(format!(
                    "yas-fs-test-{}-{attempt}",
                    u64::from(std::process::id()) << 32
                        ^ SystemTime::now()
                            .duration_since(UNIX_EPOCH)
                            .unwrap()
                            .as_nanos() as u64
                ));
                if fs::create_dir(&path).is_ok() {
                    return Self(path);
                }
            }
            panic!("could not create FS test directory")
        }
    }

    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn test_root(directory: &TestDir) -> Root {
        let path = fs::canonicalize(&directory.0).unwrap();
        Root {
            handle: 1,
            canonical_path: os_path_bytes(&path),
            single_file: false,
            #[cfg(unix)]
            publication_dir: publication_directory(&path),
            path,
            revision: AtomicU64::new(1),
            entries: StdMutex::new(BTreeMap::new()),
            operation_echoes: StdMutex::new(BTreeMap::new()),
        }
    }

    fn path(components: &[&[u8]]) -> wire::Path {
        wire::Path {
            components: components.iter().map(|value| value.to_vec()).collect(),
        }
    }

    #[test]
    fn windows_refuses_names_its_programs_cannot_use() {
        for name in [
            "nul",
            "NUL",
            "con.txt",
            "aux.tar.gz",
            "prn ",
            "nul .txt",
            "com1",
            "LPT9.log",
            "com0",
            "COM\u{b9}",
            "lpt\u{b3}.x",
            "conin$",
            "CONOUT$",
            "a.",
            "a ",
            "a:b",
            "a*b",
            "what?",
            "<x>",
            "a|b",
            "\"q\"",
            "tab\there",
        ] {
            assert!(windows_name_problem(name).is_some(), "{name:?} passed");
        }
        for name in [
            "a",
            "nul-ish",
            "console",
            "com10",
            "lpt",
            "com",
            "cons.txt",
            ".gitignore",
            "a.b",
            " a",
            "a b",
            "é",
            "COM\u{b9}0",
            "auxiliary",
            "file.nul",
            "..x",
        ] {
            assert_eq!(windows_name_problem(name), None, "{name:?} refused");
        }
    }

    #[test]
    fn stat_uses_full_hash_and_monotonic_entry_revisions() {
        let directory = TestDir::new();
        fs::write(directory.0.join("value"), b"first").unwrap();
        let root = test_root(&directory);
        let relative = path(&[b"value"]);
        let first = stat_entry(&root, &relative, wire::MAX_INLINE_BYTES, true).unwrap();
        assert_eq!(entry_hash(&first), Some(*blake3::hash(b"first").as_bytes()));
        assert!(matches!(
            first.body,
            wire::EntryBody::File {
                inline_content: Some(ref bytes),
                ..
            } if bytes == b"first"
        ));
        let unchanged = stat_entry(&root, &relative, 0, false).unwrap();
        assert_eq!(unchanged.entry_revision, first.entry_revision);

        fs::write(directory.0.join("value"), b"second").unwrap();
        let changed = stat_entry(&root, &relative, 0, false).unwrap();
        assert!(changed.entry_revision > first.entry_revision);
        assert_eq!(
            entry_hash(&changed),
            Some(*blake3::hash(b"second").as_bytes())
        );
    }

    #[test]
    fn path_resolution_rejects_intermediate_symlink_escape() {
        let directory = TestDir::new();
        let outside = TestDir::new();
        fs::write(outside.0.join("secret"), b"nope").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&outside.0, directory.0.join("escape")).unwrap();
        #[cfg(windows)]
        std::os::windows::fs::symlink_dir(&outside.0, directory.0.join("escape")).unwrap();
        let root = test_root(&directory);
        let error =
            confined_existing(&root, &path(&[b"escape", b"secret"]), false, "lstat").unwrap_err();
        assert_eq!(error, Error::Permission);
    }

    #[cfg(unix)]
    #[test]
    fn raw_non_utf8_names_round_trip_without_percent_encoding() {
        use std::os::unix::ffi::OsStringExt;
        let directory = TestDir::new();
        let name = OsString::from_vec(vec![b'x', 0xff]);
        // Path encoding is independent of filesystem support for these names
        // (APFS rejects non-UTF-8 filenames).
        let root = test_root(&directory);
        let absolute = root.path.join(name);
        let relative = relative_path(&root, &absolute).unwrap();
        assert_eq!(relative.components, vec![vec![b'x', 0xff]]);
        assert_eq!(joined_path(&root, &relative).unwrap(), absolute);
    }

    #[test]
    fn native_watch_updates_become_typed_full_hash_state() {
        let directory = TestDir::new();
        fs::write(directory.0.join("watched"), b"contents").unwrap();
        let root = test_root(&directory);
        let update = translate_watch_event(
            &root,
            sync::WatchEvent::Update(sync::WatchUpdate {
                update_id: 7,
                reset: true,
                snapshot_end: true,
                records: vec![sync::WatchRecord::Upsert {
                    path: "watched".to_owned(),
                }],
            }),
            32,
            true,
        )
        .unwrap();
        assert_eq!(update.update_id, 7);
        assert!(update.reset && update.snapshot_end);
        let wire::StateMutation::Complete(entry) = &update.mutations[0] else {
            panic!("expected complete entry")
        };
        assert_eq!(
            entry_hash(entry),
            Some(*blake3::hash(b"contents").as_bytes())
        );
    }

    #[test]
    fn staged_commit_rechecks_hash_and_lands_atomically() {
        let directory = TestDir::new();
        let root = Arc::new(test_root(&directory));
        let bytes = b"staged bytes";
        let stage_path = directory.0.join("stage.tmp");
        fs::write(&stage_path, bytes).unwrap();
        let mut hasher = blake3::Hasher::new();
        hasher.update(bytes);
        let stage = Stage {
            root: root.clone(),
            path: path(&[b"landed"]),
            precondition: wire::Precondition::Absent,
            flags: 0,
            mode: 0,
            byte_len: bytes.len() as u64,
            content_hash: *blake3::hash(bytes).as_bytes(),
            temp_path: stage_path,
            file: None,
            hasher,
            received: bytes.len() as u64,
            sealed: true,
        };
        let result = commit_stage(stage, [1; 16], 0).unwrap();
        assert_eq!(fs::read(directory.0.join("landed")).unwrap(), bytes);
        assert_eq!(result.content_hash, *blake3::hash(bytes).as_bytes());
        assert!(result.root_revision >= result.entry_revision);
        assert_eq!(
            root.operation_echoes
                .lock()
                .unwrap()
                .get(&path(&[b"landed"])),
            Some(&[1; 16])
        );
    }

    #[cfg(unix)]
    #[test]
    fn inline_and_staged_writes_preserve_or_override_permissions() {
        use std::os::unix::fs::PermissionsExt;
        let directory = TestDir::new();
        let root = Arc::new(test_root(&directory));
        let target = directory.0.join("value");
        let reference = directory.0.join("umask-reference");
        fs::write(&reference, b"").unwrap();
        let default_mode = fs::metadata(reference).unwrap().permissions().mode() & 0o777;
        for staged in [false, true] {
            for (existing, requested, expected) in [
                (Some(0o600), 0, 0o600),
                (Some(0o755), 0, 0o755),
                (Some(0o644), 0o600, 0o600),
                (Some(0o600), 0o640, 0o640),
                (None, 0o600, 0o600),
                (None, 0, default_mode),
            ] {
                let _ = fs::remove_file(&target);
                if let Some(mode) = existing {
                    fs::write(&target, b"old").unwrap();
                    fs::set_permissions(&target, fs::Permissions::from_mode(mode)).unwrap();
                }
                let bytes = b"replacement";
                if staged {
                    let temp_path = directory.0.join("upload");
                    fs::write(&temp_path, bytes).unwrap();
                    let mut hasher = blake3::Hasher::new();
                    hasher.update(bytes);
                    let stage = Stage {
                        root: root.clone(),
                        path: path(&[b"value"]),
                        precondition: wire::Precondition::Any,
                        flags: 0,
                        mode: requested,
                        byte_len: bytes.len() as u64,
                        content_hash: *blake3::hash(bytes).as_bytes(),
                        temp_path,
                        file: None,
                        hasher,
                        received: bytes.len() as u64,
                        sealed: true,
                    };
                    commit_stage(
                        stage,
                        [3; 16],
                        (schema::fs::COMMIT_SYNC_DATA | schema::fs::COMMIT_SYNC_DIRECTORY) as u16,
                    )
                    .unwrap();
                } else {
                    atomic_write(&root, &path(&[b"value"]), false, requested, bytes).unwrap();
                }
                assert_eq!(fs::read(&target).unwrap(), bytes);
                assert_eq!(
                    fs::metadata(&target).unwrap().permissions().mode() & 0o777,
                    expected,
                    "staged={staged}, existing={existing:?}, requested={requested:o}",
                );
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn replacement_temporaries_are_private_before_writing_and_cleaned_on_failure() {
        use std::os::unix::fs::PermissionsExt;
        let directory = TestDir::new();
        let target = directory.0.join("private");
        fs::write(&target, b"original").unwrap();
        fs::set_permissions(&target, fs::Permissions::from_mode(0o600)).unwrap();
        for mode in [0, 0o600] {
            let result = atomic_replace(&target, mode, false, |file| {
                assert_eq!(file.metadata()?.permissions().mode() & 0o077, 0);
                file.write_all(b"partial secret")?;
                Err(io::Error::other("synthetic write failure"))
            });
            assert!(result.is_err());
            assert_eq!(fs::read(&target).unwrap(), b"original");
            assert_eq!(fs::read_dir(&directory.0).unwrap().count(), 1);
        }
    }

    #[test]
    fn apply_runs_typed_write_rename_and_remove() {
        let directory = TestDir::new();
        let root = test_root(&directory);
        let items = vec![
            wire::ApplyItem::WriteInline {
                path: path(&[b"a"]),
                precondition: wire::Precondition::Absent,
                create_parents: false,
                mode: 0,
                content: b"one".to_vec(),
                in_place: false,
            },
            wire::ApplyItem::Rename {
                from: path(&[b"a"]),
                to: path(&[b"b"]),
                precondition: wire::Precondition::Any,
                create_parents: false,
            },
            wire::ApplyItem::Remove {
                path: path(&[b"b"]),
                precondition: wire::Precondition::Hash(*blake3::hash(b"one").as_bytes()),
                flags: 0,
            },
        ];
        let result = apply_items(&root, [2; 16], &items).unwrap();
        assert_eq!(result.items.len(), 3);
        assert!(
            result
                .items
                .iter()
                .all(|item| item.status == schema::core::status::OK)
        );
        assert!(!directory.0.join("b").exists());
    }

    #[test]
    fn query_cursors_are_bounded_and_resumable() {
        let directory = TestDir::new();
        fs::write(directory.0.join("alpha.txt"), b"needle alpha\n").unwrap();
        fs::write(directory.0.join("beta.txt"), b"needle beta\n").unwrap();
        let root = test_root(&directory);
        let first = index_root(
            &root,
            &wire::Index {
                root_handle: 1,
                flags: schema::fs::INDEX_INCLUDE_FILES as u16,
                max_results: 1,
                cursor: Vec::new(),
                initial_receive_credit: 0,
                extensions: Extensions::default(),
            },
        )
        .unwrap();
        assert_eq!(first.records.len(), 1);
        assert!(first.truncated && !first.next_cursor.is_empty());
        let second = index_root(
            &root,
            &wire::Index {
                root_handle: 1,
                flags: schema::fs::INDEX_INCLUDE_FILES as u16,
                max_results: 1,
                cursor: first.next_cursor,
                initial_receive_credit: 0,
                extensions: Extensions::default(),
            },
        )
        .unwrap();
        assert_eq!(second.records.len(), 1);
        assert!(second.next_cursor.is_empty());

        let grep = grep_root(
            &root,
            &wire::Grep {
                root_handle: 1,
                flags: 0,
                max_results: 8,
                max_per_file: 2,
                query: b"needle".to_vec(),
                cursor: Vec::new(),
                initial_receive_credit: 0,
                extensions: Extensions::default(),
            },
        )
        .unwrap();
        assert_eq!(
            grep.records
                .iter()
                .filter(|record| matches!(record, wire::QueryRecord::GrepFile(_)))
                .count(),
            2
        );
    }

    #[test]
    fn include_ignored_marks_records_instead_of_losing_provenance() {
        let directory = TestDir::new();
        fs::write(directory.0.join(".gitignore"), b"ignored.txt\n").unwrap();
        fs::write(directory.0.join("visible.txt"), b"visible").unwrap();
        fs::write(directory.0.join("ignored.txt"), b"ignored").unwrap();
        let root = test_root(&directory);
        let page = index_root(
            &root,
            &wire::Index {
                root_handle: 1,
                flags: (schema::fs::INDEX_INCLUDE_FILES | schema::fs::INDEX_INCLUDE_IGNORED) as u16,
                max_results: 32,
                cursor: Vec::new(),
                initial_receive_credit: 0,
                extensions: Extensions::default(),
            },
        )
        .unwrap();
        let ignored = page.records.iter().find_map(|record| match record {
            wire::QueryRecord::Path(value) if path_flat(&value.path) == b"ignored.txt".to_vec() => {
                Some(value.flags)
            }
            _ => None,
        });
        assert_eq!(
            ignored.unwrap() & schema::fs::QUERY_PATH_IGNORED as u16,
            schema::fs::QUERY_PATH_IGNORED as u16
        );
    }

    #[test]
    fn grep_cursor_resumes_within_one_file() {
        let directory = TestDir::new();
        fs::write(
            directory.0.join("many.txt"),
            b"needle one\nneedle two\nneedle three\n",
        )
        .unwrap();
        let root = test_root(&directory);
        let mut cursor = Vec::new();
        let mut matches = 0usize;
        for page_index in 0..3 {
            let page = grep_root(
                &root,
                &wire::Grep {
                    root_handle: 1,
                    flags: 0,
                    max_results: 2,
                    max_per_file: 3,
                    query: b"needle".to_vec(),
                    cursor,
                    initial_receive_credit: 0,
                    extensions: Extensions::default(),
                },
            )
            .unwrap();
            matches += page
                .records
                .iter()
                .filter(|record| matches!(record, wire::QueryRecord::GrepMatch(_)))
                .count();
            if page_index < 2 {
                assert!(page.truncated);
                assert_eq!(page.next_cursor.len(), 16);
            } else {
                assert!(!page.truncated);
                assert!(page.next_cursor.is_empty());
            }
            cursor = page.next_cursor;
        }
        assert_eq!(matches, 3);
    }

    #[test]
    fn windows_error_codes_take_the_names_libuv_gives_them() {
        for (code, name) in [
            (1, "EISDIR"),
            (2, "ENOENT"),
            (3, "ENOENT"),
            (123, "ENOENT"),
            (5, "EPERM"),
            (1314, "EPERM"),
            (32, "EBUSY"),
            (17, "EXDEV"),
            (19, "EROFS"),
            (80, "EEXIST"),
            (183, "EEXIST"),
            (112, "ENOSPC"),
            (145, "ENOTEMPTY"),
            (206, "ENAMETOOLONG"),
            (998, "EFAULT"),
            (1921, "ELOOP"),
            (10013, "EACCES"),
            (10054, "ECONNRESET"),
            (10061, "ECONNREFUSED"),
        ] {
            assert_eq!(win32_errno_name(code, "open"), Some(name), "code {code}");
        }
        // ERROR_DIRECTORY: listing something that is not a directory.
        assert_eq!(win32_errno_name(267, "readdir"), Some("ENOTDIR"));
        assert_eq!(win32_errno_name(267, "open"), Some("ENOENT"));
        // Codes libuv has no name for stay UNKNOWN, as in Node.
        assert_eq!(win32_errno_name(0, "open"), None);
        assert_eq!(win32_errno_name(53, "stat"), None);
        assert_eq!(win32_errno_name(-1, "open"), None);
    }

    #[cfg(unix)]
    fn os_of(error: &Error) -> (i32, &str, &str) {
        let os = error.os_error().expect("OS error detail");
        (os.code, os.name.as_str(), os.operation.as_str())
    }

    #[cfg(unix)]
    fn read_one(root: &Root, kind: u64, flags: u64, components: &[&[u8]]) -> wire::QueryReadRecord {
        let question = wire::ReadQuestion {
            kind: kind as u16,
            flags: flags as u16,
            path: path(components),
        };
        let data = read_questions(root, &[question]).unwrap();
        let Some(wire::QueryRecord::Read(record)) = data.records.into_iter().next() else {
            panic!("READ answered without a READ record");
        };
        record
    }

    #[cfg(unix)]
    fn record_os(record: &wire::QueryReadRecord) -> (i32, String, String) {
        let os = record.os_error().unwrap().expect("READ record OS error");
        (os.code, os.name, os.operation)
    }

    #[cfg(unix)]
    #[test]
    fn fetch_failures_keep_their_kind_and_carry_os_errors() {
        use std::os::unix::fs::{PermissionsExt, symlink};
        let directory = TestDir::new();
        let root = test_root(&directory);
        fs::write(directory.0.join("file.txt"), b"x").unwrap();
        fs::create_dir(directory.0.join("dir")).unwrap();
        symlink("loop", directory.0.join("loop")).unwrap();
        symlink("nowhere", directory.0.join("dangling")).unwrap();

        let missing = fetch_content(&root, &path(&[b"missing"]), None).unwrap_err();
        assert_eq!(*missing.kind(), Error::NotFound);
        assert_eq!(status_for(&missing), schema::core::status::NOT_FOUND);
        assert_eq!(missing.to_string(), "filesystem entry not found");
        assert_eq!(os_of(&missing), (libc::ENOENT, "ENOENT", "open"));

        let dangling = fetch_content(&root, &path(&[b"dangling"]), None).unwrap_err();
        assert_eq!(os_of(&dangling), (libc::ENOENT, "ENOENT", "open"));

        let is_dir = fetch_content(&root, &path(&[b"dir"]), None).unwrap_err();
        assert!(matches!(is_dir.kind(), Error::Invalid(_)));
        assert_eq!(os_of(&is_dir), (libc::EISDIR, "EISDIR", "read"));
        let root_dir = fetch_content(&root, &path(&[]), None).unwrap_err();
        assert_eq!(os_of(&root_dir), (libc::EISDIR, "EISDIR", "read"));

        let not_dir = fetch_content(&root, &path(&[b"file.txt", b"x"]), None).unwrap_err();
        assert!(matches!(not_dir.kind(), Error::Io(_)));
        assert_eq!(os_of(&not_dir), (libc::ENOTDIR, "ENOTDIR", "open"));
        let deeper = fetch_content(&root, &path(&[b"file.txt", b"x", b"y"]), None).unwrap_err();
        assert_eq!(os_of(&deeper), (libc::ENOTDIR, "ENOTDIR", "open"));

        let looped = fetch_content(&root, &path(&[b"loop"]), None).unwrap_err();
        assert_eq!(os_of(&looped), (libc::ELOOP, "ELOOP", "open"));
        let through_loop = fetch_content(&root, &path(&[b"loop", b"x"]), None).unwrap_err();
        assert_eq!(os_of(&through_loop), (libc::ELOOP, "ELOOP", "open"));

        let long = vec![b'n'; 300];
        let too_long = fetch_content(&root, &path(&[&long]), None).unwrap_err();
        assert_eq!(
            os_of(&too_long),
            (libc::ENAMETOOLONG, "ENAMETOOLONG", "open")
        );

        let secret = directory.0.join("secret");
        fs::write(&secret, b"secret").unwrap();
        fs::set_permissions(&secret, fs::Permissions::from_mode(0o000)).unwrap();
        // Root reads anything: the EACCES case only exists for other users.
        if File::open(&secret).is_err() {
            let denied = fetch_content(&root, &path(&[b"secret"]), None).unwrap_err();
            assert_eq!(*denied.kind(), Error::Permission);
            assert_eq!(os_of(&denied), (libc::EACCES, "EACCES", "open"));
        }

        // Errors that are not OS errors carry none.
        let escape = directory.0.join("escape");
        symlink("/", &escape).unwrap();
        let escaped = fetch_content(&root, &path(&[b"escape"]), None).unwrap_err();
        assert_eq!(escaped, Error::Permission);
        assert!(escaped.os_error().is_none());

        // APPLY item details stay the io::Error text they always were.
        let result = apply_items(
            &root,
            [9; 16],
            &[wire::ApplyItem::Mkdir {
                path: path(&[b"file.txt"]),
                precondition: wire::Precondition::Any,
                create_parents: false,
                mode: 0,
            }],
        )
        .unwrap();
        assert_eq!(result.items[0].status, schema::core::status::INTERNAL);
        assert!(result.items[0].detail.ends_with("(os error 17)"));
        let os = result.os_errors().unwrap();
        assert_eq!(os.len(), 1);
        assert_eq!((os[0].0, os[0].1.name.as_str()), (0, "EEXIST"));
        assert_eq!(os[0].1.operation, "mkdir");
    }

    #[cfg(unix)]
    #[test]
    fn apply_reports_each_failed_items_os_error() {
        let directory = TestDir::new();
        let root = test_root(&directory);
        fs::write(directory.0.join("file"), b"x").unwrap();
        let mkdir = |components: &[&[u8]]| wire::ApplyItem::Mkdir {
            path: path(components),
            precondition: wire::Precondition::Any,
            create_parents: false,
            mode: 0,
        };
        let remove = |components: &[&[u8]]| wire::ApplyItem::Remove {
            path: path(components),
            precondition: wire::Precondition::Any,
            flags: 0,
        };
        let items = [
            mkdir(&[b"made"]),
            mkdir(&[b"file", b"under"]),
            mkdir(&[b"missing", b"deeper"]),
            mkdir(&[b"made"]),
            remove(&[b"gone"]),
            remove(&[b"file"]),
        ];
        let result = apply_items(&root, [7; 16], &items).unwrap();
        let statuses: Vec<u16> = result.items.iter().map(|item| item.status).collect();
        assert_eq!(statuses[0], schema::core::status::OK);
        assert_eq!(
            statuses[3],
            schema::core::status::OK,
            "an existing directory is made"
        );
        assert_eq!(statuses[5], schema::core::status::OK);
        let named: Vec<(u16, String, String)> = result
            .os_errors()
            .unwrap()
            .into_iter()
            .map(|(index, os)| (index, os.name, os.operation))
            .collect();
        assert_eq!(
            named,
            vec![
                (1, "ENOTDIR".to_owned(), "mkdir".to_owned()),
                (2, "ENOENT".to_owned(), "mkdir".to_owned()),
                (4, "ENOENT".to_owned(), "unlink".to_owned()),
            ]
        );
        // Every item succeeding carries no extension.
        let result = apply_items(&root, [8; 16], &[mkdir(&[b"other"])]).unwrap();
        assert!(result.extensions.0.is_empty());
        assert!(result.os_errors().unwrap().is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn read_list_reports_entry_kinds_like_node_dirents() {
        use std::os::unix::fs::symlink;
        let directory = TestDir::new();
        let root = test_root(&directory);
        let listed = directory.0.join("d");
        fs::create_dir(&listed).unwrap();
        fs::write(listed.join("file"), b"f").unwrap();
        fs::write(listed.join(".hidden"), b"h").unwrap();
        fs::create_dir(listed.join("sub")).unwrap();
        symlink("sub", listed.join("link-dir")).unwrap();
        let _socket = std::os::unix::net::UnixListener::bind(listed.join("sock")).unwrap();
        symlink("d", directory.0.join("d-link")).unwrap();

        let names = |record: &wire::QueryReadRecord| {
            assert_eq!(record.status, schema::core::status::OK);
            let mut entries = wire::ListEntry::decode_list(&record.content)
                .unwrap()
                .into_iter()
                .map(|entry| (entry.name, entry.kind))
                .collect::<Vec<_>>();
            entries.sort();
            entries
        };
        let expected = vec![
            (b".hidden".to_vec(), schema::fs::ENTRY_FILE as u8),
            (b"file".to_vec(), schema::fs::ENTRY_FILE as u8),
            (b"link-dir".to_vec(), schema::fs::ENTRY_SYMLINK as u8),
            (b"sock".to_vec(), schema::fs::ENTRY_OTHER as u8),
            (b"sub".to_vec(), schema::fs::ENTRY_DIRECTORY as u8),
        ];
        let record = read_one(&root, schema::fs::READ_LIST, 0, &[b"d"]);
        assert_eq!(record.path, Some(path(&[b"d"])));
        assert_eq!(names(&record), expected);
        // A final symlink to a directory is followed, as readdir(3) does.
        assert_eq!(
            names(&read_one(&root, schema::fs::READ_LIST, 0, &[b"d-link"])),
            expected
        );
        let top = names(&read_one(&root, schema::fs::READ_LIST, 0, &[]));
        assert!(top.contains(&(b"d".to_vec(), schema::fs::ENTRY_DIRECTORY as u8)));
        assert!(top.contains(&(b"d-link".to_vec(), schema::fs::ENTRY_SYMLINK as u8)));

        let not_dir = read_one(&root, schema::fs::READ_LIST, 0, &[b"d", b"file"]);
        assert_eq!(not_dir.status, schema::core::status::INTERNAL);
        assert_eq!(not_dir.path, None);
        assert_eq!(
            record_os(&not_dir),
            (libc::ENOTDIR, "ENOTDIR".into(), "readdir".into())
        );
        let missing = read_one(&root, schema::fs::READ_LIST, 0, &[b"d", b"gone"]);
        assert_eq!(missing.status, schema::core::status::NOT_FOUND);
        assert_eq!(
            record_os(&missing),
            (libc::ENOENT, "ENOENT".into(), "readdir".into())
        );
        let missing_parent = read_one(&root, schema::fs::READ_LIST, 0, &[b"gone", b"x"]);
        assert_eq!(
            record_os(&missing_parent),
            (libc::ENOENT, "ENOENT".into(), "readdir".into())
        );
        // Older question kinds keep empty failure content.
        let old = read_one(&root, schema::fs::READ_STAT, 0, &[b"d", b"gone"]);
        assert_eq!(old.status, schema::core::status::NOT_FOUND);
        assert!(old.content.is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn read_realpath_resolves_every_symlink_inside_the_root() {
        use std::os::unix::fs::symlink;
        let directory = TestDir::new();
        let root = test_root(&directory);
        fs::create_dir(directory.0.join("real")).unwrap();
        fs::write(directory.0.join("real/target.txt"), b"t").unwrap();
        symlink("real", directory.0.join("a")).unwrap();
        symlink("a/target.txt", directory.0.join("b")).unwrap();
        symlink("/", directory.0.join("out")).unwrap();
        let expected = os_path_bytes(&root.path.join("real").join("target.txt"));

        for components in [
            &[&b"b"[..]][..],
            &[b"a", b"target.txt"],
            &[b"real", b"target.txt"],
        ] {
            let record = read_one(&root, schema::fs::READ_REALPATH, 0, components);
            assert_eq!(record.status, schema::core::status::OK);
            assert_eq!(record.content, expected);
        }
        let top = read_one(&root, schema::fs::READ_REALPATH, 0, &[]);
        assert_eq!(top.content, os_path_bytes(&root.path));
        let dir = read_one(&root, schema::fs::READ_REALPATH, 0, &[b"a"]);
        assert_eq!(dir.content, os_path_bytes(&root.path.join("real")));

        let missing = read_one(&root, schema::fs::READ_REALPATH, 0, &[b"a", b"nope"]);
        assert_eq!(missing.status, schema::core::status::NOT_FOUND);
        assert_eq!(
            record_os(&missing),
            (libc::ENOENT, "ENOENT".into(), "realpath".into())
        );
        let escaped = read_one(&root, schema::fs::READ_REALPATH, 0, &[b"out"]);
        assert_eq!(escaped.status, schema::core::status::IO);
        assert!(escaped.content.is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn read_stat_only_follows_unless_no_follow_and_reads_nothing() {
        use std::os::unix::fs::{PermissionsExt, symlink};
        let directory = TestDir::new();
        let root = test_root(&directory);
        let big = File::create(directory.0.join("big")).unwrap();
        big.set_len(5 << 30).unwrap();
        drop(big);
        symlink("big", directory.0.join("link")).unwrap();
        symlink("nowhere", directory.0.join("dangling")).unwrap();
        let locked = directory.0.join("locked");
        fs::write(&locked, b"1234567").unwrap();
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o000)).unwrap();

        let stat = |flags: u64, components: &[&[u8]]| {
            let record = read_one(&root, schema::fs::READ_STAT_ONLY, flags, components);
            assert_eq!(record.status, schema::core::status::OK, "{components:?}");
            wire::StatOnly::decode(&record.content).unwrap()
        };
        let followed = stat(0, &[b"link"]);
        assert_eq!(followed.kind, schema::fs::ENTRY_FILE as u8);
        assert_eq!(followed.size, 5 << 30);
        assert_eq!(followed.mode & 0o170000, 0o100000);
        let link = stat(schema::fs::READ_NO_FOLLOW, &[b"link"]);
        assert_eq!(link.kind, schema::fs::ENTRY_SYMLINK as u8);
        assert_eq!(link.size, 3);
        assert_eq!(stat(0, &[]).kind, schema::fs::ENTRY_DIRECTORY as u8);
        // Unreadable content does not matter: nothing is opened.
        let unreadable = stat(0, &[b"locked"]);
        assert_eq!((unreadable.size, unreadable.mode & 0o777), (7, 0));
        assert_eq!(
            stat(schema::fs::READ_NO_FOLLOW, &[b"dangling"]).kind,
            schema::fs::ENTRY_SYMLINK as u8
        );
        let dangling = read_one(&root, schema::fs::READ_STAT_ONLY, 0, &[b"dangling"]);
        assert_eq!(dangling.status, schema::core::status::NOT_FOUND);
        assert_eq!(
            record_os(&dangling),
            (libc::ENOENT, "ENOENT".into(), "stat".into())
        );
        let not_dir = read_one(
            &root,
            schema::fs::READ_STAT_ONLY,
            schema::fs::READ_NO_FOLLOW,
            &[b"big", b"x"],
        );
        assert_eq!(
            record_os(&not_dir),
            (libc::ENOTDIR, "ENOTDIR".into(), "lstat".into())
        );
        // Asked of the old STAT, the same big file would be hashed in full.
        assert!(wire::Limits::HARD.supports(schema::fs::CAPABILITY_FLAGS));
    }

    #[cfg(unix)]
    fn sealed_stage(root: &Arc<Root>, components: &[&[u8]], mode: u32, bytes: &[u8]) -> Stage {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let staging = std::env::temp_dir().join(format!(
            "yas-fs-in-place-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::write(&staging, bytes).unwrap();
        let mut hasher = blake3::Hasher::new();
        hasher.update(bytes);
        Stage {
            root: root.clone(),
            path: path(components),
            precondition: wire::Precondition::Any,
            flags: schema::fs::STAGE_IN_PLACE as u16,
            mode,
            byte_len: bytes.len() as u64,
            content_hash: *blake3::hash(bytes).as_bytes(),
            temp_path: staging,
            file: None,
            hasher,
            received: bytes.len() as u64,
            sealed: true,
        }
    }

    /// An in-place write of `bytes` to `components` with `mode` under
    /// `operation_id`, answering the content hash it reports.
    #[cfg(unix)]
    type WriteInPlace =
        dyn Fn(&Arc<Root>, &[&[u8]], u32, &[u8], [u8; 16]) -> Result<[u8; 32], Error>;

    #[cfg(unix)]
    #[test]
    fn stage_in_place_keeps_the_inode_and_writes_through_symlinks() {
        in_place_keeps_the_inode_and_writes_through_symlinks(
            &|root, components, mode, bytes, id| {
                let stage = sealed_stage(root, components, mode, bytes);
                commit_stage(stage, id, schema::fs::COMMIT_SYNC_DATA as u16)
                    .map(|result| result.content_hash)
            },
        );
    }

    #[cfg(unix)]
    #[test]
    fn apply_in_place_writes_as_commit_in_place_does() {
        in_place_keeps_the_inode_and_writes_through_symlinks(
            &|root, components, mode, bytes, id| {
                let item = wire::ApplyItem::WriteInline {
                    path: path(components),
                    precondition: wire::Precondition::Any,
                    create_parents: false,
                    mode,
                    content: bytes.to_vec(),
                    in_place: true,
                };
                let entry = apply_one(root, id, &item)?;
                assert_eq!(entry.path, path(components));
                Ok(entry_hash(&entry).unwrap())
            },
        );
    }

    #[cfg(unix)]
    #[test]
    fn an_apply_in_place_onto_a_directory_is_a_conflict_saying_eisdir() {
        let directory = TestDir::new();
        let root = test_root(&directory);
        fs::create_dir(directory.0.join("dir")).unwrap();
        fs::write(directory.0.join("file"), b"old").unwrap();
        let write = |name: &[u8], in_place| wire::ApplyItem::WriteInline {
            path: path(&[name]),
            precondition: wire::Precondition::Any,
            create_parents: false,
            mode: 0,
            content: b"x".to_vec(),
            in_place,
        };
        let result = apply_items(
            &root,
            [9; 16],
            &[
                write(b"file", true),
                write(b"dir", true),
                write(b"dir", false),
            ],
        )
        .unwrap();
        let statuses: Vec<u16> = result.items.iter().map(|item| item.status).collect();
        assert_eq!(
            statuses,
            [
                schema::core::status::OK,
                schema::core::status::CONFLICT,
                schema::core::status::CONFLICT
            ]
        );
        assert_eq!(fs::read(directory.0.join("file")).unwrap(), b"x");
        // The in-place write says EISDIR, as COMMIT's; the replacing write
        // keeps its bare conflict.
        let os_errors = result.os_errors().unwrap();
        assert_eq!(os_errors.len(), 1);
        assert_eq!(os_errors[0].0, 1);
        assert_eq!(
            (
                os_errors[0].1.name.as_str(),
                os_errors[0].1.operation.as_str()
            ),
            ("EISDIR", "open")
        );
        // Creating parents is never in place.
        let item = wire::ApplyItem::WriteInline {
            path: path(&[b"new", b"file"]),
            precondition: wire::Precondition::Any,
            create_parents: true,
            mode: 0,
            content: b"x".to_vec(),
            in_place: true,
        };
        assert!(matches!(
            apply_one(&root, [10; 16], &item).unwrap_err().kind(),
            Error::Invalid(_)
        ));
    }

    #[cfg(unix)]
    fn in_place_keeps_the_inode_and_writes_through_symlinks(write: &WriteInPlace) {
        use std::os::unix::fs::{MetadataExt, PermissionsExt, symlink};
        let directory = TestDir::new();
        let root = Arc::new(test_root(&directory));
        let target = directory.0.join("target.txt");
        fs::write(&target, b"old and longer contents").unwrap();
        fs::set_permissions(&target, fs::Permissions::from_mode(0o640)).unwrap();
        let inode = fs::metadata(&target).unwrap().ino();
        symlink("target.txt", directory.0.join("link")).unwrap();

        let hash = write(&root, &[b"link"], 0o600, b"new", [4; 16]).unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"new");
        let metadata = fs::metadata(&target).unwrap();
        assert_eq!(metadata.ino(), inode);
        assert_eq!(metadata.permissions().mode() & 0o7777, 0o640);
        assert!(
            fs::symlink_metadata(directory.0.join("link"))
                .unwrap()
                .file_type()
                .is_symlink()
        );
        assert_eq!(hash, *blake3::hash(b"new").as_bytes());
        assert_eq!(
            root.operation_echoes
                .lock()
                .unwrap()
                .get(&path(&[b"target.txt"])),
            Some(&[4; 16])
        );

        // A new file is created where it is named, without a temporary.
        write(&root, &[b"fresh"], 0, b"fresh bytes", [5; 16]).unwrap();
        assert_eq!(fs::read(directory.0.join("fresh")).unwrap(), b"fresh bytes");
        // Through a dangling symlink, the file it names is created.
        symlink("made-by-link", directory.0.join("pending")).unwrap();
        write(&root, &[b"pending"], 0, b"via link", [6; 16]).unwrap();
        assert_eq!(
            fs::read(directory.0.join("made-by-link")).unwrap(),
            b"via link"
        );

        // A write-only file is written without being read back.
        let write_only = directory.0.join("write-only");
        fs::write(&write_only, b"previous").unwrap();
        fs::set_permissions(&write_only, fs::Permissions::from_mode(0o200)).unwrap();
        let hash = write(&root, &[b"write-only"], 0, b"blind", [11; 16]).unwrap();
        assert_eq!(hash, *blake3::hash(b"blind").as_bytes());
        let metadata = fs::metadata(&write_only).unwrap();
        assert_eq!(
            (metadata.permissions().mode() & 0o7777, metadata.len()),
            (0o200, 5)
        );
        fs::set_permissions(&write_only, fs::Permissions::from_mode(0o600)).unwrap();
        assert_eq!(fs::read(&write_only).unwrap(), b"blind");

        fs::create_dir(directory.0.join("dir")).unwrap();
        symlink("dir", directory.0.join("dir-link")).unwrap();
        for components in [&[&b"dir"[..]][..], &[b"dir-link"]] {
            let error = write(&root, components, 0, b"x", [7; 16]).unwrap_err();
            assert!(matches!(error.kind(), Error::Conflict(_)));
            assert_eq!(os_of(&error), (libc::EISDIR, "EISDIR", "open"));
        }
        let error = write(&root, &[b"nope", b"file"], 0, b"x", [8; 16]).unwrap_err();
        assert_eq!(*error.kind(), Error::NotFound);
        assert_eq!(os_of(&error), (libc::ENOENT, "ENOENT", "open"));
        let error = write(&root, &[b"target.txt", b"file"], 0, b"x", [10; 16]).unwrap_err();
        assert_eq!(os_of(&error), (libc::ENOTDIR, "ENOTDIR", "open"));
    }

    #[test]
    fn grep_default_per_file_cap_keeps_every_match_across_pages() {
        let directory = TestDir::new();
        fs::write(
            directory.0.join("many.txt"),
            b"needle one\nneedle two\nneedle three\n",
        )
        .unwrap();
        let root = test_root(&directory);
        let mut cursor = Vec::new();
        let mut lines = Vec::new();
        loop {
            let page = grep_root(
                &root,
                &wire::Grep {
                    root_handle: 1,
                    flags: 0,
                    max_results: 2,
                    max_per_file: 0,
                    query: b"needle".to_vec(),
                    cursor,
                    initial_receive_credit: 0,
                    extensions: Extensions::default(),
                },
            )
            .unwrap();
            lines.extend(page.records.iter().filter_map(|record| match record {
                wire::QueryRecord::GrepMatch(found) => Some(found.line),
                _ => None,
            }));
            if page.next_cursor.is_empty() {
                break;
            }
            cursor = page.next_cursor;
        }
        assert_eq!(lines, [0, 1, 2]);
    }

    #[test]
    fn grep_match_positions_follow_lines_across_pages() {
        let directory = TestDir::new();
        fs::write(
            directory.0.join("lines.txt"),
            b"one needle\r\ntwo needle needle\nneedle\nthree\nlast needle\r",
        )
        .unwrap();
        let root = test_root(&directory);
        let grep = |flags: u16, query: &[u8], max_results: u16| {
            let mut cursor = Vec::new();
            let mut found = Vec::new();
            loop {
                let page = grep_root(
                    &root,
                    &wire::Grep {
                        root_handle: 1,
                        flags,
                        max_results,
                        max_per_file: 0,
                        query: query.to_vec(),
                        cursor,
                        initial_receive_credit: 0,
                        extensions: Extensions::default(),
                    },
                )
                .unwrap();
                found.extend(page.records.into_iter().filter_map(|record| match record {
                    wire::QueryRecord::GrepMatch(m) => {
                        Some((m.line, m.column, m.end_line, m.end_column, m.text))
                    }
                    _ => None,
                }));
                if page.next_cursor.is_empty() {
                    return found;
                }
                cursor = page.next_cursor;
            }
        };
        let expected = [
            (0, 4, 0, 10, "one needle"),
            (1, 4, 1, 10, "two needle needle"),
            (1, 11, 1, 17, "two needle needle"),
            (2, 0, 2, 6, "needle"),
            (4, 5, 4, 11, "last needle\r"),
        ]
        .map(|(line, column, end_line, end_column, text)| {
            (line, column, end_line, end_column, text.to_owned())
        });
        assert_eq!(grep(0, b"needle", 0), expected);
        assert_eq!(grep(0, b"needle", 2), expected);
        assert_eq!(
            grep(schema::fs::GREP_REGEX as u16, b"needle\nthree", 0),
            [(2, 0, 3, 5, "needle".to_owned())]
        );
    }

    #[test]
    fn grep_and_search_prune_git_metadata_unless_ignored_paths_are_included() {
        let directory = TestDir::new();
        fs::create_dir(directory.0.join(".git")).unwrap();
        fs::write(directory.0.join(".git").join("config"), b"needle\n").unwrap();
        fs::write(directory.0.join(".env"), b"needle\n").unwrap();
        let root = test_root(&directory);
        let grep = |flags: u16| {
            grep_root(
                &root,
                &wire::Grep {
                    root_handle: 1,
                    flags,
                    max_results: 0,
                    max_per_file: 0,
                    query: b"needle".to_vec(),
                    cursor: Vec::new(),
                    initial_receive_credit: 0,
                    extensions: Extensions::default(),
                },
            )
            .unwrap()
            .records
            .into_iter()
            .filter_map(|record| match record {
                wire::QueryRecord::GrepFile(file) => Some((path_flat(&file.path), file.flags)),
                _ => None,
            })
            .collect::<Vec<_>>()
        };
        assert_eq!(grep(0), [(b".env".to_vec(), 0)]);
        assert_eq!(
            grep(schema::fs::GREP_INCLUDE_IGNORED as u16),
            [
                (b".env".to_vec(), 0),
                (
                    b".git/config".to_vec(),
                    schema::fs::QUERY_GREP_FILE_IGNORED as u16
                ),
            ]
        );
        let paths = enumerate_paths(&root, false).unwrap();
        assert!(
            paths
                .iter()
                .all(|(path, _, _)| path.components.first().map(Vec::as_slice) != Some(b".git"))
        );
    }
}
