//! Diff, patch, index, and worktree-status handlers (docs/git.md).
//!
//! Every diff view is the same primitive: flatten two endpoints (commit /
//! tree / index / worktree) into path→(mode, oid) maps, then walk them in
//! step. Worktree entries carry a zero oid until content is read; rename
//! detection is an exact-oid join (reported at similarity 100); the
//! ignore-whitespace modes compare normalized bytes before calling
//! something changed. Patches are aligned row records cut with imara-diff,
//! spans refined per word or character.

use std::collections::{BTreeMap, VecDeque};
use std::ops::{ControlFlow, Range};
use std::sync::Arc;

use crate::model::{
    GIT_DIFF_ENTRY_BINARY, GIT_DIFF_ENTRY_FILTERED, GIT_DIFF_ENTRY_SUBMODULE,
    GIT_DIFF_IGNORE_ALL_SPACE, GIT_DIFF_IGNORE_SPACE_CHANGE, GIT_DIFF_IGNORED, GIT_DIFF_RAW,
    GIT_DIFF_RENAME_LIMIT, GIT_DIFF_RENAMES, GIT_DIFF_TRUNCATED, GIT_DIFF_UNTRACKED,
    GIT_ENDPOINT_COMMIT, GIT_ENDPOINT_EMPTY, GIT_ENDPOINT_INDEX, GIT_ENDPOINT_MERGE_BASE,
    GIT_ENDPOINT_TREE, GIT_ENDPOINT_WORKTREE, GIT_INDEX_INTENT_TO_ADD, GIT_INDEX_SKIP_WORKTREE,
    GIT_INDEX_TRUNCATED, GIT_OID_NONE, GIT_PATCH_BINARY, GIT_PATCH_CHAR_SPANS,
    GIT_PATCH_FILE_BINARY, GIT_PATCH_FILE_FILTERED, GIT_PATCH_IGNORE_ALL_SPACE,
    GIT_PATCH_IGNORE_SPACE_CHANGE, GIT_PATCH_IGNORED, GIT_PATCH_NO_SPANS, GIT_PATCH_RAW,
    GIT_PATCH_RENAMES, GIT_PATCH_STRUCTURED, GIT_PATCH_TEXT, GIT_PATCH_TRUNCATED,
    GIT_PATCH_UNTRACKED, GIT_RENAME_MAX, GIT_STATE_STATUS_TRUNCATED, GIT_STATUS_CANCELLED,
    GIT_STATUS_CONFLICT, GIT_STATUS_ENTRY_CONFLICTED, GIT_STATUS_INVALID, GIT_STATUS_NO_MERGE_BASE,
    GIT_STATUS_NOT_FOUND, GIT_STATUS_OK, GIT_STATUS_OTHER, GIT_STATUS_TOO_LARGE,
    GIT_STATUS_WRONG_TYPE, GitDiffRecord, GitDiffRequest, GitEndpoint, GitIndexRecord,
    GitIndexRequest, GitOid, GitPatchRecord, GitPatchRequest, GitStateRecord, MAX_ENGINE_BYTES,
    MAX_PATCH_SPANS, OwnedGitDiffRecord, OwnedGitIndexRecord, OwnedGitPatchRecord,
    OwnedGitStateRecord, PATCH_FRAGMENT_BYTES, PatchResponse, Response, diff_response,
    index_response, patch_record_size, patch_records_response, patch_text_response,
    push_git_diff_record, push_git_index_record, push_git_patch_record, push_git_state_record,
};

use crate::{Budgets, Cancel, RepoHandle, is_zero_oid, oid_bytes, oid_from_engine};

/// One side of a flattened endpoint.
#[derive(Clone, PartialEq)]
struct Side {
    mode: u32,
    /// Zero for worktree entries whose content has not been hashed.
    oid: gix::ObjectId,
    /// Only sides that still need a disk read carry a signature. A later
    /// patch page can check that its cached change still names that file.
    worktree: Option<Arc<DiskSig>>,
    /// An untracked worktree entry that git ignores; drives the `!`
    /// porcelain letter (docs/git.md STATUS record).
    ignored: bool,
}

type Flat = BTreeMap<Vec<u8>, Side>;

/// A file's on-disk identity at the time the worktree was enumerated.
/// On Unix, inode and device catch replacements, and ctime can detect
/// in-place writes even when a copy restores the original size and mtime.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct DiskSig {
    size: u64,
    /// With core.symlinks=false a Git symlink can be an ordinary file on disk.
    is_symlink: bool,
    modified: Option<std::time::SystemTime>,
    #[cfg(unix)]
    ctime: (i64, i64),
    #[cfg(unix)]
    ino: u64,
    #[cfg(unix)]
    dev: u64,
}

impl DiskSig {
    fn of(md: &std::fs::Metadata) -> DiskSig {
        #[cfg(unix)]
        use std::os::unix::fs::MetadataExt;
        DiskSig {
            size: md.len(),
            is_symlink: md.is_symlink(),
            modified: md.modified().ok(),
            #[cfg(unix)]
            ctime: (md.ctime(), md.ctime_nsec()),
            #[cfg(unix)]
            ino: md.ino(),
            #[cfg(unix)]
            dev: md.dev(),
        }
    }
}

/// One proven content-equality: the file looked like `disk` when its
/// clean bytes matched index blob `oid`.
struct StatSig {
    disk: DiskSig,
    oid: gix::ObjectId,
    /// Only files containing CR can depend on the current text attributes.
    eol: Option<Eol>,
}

type StatCache = std::collections::HashMap<Vec<u8>, StatSig>;

/// Cross-snapshot caches for the status pipeline, owned by one state
/// engine (single-threaded use). The index is never written, so git's
/// stat-cache discipline lives here instead: a file whose stat matches an
/// earlier content-equal read is clean without re-reading, and a
/// touched-but-equal file is read once, not once per snapshot.
#[derive(Default)]
pub(crate) struct StatusCaches {
    /// HEAD-tree flatten memo, keyed by the tree's oid.
    head_flat: Option<(gix::ObjectId, Flat)>,
    /// Per-path stat cache (see [`StatSig`]).
    stats: StatCache,
}

fn zero_id(repo: &gix::Repository) -> gix::ObjectId {
    gix::ObjectId::null(repo.object_hash())
}

/// Limit the index scan to candidates for `filter`. Callers still check
/// component boundaries because the prefix range also covers `filterfoo`.
fn index_filter_range<'a>(index: &'a gix::index::File, filter: &[u8]) -> &'a [gix::index::Entry] {
    index
        .prefixed_entries(filter.into())
        .unwrap_or_else(|| sparse_parent(index, filter).map_or(&[], std::slice::from_ref))
}

/// A sparse directory entry ends in '/' and replaces every file below
/// it. It sorts immediately before any missing path inside that tree.
fn sparse_parent<'a>(index: &'a gix::index::File, path: &[u8]) -> Option<&'a gix::index::Entry> {
    if !index.is_sparse() {
        return None;
    }
    let pos = index.entry_index_by_path(path.into()).err()?;
    let entry = index.entries()[..pos].last()?;
    (entry.mode.is_sparse() && path.starts_with(entry.path(index).as_ref())).then_some(entry)
}

/// Resolve an exact path below a collapsed index directory. A matching
/// directory prefix alone does not mean the path is tracked.
fn sparse_entry(
    repo: &gix::Repository,
    index: &gix::index::File,
    path: &[u8],
) -> Option<(gix::objs::tree::EntryMode, gix::ObjectId)> {
    let parent = sparse_parent(index, path)?;
    let tree = repo.find_tree(parent.id).ok()?;
    let relative = &path[parent.path(index).len()..];
    crate::requests::lookup_tree_entry(tree, relative, None).ok()?
}

/// Expand a commit, tree or sparse index directory under `root`.
/// Both the root and filter are repository-relative.
fn flatten_tree(
    repo: &gix::Repository,
    id: gix::ObjectId,
    root: &[u8],
    filter: &[u8],
    flat: &mut Flat,
    cancel: &Cancel,
) -> Result<(), u8> {
    if cancel.is_cancelled() {
        return Err(GIT_STATUS_CANCELLED);
    }
    let filter = match filter.strip_prefix(root) {
        Some(relative) => relative,
        None if under_filter(root, filter) => b"",
        None => return Ok(()),
    };
    let object = repo.find_object(id).map_err(|_| GIT_STATUS_NOT_FOUND)?;
    let mut tree = object.peel_to_tree().map_err(|_| GIT_STATUS_NOT_FOUND)?;
    let mut prefix = [root, filter].concat();
    if !filter.is_empty() {
        let Some((mode, id)) = crate::requests::lookup_tree_entry(tree, filter, Some(cancel))?
        else {
            return Ok(());
        };
        if !mode.is_tree() {
            flat.insert(
                prefix,
                Side {
                    mode: mode.value() as u32,
                    oid: id,
                    worktree: None,
                    ignored: false,
                },
            );
            return Ok(());
        }
        tree = repo.find_tree(id).map_err(|_| GIT_STATUS_NOT_FOUND)?;
        prefix.push(b'/');
    }
    // The flat map determines the final order. Insert files as we go so
    // a large tree needs no second path list and can stop mid-traversal.
    let mut pending = Vec::new();
    loop {
        for entry in tree.iter() {
            if cancel.is_cancelled() {
                return Err(GIT_STATUS_CANCELLED);
            }
            let entry = entry.map_err(|_| GIT_STATUS_OTHER)?;
            let mut path = [prefix.as_slice(), entry.filename().as_ref()].concat();
            if entry.mode().is_tree() {
                path.push(b'/');
                pending.push((entry.object_id(), path));
            } else {
                flat.insert(
                    path,
                    Side {
                        mode: entry.mode().value() as u32,
                        oid: entry.object_id(),
                        worktree: None,
                        ignored: false,
                    },
                );
            }
        }
        let Some((id, next)) = pending.pop() else {
            break;
        };
        if cancel.is_cancelled() {
            return Err(GIT_STATUS_CANCELLED);
        }
        tree = repo.find_tree(id).map_err(|_| GIT_STATUS_OTHER)?;
        prefix = next;
    }
    Ok(())
}

/// The index stat cache proves equality only after Git's clean conversions.
/// A raw query needs the actual worktree bytes even on a clean checkout.
#[derive(Clone, Copy)]
enum WorktreeCheck<'a> {
    Raw,
    Normalized,
    Status(&'a StatCache),
}

/// Flatten an endpoint into path → side. `filter` restricts to a subtree.
/// `truncated` is set when the untracked walk hit its budget and returned a
/// partial set, so callers can raise the appropriate TRUNCATED flag.
#[allow(clippy::too_many_arguments)]
fn flatten(
    repo: &gix::Repository,
    endpoint: &GitEndpoint,
    filter: &[u8],
    untracked: bool,
    ignored: bool,
    budgets: &Budgets,
    cancel: &Cancel,
    truncated: &std::cell::Cell<bool>,
    check: WorktreeCheck<'_>,
) -> Result<Flat, u8> {
    let mut flat = Flat::new();
    match endpoint.kind {
        GIT_ENDPOINT_EMPTY => {}
        GIT_ENDPOINT_COMMIT | GIT_ENDPOINT_TREE => {
            if is_zero_oid(&endpoint.oid) {
                return Err(GIT_STATUS_NOT_FOUND);
            }
            let id = oid_from_engine(repo, &endpoint.oid);
            flatten_tree(repo, id, b"", filter, &mut flat, cancel)?;
        }
        GIT_ENDPOINT_INDEX | GIT_ENDPOINT_WORKTREE => {
            let workdir = if endpoint.kind == GIT_ENDPOINT_WORKTREE {
                Some(repo.workdir().ok_or(GIT_STATUS_INVALID)?)
            } else {
                None
            };
            let index = repo.index_or_empty().map_err(|_| GIT_STATUS_OTHER)?;
            let index_mtime = workdir.and_then(|_| file_mtime(index.path()));
            let fs = repo.filesystem_options().unwrap_or_default();
            let sparse_workdir = workdir.filter(|_| {
                index.is_sparse()
                    || repo
                        .config_snapshot()
                        .boolean("core.sparseCheckout")
                        .unwrap_or(false)
            });
            let mut absent_dir = Vec::<u8>::new();
            let mut attrs = std::cell::LazyCell::new(|| Attrs::new(repo));
            for entry in index_filter_range(&index, filter) {
                if cancel.is_cancelled() {
                    return Err(GIT_STATUS_CANCELLED);
                }
                let path: &[u8] = entry.path(&index).as_ref();
                if entry.mode.is_sparse() {
                    flatten_tree(repo, entry.id, path, filter, &mut flat, cancel)?;
                    if let Some(workdir) = sparse_workdir {
                        for (name, side) in flat.range_mut(path.to_vec()..) {
                            if !name.starts_with(path) {
                                break;
                            }
                            if cancel.is_cancelled() {
                                return Err(GIT_STATUS_CANCELLED);
                            }
                            restore_sparse_file(workdir, name, side, fs, &mut absent_dir);
                        }
                    }
                    continue;
                }
                if !under_filter(path, filter) || entry.stage() == gix::index::entry::Stage::Base {
                    continue;
                }
                // Files excluded from a sparse checkout retain their indexed
                // contents. On conflicted paths prefer the "ours" stage.
                let Some(workdir) = workdir.filter(|_| {
                    !entry
                        .flags
                        .contains(gix::index::entry::Flags::SKIP_WORKTREE)
                }) else {
                    let side = flat.entry(path.to_vec()).or_insert(Side {
                        mode: entry.mode.bits(),
                        oid: entry.id,
                        worktree: None,
                        ignored: false,
                    });
                    if let Some(workdir) = sparse_workdir {
                        restore_sparse_file(workdir, path, side, fs, &mut absent_dir);
                    }
                    continue;
                };
                let abs = workdir.join(gix::path::from_byte_slice(path));
                let Ok(md) = std::fs::symlink_metadata(&abs) else {
                    continue; // deleted from the worktree
                };
                // A gitlink's path is a directory, so the skip below would
                // drop every submodule from this side and report it deleted.
                // Its worktree side is the checked-out submodule's HEAD; one
                // that is not initialized reads as unchanged, like git.
                if md.is_dir() && entry.mode.bits() & 0o170000 == 0o160000 {
                    flat.insert(
                        path.to_vec(),
                        Side {
                            mode: entry.mode.bits(),
                            oid: submodule_head(&abs).unwrap_or(entry.id),
                            worktree: None,
                            ignored: false,
                        },
                    );
                    continue;
                }
                if !is_worktree_blob(&md) {
                    continue; // The tracked file was replaced by a non-blob entry.
                }
                // Index stat first; then the engine's own stat cache — a
                // stat unchanged since its content last hashed equal to
                // this same blob is clean without a read.
                let mode = worktree_mode(&md, entry.mode.bits(), fs);
                // Without running a filter there is no content to fall back
                // on. A hard link or backup can change ctime, and Git leaves
                // it stale in the index when core.trustctime is off.
                let stat = stat_matches(entry, &md, index_mtime)
                    && (inode_matches(entry, &md)
                        || (mode & 0o170000 == 0o100000
                            && attrs.as_mut().is_some_and(|attrs| attrs.is_filtered(path))));
                let unchanged = mode & 0o170000 == entry.mode.bits() & 0o170000
                    && match check {
                        WorktreeCheck::Normalized => stat,
                        WorktreeCheck::Status(cache) => {
                            stat || cache.get(path).is_some_and(|sig| {
                                sig.oid == entry.id
                                    && sig.disk == DiskSig::of(&md)
                                    && sig.eol.is_none_or(|eol| {
                                        attrs.as_mut().map_or(Eol::Raw, |a| a.eol(path)) == eol
                                    })
                            })
                        }
                        // EOL conversion changes the byte count. A filter
                        // can replace content without changing its size.
                        WorktreeCheck::Raw => {
                            stat && repo
                                .find_header(entry.id)
                                .is_ok_and(|h| h.size() == md.len())
                                && attrs.as_mut().is_some_and(|attrs| !attrs.is_filtered(path))
                        }
                    };
                flat.insert(
                    path.to_vec(),
                    Side {
                        mode,
                        oid: if unchanged { entry.id } else { zero_id(repo) },
                        worktree: (!unchanged).then(|| Arc::new(DiskSig::of(&md))),
                        ignored: false,
                    },
                );
            }
            if untracked && let Some(workdir) = workdir {
                collect_untracked(
                    repo, workdir, &index, filter, ignored, budgets, cancel, &mut flat, truncated,
                )?;
            }
        }
        _ => return Err(GIT_STATUS_INVALID),
    }
    Ok(flat)
}

/// A tracked file can reappear outside the sparse checkout before Git
/// refreshes SKIP_WORKTREE. Use its disk contents even without UNTRACKED.
/// Keep absent files at their indexed versions. In sorted order, one
/// missing directory lookup suffices for its entire excluded subtree.
fn restore_sparse_file(
    workdir: &std::path::Path,
    path: &[u8],
    side: &mut Side,
    fs: gix::fs::Capabilities,
    absent_dir: &mut Vec<u8>,
) {
    if !absent_dir.is_empty() && path.starts_with(absent_dir) {
        return;
    }
    for (i, &byte) in path.iter().enumerate() {
        if byte == b'/' {
            let dir = workdir.join(gix::path::from_byte_slice(&path[..i]));
            if !dir.symlink_metadata().is_ok_and(|md| md.is_dir()) {
                absent_dir.clear();
                absent_dir.extend_from_slice(&path[..=i]);
                return;
            }
        }
    }
    let abs = workdir.join(gix::path::from_byte_slice(path));
    let Ok(md) = abs.symlink_metadata() else {
        return;
    };
    if is_worktree_blob(&md) {
        side.mode = worktree_mode(&md, side.mode, fs);
        side.oid = side.oid.kind().null();
        side.worktree = Some(Arc::new(DiskSig::of(&md)));
    } else if md.is_dir() && side.mode == 0o160000 {
        side.oid = submodule_head(&abs).unwrap_or(side.oid);
    }
}

fn under_filter(path: &[u8], filter: &[u8]) -> bool {
    filter.is_empty()
        || path == filter
        || (path.len() > filter.len() && path.starts_with(filter) && path[filter.len()] == b'/')
}

/// A file's mtime as (seconds, nanoseconds) since the epoch, or None if it
/// cannot be read.
fn file_mtime(path: &std::path::Path) -> Option<(i64, u32)> {
    use std::time::UNIX_EPOCH;
    let d = std::fs::metadata(path)
        .and_then(|md| md.modified())
        .ok()?
        .duration_since(UNIX_EPOCH)
        .ok()?;
    Some((d.as_secs() as i64, d.subsec_nanos()))
}

/// Conservative index-stat match for entries the index can call clean.
///
/// Nanoseconds alone are not enough. Linux stamps mtimes from the coarse
/// clock, which only advances once per timer tick, so a file written twice
/// within one tick carries a byte-identical mtime both times — and a
/// same-size rewrite between the `git add` that recorded the stat and the
/// index write that followed it is then indistinguishable from no write at
/// all. That is the racy-git problem, and git's answer (`is_racy_stat`,
/// read-cache.c) is to distrust any entry whose recorded mtime is not
/// strictly older than the index file's own mtime: within that window the
/// stat proves nothing and the content must be read. `index_mtime` is that
/// timestamp; None (unreadable index) distrusts everything.
///
/// A false mismatch costs a content hash. Only a filtered path, whose
/// content we cannot compare, would be reported as modified.
fn stat_matches(
    entry: &gix::index::Entry,
    md: &std::fs::Metadata,
    index_mtime: Option<(i64, u32)>,
) -> bool {
    use std::time::UNIX_EPOCH;
    if u64::from(entry.stat.size) != md.len() {
        return false;
    }
    let Some(disk) = md
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
    else {
        return false;
    };
    let disk = (disk.as_secs() as i64, disk.subsec_nanos());
    if (i64::from(entry.stat.mtime.secs), entry.stat.mtime.nsecs) != disk {
        return false;
    }
    index_mtime.is_some_and(|index_mtime| index_mtime > disk)
}

/// Catch a rewrite that restored the original size and mtime. Changes to
/// metadata alone fail this check too, so confirm a mismatch by content.
#[cfg(unix)]
fn inode_matches(entry: &gix::index::Entry, md: &std::fs::Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    // Git stores the low 32 bits of the inode and timestamps.
    entry.stat.ino == md.ino() as u32
        && entry.stat.ctime.secs == md.ctime() as u32
        && entry.stat.ctime.nsecs == md.ctime_nsec() as u32
}

#[cfg(not(unix))]
fn inode_matches(_entry: &gix::index::Entry, _md: &std::fs::Metadata) -> bool {
    true
}

/// Only regular files and symlink targets can be stored in Git blobs.
/// Reading other entries as files would fail on sockets and block on FIFOs.
fn is_worktree_blob(md: &std::fs::Metadata) -> bool {
    md.is_file() || md.is_symlink()
}

fn worktree_mode(md: &std::fs::Metadata, index_mode: u32, fs: gix::fs::Capabilities) -> u32 {
    if md.is_symlink() || (!fs.symlink && index_mode == 0o120000) {
        return 0o120000;
    }
    #[cfg(unix)]
    if fs.executable_bit {
        use std::os::unix::fs::MetadataExt;
        // Git tracks only the owner's execute bit.
        return if md.mode() & 0o100 != 0 {
            0o100755
        } else {
            0o100644
        };
    }
    // Preserve the indexed executable bit on filesystems that ignore it.
    if index_mode == 0o100755 {
        0o100755
    } else {
        0o100644
    }
}

/// The commit a checked-out submodule's HEAD points at, i.e. the oid its
/// gitlink would take if it were staged. `None` when the working tree holds
/// no usable repository there (never initialized, or its gitdir is gone).
fn submodule_head(abs: &std::path::Path) -> Option<gix::ObjectId> {
    let sub = gix::open_opts(abs, gix::open::Options::isolated()).ok()?;
    sub.head_id().ok().map(|id| id.detach())
}

/// Untracked (and optionally ignored) files via a bounded walk honoring
/// the exclude stack.
#[allow(clippy::too_many_arguments)]
fn collect_untracked(
    repo: &gix::Repository,
    workdir: &std::path::Path,
    index: &gix::index::File,
    filter: &[u8],
    ignored: bool,
    budgets: &Budgets,
    cancel: &Cancel,
    flat: &mut Flat,
    truncated: &std::cell::Cell<bool>,
) -> Result<(), u8> {
    let worktree = repo.worktree().ok_or(GIT_STATUS_INVALID)?;
    let mut excludes = worktree.excludes(None).map_err(|_| GIT_STATUS_OTHER)?;
    let fs = repo.filesystem_options().unwrap_or_default();
    let mut stack: Vec<std::path::PathBuf> = vec![workdir.to_path_buf()];
    let mut seen = 0usize;
    while let Some(dir) = stack.pop() {
        if cancel.is_cancelled() {
            return Err(GIT_STATUS_CANCELLED);
        }
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            if cancel.is_cancelled() {
                return Err(GIT_STATUS_CANCELLED);
            }
            seen += 1;
            if seen > budgets.untracked_scan_max {
                truncated.set(true); // bounded: partial untracked view
                return Ok(());
            }
            let abs = entry.path();
            let Some(rel_bytes) = crate::worktree_relative_git_path(&abs, workdir) else {
                continue;
            };
            let mut rel_vec = rel_bytes.to_vec();
            if rel_vec.is_empty() || rel_vec == b".git" || rel_vec.ends_with(b"/.git") {
                continue;
            }
            let Ok(md) = entry.metadata() else { continue };
            let is_dir = md.is_dir();
            if !is_dir && !is_worktree_blob(&md) {
                continue;
            }
            // With a filter, only directories that can contain it (its
            // ancestors) or sit under it are worth descending; files
            // outside the filter never match.
            let filter_relevant = filter.is_empty()
                || under_filter(&rel_vec, filter)
                || (is_dir
                    && filter.len() > rel_vec.len()
                    && filter.starts_with(&rel_vec)
                    && filter[rel_vec.len()] == b'/');
            if !filter_relevant {
                continue;
            }
            let mode = if is_dir {
                gix::index::entry::Mode::DIR
            } else {
                gix::index::entry::Mode::FILE
            };
            let rel_bstr: &gix::bstr::BStr = rel_bytes.as_ref();
            let excluded = excludes
                .at_entry(rel_bstr, Some(mode))
                .map(|platform| platform.is_excluded())
                .unwrap_or(false);
            if excluded && !ignored {
                continue;
            }
            if is_dir {
                // A submodule's files belong to the submodule's own repo and
                // its own status; walking in would report the whole checkout
                // (`.git` included) as untracked in the superproject.
                let gitlink = index
                    .entry_by_path(rel_bytes.as_ref())
                    .is_some_and(|e| e.mode.bits() & 0o170000 == 0o160000);
                // A filter inside the submodule can exclude the gitlink
                // itself from the flattened map. Consult the index tree.
                let sparse_mode = sparse_entry(repo, index, &rel_vec).map(|(mode, _)| mode);
                if gitlink || sparse_mode.is_some_and(|mode| mode.is_commit()) {
                    continue;
                }
                // Git treats an embedded checkout as one untracked entry
                // unless the outer index already tracks paths inside it.
                // A linked worktree uses a .git file instead of a directory.
                rel_vec.push(b'/');
                let tracked = sparse_mode.is_some_and(|mode| mode.is_tree())
                    || index.prefixed_entries(rel_vec.as_slice().into()).is_some();
                rel_vec.pop();
                if !tracked
                    && abs
                        .join(".git")
                        .symlink_metadata()
                        .is_ok_and(|m| m.is_dir() || m.is_file())
                    && let Ok(child) = gix::open_opts(&abs, gix::open::Options::isolated())
                {
                    if under_filter(&rel_vec, filter) {
                        flat.insert(
                            rel_vec,
                            Side {
                                mode: 0o160000,
                                oid: child
                                    .head_id()
                                    .map_or_else(|_| zero_id(repo), |id| id.detach()),
                                worktree: None,
                                ignored: excluded,
                            },
                        );
                    }
                    continue;
                }
                stack.push(abs);
                continue;
            }
            if index.entry_by_path(rel_bytes.as_ref()).is_some()
                || (index.is_sparse() && flat.contains_key(&rel_vec))
            {
                continue;
            }
            flat.insert(
                rel_vec,
                Side {
                    mode: worktree_mode(&md, 0o100644, fs),
                    oid: zero_id(repo),
                    worktree: Some(Arc::new(DiskSig::of(&md))),
                    ignored: excluded,
                },
            );
        }
    }
    Ok(())
}

/// One computed difference, pre-rename-join.
struct Change {
    path: Vec<u8>,
    st: u8,
    old: Option<Side>,
    new: Option<Side>,
    /// 0-100, meaningful for `R`: 100 from the exact-oid join, else the
    /// measured content similarity.
    similarity: u8,
}

impl Change {
    fn new(path: Vec<u8>, st: u8, old: Option<Side>, new: Option<Side>) -> Change {
        Change {
            path,
            st,
            old,
            new,
            similarity: 0,
        }
    }

    /// Both DIFF and PATCH resume after the new path, or the old path
    /// for a deletion. A rename stores both names separated by a NUL.
    fn key(&self) -> &[u8] {
        self.rename().map_or(&self.path, |(_, new)| new)
    }

    fn rename(&self) -> Option<(&[u8], &[u8])> {
        if self.st != b'R' {
            return None;
        }
        let pos = self.path.iter().position(|&b| b == 0)?;
        Some((&self.path[..pos], &self.path[pos + 1..]))
    }

    fn diff_paths(&self) -> (&[u8], &[u8]) {
        self.rename().unwrap_or_else(|| {
            let path = self.path.as_slice();
            (
                if self.old.is_some() { path } else { &[] },
                if self.new.is_some() { path } else { &[] },
            )
        })
    }

    fn paths_fit(&self, limits: crate::native::ListingLimits) -> bool {
        let (old, new) = self.diff_paths();
        (old.is_empty() || (limits.can_encode_path)(old))
            && (new.is_empty() || new == old || (limits.can_encode_path)(new))
    }

    fn has_gitlink(&self) -> bool {
        self.old
            .iter()
            .chain(&self.new)
            .any(|s| s.mode & 0o170000 == 0o160000)
    }

    fn same_object(&self) -> bool {
        matches!((&self.old, &self.new),
            (Some(old), Some(new)) if !old.oid.is_null() && old.oid == new.oid)
    }

    fn heap_bytes(&self) -> usize {
        let signatures = self
            .old
            .iter()
            .chain(&self.new)
            .filter(|side| side.worktree.is_some())
            .count();
        self.path.capacity() + signatures * (size_of::<DiskSig>() + 2 * size_of::<usize>())
    }
}

/// A cached status or rename can outlive the file it describes.
fn worktree_unchanged(repo: &gix::Repository, path: &[u8], side: &Option<Side>) -> bool {
    let Some(side) = side else { return true };
    let Some(expected) = side.worktree.as_deref() else {
        return true;
    };
    let Some(workdir) = repo.workdir() else {
        return false;
    };
    let abs = workdir.join(gix::path::from_byte_slice(path));
    std::fs::symlink_metadata(abs).is_ok_and(|md| {
        is_worktree_blob(&md)
            && DiskSig::of(&md) == *expected
            && worktree_mode(
                &md,
                side.mode,
                repo.filesystem_options().unwrap_or_default(),
            ) == side.mode
    })
}

/// Read one side's bytes: blob by oid, or the worktree file. A worktree
/// symlink yields its target path (git's symlink blob content), never the
/// pointed-at file's bytes.
///
/// A worktree side reads from disk even when it carries an oid: that oid is
/// the hash `modified_status` computed for the file it read, and nothing
/// writes it to the object database, so the odb has the blob only when the
/// same content happens to be staged or committed.
fn side_bytes(
    repo: &gix::Repository,
    workdir: Option<&std::path::Path>,
    path: &[u8],
    side: &Side,
) -> Option<Vec<u8>> {
    if side.worktree.is_none() && !side.oid.is_null() {
        // detach() moves the decoded buffer out — no copy.
        return repo.find_object(side.oid).ok().map(|o| o.detach().data);
    }
    let workdir = workdir?;
    let abs = workdir.join(gix::path::from_byte_slice(path));
    if side.worktree.as_ref().is_some_and(|disk| disk.is_symlink) {
        let target = std::fs::read_link(&abs).ok()?;
        return Some(gix::path::into_bstr(target).into_owned().into());
    }
    std::fs::read(abs).ok()
}

/// Worktree reads may be deferred to a later page. A missing file must
/// not turn into an empty blob. Apply the same EOL rules as the comparison.
fn patch_side_bytes(
    repo: &gix::Repository,
    attrs: Option<&mut Attrs<'_>>,
    (path, side): (&[u8], Option<&Side>),
    other: Option<(&Side, &[u8])>,
    input_cap: u64,
) -> Result<Vec<u8>, u8> {
    let Some(side) = side else {
        return Ok(Vec::new());
    };
    if side.mode & 0o170000 == 0o160000 {
        if side.oid.is_null() {
            // An untracked checkout with an unborn HEAD has no commit.
            return Ok(Vec::new());
        }
        // A gitlink names a commit in a different repository. Git diffs
        // the ID itself as a single line, including for `git apply`.
        return Ok(format!("Subproject commit {}\n", side.oid.to_hex()).into_bytes());
    }
    if side.worktree.is_none() && side.oid.is_empty_blob() {
        return Ok(Vec::new());
    }
    let bytes = side_bytes(repo, repo.workdir(), path, side).ok_or(if side.worktree.is_some() {
        GIT_STATUS_CONFLICT
    } else {
        GIT_STATUS_NOT_FOUND
    })?;
    if side.worktree.is_some()
        && let Some(attrs) = attrs
    {
        attrs
            .eol(path)
            .normalize(repo, side, bytes, other, input_cap)
    } else {
        Ok(bytes)
    }
}

/// Binary sniff (NUL in the first 8 KiB) without materializing whole
/// sides: worktree files read at most 8 KiB from disk; object sides
/// borrow the decoded blob and memoize the verdict by oid, so a rename
/// pair or duplicated blob sniffs once. Over-cap sides count as binary
/// unread, as everywhere else.
fn side_is_binary(
    repo: &gix::Repository,
    workdir: Option<&std::path::Path>,
    path: &[u8],
    side: &Side,
    input_cap: u64,
    memo: &mut std::collections::HashMap<gix::ObjectId, bool>,
) -> bool {
    if side.worktree.is_none() && !side.oid.is_null() {
        if let Some(&binary) = memo.get(&side.oid) {
            return binary;
        }
        let over_cap = repo
            .find_header(side.oid)
            .ok()
            .is_some_and(|h| h.size() > input_cap);
        let binary = over_cap
            || repo
                .find_object(side.oid)
                .ok()
                .is_some_and(|o| looks_binary(&o.data));
        memo.insert(side.oid, binary);
        return binary;
    }
    let Some(workdir) = workdir else {
        return false;
    };
    let abs = workdir.join(gix::path::from_byte_slice(path));
    if side.worktree.as_ref().is_some_and(|disk| disk.is_symlink) {
        let Ok(target) = std::fs::read_link(&abs) else {
            return false;
        };
        let bytes: Vec<u8> = gix::path::into_bstr(target).into_owned().into();
        return looks_binary(&bytes);
    }
    if std::fs::symlink_metadata(&abs).is_ok_and(|md| md.len() > input_cap) {
        return true;
    }
    std::fs::File::open(abs).is_ok_and(binary_prefix)
}

fn binary_prefix(mut file: impl std::io::Read) -> bool {
    let mut head = [0u8; 8192];
    let mut filled = 0usize;
    while filled < head.len() {
        match file.read(&mut head[filled..]) {
            Ok(0) => break,
            Ok(n) => filled += n,
            Err(_) => return false,
        }
    }
    head[..filled].contains(&0)
}

/// Small files and symlink targets use the normal in-memory comparison.
fn large_worktree_file(
    workdir: Option<&std::path::Path>,
    path: &[u8],
    side: &Side,
) -> Option<std::fs::File> {
    if side.worktree.as_ref()?.size <= 8192 || side.mode & 0o170000 != 0o100000 {
        return None;
    }
    let abs = workdir?.join(gix::path::from_byte_slice(path));
    let metadata = std::fs::symlink_metadata(&abs).ok()?;
    if !metadata.is_file() || metadata.len() <= 8192 {
        return None;
    }
    std::fs::File::open(abs).ok()
}

/// The byte length of one side without materializing it — for the input
/// size cap. Blob header for objects, filesystem metadata for the worktree.
fn side_len(
    repo: &gix::Repository,
    workdir: Option<&std::path::Path>,
    path: &[u8],
    side: &Side,
) -> Option<u64> {
    if side.worktree.is_none() && !side.oid.is_null() {
        return repo.find_header(side.oid).ok().map(|h| h.size());
    }
    let abs = workdir?.join(gix::path::from_byte_slice(path));
    std::fs::symlink_metadata(&abs).ok().map(|m| m.len())
}

fn normalize_ws(bytes: &[u8], mode: u8) -> Vec<u8> {
    let unterminated = bytes.last().is_some_and(|&b| b != b'\n');
    let mut out = Vec::with_capacity(bytes.len() + usize::from(unterminated));
    if mode & GIT_DIFF_IGNORE_ALL_SPACE != 0 {
        out.extend(bytes.iter().copied().filter(|b| !b" \t\r".contains(b)));
    } else {
        // -b: whitespace runs compare equal, trailing whitespace ignored.
        for line in bytes.split_inclusive(|&b| b == b'\n') {
            let (body, nl) = match line.last() {
                Some(b'\n') => (&line[..line.len() - 1], true),
                _ => (line, false),
            };
            let trimmed = body
                .iter()
                .rposition(|b| !b" \t\r".contains(b))
                .map(|i| &body[..=i])
                .unwrap_or(b"");
            let mut in_space = false;
            for &b in trimmed {
                if b" \t\r".contains(&b) {
                    if !in_space {
                        out.push(b' ');
                    }
                    in_space = true;
                } else {
                    in_space = false;
                    out.push(b);
                }
            }
            if nl {
                out.push(b'\n');
            }
        }
    }
    // Like Git -b and -w, compare each line without trailing whitespace,
    // including the final LF. Preserve a token even for an unterminated
    // whitespace-only line so hunks still index the original bytes.
    if unterminated {
        out.push(b'\n');
    }
    out
}

/// The path→changes walk shared by `GIT_DIFF`, `GIT_PATCH`, and STATUS.
/// `ws` carries the ignore-whitespace bits (0 = exact). `stats` is the
/// status pipeline's stat cache, fed by proven content equalities.
#[allow(clippy::too_many_arguments)]
/// What `diff_flats` produced, plus whether rename scoring was skipped.
struct Changes {
    changes: Vec<Change>,
    rename_limit_hit: bool,
}

#[allow(clippy::too_many_arguments)]
fn diff_flats(
    repo: &gix::Repository,
    workdir: Option<&std::path::Path>,
    old: &Flat,
    new: &Flat,
    ws: u8,
    renames: bool,
    // `rename_threshold` 0 = exact-oid join only; 1..=100 scores content.
    rename_threshold: u8,
    rename_limit: usize,
    input_cap: u64,
    stream: bool,
    cancel: &Cancel,
    mut stats: Option<&mut StatCache>,
    // Per-path gitattributes, or None for a raw comparison.
    mut attrs: Option<&mut Attrs<'_>>,
) -> Result<Changes, u8> {
    let mut changes: Vec<Change> = Vec::new();
    let mut old_iter = old.iter().peekable();
    let mut new_iter = new.iter().peekable();
    loop {
        if cancel.is_cancelled() {
            return Err(GIT_STATUS_CANCELLED);
        }
        match (old_iter.peek(), new_iter.peek()) {
            (Some((op, ov)), Some((np, nv))) => {
                if op == np {
                    let mut hashed = None;
                    let eol = if ov.worktree.is_some() || nv.worktree.is_some() {
                        attrs.as_deref_mut().map_or(Eol::Raw, |attrs| attrs.eol(op))
                    } else {
                        Eol::Raw
                    };
                    if (ov != nv || nv.worktree.is_some())
                        && let Some(st) = modified_status(
                            repo,
                            workdir,
                            op,
                            ov,
                            nv,
                            ws,
                            input_cap,
                            stream,
                            stats.as_deref_mut(),
                            &mut hashed,
                            eol,
                            cancel,
                        )
                    {
                        // A worktree side whose content was read is no
                        // longer unhashed: carrying the oid makes both
                        // DIFF_ENTRY.new_oid and STATUS.oid real.
                        let mut new_side = (*nv).clone();
                        if let Some(oid) = hashed {
                            new_side.oid = oid;
                        }
                        changes.push(Change::new(
                            (*op).clone(),
                            st,
                            Some((*ov).clone()),
                            Some(new_side),
                        ));
                    }
                    old_iter.next();
                    new_iter.next();
                } else if op < np {
                    changes.push(Change::new((*op).clone(), b'D', Some((*ov).clone()), None));
                    old_iter.next();
                } else {
                    changes.push(Change::new((*np).clone(), b'A', None, Some((*nv).clone())));
                    new_iter.next();
                }
            }
            (Some((op, ov)), None) => {
                changes.push(Change::new((*op).clone(), b'D', Some((*ov).clone()), None));
                old_iter.next();
            }
            (None, Some((np, nv))) => {
                changes.push(Change::new((*np).clone(), b'A', None, Some((*nv).clone())));
                new_iter.next();
            }
            (None, None) => break,
        }
    }
    let rename_limit_hit = if renames {
        join_renames_scored(
            repo,
            attrs,
            &mut changes,
            rename_threshold,
            rename_limit,
            input_cap,
            cancel,
        )?
    } else {
        false
    };
    Ok(Changes {
        changes,
        rename_limit_hit,
    })
}

/// Decide whether a same-path pair actually differs (hashing worktree
/// content and applying whitespace normalization as needed); the status
/// letter, or None when equal. With `stats`, a proven byte equality
/// between an index blob (`old`) and the worktree file (`new`) is
/// recorded so later snapshots skip the read; the stat is captured BEFORE
/// the read, so a write racing the read invalidates the recorded
/// signature, never the verdict.
#[allow(clippy::too_many_arguments)]
fn modified_status(
    repo: &gix::Repository,
    workdir: Option<&std::path::Path>,
    path: &[u8],
    old: &Side,
    new: &Side,
    ws: u8,
    input_cap: u64,
    // Hash large worktree files in place where that settles the comparison.
    stream: bool,
    stats: Option<&mut StatCache>,
    // Set to the worktree content hash when this call read the file, so a
    // caller gets the oid for free rather than reading the bytes twice
    // (docs/design/git.md STATUS `oid`).
    hashed: &mut Option<gix::ObjectId>,
    // Normalize only regular worktree files according to their attributes.
    eol: Eol,
    cancel: &Cancel,
) -> Option<u8> {
    let type_change = (old.mode & 0o170000) != (new.mode & 0o170000);
    let content_maybe_differs =
        new.worktree.is_some() || old.worktree.is_some() || old.oid != new.oid;
    if !content_maybe_differs {
        return if old.mode != new.mode {
            Some(if type_change { b'T' } else { b'M' })
        } else {
            None
        };
    }
    // A gitlink identifies a commit in a different repository. Neither
    // whitespace rules nor worktree comparisons can turn it into a blob.
    if old.mode & 0o170000 == 0o160000 || new.mode & 0o170000 == 0o160000 {
        return Some(if type_change { b'T' } else { b'M' });
    }
    // Fast path: two content-addressed objects (no worktree side) with
    // differing oids provably differ — no need to read either blob. Avoids
    // reading full content of every changed file in a commit/index diff.
    if ws == 0 && old.worktree.is_none() && new.worktree.is_none() {
        return Some(if type_change { b'T' } else { b'M' });
    }
    // Never materialize a side larger than the input cap just to compare it:
    // an over-cap pair counts as changed without reading content, matching
    // the binary/patch paths' cap and keeping this pre-loop check bounded.
    let over_cap = side_len(repo, workdir, path, old).unwrap_or(0) > input_cap
        || side_len(repo, workdir, path, new).unwrap_or(0) > input_cap;
    if over_cap && !stream {
        return Some(if type_change { b'T' } else { b'M' });
    }
    // The structured patch prepass needs only the status. Avoid reading
    // both sides of every large file before the first page. When comparing
    // raw bytes, a size change suffices, otherwise stream the worktree
    // object ID. Only normalized text needs the full comparison below.
    let (disk, object) = if new.worktree.is_some() {
        (new, old)
    } else {
        (old, new)
    };
    if stream
        && object.worktree.is_none()
        && let Some(sig) = disk.worktree.as_deref()
        && disk.mode & 0o170000 == 0o100000
    {
        use std::io::Seek;
        if old.mode != new.mode {
            return Some(if type_change { b'T' } else { b'M' });
        }
        // Check both growth and shrinkage before reading either side. Even
        // a file consisting entirely of CRLF pairs can only halve in size.
        let object_len = side_len(repo, workdir, path, object);
        let min_len = eol.min_len(sig.size);
        if ws == 0 && object_len.is_some_and(|len| !(min_len..=sig.size).contains(&len)) {
            return Some(b'M');
        }
        if let Some(mut file) = large_worktree_file(workdir, path, disk) {
            let raw =
                (ws == 0 && eol == Eol::Raw) || (eol != Eol::Text && binary_prefix(&mut file));
            if raw || over_cap {
                // Exact equality after clean conversion proves equality
                // under either whitespace filter too.
                let rule = if raw { Eol::Raw } else { eol };
                if file.rewind().is_ok()
                    && let Ok(metadata) = file.metadata()
                    && let Some(len) = object_len
                    && rule.matches_stream(&mut file, metadata.len(), object.oid, len, cancel)
                {
                    return None;
                }
                return Some(b'M');
            }
        }
    }
    if over_cap {
        return Some(if type_change { b'T' } else { b'M' });
    }
    // The worktree signature predates the read. A missing mtime is
    // insufficient proof of equality for future status snapshots.
    let cacheable =
        ws == 0 && !old.oid.is_null() && old.worktree.is_none() && new.worktree.is_some();
    let disk = new
        .worktree
        .as_deref()
        .copied()
        .filter(|sig| sig.modified.is_some());
    // Content check: worktree side re-hashes; whitespace modes compare
    // normalized bytes.
    match (
        side_bytes(repo, workdir, path, old),
        side_bytes(repo, workdir, path, new),
    ) {
        (Some(a), Some(b)) => {
            let disk_len = b.len();
            let Ok(a) = eol.normalize(repo, old, a, Some((new, &b)), input_cap) else {
                return Some(if type_change { b'T' } else { b'M' });
            };
            let Ok(b) = eol.normalize(repo, new, b, Some((old, &a)), input_cap) else {
                return Some(if type_change { b'T' } else { b'M' });
            };
            // Whitespace options are for line diffs. A single space or CR
            // in a binary blob is data, including below the streaming cutoff.
            let equal = if ws == 0 || looks_binary(&a) || looks_binary(&b) {
                a == b
            } else {
                normalize_ws(&a, ws) == normalize_ws(&b, ws)
            };
            if let Some(cache) = stats
                && cacheable
            {
                match (equal, disk) {
                    (true, Some(disk)) => {
                        cache.insert(
                            path.to_vec(),
                            StatSig {
                                disk,
                                oid: old.oid,
                                eol: (disk_len != b.len() || b.contains(&b'\r')).then_some(eol),
                            },
                        );
                    }
                    _ => {
                        cache.remove(path);
                    }
                }
            }
            if equal {
                if old.mode != new.mode {
                    Some(if type_change { b'T' } else { b'M' })
                } else {
                    None
                }
            } else {
                if new.worktree.is_some() {
                    *hashed = Some(
                        gix::objs::compute_hash(repo.object_hash(), gix::object::Kind::Blob, &b)
                            .unwrap_or_else(|_| repo.object_hash().null()),
                    );
                }
                Some(if type_change { b'T' } else { b'M' })
            }
        }
        _ => Some(if type_change { b'T' } else { b'M' }),
    }
}

/// Rename joining, in two passes: the cheap exact-oid join always, then —
/// when the request named a similarity threshold — content scoring over
/// what is left. Returns true when the candidate set exceeded `limit` and
/// the similarity pass was skipped, which the response reports as
/// `RENAME_LIMIT` rather than quietly showing delete+add pairs.
///
/// YAS scores flattened path maps to cover index and worktree endpoints.
/// `gix_diff::rewrites::Tracker` only accepts tree-diff changes.
fn join_renames_scored(
    repo: &gix::Repository,
    mut attrs: Option<&mut Attrs<'_>>,
    changes: &mut Vec<Change>,
    threshold: u8,
    limit: usize,
    input_cap: u64,
    cancel: &Cancel,
) -> Result<bool, u8> {
    join_renames(changes);
    // Only 0 opts out. 100 is a percentage like any other — the strictest
    // one, matching a pair whose content scores identical without the blobs
    // being byte-identical (a mode change, or an eol normalization that
    // makes the two sides equal), which the exact-oid join above cannot see.
    if threshold == 0 {
        return Ok(false);
    }
    let deletes: Vec<usize> = (0..changes.len())
        .filter(|&i| changes[i].st == b'D' && !changes[i].has_gitlink())
        .collect();
    let adds: Vec<usize> = (0..changes.len())
        .filter(|&i| changes[i].st == b'A' && !changes[i].has_gitlink())
        .collect();
    if deletes.is_empty() || adds.is_empty() {
        return Ok(false);
    }
    // git's own guard (diff.renameLimit): the pass is quadratic in the
    // unmatched candidate set, so past the limit fall back to the exact
    // join and say so.
    if deletes.len().saturating_mul(adds.len()) > limit {
        return Ok(true);
    }

    // The common byte weight cannot exceed the smaller file. Exclude
    // impossible pairs before reading either side.
    let workdir = repo.workdir();
    #[derive(Clone, Copy)]
    struct Candidate {
        len: Option<u64>,
        eol: Eol,
        kind: u32,
    }
    let mut sizes = |indices: &[usize]| {
        indices
            .iter()
            .map(|&i| {
                if cancel.is_cancelled() {
                    return Err(GIT_STATUS_CANCELLED);
                }
                let change = &changes[i];
                let side = change
                    .old
                    .as_ref()
                    .or(change.new.as_ref())
                    .expect("rename candidate is an addition or deletion");
                let eol = if side.worktree.is_some() && side.mode & 0o170000 == 0o100000 {
                    attrs
                        .as_deref_mut()
                        .map_or(Eol::Raw, |a| a.eol(&change.path))
                } else {
                    Eol::Raw
                };
                Ok(Candidate {
                    len: side_len(repo, workdir, &change.path, side),
                    eol,
                    kind: side.mode & 0o170000,
                })
            })
            .collect::<Result<Vec<_>, _>>()
    };
    let del_sizes = sizes(&deletes)?;
    let add_sizes = sizes(&adds)?;
    let possible = |old: Candidate, new: Candidate| {
        // Git represents a type change as delete + add, never as a rename.
        if old.kind != new.kind
            || old.len.is_some_and(|n| n > input_cap)
            || new.len.is_some_and(|n| n > input_cap)
        {
            return false;
        }
        let (Some(a), Some(b)) = (old.len, new.len) else {
            return true;
        };
        // The larger side may shrink during CRLF conversion. Use the
        // closest possible lengths until we have the normalized contents.
        let small = u128::from(a.min(b));
        let large = u128::from(old.eol.min_len(a).max(new.eol.min_len(b))).max(small);
        200 * small >= u128::from(threshold) * (small + large)
    };
    let read = |change: &Change, candidate: Candidate| {
        let side = change.old.as_ref().or(change.new.as_ref())?;
        let path = &change.path;
        if large_worktree_file(workdir, path, side).is_some_and(binary_prefix) {
            return None;
        }
        let bytes = side_bytes(repo, workdir, path, side)?;
        if looks_binary(&bytes) {
            return None;
        }
        candidate
            .eol
            .normalize(repo, side, bytes, None, input_cap)
            .ok()
    };

    // A single addition can have up to `limit` plausible sources. Bound
    // the total hash table capacity held between additions and score
    // larger sources transiently. A consumed or unreadable source is done.
    enum Source {
        Pending,
        Cached(LineSig),
        Done,
    }
    let mut sources = Vec::from_iter(deletes.iter().map(|_| Source::Pending));
    let mut available_slots = 1_000_000;
    let mut any_joined = false;
    for (index, (&add_idx, size)) in adds.iter().zip(add_sizes).enumerate() {
        if cancel.is_cancelled() {
            return Err(GIT_STATUS_CANCELLED);
        }
        let mut candidates = sources
            .iter_mut()
            .enumerate()
            .filter(|(slot, source)| {
                !matches!(source, Source::Done) && possible(del_sizes[*slot], size)
            })
            .peekable();
        if candidates.peek().is_none() {
            continue;
        }
        let Some(bytes) = read(&changes[add_idx], size) else {
            continue;
        };
        let add_sig = LineSig::of(bytes, cancel)?;
        let mut best: Option<(usize, u8)> = None;
        for (slot, source) in candidates {
            if cancel.is_cancelled() {
                return Err(GIT_STATUS_CANCELLED);
            }
            let score = if let Source::Cached(sig) = source {
                sig.similarity(&add_sig, cancel)?
            } else {
                let Some(bytes) = read(&changes[deletes[slot]], del_sizes[slot]) else {
                    *source = Source::Done;
                    continue;
                };
                let sig = LineSig::of(bytes, cancel)?;
                let score = sig.similarity(&add_sig, cancel)?;
                if index + 1 < adds.len() && sig.lines.capacity() <= available_slots {
                    available_slots -= sig.lines.capacity();
                    *source = Source::Cached(sig);
                }
                score
            };
            if score >= threshold && best.is_none_or(|(_, b)| score > b) {
                best = Some((slot, score));
                if score == 100 {
                    break;
                }
            }
        }
        let Some((slot, score)) = best else { continue };
        if let Source::Cached(sig) = &sources[slot] {
            available_slots += sig.lines.capacity();
        }
        sources[slot] = Source::Done;
        let del_idx = deletes[slot];
        let old_path = changes[del_idx].path.clone();
        let old_side = changes[del_idx].old.clone();
        let mut both = old_path;
        both.push(0);
        both.extend_from_slice(&changes[add_idx].path);
        let change = &mut changes[add_idx];
        change.st = b'R';
        change.old = old_side;
        change.path = both;
        change.similarity = score;
        changes[del_idx].st = 0;
        any_joined = true;
    }
    if any_joined {
        changes.retain(|change| change.st != 0);
    }
    Ok(false)
}

/// A file's content reduced to hashed lines, weighted by line length, for
/// similarity scoring. Byte weighting rather than line counting so a file
/// of many short lines does not outweigh the content that actually moved.
struct LineSig {
    lines: std::collections::HashMap<u64, u64>,
    total: u64,
}

impl LineSig {
    fn of(bytes: Vec<u8>, cancel: &Cancel) -> Result<Self, u8> {
        use std::hash::Hasher;
        let mut lines: std::collections::HashMap<u64, u64> = Default::default();
        for line in imara_diff::sources::byte_lines(&bytes) {
            let mut hasher = std::collections::hash_map::DefaultHasher::new();
            for chunk in line.chunks(64 * 1024) {
                if cancel.is_cancelled() {
                    return Err(GIT_STATUS_CANCELLED);
                }
                hasher.write(chunk);
            }
            *lines.entry(hasher.finish()).or_default() += line.len() as u64;
        }
        Ok(LineSig {
            lines,
            total: bytes.len() as u64,
        })
    }

    /// Percentage of shared content by byte weight.
    fn similarity(&self, other: &LineSig, cancel: &Cancel) -> Result<u8, u8> {
        let denom = self.total + other.total;
        if denom == 0 {
            return Ok(100);
        }
        let (mut small, mut large) = (&self.lines, &other.lines);
        if small.len() > large.len() {
            std::mem::swap(&mut small, &mut large);
        }
        let mut common = 0;
        for (hash, weight) in small {
            if cancel.is_cancelled() {
                return Err(GIT_STATUS_CANCELLED);
            }
            common += large.get(hash).copied().unwrap_or(0).min(*weight);
        }
        Ok(((2 * common * 100) / denom).min(100) as u8)
    }
}

/// Exact-oid rename join: a deletion and an addition of the same type
/// with the same non-null oid collapse into one rename (similarity 100).
fn join_renames(changes: &mut Vec<Change>) {
    let mut by_oid = std::collections::HashMap::new();
    // Keep every source, including repeated blobs and gitlinks. Pop them
    // in path order so identical objects pair deterministically.
    for (idx, change) in changes.iter().enumerate().rev() {
        if change.st == b'D'
            && let Some(old) = &change.old
            && !old.oid.is_null()
        {
            by_oid
                .entry((old.oid, old.mode & 0o170000))
                .or_insert_with(Vec::new)
                .push(idx);
        }
    }
    let mut any_joined = false;
    for idx in 0..changes.len() {
        if changes[idx].st != b'A' {
            continue;
        }
        let Some(new) = changes[idx].new.clone() else {
            continue;
        };
        if new.oid.is_null() {
            continue;
        }
        // Consume the matched delete from the map so it can never re-match;
        // this keeps rename joining O(N) rather than O(N^2).
        if let Some(del_idx) = by_oid
            .get_mut(&(new.oid, new.mode & 0o170000))
            .and_then(Vec::pop)
        {
            let old_path = changes[del_idx].path.clone();
            let old_side = changes[del_idx].old.clone();
            // Rename entries carry both paths, NUL-joined; the matching
            // deletion is marked consumed (`st` 0) and swept below.
            let mut both = old_path;
            both.push(0);
            both.extend_from_slice(&changes[idx].path);
            let change = &mut changes[idx];
            change.st = b'R';
            change.old = old_side;
            change.path = both;
            change.similarity = 100;
            changes[del_idx].st = 0;
            any_joined = true;
        }
    }
    if any_joined {
        changes.retain(|change| change.st != 0);
    }
}

/// Per-path gitattributes, for deciding whether the two sides of a diff are
/// even comparable.
///
/// With `filter=lfs` the object store holds a ~130-byte pointer and the
/// worktree holds the asset, so a worktree diff reads every LFS-tracked
/// file as a total rewrite whether or not the user touched it. We do not
/// run the filter — that would mean spawning a configured program as a
/// side effect of a read — we detect it and say so, and emit no rows, the
/// way a binary file behaves.
///
/// Absent when the repository has no index or the stack cannot be
/// configured, in which case nothing is flagged.
struct Attrs<'r> {
    index: gix::worktree::Index,
    rules: AttrRules<'r>,
    auto_crlf: bool,
    sparse_dir: Vec<u8>,
    sparse_rules: Option<Box<AttrRules<'r>>>,
}

/// Attribute IDs in an outcome are local to the stack that produced them.
struct AttrRules<'r> {
    stack: gix::AttributeStack<'r>,
    outcome: gix::attrs::search::Outcome,
}

impl<'r> AttrRules<'r> {
    fn new(repo: &'r gix::Repository, index: &gix::index::State) -> Option<Self> {
        let stack = repo
            .attributes_only(
                index,
                gix::worktree::stack::state::attributes::Source::WorktreeThenIdMapping,
            )
            .ok()?;
        let mut outcome = gix::attrs::search::Outcome::default();
        outcome.initialize_with_selection(&Default::default(), ["filter", "text", "eol"]);
        Some(Self { stack, outcome })
    }

    /// The path's `filter`, `text` and `eol` attributes, each present
    /// only when set to something.
    fn lookup(&mut self, path: &[u8]) -> Option<[Option<gix::attrs::StateRef<'_>>; 3]> {
        let Ok(platform) = self.stack.at_entry(gix::bstr::BStr::new(path), None) else {
            return None;
        };
        self.outcome.reset();
        if !platform.matching_attributes(&mut self.outcome) {
            return None;
        }
        use gix::attrs::StateRef::{Unspecified, Value};
        let mut found = [None, None, None];
        for m in self.outcome.iter_selected() {
            let slot = match m.assignment.name.as_str() {
                // Only a named driver can filter content. In particular,
                // `-filter` opts a path out of a broader filter rule.
                "filter" if matches!(m.assignment.state, Value(v) if !v.as_bstr().is_empty()) => 0,
                "text" => 1,
                "eol" => 2,
                _ => continue,
            };
            if !matches!(m.assignment.state, Unspecified) {
                found[slot] = Some(m.assignment.state);
            }
        }
        Some(found)
    }
}

impl<'r> Attrs<'r> {
    fn new(repo: &'r gix::Repository) -> Option<Attrs<'r>> {
        let index = repo.index_or_empty().ok()?;
        let rules = AttrRules::new(repo, &index)?;
        // Both true and input enable automatic CRLF conversion on the
        // way into Git. They differ only when writing a checkout.
        let config = repo.config_snapshot();
        let auto_crlf = config.boolean("core.autocrlf").unwrap_or(false)
            || config
                .string("core.autocrlf")
                .is_some_and(|v| v.eq_ignore_ascii_case(b"input"));
        Some(Attrs {
            index,
            rules,
            auto_crlf,
            sparse_dir: Vec::new(),
            sparse_rules: None,
        })
    }

    /// The normal attribute stack cannot see files inside a sparse index
    /// directory. Supply the ancestor attribute files for this directory only,
    /// retaining worktree precedence and avoiding a walk of excluded trees.
    fn rules_for_sparse_dir(&self, dir: &[u8]) -> Option<Box<AttrRules<'r>>> {
        let repo = self.rules.stack.repo;
        let mut attrs = gix::index::State::new(repo.object_hash());
        let mut found_sparse = false;
        for end in std::iter::once(0).chain(memchr::memchr_iter(b'/', dir).map(|i| i + 1)) {
            let path = [&dir[..end], b".gitattributes"].concat();
            let id = if let Some(entry) = self.index.entry_by_path(path.as_slice().into())
                && entry.mode == gix::index::entry::Mode::FILE
            {
                entry.id
            } else if let Some((mode, id)) = sparse_entry(repo, &self.index, &path)
                && mode.is_blob()
            {
                found_sparse = true;
                id
            } else {
                continue;
            };
            // The temporary index has one distinct path per ancestor.
            attrs.dangerously_push_entry(
                Default::default(),
                id,
                gix::index::entry::Flags::empty(),
                gix::index::entry::Mode::FILE,
                path.as_slice().into(),
            );
        }
        if !found_sparse {
            return None;
        }
        attrs.sort_entries();
        AttrRules::new(repo, &attrs).map(Box::new)
    }

    fn lookup(&mut self, path: &[u8]) -> Option<[Option<gix::attrs::StateRef<'_>>; 3]> {
        if self.index.is_sparse() {
            let dir = &path[..memchr::memrchr(b'/', path).map_or(0, |i| i + 1)];
            if dir != self.sparse_dir {
                self.sparse_rules =
                    sparse_parent(&self.index, path).and_then(|_| self.rules_for_sparse_dir(dir));
                self.sparse_dir.clear();
                self.sparse_dir.extend_from_slice(dir);
            }
        }
        self.sparse_rules
            .as_deref_mut()
            .unwrap_or(&mut self.rules)
            .lookup(path)
    }

    fn is_filtered(&mut self, path: &[u8]) -> bool {
        self.clean_rule(path) == CleanRule::Filtered
    }

    fn filtered_change(&mut self, change: &Change) -> bool {
        let (old_path, new_path) = change.diff_paths();
        // A rename can move a file out of a filter rule. Check both
        // filenames, but only look up a modified path once.
        let regular = |side: &Side| side.mode & 0o170000 == 0o100000;
        let old = change.old.as_ref().is_some_and(regular);
        let new = change.new.as_ref().is_some_and(regular);
        (old && self.is_filtered(old_path))
            || (new && (!old || old_path != new_path) && self.is_filtered(new_path))
    }

    /// Auto text conversion depends on the indexed blob even when the
    /// comparison does not include the index as an endpoint.
    fn indexed_blob(&self, path: &[u8]) -> Option<gix::ObjectId> {
        if let Some(entry) = self.index.entry_by_path(path.into()) {
            return Some(entry.id);
        }
        let (mode, id) = sparse_entry(self.rules.stack.repo, &self.index, path)?;
        mode.is_blob_or_symlink().then_some(id)
    }

    fn clean_rule(&mut self, path: &[u8]) -> CleanRule {
        use gix::attrs::StateRef::{Set, Unset, Value};
        let auto_crlf = self.auto_crlf;
        let [filter, text, eol] = self.lookup(path).unwrap_or_default();
        if filter.is_some() {
            return CleanRule::Filtered;
        }
        match text {
            Some(Unset) => CleanRule::Raw,
            Some(Value(v)) if v.as_bstr() == "auto" => CleanRule::Auto,
            Some(Set) => CleanRule::Text,
            _ if matches!(eol, Some(Value(v)) if v.as_bstr() == "lf" || v.as_bstr() == "crlf") => {
                CleanRule::Text
            }
            _ if auto_crlf => CleanRule::Auto,
            _ => CleanRule::Raw,
        }
    }

    fn eol(&mut self, path: &[u8]) -> Eol {
        match self.clean_rule(path) {
            CleanRule::Auto => Eol::Auto(self.indexed_blob(path)),
            CleanRule::Text => Eol::Text,
            CleanRule::Raw | CleanRule::Filtered => Eol::Raw,
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
enum CleanRule {
    #[default]
    Raw,
    Auto,
    Text,
    Filtered,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Eol {
    Raw,
    Auto(Option<gix::ObjectId>),
    Text,
}

impl Eol {
    /// Compare a worktree file with a known blob without decoding the blob
    /// or allocating a buffer the size of the file. The expected length is
    /// part of Git's object header, so check the output length separately.
    fn matches_stream(
        self,
        file: &mut std::fs::File,
        mut remaining: u64,
        oid: gix::ObjectId,
        len: u64,
        cancel: &Cancel,
    ) -> bool {
        use gix::filter::plumbing::eol::Stats;
        use std::io::Read;

        if !(self.min_len(remaining)..=remaining).contains(&len) {
            return false;
        }
        // Auto leaves CRLF intact when the index already stores it.
        // Equal raw bytes therefore suffice for an equal-size index blob.
        if self == Eol::Raw || (len == remaining && self == Eol::Auto(Some(oid))) {
            return gix::objs::compute_stream_hash(
                oid.kind(),
                gix::object::Kind::Blob,
                file,
                len,
                &mut gix::features::progress::Discard,
                &cancel.0,
            )
            .is_ok_and(|hash| hash == oid);
        }

        let mut hash = gix::hash::hasher(oid.kind());
        hash.update(&gix::objs::encode::loose_header(
            gix::object::Kind::Blob,
            len,
        ));
        let mut buf = vec![0; 64 * 1024];
        let mut carry = 0;
        let mut written = 0;
        let mut stats = Stats::default();
        while remaining != 0 {
            let size = remaining.min((buf.len() - carry) as u64) as usize;
            let mut end = carry + size;
            if cancel.is_cancelled() || file.read_exact(&mut buf[carry..end]).is_err() {
                return false;
            }
            remaining -= size as u64;
            // A CRLF pair may straddle the buffer boundary.
            carry = usize::from(remaining != 0 && buf[end - 1] == b'\r');
            end -= carry;
            let chunk = &mut buf[..end];
            if let Eol::Auto(index) = self {
                let part = Stats::from_bytes(chunk);
                if part.null != 0
                    || part.lone_cr != 0
                    || (part.crlf != 0 && index.is_some_and(|id| id != oid))
                {
                    return false;
                }
                stats.printable += part.printable;
                stats.non_printable +=
                    part.non_printable + usize::from(remaining != 0 && chunk.last() == Some(&0x1a));
            }
            let used = collapse_crlf(chunk);
            hash.update(&chunk[..used]);
            written += used as u64;
            buf[0] = b'\r';
        }
        written == len && !stats.is_binary() && hash.try_finalize().is_ok_and(|hash| hash == oid)
    }

    fn min_len(self, size: u64) -> u64 {
        if self == Eol::Raw {
            size
        } else {
            size.div_ceil(2)
        }
    }

    /// Collapse CRLF in place only for regular worktree text. Under
    /// text=auto, binary payloads must round-trip through a binary patch.
    fn normalize(
        self,
        repo: &gix::Repository,
        side: &Side,
        mut bytes: Vec<u8>,
        other: Option<(&Side, &[u8])>,
        input_cap: u64,
    ) -> Result<Vec<u8>, u8> {
        if self == Eol::Raw || side.worktree.is_none() || side.mode & 0o170000 != 0o100000 {
            return Ok(bytes);
        }
        let Some(first_cr) = bytes.iter().position(|&b| b == b'\r') else {
            return Ok(bytes);
        };
        if let Eol::Auto(index_id) = self {
            // Git leaves CRLF alone when the index already stores it.
            // Reuse the opposite side of an index/worktree comparison.
            let crlf_text = |data: &[u8]| {
                let stats = gix::filter::plumbing::eol::Stats::from_bytes(data);
                stats.crlf > 0 && !stats.is_binary()
            };
            if !crlf_text(&bytes) {
                return Ok(bytes);
            }
            if let Some(id) = index_id {
                let keep_crlf = if let Some((other, data)) = other
                    && other.oid == id
                    && other.worktree.is_none()
                {
                    crlf_text(data)
                } else {
                    // HEAD and the worktree can both be small while the
                    // staged version used by text=auto is arbitrarily large.
                    if repo
                        .find_header(id)
                        .is_ok_and(|header| header.size() > input_cap)
                    {
                        return Err(GIT_STATUS_TOO_LARGE);
                    }
                    repo.find_blob(id).is_ok_and(|blob| crlf_text(&blob.data))
                };
                if keep_crlf {
                    return Ok(bytes);
                }
            }
        }
        let out = first_cr + collapse_crlf(&mut bytes[first_cr..]);
        bytes.truncate(out);
        Ok(bytes)
    }
}

fn collapse_crlf(bytes: &mut [u8]) -> usize {
    let mut out = 0;
    for i in 0..bytes.len() {
        if bytes[i] == b'\r' && bytes.get(i + 1) == Some(&b'\n') {
            continue;
        }
        bytes[out] = bytes[i];
        out += 1;
    }
    out
}

/// Split a rename's NUL-joined path back into (old, new).
fn rename_paths(change: &Change) -> (Vec<u8>, Vec<u8>) {
    let (old, new) = change.rename().unwrap_or((&[], &change.path));
    (old.to_vec(), new.to_vec())
}

/// Resolve request endpoints, substituting `merge-base(old, new)` for a
/// MERGE_BASE old side — with HEAD standing in for a new side that has no
/// oid of its own (INDEX, WORKTREE). Returns the endpoints plus the BASE oid
/// to reveal.
fn resolve_endpoints(
    repo: &gix::Repository,
    memo: &crate::requests::MergeMemo,
    old: &GitEndpoint,
    new: &GitEndpoint,
    budget: usize,
    cancel: &Cancel,
) -> Result<(GitEndpoint, GitEndpoint, Option<GitOid>), u8> {
    if new.kind == GIT_ENDPOINT_MERGE_BASE {
        return Err(GIT_STATUS_INVALID);
    }
    if old.kind != GIT_ENDPOINT_MERGE_BASE {
        return Ok((*old, *new, None));
    }
    // Both operands are peeled to commits, the way a revision spec is
    // (`requests::resolve_one`): the merge-base walk takes commits, so an
    // annotated tag used to reach it and come back "backend error" — a
    // request naming a tag is neither malformed nor a server fault.
    let peel = |oid: &GitOid| -> Result<gix::ObjectId, u8> {
        if is_zero_oid(oid) {
            return Err(GIT_STATUS_NOT_FOUND);
        }
        repo.find_object(oid_from_engine(repo, oid))
            .map_err(|_| GIT_STATUS_NOT_FOUND)?
            .peel_to_kind(gix::object::Kind::Commit)
            .map(|object| object.id)
            .map_err(|_| GIT_STATUS_WRONG_TYPE)
    };
    // The new side names the topic to fork from. INDEX and WORKTREE carry no
    // oid, but the work they hold is committed onto HEAD, so HEAD is the
    // topic — that is what makes "everything since the fork, committed or
    // not" a single request against a single repository state. An unborn
    // HEAD names no commit at all: NOT_FOUND, so a client can degrade to
    // another view instead of reading it as a request it built wrong.
    let b = match new.kind {
        GIT_ENDPOINT_COMMIT => peel(&new.oid)?,
        GIT_ENDPOINT_INDEX | GIT_ENDPOINT_WORKTREE => {
            repo.head_id().map_err(|_| GIT_STATUS_NOT_FOUND)?.detach()
        }
        _ => return Err(GIT_STATUS_INVALID),
    };
    let a = peel(&old.oid)?;
    let base = crate::requests::bounded_merge_base(repo, memo, a, b, budget, cancel)?
        .ok_or(GIT_STATUS_NO_MERGE_BASE)?;
    let base_bytes = oid_bytes(base.as_ref());
    Ok((
        GitEndpoint {
            kind: GIT_ENDPOINT_COMMIT,
            oid: base_bytes,
        },
        *new,
        Some(base_bytes),
    ))
}

impl RepoHandle {
    /// `GIT_DIFF`: file-level records between any two endpoints.
    pub(crate) fn diff(
        &self,
        req: &GitDiffRequest<'_>,
        limits: crate::native::ListingLimits,
        cancel: &Cancel,
    ) -> Response<Vec<OwnedGitDiffRecord>> {
        let repo = self.local();
        let fail = |status: u8| diff_response(req.nonce, status, 0, &[]);
        // Reject undefined flag bits (docs/git.md: INVALID on unknown flags).
        const KNOWN_DIFF_FLAGS: u8 = GIT_DIFF_RENAMES
            | GIT_DIFF_UNTRACKED
            | GIT_DIFF_IGNORED
            | GIT_DIFF_IGNORE_SPACE_CHANGE
            | GIT_DIFF_IGNORE_ALL_SPACE
            | GIT_DIFF_RAW;
        if req.flags & !KNOWN_DIFF_FLAGS != 0 || req.rename > GIT_RENAME_MAX {
            return fail(GIT_STATUS_INVALID);
        }
        let filter = match crate::decode_path_bytes(req.path) {
            Some(bytes) => bytes,
            None => return fail(GIT_STATUS_INVALID),
        };
        let (old_ep, new_ep, base) = match resolve_endpoints(
            &repo,
            &self.merge_memo,
            &req.old,
            &req.new,
            self.budgets.walk_max,
            cancel,
        ) {
            Ok(resolved) => resolved,
            Err(status) => return fail(status),
        };
        let untracked = req.flags & GIT_DIFF_UNTRACKED != 0;
        let ignored = req.flags & GIT_DIFF_IGNORED != 0;
        let ws = req.flags & (GIT_DIFF_IGNORE_SPACE_CHANGE | GIT_DIFF_IGNORE_ALL_SPACE);
        let truncated = std::cell::Cell::new(false);
        let sides = [&old_ep, &new_ep].map(|endpoint| {
            flatten(
                &repo,
                endpoint,
                &filter,
                untracked,
                ignored,
                &self.budgets,
                cancel,
                &truncated,
                if req.flags & GIT_DIFF_RAW != 0 {
                    WorktreeCheck::Raw
                } else {
                    WorktreeCheck::Normalized
                },
            )
        });
        let [old_flat, new_flat] = sides;
        let (old_flat, new_flat) = match (old_flat, new_flat) {
            (Ok(a), Ok(b)) => (a, b),
            (Err(status), _) | (_, Err(status)) => return fail(status),
        };
        // A path cursor cannot resume an incomplete input scan. In
        // particular a missing untracked entry could change rename pairing.
        if truncated.get() {
            return fail(GIT_STATUS_TOO_LARGE);
        }
        let workdir = repo.workdir().map(|p| p.to_path_buf());
        let input_cap = self.budgets.blob_max.min(MAX_ENGINE_BYTES as u64);
        let mut attrs = (req.flags & GIT_DIFF_RAW == 0)
            .then(|| Attrs::new(&repo))
            .flatten();
        let outcome = match diff_flats(
            &repo,
            workdir.as_deref(),
            &old_flat,
            &new_flat,
            ws,
            req.flags & GIT_DIFF_RENAMES != 0,
            req.rename,
            self.budgets.rename_limit,
            input_cap,
            false,
            cancel,
            None,
            attrs.as_mut(),
        ) {
            Ok(outcome) => outcome,
            Err(status) => return fail(status),
        };
        let Changes {
            mut changes,
            rename_limit_hit,
        } = outcome;
        // A cursor is only meaningful over a deterministic order, so the
        // walk order stops being incidental here (docs/design/git.md
        // "Continuation").
        changes.sort_by(|a, b| a.key().cmp(b.key()));
        let after = match crate::decode_path_bytes(req.after) {
            Some(bytes) => bytes,
            None => return fail(GIT_STATUS_INVALID),
        };

        let mut records = Vec::new();
        let mut flags = 0;
        if rename_limit_hit {
            flags |= GIT_DIFF_RENAME_LIMIT;
        }
        if let Some(oid) = base {
            push_git_diff_record(&mut records, &GitDiffRecord::Base { oid });
        }
        let changes = &changes[changes.partition_point(|c| c.key() <= after.as_slice())..];
        // Find the last deliverable boundary before sniffing blobs. A long
        // path can cost more as a cursor than the remaining files combined.
        let oid_len = 4 + repo.object_hash().len_in_bytes();
        let mut bytes = records.len() * (12 + oid_len);
        let delivery = limits.delivery;
        let limit = self
            .budgets
            .bytes_max
            .min(delivery.inline_bytes.max(delivery.transfer_bytes));
        if bytes > limit || records.len() > limits.max_records {
            return fail(GIT_STATUS_TOO_LARGE);
        }
        let count = self
            .budgets
            .entries_max
            .min(limits.max_records - records.len());
        let mut end = 0;
        for (index, change) in changes.iter().take(count).enumerate() {
            if !change.paths_fit(limits) {
                break;
            }
            let (old, new) = change.diff_paths();
            let objects = change
                .old
                .iter()
                .chain(&change.new)
                .filter(|s| !s.oid.is_null())
                .count();
            // Typed header, status/flags, two path lengths, modes and object presence.
            bytes += 32
                + crate::model::patch_path_size(old)
                + crate::model::patch_path_size(new)
                + objects * oid_len;
            if bytes > limit {
                break;
            }
            let cursor = 8 + crate::model::patch_path_size(change.key());
            if index + 1 == changes.len() || limits.fits_with_cursor(bytes, cursor) {
                end = index + 1;
            }
        }
        if end == 0 && !changes.is_empty() {
            return fail(GIT_STATUS_TOO_LARGE);
        }

        let mut binary_memo = std::collections::HashMap::new();
        for change in &changes[..end] {
            if cancel.is_cancelled() {
                return fail(GIT_STATUS_CANCELLED);
            }
            let (old_path, new_path) = change.diff_paths();
            let old_side = &change.old;
            let new_side = &change.new;
            let submodule = change.has_gitlink();
            let mut dflags = if submodule {
                GIT_DIFF_ENTRY_SUBMODULE
            } else {
                0
            };
            // BINARY dflag (docs/git.md DIFF_ENTRY): NUL in the first 8 KiB
            // of either present side (deletions included — the old blob is
            // available). Skipped for submodules (no bytes). Sniffed with
            // bounded reads, never whole-blob materialization.
            if !submodule {
                let mut sniff = |path: &[u8], side: &Option<Side>| {
                    side.as_ref().is_some_and(|s| {
                        side_is_binary(
                            &repo,
                            workdir.as_deref(),
                            path,
                            s,
                            input_cap,
                            &mut binary_memo,
                        )
                    })
                };
                if sniff(old_path, old_side) || sniff(new_path, new_side) {
                    dflags |= GIT_DIFF_ENTRY_BINARY;
                }
            }
            // A filtered path's two sides are not comparable, so say so
            // rather than reporting a whole-file rewrite the user cannot
            // explain.
            if attrs
                .as_mut()
                .is_some_and(|attrs| attrs.filtered_change(change))
            {
                dflags |= GIT_DIFF_ENTRY_FILTERED;
            }
            push_git_diff_record(
                &mut records,
                &GitDiffRecord::Entry {
                    st: change.st,
                    similarity: change.similarity,
                    dflags,
                    old_mode: old_side.as_ref().map(|s| s.mode).unwrap_or(0),
                    new_mode: new_side.as_ref().map(|s| s.mode).unwrap_or(0),
                    old_oid: old_side
                        .as_ref()
                        .map(|s| oid_bytes(s.oid.as_ref()))
                        .unwrap_or(GIT_OID_NONE),
                    new_oid: new_side
                        .as_ref()
                        .map(|s| oid_bytes(s.oid.as_ref()))
                        .unwrap_or(GIT_OID_NONE),
                    old_path: &crate::escape_bstr(old_path),
                    new_path: &crate::escape_bstr(new_path),
                },
            );
        }
        if end < changes.len() {
            flags |= GIT_DIFF_TRUNCATED;
            push_git_diff_record(
                &mut records,
                &GitDiffRecord::Cursor {
                    after: &crate::escape_bstr(changes[end - 1].key()),
                    pos: 0,
                },
            );
        }
        diff_response(req.nonce, GIT_STATUS_OK, flags, &records)
    }

    /// `GIT_INDEX`: enumerate index entries under a prefix.
    pub(crate) fn index(
        &self,
        req: &GitIndexRequest<'_>,
        limits: crate::native::ListingLimits,
        cancel: &Cancel,
    ) -> Response<Vec<OwnedGitIndexRecord>> {
        let nonce = req.nonce;
        let repo = self.local();
        let fail = |status: u8| index_response(nonce, status, 0, &[]);
        if req.flags != 0 {
            return fail(GIT_STATUS_INVALID);
        }
        let filter = match crate::decode_path_bytes(req.path) {
            Some(bytes) => bytes,
            None => return fail(GIT_STATUS_INVALID),
        };
        let after = match crate::decode_path_bytes(req.after) {
            Some(bytes) => bytes,
            None => return fail(GIT_STATUS_INVALID),
        };
        let index = match repo.index_or_empty() {
            Ok(index) => index,
            Err(_) => return fail(GIT_STATUS_OTHER),
        };
        let mut records = Vec::new();
        let mut flags = 0u8;
        let mut page = crate::requests::ListingPage::new(limits, &self.budgets);
        let oid_len = 4 + repo.object_hash().len_in_bytes();
        let mut emit = |entry: &gix::index::Entry, entry_path: &[u8], mode, id: gix::ObjectId| {
            if !under_filter(entry_path, &filter) || entry_path <= after.as_slice() {
                return true;
            }
            // Typed header, stage/status/flags, path length, mode, size and mtime.
            let bytes = 36 + crate::model::patch_path_size(entry_path) + oid_len;
            if !page.accept(entry_path, bytes) {
                flags |= GIT_INDEX_TRUNCATED;
                return false;
            }
            let mut iflags = 0u8;
            if entry
                .flags
                .contains(gix::index::entry::Flags::INTENT_TO_ADD)
            {
                iflags |= GIT_INDEX_INTENT_TO_ADD;
            }
            if entry
                .flags
                .contains(gix::index::entry::Flags::SKIP_WORKTREE)
            {
                iflags |= GIT_INDEX_SKIP_WORKTREE;
            }
            push_git_index_record(
                &mut records,
                &GitIndexRecord::Entry {
                    stage: match entry.stage() {
                        gix::index::entry::Stage::Unconflicted => 0,
                        gix::index::entry::Stage::Base => 1,
                        gix::index::entry::Stage::Ours => 2,
                        gix::index::entry::Stage::Theirs => 3,
                    },
                    iflags,
                    mode,
                    size: u64::from(entry.stat.size),
                    mtime_ns: u64::from(entry.stat.mtime.secs) * 1_000_000_000
                        + u64::from(entry.stat.mtime.nsecs),
                    oid: oid_bytes(id.as_ref()),
                    path: &crate::escape_bstr(entry_path),
                },
            );
            true
        };
        'entries: for entry in index_filter_range(&index, &filter) {
            if cancel.is_cancelled() {
                return fail(GIT_STATUS_CANCELLED);
            }
            let path: &[u8] = entry.path(&index).as_ref();
            if entry.mode.is_sparse() {
                // A sparse directory is an index storage detail. List its
                // children in path order, with the directory's skip flag and
                // empty stat data, so a cursor can resume inside the tree.
                if path < after.as_slice() && !after.starts_with(path) {
                    continue;
                }
                let mut files = Flat::new();
                if let Err(status) =
                    flatten_tree(&repo, entry.id, path, &filter, &mut files, cancel)
                {
                    return fail(status);
                }
                for (name, side) in files {
                    if !emit(entry, &name, side.mode, side.oid) {
                        break 'entries;
                    }
                }
            } else if !emit(entry, path, entry.mode.bits(), entry.id) {
                break;
            }
        }
        if flags & GIT_INDEX_TRUNCATED != 0 {
            let Some(after) = page.truncate(&mut records) else {
                return fail(GIT_STATUS_TOO_LARGE);
            };
            push_git_index_record(
                &mut records,
                &GitIndexRecord::Cursor {
                    after: &after,
                    pos: 0,
                },
            );
        }
        index_response(nonce, GIT_STATUS_OK, flags, &records)
    }

    fn patch_source(
        &self,
        repo: &gix::Repository,
        req: &GitPatchRequest<'_>,
        after: &[u8],
        mutable: bool,
        attrs: Option<&mut Attrs<'_>>,
        cancel: &Cancel,
    ) -> Result<PatchSource, u8> {
        // Structured patches have a resumable output budget, so the lower
        // read limits must not hide large text files. A partial input walk
        // cannot be continued by a row cursor.
        let mut budgets = (*self.budgets).clone();
        if req.flags & GIT_PATCH_TEXT == 0 {
            budgets.blob_max = budgets.patch_blob_max;
            budgets.untracked_scan_max = budgets.patch_scan_max;
        } else {
            budgets.blob_max = budgets.blob_max.min(MAX_ENGINE_BYTES as u64);
        }
        let budgets = &budgets;
        let filter = crate::decode_path_bytes(req.path).ok_or(GIT_STATUS_INVALID)?;
        let (old_ep, new_ep, base) = resolve_endpoints(
            repo,
            &self.merge_memo,
            &req.old,
            &req.new,
            budgets.walk_max,
            cancel,
        )?;
        let ws = (req.flags & (GIT_PATCH_IGNORE_SPACE_CHANGE | GIT_PATCH_IGNORE_ALL_SPACE)) as u8;
        let truncated = std::cell::Cell::new(false);
        let sides = [&old_ep, &new_ep].map(|endpoint| {
            flatten(
                repo,
                endpoint,
                &filter,
                req.flags & GIT_PATCH_UNTRACKED != 0,
                req.flags & GIT_PATCH_IGNORED != 0,
                budgets,
                cancel,
                &truncated,
                if req.flags & GIT_PATCH_RAW != 0 {
                    WorktreeCheck::Raw
                } else {
                    WorktreeCheck::Normalized
                },
            )
        });
        let [old_flat, new_flat] = sides;
        let (old_flat, new_flat) = (old_flat?, new_flat?);
        // A partial input walk cannot be continued from an output cursor.
        if truncated.get() {
            return Err(GIT_STATUS_TOO_LARGE);
        }
        let outcome = diff_flats(
            repo,
            repo.workdir(),
            &old_flat,
            &new_flat,
            ws,
            req.flags & GIT_PATCH_RENAMES != 0,
            req.rename,
            budgets.rename_limit,
            budgets.blob_max,
            req.flags & GIT_PATCH_TEXT == 0,
            cancel,
            None,
            attrs,
        )?;
        let mut changes = outcome.changes;
        if req.flags & GIT_PATCH_TEXT != 0 {
            // Git represents a type change as a deletion and an addition,
            // each with its own content. The stable sort keeps that order.
            for i in 0..changes.len() {
                let change = &mut changes[i];
                if change.st == b'T' {
                    change.st = b'D';
                    let add = Change::new(change.path.clone(), b'A', None, change.new.take());
                    changes.push(add);
                }
            }
        }
        changes.sort_by(|a, b| a.key().cmp(b.key()));
        let completed_file = req.after_pos == 0 && req.after_offset == 0;
        let start = changes.partition_point(|change| {
            let path = change.key();
            path < after || (completed_file && path == after)
        });
        // A complete-file cursor was issued only with another file pending.
        // On a cache miss, a rename can move the anchor past the cursor or
        // all remaining files before it. Restart instead of repeating or
        // silently skipping them.
        if mutable
            && req.flags & GIT_PATCH_TEXT == 0
            && !after.is_empty()
            && completed_file
            && (start == 0 || start == changes.len() || changes[start - 1].key() != after)
        {
            return Err(GIT_STATUS_CONFLICT);
        }
        Ok(PatchSource::new(base, changes, start))
    }

    /// `GIT_PATCH`: aligned row records (default) or unified text.
    pub(crate) fn patch(
        &self,
        req: &GitPatchRequest<'_>,
        limits: crate::native::ListingLimits,
        max_bytes: usize,
        cancel: &Cancel,
    ) -> PatchResponse {
        let max_records = limits.max_records;
        let delivery = limits.delivery;
        let repo = self.local();
        let fail = |status: u8| patch_text_response(req.nonce, status, 0, Vec::new());
        // The same rejections `GIT_DIFF` makes, since the low bits are the
        // same flags and `rename` is the same field: an out-of-range
        // threshold is INVALID rather than a silent fall back to the
        // exact-oid join, and an undefined flag bit is refused instead of
        // ignored (docs/design/git.md).
        const KNOWN_PATCH_FLAGS: u16 = GIT_PATCH_RENAMES
            | GIT_PATCH_UNTRACKED
            | GIT_PATCH_IGNORED
            | GIT_PATCH_IGNORE_SPACE_CHANGE
            | GIT_PATCH_IGNORE_ALL_SPACE
            | GIT_PATCH_RAW
            | GIT_PATCH_TEXT
            | GIT_PATCH_CHAR_SPANS
            | GIT_PATCH_NO_SPANS
            | GIT_PATCH_BINARY;
        if req.flags & !KNOWN_PATCH_FLAGS != 0 || req.rename > GIT_RENAME_MAX {
            return fail(GIT_STATUS_INVALID);
        }
        let after = match crate::decode_path_bytes(req.after) {
            Some(bytes) => bytes,
            None => return fail(GIT_STATUS_INVALID),
        };
        let text_mode = req.flags & GIT_PATCH_TEXT != 0;
        let mutable = [req.old.kind, req.new.kind]
            .iter()
            .any(|&kind| matches!(kind, GIT_ENDPOINT_INDEX | GIT_ENDPOINT_WORKTREE));
        let resuming_file = req.after_pos != 0 || req.after_offset != 0;
        // A text patch is a single complete result, so even a cursor
        // between files would silently drop the beginning of the patch.
        if (text_mode && !after.is_empty())
            || (resuming_file && after.is_empty())
            || (req.after_snapshot != 0) != (mutable && req.after_offset != 0)
        {
            return fail(GIT_STATUS_INVALID);
        }
        // Building the attribute stack walks the full index. A page
        // continuing a cached file already has its normalized bytes.
        let mut attrs = std::cell::LazyCell::new(|| {
            (req.flags & GIT_PATCH_RAW == 0)
                .then(|| Attrs::new(&repo))
                .flatten()
        });
        let cached = if text_mode {
            None
        } else {
            // Leave the other entries alone. They belong to patches that
            // another view of this repository is still paging through.
            let mut patches = self.patches.lock().unwrap();
            if mutable && req.after_snapshot == 0 && !after.is_empty() {
                // A refresh can reach the same row or file boundary as an
                // abandoned walk. Regular cursors cannot distinguish those
                // versions. Take the newest and retire the older matches so
                // a retry cannot reintroduce stale rows either.
                let mut matches = patches
                    .extract_if(.., |entry| entry.matches(req, &after))
                    .collect::<Vec<_>>();
                drop(patches);
                matches.pop()
            } else {
                patches
                    .iter()
                    .position(|entry| entry.matches(req, &after))
                    .map(|index| patches.remove(index))
            }
        };
        let mut source = match cached {
            Some(entry) => entry.source,
            None => match self.patch_source(&repo, req, &after, mutable, attrs.as_mut(), cancel) {
                Ok(source) => source,
                Err(status) => return fail(status),
            },
        };
        // A nonzero cursor promises another row in this exact file.
        // On a cache miss the file may have changed or disappeared.
        let stale_cursor = if mutable {
            GIT_STATUS_CONFLICT
        } else {
            GIT_STATUS_INVALID
        };
        if resuming_file
            && source
                .changes
                .as_slice()
                .first()
                .is_none_or(|change| change.key() != after)
        {
            return fail(stale_cursor);
        }
        let ws = (req.flags & (GIT_PATCH_IGNORE_SPACE_CHANGE | GIT_PATCH_IGNORE_ALL_SPACE)) as u8;
        let context = if req.context == 0 {
            3
        } else {
            req.context as usize
        };
        let budget = if text_mode {
            let max_len = if req.max_len == 0 {
                self.budgets.blob_max as usize
            } else {
                (req.max_len as usize).min(MAX_ENGINE_BYTES)
            };
            max_len.min(self.budgets.bytes_max)
        } else if req.max_len != 0 {
            req.max_len as usize
        } else {
            max_bytes
        };
        let capacity = budget
            .min(max_bytes)
            .min(delivery.inline_bytes.max(delivery.transfer_bytes));
        let mut page_limit = capacity;
        let mut page = PatchPage {
            records: Vec::new(),
            max_records,
            remaining_bytes: page_limit,
            cursor_reserve: 0,
            fragment_reserve: 0,
        };
        let mut text: Vec<u8> = Vec::new();
        let mut resp_flags = if text_mode { 0 } else { GIT_PATCH_STRUCTURED };
        if !text_mode
            && let Some(oid) = source.base
            && !page.push(&GitPatchRecord::Base {
                oid,
                oid_len: repo.object_hash().len_in_bytes(),
            })
        {
            return fail(GIT_STATUS_TOO_LARGE);
        }
        // Where a cut response resumes: the last file delivered whole, or the
        // file the row budget stopped inside plus the rows of it delivered.
        let mut cursor: Option<(Vec<u8>, PatchPosition)> = None;
        let mut snapshot = 0;
        // A path may fit the file record but not the smaller cursor field.
        // Keep the last resumable prefix while trying to finish such files.
        let mut last_whole: Option<(Vec<u8>, usize)> = None;
        let mut final_page = false;
        while let Some(change) = source.changes.as_slice().first() {
            if cancel.is_cancelled() {
                return fail(GIT_STATUS_CANCELLED);
            }
            // Text is a single content object without a continuation
            // cursor. Returning only the first files would look like success.
            if text_mode && text.len() >= budget {
                return fail(GIT_STATUS_TOO_LARGE);
            }
            let (old_path, new_path) = change.diff_paths();
            let key = change.key();
            let file_header = |flags| GitPatchRecord::File {
                st: change.st,
                similarity: change.similarity,
                flags,
                old_path,
                new_path,
            };
            // A modified file repeats its path in the header, but only
            // once in the cursor. A regular cursor carries the kind, path
            // length, path and row. Only a split row needs the extra offset
            // and snapshot. If we stop before this file, the previous cursor
            // still fits.
            let remaining = page.remaining_bytes;
            let available = remaining.saturating_add(capacity - page_limit);
            page.cursor_reserve = 0;
            page.fragment_reserve = 0;
            let mut resumable = false;
            if !text_mode && !final_page {
                let cursor_bytes = 16 + crate::model::patch_path_size(key);
                let limit = page_limit.min(limits.record_capacity(cursor_bytes));
                let room = remaining.saturating_sub(page_limit - limit);
                // Even a header won't fit with this cursor. Try crossing
                // the file on this page to reach a shorter path or the end.
                if room >= patch_record_size(&file_header(0)) {
                    resumable = true;
                    page.remaining_bytes = room;
                    page.fragment_reserve =
                        limit.saturating_sub(limits.record_capacity(cursor_bytes + 16));
                    page_limit = limit;
                }
            }
            // The remaining files can be smaller than the cursor itself.
            // If we cannot advance, retry once without a cursor, reusing
            // the file and alignment. The entire remainder must then fit.
            let try_final = last_whole.is_none()
                && page.remaining_bytes < remaining
                && source.changes.len() <= max_records - page.records.len();
            // Avoid reading and aligning a large file only to roll back
            // its header. Binary and empty files need only one record.
            let mut require_row = last_whole.is_some() && !final_page;
            if !text_mode && source.changes.len() == 1 && !final_page {
                let header = patch_record_size(&file_header(0));
                let small = |side: &Side| match &side.worktree {
                    Some(disk) => disk.size <= 8192,
                    None => repo.find_header(side.oid).is_ok_and(|h| h.size() <= 8192),
                };
                if require_row
                    && page.records.len() < page.max_records
                    && !page.room_for_file(&file_header(0), true)
                    && header <= available
                    && change.old.iter().chain(&change.new).all(small)
                {
                    // Allow a header-only tail. If the file needs rows,
                    // the usual rollback keeps the previous cursor valid.
                    page.remaining_bytes = header;
                    require_row = false;
                }
                page.cursor_reserve = available - page.remaining_bytes;
            }
            if !text_mode
                && (!change.paths_fit(limits) || !page.room_for_file(&file_header(0), require_row))
            {
                if try_final {
                    page.remaining_bytes = remaining;
                    final_page = true;
                    continue;
                }
                resp_flags |= GIT_PATCH_TRUNCATED;
                break;
            }
            let skip = if !after.is_empty() && key == after {
                PatchPosition {
                    rows: req.after_pos,
                    offset: req.after_offset,
                }
            } else {
                PatchPosition::default()
            };
            let file = if let Some(file) = &mut source.file {
                file
            } else {
                // Check before sniffing for binary data as well as reading text.
                if !worktree_unchanged(&repo, old_path, &change.old)
                    || !worktree_unchanged(&repo, new_path, &change.new)
                {
                    return fail(GIT_STATUS_CONFLICT);
                }
                let filtered = attrs
                    .as_mut()
                    .is_some_and(|attrs| attrs.filtered_change(change));
                let mut skip_bytes = |path: &[u8], side: &Option<Side>| {
                    side.as_ref().is_some_and(|s| {
                        if s.mode & 0o170000 == 0o160000 {
                            false
                        } else if text_mode {
                            let size = side_len(&repo, repo.workdir(), path, s).unwrap_or(0);
                            // A text addition or deletion includes the whole
                            // file. Binary patches and EOL conversions can
                            // shrink it, so rule both out before rejecting.
                            size > self.budgets.blob_max.min(MAX_ENGINE_BYTES as u64)
                                || (s.worktree.is_some()
                                    && (change.old.is_none() || change.new.is_none())
                                    && size > (budget - text.len()) as u64
                                    && attrs.as_mut().is_none_or(|a| a.eol(path) == Eol::Raw)
                                    && large_worktree_file(repo.workdir(), path, s)
                                        .is_some_and(|file| !binary_prefix(file)))
                        } else {
                            // Git objects have no prefix read, so check the
                            // size before decoding one. Like DIFF, list an
                            // oversized side as binary, without rows.
                            side_len(&repo, repo.workdir(), path, s)
                                .is_some_and(|size| size > self.budgets.patch_blob_max)
                                || large_worktree_file(repo.workdir(), path, s)
                                    .is_some_and(binary_prefix)
                        }
                    })
                };
                // A pure rename or chmod in a text patch needs no blob
                // lookup, even when the object isn't locally available.
                let skip = (text_mode && change.same_object())
                    || filtered
                    || skip_bytes(old_path, &change.old)
                    || skip_bytes(new_path, &change.new);
                let (old_bytes, new_bytes, binary) = if skip {
                    // A read limit is not evidence that a file is binary.
                    // Pure mode changes and renames need only the metadata.
                    if text_mode && !filtered && !change.same_object() {
                        return fail(GIT_STATUS_TOO_LARGE);
                    }
                    (Vec::new(), Vec::new(), true)
                } else {
                    // Read the object first in either direction. A binary
                    // blob saves a disk read, and text=auto may need its bytes.
                    let reverse = change.old.as_ref().is_some_and(|s| s.worktree.is_some());
                    let old = (old_path, change.old.as_ref());
                    let new = (new_path, change.new.as_ref());
                    let (first, second) = if reverse { (new, old) } else { (old, new) };
                    let input_cap = if text_mode {
                        self.budgets.blob_max.min(MAX_ENGINE_BYTES as u64)
                    } else {
                        self.budgets.patch_blob_max
                    };
                    let mut read = || {
                        let a = patch_side_bytes(&repo, attrs.as_mut(), first, None, input_cap)?;
                        let binary = looks_binary(&a);
                        if !text_mode && (binary || change.same_object()) {
                            // Only the header is needed. A binary side suppresses
                            // rows, and pure renames and mode changes have none.
                            return Ok((Vec::new(), Vec::new(), binary));
                        }
                        let other = first.1.map(|side| (side, a.as_slice()));
                        let b = patch_side_bytes(&repo, attrs.as_mut(), second, other, input_cap)?;
                        let binary = binary || looks_binary(&b);
                        if reverse {
                            Ok((b, a, binary))
                        } else {
                            Ok((a, b, binary))
                        }
                    };
                    match read() {
                        Ok(contents) => contents,
                        Err(GIT_STATUS_TOO_LARGE) if !text_mode => (Vec::new(), Vec::new(), true),
                        Err(status) => return fail(status),
                    }
                };
                source.file.insert(PatchFile {
                    old_bytes,
                    new_bytes,
                    binary,
                    filtered,
                    snapshot: 0,
                    rows: None,
                })
            };
            if mutable && skip.offset != 0 && file.snapshot() != req.after_snapshot {
                return fail(GIT_STATUS_CONFLICT);
            }
            if text_mode {
                if let Err(status) = append_text_patch(
                    (&mut text, budget),
                    old_path,
                    change,
                    file,
                    req.flags & GIT_PATCH_BINARY != 0,
                    (context, ws),
                    cancel,
                ) {
                    return fail(status);
                }
                if text.len() > budget {
                    return fail(GIT_STATUS_TOO_LARGE);
                }
            } else {
                let mut file_flags = 0;
                if file.binary && !file.filtered {
                    file_flags |= GIT_PATCH_FILE_BINARY;
                }
                if file.filtered {
                    file_flags |= GIT_PATCH_FILE_FILTERED;
                }
                let mark = page.records.len();
                let header = page.push(&file_header(file_flags));
                let rows = if !header {
                    ControlFlow::Break(skip)
                } else if file.binary {
                    if skip != PatchPosition::default() {
                        return fail(stale_cursor);
                    }
                    ControlFlow::Continue(())
                } else {
                    let rows = file.rows.get_or_insert_with(|| {
                        PatchRows::new(&file.old_bytes, &file.new_bytes, context, ws)
                    });
                    if skip != PatchPosition::default() {
                        match rows.seek(&file.old_bytes, &file.new_bytes, skip.rows, cancel) {
                            Ok(true) => {}
                            Ok(false) => return fail(stale_cursor),
                            Err(status) => return fail(status),
                        }
                    }
                    match rows.append(
                        &mut page,
                        &file.old_bytes,
                        &file.new_bytes,
                        req.flags,
                        skip,
                        cancel,
                    ) {
                        Ok(progress) => progress,
                        Err(status) => return fail(status),
                    }
                };
                if cancel.is_cancelled() {
                    return fail(GIT_STATUS_CANCELLED);
                }
                if let ControlFlow::Break(pos) = rows {
                    if pos == skip {
                        // Position zero means the whole file was delivered.
                        // Roll back a lone header so its first row isn't lost.
                        page.records.truncate(mark);
                        if try_final {
                            page.remaining_bytes = remaining;
                            final_page = true;
                            continue;
                        }
                    } else if resumable {
                        if mutable && pos.offset != 0 {
                            snapshot = file.snapshot();
                        }
                        cursor = Some((key.to_vec(), pos));
                    }
                    resp_flags |= GIT_PATCH_TRUNCATED;
                    break;
                }
            }
            if resumable {
                last_whole = Some((key.to_vec(), page.records.len()));
            }
            source.advance();
        }
        let mut rolled_back = false;
        if cursor.is_none() && resp_flags & GIT_PATCH_TRUNCATED != 0 {
            let Some((key, mark)) = last_whole else {
                return fail(GIT_STATUS_TOO_LARGE);
            };
            rolled_back = page.records.len() != mark;
            page.records.truncate(mark);
            cursor = Some((key, PatchPosition::default()));
        }
        if let Some((key, pos)) = cursor {
            push_git_patch_record(
                &mut page.records,
                &GitPatchRecord::Cursor {
                    after: &crate::escape_bstr(&key),
                    pos: pos.rows,
                    offset: pos.offset,
                    snapshot,
                },
            );
            // After rollback the source is ahead of the returned cursor.
            // Let the next page rebuild it from that cursor instead.
            if !rolled_back {
                self.save_patch(PatchContinuation {
                    old: req.old,
                    new: req.new,
                    path: req.path.to_owned(),
                    flags: req.flags,
                    context: req.context,
                    rename: req.rename,
                    after: key,
                    position: pos,
                    source,
                    saved: std::time::Instant::now(),
                });
            }
        }
        if text_mode {
            patch_text_response(req.nonce, GIT_STATUS_OK, resp_flags, text)
        } else {
            patch_records_response(req.nonce, GIT_STATUS_OK, resp_flags, page.records)
        }
    }
}

fn looks_binary(bytes: &[u8]) -> bool {
    bytes[..bytes.len().min(8192)].contains(&0)
}

type LineChange = (Range<u32>, Range<u32>);

/// Count terminators in bulk before the first page. Iterating byte_lines
/// here would make a file of blank lines pay one search per byte.
fn line_count(bytes: &[u8]) -> usize {
    memchr::memchr_iter(b'\n', bytes).count()
        + usize::from(!bytes.is_empty() && !bytes.ends_with(b"\n"))
}

/// Keep the final change of each window until the next one settles its
/// extent and trailing context. Only byte and line offsets cross pages,
/// so a continuation does not borrow its file or keep normalized copies.
struct LineAlignment {
    lengths: (usize, usize),
    lines: (usize, usize),
    offsets: (usize, usize),
    ws: u8,
    pending: VecDeque<LineChange>,
}

impl LineAlignment {
    fn new(old: &[u8], new: &[u8], ws: u8) -> Self {
        let lengths = (line_count(old), line_count(new));
        let mut pending = VecDeque::new();
        // One-sided files need no alignment, regardless of their length.
        let one_sided = old.is_empty() || new.is_empty();
        if one_sided && lengths != (0, 0) {
            pending.push_back((0..lengths.0 as u32, 0..lengths.1 as u32));
        }
        Self {
            lengths,
            lines: if one_sided { lengths } else { (0, 0) },
            offsets: (0, 0),
            ws,
            pending,
        }
    }

    fn next(
        &mut self,
        old: &[u8],
        new: &[u8],
        mut cancelled: impl FnMut() -> bool,
    ) -> Result<Option<LineChange>, u8> {
        use imara_diff::{Algorithm, Diff, InternedInput, sources::byte_lines};
        // Both algorithms can spend quadratic time on dense edits and neither
        // can poll for cancellation. Bound the work and token tables per call.
        const WINDOW: usize = 4096;
        let (old_len, new_len) = self.lengths;
        // Myers prunes lines absent from the other side up front. Keep
        // histogram alignment for small, typically hand-edited files.
        let algorithm = if old_len.max(new_len) <= WINDOW {
            Algorithm::Histogram
        } else {
            Algorithm::Myers
        };
        while self.pending.len() < 2 && self.lines != self.lengths {
            if cancelled() {
                return Err(GIT_STATUS_CANCELLED);
            }
            let (old_start, new_start) = self.lines;
            let old = &old[self.offsets.0..];
            let new = &new[self.offsets.1..];
            let before = byte_lines(old);
            let after = byte_lines(new);
            let normalized;
            let mut input = InternedInput::default();
            if self.ws == 0 {
                input.update_before(before.take(WINDOW));
                input.update_after(after.take(WINDOW));
            } else {
                // Windows end on line boundaries. Keep offsets in original bytes.
                let normalize = |bytes: &[u8]| {
                    let end = byte_lines(bytes)
                        .take(WINDOW)
                        .map(<[u8]>::len)
                        .sum::<usize>();
                    normalize_ws(&bytes[..end], self.ws)
                };
                normalized = (normalize(old), normalize(new));
                input.update_before(byte_lines(&normalized.0));
                input.update_after(byte_lines(&normalized.1));
            }
            let diff = Diff::compute(algorithm, &input);
            let (mut old_end, mut new_end) = (
                old_start + input.before.len(),
                new_start + input.after.len(),
            );
            for h in diff.hunks() {
                let mut left =
                    old_start + h.before.start as usize..old_start + h.before.end as usize;
                let mut right =
                    new_start + h.after.start as usize..new_start + h.after.end as usize;
                if (old_end < old_len || new_end < new_len)
                    && (left.end == old_end || right.end == new_end)
                {
                    // Retry a trailing edit with more context. In particular,
                    // an insertion pushes matching lines past one window's end.
                    if h.before.start.max(h.after.start) as usize >= WINDOW / 2 {
                        old_end = left.start;
                        new_end = right.start;
                        break;
                    }
                    // If the edit fills the window, advance the longer side
                    // first to keep a large insertion or deletion aligned.
                    let old_left = old_len - left.start;
                    let new_left = new_len - right.start;
                    if old_left >= new_left + WINDOW / 2 {
                        old_end = old_end.min(old_len - new_left);
                        new_end = right.start;
                    } else if new_left >= old_left + WINDOW / 2 {
                        old_end = left.start;
                        new_end = new_end.min(new_len - old_left);
                    }
                    left.end = old_end;
                    right.end = new_end;
                }
                // An edit spanning windows must be one replacement, with old
                // lines emitted together before the new lines in a text patch.
                if let Some((l, r)) = self.pending.back_mut()
                    && l.end == left.start as u32
                    && r.end == right.start as u32
                {
                    l.end = left.end as u32;
                    r.end = right.end as u32;
                } else {
                    self.pending.push_back((
                        left.start as u32..left.end as u32,
                        right.start as u32..right.end as u32,
                    ));
                }
            }
            self.offsets.0 += before
                .take(old_end - old_start)
                .map(<[u8]>::len)
                .sum::<usize>();
            self.offsets.1 += after
                .take(new_end - new_start)
                .map(<[u8]>::len)
                .sum::<usize>();
            self.lines = (old_end, new_end);
        }
        Ok(self.pending.pop_front())
    }
}

/// Completed rows and gaps, then bytes consumed in the next aligned
/// row (old text followed by new text). (0, 0) skips the whole file.
#[derive(Clone, Copy, Default, PartialEq)]
struct PatchPosition {
    rows: u64,
    offset: u64,
}

/// Keep both limits incrementally. Rescanning the page for every new row
/// makes a large commit quadratic in its number of patch records.
struct PatchPage {
    records: Vec<OwnedGitPatchRecord>,
    max_records: usize,
    remaining_bytes: usize,
    /// Space the final row can reclaim if it finishes the patch.
    cursor_reserve: usize,
    fragment_reserve: usize,
}

impl PatchPage {
    fn full(&self) -> bool {
        self.records.len() >= self.max_records || self.remaining_bytes == 0
    }

    fn room_for_file(&self, header: &GitPatchRecord<'_>, require_row: bool) -> bool {
        // An empty row still needs its envelope and fixed fields.
        let (records, row_bytes) = if require_row { (2, 8 + 24) } else { (1, 0) };
        self.max_records.saturating_sub(self.records.len()) >= records
            && self.remaining_bytes >= patch_record_size(header) + row_bytes
    }

    fn push(&mut self, record: &GitPatchRecord<'_>) -> bool {
        let bytes = patch_record_size(record);
        if self.full() || bytes > self.remaining_bytes {
            return false;
        }
        self.remaining_bytes -= bytes;
        push_git_patch_record(&mut self.records, record);
        true
    }

    /// A break reports the byte offset at which this same row resumes.
    /// Only split a row after trying it whole on a fresh page. The last
    /// fragment ends its page as well, so callers can stop on a row boundary.
    fn push_row(
        &mut self,
        lines: (u32, u32),
        old: &[u8],
        new: &[u8],
        spans: &(Spans, Spans),
        offset: u64,
    ) -> Result<ControlFlow<u64>, u8> {
        let (old_line, new_line) = lines;
        if offset == 0
            && spans.0.len() <= MAX_PATCH_SPANS
            && spans.1.len() <= MAX_PATCH_SPANS
            && self.push(&GitPatchRecord::Row {
                fragment: None,
                old_line,
                new_line,
                old_text: old,
                new_text: new,
                old_spans: &spans.0,
                new_spans: &spans.1,
            })
        {
            return Ok(ControlFlow::Continue(()));
        }
        let total = old.len() + new.len();
        if offset != 0 && offset >= total as u64 {
            return Err(GIT_STATUS_INVALID);
        }
        if !matches!(
            self.records.as_slice(),
            [OwnedGitPatchRecord::File { .. }]
                | [
                    OwnedGitPatchRecord::Base { .. },
                    OwnedGitPatchRecord::File { .. }
                ]
        ) {
            return Ok(ControlFlow::Break(offset));
        }
        fn remaining_spans(spans: &[(u32, u32)], start: usize) -> &[(u32, u32)] {
            let first =
                spans.partition_point(|&(offset, size)| offset as usize + size as usize <= start);
            &spans[first..]
        }
        let start = offset as usize;
        let old_start = start.min(old.len());
        let new_start = start - old_start;
        let old_spans = remaining_spans(&spans.0, old_start);
        let new_spans = remaining_spans(&spans.1, new_start);
        let mut bytes = self.remaining_bytes.saturating_sub(PATCH_FRAGMENT_BYTES);
        // Completing a split row returns to the smaller regular cursor.
        if old_spans.len() > MAX_PATCH_SPANS
            || new_spans.len() > MAX_PATCH_SPANS
            || total - start + 8 * (old_spans.len() + new_spans.len()) > bytes
        {
            bytes = bytes.saturating_sub(self.fragment_reserve);
        }
        let (old_text, old_spans) = fragment_side(old, old_spans, old_start, &mut bytes);
        let (new_text, new_spans) = if old_start + old_text.len() == old.len() {
            fragment_side(new, new_spans, new_start, &mut bytes)
        } else {
            (&[][..], Vec::new())
        };
        let next = start + old_text.len() + new_text.len();
        let more = next < total;
        if next == start
            || !self.push(&GitPatchRecord::Row {
                fragment: Some((offset, more)),
                old_line,
                new_line,
                old_text,
                new_text,
                old_spans: &old_spans,
                new_spans: &new_spans,
            })
        {
            return Ok(ControlFlow::Break(offset));
        }
        // Even a completed fragment must be the last record on its page.
        self.max_records = self.records.len();
        Ok(if more {
            ControlFlow::Break(next as u64)
        } else {
            ControlFlow::Continue(())
        })
    }
}

/// Longest prefix fitting both the remaining bytes and the span count.
/// Clip each intersected span into the fragment's local byte coordinates.
fn fragment_side<'a>(
    text: &'a [u8],
    spans: &[(u32, u32)],
    start: usize,
    bytes: &mut usize,
) -> (&'a [u8], Spans) {
    let mut len = (text.len() - start).min(*bytes);
    let mut clipped = Vec::new();
    for &(offset, size) in spans {
        let from = (offset as usize).saturating_sub(start);
        if from >= len {
            break;
        }
        // An intersecting span costs eight bytes, plus at least one
        // byte of text. Otherwise stop just before the span.
        if clipped.len() == MAX_PATCH_SPANS || bytes.saturating_sub(8) <= from {
            len = from;
            break;
        }
        *bytes -= 8;
        len = len.min(*bytes);
        let to = (offset as usize + size as usize - start).min(len);
        clipped.push((from as u32, (to - from) as u32));
    }
    *bytes -= len;
    (&text[start..start + len], clipped)
}

/// A cache miss rebuilds the continuation from the cursor. For mutable
/// endpoints a fragment must still belong to the same file contents.
pub(crate) struct PatchContinuation {
    old: GitEndpoint,
    new: GitEndpoint,
    path: String,
    flags: u16,
    context: u8,
    rename: u8,
    after: Vec<u8>,
    position: PatchPosition,
    source: PatchSource,
    saved: std::time::Instant,
}

/// Enough for a few views of one repository to load side by side.
const MAX_PATCH_CONTINUATIONS: usize = 4;
/// Both sides of the active file stay in memory between pages. The newest
/// entry is always kept, however large, so a lone patch makes progress.
const MAX_PATCH_CONTINUATION_BYTES: usize = 256 * 1024 * 1024;

impl PatchContinuation {
    fn retained_bytes(&self) -> usize {
        let mut bytes = self.source.changes_bytes + self.path.capacity() + self.after.capacity();
        if let Some(file) = &self.source.file {
            bytes += file.old_bytes.capacity() + file.new_bytes.capacity();
            if let Some(rows) = &file.rows {
                bytes += rows.alignment_bytes();
                if let Some((old, new)) = &rows.spans {
                    bytes += (old.capacity() + new.capacity()) * size_of::<(u32, u32)>();
                }
            }
        }
        bytes
    }

    fn matches(&self, req: &GitPatchRequest<'_>, after: &[u8]) -> bool {
        !after.is_empty()
            && self.after == after
            && self.position.rows == req.after_pos
            && self.position.offset == req.after_offset
            && (req.after_snapshot == 0
                || self
                    .source
                    .file
                    .as_ref()
                    .is_some_and(|file| file.snapshot == req.after_snapshot))
            && self.old == req.old
            && self.new == req.new
            && self.path == req.path
            && self.flags == req.flags
            && self.context == req.context
            && self.rename == req.rename
    }
}

impl RepoHandle {
    /// Let an async caller evict an abandoned page without keeping a
    /// repository alive, or discarding a newer page after the timer fires.
    pub fn pending_patch_cleanup(&self) -> impl FnOnce() + Send + 'static {
        let saved = std::time::Instant::now();
        let patches = std::sync::Arc::downgrade(&self.patches);
        move || {
            if let Some(patches) = patches.upgrade() {
                let expired = patches
                    .lock()
                    .unwrap()
                    .extract_if(.., |entry| entry.saved <= saved)
                    .collect::<Vec<_>>();
                drop(expired);
            }
        }
    }

    fn save_patch(&self, entry: PatchContinuation) {
        let mut patches = self.patches.lock().unwrap();
        patches.push(entry);
        let mut bytes = 0usize;
        let keep = patches
            .iter()
            .rev()
            .take(MAX_PATCH_CONTINUATIONS)
            .enumerate()
            .take_while(|(index, entry)| {
                bytes = bytes.saturating_add(entry.retained_bytes());
                *index == 0 || bytes <= MAX_PATCH_CONTINUATION_BYTES
            })
            .count();
        let evicted = patches.len() - keep;
        let evicted = patches.drain(..evicted).collect::<Vec<_>>();
        // Free large file buffers after releasing the lock.
        drop(patches);
        drop(evicted);
    }
}

struct PatchSource {
    base: Option<GitOid>,
    changes: std::vec::IntoIter<Change>,
    changes_bytes: usize,
    file: Option<PatchFile>,
}

impl PatchSource {
    fn new(base: Option<GitOid>, changes: Vec<Change>, start: usize) -> Self {
        // IntoIter holds the original allocation until the walk ends. Count
        // pending paths and worktree signatures once, outside the cache lock.
        let storage = changes.capacity() * size_of::<Change>();
        let mut changes = changes.into_iter();
        if start > 0 {
            changes.nth(start - 1);
        }
        let changes_bytes = storage
            + changes
                .as_slice()
                .iter()
                .map(Change::heap_bytes)
                .sum::<usize>();
        Self {
            base,
            changes,
            changes_bytes,
            file: None,
        }
    }

    fn advance(&mut self) {
        self.file = None;
        if let Some(change) = self.changes.next() {
            self.changes_bytes -= change.heap_bytes();
        }
    }
}

struct PatchFile {
    old_bytes: Vec<u8>,
    new_bytes: Vec<u8>,
    binary: bool,
    filtered: bool,
    snapshot: u64,
    rows: Option<PatchRows>,
}

impl PatchFile {
    /// Hash both sides only if a mutable row crosses a page boundary. An
    /// edit outside the row can also change the alignment at its position.
    fn snapshot(&mut self) -> u64 {
        use std::hash::{DefaultHasher, Hash, Hasher};
        if self.snapshot == 0 {
            let mut hash = DefaultHasher::new();
            self.old_bytes.hash(&mut hash);
            self.new_bytes.hash(&mut hash);
            self.snapshot = hash.finish().max(1);
        }
        self.snapshot
    }
}

/// Both sides advance monotonically. Retain the current line across
/// fragments instead of an offset per line, which can cost eight times
/// as much as the file itself for files with many empty lines.
#[derive(Default)]
struct LineCursor {
    number: usize,
    start: usize,
    end: usize,
}

impl LineCursor {
    fn line<'a>(&mut self, bytes: &'a [u8], range: &Range<usize>, i: usize) -> (u32, &'a [u8]) {
        if i >= range.len() {
            return (0, &[]);
        }
        let text = self.raw(bytes, range.start + i);
        (self.number as u32, text.strip_suffix(b"\n").unwrap_or(text))
    }

    /// Fetch a zero-based line with its terminator for unified patch output.
    fn raw<'a>(&mut self, bytes: &'a [u8], index: usize) -> &'a [u8] {
        let number = index + 1;
        debug_assert!(number >= self.number);
        if number > self.number {
            let lines = imara_diff::sources::byte_lines(&bytes[self.end..]);
            for line in lines.take(number - self.number) {
                self.start = self.end;
                self.end += line.len();
            }
            self.number = number;
        }
        &bytes[self.start..self.end]
    }
}

/// Keep the current change and its surrounding context. Both line
/// cursors and the alignment resume where the previous page stopped.
struct PatchRows {
    old: LineCursor,
    new: LineCursor,
    alignment: LineAlignment,
    context: usize,
    old_pos: usize,
    new_pos: usize,
    end: u64,
    runs: Vec<RowRun>,
    /// Retain the current row's intraline diff while it spans pages.
    spans: Option<(Spans, Spans)>,
}

struct RowRun {
    end: u64,
    old: Range<usize>,
    new: Range<usize>,
    kind: RowKind,
}

enum RowKind {
    Gap,
    Context,
    Change,
}

impl PatchRows {
    fn new(old: &[u8], new: &[u8], context: usize, ws: u8) -> Self {
        Self {
            old: LineCursor::default(),
            new: LineCursor::default(),
            alignment: LineAlignment::new(old, new, ws),
            context,
            old_pos: 0,
            new_pos: 0,
            end: 0,
            runs: Vec::with_capacity(4),
            spans: None,
        }
    }

    fn alignment_bytes(&self) -> usize {
        self.runs.capacity() * size_of::<RowRun>()
            + self.alignment.pending.capacity() * size_of::<LineChange>()
    }

    fn push(&mut self, old: Range<usize>, new: Range<usize>, kind: RowKind) {
        let len = old.len().max(new.len());
        if len > 0 {
            self.end += len as u64;
            self.runs.push(RowRun {
                end: self.end,
                old,
                new,
                kind,
            });
        }
    }

    /// Find the next row, replaying earlier windows only on a cache miss.
    fn seek(&mut self, old: &[u8], new: &[u8], row: u64, cancel: &Cancel) -> Result<bool, u8> {
        while self.end <= row {
            let Some((before, after)) = self.alignment.next(old, new, || cancel.is_cancelled())?
            else {
                return Ok(false);
            };
            self.runs.clear();
            let (b0, b1) = (before.start as usize, before.end as usize);
            let (a0, a1) = (after.start as usize, after.end as usize);
            let (old_pos, new_pos) = (self.old_pos, self.new_pos);
            let leading = self.context.min(b0 - old_pos).min(a0 - new_pos);
            if self.end > 0 && b0 - leading > old_pos {
                self.push(old_pos..old_pos + 1, new_pos..new_pos + 1, RowKind::Gap);
            }
            self.push(b0 - leading..b0, a0 - leading..a0, RowKind::Context);
            self.push(b0..b1, a0..a1, RowKind::Change);
            let (old_len, new_len) = self.alignment.lengths;
            let next = self
                .alignment
                .pending
                .front()
                .map_or(old_len, |(before, _)| before.start as usize);
            let trailing = self.context.min(next - b1).min(new_len - a1);
            self.old_pos = b1 + trailing;
            self.new_pos = a1 + trailing;
            self.push(b1..self.old_pos, a1..self.new_pos, RowKind::Context);
        }
        Ok(true)
    }

    fn append(
        &mut self,
        page: &mut PatchPage,
        old: &[u8],
        new: &[u8],
        flags: u16,
        mut pos: PatchPosition,
        cancel: &Cancel,
    ) -> Result<ControlFlow<PatchPosition>, u8> {
        let ws = (flags & (GIT_PATCH_IGNORE_SPACE_CHANGE | GIT_PATCH_IGNORE_ALL_SPACE)) as u8;
        while self.seek(old, new, pos.rows, cancel)? {
            let first = self.runs.partition_point(|run| run.end <= pos.rows);
            let last_row = self.alignment.pending.is_empty().then_some(self.end);
            for run in &self.runs[first..] {
                while pos.rows < run.end {
                    // A complete last row needs no cursor. If it still has to
                    // split, push_row must reserve the entire fragment cursor.
                    if page.cursor_reserve != 0 && Some(pos.rows + 1) == last_row {
                        page.remaining_bytes += page.cursor_reserve;
                        page.fragment_reserve += page.cursor_reserve;
                    }
                    if page.full() || cancel.is_cancelled() {
                        return Ok(ControlFlow::Break(pos));
                    }
                    let index = run.old.len().max(run.new.len()) - (run.end - pos.rows) as usize;
                    let (old_line, old_text) = self.old.line(old, &run.old, index);
                    let (new_line, new_text) = self.new.line(new, &run.new, index);
                    if matches!(run.kind, RowKind::Gap) {
                        if pos.offset != 0 {
                            return Err(GIT_STATUS_INVALID);
                        }
                        if !page.push(&GitPatchRecord::Gap { old_line, new_line }) {
                            return Ok(ControlFlow::Break(pos));
                        }
                    } else {
                        let spans = self.spans.get_or_insert_with(|| {
                            if matches!(run.kind, RowKind::Context)
                                || flags & GIT_PATCH_NO_SPANS != 0
                            {
                                (Vec::new(), Vec::new())
                            } else if old_line == 0 || new_line == 0 {
                                let full = |text: &[u8]| {
                                    if text.is_empty() {
                                        Vec::new()
                                    } else {
                                        vec![(0, text.len() as u32)]
                                    }
                                };
                                (full(old_text), full(new_text))
                            } else {
                                intraline_spans(
                                    old_text,
                                    new_text,
                                    flags & GIT_PATCH_CHAR_SPANS != 0,
                                    ws,
                                )
                            }
                        });
                        if let ControlFlow::Break(offset) = page.push_row(
                            (old_line, new_line),
                            old_text,
                            new_text,
                            spans,
                            pos.offset,
                        )? {
                            return Ok(ControlFlow::Break(PatchPosition { offset, ..pos }));
                        }
                        self.spans = None;
                    }
                    pos.rows += 1;
                    pos.offset = 0;
                }
            }
        }
        Ok(ControlFlow::Continue(()))
    }
}

/// Runs of word characters or spaces, with each punctuation byte a token.
/// Character mode treats every byte as its own token.
fn tokenize(line: &[u8], char_level: bool) -> impl DoubleEndedIterator<Item = &[u8]> {
    let word = |b: u8| b.is_ascii_alphanumeric() || b == b'_';
    let space = |b: u8| b == b' ' || b == b'\t';
    line.chunk_by(move |&a, &b| !char_level && (word(a) && word(b) || space(a) && space(b)))
}

/// Byte spans within one line, `(start, len)` pairs.
type Spans = Vec<(u32, u32)>;

/// Changed-byte spans within one modified line pair. With an
/// ignore-whitespace mode, spans covering only whitespace are dropped so
/// the pair renders as unchanged where only spacing moved.
fn intraline_spans(old_line: &[u8], new_line: &[u8], char_level: bool, ws: u8) -> (Spans, Spans) {
    use imara_diff::{Algorithm, Diff, Hunk, InternedInput, Token};

    // imara-diff strips equal leading and trailing tokens. Do this before
    // allocating token arrays: a small edit to a minified file can otherwise
    // require millions of entries for the unchanged parts of a single line.
    let prefix = tokenize(old_line, char_level)
        .zip(tokenize(new_line, char_level))
        .take_while(|(a, b)| a == b)
        .map(|(a, _)| a.len())
        .sum::<usize>();
    let suffix = tokenize(&old_line[prefix..], char_level)
        .rev()
        .zip(tokenize(&new_line[prefix..], char_level).rev())
        .take_while(|(a, b)| a == b)
        .map(|(a, _)| a.len())
        .sum::<usize>();
    let old = &old_line[prefix..old_line.len() - suffix];
    let new = &new_line[prefix..new_line.len() - suffix];
    let ignored = |text: &[u8]| ws != 0 && text.iter().all(|b| b" \t\r".contains(b));

    // A rewritten minified line may need a token per byte on both sides.
    // Bound the diff's token tables before allocation. Above this limit
    // keep the common ends and highlight each differing middle as one span.
    const MAX_INTRALINE_TOKENS: usize = 262_144;
    let over_limit = |text: &[u8]| {
        text.len() > MAX_INTRALINE_TOKENS
            && (char_level
                || tokenize(text, char_level)
                    .nth(MAX_INTRALINE_TOKENS)
                    .is_some())
    };
    if old.is_empty() || new.is_empty() || over_limit(old) || over_limit(new) {
        let middle = |text: &[u8]| {
            if text.is_empty() || ignored(text) {
                Vec::new()
            } else {
                vec![(prefix as u32, text.len() as u32)]
            }
        };
        return (middle(old), middle(new));
    }

    let mut input = InternedInput::default();
    input.update_before(tokenize(old, char_level));
    input.update_after(tokenize(new, char_level));
    let diff = Diff::compute(Algorithm::Histogram, &input);

    // Hunks arrive in order, so a single forward pass recovers original byte
    // positions without retaining a separate range for every token.
    let spans = |line: &[u8], tokens: &[Token], side: fn(Hunk) -> Range<u32>| {
        let mut spans = Spans::new();
        let mut lengths = tokens.iter().map(|&token| input.interner[token].len());
        let mut token_pos = 0;
        let mut byte_pos = prefix;
        for range in diff.hunks().map(side).filter(|range| !range.is_empty()) {
            let start = byte_pos
                + lengths
                    .by_ref()
                    .take((range.start - token_pos) as usize)
                    .sum::<usize>();
            let len = lengths.by_ref().take(range.len()).sum::<usize>();
            byte_pos = start + len;
            token_pos = range.end;
            if ignored(&line[start..byte_pos]) {
                continue;
            }
            if let Some(last) = spans.last_mut()
                && (last.0 + last.1) as usize == start
            {
                last.1 += len as u32;
            } else {
                spans.push((start as u32, len as u32));
            }
        }
        spans
    };
    (
        spans(old_line, &input.before, |h| h.before),
        spans(new_line, &input.after, |h| h.after),
    )
}

/// Minimal unified-diff text for `TEXT` mode consumers.
fn append_text_patch(
    (out, budget): (&mut Vec<u8>, usize),
    old_path: &[u8],
    change: &Change,
    file: &PatchFile,
    want_binary: bool,
    (context, ws): (usize, u8),
    cancel: &Cancel,
) -> Result<(), u8> {
    let old_bytes = file.old_bytes.as_slice();
    let new_bytes = file.new_bytes.as_slice();
    if change
        .old
        .iter()
        .chain(&change.new)
        .any(|s| s.mode == 0o160000 && s.oid.is_null())
    {
        // A text patch needs a real commit ID to create a gitlink.
        return Err(GIT_STATUS_NOT_FOUND);
    }
    let new_path = change.key();
    let old_name = if old_path.is_empty() {
        new_path
    } else {
        old_path
    };
    // These are Git patch paths, so quote the complete label including its
    // prefix. The engine's internal percent escapes would change the name.
    let quote = |name: &[u8]| gix::quote::ansi_c::quote(name.into()).to_string();
    let a = quote(&[b"a/", old_name].concat());
    let b = quote(&[b"b/", new_path].concat());
    out.extend_from_slice(format!("diff --git {a} {b}\n").as_bytes());

    // git's own header set, in git's order. The subset this used to emit
    // meant a parser written against `git diff` could not see a rename or a
    // mode change at all (docs/design/git.md "GIT_PATCH_TEXT output").
    let old_mode = change.old.as_ref().map(|s| s.mode);
    let new_mode = change.new.as_ref().map(|s| s.mode);
    match (old_mode, new_mode) {
        (Some(old), Some(new)) if old != new => {
            out.extend_from_slice(format!("old mode {old:06o}\nnew mode {new:06o}\n").as_bytes());
        }
        (Some(old), None) => {
            out.extend_from_slice(format!("deleted file mode {old:06o}\n").as_bytes());
        }
        (None, Some(new)) => {
            out.extend_from_slice(format!("new file mode {new:06o}\n").as_bytes());
        }
        _ => {}
    }
    if change.st == b'R' || change.st == b'C' {
        let verb = if change.st == b'R' { "rename" } else { "copy" };
        out.extend_from_slice(
            format!(
                "similarity index {}%\n{verb} from {}\n{verb} to {}\n",
                change.similarity,
                quote(old_name),
                quote(new_path)
            )
            .as_bytes(),
        );
    }
    // A pure mode change or rename has no content to describe: git stops
    // after its mode and rename lines. An untracked worktree path may have
    // no object ID. Compare the normalized contents too, unless the filter
    // prevented us reading them.
    if (matches!(change.st, b'R' | b'C') || (change.st == b'M' && old_mode != new_mode))
        && (change.same_object() || (!file.filtered && old_bytes == new_bytes))
    {
        return Ok(());
    }
    // Full-length oids rather than a core.abbrev abbreviation: a unique
    // short oid costs an object-database probe per side per file, and
    // `git apply` accepts either (documented deviation).
    // Untracked and left-hand worktree sides may still lack an ID.
    // Git interprets a zero postimage as deletion even with a literal
    // binary payload, so hash the exact bytes that will be emitted.
    let hash = change
        .old
        .as_ref()
        .or(change.new.as_ref())
        .ok_or(GIT_STATUS_OTHER)?
        .oid
        .kind();
    let oid_hex = |side: &Option<Side>, bytes: &[u8]| -> Result<String, u8> {
        let oid = match side {
            None => hash.null(),
            Some(side) if side.worktree.is_some() && side.oid.is_null() && !file.filtered => {
                gix::objs::compute_hash(hash, gix::object::Kind::Blob, bytes)
                    .map_err(|_| GIT_STATUS_OTHER)?
            }
            Some(side) => side.oid,
        };
        Ok(oid.to_hex().to_string())
    };
    // The mode rides the `index` line only when it is unchanged; an add or
    // delete already stated it on its own line, and git does not repeat it.
    let index_mode = match (old_mode, new_mode) {
        (Some(old), Some(new)) if old == new => format!(" {old:06o}"),
        _ => String::new(),
    };
    out.extend_from_slice(
        format!(
            "index {}..{}{index_mode}\n",
            oid_hex(&change.old, old_bytes)?,
            oid_hex(&change.new, new_bytes)?
        )
        .as_bytes(),
    );

    // An empty file addition or deletion ends at the index line.
    if !file.filtered && old_bytes.is_empty() && new_bytes.is_empty() {
        return Ok(());
    }
    let a_label = if change.old.is_some() {
        &a
    } else {
        "/dev/null"
    };
    let b_label = if change.new.is_some() {
        &b
    } else {
        "/dev/null"
    };
    if file.binary {
        // `BINARY` is git's `--binary`: with it the content goes out as a
        // `GIT binary patch` block, so the patch is one `git apply --binary`
        // can replay; without it, git's exact sentence, which is also what
        // `git diff` alone produces. A path with an unrun filter has no
        // content to emit either way and keeps the sentence.
        if want_binary && !(old_bytes.is_empty() && new_bytes.is_empty()) {
            append_binary_patch(out, old_bytes, new_bytes);
        } else {
            out.extend_from_slice(
                format!("Binary files {a_label} and {b_label} differ\n").as_bytes(),
            );
        }
        return Ok(());
    }
    // Git terminates labels containing spaces with a tab.
    let tab = |label: &str| if label.contains(' ') { "\t" } else { "" };
    let labels = out.len();
    out.extend_from_slice(
        format!(
            "--- {a_label}{}\n+++ {b_label}{}\n",
            tab(a_label),
            tab(b_label)
        )
        .as_bytes(),
    );
    let hunks = out.len();
    // Keep the terminating newline on the line it belongs to. An
    // unterminated line needs Git's marker for byte-exact replay.
    use imara_diff::sources::byte_lines;
    let emit = |out: &mut Vec<u8>, prefix: u8, line: &[u8]| {
        if cancel.is_cancelled() {
            return Err(GIT_STATUS_CANCELLED);
        }
        let marker: &[u8] = if line.ends_with(b"\n") {
            b""
        } else {
            b"\n\\ No newline at end of file\n"
        };
        if 1 + line.len() + marker.len() > budget.saturating_sub(out.len()) {
            return Err(GIT_STATUS_TOO_LARGE);
        }
        out.push(prefix);
        out.extend_from_slice(line);
        out.extend_from_slice(marker);
        Ok(())
    };
    // Git's range spelling: a zero-length side starts at 0, and a
    // one-line side omits the count entirely.
    let range = |start: usize, count: usize| {
        let first = if count == 0 { 0 } else { start + 1 };
        if count == 1 {
            format!("{first}")
        } else {
            format!("{first},{count}")
        }
    };
    // One-sided hunks need neither an alignment nor a table of line
    // offsets. Even a small file can contain millions of empty lines.
    if old_bytes.is_empty() || new_bytes.is_empty() {
        let (prefix, content) = if old_bytes.is_empty() {
            (b'+', new_bytes)
        } else {
            (b'-', old_bytes)
        };
        let remaining = budget.saturating_sub(out.len());
        if content.len() > remaining {
            return Err(GIT_STATUS_TOO_LARGE);
        }
        let count = line_count(content);
        if content.len() + count > remaining {
            return Err(GIT_STATUS_TOO_LARGE);
        }
        let (before, after) = if prefix == b'+' {
            (0, count)
        } else {
            (count, 0)
        };
        out.extend_from_slice(
            format!("@@ -{} +{} @@\n", range(0, before), range(0, after)).as_bytes(),
        );
        for line in byte_lines(content) {
            emit(out, prefix, line)?;
        }
        return Ok(());
    }
    // Both sides are emitted in order. A table of slices would cost 16
    // bytes per line per side, even for blank lines outside all hunks.
    let mut alignment = LineAlignment::new(old_bytes, new_bytes, ws);
    let old_len = alignment.lengths.0;
    let mut old_lines = LineCursor::default();
    let mut new_lines = LineCursor::default();
    let mut heading_lines = byte_lines(old_bytes);
    let mut heading = "";
    let mut searched = 0;
    while let Some((mut before, mut after)) =
        alignment.next(old_bytes, new_bytes, || cancel.is_cancelled())?
    {
        // Emit one hunk directly into the bounded output. Its counts are
        // known after the last edit, so insert the header at that point.
        let hunk = out.len();
        let ctx_start = (before.start as usize).saturating_sub(context);
        let new_start = (after.start as usize).saturating_sub(context);
        let mut old_pos = ctx_start;
        let (old_end, new_end) = loop {
            let (b0, b1) = (before.start as usize, before.end as usize);
            let (a0, a1) = (after.start as usize, after.end as usize);
            // Git takes context from the new side. Ignored whitespace,
            // including the final newline, can differ between the sides.
            while old_pos < b0 {
                emit(out, b' ', new_lines.raw(new_bytes, a0 - (b0 - old_pos)))?;
                old_pos += 1;
            }
            for line in b0..b1 {
                emit(out, b'-', old_lines.raw(old_bytes, line))?;
            }
            for line in a0..a1 {
                emit(out, b'+', new_lines.raw(new_bytes, line))?;
            }
            old_pos = b1;

            // Merge edits whose context windows touch. Overlapping hunks
            // would make git apply reject the patch.
            if alignment
                .pending
                .front()
                .is_none_or(|(next, _)| next.start as usize > b1 + 2 * context)
            {
                break (b1, a1);
            }
            (before, after) = alignment
                .next(old_bytes, new_bytes, || cancel.is_cancelled())?
                .expect("next edit was queued");
        };
        let ctx_end = (old_end + context).min(old_len);
        // Trailing context.
        while old_pos < ctx_end {
            emit(
                out,
                b' ',
                new_lines.raw(new_bytes, new_end + (old_pos - old_end)),
            )?;
            old_pos += 1;
        }
        // The section heading git appends after the closing `@@`: the last
        // line before the hunk that looks like the start of a definition.
        // xdiff's built-in default with no configured `xfuncname` — a line
        // whose first character is alphabetic, `_` or `$`.
        // Reuse the previous heading until another appears. Git takes at
        // most 80 bytes, stopping before invalid or incomplete UTF-8.
        if let Some(line) = heading_lines
            .by_ref()
            .take(ctx_start - searched)
            .filter(|line| {
                line.first()
                    .is_some_and(|&b| b.is_ascii_alphabetic() || b == b'_' || b == b'$')
            })
            .last()
        {
            heading = line[..line.len().min(80)]
                .utf8_chunks()
                .next()
                .expect("nonempty heading")
                .valid()
                .trim_ascii_end();
        }
        searched = ctx_start;
        let separator = if heading.is_empty() { "" } else { " " };
        let header = format!(
            "@@ -{} +{} @@{separator}{heading}\n",
            range(ctx_start, ctx_end - ctx_start),
            range(new_start, new_end - new_start + (ctx_end - old_end)),
        );
        if header.len() > budget.saturating_sub(out.len()) {
            return Err(GIT_STATUS_TOO_LARGE);
        }
        out.splice(hunk..hunk, header.bytes());
    }
    // A rename or mode change may differ only in ignored whitespace. Git
    // omits the file labels when no hunks follow them.
    if out.len() == hunks {
        out.truncate(labels);
    }
    Ok(())
}

/// Inputs to the displayed patch that the public status fields cannot
/// distinguish. Keep the disk signature only if the worktree content was
/// not hashed, so touching a hashed file cannot trigger a new snapshot.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct StatusIdentity {
    index: Option<(u32, gix::ObjectId)>,
    worktree_mode: u32,
    disk: Option<Arc<DiskSig>>,
    clean_rule: CleanRule,
    rename_source_filtered: bool,
}

/// STATUS records for the state stream: staged = HEAD×INDEX, unstaged =
/// INDEX×WORKTREE, joined by path; conflicts from index stages.
/// `untracked`/`ignored` select one independently bounded status segment;
/// `caches` carries the engine's shared HEAD-flatten memo and worktree stat
/// cache across selections.
pub(crate) fn append_status_records(
    repo: &gix::Repository,
    untracked: bool,
    ignored: bool,
    budgets: &Budgets,
    caches: &mut StatusCaches,
    records: &mut Vec<OwnedGitStateRecord>,
    flags: &mut u8,
) {
    let cancel = Cancel::default();
    let head_ep = match repo.head_id() {
        Ok(id) => GitEndpoint {
            kind: GIT_ENDPOINT_COMMIT,
            oid: oid_bytes(id.as_ref()),
        },
        Err(_) => GitEndpoint {
            kind: GIT_ENDPOINT_EMPTY,
            oid: GIT_OID_NONE,
        },
    };
    let index_ep = GitEndpoint {
        kind: GIT_ENDPOINT_INDEX,
        oid: GIT_OID_NONE,
    };
    let worktree_ep = GitEndpoint {
        kind: GIT_ENDPOINT_WORKTREE,
        oid: GIT_OID_NONE,
    };
    let truncated = std::cell::Cell::new(false);
    let StatusCaches { head_flat, stats } = caches;
    // The HEAD flatten is memoized by tree oid: a worktree-driven
    // recompute with an unmoved HEAD reuses the previous decode.
    let head_tree = (head_ep.kind == GIT_ENDPOINT_COMMIT)
        .then(|| {
            repo.find_object(oid_from_engine(repo, &head_ep.oid))
                .ok()
                .and_then(|object| object.peel_to_tree().ok())
                .map(|tree| tree.id)
        })
        .flatten();
    let head_flat: &Flat = match head_tree {
        Some(tree_id) if head_flat.as_ref().is_some_and(|(id, _)| *id == tree_id) => {
            &head_flat.as_ref().expect("checked above").1
        }
        cached => {
            let Ok(flat) = flatten(
                repo,
                &head_ep,
                b"",
                false,
                ignored,
                budgets,
                &cancel,
                &truncated,
                WorktreeCheck::Normalized,
            ) else {
                return;
            };
            // An unborn/empty HEAD memoizes under the null oid: it never
            // matches a real tree, and the empty flatten is free anyway.
            let key = cached.unwrap_or_else(|| zero_id(repo));
            &head_flat.insert((key, flat)).1
        }
    };
    let index_flat = match flatten(
        repo,
        &index_ep,
        b"",
        false,
        ignored,
        budgets,
        &cancel,
        &truncated,
        WorktreeCheck::Normalized,
    ) {
        Ok(flat) => flat,
        Err(_) => return,
    };
    let worktree_flat = match flatten(
        repo,
        &worktree_ep,
        b"",
        untracked,
        ignored,
        budgets,
        &cancel,
        &truncated,
        WorktreeCheck::Status(stats),
    ) {
        Ok(flat) => flat,
        Err(_) => return,
    };
    if truncated.get() {
        *flags |= GIT_STATE_STATUS_TRUNCATED;
    }
    let workdir = repo.workdir().map(|p| p.to_path_buf());
    let input_cap = budgets.blob_max.min(MAX_ENGINE_BYTES as u64);
    let mut attrs = Attrs::new(repo);
    let (Ok(staged), Ok(unstaged)) = (
        diff_flats(
            repo,
            workdir.as_deref(),
            head_flat,
            &index_flat,
            0,
            true,
            100,
            0,
            input_cap,
            false,
            &cancel,
            None,
            None,
        ),
        diff_flats(
            repo,
            workdir.as_deref(),
            &index_flat,
            &worktree_flat,
            0,
            false,
            0,
            0,
            input_cap,
            false,
            &cancel,
            Some(stats),
            attrs.as_mut(),
        ),
    ) else {
        return;
    };
    // Entries for paths no longer on disk (or no longer tracked) are dead.
    stats.retain(|path, _| worktree_flat.contains_key(path));

    // Conflicted paths (any non-zero stage in the index).
    let mut conflicted: std::collections::HashSet<Vec<u8>> = Default::default();
    if let Ok(index) = repo.index_or_empty() {
        for entry in index.entries() {
            if entry.stage() != gix::index::entry::Stage::Unconflicted {
                conflicted.insert(entry.path(&index).to_vec());
            }
        }
    }

    // Join staged and unstaged by (new-side) path.
    #[derive(Default)]
    struct Cell {
        staged: u8,
        unstaged: u8,
        old_path: Vec<u8>,
        /// Worktree content hash when the unstaged walk read the file.
        oid: GitOid,
        identity: StatusIdentity,
    }
    let mut cells: BTreeMap<Vec<u8>, Cell> = BTreeMap::new();
    for change in &staged.changes {
        let (old_path, new_path) = rename_paths(change);
        let cell = cells.entry(new_path).or_default();
        cell.staged = change.st;
        cell.old_path = old_path;
        cell.identity.index = change.new.as_ref().map(|side| (side.mode, side.oid));
    }
    for change in &unstaged.changes {
        let (_, new_path) = rename_paths(change);
        // Additions relative to the index include embedded repositories
        // whose checked-out commit is already known.
        let untracked_entry = change.st == b'A';
        let cell = cells.entry(new_path).or_default();
        if untracked_entry {
            // Ignored files carry '!'; plain untracked carry '?'
            // (docs/git.md STATUS record porcelain letters).
            let letter = if change.new.as_ref().is_some_and(|s| s.ignored) {
                b'!'
            } else {
                b'?'
            };
            // Don't clobber a staged change already recorded for this path:
            // deleting a tracked file then recreating it leaves the index
            // deletion (staged 'D') beside a new untracked file. git reports
            // both; keep the staged column and only mark the worktree side.
            if cell.staged == 0 {
                cell.staged = letter;
            }
            cell.unstaged = letter;
        } else {
            cell.unstaged = change.st;
        }
        if let Some(side) = &change.new {
            cell.identity.worktree_mode = side.mode;
            if side.oid.is_null() {
                // Oversized files and untracked additions are deliberately
                // not read for status. Reuse the metadata from the walk.
                cell.identity.disk = side.worktree.clone();
            } else {
                cell.oid = oid_bytes(side.oid.as_ref());
            }
        }
    }
    for path in &conflicted {
        let cell = cells.entry(path.clone()).or_default();
        cell.staged = b'U';
        cell.unstaged = b'U';
    }

    for (count, (path, cell)) in cells.iter_mut().enumerate() {
        if count >= budgets.entries_max {
            *flags |= GIT_STATE_STATUS_TRUNCATED;
            break;
        }
        // Filters suppress patch rows even for indexed content. EOL rules
        // can change unhashed worktree rows without a write to the file.
        if let Some(attrs) = attrs.as_mut() {
            let regular = |side: &Side| side.mode & 0o170000 == 0o100000;
            let file = cell.identity.worktree_mode & 0o170000 == 0o100000;
            if file
                || index_flat.get(path).is_some_and(regular)
                || head_flat.get(path).is_some_and(regular)
            {
                let rule = attrs.clean_rule(path);
                if rule == CleanRule::Filtered || (file && cell.identity.disk.is_some()) {
                    cell.identity.clean_rule = rule;
                }
            }
            cell.identity.rename_source_filtered = !cell.old_path.is_empty()
                && head_flat.get(&cell.old_path).is_some_and(regular)
                && attrs.is_filtered(&cell.old_path);
        }
        let entry_flags = if conflicted.contains(path) {
            GIT_STATUS_ENTRY_CONFLICTED
        } else {
            0
        };
        push_git_state_record(
            records,
            &GitStateRecord::Status {
                staged: if cell.staged == 0 { b' ' } else { cell.staged },
                unstaged: if cell.unstaged == 0 {
                    b' '
                } else {
                    cell.unstaged
                },
                flags: entry_flags,
                oid: cell.oid,
                identity: &cell.identity,
                old_path: &crate::escape_bstr(&cell.old_path),
                path: &crate::escape_bstr(path),
            },
        );
    }
}

/// git's base85 alphabet (`base85.c`), in git's order. Not the Ascii85 or
/// Z85 alphabet — a patch encoded with either is not a patch git can read.
const BASE85: &[u8; 85] =
    b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz!#$%&()*+-;<=>?@^_`{|}~";

/// Encode `data` the way git's `encode_85` does: four bytes at a time,
/// big-endian, into five characters, zero-padding a short final group.
fn encode_base85(data: &[u8], out: &mut Vec<u8>) {
    for chunk in data.chunks(4) {
        let mut acc: u32 = 0;
        for (i, byte) in chunk.iter().enumerate() {
            acc |= u32::from(*byte) << (24 - 8 * i);
        }
        let mut digits = [0u8; 5];
        for slot in digits.iter_mut().rev() {
            *slot = BASE85[(acc % 85) as usize];
            acc /= 85;
        }
        out.extend_from_slice(&digits);
    }
}

/// One `literal <size>` body: the deflated bytes in git's line format —
/// a length letter (`A`–`Z` for 1–26 bytes, `a`–`z` for 27–52) then base85
/// of up to 52 deflated bytes — terminated by a blank line.
///
/// `size` is the *inflated* length, which is what `git apply` allocates
/// from; the lines carry the deflated stream.
fn append_binary_body(out: &mut Vec<u8>, content: &[u8]) {
    use flate2::{Compression, write::ZlibEncoder};
    use std::io::Write as _;
    let mut encoder = ZlibEncoder::new(Vec::new(), Compression::fast());
    // Writing to a Vec cannot fail, and neither can finishing it.
    let deflated = encoder
        .write_all(content)
        .and_then(|()| encoder.finish())
        .unwrap_or_default();
    out.extend_from_slice(format!("literal {}\n", content.len()).as_bytes());
    for chunk in deflated.chunks(52) {
        let n = chunk.len() as u8;
        out.push(if n <= 26 { b'A' + n - 1 } else { b'a' + n - 27 });
        encode_base85(chunk, out);
        out.push(b'\n');
    }
    out.push(b'\n');
}

/// git's `GIT binary patch` block: the forward body, then the reverse one,
/// exactly as `emit_binary_diff` writes them — the second is what
/// `git apply -R` replays, and a block with only the first is not the
/// format.
///
/// Only literals are emitted, never deltas. A delta is smaller for a small
/// edit to a large file, and `git apply` reads both; producing one means
/// carrying git's delta encoder, which buys bytes in the semantic model and nothing
/// in correctness.
fn append_binary_patch(out: &mut Vec<u8>, old_bytes: &[u8], new_bytes: &[u8]) {
    out.extend_from_slice(b"GIT binary patch\n");
    append_binary_body(out, new_bytes);
    append_binary_body(out, old_bytes);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn patch_line_counts_match_the_alignment_tokenizer() {
        for bytes in [b"".as_slice(), b"\n", b"\n\n", b"x", b"a\r\nb\r", b"a\nb\n"] {
            assert_eq!(
                line_count(bytes),
                imara_diff::sources::byte_lines(bytes).count()
            );
        }
    }

    #[test]
    fn rename_scoring_checks_cancellation_while_hashing_and_comparing_lines() {
        let cancel = Cancel::default();
        let signature = LineSig::of(b"line\n".to_vec(), &cancel).unwrap();
        cancel.cancel();
        assert!(matches!(
            LineSig::of(b"line\n".to_vec(), &cancel),
            Err(GIT_STATUS_CANCELLED)
        ));
        assert_eq!(
            signature.similarity(&signature, &cancel),
            Err(GIT_STATUS_CANCELLED)
        );
    }

    #[test]
    fn patch_cache_charges_pending_paths_and_the_full_change_allocation() {
        let mut changes = Vec::with_capacity(16);
        for path in [b"first".to_vec(), b"second".to_vec(), b"third".to_vec()] {
            changes.push(Change::new(path, b'D', None, None));
        }
        let storage = changes.capacity() * size_of::<Change>();
        let mut source = PatchSource::new(None, changes, 1);
        assert_eq!(
            source.changes_bytes,
            storage + b"second".len() + b"third".len()
        );
        source.advance();
        assert_eq!(source.changes_bytes, storage + b"third".len());
    }

    #[test]
    fn dense_patch_retains_only_the_current_alignment_window() {
        let contents = |edited| {
            (0..32_768)
                .map(|n| format!("{n} {}\n", if edited && n % 2 == 0 { 'b' } else { 'a' }))
                .collect::<String>()
                .into_bytes()
        };
        let (old, new) = (contents(false), contents(true));
        let cancel = Cancel::default();
        let mut rows = PatchRows::new(&old, &new, 3, 0);
        let mut page = PatchPage {
            records: Vec::new(),
            max_records: 2,
            remaining_bytes: 4096,
            cursor_reserve: 0,
            fragment_reserve: 0,
        };
        let progress = rows
            .append(&mut page, &old, &new, 0, PatchPosition::default(), &cancel)
            .unwrap();
        assert!(matches!(
            progress,
            ControlFlow::Break(PatchPosition { rows: 2, .. })
        ));
        let retained = rows.alignment_bytes();
        assert!(rows.alignment.lines.0 < rows.alignment.lengths.0);
        assert!(retained < 256 * 1024, "retained {retained} bytes");
    }

    #[test]
    fn line_alignment_checks_cancellation_between_windows() {
        let old = b"old\n".repeat(20_000);
        let new = b"new\n".repeat(20_000);
        let mut polls = 0;
        let result = LineAlignment::new(&old, &new, 0).next(&old, &new, || {
            polls += 1;
            polls == 2
        });
        assert_eq!(result, Err(GIT_STATUS_CANCELLED));
        assert_eq!(polls, 2);
    }
}
