# RFC: Git Introspection

- **Status:** Implemented as native YAS Git family v1
- **Date:** 2026-07-21, revised 2026-07-30 (second pass)
- **Companion to:** [fs-watch.md](fs-watch.md), [fs-write.md](fs-write.md)

## Summary

Clients want to see repositories the way tools see them: which refs exist and
where they point, what happened between two commits, what is staged, what
differs between any two of {commit, tree, index, worktree}, and the bytes of
any object — without shipping a Git implementation to every client or a
`.git` directory over the wire.

The design splits along Git's own grain:

- **Mutable and small** — HEAD, refs, in-progress operation, index/worktree
  status — is _pushed_ as whole-state snapshots, the same philosophy as
  [fs-watch.md](fs-watch.md): the server watches, settles, and streams; the
  client holds a map current by construction.
- **Immutable and large** — commits, trees, blobs, patches — is _pulled_ by
  content address. An oid names its bytes forever, so every response is
  cacheable client-side without invalidation, and nothing needs to stream.

A ref snapshot is a few KiB; the object store is unbounded. Pushing the
first and pulling the second is the only split that bounds both directions.

**Second pass.** The first version shipped and a consumer built on it (the
Review panel in `indent-com/neo#3248`), which surfaced one recurring
failure: the server knew something and the wire did not carry it. A
bounded response could not say where it stopped, a rejection could not say
why, a rename that was not byte-identical read as delete + add, and a
binary file's patch record could not say whether it was added or deleted.
Pass one bounded the wire and got that right; what it under-delivered was
**legibility**. The sharpened rule, which the rest of this document
follows:

> Every bounded response says where it stopped, and every stopping point
> is resumable. Every rejection carries its code. Nothing the server
> computed is dropped between the engine and the consumer.

That pass reshaped the native family before release rather than appending
compatibility tails. HELLO selects an exact Git family version; unsupported
versions are refused before any Git body is decoded. YAS ships server, codecs,
and clients from one version number, and SSH remotes auto-install on first
connection, so skew is bounded by construction.

Two conveniences ride on that split. The server _resolves_ revision
expressions — `main`, `v1.0^`, `HEAD~3`, ranges like `dev..HEAD` — to the
commit oids a walk needs, so clients express intent in Git syntax without
parsing it. And a commit log can be _watched_: the server re-resolves and
re-walks a spec whenever the refs it names move, pushing the fresh page
under the same settle-and-coalesce pacing as state. Watching `main..HEAD`
updates live as either endpoint advances.

## Goals

- Traverse refs, walk commit ranges (`hide..tip`), enumerate trees and the
  index, and fetch blobs — with pagination that keeps the server stateless
  between requests.
- Resolve revision expressions (refs, oids, `HEAD~3`, `A..B`, `A...B`) to
  commit oids server-side, so clients never carry a rev-parser.
- Live-watch a commit log: subscribe to a spec and receive a fresh page
  whenever the refs it names move — no polling, no client-side rev-walk.
- Diff any two of commit / tree / index / worktree: file-level records
  first, render-ready hunk rows on demand — clients display diffs
  without carrying a diff parser.
- Live state: ref moves, HEAD changes, merge/rebase progress, and (opt-in)
  worktree status arrive without polling.
- Thin clients: apply records, cache by oid. No revwalk, no pack access, no
  rename detection client-side.
- Fit native YAS conventions: an exact selected family version, generated
  typed records, explicit pagination, Transfer credit, State ACKs, and
  negotiated budgets.

## Non-goals

Each of these is refused for a reason, not merely unlisted. Where the
second pass took one on, it says so.

- **Mutation**: staging, committing, checkout, and branching remain out.
- **Push and `ls-remote`.** Fetch is in (see [`FETCH`](#native-yas-contract))—
  it was the one remote operation whose absence pushed real work back on
  every consumer, in the form of `git fetch` in a PTY with its exit codes
  screen-scraped off the terminal grid. Push and `ls-remote` are genuinely
  lower value for a read-oriented client.
- **Credentials.** yas stores, parses, and transmits no secret. A fetch
  runs the box's own `git`, which picks up whatever `credential.helper`
  the box's config names — the same thing the PTY workaround relied on.
  Remote URLs go out as configured; see Security.
- **Filter/smudge execution.** Running a `filter.<driver>.clean` program
  means spawning an arbitrary configured binary as a side effect of a
  read, and the read side is deliberately a pure function of the object
  store and the worktree. The two sides of a filtered path are instead
  _flagged_ incomparable (`FILTERED`), which removes the actively
  misleading whole-file rewrite without crossing that line. `text`/`eol`
  normalization, which needs no external program, is applied. A path
  that overrides a named driver with `-filter` gets this normalization
  and ordinary patch rows. Renames check both names for a filter rule.
  A rule for a regular file does not apply to a symlink target.
- **Hook execution** and general config access. Two specific config
  values are exposed because nothing else can answer the questions they
  answer: remote names/URLs (Remote State records) and a symbolic ref's target
  (Ref State records). Neither is a key/value surface.
- **Submodule recursion.** Submodules are still separate repositories —
  but a client no longer has to guess where one lives:
  the `OPEN` parent-repository source names it by `(parent, path)` and the server
  resolves the gitdir.

## Native YAS contract

Git is family `0x0031`, version 1. The canonical kinds, payloads, records,
limits, and Transfer content kinds are generated from
[`protocol/yas/families/git.toml`](../../protocol/yas/families/git.toml); the
family-level contract is in [yas.md](yas.md#git-family).

`OPEN` accepts a platform path, an FS root/path pair, a parent
repository/submodule pair, or a Terminal handle plus relative path. It returns a
boot-scoped repository handle, object format, exact worktree and git-directory
paths, revision, and capability flags. If these cannot fit in a single Result,
YAS returns `RESOURCE_EXHAUSTED` before publishing a handle.

Terminal-relative `OPEN` and `DISCOVER` capture the working directory before
a later terminal close, restart or signal on the same connection. For
discovery the lookup runs before waiting for a query slot. A one-shot
`QUERY` or submodule `OPEN` retains its repository at dispatch, so a
later `CLOSE` cannot invalidate that read while it waits for a worker.

`CLOSE` is idempotent. A terminal `CLOSED` Event reports server-side loss with
the last revision and exact reason.

`WATCH` subscribes to selected HEAD, refs, remotes, in-progress operation,
index/worktree status, upstreams, stashes, and worktree-generation state. A
status-selection extension admits untracked and, with untracked enabled, ignored
entries; the server applies it before walking and serializing status. Its absence
admits both for compatibility with clients that predate selection. Each requested
selection has independent collection budgets, including when other watches on
the same repository request more classes. The server publishes
typed State records with revision/credit semantics; clients do not parse `.git`
or rebuild state from a lossy event log. Reconnect can resume from a retained
repository revision and otherwise receives a staged snapshot.

Ref names, symbolic targets and upstream names in State carry Git's
original bytes. UTF-8 ref prefixes match literally, so a branch named
`topic%2Fone` stays distinct from `topic/one` in a shared watch and
when the client passes its name to `RESOLVE` or `REFLOG`.

`QUERY` is a generated tagged union covering `RESOLVE`, `MERGE_BASE`, `LOG`,
`TREE`, `BLOB`, `DIFF`, `PATCH`, `INDEX`, `DISCOVER`, `BLAME`, `REFLOG`, and
`WORKTREES`. Each variant has its own typed input, result records, and cursor.
Bounded pages return records inline or through a sensitive MESSAGE Transfer; a
nonempty continuation cursor is the only indication that more remains. Object
IDs carry their algorithm and exact byte length, so SHA-1 and SHA-256 are both
unambiguous and zero bytes are never a sentinel.

`TREE` and `INDEX` stop at a complete path within the record and encoded
byte limits. For a tree, resume after the last entry in Git order. A
directory sorts with an implicit slash, but the cursor carries its actual
name. For the index, YAS lists sparse directories as their tracked files
and keeps all conflict stages of each file together. If the first file
cannot fit, the query returns `RESOURCE_EXHAUSTED`.

The same boundary applies to paths that cannot be represented as FS
components, such as a Unix filename containing a backslash. `TREE`,
`INDEX`, `DIFF`, structured `PATCH` and `BLAME` return earlier complete
entries with a cursor. Resuming at the unsupported entry returns
`RESOURCE_EXHAUSTED`. Text patches use Git's own filename quoting.
A structured patch can include a path longer than the cursor limit
when the page reaches a later resumable path or finishes. Otherwise
it returns the last prefix with a usable cursor.

The record page limit applies to a `BLOB` descriptor. The CLI can collect
the whole blob across several BYTE Transfer windows up to its size limits.

Path lookups in a commit stop at gitlinks, including when the submodule
commit is available locally. To read files inside a submodule, open its
repository separately.

`BLAME`, `REFLOG`, `WORKTREES` and `DISCOVER` also page by record count
and encoded size. Discovery resumes from the last repository's worktree
path, or its Git directory for a bare repository. If that path disappears
from the walk, YAS returns `CONFLICT`. A scan that reaches its limit before
finding any repository to use as a cursor returns `RESOURCE_EXHAUSTED`.

Worktree branch names and UTF-8 lock reasons preserve literal percent
signs. Lock reasons share the engine's page byte budget. An oversized
worktree record ends a page before that worktree, or returns
`RESOURCE_EXHAUSTED` if it is first.

The browser keeps the last complete worktree list visible until it has
read all replacement pages for the same checkout and shows any refresh
error alongside the list. Changes to HEAD and lock file metadata refresh
the worktree list even when the shared refs did not move. If a terminal reconnects
in a different checkout or outside Git, YAS clears the previous worktree
list and history.

`REFLOG` takes a literal UTF-8 ref name. YAS reads from the requested
end of the log in 64 KiB windows and grows the buffer for long entries.
The raw entry limit allows 64 KiB for metadata beyond the page budget.
In both directions, a page ends before an entry that exceeds the byte
budget. If the first entry cannot fit, the query returns
`RESOURCE_EXHAUSTED`.

`WATCH_QUERY` turns a ref-dependent query into replacement state under the same
page size and State credit rules. A failed reevaluation publishes typed failure
detail without destroying the subscription, and a later successful replacement
reports recovery. The browser requests a 1 MiB State window for a watched log
regardless of its record limit. Paginated listings and structured patch
watches size the first page to one State event. The event, including its
header, must fit the server's 4 MiB control queue even if the peer accepts
larger frames. Continue from its cursor with a one-shot `QUERY` using the
same options.

A commit subject can exceed the State window even without the full message.
When a watched log reports `RESOURCE_EXHAUSTED`, the browser tries the
same query once with a 4 MiB receive window and keeps the watch active.
A newer update or closing the watch cancels that read. A one-shot `LOG`
using a smaller window also retries once at 4 MiB on the same error.

The log walk counts encoded bytes as it visits commits. A commit and its
optional path record stay together. If the next pair would exceed the page
budget, the cursor keeps that commit and any other pending branch tips.
Inline replies share their frame with the cursor. Transfers need room for
the cursor alongside the descriptor. A merge can add pending tips even
when a path filter skips the merge itself. YAS continues walking within
the page budget because the frontier can shrink again. A completed walk
needs no cursor.

The CLI and browser opt in to `LOG_TOKEN_EXTENSION` on queries and watches.
This optional, empty extension advertises support for both `LOG_TOKEN`
and `LOG_FOLLOW` cursors. Replaying either cursor also establishes support.
If a client cannot accept the historical path required to resume a walk,
YAS returns `RESOURCE_EXHAUSTED`.

If the page ends with a frontier too large for the 4 KiB cursor field or
the delivery budget, YAS can return a 12-byte `LOG_TOKEN` cursor. It can
also use a token when `LOG_FOLLOW` crosses a rename from a path the cursor
cannot encode, such as a Unix filename containing a backslash. With
`LOG_PATH_OIDS`, each name still has to fit in the returned path record.
YAS returns the commits before an unencodable name and their continuation.
Resuming at that name returns `RESOURCE_EXHAUSTED`.
Replay the token on the same open repository with the original LOG body.
The page size and receive credit can change. YAS retains the pending tips,
resolved exclusions and historical path. A later page can switch back to a
stateless frontier.

Each open keeps up to 32 tokens within 4 MiB of retained data. Reading a
token refreshes its place in the cache. Evicted tokens return `STALE` and
the browser restarts the watch. Reusing a token with a different body
returns `INVALID`. Older clients receive the longest prefix whose stateless
cursor fits. When no page can advance or one continuation exceeds the cache
budget, YAS returns `RESOURCE_EXHAUSTED` without dropping branches.

Path-filtered logs compare both object ID and mode, so a change to the
executable bit appears even when the file contents stay the same.
`LOG_FOLLOW` matches identical contents within the same file type and
prefers a path removed in the same commit over a copy that remains.
It can follow a file moved over its parent directory. The cursor carries
the historical path alongside the remaining tips, including when that
path used to be a directory. Resume with the original query and the
complete cursor, including for a watched first page. In TypeScript, pass
`repo.log(request, { cursor: page.nextCursor })` when `nextCursor` is set.
For a watched range, `nextCursor` retains the revision specification so
later pages keep excluding the base. Explicitly supplied tips and exclusions
take precedence over that specification.

Exclusions and ahead/behind counts use ancestry even if a parent has
a later timestamp than its child. If resolving exclusions exceeds
`YAS_GIT_WALK_MAX`, the log returns `RESOURCE_EXHAUSTED` and status omits
the counts. The log visits the newest available tip next, including
for first-parent walks. Equal timestamps preserve discovery order
across page boundaries.

With skewed commit dates, a branch left on the frontier can lead back to
an ancestor from an earlier page. The browser and `yas git log` deduplicate
by commit ID across pages. For `yas git log -n`, each request asks for at
most the remaining count and the protocol's per-page limit. With `--watch`,
each update displays only the first page.

When a watched range has loaded older pages, the browser checks the
excluded commits again on each refresh. If the base of `base..topic` moves,
the browser discards those pages even if the first page is unchanged.
When the exclusions exceed the 256 explicit endpoints allowed in a LOG
request, the browser replays the original range with the page cursor.

`FETCH` uses a nonzero operation ID. While a fetch is pending on the
connection, repeating its ID returns `BUSY` for identical arguments and
`CONFLICT` for different arguments. An admitted fetch retains its repository
even if the client sends `CLOSE` before the worker starts. The server does
not cache completed fetch results for replay.

The final Result normally carries one outcome per remote ref. If the list
exceeds the Result limits, the last progress Event still reports completion
and the Result returns `RESOURCE_EXHAUSTED`. The refs may already have changed.
Arbitrary Git commands continue to use Process or Terminal rather than an
untyped command tunnel.

Paths reuse FS component vectors and raw platform paths; arbitrary Unix bytes
never pass through a percent-escaped compatibility representation. Required
family limits bound repositories, subscriptions, query records/bytes, concurrent
queries/fetches, ref prefixes, patch spans, and retained revisions.

## Server implementation

A new `yas-git` crate wired into `yas-server`, on **gitoxide** (`gix`):
pure Rust, no C dependency, fits the static and Nix builds; pack access is
mmap-based and fast enough that requests are served directly from
blocking-pool threads. `git2`/libgit2 would work but drags a C toolchain
into every target; shelling out to `git` costs a spawn per request and a
porcelain-parsing layer that this protocol exists to avoid.

Per opened repo, one engine (thread + inbox, the [fs-watch.md](fs-watch.md)
engine shape) owns the Git `STATE` stream. It reuses `yas-fssync`'s
backend hints: a watch on the gitdir (HEAD, `refs/`, `packed-refs`,
`index`, `logs/refs/stash`, `config` (upstream mapping), `MERGE_HEAD`,
`rebase-merge/`, `sequencer/`, `info/`, and the linked worktree's private
dir) drives ref/op/upstream/stash snapshots; with `STATUS`, a watch on the
worktree drives status recomputation through gix's stat-cache-aware
status. Ahead/behind counts memoize by `(tip, upstream)` oid pair,
accelerated by commit-graph generation numbers, bounded by
`YAS_GIT_WALK_MAX` (over budget: `COUNTS_VALID` cleared, never a stall).
One-shot `QUERY` variants do not go through the engine — they are stateless
reads against the object store and index, answered concurrently. `WATCH_QUERY`
is the exception: it registers a subscription
on the engine, which re-resolves the spec and re-walks on each settled ref
change (sharing the gitdir watch above) and pushes Git query state under the
same one-in-flight coalescing pacing as Git `STATE`. A repo opened for
watched logs alone starts a log-only engine — the same thread, with the
Git `STATE` snapshot suppressed.

Every ignore source the status walk reads is watched, wherever it lives —
what counts as untracked is decided by rules, and a rule change that raises
no event leaves the view showing the old answer with nothing to correct it.
In-tree `.gitignore` files ride the worktree watch; `$GIT_DIR/info/exclude`
rides the gitdir watch (`info/` is armed for it, and is redundant only
while the worktree watch already covers a `.git` inside the tree); and the
user's global ignore file — `core.excludesFile`, defaulting to
`$XDG_CONFIG_HOME/git/ignore` — is outside every root, so its _parent
directory_ is armed on its own (a watch on a file follows its inode past
the rename-over an editor performs, the same reason
[fs-watch.md](fs-watch.md) watches parents). That directory is armed for
one file: its siblings are ignored rather than falling into the
"unclassifiable, recompute anyway" case. A `config` change re-resolves the
path and moves the watch with it.

Ignore pruning only excludes untracked paths. Index-tracked files and their
ancestor directories remain watched even when they match ignore rules; index
edits reconcile those exceptions. Status snapshots are collected once per
distinct requested selection with independent entry and scan budgets, sharing
HEAD and worktree stat caches. A broader subscription cannot consume a narrower
subscription's status or ref budget. The current branch and its upstream
take priority among matching refs. Watched logs observe refs, operation
pseudo-refs, and upstream/remote configuration without requesting worktree
status.

Restaging a file can change its diff while both status letters stay the
same. YAS compares the indexed object and mode, and uses the worktree
file's metadata when status skipped hashing its contents. A change to
these inputs or the applicable filter and line-ending rules triggers a new
snapshot without adding a content ID to the wire record. Subsequent
queries use the refreshed repository configuration. Edits preserving all
observed metadata can still be missed.
Tiles that include untracked files share a watch that includes those files.

The connection dispatches Git opens, queries, subscriptions and fetches as
bounded pending requests. Blocking workers handle repository I/O and waits on
the watch engine. The connection can still process input, pings and cancellation
while a request is pending. The browser shares the negotiated concurrent
`QUERY` limit across repositories and discovery on the connection. Requests
waiting for a slot reserve no receive credit. A cancelled query keeps its server
slot until its worker stops. Queries within the negotiated limit wait for that
slot instead of being refused. Closing a repository drops
its queued queries and sends Core `CANCEL` for pending `QUERY`, `WATCH` and
`WATCH_QUERY` requests. Disposing a client also cancels pending opens and
discovery. Workers check for cancellation before starting queued work.
A Result frees the slot even when a Transfer continues delivering the page.
A disconnect cancels everything except a running `FETCH`, which finishes or
reaches its own timeout. Killing Git while it updates refs can leave lock files.

Closing a log before its watch starts sends Core `CANCEL`. If the server has
already created the watch, the browser sends `UNWATCH_QUERY` for the returned
subscription. The browser also sends Core `CANCEL` when a viewer aborts an
in-flight discovery, log or patch query.
If the result wins the race, the browser stops paging. It drains each Git
page and content Transfer once, even if the caller only reads metadata.
This releases receive credit and allows multiple readers to access the same
reply independently.

File-level `DIFF` pages count the encoded paths, object IDs and optional
merge base against the page limits. A path cursor resumes after the last
file, ordered by the new path or the old path for a deletion. An incomplete
untracked scan returns `RESOURCE_EXHAUSTED` because a missing file can
change rename detection.

After matching identical object IDs, YAS can score remaining rename
candidates by shared lines. It considers at most `YAS_GIT_RENAME_LIMIT`
pairs (1,000 by default) and checks cancellation while hashing and
comparing lines. Between additions, the cache of deletion signatures
holds up to one million hash table slots. Larger candidates can be read
again for a later addition. Equal scores prefer the first unused source
in path order.

Structured `PATCH` pages respect both the requested record count (at most
4,096) and the 4 MiB encoded record budget. Pages too large for the negotiated
frame use a MESSAGE Transfer. The server limits these pages to the receive
window and sizes chunks to fit the frame including headers. A receiver must
have enough credit for a complete record before it can return any credit.
The browser therefore allows up to one page of credit for a full commit
message, even when requesting only one commit. If other views hold all
available Transfer credit, the browser can still request inline metadata
and page through `LOG`, `TREE`, `INDEX`, `DIFF` and structured `PATCH`.
Blobs and text patches require a nonempty BYTE window.

YAS reserves inline space for each cursor using the encoded path length.
A modified file's header includes the path twice, but the cursor includes
it once. Only a cursor inside a split row needs the extra 16 bytes for
offset and snapshot. The final page needs no cursor, even when it contains
several files. If replaying a cursor would exceed the server's receive
frame limit, the browser fails that query with `RESOURCE_EXHAUSTED` and
keeps the session open. For blobs and text patches that exceed the frame,
a BYTE Transfer lets the receiver return credit after each chunk.

For a gitlink, YAS shows `Subproject commit <id>` without looking up the
commit in the parent repository. A regular file replacing a submodule
counts as a type change. The engine reports a single `T` record for a
type change, which Git family v1 sends as a modification. Rename detection
pairs only entries of the same type. Text patches emit a deletion and an
addition for type changes and use Git's path quoting so `git apply` can
reproduce the filenames and contents.

Worktree patches read regular files and symlink targets. With
`core.symlinks=false`, YAS reads a checked-out link's target from the
ordinary file Git created for it. YAS tracks the owner's execute bit on
Unix and preserves the indexed mode when `core.filemode=false`. For diffs
and status, YAS expands sparse index directories from their tree objects,
applying the path filter inside the tree. Absent `SKIP_WORKTREE` files
retain their indexed contents. If a tracked file reappears outside a sparse
checkout, YAS compares its contents even before Git refreshes the index.
Rename scoring accounts for CRLF conversion both when filtering candidates
by size and when comparing lines. Whitespace filters preserve binary changes.
For text, both whitespace modes ignore a missing final newline. Text
patches take context lines from the new side, including ignored whitespace.
Worktree status and diffs use the same line ending rules. With
`core.autocrlf=true` or `input`, YAS applies `text=auto` conversion to files
without an explicit text or EOL rule. With `text=auto`, YAS preserves CRLF
in binary data, symlink targets and text files that already contain CRLF
in the index. For files containing carriage returns, the status cache
rechecks the applicable rule before reusing a clean result.

YAS skips untracked sockets, FIFOs and other special files. If one
replaces a tracked file, the patch shows the tracked file as deleted,
just as when a directory replaces it.

When a file reappears outside a sparse checkout, YAS looks up its
indexed blob and inherited `.gitattributes` in the sparse directory's
tree. Attribute files on disk still take precedence. This preserves
line endings for `text=auto` without expanding the whole sparse index.

The untracked scan treats a nested checkout as one gitlink, including
linked worktrees. If the parent already tracks files in that directory,
the scan continues inside it but skips `.git`. A nested checkout without
a commit has a structured file header and no rows. A text patch that
would need its commit ID returns `NOT_FOUND`.

Before following or returning a `PATCH` cursor, the browser checks that it
names the last file on the page. A positive position counts the rows and
gaps consumed in that file. The next page repeats the file header. The
browser checks the raw paths, status, flags and similarity before appending
rows to a partial file. It also checks that the merge base stays the same
across pages when a mutable endpoint depends on HEAD. It reports a conflict
if the resumed hunk repeats or skips lines on either side of the diff.
An explicit gap between hunks allows a jump in line numbers. Position zero
starts after a complete file. Every nonempty structured page starts with
a file header after the optional merge base. New file headers must advance
in raw byte order by new path, or by old path for a deletion. Only a
continuation inside a file can repeat its header.
If the file or next row disappears before a mutable comparison resumes,
YAS returns `CONFLICT`. When rebuilding a page after a completed file,
YAS checks that the file is still in the diff and another change follows it.
Before reading a deferred worktree file, YAS also checks its size,
modification time and Git mode against the initial scan, plus device,
inode and change time on Unix. A mismatch returns `CONFLICT`. On Unix
the initial scan also compares the inode and change time with the index to
detect copies that preserve modification time. A filtered path has no
comparable content, so its size and modification time decide. These checks
can miss edits that preserve the metadata. Regular patch cursors carry no
content snapshot. When a refresh reaches the same boundary as an abandoned
walk, YAS uses the newest matching continuation. Concurrent walks across an
edit can still produce identical cursors.

The browser offers the optional, empty `PATCH_FRAGMENT_EXTENSION` on
structured `PATCH` queries and in the StateWatch extensions for watches.
Replaying a fragment cursor also opts in. If the client has not opted
in and a row requires fragmentation, YAS returns `RESOURCE_EXHAUSTED`
so the session can continue with the same repository handle.

A row too large for a fresh page, including its highlights, spans as many pages
as needed. Each `PATCH_ROW_FRAGMENT` carries a slice of the old text followed
by the new text. Both line numbers repeat. Spans are relative to the local
text. The `PATCH_FRAGMENT` cursor counts complete rows and gaps in the file
and gives the next byte offset in the current row. A nonzero offset can resume
the first row. The browser checks continuity and rejoins both sides and their
spans before decoding UTF-8. The engine reuses the active file, alignment and
intraline diff across pages. A fragment cursor also carries an opaque snapshot
of both file contents for index and worktree comparisons. If the engine must
reconstruct an evicted continuation and the contents have changed, it returns
`CONFLICT`. The diff viewer retries once from the beginning in that case.

Each open keeps up to four continuations, evicting older entries to stay
within 256 MiB of retained patch data. The newest continuation always stays
available even if it alone exceeds that budget. Structured patches
list a file with a side over `YAS_GIT_PATCH_BLOB_MAX` (128 MiB) as binary,
without rows. YAS can still recognize unchanged worktree text by comparing
the blob ID with the file as it streams through CRLF normalization. It can
conservatively list a change if deciding equality would require reading an
oversized blob, for example to ignore whitespace-only edits.
If `text=auto` needs an oversized index blob to decide whether to keep
CRLF, a structured patch also omits rows for that file. A text patch
returns `RESOURCE_EXHAUSTED` when that blob exceeds its input limit.
Structured patches return `RESOURCE_EXHAUSTED` when an untracked scan passes
`YAS_GIT_PATCH_SCAN_MAX` (10 million entries). The browser starts each patch
with 128 KiB of receive credit and doubles it per page up to 1 MiB.

YAS aligns up to 4,096 lines per side at a time and checks for cancellation
between blocks. Structured patches retain the current edit, context and
pending changes from the alignment window. A later page continues from
the saved line and byte offsets. Unified text patches emit one hunk at a
time. Both formats scan lines in order without a table of every line.
Larger diffs use Myers alignment and retry trailing edits with more context.
Repeated lines and large moves can produce different hunk boundaries from Git.

Callers can set `maxLen` for the encoded page budget or `maxPages` to stop
early. The client finishes any in-progress row before returning `nextCursor`.
Pass it back as `cursor` with the same endpoints and options to resume. This
preserves raw path bytes, including names that cannot be decoded as UTF-8.
On the same repository handle, the original cursor object also lets the
browser check the merge base, file header and row numbers across calls.
A copied cursor carries only the wire fields.

The commit and diff viewers request the full patch. They render the
visible rows and adjacent blocks as the user scrolls. Files start expanded.
When opening or reconnecting a commit tile in a shallow clone, YAS checks
the visible parent before reusing a cached patch. Deepening the clone can
reveal a parent and replace the empty-tree comparison.
The worktree viewer reuses unchanged rows when nearby lines change to
preserve text selection and horizontal scroll position.
When a changed file has no rows, both viewers distinguish binary files,
files with Git filters and changes without text edits.
Wrapped chunks account for tab expansion when sizing long rows.
With soft wrap off, lines scroll horizontally. Lines wider than eight million
pixels break between chunks so the last character remains reachable.

`PATCH` rows come from a plain line diff (`imara-diff`, already in
the tree via gix) with intraline span refinement on modified line pairs —
word- or character-granular, over raw or whitespace-normalized text, per
request flags. Binary detection short-circuits to `BINARY`. YAS strips
matching tokens from both ends of a modified line pair before refining
the highlights. If either middle exceeds 262,144 tokens, YAS highlights
each changed middle as a single span to bound memory use. Both lines
retain their full text. The row format lets the server switch to a
syntax-aware alignment engine without changing the client.

A `PATCH_TEXT` answer uses the right endpoint's object if available,
otherwise the left's. Between two mutable endpoints (INDEX, WORKTREE,
EMPTY), the content object is the null object ID, as
`git diff` prints for the worktree side. Text patches have no continuation
cursor. Supplying a structured cursor in text mode returns `INVALID`.
YAS returns `RESOURCE_EXHAUSTED` if the full patch exceeds the
byte budget or if generating it requires reading a blob over the input
limit. A pure rename can still use the object IDs alone.

Nothing runs under the session mutex; Results and Events interleave with
Terminal, Surface, Media, and FS traffic through the per-session writer.
Transfer and State credit bound large answers fairly.

## Relation to filesystem sync

Complementary, and designed to compose: an IDE pane fs-syncs the worktree
for bytes-on-screen, git-watches the repo for decorations, `DIFF`
INDEX×WORKTREE names the dirty files, `BLOB` fetches the base for a
3-way view — each layer answering the question it is authoritative for.
Neither includes the other's data: git state never carries file content;
fs sync never interprets `.git`. The one lockstep piece is on the fs
side: FS `WATCH`'s `WATCH_EXCLUDE_GIT` flag ([fs-watch.md](fs-watch.md), landing
with Git family selection), so a worktree sync doesn't mirror object-store
churn. It is a pure name filter — fs sync still never reads git data.

## Security

Read-only by construction with one named exception (`FETCH`): no other
message mutates the repository, runs a program, or reaches the network.
Discovery honors standard Git layout only; the authority model is
[fs-watch.md](fs-watch.md)'s — the server already hands clients a shell,
so this adds denial-of-service surface, not privilege, and the mitigations
are the budget table, request validation (unknown flags/kinds, NULs,
oversized paths, bad oids rejected), prompt teardown on disconnect, and
never logging raw names as trusted text.

Four specifics worth naming:

- **Remote URLs are emitted as configured**, userinfo included. This is
  deliberate and follows the family's authority model rather than
  defecting from it: the server already hands this caller a shell, so a
  value they can `cat .git/config` for is not a secret the wire is
  keeping, and stripping it would only stop them reproducing the remote.
  The place to be careful is server-side logging, which the rule below
  already covers.
- **Cursors are untrusted.** A path-bearing cursor is decoded with the same
  component, NUL, length, and traversal validation as every Request path. It
  carries no hidden server authority, so a forged cursor can at worst name a
  different valid starting point.
- **Discovery** reveals only what FS `WATCH` plus a loop already reveals,
  bounded by depth, result, and scan caps, and does not follow symlinks
  out of the tree.
- **Fetch** reaches the network and may execute a credential helper — the
  one the box's git config already names, run by a subprocess that is
  exactly the `git fetch` the user's own shell would run, with prompting
  disabled so a missing credential fails reportably instead of hanging.
  Operators who do not want server-initiated egress set
  `YAS_GIT_FETCH=0`, which clears `FETCHABLE` on every open and refuses
  the Request. `ANCHOR` writes refs under `refs/yas/fetch/`, a namespace
  no other tool uses; nothing else in the repository is modified.

## Implementation status

The native migration is complete across:

1. `protocol/yas/families/git.toml` and generated Rust/TypeScript constants,
   with schema validation, packed-record validators, and golden vectors.
2. `crates/git`, whose gitoxide-backed engine consumes and produces native
   semantic types directly. It retains arbitrary-byte paths internally and
   converts only at the explicit FS component boundary.
3. `crates/server`, which adapts native Requests, State subscriptions, query
   pages, progress, and lifecycle Events without a retired-wire adapter.
4. `js/core/src/yas/git.ts`, `YasGitClient`, and the CLI surfaces for status,
   log, diff, show, tree/file listing, merge-base, fetch, and watches.

Git unit and integration suites cover repositories, pagination, state, and
queries; all-target/all-feature clippy and formatting are release gates.

Server-side implementation choices remain replaceable without changing the
family: rename similarity uses YAS's flattened-map scorer; path-follow is exact
rename following; very skewed cross-page topology follows the documented
cursor order; SHA-256 repository use remains subject to gitoxide backend
support even though the native object-ID encoding already supports it.
