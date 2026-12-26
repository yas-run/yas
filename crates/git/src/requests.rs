//! Stateless request handlers: log, tree, blob, merge-base (docs/git.md).
//! Each takes a semantic request, does bounded work against a thread-local
//! repository, and returns an owned semantic response.

use crate::model::{
    BlobResponse, CommitsResponse, GIT_BLOB_WHOLE, GIT_COMMIT_LOSSY_ENCODING, GIT_COMMITS_MORE,
    GIT_LOG_FIRST_PARENT, GIT_LOG_FOLLOW, GIT_LOG_FULL_MESSAGE, GIT_LOG_PATH_OIDS, GIT_LOG_TOPO,
    GIT_OID_NONE, GIT_OTYPE_BLOB, GIT_OTYPE_COMMIT, GIT_OTYPE_TREE, GIT_STATUS_BUDGET,
    GIT_STATUS_CANCELLED, GIT_STATUS_INVALID, GIT_STATUS_NOT_FOUND, GIT_STATUS_OK,
    GIT_STATUS_OTHER, GIT_STATUS_TOO_LARGE, GIT_STATUS_WRONG_TYPE, GIT_TREE_TRUNCATED,
    GitBlobRequest, GitLogRequest, GitOid, GitTreeRecord, GitTreeRequest, MAX_ENGINE_BYTES,
    OwnedGitCommitRecord, OwnedGitTreeRecord, ResolveResponse, Response, base_response,
    blob_response, push_git_tree_record, resolve_response, tree_response,
};

use crate::{Budgets, Cancel, RepoHandle, commit_text, is_zero_oid, oid_bytes, oid_from_engine};

/// Keep the last complete path whose cursor fits. A final page needs no
/// cursor, and an unmerged INDEX path can have up to three stage records.
pub(crate) struct ListingPage {
    limits: crate::native::ListingLimits,
    max_bytes: usize,
    count: usize,
    bytes: usize,
    last: Vec<u8>,
    boundary: Option<(usize, Vec<u8>)>,
}

impl ListingPage {
    pub(crate) fn new(mut limits: crate::native::ListingLimits, budgets: &Budgets) -> Self {
        limits.max_records = limits.max_records.min(budgets.entries_max);
        let delivery = limits.delivery;
        Self {
            limits,
            max_bytes: budgets
                .bytes_max
                .min(delivery.inline_bytes.max(delivery.transfer_bytes)),
            count: 0,
            bytes: 0,
            last: Vec::new(),
            boundary: None,
        }
    }

    pub(crate) fn accept(&mut self, path: &[u8], record_bytes: usize) -> bool {
        if self.count > 0 && self.last != path {
            let cursor = 8 + crate::model::patch_path_size(&self.last);
            if self.limits.fits_with_cursor(self.bytes, cursor) {
                let (end, name) = self.boundary.get_or_insert_with(Default::default);
                *end = self.count;
                std::mem::swap(name, &mut self.last);
            }
        }
        if self.count >= self.limits.max_records
            || self.bytes + record_bytes > self.max_bytes
            || !(self.limits.can_encode_path)(path)
        {
            return false;
        }
        self.count += 1;
        self.bytes += record_bytes;
        self.last.clear();
        self.last.extend_from_slice(path);
        true
    }

    pub(crate) fn truncate<T>(self, records: &mut Vec<T>) -> Option<String> {
        let (end, path) = self.boundary?;
        records.truncate(end);
        Some(crate::escape_bstr(&path))
    }
}

impl RepoHandle {
    /// `GIT_LOG`: commits in `hides..tips`, paginated via a frontier.
    /// A caller that can retain it may supply a compact cursor size.
    pub(crate) fn log(
        &self,
        req: &GitLogRequest<'_>,
        follow_path: Option<&str>,
        limits: crate::native::LogLimits,
        cancel: &Cancel,
    ) -> CommitsResponse {
        let repo = self.local();
        let empty = |status| CommitsResponse {
            status,
            flags: 0,
            compact_cursor: false,
            frontier: Vec::new(),
            follow_path: None,
            records: Vec::new(),
        };

        // Reject undefined flag bits (docs/git.md: INVALID on unknown flags).
        const KNOWN_LOG_FLAGS: u8 = GIT_LOG_FIRST_PARENT
            | GIT_LOG_TOPO
            | GIT_LOG_FULL_MESSAGE
            | GIT_LOG_FOLLOW
            | GIT_LOG_PATH_OIDS;
        if req.flags & !KNOWN_LOG_FLAGS != 0 {
            return empty(GIT_STATUS_INVALID);
        }

        let mut tips: Vec<gix::ObjectId> = Vec::new();
        if req.tips.is_empty() {
            match repo.head_id() {
                Ok(id) => tips.push(id.detach()),
                // Unborn branch: an empty log, not an error.
                Err(_) => return empty(GIT_STATUS_OK),
            }
        } else {
            for oid in &req.tips {
                tips.push(oid_from_engine(&repo, oid));
            }
        }
        let hides: Vec<gix::ObjectId> = req
            .hides
            .iter()
            .map(|oid| oid_from_engine(&repo, oid))
            .collect();
        let limit = if req.limit == 0 {
            self.budgets.log_default
        } else {
            (req.limit as usize).min(self.budgets.log_max)
        };
        let path_filter = if req.path.is_empty() {
            None
        } else {
            match crate::decode_path_bytes(req.path) {
                Some(bytes) => Some(bytes),
                None => return empty(GIT_STATUS_INVALID),
            }
        };
        let historical_path = match follow_path {
            None => None,
            Some(path) if req.flags & GIT_LOG_FOLLOW != 0 && !path.is_empty() => {
                let Some(bytes) = crate::decode_path_bytes(path) else {
                    return empty(GIT_STATUS_INVALID);
                };
                Some(bytes)
            }
            Some(_) => return empty(GIT_STATUS_INVALID),
        };
        walk_log(
            &repo,
            tips,
            hides,
            req.flags,
            limit.min(limits.listing.max_records),
            path_filter,
            historical_path,
            limits,
            &self.budgets,
            cancel,
        )
        .unwrap_or_else(empty)
    }

    /// `GIT_TREE`: one level of a tree, oid peeled and `path` descended.
    pub(crate) fn tree(
        &self,
        req: &GitTreeRequest<'_>,
        limits: crate::native::ListingLimits,
        cancel: &Cancel,
    ) -> Response<Vec<OwnedGitTreeRecord>> {
        let nonce = req.nonce;
        let repo = self.local();
        let fail = |status: u8| tree_response(nonce, status, 0, &[]);
        if req.flags != 0 {
            return fail(GIT_STATUS_INVALID);
        }
        let tree = match resolve_tree(&repo, &req.oid, req.path, cancel) {
            Ok(tree) => tree,
            Err(status) => return fail(status),
        };
        // Resuming a truncated listing: tree entries are already in git's
        // own order, which the cursor makes normative.
        let after = match crate::decode_path_bytes(req.after) {
            Some(bytes) => bytes,
            None => return fail(GIT_STATUS_INVALID),
        };
        let mut records = Vec::new();
        let mut flags = 0u8;
        let mut page = ListingPage::new(limits, &self.budgets);
        let oid_len = 4 + repo.object_hash().len_in_bytes();
        let mut resumed = after.is_empty();
        for entry in tree.iter() {
            if cancel.is_cancelled() {
                return fail(GIT_STATUS_CANCELLED);
            }
            let Ok(entry) = entry else {
                return fail(GIT_STATUS_OTHER);
            };
            let filename = entry.filename();
            let mode = entry.mode();
            // Git sorts directories with an implicit slash (lib.rs before
            // lib/). Resume after the exact name in this immutable tree so
            // the cursor never needs an empty trailing path component.
            if !resumed {
                resumed = filename == after.as_slice();
                continue;
            }
            // Typed header, kind/reserved, mode, name length and object ID.
            if !page.accept(filename, 18 + filename.len() + oid_len) {
                let Some(after) = page.truncate(&mut records) else {
                    return fail(GIT_STATUS_TOO_LARGE);
                };
                flags |= GIT_TREE_TRUNCATED;
                push_git_tree_record(
                    &mut records,
                    &GitTreeRecord::Cursor {
                        after: &after,
                        pos: 0,
                    },
                );
                break;
            }
            let name = crate::escape_bstr(filename);
            push_git_tree_record(
                &mut records,
                &GitTreeRecord::Entry {
                    otype: otype_of_mode(mode.value() as u32),
                    mode: mode.value() as u32,
                    oid: oid_bytes(entry.oid()),
                    name: &name,
                },
            );
        }
        if !resumed {
            return fail(GIT_STATUS_INVALID);
        }
        tree_response(nonce, GIT_STATUS_OK, flags, &records)
    }

    /// `GIT_BLOB`: object bytes from `offset`, size-capped, cache-forever.
    ///
    /// A window is the default: a viewer that would happily render the head
    /// of a 20 MiB generated file gets it, where the whole-object-only read
    /// gave it nothing at all. `WHOLE` asks for the old behavior — the
    /// entire object or `TOO_LARGE` — for a caller that must hash or parse
    /// the file and gains nothing from a prefix.
    pub(crate) fn blob(&self, req: &GitBlobRequest<'_>) -> BlobResponse {
        let nonce = req.nonce;
        let (oid, path, max_len) = (&req.oid, req.path, req.max_len);
        let repo = self.local();
        let fail = |status: u8, size: u64| blob_response(nonce, status, size, &[]);
        if req.flags & !GIT_BLOB_WHOLE != 0 {
            return fail(GIT_STATUS_INVALID, 0);
        }
        let blob_id = if path.is_empty() {
            oid_from_engine(&repo, oid)
        } else {
            match resolve_tree_entry(&repo, oid, path, None) {
                Ok((mode, id)) if mode.is_blob_or_symlink() => id,
                Ok(_) => return fail(GIT_STATUS_WRONG_TYPE, 0),
                Err(status) => return fail(status, 0),
            }
        };
        // Header before object: TOO_LARGE must report the true size
        // (docs/git.md) without ever materializing an over-cap blob.
        let header = match repo.find_header(blob_id) {
            Ok(header) => header,
            Err(_) => return fail(GIT_STATUS_NOT_FOUND, 0),
        };
        if header.kind() != gix::object::Kind::Blob {
            return fail(GIT_STATUS_WRONG_TYPE, 0);
        }
        let size = header.size();
        let cap = if max_len == 0 {
            self.budgets.blob_max
        } else {
            u64::from(max_len).min(self.budgets.blob_max)
        }
        .min(MAX_ENGINE_BYTES as u64);
        // `size` is always the true object size, so a client always knows
        // how much of the object it is holding.
        if req.offset > size {
            return fail(GIT_STATUS_INVALID, size);
        }
        // Without WHOLE there is no refusal: the client gets what fits from
        // `offset` and walks, comparing `offset + data.len()` against `size`
        // to know when it is done.
        if req.flags & GIT_BLOB_WHOLE != 0 && size > cap {
            return fail(GIT_STATUS_TOO_LARGE, size);
        }
        match repo.find_object(blob_id) {
            Ok(obj) => {
                let start = req.offset as usize;
                let end = start.saturating_add(cap as usize).min(obj.data.len());
                let window = obj.data.get(start..end).unwrap_or(&[]);
                blob_response(nonce, GIT_STATUS_OK, size, window)
            }
            Err(_) => fail(GIT_STATUS_NOT_FOUND, 0),
        }
    }

    /// `GIT_BASE`: merge base of two or more commits, best-first.
    pub(crate) fn base(
        &self,
        nonce: u16,
        oids: &[GitOid],
        cancel: &Cancel,
    ) -> Response<Vec<GitOid>> {
        let repo = self.local();
        let fail = |status: u8| base_response(nonce, status, &[]);
        if oids.len() < 2 {
            return fail(GIT_STATUS_INVALID);
        }
        let ids: Vec<gix::ObjectId> = oids.iter().map(|o| oid_from_engine(&repo, o)).collect();
        for id in &ids {
            match repo.find_header(*id) {
                Ok(header) if header.kind() == gix::object::Kind::Commit => {}
                Ok(_) => return fail(GIT_STATUS_WRONG_TYPE),
                Err(_) => return fail(GIT_STATUS_NOT_FOUND),
            }
        }
        // Octopus: fold pairwise. Disjoint histories yield an empty list.
        let mut base = ids[0];
        for id in &ids[1..] {
            match bounded_merge_base(
                &repo,
                &self.merge_memo,
                base,
                *id,
                self.budgets.walk_max,
                cancel,
            ) {
                Ok(Some(found)) => base = found,
                Ok(None) => return base_response(nonce, GIT_STATUS_OK, &[]),
                Err(status) => return fail(status),
            }
        }
        base_response(nonce, GIT_STATUS_OK, &[oid_bytes(base.as_ref())])
    }
}

/// Resolve a revision spec to `(tips, hides)` commit oids, ready for a log
/// walk. Handles a single rev, `A..B` (range), `A...B` (symmetric via
/// merge-base), and the parent forms. Each endpoint is peeled to a commit.
/// Resolve a whitespace-separated list of revision specs, merging tips
/// and hides across tokens — `base..a b ^c` composes exactly like the
/// git CLI's rev-list arguments, so one spec string can log from a base
/// to multiple heads. Each token keeps every gix spec form.
pub(crate) fn resolve_spec(
    repo: &gix::Repository,
    memo: &MergeMemo,
    spec: &str,
    budget: usize,
    cancel: &Cancel,
) -> Result<(Vec<gix::ObjectId>, Vec<gix::ObjectId>), u8> {
    let mut tokens = spec.split_whitespace();
    let first = tokens.next().unwrap_or(spec);
    let (mut tips, mut hides) = resolve_one(repo, memo, first, budget, cancel)?;
    for token in tokens {
        let (t, h) = resolve_one(repo, memo, token, budget, cancel)?;
        tips.extend(t);
        hides.extend(h);
    }
    tips.dedup();
    hides.dedup();
    Ok((tips, hides))
}

fn resolve_one(
    repo: &gix::Repository,
    memo: &MergeMemo,
    spec: &str,
    budget: usize,
    cancel: &Cancel,
) -> Result<(Vec<gix::ObjectId>, Vec<gix::ObjectId>), u8> {
    use gix::revision::plumbing::Spec;
    let shallow = repo.shallow_commits().map_err(|_| GIT_STATUS_OTHER)?;
    let spec = match &shallow {
        Some(shallow) => std::borrow::Cow::Owned(shallow_navigation(repo, shallow, spec)?),
        None => std::borrow::Cow::Borrowed(spec),
    };
    let parsed = repo
        .rev_parse(spec.as_ref())
        .map_err(|_| GIT_STATUS_NOT_FOUND)?
        .detach();
    // Peel an object to a commit; non-committish specs are WRONG_TYPE.
    let commit = |id: gix::ObjectId| -> Result<gix::ObjectId, u8> {
        repo.find_object(id)
            .map_err(|_| GIT_STATUS_NOT_FOUND)?
            .peel_to_kind(gix::object::Kind::Commit)
            .map(|o| o.id)
            .map_err(|_| GIT_STATUS_WRONG_TYPE)
    };
    // Commit oids of an object's parents (for the `^@` / `^!` forms).
    let parents = |id: gix::ObjectId| -> Result<Vec<gix::ObjectId>, u8> {
        let c = commit(id)?;
        if is_shallow(shallow.as_ref(), &c) {
            return Ok(Vec::new());
        }
        Ok(repo
            .find_commit(c)
            .map_err(|_| GIT_STATUS_NOT_FOUND)?
            .parent_ids()
            .map(|p| p.detach())
            .collect())
    };
    match parsed {
        Spec::Include(a) => Ok((vec![commit(a)?], vec![])),
        Spec::Exclude(a) => Ok((vec![], vec![commit(a)?])),
        Spec::Range { from, to } => Ok((vec![commit(to)?], vec![commit(from)?])),
        Spec::Merge { theirs, ours } => {
            let (t, o) = (commit(theirs)?, commit(ours)?);
            // `A...B` hides ALL merge bases, so its symmetric difference is
            // right even in criss-cross histories with more than one base.
            let bases = bounded_merge_bases(repo, memo, t, o, budget, cancel)?;
            Ok((vec![t, o], bases))
        }
        Spec::IncludeOnlyParents(a) => Ok((parents(a)?, vec![])),
        // `a^!` is `a` with all its parents hidden — reachable set {a}.
        Spec::ExcludeParents(a) => Ok((vec![commit(a)?], parents(a)?)),
    }
}

impl RepoHandle {
    /// `GIT_RESOLVE`: turn a revision spec into log tips/hides.
    pub(crate) fn resolve(&self, nonce: u16, spec: &str, cancel: &Cancel) -> ResolveResponse {
        let repo = self.local();
        match resolve_spec(&repo, &self.merge_memo, spec, self.budgets.walk_max, cancel) {
            Ok((tips, hides)) => {
                let tips: Vec<GitOid> = tips.iter().map(|o| oid_bytes(o.as_ref())).collect();
                let hides: Vec<GitOid> = hides.iter().map(|o| oid_bytes(o.as_ref())).collect();
                resolve_response(nonce, GIT_STATUS_OK, &tips, &hides)
            }
            Err(status) => resolve_response(nonce, status, &[], &[]),
        }
    }
}

/// Merge bases memoized by oid pair (docs/design/git.md): the state
/// engine re-resolves `A...B` specs on every ref settle and diff/patch
/// resolve MERGE_BASE endpoints per request, all against immutable
/// history, so a pair's answer never changes. Bounded: a full map resets
/// rather than grows — recomputation is cheap with the early-terminating
/// walk below.
#[derive(Default)]
pub(crate) struct MergeMemo(
    std::sync::Mutex<std::collections::HashMap<(gix::ObjectId, gix::ObjectId), Vec<gix::ObjectId>>>,
);

impl MergeMemo {
    const CAP: usize = 1024;

    fn get(&self, key: &(gix::ObjectId, gix::ObjectId)) -> Option<Vec<gix::ObjectId>> {
        self.0.lock().unwrap().get(key).cloned()
    }

    fn put(&self, key: (gix::ObjectId, gix::ObjectId), bases: Vec<gix::ObjectId>) {
        let mut map = self.0.lock().unwrap();
        if map.len() >= Self::CAP {
            map.clear();
        }
        map.insert(key, bases);
    }
}

// Ancestry paint flags for the interleaved merge-base walk (the shape of
// git's own paint_down_to_common): which seed reaches a commit, whether
// the region below a found base is settled, and whether the commit was
// already reported.
const BASE_P1: u8 = 1;
const BASE_P2: u8 = 2;
const BASE_STALE: u8 = 4;
const BASE_RESULT: u8 = 8;

/// `spec` with each range endpoint of the form `<rev>` followed only by `^n` /
/// `~n` steps replaced by the commit those steps reach. gix walks the parents
/// a commit object names, so in a shallow repository it steps past a
/// boundary that git stops at; here a step off a boundary commit is
/// NOT_FOUND, as `git rev-parse` reports it. Other forms pass through.
fn shallow_navigation(
    repo: &gix::Repository,
    shallow: &gix::shallow::Commits,
    spec: &str,
) -> Result<String, u8> {
    let (negated, rest) = match spec.strip_prefix('^') {
        Some(rest) => ("^", rest),
        None => ("", spec),
    };
    let (left, separator, right) = match rest.find("..") {
        Some(at) => {
            let separator = if rest[at..].starts_with("...") {
                "..."
            } else {
                ".."
            };
            (&rest[..at], separator, &rest[at + separator.len()..])
        }
        None => (rest, "", ""),
    };
    let mut out = String::from(negated);
    for (index, endpoint) in [left, right].into_iter().enumerate() {
        if index == 1 {
            if separator.is_empty() {
                break;
            }
            out.push_str(separator);
        }
        out.push_str(&navigate_endpoint(repo, shallow, endpoint)?);
    }
    Ok(out)
}

fn navigate_endpoint(
    repo: &gix::Repository,
    shallow: &gix::shallow::Commits,
    endpoint: &str,
) -> Result<String, u8> {
    let steps_start = endpoint
        .char_indices()
        .rev()
        .take_while(|(_, c)| c.is_ascii_digit() || *c == '^' || *c == '~')
        .last()
        .map_or(endpoint.len(), |(at, _)| at);
    // The run must open with a step: in `abc123` the digits are the name.
    let steps_start = endpoint[steps_start..]
        .find(['^', '~'])
        .map_or(endpoint.len(), |at| steps_start + at);
    let (base, steps) = endpoint.split_at(steps_start);
    if steps.is_empty() || base.is_empty() {
        return Ok(endpoint.to_owned());
    }
    let mut id = repo
        .rev_parse_single(base)
        .map_err(|_| GIT_STATUS_NOT_FOUND)?
        .object()
        .map_err(|_| GIT_STATUS_NOT_FOUND)?
        .peel_to_kind(gix::object::Kind::Commit)
        .map_err(|_| GIT_STATUS_WRONG_TYPE)?
        .id;
    let mut rest = steps;
    while let Some(kind) = rest.chars().next() {
        let digits = rest[1..].len()
            - rest[1..]
                .trim_start_matches(|c: char| c.is_ascii_digit())
                .len();
        let count = match &rest[1..1 + digits] {
            "" => 1,
            n => n.parse::<usize>().map_err(|_| GIT_STATUS_INVALID)?,
        };
        rest = &rest[1 + digits..];
        let parent = |id: gix::ObjectId, nth: usize| -> Result<gix::ObjectId, u8> {
            if is_shallow(Some(shallow), &id) {
                return Err(GIT_STATUS_NOT_FOUND);
            }
            let commit = repo.find_commit(id).map_err(|_| GIT_STATUS_NOT_FOUND)?;
            commit
                .parent_ids()
                .nth(nth)
                .map(|parent| parent.detach())
                .ok_or(GIT_STATUS_NOT_FOUND)
        };
        match (kind, count) {
            ('^', 0) => {}
            ('^', n) => id = parent(id, n - 1)?,
            (_, n) => {
                for _ in 0..n {
                    id = parent(id, 0)?;
                }
            }
        }
    }
    Ok(id.to_hex().to_string())
}

/// Whether `id` is a shallow boundary commit. Git treats one as a root,
/// whatever parents its object names: they are not part of the history this
/// repository has, and usually not in it at all.
fn is_shallow(shallow: Option<&gix::shallow::Commits>, id: &gix::ObjectId) -> bool {
    shallow.is_some_and(|commits| commits.binary_search(id).is_ok())
}

/// The `(commit time, parents)` of a commit, memoized — the paint walk
/// touches a commit once for its time and once for its parents.
fn commit_info(
    repo: &gix::Repository,
    shallow: Option<&gix::shallow::Commits>,
    cache: &mut std::collections::HashMap<gix::ObjectId, (i64, Vec<gix::ObjectId>)>,
    id: gix::ObjectId,
) -> Result<(i64, Vec<gix::ObjectId>), u8> {
    if let Some(found) = cache.get(&id) {
        return Ok(found.clone());
    }
    let commit = repo.find_commit(id).map_err(|_| GIT_STATUS_OTHER)?;
    let time = commit.time().map(|t| t.seconds).unwrap_or(0);
    let parents: Vec<gix::ObjectId> = if is_shallow(shallow, &id) {
        Vec::new()
    } else {
        commit.parent_ids().map(|p| p.detach()).collect()
    };
    cache.insert(id, (time, parents.clone()));
    Ok((time, parents))
}

/// Candidate merge bases of `a` and `b`: an interleaved newest-first walk
/// from both seeds that stops once every queued commit sits below a found
/// base — neither side's full ancestry is ever materialized. Results come
/// newest-first and may still contain redundant entries (an ancestor of
/// another candidate) in criss-cross histories; callers reduce them.
/// Capped at `budget` visited commits and cancellable (docs/git.md walk
/// budget); like git itself, ordering leans on commit times, so extreme
/// clock skew can degrade the answer, never the bounds.
fn paint_bases(
    repo: &gix::Repository,
    a: gix::ObjectId,
    b: gix::ObjectId,
    budget: usize,
    cancel: &Cancel,
) -> Result<Vec<gix::ObjectId>, u8> {
    if a == b {
        return Ok(vec![a]);
    }
    let mut info: std::collections::HashMap<gix::ObjectId, (i64, Vec<gix::ObjectId>)> =
        Default::default();
    let mut flags: std::collections::HashMap<gix::ObjectId, u8> = Default::default();
    let mut heap: std::collections::BinaryHeap<(i64, gix::ObjectId)> = Default::default();
    // Heap entries whose commit is not (yet) STALE, per oid and in total:
    // the loop runs while any such entry remains — git's
    // queue_has_nonstale, tracked incrementally instead of by scanning.
    let mut counted: std::collections::HashMap<gix::ObjectId, usize> = Default::default();
    let mut live = 0usize;
    let mut results: Vec<gix::ObjectId> = Vec::new();
    let shallow = repo.shallow_commits().map_err(|_| GIT_STATUS_OTHER)?;
    let shallow = shallow.as_ref();

    for (id, flag) in [(a, BASE_P1), (b, BASE_P2)] {
        let (time, _) = commit_info(repo, shallow, &mut info, id)?;
        flags.insert(id, flag);
        heap.push((time, id));
        *counted.entry(id).or_default() += 1;
        live += 1;
    }
    let mut visited = 0usize;
    while live > 0 {
        let Some((_, id)) = heap.pop() else { break };
        if cancel.is_cancelled() {
            return Err(GIT_STATUS_CANCELLED);
        }
        visited += 1;
        if visited > budget {
            return Err(GIT_STATUS_BUDGET);
        }
        if let Some(n) = counted.get_mut(&id) {
            *n -= 1;
            live -= 1;
            if *n == 0 {
                counted.remove(&id);
            }
        }
        let f = flags.get(&id).copied().unwrap_or(0);
        let mut pass = f & (BASE_P1 | BASE_P2 | BASE_STALE);
        if pass == (BASE_P1 | BASE_P2) {
            if f & BASE_RESULT == 0 {
                flags.insert(id, f | BASE_RESULT);
                results.push(id);
            }
            pass |= BASE_STALE;
        }
        let (_, parents) = commit_info(repo, shallow, &mut info, id)?;
        for parent in parents {
            let entry = flags.entry(parent).or_insert(0);
            if *entry & pass == pass {
                continue; // nothing new to propagate
            }
            let was_stale = *entry & BASE_STALE != 0;
            *entry |= pass;
            let now_stale = *entry & BASE_STALE != 0;
            if now_stale && !was_stale {
                live -= counted.remove(&parent).unwrap_or(0);
            }
            let (time, _) = commit_info(repo, shallow, &mut info, parent)?;
            heap.push((time, parent));
            if !now_stale {
                *counted.entry(parent).or_default() += 1;
                live += 1;
            }
        }
    }
    Ok(results)
}

/// Reduce paint candidates to the maximal ones: a candidate that is an
/// ancestor of another candidate is redundant. `paint_bases(x, y)` equals
/// exactly `[x]` iff `x` is an ancestor of `y` — the P1 seed reports
/// itself once reached from `y` and everything below it is painted STALE
/// — so the ancestry test reuses the same bounded walk.
fn reduce_bases(
    repo: &gix::Repository,
    candidates: Vec<gix::ObjectId>,
    budget: usize,
    cancel: &Cancel,
) -> Result<Vec<gix::ObjectId>, u8> {
    if candidates.len() <= 1 {
        return Ok(candidates);
    }
    let mut redundant = vec![false; candidates.len()];
    for i in 0..candidates.len() {
        for j in 0..candidates.len() {
            if i == j || redundant[i] {
                continue;
            }
            if paint_bases(repo, candidates[i], candidates[j], budget, cancel)? == [candidates[i]] {
                redundant[i] = true;
            }
        }
    }
    Ok(candidates
        .into_iter()
        .zip(redundant)
        .filter_map(|(id, dead)| (!dead).then_some(id))
        .collect())
}

/// Best merge base of `a` and `b` — the newest maximal common ancestor —
/// memoized, bounded, and cancellable (docs/git.md walk budget).
pub(crate) fn bounded_merge_base(
    repo: &gix::Repository,
    memo: &MergeMemo,
    a: gix::ObjectId,
    b: gix::ObjectId,
    budget: usize,
    cancel: &Cancel,
) -> Result<Option<gix::ObjectId>, u8> {
    Ok(bounded_merge_bases(repo, memo, a, b, budget, cancel)?
        .first()
        .copied())
}

/// All merge bases of `a` and `b` — the maximal common ancestors, best
/// (newest) first — memoized by oid pair. Backs `A...B`: hiding the full
/// set makes the symmetric difference match git when two branches share
/// more than one merge base (criss-cross merges).
pub(crate) fn bounded_merge_bases(
    repo: &gix::Repository,
    memo: &MergeMemo,
    a: gix::ObjectId,
    b: gix::ObjectId,
    budget: usize,
    cancel: &Cancel,
) -> Result<Vec<gix::ObjectId>, u8> {
    let key = if a <= b { (a, b) } else { (b, a) };
    // Deepening moves a shallow boundary under the same oids, so an answer
    // it cut short is not one to keep.
    let memoize = !repo.is_shallow();
    if memoize && let Some(bases) = memo.get(&key) {
        return Ok(bases);
    }
    let candidates = paint_bases(repo, a, b, budget, cancel)?;
    let bases = reduce_bases(repo, candidates, budget, cancel)?;
    if memoize {
        memo.put(key, bases.clone());
    }
    Ok(bases)
}

fn log_graph(repo: &gix::Repository) -> Option<gix::commitgraph::Graph> {
    // The graph describes the original objects. Replacement commits can
    // have different parents, trees and dates under the same object ID.
    if repo.objects.store_ref().replacements().next().is_some() {
        return None;
    }
    repo.commit_graph_if_enabled().ok().flatten()
}

/// Exclude the complete ancestry of each negative tip. A date-ordered
/// paint can stop too early when a merge reaches an excluded ancestor by
/// another path and that ancestor is newer than its child.
///
/// Walk both sides together to avoid scanning old shared history. Before
/// reaching any root, a single unexpanded commit is a common ancestor of
/// every tip: every parent chain in the explored DAG must end there. Its
/// ancestors cannot occur above it, so stop at that boundary. Keep passing
/// exclusions through already expanded commits until the hidden queue drains.
pub(crate) fn log_exclusions(
    repo: &gix::Repository,
    shallow: Option<&gix::shallow::Commits>,
    tips: &[gix::ObjectId],
    hides: Vec<gix::ObjectId>,
    budget: usize,
    cancel: &Cancel,
) -> Result<std::collections::HashSet<gix::ObjectId>, u8> {
    use std::cmp::Reverse;
    use std::collections::HashSet;

    let mut hidden: HashSet<_> = hides.iter().copied().collect();
    if hidden.is_empty() {
        return Ok(hidden);
    }
    let mut visible_tips: HashSet<_> = tips
        .iter()
        .copied()
        .filter(|id| !hidden.contains(id))
        .collect();
    if visible_tips.is_empty() {
        return Ok(hidden);
    }
    if cancel.is_cancelled() {
        return Err(GIT_STATUS_CANCELLED);
    }
    if budget == 0 {
        return Err(GIT_STATUS_BUDGET);
    }
    // For M^!, no parent can reach M, even when the parents' histories
    // never meet. Extra exclusions could reach M, so require an exact set.
    if visible_tips.len() == 1 {
        let tip = *visible_tips.iter().next().unwrap();
        let commit = repo.find_commit(tip).map_err(|_| GIT_STATUS_OTHER)?;
        let mut remaining = hidden.clone();
        if commit
            .parent_ids()
            .all(|parent| remaining.remove(&parent.detach()))
            && remaining.is_empty()
        {
            return Ok(hidden);
        }
    }

    // Expand newer commits first: alternating sides spends half the budget
    // walking *past* the base of a linear range. Generation and date affect
    // scheduling only. Equal priorities preserve discovery order.
    let graph = log_graph(repo);
    let mut order = 0usize;
    let mut priority = |id: gix::ObjectId| {
        if cancel.is_cancelled() {
            return Err(GIT_STATUS_CANCELLED);
        }
        order += 1;
        if let Some(node) = graph.as_ref().and_then(|graph| graph.commit_by_id(id)) {
            return Ok((
                node.generation(),
                node.committer_timestamp() as i64,
                Reverse(order),
            ));
        }
        let commit = repo.find_commit(id).map_err(|_| GIT_STATUS_OTHER)?;
        let time = commit.time().map(|t| t.seconds).unwrap_or_default();
        Ok((u32::MAX, time, Reverse(order)))
    };
    let mut seen = HashSet::new();
    let mut queue = gix::revwalk::PriorityQueue::new();
    for &id in tips.iter().chain(&hides) {
        if seen.insert(id) {
            queue.insert(priority(id)?, (id, hidden.contains(&id)));
        }
    }
    // Each id enters the queue once on discovery and at most once more
    // when an exclusion catches up with the visible walk.
    let mut pending = seen.clone();
    let mut hidden_left = hidden.len();
    let mut reached_root = false;
    let mut visited = 0;
    let max_seen = seen.len().saturating_add(budget);
    while let Some((id, exclude)) = queue.pop_value() {
        if hidden_left == 0 {
            break;
        }
        if cancel.is_cancelled() {
            return Err(GIT_STATUS_CANCELLED);
        }
        if exclude {
            hidden_left -= 1;
        } else if hidden.contains(&id) {
            continue;
        }
        if !reached_root && pending.len() == 1 && pending.contains(&id) {
            continue;
        }
        if pending.remove(&id) {
            if visited >= budget {
                return Err(GIT_STATUS_BUDGET);
            }
            visited += 1;
        }
        if is_shallow(shallow, &id) {
            reached_root = true;
            continue;
        }
        let commit = repo.find_commit(id).map_err(|_| GIT_STATUS_OTHER)?;
        let mut parents = commit.parent_ids().peekable();
        reached_root |= parents.peek().is_none();
        for parent in parents {
            let parent = parent.detach();
            let fresh = seen.insert(parent);
            if fresh {
                if seen.len() > max_seen {
                    return Err(GIT_STATUS_BUDGET);
                }
                pending.insert(parent);
            }
            if exclude && hidden.insert(parent) {
                if visible_tips.remove(&parent) && visible_tips.is_empty() {
                    return Ok(hidden);
                }
                hidden_left += 1;
                queue.insert(priority(parent)?, (parent, true));
            } else if fresh {
                queue.insert(priority(parent)?, (parent, false));
            }
        }
    }
    Ok(hidden)
}

/// Walk `hides..tips` into a page and its continuation — the core
/// shared by the stateless `GIT_LOG` and the watched `GIT_LOG_PAGE`. Tips
/// and hides are already resolved to (unvalidated) oids; `limit` is the
/// clamped commit cap.
#[allow(clippy::too_many_arguments)]
pub(crate) fn walk_log(
    repo: &gix::Repository,
    tips: Vec<gix::ObjectId>,
    hides: Vec<gix::ObjectId>,
    flags: u8,
    limit: usize,
    path_filter: Option<Vec<u8>>,
    mut historical_path: Option<Vec<u8>>,
    log_limits: crate::native::LogLimits,
    budgets: &Budgets,
    cancel: &Cancel,
) -> Result<CommitsResponse, u8> {
    use std::cmp::Reverse;
    use std::collections::BinaryHeap;

    let limits = log_limits.listing;
    let compact_cursor_bytes = log_limits.compact_cursor_bytes;
    for id in tips.iter().chain(hides.iter()) {
        match repo.find_header(*id) {
            Ok(header) if header.kind() == gix::object::Kind::Commit => {}
            Ok(_) => return Err(GIT_STATUS_WRONG_TYPE),
            Err(_) => return Err(GIT_STATUS_NOT_FOUND),
        }
    }

    let follow = flags & GIT_LOG_FOLLOW != 0;
    if follow && path_filter.is_none() {
        return Err(GIT_STATUS_INVALID);
    }
    // FOLLOW starts at a file. A continuation can reach a directory
    // that occupied this path before the file was created.
    if follow
        && historical_path.is_none()
        && let Some(filter) = &path_filter
    {
        for tip in &tips {
            if let Some((mode, _)) = entry_at(repo, None, *tip, filter)
                && mode & 0o170000 == 0o040000
            {
                return Err(GIT_STATUS_WRONG_TYPE);
            }
        }
    }

    let shallow = repo.shallow_commits().map_err(|_| GIT_STATUS_OTHER)?;
    let shallow = shallow.as_ref();
    let hidden = log_exclusions(repo, shallow, &tips, hides, budgets.walk_max, cancel)?;
    let parent_limit = if flags & GIT_LOG_FIRST_PARENT != 0 {
        1
    } else {
        usize::MAX
    };

    // Keep a commit and its optional PATH_OIDS record together across
    // both the page boundary and the topological reorder.
    struct Matched {
        id: gix::ObjectId,
        parents: Vec<gix::ObjectId>,
        records: Vec<OwnedGitCommitRecord>,
    }

    // Collect one page of MATCHING commits — the path filter runs during
    // collection, so a filtered page fills up to `limit` instead of
    // shipping mostly-empty pages, still capped by `walk_max` visited.
    // The frontier is the walk's pending boundary: tips and parents seen
    // that were never visited (skipped commits stay skipped — they matched
    // nothing).
    let mut visited = 0usize;
    let mut more = false;
    // A rename can introduce a name that the caller cannot put on the
    // wire. It can still keep that name behind a compact cursor. Check
    // once per name, not once per commit in a long path-filtered walk.
    let path_bytes = |path: &[u8]| {
        (limits.can_encode_path)(path).then(|| 4 + crate::model::patch_path_size(path))
    };
    let mut follow_bytes = historical_path.as_deref().map_or(Some(0), path_bytes);
    let mut page_bytes = 0usize;
    let mut page: Vec<Matched> = Vec::new();
    // Visit positions let us reconstruct an earlier frontier without
    // copying all pending tips for every commit on the page.
    let mut visit_at = std::collections::HashMap::new();
    let mut fallback = None;
    let mut compact_cursor = false;
    let max_bytes = budgets.bytes_max.min(
        limits
            .delivery
            .inline_bytes
            .max(limits.delivery.transfer_bytes),
    );
    // Git visits the newest available commit, breaking ties in discovery
    // order. Use the same positions for the queue and the cursor so that
    // restarting from a frontier preserves that order, even after a merge.
    let cache = log_graph(repo);
    let mut graph = repo.revision_graph::<()>(cache.as_ref());
    let mut seen = std::collections::HashSet::new();
    let mut queue = BinaryHeap::new();
    let mut discovered = Vec::new();
    let mut enqueue =
        |queue: &mut BinaryHeap<_>, discovered: &mut Vec<_>, ids: &[gix::ObjectId]| {
            // A sole tip will be popped before we enqueue anything else.
            // Avoid an extra object lookup on every step of a linear walk.
            let sole = queue.is_empty() && ids.len() == 1;
            for &id in ids {
                if cancel.is_cancelled() {
                    return Err(GIT_STATUS_CANCELLED);
                }
                if !hidden.contains(&id) && seen.insert(id) {
                    let time = if sole {
                        0
                    } else {
                        let commit = graph.lookup(&id).map_err(|_| GIT_STATUS_OTHER)?;
                        commit.committer_timestamp().unwrap_or_default()
                    };
                    queue.push((time, Reverse(discovered.len())));
                    discovered.push(id);
                }
            }
            Ok(())
        };
    enqueue(&mut queue, &mut discovered, &tips)?;
    // Per-page entry_at memo: a commit's tree lookup runs once, not once
    // as itself and once as its child's parent. Cleared when FOLLOW
    // adopts a new name (the memo is keyed for one path), and capped so a
    // long filtered walk stays bounded.
    let mut entry_memo: std::collections::HashMap<gix::ObjectId, Option<(u32, gix::ObjectId)>> =
        Default::default();
    const ENTRY_MEMO_CAP: usize = 8192;

    while let Some((_, Reverse(index))) = queue.pop() {
        if cancel.is_cancelled() {
            return Err(GIT_STATUS_CANCELLED);
        }
        if page.len() >= limit || visited >= budgets.walk_max {
            if visited == 0 {
                return Err(GIT_STATUS_BUDGET);
            }
            more = true;
            break;
        }
        visited += 1;
        let id = discovered[index];
        // A path filter often skips almost every commit. Use the commit
        // graph for parents and defer loading the message until it matches.
        let object = std::cell::LazyCell::new(|| repo.find_commit(id));
        let commit = || object.as_ref().map_err(|_| GIT_STATUS_OTHER);
        let shallow_root = is_shallow(shallow, &id);
        let parents: Vec<_> = if shallow_root {
            Vec::new()
        } else if path_filter.is_some()
            && let Some(cache) = cache.as_ref()
            && let Some(node) = cache.commit_by_id(id)
        {
            node.iter_parents()
                .take(parent_limit)
                .map(|pos| {
                    pos.map(|pos| cache.id_at(pos).to_owned())
                        .map_err(|_| GIT_STATUS_OTHER)
                })
                .collect::<Result<_, _>>()?
        } else {
            commit()?
                .parent_ids()
                .take(parent_limit)
                .map(|p| p.detach())
                .collect()
        };
        let previous_parents = discovered.len();
        visit_at.insert(id, visited);
        enqueue(&mut queue, &mut discovered, &parents)?;
        let oid_len = 4 + id.as_bytes().len();
        let cursor_bytes = 8 + queue.len() * oid_len;
        // A wide merge can narrow again in the same page. Remember the
        // last resumable prefix but keep walking until the record, byte
        // or walk limit. A complete walk needs no cursor at all.
        let mut note_frontier = |bytes: usize, path_size: Option<usize>| {
            if path_size.is_some_and(|size| {
                (size == 0 || log_limits.allow_follow_cursor)
                    && limits.fits_with_cursor(bytes, cursor_bytes + size)
            }) {
                compact_cursor = false;
                fallback = None;
            } else if compact_cursor_bytes.is_some_and(|size| limits.fits_with_cursor(bytes, size))
            {
                compact_cursor = true;
                fallback = None;
            } else if fallback.is_none() {
                fallback = Some((
                    visited - 1,
                    previous_parents,
                    page.len(),
                    historical_path.clone(),
                ));
            }
        };
        let mut path_at = None;
        let mut adopt: Option<Vec<u8>> = None;
        if let Some(filter) = historical_path.as_ref().or(path_filter.as_ref()) {
            // Path filter: only commits whose entry at the path differs
            // from their first parent's.
            if entry_memo.len() > ENTRY_MEMO_CAP {
                entry_memo.clear();
            }
            let parent_id = parents.first().copied();
            let entry = entry_at_memo(repo, cache.as_ref(), &mut entry_memo, id, filter);
            let parent_entry = parent_id
                .and_then(|p| entry_at_memo(repo, cache.as_ref(), &mut entry_memo, p, filter));
            // A merge can add a tip where this file name is a directory.
            // Treat the remaining tips as history even when the path on
            // the first parent has not changed.
            let follow_merge = follow && historical_path.is_none() && parents.len() > 1;
            // The same blob can become executable or a symlink.
            if entry == parent_entry {
                // Even a skipped merge can enlarge the frontier.
                if follow_merge {
                    follow_bytes = path_bytes(filter);
                }
                note_frontier(page_bytes, follow_bytes);
                if follow_merge {
                    historical_path = Some(filter.clone());
                }
                continue;
            }
            // A new name may come from an exact rename or copy. Only
            // adopt the old name if this commit makes it onto the page.
            if follow && let Some(pid) = parent_id {
                let was_dir = parent_entry.is_some_and(|(mode, _)| mode & 0o170000 == 0o040000);
                if (parent_entry.is_none() || was_dir)
                    && let Some((mode, blob)) = entry
                    && mode & 0o170000 != 0o040000
                {
                    adopt =
                        find_blob_path(repo, pid, id, (mode, blob), budgets.entries_max, cancel)?;
                }
                // A directory replaced by an unrelated file keeps its
                // name, but must resume as history, not a new FOLLOW.
                if (was_dir || follow_merge) && adopt.is_none() && historical_path.is_none() {
                    adopt = Some(filter.clone());
                }
            }
            if flags & GIT_LOG_PATH_OIDS != 0 {
                path_at = Some((filter, entry));
            }
        }
        // Check the whole group before accepting it. Stopping here leaves
        // the first omitted commit on the actual frontier.
        let path_record_bytes = path_at.map_or(0, |(path, entry)| {
            // Typed header, kind/presence/mode, path length and optional object ID.
            20 + usize::from(entry.is_some()) * oid_len + crate::model::patch_path_size(path)
        });
        let Some((record, commit_bytes)) =
            log_commit(commit()?, shallow_root, flags, oid_len, log_limits)?.filter(
                |(_, bytes)| {
                    (path_at.is_none() || follow_bytes.is_some())
                        && page_bytes + bytes + path_record_bytes <= max_bytes
                },
            )
        else {
            if page.is_empty() {
                return Err(GIT_STATUS_BUDGET);
            }
            visit_at.remove(&id);
            discovered.truncate(previous_parents);
            more = true;
            break;
        };
        let next_bytes = page_bytes + commit_bytes + path_record_bytes;
        let mut records = Vec::with_capacity(1 + usize::from(path_at.is_some()));
        records.push(record);
        if let Some((path, entry)) = path_at {
            let (otype, mode, oid) = match entry {
                Some((mode, blob_id)) => (otype_of_mode(mode), mode, oid_bytes(blob_id.as_ref())),
                None => (GIT_OTYPE_BLOB, 0, GIT_OID_NONE),
            };
            records.push(OwnedGitCommitRecord::PathAt {
                otype,
                mode,
                oid,
                path: crate::escape_bstr(path),
            });
        }

        let next_follow_bytes = adopt.as_deref().map_or(follow_bytes, path_bytes);
        note_frontier(next_bytes, next_follow_bytes);
        page_bytes = next_bytes;
        page.push(Matched {
            id,
            parents,
            records,
        });
        // Adoption applies to commits OLDER than this one; the memo is
        // path-keyed, so it resets with the name.
        if let Some(renamed) = adopt {
            historical_path = Some(renamed);
            follow_bytes = next_follow_bytes;
            entry_memo.clear();
        }
    }

    if more && let Some((prefix, parents, commits, path)) = fallback {
        if prefix == 0 {
            return Err(GIT_STATUS_BUDGET);
        }
        visited = prefix;
        discovered.truncate(parents);
        page.truncate(commits);
        historical_path = path;
    }

    // Topological delivery: parents never before children within the
    // page (a bounded local sort; the walk itself is date-ordered).
    // Kahn's algorithm over child→parent edges: a commit is ready once
    // every in-page child is placed.
    if flags & GIT_LOG_TOPO != 0 {
        let index_of: std::collections::HashMap<gix::ObjectId, usize> = page
            .iter()
            .enumerate()
            .map(|(idx, m)| (m.id, idx))
            .collect();
        let mut pending_children = vec![0usize; page.len()];
        for m in &page {
            for parent in &m.parents {
                if let Some(&idx) = index_of.get(parent) {
                    pending_children[idx] += 1;
                }
            }
        }
        let mut queue: std::collections::VecDeque<usize> = (0..page.len())
            .filter(|&idx| pending_children[idx] == 0)
            .collect();
        let mut order: Vec<usize> = Vec::with_capacity(page.len());
        while let Some(idx) = queue.pop_front() {
            order.push(idx);
            for parent in &page[idx].parents {
                if let Some(&pidx) = index_of.get(parent) {
                    pending_children[pidx] -= 1;
                    if pending_children[pidx] == 0 {
                        queue.push_back(pidx);
                    }
                }
            }
        }
        if order.len() == page.len() {
            let mut slots: Vec<Option<Matched>> = page.into_iter().map(Some).collect();
            page = order
                .into_iter()
                .map(|idx| slots[idx].take().expect("each index placed once"))
                .collect();
        }
        // else: a cycle cannot happen in a DAG; keep walk order as the
        // safety valve.
    }

    let records = page.into_iter().flat_map(|entry| entry.records).collect();
    let mut frontier = Vec::new();
    if more {
        for parent in discovered {
            if visit_at
                .get(&parent)
                .is_none_or(|&position| position > visited)
            {
                frontier.push(oid_bytes(parent.as_ref()));
            }
        }
    }
    Ok(CommitsResponse {
        status: GIT_STATUS_OK,
        flags: if more { GIT_COMMITS_MORE } else { 0 },
        compact_cursor: more && compact_cursor,
        frontier,
        follow_path: historical_path
            .filter(|_| more)
            .map(|path| crate::escape_bstr(&path)),
        records,
    })
}

/// [`entry_at`] with a per-page memo — the filter loop looks a commit up
/// once as itself and once as its child's parent.
fn entry_at_memo(
    repo: &gix::Repository,
    cache: Option<&gix::commitgraph::Graph>,
    memo: &mut std::collections::HashMap<gix::ObjectId, Option<(u32, gix::ObjectId)>>,
    commit: gix::ObjectId,
    path: &[u8],
) -> Option<(u32, gix::ObjectId)> {
    if let Some(found) = memo.get(&commit) {
        return *found;
    }
    let entry = entry_at(repo, cache, commit, path);
    memo.insert(commit, entry);
    entry
}

/// The `(mode, oid)` of the entry at `path` in a commit's tree.
fn entry_at(
    repo: &gix::Repository,
    cache: Option<&gix::commitgraph::Graph>,
    commit: gix::ObjectId,
    path: &[u8],
) -> Option<(u32, gix::ObjectId)> {
    let tree = if let Some(node) = cache.and_then(|graph| graph.commit_by_id(commit)) {
        repo.find_tree(node.root_tree_id()).ok()?
    } else {
        repo.find_commit(commit).ok()?.tree().ok()?
    };
    let (mode, id) = lookup_tree_entry(tree, path, None).ok()??;
    Some((mode.value() as u32, id))
}

/// Follow an exact rename in preference to a copy. Identical files are
/// common, so merge the two sorted trees instead of looking up each match
/// from the root of the child. Bound the work on each side independently.
fn find_blob_path(
    repo: &gix::Repository,
    parent: gix::ObjectId,
    child: gix::ObjectId,
    (mode, blob): (u32, gix::ObjectId),
    budget: usize,
    cancel: &Cancel,
) -> Result<Option<Vec<u8>>, u8> {
    let tree_id = |id| Some(repo.find_commit(id).ok()?.tree_id().ok()?.detach());
    let (Some(old), Some(new)) = (tree_id(parent), tree_id(child)) else {
        return Ok(None);
    };
    let mut pending = std::collections::VecDeque::from([(old, Some(new), Vec::new())]);
    let mut copy = None;
    let (mut old_left, mut new_left) = (budget, budget);
    while let Some((old, new, prefix)) = pending.pop_front() {
        if new == Some(old) && copy.is_some() {
            break;
        }
        let Ok(tree) = repo.find_tree(old) else {
            return Ok(None);
        };
        let Ok(current) = new.map(|id| repo.find_tree(id)).transpose() else {
            return Ok(None);
        };
        let mut entries = current.iter().flat_map(|tree| tree.iter()).peekable();
        for entry in tree.iter() {
            if cancel.is_cancelled() {
                return Err(GIT_STATUS_CANCELLED);
            }
            if old_left == 0 {
                return Ok(None);
            }
            old_left -= 1;
            let Ok(entry) = entry else {
                return Ok(None);
            };
            // Symlinks and regular files can share a blob, but changing
            // the executable bit alone still permits an exact rename.
            if !entry.mode().is_tree()
                && (entry.oid() != blob.as_ref()
                    || u32::from(entry.mode().value()) & 0o170000 != mode & 0o170000)
            {
                continue;
            }
            // EntryRef orders directories with a trailing slash. A file
            // replaced by a directory at its old path was also removed.
            let mut retained = None;
            while let Some(next) = entries.peek() {
                if cancel.is_cancelled() {
                    return Err(GIT_STATUS_CANCELLED);
                }
                let Ok(next) = next else {
                    return Ok(None);
                };
                let order = next.detach().cmp(&entry.detach());
                if order.is_gt() {
                    break;
                }
                if new_left == 0 {
                    return Ok(None);
                }
                new_left -= 1;
                retained = order.is_eq().then(|| next.object_id());
                entries.next();
                if retained.is_some() {
                    break;
                }
            }
            let mut path = prefix.clone();
            if !path.is_empty() {
                path.push(b'/');
            }
            path.extend_from_slice(entry.filename());
            if entry.mode().is_tree() {
                // Only changed directories can contain a deletion. Defer
                // unchanged ones until we need to look for a copy.
                let subtree = (entry.object_id(), retained, path);
                if retained == Some(entry.object_id()) {
                    pending.push_back(subtree);
                } else {
                    pending.push_front(subtree);
                }
            } else if retained.is_none() {
                return Ok(Some(path));
            } else if copy.is_none() {
                copy = Some(path);
            }
        }
    }
    Ok(copy)
}

fn log_commit(
    commit: &gix::Commit<'_>,
    shallow_root: bool,
    req_flags: u8,
    oid_len: usize,
    limits: crate::native::LogLimits,
) -> Result<Option<(OwnedGitCommitRecord, usize)>, u8> {
    let commit_ref = commit.decode().map_err(|_| GIT_STATUS_OTHER)?;
    let author = commit_ref.author().map_err(|_| GIT_STATUS_OTHER)?;
    let committer = commit_ref.committer().map_err(|_| GIT_STATUS_OTHER)?;
    // The commit's declared encoding applies to all its text.
    let enc: Option<&[u8]> = commit_ref.encoding.map(|e| e.as_ref());
    let (author_name, l1) = commit_text(author.name, enc);
    let (author_email, l2) = commit_text(author.email, enc);
    let (committer_name, l3) = commit_text(committer.name, enc);
    let (committer_email, l4) = commit_text(committer.email, enc);
    let message_bytes: &[u8] = if req_flags & GIT_LOG_FULL_MESSAGE != 0 {
        commit_ref.message
    } else {
        let msg: &[u8] = commit_ref.message;
        let end = msg.iter().position(|&b| b == b'\n').unwrap_or(msg.len());
        &msg[..end]
    };
    let (message, l5) = commit_text(message_bytes, enc);
    let lossy = l1 || l2 || l3 || l4 || l5;
    let author_time = author.time().map(|t| t.seconds).unwrap_or(0);
    let author_tz = author.time().map(|t| (t.offset / 60) as i16).unwrap_or(0);
    let committer_time = committer.time().map(|t| t.seconds).unwrap_or(0);
    let committer_tz = committer
        .time()
        .map(|t| (t.offset / 60) as i16)
        .unwrap_or(0);
    let parents = if shallow_root {
        Vec::new()
    } else {
        commit_ref
            .parents()
            .map(|p| oid_bytes(p.as_ref()))
            .collect()
    };
    if parents.len() > limits.max_parents
        || message.len() > limits.max_message_bytes
        || [
            &author_name,
            &author_email,
            &committer_name,
            &committer_email,
        ]
        .iter()
        .any(|field| field.len() > limits.max_identity_bytes)
    {
        return Ok(None);
    }
    // Typed header, flags, parent count, timestamps and string lengths,
    // followed by the commit, tree and parent IDs and the UTF-8 bytes.
    let bytes = 48
        + oid_len * (2 + parents.len())
        + author_name.len()
        + author_email.len()
        + committer_name.len()
        + committer_email.len()
        + message.len();
    Ok(Some((
        OwnedGitCommitRecord::Commit {
            flags: if lossy { GIT_COMMIT_LOSSY_ENCODING } else { 0 },
            oid: oid_bytes(commit.id().as_ref()),
            tree: oid_bytes(commit_ref.tree().as_ref()),
            parents,
            author_time,
            author_tz,
            committer_time,
            committer_tz,
            author_name,
            author_email,
            committer_name,
            committer_email,
            message,
        },
        bytes,
    )))
}

pub(crate) fn otype_of_mode(mode: u32) -> u8 {
    match mode & 0o170000 {
        0o040000 => GIT_OTYPE_TREE,
        0o160000 => GIT_OTYPE_COMMIT,
        _ => GIT_OTYPE_BLOB,
    }
}

/// Descend only through tree entries. Gitlinks are leaves, even when
/// their commits happen to be present in this repository.
pub(crate) fn lookup_tree_entry(
    mut tree: gix::Tree<'_>,
    path: &[u8],
    cancel: Option<&Cancel>,
) -> Result<Option<(gix::objs::tree::EntryMode, gix::ObjectId)>, u8> {
    let mut parts = path.split(|&b| b == b'/').peekable();
    while let Some(part) = parts.next() {
        if cancel.is_some_and(Cancel::is_cancelled) {
            return Err(GIT_STATUS_CANCELLED);
        }
        let Some(entry) = tree.find_entry(part) else {
            return Ok(None);
        };
        if parts.peek().is_none() {
            return Ok(Some((entry.mode(), entry.object_id())));
        }
        if !entry.mode().is_tree() {
            return Ok(None);
        }
        tree = tree
            .repo
            .find_tree(entry.object_id())
            .map_err(|_| GIT_STATUS_NOT_FOUND)?;
    }
    Ok(None)
}

fn root_tree<'r>(repo: &'r gix::Repository, oid: &GitOid) -> Result<gix::Tree<'r>, u8> {
    if is_zero_oid(oid) {
        return Err(GIT_STATUS_NOT_FOUND);
    }
    let id = oid_from_engine(repo, oid);
    let object = repo.find_object(id).map_err(|_| GIT_STATUS_NOT_FOUND)?;
    object.peel_to_tree().map_err(|_| GIT_STATUS_WRONG_TYPE)
}

/// Peel `oid` (commit/tag/tree) to a tree and descend `path`.
fn resolve_tree<'r>(
    repo: &'r gix::Repository,
    oid: &GitOid,
    path: &str,
    cancel: &Cancel,
) -> Result<gix::Tree<'r>, u8> {
    if path.is_empty() {
        return root_tree(repo, oid);
    }
    let (mode, id) = resolve_tree_entry(repo, oid, path, Some(cancel))?;
    if !mode.is_tree() {
        return Err(GIT_STATUS_WRONG_TYPE);
    }
    repo.find_tree(id).map_err(|_| GIT_STATUS_NOT_FOUND)
}

/// Resolve `oid` + non-empty `path` to the `(mode, oid)` of a tree entry.
fn resolve_tree_entry(
    repo: &gix::Repository,
    oid: &GitOid,
    path: &str,
    cancel: Option<&Cancel>,
) -> Result<(gix::objs::tree::EntryMode, gix::ObjectId), u8> {
    let tree = root_tree(repo, oid)?;
    let bytes = crate::decode_path_bytes(path).ok_or(GIT_STATUS_INVALID)?;
    lookup_tree_entry(tree, &bytes, cancel)?.ok_or(GIT_STATUS_NOT_FOUND)
}
