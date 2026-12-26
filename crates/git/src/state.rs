//! The `GIT_STATE` engine (docs/design/git.md): one thread per watched
//! repository owning the mutable-state stream. Engines are shared across
//! opens — a crate-level registry keyed by canonical gitdir attaches every
//! `start_state` of one repo to the same engine, so N opens cost one
//! thread, one repository handle, and one set of watchers. The engine cuts
//! each status selection once with its own budgets, sharing HEAD and stat
//! caches, and runs at the minimum requested settle window; per-open state
//! (requested flags, ack window, identical-snapshot suppression) lives on
//! each subscriber, whose snapshot uses its selected status segment. Every
//! snapshot is complete — the client obligation is "replace the map" —
//! and pacing is coalescing per subscriber: at most one snapshot in
//! flight, the latest state wins once acked.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError, SyncSender};
use std::sync::{Arc, Condvar, Mutex, OnceLock, Weak};
use std::time::{Duration, Instant};

use crate::model::{
    GIT_CLOSED_BACKEND_FAILED, GIT_CLOSED_RESOURCE_LIMIT, GIT_HEAD_DETACHED, GIT_HEAD_UNBORN,
    GIT_OID_NONE, GIT_OP_BISECT, GIT_OP_CHERRY_PICK, GIT_OP_MERGE, GIT_OP_REBASE, GIT_OP_REVERT,
    GIT_REF_PEELED_VALID, GIT_REF_SYMBOLIC, GIT_REMOTE_DEFAULT, GIT_STATE_REFS_TRUNCATED,
    GIT_STATE_STATUS_TRUNCATED, GIT_UPSTREAM_COUNTS_VALID, GIT_UPSTREAM_GONE, GitStateRecord,
    OwnedGitStateRecord, push_git_state_record,
};

use crate::native::{ClosedReason, StateEvent, StateSink};
use crate::{Budgets, RepoHandle, oid_bytes};

/// `GIT_CLOSED` reason for a native-watch arming failure: resource limit
/// for descriptor/watch exhaustion, backend failure otherwise.
fn watch_close_reason(err: &notify::Error) -> u8 {
    match &err.kind {
        notify::ErrorKind::MaxFilesWatch => GIT_CLOSED_RESOURCE_LIMIT,
        notify::ErrorKind::Io(e) => match e.raw_os_error() {
            Some(23) | Some(24) | Some(28) => GIT_CLOSED_RESOURCE_LIMIT,
            _ => GIT_CLOSED_BACKEND_FAILED,
        },
        _ => GIT_CLOSED_BACKEND_FAILED,
    }
}

fn closed_reason(reason: u8) -> ClosedReason {
    match reason {
        GIT_CLOSED_RESOURCE_LIMIT => ClosedReason::ResourceLimit,
        _ => ClosedReason::BackendFailed,
    }
}

/// Push one watch event without ever blocking the notify thread: a full
/// queue coalesces to the rescan path, since the events that did not fit
/// are unknowable.
fn queue_event(tx: &SyncSender<EngineMsg>, overflow: &AtomicBool, msg: EngineMsg) {
    if tx.try_send(msg).is_err() {
        queue_rescan(tx, overflow);
    }
}

/// Record one lost-events signal (queue overflow, `IN_Q_OVERFLOW`, a
/// backend error): the first loss queues the rescan — an empty path set,
/// `handle_event`'s "unattributable" shape — and later losses only keep
/// the flag the engine checks every pass, since one rescan covers any
/// number of losses.
fn queue_rescan(tx: &SyncSender<EngineMsg>, overflow: &AtomicBool) {
    if !overflow.swap(true, Ordering::Relaxed) {
        let _ = tx.try_send(EngineMsg::Event { paths: Vec::new() });
    }
}

/// Per-open state-stream options (`GIT_OPEN` flags + settle windows).
#[derive(Clone, Debug)]
pub struct StateOptions {
    /// Emit `GIT_STATE` snapshots. False for a log-only open made
    /// solely to drive `GIT_LOG_WATCH` subscriptions.
    pub wants_state: bool,
    pub status: bool,
    pub untracked: bool,
    pub ignored: bool,
    pub tracking: bool,
    /// Emit one `STATE_REMOTE` record per configured remote.
    pub remotes: bool,
    /// Ref prefixes to watch; empty watches every ref.
    pub ref_prefixes: Vec<String>,
    pub refs_latency: Duration,
    pub status_latency: Duration,
}

impl Default for StateOptions {
    fn default() -> Self {
        StateOptions {
            wants_state: true,
            status: false,
            untracked: false,
            ignored: false,
            tracking: false,
            remotes: false,
            ref_prefixes: Vec::new(),
            refs_latency: crate::env_latency("YAS_GIT_REFS_LATENCY_MS", 50, 1000),
            status_latency: crate::env_latency("YAS_GIT_STATUS_LATENCY_MS", 500, 10_000),
        }
    }
}

/// Cumulative status classes. Each selection has an independent entry and
/// scan budget, so a broader subscriber cannot crowd out a narrower one.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum StatusSelection {
    Tracked,
    Untracked,
    Ignored,
}

impl StateOptions {
    fn status_selection(&self) -> StatusSelection {
        if !self.untracked {
            StatusSelection::Tracked
        } else if !self.ignored {
            StatusSelection::Untracked
        } else {
            StatusSelection::Ignored
        }
    }
}

enum EngineMsg {
    Attach {
        sub_id: u64,
        opts: StateOptions,
        sink: StateSink,
    },
    Detach {
        sub_id: u64,
    },
    Ack {
        sub_id: u64,
        state_id: u32,
    },
    /// Raw watcher event paths, classified on the engine thread (where the
    /// exclude stack lives). An empty path set is the coalesced rescan
    /// signal: queue overflow or a backend loss event.
    Event {
        paths: Vec<PathBuf>,
    },
    Stop,
}

// ---------------------------------------------------------------------------
// Engine registry: one engine per canonical gitdir, refcounted by handles
// ---------------------------------------------------------------------------

/// Engine inbox capacity. Watch events arrive in bursts — a build touches
/// thousands of files — but the notify callback never blocks: a full queue
/// coalesces to one rescan ([`queue_event`]), so the queue only has to
/// absorb a burst, not a build.
const ENGINE_INBOX: usize = 4096;

/// Live engines by canonical gitdir. Handles hold the strong refs, so the
/// map never keeps an engine alive on its own.
type EngineRegistry = Mutex<HashMap<PathBuf, Weak<EngineRef>>>;

fn engines() -> &'static EngineRegistry {
    static ENGINES: OnceLock<EngineRegistry> = OnceLock::new();
    ENGINES.get_or_init(Default::default)
}

/// The shared engine's inbox plus its registry key. Every `StateHandle`
/// holds one; the last drop is the teardown edge.
struct EngineRef {
    tx: SyncSender<EngineMsg>,
    key: Arc<PathBuf>,
    observers: yas_fssync::backend::EventObservers,
}

impl Drop for EngineRef {
    fn drop(&mut self) {
        // Last subscriber out (docs/design/git.md: refcounted teardown):
        // clear the registry slot — unless a fresh engine already replaced
        // it — then stop the thread; the watchers drop with it.
        {
            let mut reg = engines().lock().unwrap();
            if let Some(slot) = reg.get(self.key.as_ref())
                && slot.upgrade().is_none()
            {
                reg.remove(self.key.as_ref());
            }
        }
        let _ = self.tx.send(EngineMsg::Stop);
    }
}

/// Live `StateHandle` count on the shared engine for `gitdir` — `None`
/// when no engine exists. Test/diagnostic hook.
#[doc(hidden)]
pub fn debug_engine_refs(gitdir: &Path) -> Option<usize> {
    let reg = engines().lock().unwrap();
    let engine = reg.get(gitdir)?.upgrade()?;
    // Minus this function's own upgraded ref.
    Some(Arc::strong_count(&engine) - 1)
}

/// Full status-pipeline runs for the engine keyed by canonical `gitdir`;
/// memo hits and ignore-filtered watch events do not count.
/// Test/diagnostic hook.
#[doc(hidden)]
pub fn debug_status_recomputes(gitdir: &Path) -> u64 {
    status_recomputes()
        .lock()
        .unwrap()
        .get(gitdir)
        .copied()
        .unwrap_or(0)
}

fn status_recomputes() -> &'static Mutex<HashMap<PathBuf, u64>> {
    static COUNTS: OnceLock<Mutex<HashMap<PathBuf, u64>>> = OnceLock::new();
    COUNTS.get_or_init(Default::default)
}

/// The engine's armed per-directory worktree watch set for the repo keyed
/// by canonical `gitdir` (the same registry key), `None` before the first
/// arm. Test/diagnostic hook.
#[doc(hidden)]
pub fn debug_worktree_watches(gitdir: &Path) -> Option<Vec<PathBuf>> {
    worktree_watch_sets().0.lock().unwrap().get(gitdir).cloned()
}

/// Blocks until the engine publishes a watch set for `gitdir` that
/// satisfies `done`, or `timeout` passes. Returns whether `done` held.
/// Test/diagnostic hook.
#[doc(hidden)]
pub fn debug_wait_worktree_watches(
    gitdir: &Path,
    timeout: Duration,
    mut done: impl FnMut(&[PathBuf]) -> bool,
) -> bool {
    let (sets, published) = worktree_watch_sets();
    let (_sets, result) = published
        .wait_timeout_while(sets.lock().unwrap(), timeout, |sets| {
            !done(sets.get(gitdir).map_or(&[], Vec::as_slice))
        })
        .unwrap();
    !result.timed_out()
}

type WatchSets = (Mutex<HashMap<PathBuf, Vec<PathBuf>>>, Condvar);

fn worktree_watch_sets() -> &'static WatchSets {
    static SETS: OnceLock<WatchSets> = OnceLock::new();
    SETS.get_or_init(Default::default)
}

/// Handle to one open's subscription on the shared state engine; dropping
/// it detaches, and the last detach stops the engine.
pub struct StateHandle {
    engine: Arc<EngineRef>,
    sub_id: u64,
}

impl StateHandle {
    pub fn observe_events(
        &self,
        callback: Box<yas_fssync::backend::EventCallback>,
    ) -> yas_fssync::backend::EventObserver {
        self.engine.observers.observe(callback)
    }

    pub fn ack(&self, state_id: u32) {
        let _ = self.engine.tx.send(EngineMsg::Ack {
            sub_id: self.sub_id,
            state_id,
        });
    }

    /// Detach this open from the shared engine; the engine (and its
    /// watchers) stop when the last open detaches.
    pub fn stop(&self) {
        let _ = self.engine.tx.send(EngineMsg::Detach {
            sub_id: self.sub_id,
        });
    }
}

impl Drop for StateHandle {
    fn drop(&mut self) {
        let _ = self.engine.tx.send(EngineMsg::Detach {
            sub_id: self.sub_id,
        });
        // `engine` drops after this: the last handle's EngineRef drop is
        // what stops the thread.
    }
}

impl RepoHandle {
    /// Attach to the repo's shared state engine, spawning it on first
    /// attach: an immediate first snapshot, then snapshots after settled
    /// changes, at most one unacked per open.
    pub(crate) fn start_state(&self, mut opts: StateOptions, sink: StateSink) -> StateHandle {
        use std::sync::atomic::{AtomicU64, Ordering};
        static NEXT_SUB: AtomicU64 = AtomicU64::new(1);
        static NEXT_ENGINE: AtomicU64 = AtomicU64::new(1);
        let sub_id = NEXT_SUB.fetch_add(1, Ordering::Relaxed);
        // Match against the engine's reversibly escaped record names
        // and share a selection across equivalent prefix lists.
        for prefix in &mut opts.ref_prefixes {
            *prefix = crate::escape_bstr(prefix.as_bytes());
        }
        opts.ref_prefixes.sort();
        opts.ref_prefixes.dedup();
        let mut attach = EngineMsg::Attach { sub_id, opts, sink };
        let mut reg = engines().lock().unwrap();
        if let Some(engine) = reg.get(self.gitdir.as_ref()).and_then(Weak::upgrade) {
            match engine.tx.send(attach) {
                Ok(()) => return StateHandle { engine, sub_id },
                // The engine thread is gone (panic): replace it below.
                Err(std::sync::mpsc::SendError(msg)) => attach = msg,
            }
        }
        let (tx, rx) = std::sync::mpsc::sync_channel(ENGINE_INBOX);
        let engine = Arc::new(EngineRef {
            tx,
            key: self.gitdir.clone(),
            observers: Default::default(),
        });
        reg.insert((*self.gitdir).clone(), Arc::downgrade(&engine));
        drop(reg);
        // Queued before the thread starts, so the first message the engine
        // sees is this subscriber.
        let _ = engine.tx.send(attach);
        let watch_tx = engine.tx.clone();
        let observers = engine.observers.clone();
        let handle = self.clone();
        let seq = NEXT_ENGINE.fetch_add(1, Ordering::Relaxed);
        std::thread::Builder::new()
            .name(format!("yas-git-state-{seq}"))
            .spawn(move || Engine::new(handle).run(rx, watch_tx, observers))
            .expect("spawn git state engine");
        StateHandle { engine, sub_id }
    }
}

// ---------------------------------------------------------------------------
// The engine proper
// ---------------------------------------------------------------------------

/// One open's view of the shared engine: its requested flags, its own ack
/// window and id sequence, its own identical-snapshot suppression, and
/// its own log subscriptions (log ids are client-assigned per open).
struct Subscriber {
    opts: StateOptions,
    sink: StateSink,
    next_state_id: u32,
    /// The one in-flight `GIT_STATE` snapshot id, if any.
    unacked: Option<u32>,
    /// Needs a (re-)send once the ack window frees.
    pending: bool,
    /// The last sent `(flags, records)`: a byte-identical snapshot is not
    /// re-sent and burns no state_id.
    last_sent: Option<(u8, Vec<OwnedGitStateRecord>)>,
    /// Sink dead or closed server-side; reaped after the current pass.
    gone: bool,
}

/// The live subscriber demands. Refs and status each have a separate
/// collection budget for every distinct selection.
#[derive(Clone, PartialEq, Eq, Default)]
struct Demand {
    status: BTreeSet<StatusSelection>,
    tracking: bool,
    remotes: bool,
    /// One selection per set of prefixes. An empty set watches all refs.
    ref_prefixes: BTreeSet<Vec<String>>,
}

/// Overlapping filters share the owned ref names and peeled IDs.
#[derive(Default)]
struct RefSelection {
    records: Vec<(u8, Rc<OwnedGitStateRecord>)>,
    truncated: bool,
}

#[derive(Default)]
struct Tracking {
    common: Vec<OwnedGitStateRecord>,
    /// Upstreams past the shared scan limit belong only to watches
    /// whose own selection includes the corresponding local branch.
    extra: HashMap<String, OwnedGitStateRecord>,
}

/// One computed snapshot, assembled per subscriber from shared segments.
struct Parts {
    /// HEAD/op/pseudo-ref/stash/worktree records go to every subscriber.
    base: Vec<OwnedGitStateRecord>,
    refs: BTreeMap<Vec<String>, RefSelection>,
    /// UPSTREAM records; present when any subscriber wants TRACKING.
    tracking: Option<Tracking>,
    /// STATE_REMOTE records; present when any subscriber wants REMOTES.
    remotes: Option<Vec<OwnedGitStateRecord>>,
    /// STATUS records and truncation, independently bounded per selection.
    status: BTreeMap<StatusSelection, (Vec<OwnedGitStateRecord>, bool)>,
    /// The demand the segments were computed under.
    demand: Demand,
}

/// The armed native watches. The per-directory worktree watch already
/// covers a gitdir living inside the worktree, so while it is up the
/// targeted gitdir watches are dropped rather than double-watching the
/// `.git` subtree.
struct Arms {
    /// Edited through `paths_mut` batches, never one path at a time: on
    /// FSEvents every single-path `watch`/`unwatch` tears the stream down
    /// and registers a new one with `fseventsd`, a synchronous mach
    /// round-trip. A first arm of a small repo touches ~28 paths, so
    /// per-path editing paid ~28 registrations before the first snapshot
    /// (and one machine measured 0.6s each, turning that into ~18s).
    /// `paths_mut` collapses a reconcile pass into one registration;
    /// inotify and kqueue have no batching to do, and notify's default
    /// implementation there is the same per-path calls as before. A batch
    /// stops the stream when it opens, so one is only opened when the pass
    /// really has a path to add or drop.
    watcher: notify::RecommendedWatcher,
    /// Targeted gitdir/common paths currently armed; empty while the
    /// worktree watch covers them.
    gitdir_paths: Vec<PathBuf>,
    /// Directories outside every root above, armed because they hold an
    /// ignore source the status pipeline reads (today: the user's global
    /// ignore file). Never covered by the other two by construction —
    /// [`Engine::ignore_watch_dirs`] excludes anything under them — so
    /// these arm once and are only re-armed when the configured path moves.
    ignore_paths: Vec<PathBuf>,
    /// `<common>/worktrees` while it is armed, `None` while it does not
    /// exist. Its own slot rather than a `gitdir_paths` entry because it
    /// has to be re-checked every pass: the directory is created by the
    /// *first* `git worktree add`, long after `arm_gitdir` has run once and
    /// latched, and without a re-arm every later add would go unseen.
    worktrees_path: Option<PathBuf>,
    /// The worktree watch is up (a status subscriber exists).
    worktree: bool,
    /// Worktree directories armed one at a time (`NonRecursive`), the root
    /// included, so an ignored subtree costs no descriptor — the whole
    /// point on inotify, where a recursive watch is one descriptor per
    /// directory whether or not git status can ever see it. Ordered,
    /// because disarming is always a *subtree*: `Path`'s component-wise
    /// ordering puts a directory's descendants immediately after it, so a
    /// range query finds them (the same trick `yas_fssync`'s `Watches`
    /// uses).
    worktree_dirs: BTreeSet<PathBuf>,
    /// Whether the armed set was cut with ignore pruning on. An IGNORED
    /// open surfaces ignored files, so their directories can affect status
    /// and nothing is pruned; a demand change past this re-walks.
    worktree_pruned: bool,
    /// The set may have drifted from the tree — directory churn, a rescan,
    /// an ignore-source edit — so reconcile on the next `sync_watches`.
    worktree_stale: bool,
    /// The index the pruned set was cut against. Tracked paths are pruning
    /// exceptions, and the status pipeline notices a moved index by this
    /// same fingerprint (`StatusMemo`) on any settle, not only on the
    /// index's own event: FSEvents can deliver `index.lock` before the
    /// rename's `index`, so a snapshot could show a force-added path whose
    /// directory is not watched yet. Comparing it before every snapshot
    /// keeps the set at least as fresh as the status it goes with.
    worktree_index: Option<FileSig>,
    /// Changed since the last debug-hook publish.
    watch_set_changed: bool,
    /// The native stream was torn down and re-registered during this pass,
    /// so whatever changed while it was down raised no event; cleared by
    /// [`Engine::sync_watches`] once that window is accounted for.
    stream_rebuilt: bool,
}

struct Engine {
    repo: RepoHandle,
    /// Engine-thread repository, refreshed with the shared handle on
    /// config changes so queries and state use the same settings.
    local: gix::Repository,
    local_stale: bool,
    /// Per-open subscribers, keyed by attach id.
    subs: HashMap<u64, Subscriber>,
    /// Effective settle windows: the minimum across subscribers
    /// (docs/design/git.md: "runs at the minimum requested window and
    /// coalesces for slower clients").
    refs_latency: Duration,
    status_latency: Duration,
    /// Earliest settle deadline for a pending ref/HEAD/op/stash change.
    refs_due: Option<Instant>,
    /// Earliest settle deadline for a pending worktree-status change. Kept
    /// separate so a slow status window never delays a ref/HEAD update —
    /// the snapshot fires at whichever deadline comes first.
    status_due: Option<Instant>,
    /// The worktree side changed: the status pipeline must recompute. A
    /// pure ref settle leaves this clear and reuses the previous status
    /// records unless the fingerprinted status inputs (HEAD, index,
    /// info/exclude) moved.
    status_dirty: bool,
    /// The last computed status segments and the inputs they derive from.
    status_memos: BTreeMap<StatusSelection, StatusMemo>,
    /// HEAD-flatten memo and worktree stat cache for the status pipeline.
    status_caches: crate::diffs::StatusCaches,
    /// Ahead/behind memoized by the immutable `(tip, upstream)` oid pair
    /// (docs/design/git.md UPSTREAM); rebuilt each snapshot so pairs no
    /// longer referenced are evicted.
    ahead_behind: HashMap<(gix::ObjectId, gix::ObjectId), (u8, u32, u32)>,
    /// The last computed snapshot segments, shared by every subscriber
    /// until the next settled change (or a demand change).
    parts: Option<Parts>,
    /// Exclude stack for ignore-filtering worktree events; invalidated on
    /// any ignore-source change and rebuilt lazily.
    excludes: Option<gix::worktree::Stack>,
    /// The user's global ignore file, resolved as the status pipeline
    /// resolves it ([`global_excludes_file`]) — for event-path matching
    /// and for the watch that makes those events arrive at all.
    excludes_file: Option<PathBuf>,
    /// Set by the notify callback when an event (or the rescan itself)
    /// could not be queued; the engine loop folds it into one full rescan.
    watch_overflow: Arc<AtomicBool>,
    watch: Option<Arms>,
    /// Set when watching can never work (watcher creation failed): every
    /// current and future subscriber is closed with this reason.
    fatal: Option<u8>,
    gitdir: PathBuf,
    common: PathBuf,
    workdir: Option<PathBuf>,
    /// `config` files under the gitdir roots: events here refresh the
    /// engine repository (upstream mapping, core.excludesFile).
    config_paths: [PathBuf; 3],
    /// `info/exclude` under the gitdir roots: ignore sources.
    exclude_paths: [PathBuf; 2],
}

/// The non-worktree inputs the status pipeline reads, fingerprinted so a
/// ref-side settle only recomputes status when one of them actually
/// moved: HEAD's commit (staged side), the index file (both sides), and
/// `info/exclude` (untracked classification). Worktree `.gitignore`
/// edits arrive as worktree events and set `status_dirty` instead.
struct StatusMemo {
    head: Option<gix::ObjectId>,
    index_sig: Option<FileSig>,
    exclude_sig: Option<FileSig>,
    records: Vec<OwnedGitStateRecord>,
    truncated: bool,
}

/// A file's size + full-precision mtime (+ inode on unix), the same
/// precision bar as the worktree stat cache.
#[derive(Clone, Copy, PartialEq)]
struct FileSig {
    size: u64,
    mtime_s: i64,
    mtime_ns: u32,
    #[cfg(unix)]
    ino: u64,
}

fn file_sig(path: &std::path::Path) -> Option<FileSig> {
    use std::time::UNIX_EPOCH;
    let md = std::fs::symlink_metadata(path).ok()?;
    let disk = md
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())?;
    #[cfg(unix)]
    use std::os::unix::fs::MetadataExt;
    Some(FileSig {
        size: md.len(),
        mtime_s: disk.as_secs() as i64,
        mtime_ns: disk.subsec_nanos(),
        #[cfg(unix)]
        ino: md.ino(),
    })
}

impl Engine {
    fn new(repo: RepoHandle) -> Engine {
        let local = repo.local();
        let gitdir = local.git_dir().to_path_buf();
        let common = local.common_dir().to_path_buf();
        let workdir = local.workdir().map(|p| p.to_path_buf());
        let defaults = StateOptions::default();
        let excludes_file = global_excludes_file(&local);
        let config_paths = [
            gitdir.join("config"),
            common.join("config"),
            gitdir.join("config.worktree"),
        ];
        let exclude_paths = [
            gitdir.join("info").join("exclude"),
            common.join("info").join("exclude"),
        ];
        Engine {
            repo,
            local,
            local_stale: false,
            subs: HashMap::new(),
            refs_latency: defaults.refs_latency,
            status_latency: defaults.status_latency,
            refs_due: None,
            status_due: None,
            status_dirty: true,
            status_memos: BTreeMap::new(),
            status_caches: Default::default(),
            ahead_behind: Default::default(),
            parts: None,
            excludes: None,
            excludes_file,
            watch_overflow: Arc::new(AtomicBool::new(false)),
            watch: None,
            fatal: None,
            gitdir,
            common,
            workdir,
            config_paths,
            exclude_paths,
        }
    }

    fn run(
        mut self,
        rx: Receiver<EngineMsg>,
        watch_tx: SyncSender<EngineMsg>,
        observers: yas_fssync::backend::EventObservers,
    ) {
        // Serve the attaches queued before this thread started, so the
        // watch set is armed against real subscriber demand in one pass
        // (see `sync_watches`) rather than armed broadly and narrowed.
        // Arming stays ahead of the first snapshot: a change landing
        // between the two would raise no event and leave state stale.
        while let Ok(msg) = rx.try_recv() {
            if self.handle_msg(msg) {
                return;
            }
        }
        if let Err(reason) = self.arm_watcher(watch_tx, observers) {
            // Watching can never work — state would silently go stale, so
            // every subscriber (present and future) is closed with the
            // reason. The thread stays to answer attaches until the last
            // handle detaches.
            self.fatal = Some(reason);
            self.close_all(reason);
        }
        loop {
            // Events dropped to a full queue (or an unqueueable rescan)
            // coalesce here into one full rescan: both sides dirty, watch
            // set reconciled.
            if self.watch_overflow.swap(false, Ordering::Relaxed) {
                self.handle_event(&[]);
            }
            let now = Instant::now();
            // Fire elapsed settle timers. A ref change invalidates the
            // shared snapshot; a status change additionally dirties the
            // status pipeline.
            if self.refs_due.is_some_and(|d| now >= d) {
                self.refs_due = None;
                self.parts = None;
                for sub in self.subs.values_mut() {
                    sub.pending = true;
                }
            }
            if self.status_due.is_some_and(|d| now >= d) {
                self.status_due = None;
                self.parts = None;
                self.status_dirty = true;
                for sub in self.subs.values_mut() {
                    sub.pending = true;
                }
            }
            self.reap();
            // Watches reconcile before the snapshot is cut, so a change
            // landing right after the cut still raises an event.
            self.sync_watches();
            self.emit_states();
            let timeout = match [self.refs_due, self.status_due].into_iter().flatten().min() {
                Some(due) => due.saturating_duration_since(Instant::now()),
                None => Duration::from_secs(3600),
            };
            match rx.recv_timeout(timeout) {
                Ok(msg) => {
                    if self.handle_msg(msg) {
                        return;
                    }
                    // Drain whatever else queued (event bursts) before the
                    // next compute pass.
                    while let Ok(msg) = rx.try_recv() {
                        if self.handle_msg(msg) {
                            return;
                        }
                    }
                }
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => return,
            }
        }
    }

    /// Returns true when the engine must stop.
    fn handle_msg(&mut self, msg: EngineMsg) -> bool {
        match msg {
            EngineMsg::Attach { sub_id, opts, sink } => {
                if let Some(reason) = self.fatal {
                    let mut sink = sink;
                    let _ = sink(StateEvent::Closed(closed_reason(reason)));
                    return false;
                }
                self.subs.insert(
                    sub_id,
                    Subscriber {
                        opts,
                        sink,
                        next_state_id: 1,
                        unacked: None,
                        pending: true,
                        last_sent: None,
                        gone: false,
                    },
                );
                self.subscribers_changed();
            }
            EngineMsg::Detach { sub_id } => {
                if self.subs.remove(&sub_id).is_some() {
                    self.subscribers_changed();
                }
            }
            EngineMsg::Ack { sub_id, state_id } => {
                if let Some(sub) = self.subs.get_mut(&sub_id)
                    && sub.unacked == Some(state_id)
                {
                    sub.unacked = None;
                }
            }
            EngineMsg::Event { paths } => {
                // A queued rescan satisfies the overflow flag standing
                // behind it.
                if paths.is_empty() {
                    self.watch_overflow.store(false, Ordering::Relaxed);
                }
                self.handle_event(&paths);
            }
            EngineMsg::Stop => return true,
        }
        false
    }

    /// Close every attached subscriber with `reason` — the watcher failed
    /// after they attached, so their state can no longer be trusted.
    fn close_all(&mut self, reason: u8) {
        for sub in self.subs.values_mut() {
            let _ = (sub.sink)(StateEvent::Closed(closed_reason(reason)));
            sub.gone = true;
        }
    }

    /// Drop subscribers whose sink died or that were closed. The engine
    /// itself stops only when the last handle detaches (registry
    /// refcount), so a dead client never strands the other opens.
    fn reap(&mut self) {
        if self.subs.values().any(|s| s.gone) {
            self.subs.retain(|_, s| !s.gone);
            self.subscribers_changed();
        }
    }

    /// Effective settle windows: the minimum across subscribers, so the
    /// engine reacts as fast as its fastest client asked; slower clients
    /// coalesce through their own ack windows. Only status-requesting
    /// subscribers vote on the status window — a log-only open's default
    /// must not drag recomputation faster than any status client wants.
    /// Evict inactive status selections immediately: their files may change
    /// while ignore pruning suppresses events, before anyone reattaches.
    fn subscribers_changed(&mut self) {
        let defaults = StateOptions::default();
        self.refs_latency = self
            .subs
            .values()
            .map(|s| s.opts.refs_latency)
            .min()
            .unwrap_or(defaults.refs_latency);
        self.status_latency = self
            .subs
            .values()
            .filter(|s| s.opts.status)
            .map(|s| s.opts.status_latency)
            .min()
            .unwrap_or(defaults.status_latency);
        let demand = self.demand();
        self.status_memos
            .retain(|selection, _| demand.status.contains(selection));
        if self
            .parts
            .as_ref()
            .is_some_and(|parts| parts.demand != demand)
        {
            self.parts = None;
        }
    }

    // -- watches ------------------------------------------------------------

    /// Create the watcher and arm the initial set. `Err(reason)` when the
    /// watcher itself cannot exist.
    fn arm_watcher(
        &mut self,
        tx: SyncSender<EngineMsg>,
        observers: yas_fssync::backend::EventObservers,
    ) -> Result<(), u8> {
        // The dominant gitdir churn (fetch/gc/commit/hash-object) writes
        // under objects/; those events carry no HEAD/ref/status meaning,
        // so drop them before they reach the engine thread.
        let objects = [self.gitdir.join("objects"), self.common.join("objects")];
        let overflow = self.watch_overflow.clone();
        let watcher = yas_fssync::backend::watcher(move |res: notify::Result<notify::Event>| {
            observers.emit(&res);
            // Backend-reported loss (IN_Q_OVERFLOW) and notify errors take
            // the same coalesced path as a full queue.
            let event = match res {
                Ok(event) if !event.need_rescan() => event,
                _ => return queue_rescan(&tx, &overflow),
            };
            // Recomputing status opens `.gitignore`, `HEAD` and the refs it
            // watches; on Linux those opens come back as events, so without
            // this the settle window spins instead of debouncing.
            if yas_fssync::backend::is_read_only_event(&event.kind) {
                return;
            }
            if !event.paths.is_empty()
                && event
                    .paths
                    .iter()
                    .all(|p| objects.iter().any(|o| p.starts_with(o)))
            {
                return;
            }
            queue_event(&tx, &overflow, EngineMsg::Event { paths: event.paths });
        })
        .map_err(|e| watch_close_reason(&e))?;
        self.watch = Some(Arms {
            watcher,
            gitdir_paths: Vec::new(),
            ignore_paths: Vec::new(),
            worktrees_path: None,
            worktree: false,
            worktree_dirs: BTreeSet::new(),
            worktree_pruned: false,
            worktree_stale: false,
            worktree_index: None,
            watch_set_changed: false,
            stream_rebuilt: false,
        });
        // `sync_watches` picks the set: when a status subscriber's
        // recursive worktree watch already covers the gitdir, arming the
        // targeted gitdir watches here would only be undone a moment
        // later, at the cost of a native stream rebuild per path.
        self.sync_watches();
        Ok(())
    }

    /// Non-recursive on the gitdir roots (HEAD, index, MERGE_HEAD…),
    /// recursive on refs/, the sequencer dirs, and `info/` — which holds
    /// `exclude`, an ignore source, and so decides what counts as
    /// untracked. Individual arm failures are tolerated (a missing subdir
    /// simply is not watched); the paths that did arm are recorded so the
    /// set can be dropped when the worktree watch covers it.
    fn arm_gitdir(&mut self) {
        use notify::Watcher as _;
        let dirs = [self.gitdir.clone(), self.common.clone()];
        let Some(arms) = &mut self.watch else {
            return;
        };
        if !arms.gitdir_paths.is_empty() {
            return;
        }
        let Arms {
            watcher,
            gitdir_paths,
            ..
        } = arms;
        let mut paths = watcher.paths_mut();
        for dir in dirs.iter().collect::<std::collections::HashSet<_>>() {
            if paths.add(dir, notify::RecursiveMode::NonRecursive).is_ok() {
                gitdir_paths.push(dir.clone());
            }
            for sub in [
                "refs",
                "rebase-merge",
                "rebase-apply",
                "sequencer",
                "logs/refs",
                "info",
            ] {
                let path = dir.join(sub);
                if path.exists() && paths.add(&path, notify::RecursiveMode::Recursive).is_ok() {
                    gitdir_paths.push(path);
                }
            }
        }
        let _ = paths.commit();
        arms.stream_rebuilt = true;
    }

    fn disarm_gitdir(&mut self) {
        use notify::Watcher as _;
        let Some(arms) = &mut self.watch else {
            return;
        };
        if arms.gitdir_paths.is_empty() {
            return;
        }
        let Arms {
            watcher,
            gitdir_paths,
            ..
        } = arms;
        let mut paths = watcher.paths_mut();
        for path in gitdir_paths.drain(..) {
            let _ = paths.remove(&path);
        }
        let _ = paths.commit();
        arms.stream_rebuilt = true;
    }

    /// True when the worktree watch already delivers gitdir events (the
    /// `.git` directory lives inside the worktree, and the per-directory
    /// arming never prunes the gitdir subtree).
    fn gitdir_covered(&self) -> bool {
        self.workdir
            .as_deref()
            .is_some_and(|w| self.gitdir.starts_with(w) && self.common.starts_with(w))
    }

    /// Reconcile the armed watches, then again if that rebuilt the native
    /// stream.
    ///
    /// A rebuild is a blind window — the old registration is dropped before
    /// the new one is live (see [`Arms::watcher`]) — and the watch set is
    /// the one thing cut *inside* it: the walk that decides which
    /// directories are watchable runs before the batch commits, so a
    /// `.gitignore` write landing in the window is invisible to it and the
    /// set would stay wrong for the engine's life. The snapshot has no such
    /// hole: every pass computes state *after* this returns. So the second
    /// pass re-walks against a fresh exclude stack and rebuilds only if the
    /// set really moved; a pass that arms nothing rebuilds nothing, which
    /// is what stops this from ringing. The bound is for the pathological
    /// case only — leaving the set stale there is safe, the next event
    /// reconciles it.
    fn sync_watches(&mut self) {
        for _ in 0..4 {
            self.sync_watches_pass();
            let rebuilt = self
                .watch
                .as_mut()
                .is_some_and(|arms| std::mem::take(&mut arms.stream_rebuilt));
            if !rebuilt {
                return;
            }
            self.excludes = None;
            if let Some(arms) = &mut self.watch {
                arms.worktree_stale = true;
            }
        }
    }

    /// One reconcile pass against subscriber demand: the worktree watch
    /// exists while any subscriber wants status, and while it covers the
    /// gitdir the targeted gitdir watches are dropped rather than
    /// double-watching the `.git` subtree.
    fn sync_watches_pass(&mut self) {
        use notify::Watcher as _;
        let armed = self.watch.as_ref().is_some_and(|a| a.worktree);
        let want = self.workdir.is_some() && self.subs.values().any(|s| s.opts.status && !s.gone);
        // An IGNORED open surfaces ignored files, so their directories can
        // affect status and nothing is pruned — the same gate
        // `handle_event`'s filter uses.
        let prune = !self.ignored_surfaced();
        if want && !armed {
            let workdir = self.workdir.clone().expect("want implies workdir");
            let result = self
                .watch
                .as_mut()
                .expect("checked above")
                .watcher
                .watch(&workdir, notify::RecursiveMode::NonRecursive);
            match result {
                Ok(()) => {
                    let index = file_sig(&self.local.index_path());
                    let arms = self.watch.as_mut().expect("checked above");
                    arms.worktree = true;
                    arms.worktree_pruned = prune;
                    arms.worktree_stale = false;
                    arms.worktree_index = index;
                    arms.worktree_dirs.insert(workdir);
                    arms.watch_set_changed = true;
                    arms.stream_rebuilt = true;
                    // Remove the targeted watches *before* adding the same
                    // directories non-recursively. Backends such as inotify
                    // share a descriptor per path, so a later remove would
                    // also drop the freshly armed config and HEAD watches.
                    if !arms.gitdir_paths.is_empty() && self.gitdir_covered() {
                        self.disarm_gitdir();
                        self.local_stale = true;
                        self.excludes = None;
                        self.arm(false);
                    }
                    self.reconcile_worktree_watches();
                }
                Err(e) => {
                    // The worktree watch is load-bearing for status: those
                    // subscribers would silently never update, so close
                    // them; watch-less opens are unaffected.
                    let reason = watch_close_reason(&e);
                    for sub in self.subs.values_mut().filter(|s| s.opts.status && !s.gone) {
                        let _ = (sub.sink)(StateEvent::Closed(closed_reason(reason)));
                        sub.gone = true;
                    }
                }
            }
        } else if want {
            // Rebuild the per-directory set when it may have drifted:
            // directory churn, a rescan, an ignore-source edit, a demand
            // change past the pruning mode, or (pruned) a moved index,
            // whether or not its event has arrived yet.
            let index = file_sig(&self.local.index_path());
            let (stale, index_moved) = self.watch.as_ref().map_or((false, false), |a| {
                let moved = prune && a.worktree_index != index;
                (
                    a.worktree_stale || a.worktree_pruned != prune || moved,
                    moved,
                )
            });
            if stale {
                if let Some(arms) = &mut self.watch {
                    arms.worktree_stale = false;
                    arms.worktree_pruned = prune;
                    arms.worktree_index = index;
                }
                if index_moved {
                    // The exclude stack reads the index too.
                    self.excludes = None;
                }
                self.reconcile_worktree_watches();
            }
        }
        // Reconcile the targeted gitdir watches against what the worktree
        // watch already covers. Both calls are idempotent, so the common
        // case (steady state, or a first arm that goes straight to the
        // right set) issues no watcher calls at all — each one rebuilds
        // the whole native stream, so arming a set only to drop it again
        // costs far more than the bookkeeping.
        let covered = self.watch.as_ref().is_some_and(|a| a.worktree) && self.gitdir_covered();
        if covered {
            self.disarm_gitdir();
        } else {
            // Arm before any unwatch below, so no window opens where a ref
            // move is unseen.
            self.arm_gitdir();
        }
        if !want
            && armed
            && let Some(arms) = &mut self.watch
        {
            let dirs = std::mem::take(&mut arms.worktree_dirs);
            if !dirs.is_empty() {
                let mut paths = arms.watcher.paths_mut();
                for dir in dirs {
                    let _ = paths.remove(&dir);
                }
                let _ = paths.commit();
                arms.stream_rebuilt = true;
            }
            arms.worktree = false;
            arms.watch_set_changed = true;
        }
        self.publish_worktree_watches();
        self.sync_ignore_watch();
        self.sync_worktrees_watch();
    }

    /// Arm (or drop) the watch on `<common>/worktrees`, the directory
    /// behind `WORKTREE_GEN`.
    ///
    /// Recursive, because the events that matter happen one level down: a
    /// `git worktree move` rewrites `worktrees/<id>/gitdir` in place and a
    /// lock creates `worktrees/<id>/locked`, neither of which touches the
    /// mtime of the directory being watched. Idempotent and re-checked
    /// every pass, so the directory appearing (first `worktree add`) or
    /// vanishing (`worktree prune` of the last one) is picked up — the
    /// first add is seen by the non-recursive watch on `common` regardless,
    /// which is what brings us back here to arm for the second.
    fn sync_worktrees_watch(&mut self) {
        use notify::Watcher as _;
        let want = self.common.join("worktrees");
        let want = want.is_dir().then_some(want);
        let Some(arms) = &mut self.watch else {
            return;
        };
        if arms.worktrees_path == want {
            return;
        }
        let Arms {
            watcher,
            worktrees_path,
            ..
        } = arms;
        let mut paths = watcher.paths_mut();
        if let Some(old) = worktrees_path.take() {
            let _ = paths.remove(&old);
        }
        if let Some(dir) = &want
            && paths.add(dir, notify::RecursiveMode::Recursive).is_ok()
        {
            *worktrees_path = Some(dir.clone());
        }
        let _ = paths.commit();
        arms.stream_rebuilt = true;
    }

    /// Reconcile the per-directory worktree watch set with the tree and
    /// the ignore rules: arm directories that became watchable (a create,
    /// an un-ignoring edit), drop the ones that stopped being watchable
    /// or vanished. Arming precedes disarming, so no window opens where a
    /// live directory is unwatched.
    fn reconcile_worktree_watches(&mut self) {
        use notify::Watcher as _;
        let (workdir, prune) = match &self.watch {
            Some(arms) if arms.worktree => match &self.workdir {
                Some(workdir) => (workdir.clone(), arms.worktree_pruned),
                None => return,
            },
            _ => return,
        };
        let desired = self.watchable_dirs(&workdir, prune);
        let Some(arms) = &mut self.watch else { return };
        let missing: Vec<PathBuf> = desired.difference(&arms.worktree_dirs).cloned().collect();
        let extra: Vec<PathBuf> = arms.worktree_dirs.difference(&desired).cloned().collect();
        // A steady-state pass changes nothing, and opening a batch would
        // still cost a stream registration (see `Arms::watcher`).
        if missing.is_empty() && extra.is_empty() {
            return;
        }
        let Arms {
            watcher,
            worktree_dirs,
            watch_set_changed,
            ..
        } = arms;
        let mut fatal = None;
        let mut paths = watcher.paths_mut();
        for dir in &missing {
            if let Err(reason) =
                Self::arm_worktree_dir(paths.as_mut(), worktree_dirs, watch_set_changed, dir)
            {
                fatal = Some(reason);
            }
        }
        for dir in &extra {
            Self::disarm_worktree_subtree(paths.as_mut(), worktree_dirs, watch_set_changed, dir);
        }
        let _ = paths.commit();
        arms.stream_rebuilt = true;
        // Closing subscribers needs the engine back, so it waits for the
        // batch to commit and release the borrow.
        if let Some(reason) = fatal {
            for sub in self.subs.values_mut().filter(|s| s.opts.status && !s.gone) {
                let _ = (sub.sink)(StateEvent::Closed(closed_reason(reason)));
                sub.gone = true;
            }
        }
    }

    /// The worktree directories that can still affect `git status`, root
    /// included: the gitdir subtree always can (ref moves arrive through
    /// the worktree watch — `gitdir_covered`), as can directories containing
    /// tracked paths, regardless of ignore rules. The rest can be pruned
    /// when ignored: no negation re-includes an untracked path under an
    /// excluded directory. Symlinks do not count as directories, matching
    /// the watcher's no-follow config.
    fn watchable_dirs(&mut self, workdir: &Path, prune: bool) -> BTreeSet<PathBuf> {
        // The linked checkout metadata has a dedicated recursive watch
        // that must survive the last status subscriber detaching. Removing
        // a per-directory watch here would also remove that registration.
        let linked = self.common.join("worktrees");
        let mut set = BTreeSet::from([workdir.to_path_buf()]);
        let mut pending = vec![workdir.to_path_buf()];
        while let Some(dir) = pending.pop() {
            let Ok(entries) = std::fs::read_dir(&dir) else {
                continue;
            };
            for entry in entries.flatten() {
                let Ok(kind) = entry.file_type() else {
                    continue;
                };
                if !kind.is_dir() {
                    continue;
                }
                let path = entry.path();
                if path != linked && self.dir_watchable(workdir, &path, prune) {
                    set.insert(path.clone());
                    pending.push(path);
                }
            }
        }
        set
    }

    /// Whether the subtree at `abs` is worth a descriptor; see
    /// [`Engine::watchable_dirs`].
    fn dir_watchable(&mut self, workdir: &Path, abs: &Path, prune: bool) -> bool {
        !prune || self.under_gitdir(abs) || !self.path_ignored(abs, workdir)
    }

    /// Arm one worktree directory, non-recursively, into the caller's
    /// batch. Idempotent — the armed set is the bookkeeping, and re-arming
    /// would rebuild the native stream (see `sync_watches`). A directory
    /// that vanished mid-walk is simply skipped; any other failure leaves a
    /// live directory unwatched — status would silently never update — so
    /// the reason travels back for the caller to close status subscribers
    /// with, the contract the root arm in `sync_watches` keeps.
    fn arm_worktree_dir(
        paths: &mut dyn notify::PathsMut,
        armed: &mut BTreeSet<PathBuf>,
        changed: &mut bool,
        dir: &Path,
    ) -> Result<(), u8> {
        if armed.contains(dir) {
            return Ok(());
        }
        match paths.add(dir, notify::RecursiveMode::NonRecursive) {
            Ok(()) => {
                armed.insert(dir.to_path_buf());
                *changed = true;
                Ok(())
            }
            Err(e) if dir.exists() => Err(watch_close_reason(&e)),
            Err(_) => Ok(()),
        }
    }

    /// Drop `dir` and everything under it from the watch bookkeeping — a
    /// deleted, renamed-away, or newly ignored subtree. inotify retires
    /// the kernel watch on deletion by itself; this is what keeps notify's
    /// descriptor→path map (and the debug hook) from growing stale.
    fn disarm_worktree_subtree(
        paths: &mut dyn notify::PathsMut,
        armed: &mut BTreeSet<PathBuf>,
        changed: &mut bool,
        dir: &Path,
    ) {
        let gone: Vec<PathBuf> = armed
            .range(dir.to_path_buf()..)
            .take_while(|p| p.starts_with(dir))
            .cloned()
            .collect();
        if gone.is_empty() {
            return;
        }
        for path in gone {
            let _ = paths.remove(&path);
            armed.remove(&path);
        }
        *changed = true;
    }

    /// A directory appearing or vanishing under the worktree reshapes the
    /// per-directory watch set. Flag it for the reconcile `sync_watches`
    /// runs once per pass rather than re-walking per event — a checkout's
    /// mkdir burst then costs one walk, not one per event.
    fn note_event_dir(&mut self, path: &Path) {
        let Some(workdir) = self.workdir.as_deref() else {
            return;
        };
        if !path.starts_with(workdir) {
            return;
        }
        let Some(arms) = &mut self.watch else {
            return;
        };
        if !arms.worktree || arms.worktree_stale {
            return;
        }
        arms.worktree_stale = match std::fs::symlink_metadata(path) {
            // A directory the set does not know: created or moved in.
            Ok(md) if md.is_dir() => !arms.worktree_dirs.contains(path),
            // Gone or no longer a directory: suspect when the set still
            // holds it or anything beneath it.
            _ => arms
                .worktree_dirs
                .range::<Path, _>((std::ops::Bound::Included(path), std::ops::Bound::Unbounded))
                .next()
                .is_some_and(|p| p.starts_with(path)),
        };
    }

    /// Republish the armed worktree set for the debug hook after a change.
    fn publish_worktree_watches(&mut self) {
        let Some(arms) = &mut self.watch else {
            return;
        };
        if !arms.watch_set_changed {
            return;
        }
        arms.watch_set_changed = false;
        let dirs = arms.worktree_dirs.iter().cloned().collect();
        let (sets, published) = worktree_watch_sets();
        sets.lock()
            .unwrap()
            .insert((*self.repo.gitdir).clone(), dirs);
        published.notify_all();
    }

    /// Directories to arm for the ignore sources that live *outside* every
    /// watched root — today the user's global ignore file, which is
    /// usually `~/.config/git/ignore` and so is reported by nothing else.
    ///
    /// The file's *parent* is what gets armed: a watch on a file follows
    /// its inode and misses the rename-over an editor performs, the same
    /// reason `yas_fssync` watches the parent of an out-of-tree ignore
    /// source. A file already under the worktree or a gitdir root is left
    /// alone — those are covered, and arming a second watch on a directory
    /// this watcher already holds would remap notify's descriptor for it.
    fn ignore_watch_dirs(&self) -> Vec<PathBuf> {
        // Gated exactly as the worktree watch is: these rules decide only
        // what a *status* records, so an open wanting none needs neither.
        let Some(workdir) = self.workdir.as_deref() else {
            return Vec::new();
        };
        if !self.subs.values().any(|s| s.opts.status && !s.gone) {
            return Vec::new();
        }
        let Some(file) = self.excludes_file.as_deref() else {
            return Vec::new();
        };
        if self.under_gitdir(file) || file.starts_with(workdir) {
            return Vec::new();
        }
        file.parent().map(Path::to_path_buf).into_iter().collect()
    }

    /// Reconcile those watches. Best-effort, unlike the worktree watch: the
    /// rules were already read at open, and the only loss when arming fails
    /// is noticing a later edit. The attempted set is what is recorded, so
    /// a directory that cannot be watched is not retried on every pass —
    /// this runs once per engine loop.
    fn sync_ignore_watch(&mut self) {
        use notify::Watcher as _;
        let want = self.ignore_watch_dirs();
        let Some(arms) = &mut self.watch else {
            return;
        };
        if arms.ignore_paths == want {
            return;
        }
        let Arms {
            watcher,
            ignore_paths,
            ..
        } = arms;
        let mut paths = watcher.paths_mut();
        for path in ignore_paths.drain(..) {
            let _ = paths.remove(&path);
        }
        for dir in want {
            let _ = paths.add(&dir, notify::RecursiveMode::NonRecursive);
            ignore_paths.push(dir);
        }
        let _ = paths.commit();
        arms.stream_rebuilt = true;
    }

    // -- event classification (ignore-filtered) -----------------------------

    /// Classify raw watch paths into the two settle sides. Worktree events
    /// filter through the repo's ignore rules (docs/design/git.md status
    /// side) unless a subscriber surfaces ignored files; correctness beats
    /// savings — anything unclassifiable dirties status.
    fn handle_event(&mut self, paths: &[PathBuf]) {
        let mut refs_side = false;
        let mut status_side = false;
        // An empty path set (queue overflow, backend rescan, a stream
        // rebuild's blind window) is unattributable: both sides. Events
        // were lost — possibly directory creates — so the watch set itself
        // is suspect too, and so is the exclude stack: one of the lost
        // events may have been a `.gitignore` write, and a stale stack
        // would then misclassify both status and the watchable set for the
        // rest of the engine's life.
        if paths.is_empty() {
            if let Some(arms) = &mut self.watch {
                arms.worktree_stale = true;
            }
            self.excludes = None;
            self.local_stale = true;
            refs_side = true;
            status_side = true;
        }
        let workdir = self.workdir.clone();
        let index_path = self.local.index_path();
        for path in paths {
            self.note_event_dir(path);
            if self.is_exclude_source(path) || path == &index_path {
                // An ignore-source edit changes classifications the
                // previous snapshot baked in: rebuild the stack AND
                // recompute status. The pruning the watch set was cut
                // with may have changed too, so reconcile it. Index edits
                // can add or remove tracked exceptions to that pruning.
                self.excludes = None;
                if let Some(arms) = &mut self.watch {
                    arms.worktree_stale = true;
                }
                status_side = true;
                if self.under_gitdir(path) {
                    refs_side = true;
                }
                continue;
            }
            if self.config_paths.iter().any(|c| path == c) {
                // Config drives the upstream mapping and core.excludesFile:
                // refresh the engine repository and the exclude stack, and
                // reconcile the watch set against the new rules.
                self.excludes = None;
                if let Some(arms) = &mut self.watch {
                    arms.worktree_stale = true;
                }
                self.local_stale = true;
                // Config also governs worktree comparisons (core.autocrlf,
                // core.filemode, etc.) even when HEAD and the index are unchanged.
                self.status_dirty = true;
                refs_side = true;
                continue;
            }
            if path.file_name().is_some_and(|n| n == ".gitattributes")
                || (self.under_gitdir(path) && path.ends_with("info/attributes"))
            {
                // Even an ignored attribute file can change a tracked file's
                // clean conversion without changing that file's disk signature.
                status_side = true;
                continue;
            }
            if self.under_gitdir(path) {
                refs_side = true;
                continue;
            }
            if self.in_ignore_watch_dir(path) {
                // A sibling of the global ignore file — that directory is
                // armed for one file, and everything else in it (the user's
                // `config`, an editor's temp file) is not this repository's
                // business. Without this the fallback below would recompute
                // status for every write to `~/.config/git`.
                continue;
            }
            match &workdir {
                Some(workdir) if path.starts_with(workdir) => {
                    if self.ignored_surfaced() || !self.path_ignored(path, workdir) {
                        status_side = true;
                    }
                }
                // Outside every watched root: cannot classify — an extra
                // recompute, never a lost update.
                _ => status_side = true,
            }
        }
        if refs_side {
            self.arm(false);
        }
        if status_side {
            self.arm(true);
        }
    }

    /// Arm the matching side's settle window; same-side events debounce
    /// (extend), but a ref event never inherits the coarser status window
    /// and vice versa.
    fn arm(&mut self, status_side: bool) {
        let (slot, latency) = if status_side {
            (&mut self.status_due, self.status_latency)
        } else {
            (&mut self.refs_due, self.refs_latency)
        };
        let due = Instant::now() + latency;
        match *slot {
            Some(existing) if existing >= due => {}
            _ => *slot = Some(due),
        }
    }

    fn under_gitdir(&self, path: &Path) -> bool {
        path.starts_with(&self.gitdir) || path.starts_with(&self.common)
    }

    /// A file whose content feeds the exclude stack: any `.gitignore`,
    /// the gitdir `info/exclude`s, or the user's global ignore file. Its
    /// own events must both invalidate the stack and dirty status.
    fn is_exclude_source(&self, path: &Path) -> bool {
        path.file_name().is_some_and(|n| n == ".gitignore")
            || self.exclude_paths.iter().any(|p| path == p)
            || self.excludes_file.as_deref() == Some(path)
    }

    /// Whether a path sits in a directory armed solely for the global
    /// ignore file. Only that one file there matters; see [`handle_event`].
    ///
    /// [`handle_event`]: Engine::handle_event
    fn in_ignore_watch_dir(&self, path: &Path) -> bool {
        self.watch.as_ref().is_some_and(|arms| {
            path.parent()
                .is_some_and(|parent| arms.ignore_paths.iter().any(|d| d == parent))
        })
    }

    /// True when any subscriber opened with IGNORED: ignored files appear
    /// in its status, so ignored-path events are real updates for it and
    /// the filter must not run.
    fn ignored_surfaced(&self) -> bool {
        self.subs
            .values()
            .any(|s| s.opts.status && s.opts.ignored && !s.gone)
    }

    /// Definitively ignorable and untracked? Tracked paths and their
    /// ancestor directories remain observable regardless of ignore rules.
    /// A deleted path's dir-vs-file reading is
    /// unknowable, so it counts as ignored only when BOTH interpretations
    /// are (`target/` ignores the directory but not a file named
    /// `target`). Any failure — stack build, non-decodable path — reads
    /// as not-ignored: the safe direction is a recompute.
    fn path_ignored(&mut self, abs: &Path, workdir: &Path) -> bool {
        let Some(rel) = crate::worktree_relative_git_path(abs, workdir) else {
            return false;
        };
        if self.excludes.is_none() {
            self.build_excludes();
        }
        let Some(stack) = self.excludes.as_mut() else {
            return false;
        };
        use gix::index::entry::Mode;
        let mode = match std::fs::symlink_metadata(abs) {
            Ok(md) => Some(if md.is_dir() { Mode::DIR } else { Mode::FILE }),
            Err(_) => None,
        };
        let objects = &self.local.objects;
        let mut excluded = |mode: Mode| -> bool {
            stack
                .at_entry(rel.as_ref(), Some(mode), objects)
                .map(|platform| platform.is_excluded())
                .unwrap_or(false)
        };
        let ignored = match mode {
            Some(mode) => excluded(mode),
            None => excluded(Mode::FILE) && excluded(Mode::DIR),
        };
        if !ignored {
            return false;
        }
        let Ok(index) = self.local.index_or_empty() else {
            return false;
        };
        index.entry_index_by_path(rel.as_ref()).is_err() && !index.path_is_directory(rel.as_ref())
    }

    /// (Re)build the exclude stack from the engine repository. Left `None`
    /// (every path then reads not-ignored) when the repo has no worktree or
    /// a source fails to load.
    fn build_excludes(&mut self) {
        if self.local_stale {
            self.refresh_local();
        }
        self.excludes = self
            .local
            .worktree()
            .and_then(|worktree| worktree.excludes(None).ok().map(|stack| stack.detach()));
    }

    /// Refresh the repository for the engine and all query handles.
    /// On failure keep serving from the last successful open.
    ///
    /// `core.excludesFile` is re-resolved here rather than lazily with the
    /// stack, because the watch on it is armed off this path: a config
    /// change that moves the global ignore file has to move the watch with
    /// it, and the next event is what a lazy rebuild would be waiting for.
    fn refresh_local(&mut self) {
        self.local_stale = false;
        let start = self.workdir.as_deref().unwrap_or(&self.gitdir);
        if let Some(fresh) = self.repo.refresh(start) {
            self.local = fresh;
        }
        self.excludes_file = global_excludes_file(&self.local);
        self.sync_ignore_watch();
    }

    // -- snapshots ----------------------------------------------------------

    /// The union of live subscriber demands.
    fn demand(&self) -> Demand {
        let mut demand = Demand::default();
        for sub in self.subs.values().filter(|s| s.opts.wants_state && !s.gone) {
            if sub.opts.status {
                demand.status.insert(sub.opts.status_selection());
            }
            demand.tracking |= sub.opts.tracking;
            demand.remotes |= sub.opts.remotes;
            demand.ref_prefixes.insert(sub.opts.ref_prefixes.clone());
        }
        demand
    }

    /// Send each pending subscriber its filtered view of the shared
    /// snapshot, computing the snapshot at most once per settled change.
    fn emit_states(&mut self) {
        if !self
            .subs
            .values()
            .any(|s| s.opts.wants_state && s.pending && s.unacked.is_none() && !s.gone)
        {
            return;
        }
        let demand = self.demand();
        if self.parts.as_ref().map(|p| &p.demand) != Some(&demand) {
            self.parts = None;
        }
        let parts = match self.parts.take() {
            Some(parts) => parts,
            None => self.compute_parts(demand),
        };
        for sub in self.subs.values_mut() {
            if sub.gone || !sub.opts.wants_state || !sub.pending || sub.unacked.is_some() {
                continue;
            }
            sub.pending = false;
            let (flags, records) = assemble(&parts, &sub.opts);
            // Compare before converting to native records. A patch can
            // change under identical status letters and worktree OID. Its
            // private identity then triggers a fresh snapshot revision.
            if sub
                .last_sent
                .as_ref()
                .is_some_and(|(last_flags, last)| *last_flags == flags && *last == records)
            {
                continue;
            }
            let state_id = sub.next_state_id;
            sub.next_state_id = sub.next_state_id.wrapping_add(1);
            let Some(native_records) = crate::native::state_records(records.clone()) else {
                let _ = (sub.sink)(StateEvent::Closed(ClosedReason::BackendFailed));
                sub.gone = true;
                continue;
            };
            if !(sub.sink)(StateEvent::Snapshot {
                state_id,
                records: native_records,
            }) {
                sub.gone = true;
                continue;
            }
            sub.unacked = Some(state_id);
            sub.last_sent = Some((flags, records));
        }
        self.parts = Some(parts);
    }

    /// Cut each requested segment once. Filtering an already-truncated
    /// superset would lose entries from a narrower selection.
    fn compute_parts(&mut self, demand: Demand) -> Parts {
        if self.local_stale {
            self.refresh_local();
        }
        let repo = &self.local;
        let mut base = Vec::new();
        head_record(repo, &mut base);
        let mut branches = Vec::new();
        let entries_max = self.repo.budgets.entries_max;
        let mut refs = demand
            .ref_prefixes
            .iter()
            .cloned()
            .map(|prefixes| (prefixes, RefSelection::default()))
            .collect();
        refs_records(
            repo,
            entries_max,
            &mut refs,
            demand.tracking.then_some(&mut branches),
        );
        op_record(repo, &mut base);
        special_ref_records(repo, &mut base);
        stash_records(repo, entries_max, &mut base);
        worktree_gen_record(repo, &mut base);
        let remotes = demand.remotes.then(|| {
            let mut records = Vec::new();
            remote_records(repo, &mut records);
            records
        });
        let tracking = demand.tracking.then(|| {
            upstream_records(
                repo,
                self.repo.budgets.walk_max,
                &mut self.ahead_behind,
                &branches,
            )
        });
        let status = demand
            .status
            .iter()
            .map(|&selection| {
                (
                    selection,
                    status_segment(
                        repo,
                        selection,
                        &self.repo.budgets,
                        self.status_dirty,
                        &mut self.status_memos,
                        &mut self.status_caches,
                        self.repo.gitdir.as_ref(),
                    ),
                )
            })
            .collect();
        if !demand.status.is_empty() {
            self.status_dirty = false;
        }
        Parts {
            base,
            refs,
            tracking,
            remotes,
            status,
            demand,
        }
    }
}

/// One open's snapshot with its own ref and status selections.
fn assemble(parts: &Parts, opts: &StateOptions) -> (u8, Vec<OwnedGitStateRecord>) {
    let mut flags = 0u8;
    let mut records = parts.base.clone();
    let refs = &parts.refs[&opts.ref_prefixes];
    if refs.truncated {
        flags |= GIT_STATE_REFS_TRUNCATED;
    }
    records.extend(
        refs.records
            .iter()
            .map(|(_, record)| record.as_ref().clone()),
    );
    if opts.tracking
        && let Some(tracking) = &parts.tracking
    {
        records.extend_from_slice(&tracking.common);
        if !tracking.extra.is_empty() {
            records.extend(refs.records.iter().filter_map(|(_, record)| {
                let OwnedGitStateRecord::Ref { name, .. } = record.as_ref() else {
                    return None;
                };
                tracking.extra.get(name).cloned()
            }));
        }
    }
    if opts.remotes
        && let Some(remotes) = &parts.remotes
    {
        records.extend_from_slice(remotes);
    }
    if opts.status
        && let Some((status, truncated)) = parts.status.get(&opts.status_selection())
    {
        records.extend_from_slice(status);
        if *truncated {
            flags |= GIT_STATE_STATUS_TRUNCATED;
        }
    }
    (flags, records)
}

/// The STATUS segment through the engine's memo: worktree events set
/// `dirty`; HEAD, the index file, and `info/exclude` are fingerprinted so
/// a pure ref settle (branch created, tag pushed) reuses the previous
/// records verbatim. Each selection has its own memo and budgets.
fn status_segment(
    repo: &gix::Repository,
    selection: StatusSelection,
    budgets: &Budgets,
    dirty: bool,
    memos: &mut BTreeMap<StatusSelection, StatusMemo>,
    caches: &mut crate::diffs::StatusCaches,
    key: &Path,
) -> (Vec<OwnedGitStateRecord>, bool) {
    let head = repo.head_id().ok().map(|id| id.detach());
    let index_sig = file_sig(&repo.index_path());
    let exclude_sig = file_sig(&repo.common_dir().join("info").join("exclude"));
    if !dirty
        && let Some(memo) = memos.get(&selection)
        && memo.head == head
        && memo.index_sig == index_sig
        && memo.exclude_sig == exclude_sig
    {
        return (memo.records.clone(), memo.truncated);
    }
    *status_recomputes()
        .lock()
        .unwrap()
        .entry(key.to_path_buf())
        .or_insert(0) += 1;
    let mut records = Vec::new();
    let mut flags = 0u8;
    crate::diffs::append_status_records(
        repo,
        selection != StatusSelection::Tracked,
        selection == StatusSelection::Ignored,
        budgets,
        caches,
        &mut records,
        &mut flags,
    );
    let truncated = flags & GIT_STATE_STATUS_TRUNCATED != 0;
    memos.insert(
        selection,
        StatusMemo {
            head,
            index_sig,
            exclude_sig,
            records: records.clone(),
            truncated,
        },
    );
    (records, truncated)
}

/// The user's global ignore file, resolved the way the status pipeline's
/// own exclude stack resolves it: `core.excludesFile` when configured,
/// otherwise git's XDG default (`$XDG_CONFIG_HOME/git/ignore`, or
/// `~/.config/git/ignore`).
///
/// The fallback is the point. gix reads it whether or not the key is set,
/// so it is a live ignore source for almost every checkout — and a version
/// of this that only knew the configured key left the file most people
/// actually use unwatched and unrecognized, so editing it changed what git
/// ignores while the status view kept the old answer (#256).
fn global_excludes_file(repo: &gix::Repository) -> Option<PathBuf> {
    if let Some(configured) = repo
        .config_snapshot()
        .trusted_path("core.excludesFile")
        .ok()
        .flatten()
    {
        return Some(configured);
    }
    xdg_ignore_path(
        std::env::var_os("XDG_CONFIG_HOME").as_deref(),
        gix::path::env::home_dir().as_deref(),
    )
}

/// git's default global ignore path from the two environment values that
/// decide it. Split out from [`global_excludes_file`] so the rule is
/// testable without touching the process environment.
fn xdg_ignore_path(
    xdg_config_home: Option<&std::ffi::OsStr>,
    home: Option<&Path>,
) -> Option<PathBuf> {
    let base = match xdg_config_home {
        Some(xdg) if !xdg.is_empty() => PathBuf::from(xdg),
        _ => home?.join(".config"),
    };
    Some(base.join("git").join("ignore"))
}

// ---------------------------------------------------------------------------
// Record builders (shared by every subscriber's snapshot)
// ---------------------------------------------------------------------------

fn head_record(repo: &gix::Repository, records: &mut Vec<OwnedGitStateRecord>) {
    let Ok(head) = repo.head() else {
        return;
    };
    let (head_flags, oid, name) = match head.kind {
        gix::head::Kind::Symbolic(reference) => {
            let name = crate::escape_bstr(reference.name.as_bstr());
            let oid = repo
                .head_id()
                .map(|id| oid_bytes(id.as_ref()))
                .unwrap_or(GIT_OID_NONE);
            (0, oid, name)
        }
        gix::head::Kind::Detached { target, .. } => {
            (GIT_HEAD_DETACHED, oid_bytes(target.as_ref()), String::new())
        }
        gix::head::Kind::Unborn(name) => (
            GIT_HEAD_UNBORN,
            GIT_OID_NONE,
            crate::escape_bstr(name.as_bstr()),
        ),
    };
    push_git_state_record(
        records,
        &GitStateRecord::Head {
            flags: head_flags,
            oid,
            name: &name,
        },
    );
}

/// How load-bearing a ref is, lowest first. A budget must shed what nobody
/// decorates with: dropping `refs/remotes/origin/HEAD` reads as "this
/// branch has no base", which is silently wrong, while dropping the
/// 200 000th tag is visibly partial and harmless (docs/design/git.md
/// "GIT_STATE / GIT_ACK").
fn ref_tier(name: &str, head_branch: Option<&str>, upstream: Option<&str>) -> u8 {
    if Some(name) == head_branch {
        return 0;
    }
    if Some(name) == upstream {
        return 1;
    }
    if name.starts_with("refs/remotes/") && name.ends_with("/HEAD") {
        return 2;
    }
    if name.starts_with("refs/heads/") {
        return 3;
    }
    if name.starts_with("refs/remotes/") {
        return 4;
    }
    if name.starts_with("refs/tags/") {
        return 6;
    }
    5
}

/// Walk and peel each ref once. Each selection is ranked and capped
/// independently, so an all-refs watch cannot evict a narrow watch's refs.
fn refs_records(
    repo: &gix::Repository,
    entries_max: usize,
    selections: &mut BTreeMap<Vec<String>, RefSelection>,
    mut branches: Option<&mut Vec<(gix::refs::FullName, bool)>>,
) {
    let Ok(platform) = repo.references() else {
        return;
    };
    let Ok(iter) = platform.all() else {
        return;
    };
    // HEAD's branch and its upstream lead the ordering, so resolve them
    // before the walk.
    let head_branch = repo.head_name().ok().flatten();
    let upstream = head_branch
        .as_ref()
        .filter(|branch| branch.as_bstr().starts_with(b"refs/heads/"))
        .and_then(|branch| {
            repo.branch_remote_tracking_ref_name(branch.as_ref(), gix::remote::Direction::Fetch)?
                .ok()
        });
    // Both names can sort after the candidate limit. Read them first,
    // then skip those same refs in the enumeration below.
    let head_ref = head_branch
        .as_ref()
        .and_then(|name| repo.find_reference(name.as_bstr()).ok());
    let upstream_ref = upstream
        .as_ref()
        .filter(|name| Some(*name) != head_branch.as_ref())
        .and_then(|name| repo.find_reference(name.as_bstr()).ok());
    let priority = [head_ref, upstream_ref];
    let rest = iter.flatten().filter(|r| {
        !priority
            .iter()
            .flatten()
            .any(|first| first.name() == r.name())
    });
    let head_branch = head_branch.map(|name| crate::escape_bstr(name.as_bstr()));
    let upstream = upstream.map(|name| crate::escape_bstr(name.as_bstr()));

    // Bound the candidates retained before ranking, even for an
    // all-refs watch over a repository with millions of tags.
    let candidate_limit = entries_max.saturating_mul(4).max(1);
    for (index, reference) in priority.iter().flatten().cloned().chain(rest).enumerate() {
        let name = crate::escape_bstr(reference.name().as_bstr());
        let mut matching = selections
            .iter_mut()
            .filter(|(prefixes, selection)| {
                selection.records.len() < candidate_limit
                    && (prefixes.is_empty()
                        || prefixes.iter().any(|prefix| name.starts_with(prefix)))
            })
            .peekable();
        let selected = matching.peek().is_some();
        let common = index < candidate_limit;
        if let Some(branches) = branches.as_mut()
            && name.starts_with("refs/heads/")
            && (selected || common)
        {
            branches.push((reference.name().to_owned(), common));
        }
        if !selected {
            continue;
        }
        let mut ref_flags = 0u8;
        let mut reference = reference;
        // The symbolic target's name was previously bound and dropped here.
        // It is the only thing that turns `refs/remotes/origin/HEAD` from an
        // oid into "the default branch is <this>", so it goes in the semantic model.
        let mut target = String::new();
        let oid = match reference.target() {
            gix::refs::TargetRef::Object(id) => oid_bytes(id),
            gix::refs::TargetRef::Symbolic(name) => {
                ref_flags |= GIT_REF_SYMBOLIC;
                target = crate::escape_bstr(name.as_bstr());
                reference
                    .peel_to_id()
                    .map(|id| oid_bytes(id.as_ref()))
                    .unwrap_or(GIT_OID_NONE)
            }
        };
        // Annotated tags peel to their target commit.
        let mut peeled = GIT_OID_NONE;
        if name.starts_with("refs/tags/")
            && let Ok(id) = reference.peel_to_id()
        {
            let peeled_bytes = oid_bytes(id.as_ref());
            if peeled_bytes != oid {
                peeled = peeled_bytes;
                ref_flags |= GIT_REF_PEELED_VALID;
            }
        }
        let tier = ref_tier(&name, head_branch.as_deref(), upstream.as_deref());
        let record = Rc::new(OwnedGitStateRecord::Ref {
            flags: ref_flags,
            oid,
            peeled,
            name: name.clone(),
            target,
        });
        for (_, selection) in matching {
            selection.records.push((tier, record.clone()));
        }
        if selections
            .values()
            .all(|selection| selection.records.len() >= candidate_limit)
        {
            break;
        }
    }
    for selection in selections.values_mut() {
        selection.records.sort_by_key(|(tier, _)| *tier);
        selection.truncated = selection.records.len() > entries_max;
        selection.records.truncate(entries_max);
    }
}

/// One `STATE_REMOTE` per configured remote.
///
/// URLs go out as configured, userinfo included. The authority model is
/// the fs family's: the server already hands this caller a shell, so a
/// value they can `cat .git/config` for is not a secret this message is
/// keeping. Stripping it would cost the client the ability to reproduce
/// the remote and buy nothing.
fn remote_records(repo: &gix::Repository, records: &mut Vec<OwnedGitStateRecord>) {
    let default = repo
        .head_name()
        .ok()
        .flatten()
        .filter(|name| name.as_bstr().starts_with(b"refs/heads/"))
        .and_then(|name| {
            repo.branch_remote_name(name.shorten(), gix::remote::Direction::Fetch)
                .map(|remote| remote.as_bstr().to_string())
        })
        .unwrap_or_default();
    for name in repo.remote_names() {
        let name = name.to_string();
        let Ok(remote) = repo.find_remote(name.as_str()) else {
            continue;
        };
        let url = |dir| {
            remote
                .url(dir)
                .map(|u| u.to_bstring().to_string())
                .unwrap_or_default()
        };
        let fetch_url = url(gix::remote::Direction::Fetch);
        let push_url = url(gix::remote::Direction::Push);
        push_git_state_record(
            records,
            &GitStateRecord::Remote {
                flags: if name == default {
                    GIT_REMOTE_DEFAULT
                } else {
                    0
                },
                name: &name,
                fetch_url: &fetch_url,
                push_url: if push_url == fetch_url { "" } else { &push_url },
            },
        );
    }
}

fn op_record(repo: &gix::Repository, records: &mut Vec<OwnedGitStateRecord>) {
    use gix::state::InProgress;
    let Some(state) = repo.state() else {
        return;
    };
    let (op, head_file) = match state {
        InProgress::Merge => (GIT_OP_MERGE, Some("MERGE_HEAD")),
        InProgress::Rebase | InProgress::RebaseInteractive => (GIT_OP_REBASE, None),
        InProgress::CherryPick | InProgress::CherryPickSequence => {
            (GIT_OP_CHERRY_PICK, Some("CHERRY_PICK_HEAD"))
        }
        InProgress::Revert | InProgress::RevertSequence => (GIT_OP_REVERT, Some("REVERT_HEAD")),
        InProgress::Bisect => (GIT_OP_BISECT, Some("BISECT_EXPECTED_REV")),
        _ => return,
    };
    let oid = match (head_file, op) {
        // MERGE_HEAD can hold several oids (octopus); the op head is
        // the first, and special_ref_records streams them all.
        (Some(file), _) => read_git_file_oids(repo, file).into_iter().next(),
        // Rebase keeps its head under the rebase directory.
        (None, _) => ["rebase-merge/orig-head", "rebase-apply/orig-head"]
            .iter()
            .find_map(|f| read_git_file_oids(repo, f).into_iter().next()),
    };
    // Rebase progress as "step/total" (docs/design/git.md OP record):
    // rebase-merge counts in msgnum/end, rebase-apply in next/last.
    let detail = if op == GIT_OP_REBASE {
        let read_num = |name: &str| -> Option<u32> {
            let text = std::fs::read_to_string(repo.git_dir().join(name)).ok()?;
            text.trim().parse().ok()
        };
        [
            ("rebase-merge/msgnum", "rebase-merge/end"),
            ("rebase-apply/next", "rebase-apply/last"),
        ]
        .iter()
        .find_map(|(cur, total)| Some(format!("{}/{}", read_num(cur)?, read_num(total)?)))
        .unwrap_or_default()
    } else {
        String::new()
    };
    push_git_state_record(
        records,
        &GitStateRecord::Op {
            op,
            oid: oid.map(|id| oid_bytes(id.as_ref())).unwrap_or(GIT_OID_NONE),
            detail: &detail,
        },
    );
}

/// The in-progress operation's pseudo-refs — `MERGE_HEAD` (every line;
/// an octopus holds several), `CHERRY_PICK_HEAD`, `REVERT_HEAD`,
/// `REBASE_HEAD`, plus `ORIG_HEAD` only while an operation is live
/// (stale otherwise) — streamed as ordinary `STATE_REF` records
/// (docs/design/git.md). Their names carry no `refs/` prefix, which is
/// how clients tell them apart.
fn special_ref_records(repo: &gix::Repository, records: &mut Vec<OwnedGitStateRecord>) {
    let mut emit = |name: &str, oid: [u8; 32]| {
        push_git_state_record(
            records,
            &GitStateRecord::Ref {
                flags: 0,
                oid,
                peeled: GIT_OID_NONE,
                name,
                target: "",
            },
        );
    };
    for file in ["CHERRY_PICK_HEAD", "REVERT_HEAD", "REBASE_HEAD"] {
        if let Some(id) = read_git_file_oids(repo, file).into_iter().next() {
            emit(file, oid_bytes(id.as_ref()));
        }
    }
    for (n, id) in read_git_file_oids(repo, "MERGE_HEAD")
        .into_iter()
        .enumerate()
    {
        // Octopus extras get an informal suffix — the mirror's ref map
        // is keyed by name, and `MERGE_HEAD#2` reads honestly as a pill.
        let name = if n == 0 {
            "MERGE_HEAD".to_string()
        } else {
            format!("MERGE_HEAD#{}", n + 1)
        };
        emit(&name, oid_bytes(id.as_ref()));
    }
    if repo.state().is_some()
        && let Some(id) = read_git_file_oids(repo, "ORIG_HEAD").into_iter().next()
    {
        emit("ORIG_HEAD", oid_bytes(id.as_ref()));
    }
}

fn upstream_records(
    repo: &gix::Repository,
    walk_max: usize,
    memo: &mut HashMap<(gix::ObjectId, gix::ObjectId), (u8, u32, u32)>,
    branches: &[(gix::refs::FullName, bool)],
) -> Tracking {
    // Counts memoized by the immutable `(tip, upstream)` oid pair
    // (docs/design/git.md UPSTREAM): steady state costs nothing, and
    // rebuilding the map evicts pairs no branch references anymore.
    let mut next: HashMap<(gix::ObjectId, gix::ObjectId), (u8, u32, u32)> = Default::default();
    let mut tracking = Tracking::default();
    let mut extra = Vec::new();
    for (branch, common) in branches {
        let Some((upstream_name, upstream_id)) = upstream_of(repo, branch.as_ref()) else {
            continue;
        };
        let name = crate::escape_bstr(branch.as_bstr());
        let records = if *common {
            &mut tracking.common
        } else {
            &mut extra
        };
        let Some(upstream_id) = upstream_id else {
            push_git_state_record(
                records,
                &GitStateRecord::Upstream {
                    flags: GIT_UPSTREAM_GONE,
                    ahead: 0,
                    behind: 0,
                    name: &name,
                    upstream: &upstream_name,
                },
            );
            continue;
        };
        let tip = repo
            .find_reference(branch.as_bstr())
            .ok()
            .and_then(|mut r| r.peel_to_id().ok().map(|id| id.detach()));
        let Some(tip) = tip else {
            continue;
        };
        let key = (tip, upstream_id);
        let (flags, ahead, behind) = match memo.get(&key).or_else(|| next.get(&key)) {
            Some(&counts) => counts,
            None => ahead_behind(repo, walk_max, tip, upstream_id),
        };
        next.insert(key, (flags, ahead, behind));
        push_git_state_record(
            records,
            &GitStateRecord::Upstream {
                flags,
                ahead,
                behind,
                name: &name,
                upstream: &upstream_name,
            },
        );
    }
    *memo = next;
    for record in extra {
        if let OwnedGitStateRecord::Upstream { name, .. } = &record {
            tracking.extra.insert(name.clone(), record);
        }
    }
    tracking
}

fn stash_records(
    repo: &gix::Repository,
    entries_max: usize,
    records: &mut Vec<OwnedGitStateRecord>,
) {
    let name: &gix::refs::FullNameRef = "refs/stash".try_into().expect("valid ref name");
    // The reverse reflog reader works through this window.
    let mut buf = vec![0u8; 64 * 1024];
    let Ok(Some(iter)) = repo.refs.reflog_iter_rev(name, &mut buf) else {
        return;
    };
    for (index, entry) in iter.flatten().enumerate() {
        if index >= entries_max {
            break;
        }
        let (msg, _) = crate::utf8_lossy_flag(entry.message.as_ref());
        let time = entry.signature.time;
        push_git_state_record(
            records,
            &GitStateRecord::Stash {
                index: index as u16,
                oid: oid_bytes(entry.new_oid.as_ref()),
                time: time.seconds,
                tz: (time.offset / 60) as i16,
                msg: &msg,
            },
        );
    }
}

/// Detect checkout changes without opening other repositories or resolving
/// refs on every settle. HEAD can change branches or detached commits without
/// any shared ref moving. Track the lock file's signature too, since an
/// unlock and relock with another reason can settle together. Lock contents
/// are unbounded and belong only in the paginated WORKTREES query.
///
/// The linked directory name covers additions and removals, and Git rewrites
/// its `gitdir` file when moving the checkout.
///
/// The per-entry hashes are XOR-folded, so the digest does not depend on
/// readdir order — entry names are unique within the directory, so no two
/// can cancel each other out. Add-then-remove returning to the previous
/// digest is correct: the set really is the one from before.
fn worktree_gen_record(repo: &gix::Repository, records: &mut Vec<OwnedGitStateRecord>) {
    // The main worktree is always one of them, and gix's `worktrees()`
    // counts only the linked ones. A bare repository has no main worktree,
    // so it contributes nothing.
    let mut count: u32 = u32::from(!repo.is_bare());
    let mut main = Fnv::new();
    main.write_file_sig(&repo.common_dir().join("HEAD"));
    let mut digest = main.finish();
    if let Ok(entries) = std::fs::read_dir(repo.common_dir().join("worktrees")) {
        for entry in entries.flatten() {
            let dir = entry.path();
            let gitdir = dir.join("gitdir");
            // Same test `worktrees()` uses to decide an entry is a
            // worktree at all, so the count cannot disagree with the list.
            if !gitdir.is_file() {
                continue;
            }
            count = count.saturating_add(1);
            let mut h = Fnv::new();
            h.write(yas_fssync::escape_path(&dir).as_bytes());
            if let Ok(mtime) = gitdir.metadata().and_then(|m| m.modified())
                && let Ok(since) = mtime.duration_since(std::time::UNIX_EPOCH)
            {
                h.write(&since.as_nanos().to_le_bytes());
            }
            h.write_file_sig(&dir.join("HEAD"));
            h.write_file_sig(&dir.join("locked"));
            digest ^= h.finish();
        }
    }
    push_git_state_record(records, &GitStateRecord::WorktreeGen { count, digest });
}

/// FNV-1a, so the digest is reproducible across processes and releases —
/// `DefaultHasher`'s algorithm is explicitly not.
struct Fnv(u64);

impl Fnv {
    fn new() -> Self {
        Fnv(0xcbf2_9ce4_8422_2325)
    }

    fn write(&mut self, bytes: &[u8]) {
        for &b in bytes {
            self.0 ^= u64::from(b);
            self.0 = self.0.wrapping_mul(0x100_0000_01b3);
        }
    }

    fn write_file_sig(&mut self, path: &Path) {
        if let Some(sig) = file_sig(path) {
            self.write(&[1]);
            self.write(&sig.size.to_le_bytes());
            self.write(&sig.mtime_s.to_le_bytes());
            self.write(&sig.mtime_ns.to_le_bytes());
            #[cfg(unix)]
            self.write(&sig.ino.to_le_bytes());
        } else {
            self.write(&[0]);
        }
    }

    fn finish(&self) -> u64 {
        self.0
    }
}

/// Every oid in a gitdir-root file, one per line — `MERGE_HEAD` holds
/// several during an octopus merge. Empty when the file is absent or has
/// no parseable hash.
fn read_git_file_oids(repo: &gix::Repository, name: &str) -> Vec<gix::ObjectId> {
    let Ok(text) = std::fs::read_to_string(repo.git_dir().join(name)) else {
        return Vec::new();
    };
    text.lines().filter_map(|l| l.trim().parse().ok()).collect()
}

/// Count `upstream..tip` and `tip..upstream`; `COUNTS_VALID` is withheld
/// past the walk budget. Callers memoize by the immutable oid pair.
fn ahead_behind(
    repo: &gix::Repository,
    walk_max: usize,
    tip: gix::ObjectId,
    upstream: gix::ObjectId,
) -> (u8, u32, u32) {
    let count = |from: gix::ObjectId, hide: gix::ObjectId| -> Option<u32> {
        // Use the same ancestry test as LOG, including on histories
        // where a parent's timestamp is later than its child's.
        let shallow = repo.shallow_commits().ok()?;
        let hidden = crate::requests::log_exclusions(
            repo,
            shallow.as_ref(),
            &[from],
            vec![hide],
            walk_max,
            &crate::Cancel::default(),
        )
        .ok()?;
        let iter = repo
            .rev_walk([from])
            .selected(|id| !hidden.contains(id))
            .ok()?;
        let mut n = 0u32;
        for item in iter {
            item.ok()?;
            n += 1;
            if n as usize > walk_max {
                return None;
            }
        }
        Some(n)
    };
    match (count(tip, upstream), count(upstream, tip)) {
        (Some(ahead), Some(behind)) => (GIT_UPSTREAM_COUNTS_VALID, ahead, behind),
        _ => (0, 0, 0),
    }
}

/// The configured upstream of `branch`: `(escaped tracking ref name,
/// Some(tip) | None when the ref is gone)`. None when no upstream at all.
fn upstream_of(
    repo: &gix::Repository,
    branch: &gix::refs::FullNameRef,
) -> Option<(String, Option<gix::ObjectId>)> {
    let tracking = repo
        .branch_remote_tracking_ref_name(branch, gix::remote::Direction::Fetch)?
        .ok()?;
    let escaped = crate::escape_bstr(tracking.as_bstr());
    match repo.find_reference(tracking.as_bstr()) {
        Ok(mut reference) => {
            let id = reference.peel_to_id().ok().map(|id| id.detach());
            Some((escaped, id))
        }
        Err(_) => Some((escaped, None)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// git's global ignore file is `$XDG_CONFIG_HOME/git/ignore`, falling
    /// back to `~/.config/git/ignore` — the file most checkouts really use,
    /// since `core.excludesFile` is usually unset. The engine has to name it
    /// exactly, or a watch is armed on the wrong directory and an edit to it
    /// never reaches the status view (#256).
    #[test]
    fn the_default_global_ignore_path_is_gits() {
        use std::ffi::OsStr;
        assert_eq!(
            xdg_ignore_path(Some(OsStr::new("/x/cfg")), Some(Path::new("/home/u"))),
            Some(PathBuf::from("/x/cfg/git/ignore")),
        );
        assert_eq!(
            xdg_ignore_path(None, Some(Path::new("/home/u"))),
            Some(PathBuf::from("/home/u/.config/git/ignore")),
        );
        // An empty XDG_CONFIG_HOME is unset, which is how git reads it.
        assert_eq!(
            xdg_ignore_path(Some(OsStr::new("")), Some(Path::new("/home/u"))),
            Some(PathBuf::from("/home/u/.config/git/ignore")),
        );
        // No home to anchor it: nothing to watch, rather than a guess.
        assert_eq!(xdg_ignore_path(None, None), None);
    }

    /// A full watch-event queue never blocks the notify callback: the
    /// first loss queues one rescan (an empty path set), later losses only
    /// keep the flag the engine folds into a rescan each pass.
    #[test]
    fn watch_overflow_coalesces_to_one_rescan() {
        let (tx, rx) = std::sync::mpsc::sync_channel::<EngineMsg>(2);
        let overflow = AtomicBool::new(false);
        let event = |name: &str| EngineMsg::Event {
            paths: vec![PathBuf::from(name)],
        };
        queue_event(&tx, &overflow, event("/a"));
        // Two loss signals: one rescan queued, the flag holding the rest.
        queue_rescan(&tx, &overflow);
        queue_rescan(&tx, &overflow);
        assert!(overflow.load(Ordering::Relaxed));
        // A drop while the queue is full routes to the same coalesced
        // path: nothing more is queued, the flag stands.
        queue_event(&tx, &overflow, event("/b"));
        assert!(overflow.load(Ordering::Relaxed));
        // The queue holds exactly the event and one rescan — the dropped
        // event and the second loss signal added nothing.
        assert!(
            matches!(rx.try_recv(), Ok(EngineMsg::Event { paths }) if paths == [PathBuf::from("/a")])
        );
        assert!(matches!(rx.try_recv(), Ok(EngineMsg::Event { paths }) if paths.is_empty()));
        assert!(rx.try_recv().is_err(), "no second rescan was queued");
    }
}
