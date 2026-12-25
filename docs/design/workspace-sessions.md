# Backend workspaces

- **Status:** Implemented
- **Storage:** home-server YAS KV (`ui/workspace-sessions/v1/`)
- **URL:** `#workspace=<id>` (`#session=<id>` remains a legacy input)

## Purpose

A workspace is the durable browser state around the processes that
YAS already keeps alive. It records the selected remotes, pane layout and
assignments, solo selection, and persistent panel state. The browser attaches
to one record and detaches without deleting it; another authenticated browser
can attach to the same record later.

The steady-state URL contains only the workspace-session ID. The ID is a
locator, not an authentication secret. First-contact `psk` fragments are still
consumed and removed before the session URL is canonicalized.

## Storage and identity

Records live in the fixed home server's existing redb-backed YAS KV store,
under one key per session:

```text
ui/workspace-sessions/v1/<uuid>
```

Each browser installation also has one durable attachment-order record, keyed
by the canonical UUID kept in `yas.workspaceSessionDeviceId` local storage:

```text
ui/workspace-session-devices/v1/<device-uuid>
```

That versioned record contains only an ordered, unique, bounded list of session
IDs. It is shared by tabs with the same device UUID; the selected session is
still URL/tab-local. The ordered attachment list is rendered as the app's
top-level workspace tab strip; closing a tab detaches it from this device
without deleting the backend session.

The device UUID is created in local storage before either backend store opens.
First-use creation is serialized with Web Locks when available and an IndexedDB
read/write transaction otherwise, so simultaneous browser tabs converge on one
ID instead of creating competing device records.

This deliberately does not use Core's `session_id`, which identifies one YAS
transport connection, or the terminal `SessionId`, which is browser-local.
`WorkspaceSessionId` is an opaque random UUID. All authenticated clients of a
home server share the catalogue; the ID is not a capability.

One record contains:

- version, ID, name, and creation/update times;
- an ordered set of active Relay route names (the local home route is
  implicit);
- layout name, structured tree, and pane assignments. Older records may also
  contain `focusedPaneId` and a standalone `main` reference. The browser
  imports `main` into an otherwise unassigned workspace and keeps focus local.
- optional `soloedPaneId`, restoring the pane filling the workspace after reload
  or reattachment; null or absent shows all panes. A tree change clears solo
  state because pane IDs are positional paths;
- optional `parkedPlacements`, mapping stable resource references to their tiled
  or floating mode, floating frame, and reference viewport; restoring a view
  consumes its entry;
- left/preview dock visibility, expanded left sections, Explorer project,
  Muster expansion, and debug-panel state.

Transient overlays and searches are not session state. Physical chrome
geometry (dock widths), media devices, palette, font, and authentication stay
device/user scoped, so attaching the same session on a phone and a desktop
does not copy unusable dimensions or credentials between them.

Remote names are persisted, never Relay handles or generations: handles are
boot-scoped. YAS terminals and surfaces use their native u64
`(connection name, terminal_handle)` and `(connection name, surface_handle)`
identities; IDE/web panes use their server-backed tab IDs. The one-time URL
importer can recognize retired numeric URL fields, but it never turns those
browser-local values into durable native identities. An unavailable remote or
unresolved object remains in the record rather than being erased by a partial
restore.

The generic KV limits remain authoritative: keys are bounded, each document is
at most the negotiated KV value limit, the catalogue shares the home store's
entry/byte limits, and watches use the existing State/Transfer flow control.
Durable mutations fail visibly if the backend cannot commit them.

Layouts store `{name, root}` directly, with no text-language representation or
migration. The shared tree validator admits at most 2,048 panes, 64 levels, and
256 KiB, and checks container kinds, child weights, pane settings, and floating
frames before a session record or device-local layout is accepted.

## Lifecycle

- **Create** writes a fresh UUID with an absent-key precondition and durable
  commit. A collision generates another UUID.
- **Attach** durably adds/reorders the ID in this device's attachment record,
  selects the catalogue record, begins applying its state, and writes
  `#workspace=<id>` with `pushState`.
- **Detach** durably removes the ID from this device's attachment record and
  stops applying the session. It does not delete the session itself. Removing
  the last ID preserves an intentionally empty device record.
- **Rename** is a semantic CAS patch; the ID and URL remain unchanged.
- **Delete** is a durable, hash-conditioned delete. Deleting the attached
  session first detaches it, and later local UI effects must never recreate it.

There is one prefix watch for the catalogue, not one watch per stored session,
plus one exact-key prefix watch for the current device record. Large records
that do not fit inline are fetched by hash/revision. A
`WorkspaceSessionAttachment` remains the local subscription handle; durable
membership lives in the companion device record rather than a stale
`attached=true` bit inside a shared session.

Direct attachment is subject to the same catalogue-entry and aggregate
retained-byte budgets as watch reconciliation; it cannot install an over-cap
record or evict an existing entry. If a previously valid exact record becomes
malformed or over-budget, the store quarantines it and retains the last-good
attachment when that record still fits. If the record no longer fits, the
attachment releases its snapshot and stays subscribed. The store verifies
a missing watch entry against the server before dropping that subscription,
even when the warning list is full. It also checks for pending writes
before restoring the snapshot. `getPresence(id)` distinguishes quarantine
from deletion. If an attach or a write retry detects a malformed record
before the watch does, a delayed copy of the last good record cannot
clear quarantine. The same attachment receives the repaired record or a
subsequent deletion. When an attach or update reads a repaired record directly,
the store checks late watch updates against the server even if the repair
restored the exact contents of the last good record.

During reconnect or a watch reset, queued operations wait for the complete
snapshot. They resume in order on the current connection, so a queued create
chooses its name from the recovered catalogue. Invalidating the connection
discards late reads from that connection and clears the watch revision
before notifying subscribers.
Closing the store stops queued writes and prevents new requests after a
pending read. A write already sent can still commit on the server.
If the watch resets while the store fetches a large record, the store keeps
the previous catalogue and subscriptions until a complete snapshot arrives.
It discards all reads and deletion checks from the interrupted snapshot,
including those that finished before the reset.

## Concurrency

Every local change is a semantic patch over the last authoritative document.
The write uses a content-hash CAS. On conflict the client fetches the current
document, reapplies only the changed fields, and retries a bounded number of
times. Thus a panel toggle does not overwrite a concurrent rename or remote
selection. Deletion wins over an updater: a missing record is never recreated
by the retry path.

Remote route toggles use `setRemoteActive`, which reapplies one membership
change to the latest array instead of replacing the full array. Device attach,
detach, and reorder operations likewise rebase their intent, preserving
unrelated concurrent tab changes. The browser checks only the device's attached
IDs when deciding which tabs to keep, including quarantined sessions omitted
from the warning list. Deleted-ID pruning confirms each session key is absent
and aborts conservatively if the device record races.

Attached browsers apply layout changes from the catalogue watch in place.
They match surviving panes by stable resource reference, so moving a pane
preserves its content and local focus. Reordering an unfocused tab or stack
group keeps the same child visible, even before the group first receives
focus. If a peer closes the last focused pane of a split inside that tab,
the remaining panes stay visible.
When two browsers initialize an empty workspace, a terminal chosen
automatically by one browser cannot replace a pane the other has filled
or reopen a terminal it has parked. This holds even when the launcher and
its first assignment arrive in separate watch updates.

The browser updates its layout baseline when changes arrive and keeps any
pending local edits. Panel settings are loaded on attach. A layout update
during restore cannot turn a peer's panel toggle into a local edit.
When a split or collapse changes pane paths, the browser
sends the tree, assignments and solo selection together. A partial edit
such as a resize applies only while its original pane paths still exist.
The store checks this on every CAS attempt so unrelated edits such as
panel toggles can still commit. Resizes of separate splits and moves of
different floating frames merge independently. For a single floating window,
a move preserves a peer's changes to its size, even if they arrive mid-drag
or during a save. Concurrent edits to the same coordinate or dimension
keep the local value. If a floating window is
replaced in its slot, a pending drag of the old window leaves the new
window in place, even if it reused the old bounds or the same save tiles
another window. Switching modes preserves concurrent font changes. Reordering
tabs within a floating group preserves the drag. Replacing the whole group
discards it. If two clients float opposite sides of a split, the frame
follows the window that ends up floating. When clients restore the same
window in the same slot, matching the occupant alone does not confirm a
pending move.

Tiling a floating window preserves concurrent moves of frames that kept
their paths. Switching between floating and tiled modes also preserves
independent resizes within a split that kept its panes.
When two clients tile different windows, both the frame positions and
their assignments must match to confirm a move. If both clients shift a
window into the same slot, the browser compares subsequent drags with
that window's last known position. This also applies when both clients
tile the same window while another pane replacement is pending.

When a peer moves a tab between floating frames, the browser keeps pointer
capture and stacking order with the frame that retained the most panes.
For a tie, it prefers matching bounds, then the same floating or tiled mode.
An Alt-drag inside a floating split focuses the pane under the pointer.
Dragging the title uses the frame's last focused pane.

In a single row or column, two divider drags merge when they affect
separate pairs of panes. If the pairs overlap, the local drag wins on
both sides of the divider. When several adjacent dividers move together,
the group stays intact even if a middle pane keeps its original width.
A temporary conflict does not turn a neighboring pane into a local edit.
When both clients switch a row to a column or vice versa, pending resizes
of that split and its children survive the change.
Changing a split to tabs discards a pending resize of that split while
preserving resizes inside its children.

When pane paths are unchanged, the browser and the store merge independent
assignment edits against the same starting assignments. A conflicting move
or swap keeps the local edit across all affected panes so each view has one
owner. Commands and font settings follow the winning assignments, including
when one client swaps two panes with identical settings. If a peer moves a
terminal without changing its settings, a pending font edit follows it
through the move and any subsequent undo. This also applies when both
clients move the terminal. The browser compares the font against the
terminal's previous settings even if the destination had the same font.
Font and command edits merge independently, so changing the font cannot
restore a command a peer has removed. Moving a terminal leaves the local
edit in effect when both clients change the same setting. When both
clients restore the same parked terminal to the same pane, restoring the
assignment alone preserves settings already saved there.
The browser tracks which panes were edited locally, including while
an edit waits for the save timer or an earlier write. A temporary peer
swap or replacement cannot expand that set, even when a queued save starts
before the next edit reaches its save timer. For example, if two clients
replace the same pane and one moves its new occupant to another pane,
the other client's save preserves that move. Once the peer matches an
independent assignment or divider position, later peer changes to it
take effect even if another edit is still pending. A swap stays
pending until both panes match. If a save fails, the next write still
includes only the original edits and any later local changes. A manual retry
samples the current layout so an undo or a peer's subsequent placement can
cancel the failed edit. After a workspace switch, outstanding saves still
finish against their original workspace. Only the active attachment can
change the error and retry action shown for its edits. If a save fails after
the user has left its workspace, the browser names that workspace in the error
and lists it after the active workspace's own failures. Its retry sends the
same edit to the original workspace. Switching again or deleting that workspace
dismisses the error. Layout saves, device
reattachment and changes to individual remotes have independent retries.
The browser shows the most recent failure first. Toggling a remote again
supersedes its previous retry as soon as the new change is queued.
If reattaching the current workspace fails, the browser keeps it open
for retry. An explicit detach or a switch to another workspace still wins.
Parked placements merge by resource reference, so restoring one window
keeps the saved frame of a window parked by a peer.

Everyone attached to a workspace shares its floating frames, but each browser
has its own viewport. A software keyboard, dock or window resize keeps the
windows in place on that device without saving new frames. The browser keeps
the shared frame along with the viewport it was first shown in. Moving a
window while the viewport is smaller converts only the edited coordinates back
to that viewport, so a size clamped to fit is not saved. If the edit is made in
a viewport that extends past the original one, that viewport takes its place.
A peer's edit is shown relative to the same reference.

The store reuses cached documents when the watch reports the same content
hash and size. It checks an unexpected or missing watch entry against the server
before replacing a pending write. If verification fails, the pending write
stays protected on the next watch update. If a workspace reappears while a
lookup is confirming deletion, the store verifies the new entry before
detaching subscribers. This also covers a restore of the original bytes.
On reattachment, a direct read that matches the cache still takes priority
over an intermediate edit received by the watch during the read.
The store remembers up to 4,096 IDs for deleted workspaces and evicted
workspaces with pending writes. It verifies these IDs when they reappear,
since a delayed watch can still show a deleted workspace or an older
layout after detach.

A terminal, surface or editor tab can reach the workspace watch before its
own catalogue or registry. The receiving browser reserves that pane while
allowing other panes to open and close. Once the layout is mounted, a slow
remote cannot delay removal of a closed terminal or window on a ready
connection. Arrow keys and Tab shortcuts can move focus out of a reserved
pane and skip other unresolved panes.
A center drop on a reserved pane groups the new view with the pending one.
A pane waits for a connection's catalogue only if the layout naming it could
be newer than that catalogue. When a remote connects or reconnects, its first
complete catalogue releases the panes of terminals and windows that no longer
exist. Closing a reserved pane closes its terminal or window once the catalogue
lists it, unless the server has restarted in the meantime, and removes the
registration of its tab.
A missing tab keeps its pane until the registry entry arrives or the pane is
reassigned or removed. A pending lookup follows the tab as it moves.
If the lookup misses a large web tab, the browser reads it again when the
registry reports its metadata. Replacing a connection starts a fresh lookup
even if the remote name and generation match. If the registry watch fails
to open or closes, the browser retries five times in quick succession and then
every 30 seconds. A complete snapshot
or a new connection resets the retry count. Once the watch supplies the tab,
the browser can save edits without
waiting for the lookup. Resolving a tab from the registry leaves its recency
and other open views unchanged.
Parked previews stay mounted during peer resizes, pane moves and local
terminal launches. A parked web page keeps its iframe while a restore
waits for the tab registry or the registry watch recovers. Only live
registry entries can resolve new panes. Each host keeps its last complete
tab list across reconnects, including deletions received before a reset.
Existing dock previews stay mounted while the watch is being retried.
Closing a preview while its pane awaits a lookup releases that pane.
A late lookup result cannot reopen the closed view. The browser sends opens
and closes for each tab in order, so closing a tab during an upload still
removes its registration. This ordering also applies to opens and closes
queued before the initial handshake. Changes to other protocol families
keep that ordering intact. A new session starts its own queue. If the
connection resets before a close is confirmed, the browser sends it again once
the same connection is ready, unless the tab has been reopened. It never sends
the close to a connection that replaces it under the same name. Other
tabs can update independently.
Cycling skips tabs that are waiting for confirmation of a local close.
Opening a reserved tab locally fills its existing pane. A peer closing the
tab removes its fallback dock entry once a complete registry snapshot shows
the tab is gone, even if a pending lookup returns the old entry later.
The dock and pane resolver keep a locally closed tab hidden until a complete
registry snapshot or delta reaches the KV revision of the delete. A delayed
layout or registration cannot bring back the closed tab. A peer can reopen the
tab even if a watch reset hides the intervening delete and both
registrations have the same timestamp. The dock compares the watch revision
with the registration revision from a local open or a successful lookup.
If these overlap, it keeps the newer revision regardless of reply order.
An older snapshot or delayed delete cannot hide a restored preview. A newer
snapshot removes a closed preview even when the watch missed both its
registration and deletion. Only revisions from the same server boot can
invalidate a lookup. For opens and closes started before the handshake,
the dock learns the boot from the first reply or complete snapshot. After
a restart, the dock retains its previous snapshot until the first complete
snapshot arrives.

For each compositor boot, a peer's placement or parking decision takes
precedence over an automatic placement that the browser has yet to publish,
including one queued behind an earlier save or awaiting retry after a
failed save. If the save reads a peer's layout change before the watch
arrives, the browser keeps that layout and places only the remaining new
windows. Independent panel edits still commit. A resize queued before the
window arrived also survives if its pane paths still exist.
If the watch delivers a peer change during a failed save, the browser
reapplies that change before sending queued edits. An acknowledgement
of the earlier save leaves the new window queued. If the user has since
selected another pane, reapplying the automatic placement preserves that
selection. A new window that already has focus keeps it when the peer placed
the window elsewhere. Focus returns to the previous pane only if the peer
parked or closed the window.

Discrete edits publish after the current UI turn. During a resize, the
browser sends the latest geometry at most once per 50 ms. Peer updates
preserve the resize deadline while panes are remapped. If a peer opens
a tab that is still loading at the deadline, the browser sends the pending
resize using the peer's saved pane references. Hiding or detaching the
workspace flushes that edit immediately. This also covers edits made while
a pane waits for its resource or a terminal launch. If the wait lasts more than
a second, the browser saves them anyway, so an unreachable remote cannot keep
edits from other devices. The browser leaves out
panes reserved for launches and keeps the references of unresolved panes.
If the stored result of a save differs from the layout the browser predicted,
the browser checks the latest attached layout. A delayed save response
cannot undo a newer change from the watch.

Initial hydration holds back incomplete layouts.
When leaving a workspace during its initial restore, the browser can still
save a divider adjustment if the pane paths and assignments match the
stored layout after removing local reservations.
Incoming edits also merge against that shared layout. The browser puts
empty launch panes back around the edited panes while their paths still
match. If a peer removes the destination, the new terminal uses the
updated layout when it finishes launching.

Tiled and floating command panes reserve their destinations while
launching, even when a hidden pane needs fallback
dimensions. If creation fails, the browser removes the empty command pane.
A font change during launch keeps the original request even if a split
collapses and the command moves. Parking or closing a pending terminal
releases its pane immediately. When the request completes, the browser
parks or closes the terminal without moving focus. An explicit close still
takes effect if the user switches workspaces before creation completes.
Swapping panes moves the command settings and any pending launch with each
pane. Moving a running command into an empty pane leaves its old slot free
without launching the command again.
A URL command uses the pane that already owns or reserves the URL and
removes any duplicate launcher. If a peer removes the destination, the
remaining layout can be saved immediately. If the peer has already placed
the new terminal, focus follows it as the unused reservation collapses.
The terminal catalogue records the server boot on which each terminal was
last live. A terminal that opens and closes between renders releases its
pane without relaunching the command, even if the layout arrives later.
A new boot can reuse the same terminal handle. A surface that closes before
its pane resolves also releases the pane, even when the layout update
arrives after the close. A new surface using that handle or a server
restart clears the close record. Turning off app windows on one device
keeps shared panes reserved while the compositor still lists their surfaces.

Dragging a view into another pane or onto the dock follows that view when
a peer moves it during the drag. If the peer parks the dragged view, a
center drop still groups it with the target, even while the target is
waiting for its resource. If a peer restores a dragged dock item, a center
drop moves that existing pane into the target group. The browser uses
the target's bounds at drop time, even if a peer resized it during the drag.

## Bootstrap

The browser connects and authenticates the home YAS link first, opens the
workspace-session catalogue, then materializes only `local` and the attached
session's selected Relay routes. Workspace panes restore only after those
connections become available.

While the selected record is loading, the browser renders session controls
and a loading indicator without mounting panes or applying a device-local
fallback layout. The protocol workspace stays connected throughout. Once the
binding arrives, its saved layout is the first pane tree mounted. An empty
attachment list or a load failure keeps the session controls available without
opening an unbound workspace; unmanaged embeds still open immediately.

An absent device record means this installation has never initialized. First
bootstrap creates a candidate Default session and claims it with an
absent-key CAS. Simultaneous tabs select the winner. Repeated navigation
can reuse the same candidate, so a failed claim only removes a candidate
that is absent from the winning device record.
An existing empty device record is intentional
and reopens the session manager without creating another Default. New sessions
start with no active remotes; home is implicit.
