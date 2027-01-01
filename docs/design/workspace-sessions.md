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

Share links carry the workspace ID. YAS removes it from the address bar
after selection and saves the ID in `yas.workspaceSession` in local storage
for the next reload. If the device still lists the saved workspace, reload
can read it directly before the catalogue catches up. A pending check
of a newer record keeps the selection intact. Closing the tab on another
page during that lookup cancels the restore. If the saved workspace is
gone or fails validation, the browser selects the first available device
tab. It skips quarantined records even when the catalogue retains a
previous copy, and respects tabs closed during the fallback lookup or
initial device setup. When no visible tab remains, the browser checks
the other device tabs directly in case the catalogue is behind.
An explicit share link can reopen a closed workspace. Closing the tab
locally during lookup clears the request. After a failed lookup, closing
the tab on either page cancels that link's retry and keeps it closed on reload.
History navigation without a workspace ID keeps the current tab if available.
First-contact `psk` fragments are consumed and removed.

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
IDs. Browser tabs with the same device UUID share the list and keep their
own active workspace while open. The list determines the order of the
workspace tabs. Closing a tab detaches it from this device without deleting
the backend session.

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
  or reattachment; null or absent shows all panes. A structural change clears
  solo because pane IDs are positional paths. Resizing the viewport preserves
  the solo selection;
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

- **Create** starts with a single empty pane. Existing terminals and app
  windows stay parked and are available in the preview panel. Opening the
  workspace leaves their size on other devices unchanged. A new app window
  can still appear in the empty pane. The first automatic workspace on a
  new device retains its initial placement of running terminals and windows.
  The browser saves the empty layout in the initial write with a fresh UUID,
  an absent-key precondition and a durable commit. A collision generates
  another UUID. Once the write succeeds,
  Retry opens that same workspace if attaching it fails. A peer closing
  the old tab during creation leaves the new selection intact. Closing the
  new tab, deleting the new workspace or selecting another workspace
  cancels the retry, even if the attachment failure arrives later.
- **Attach** durably adds or reorders the ID in the device's attachment
  record, selects the workspace and begins applying its state.
- **Detach** durably removes the ID from this device's attachment record and
  stops applying the session. It does not delete the session itself. Removing
  the last ID preserves an intentionally empty device record. With no
  selected workspace the browser releases its terminal views so they stop
  affecting shared grid sizes.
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
from deletion. A direct read can detect a malformed record before the
watch catches up. This includes reads that verify a deletion or fetch a
record too large for the watch. The store verifies delayed updates before
clearing quarantine. The same attachment receives the repaired record or a
subsequent deletion. When an attach or update reads a repaired record directly,
the store checks late watch updates against the server even if the repair
restored the exact contents of the last good record.

During reconnect or a watch reset, both the catalogue and device store
wait for a complete snapshot before running queued operations. They resume
in order on the current connection, so a queued create chooses its name
from the recovered catalogue. Invalidating the connection
discards late reads from that connection and clears the watch revision
before notifying subscribers. A watch reset on the same connection keeps
the revision of an in-flight read so the replacement snapshot cannot
overwrite a newer restore.
Closing the store stops queued writes and prevents new requests after a
pending read. A write already sent can still commit on the server.
If the connection drops during a large tab upload, the client discards
the staged upload handle before it can reach the new connection.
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

A device watch can trail several tab changes. The device store ignores
updates older than a confirmed read or write on the same connection,
even when the contents match. Both the device store and workspace catalogue
accept an inline value with a later revision on the same connection, even
when the watch skips the exact write acknowledgement. When the order is
unclear, the device store checks conflicting updates against the server
before removing a tab.
If a direct read finds the device record gone, the store clears stale
tab membership. A newer watch update arriving during the read takes
precedence so that a restored tab keeps its selection. A successful
read clears a verification error for that device even when the operation
requires no write. Warnings for other keys remain visible.

Attached browsers apply layout changes from the catalogue watch in place.
They match surviving panes by stable resource reference, so moving a pane
preserves its content and local focus. Reordering an unfocused tab or stack
group keeps the same child visible, even before the group first receives
focus. If a peer closes the last focused pane of a split inside that tab,
the remaining panes stay visible. A surviving pane in the active tab
receives keyboard focus when its focused sibling closes or is parked.
This also applies while a terminal is still launching or another tab
takes the closed pane's path in the same update. If a web pane inherits
focus, YAS keeps its keyboard shortcuts active until the user clicks into
the page. A focused control outside the layout keeps focus.
When two browsers initialize an empty workspace, a terminal chosen
automatically by one browser cannot replace a pane the other has filled or
reserved for a command, or reopen a terminal it has parked. This holds even
when the launcher and its first assignment arrive in separate watch updates.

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
or during a save. Dragging or snapping along one axis preserves peer
edits on the other axis. Concurrent edits to the same coordinate or dimension
keep the local value. If a floating window is
replaced in its slot, a pending drag of the old window leaves the new
window in place, even if it reused the old bounds or the same save tiles
another window. Switching modes preserves concurrent font changes. Reordering
tabs within a floating group preserves the drag. Replacing the whole group
discards it. If two clients float opposite sides of a split, the frame
follows the window that ends up floating. When clients restore the same
window in the same slot, moves and resizes merge against the window's
parked bounds. Matching the occupant alone does not confirm a pending move.
Further drags preserve an unsaved resize even when its width matches
that of the previous occupant. If both clients float the same pane,
subsequent drags also preserve the first unsaved bounds.

Tiling a floating window preserves concurrent moves of frames that kept
their paths. Switching between floating and tiled modes also preserves
independent resizes within a split that kept its panes. If tiling moves
an entire group to another slot, its internal divider moves with it.
Replacing a group preserves concurrent resizes of the parent split.
When both clients move tabs between groups, a single matching tab
cannot transfer the old group's bounds to a different frame. The browser
merges the group's internal dividers separately from its outer frame.
If both clients tile the last floating window beside a single pane, a
divider drag on one client survives the other client's tiling operation,
including when the same save changes a terminal's font. Moving a pane
between slots keeps both divider weights from the new split.
When two clients tile different windows, both the frame positions and
their assignments must match to confirm a move. If both clients shift a
window into the same slot, the browser compares subsequent drags with
that window's last known position. This also applies when both clients
tile the same window while another pane replacement is pending.

When a peer moves a tab between floating frames, the browser keeps pointer
capture and stacking order with the frame that retained the most panes.
For a tie, it prefers matching bounds, then the same floating or tiled mode.
If the frames still tie, the browser prefers the frame whose panes stayed
together over one whose panes split across several destinations.
A peer changing a terminal's font or command leaves a drag on its divider
or floating frame active.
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
Two swaps can leave identical font sizes in every pane. A later font edit
still follows the terminal through a watch update or save retry.
When both clients tile windows, subsequent divider changes follow the
moved group. Each terminal keeps its own settings even if it joins a
larger tab group.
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
finish against their original workspace. The queue uses each save's
returned layout to merge remaining edits, even after the watch stops.
Only the active attachment can change the error and retry action shown
for its edits. Layout saves, device reattachment and changes to individual
remotes have independent retries.
The browser shows the most recent failure first. Toggling a remote again
supersedes its previous retry as soon as the new change is queued.
If reattaching the current workspace fails, the browser keeps it open
for retry, even if a concurrent switch also fails. An explicit detach or a
successful switch to another workspace still wins. Detaching or deleting
the selected workspace clears its saved selection before opening the
neighbor, so a failed switch cannot bring it back on reload.
If the catalogue is still checking the only remaining tab, the browser
looks up that tab directly. Deletion also cancels a pending reattach
retry, even if a concurrent switch failed.
The browser picks the next visible tab to the right, then the closest on
the left. It remembers the original order when a local write delays a
detach from another browser. A quarantined workspace without a usable
record keeps its slot until repair. A local close also takes precedence
over an earlier attach still waiting to finish. When several tabs close in
quick succession, the browser skips neighbors with a close already queued.
If the last queued close fails, the browser restores the surviving tab
only if it is still attached and the user hasn't selected another workspace.
If opening a neighbor fails, Retry uses the original tab order and skips
any tabs that have since closed.
Parked placements merge by resource reference, so restoring one window
keeps the saved frame of a window parked by a peer.

The store reuses cached documents when the watch reports the same content
hash and size. It checks a missing watch entry or a conflicting update
of uncertain order against the server before replacing a pending write.
If verification fails, the pending write stays protected on the next
watch update. If a workspace reappears while a lookup is confirming
deletion, the store verifies the new entry before
detaching subscribers. This also covers a restore of the original bytes.
A direct read during attachment or a fetch for a metadata-only watch
entry can return a newer revision with exactly the same bytes. The store
verifies intermediate edits and deletions until the watch reaches that
revision, even if the browser detaches in the meantime.
The store remembers up to 4,096 IDs for deleted workspaces and evicted
workspaces with pending writes. It verifies these IDs when they reappear,
since a delayed watch can still show a deleted workspace or an older
layout after detach.

A terminal, surface or editor tab can reach the workspace watch before its
own catalogue or registry. The receiving browser reserves that pane while
allowing other panes to open and close. Once the layout is mounted, a slow
remote cannot delay removal of a closed terminal or window on a ready
connection. Arrow keys and Tab shortcuts can move focus out of a reserved
pane and skip other unresolved panes. Users can move a focused pane or
toggle floating mode while it waits for a terminal launch or a watched view.
A center drop on a reserved pane groups the new view with the pending one.
A missing tab keeps its pane until the registry entry arrives or the pane is
reassigned or removed. A pending lookup follows the tab as it moves.
If the lookup misses a large web tab, the browser reads it again when the
registry reports its metadata. Replacing a connection starts a fresh lookup
even if the remote name and generation match. If the registry watch fails
to open or closes, the browser retries up to five times. A complete snapshot
or a new connection resets the retry count. Once the watch supplies the tab,
the browser can save edits without
waiting for the lookup. Resolving a tab from the registry leaves its recency
and other open views unchanged.
Parked previews stay mounted during peer resizes, pane moves and local
terminal launches. When a peer moves a floating window or reorders dock
cards, the iframe follows its host even if its size stays the same.
While parked, its iframe cannot take keyboard focus on window wake.
A parked web page keeps its iframe while a restore
waits for the tab registry or the registry watch recovers. Only live
registry entries can resolve new panes. Each host keeps its last complete
tab list across reconnects, including deletions received before a reset.
Exhausting watch retries leaves existing dock previews mounted.
Closing a preview while its pane awaits a lookup releases that pane.
A late lookup result cannot reopen the closed view. The browser sends opens
and closes for each tab in order, so closing a tab during an upload still
removes its registration. This ordering also applies to opens and closes
queued before the initial handshake. Changes to other protocol families
keep that ordering intact. A new connection or a reset of the KV family
starts a fresh queue. Other tabs can update independently.
Cycling skips tabs that are waiting for confirmation of a local close.
Opening a reserved tab locally fills its existing pane. A peer closing the
tab removes its fallback dock entry once a complete registry snapshot shows
the tab is gone, even if a pending lookup returns the old entry later.
The dock keeps a locally closed tab hidden until a complete registry
snapshot or delta reaches the KV revision of the delete. While the watch
recovers, a fresh read after the delete commits can resolve a peer's
reopened tab. A delayed layout or registration cannot bring back the
closed tab. A peer can reopen the
tab even if a watch reset hides the intervening delete and both
registrations have the same timestamp. The dock compares the watch revision
with the registration revision from a local open or a successful lookup.
If these overlap, it keeps the newer revision regardless of reply order.
An older snapshot or delayed delete cannot hide a restored preview. A newer
snapshot removes a closed preview even when the watch missed both its
registration and deletion. Only revisions from the same server boot can
invalidate a lookup. For opens and closes started before the handshake,
the dock learns the boot from the first reply or complete snapshot. YAS
publishes the boot ID at handshake completion, even if the terminal and
surface catalogues are still loading. After a restart, the dock retains its
previous snapshot until the first complete snapshot arrives.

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
selection.
Moving a newly arrived window makes its placement explicit. If the
automatic split is still saving or its save failed, the next edit keeps
the chosen position. Other arrivals in the same batch still follow peer
placement decisions.

Discrete edits publish after the current UI turn. During a resize, the
browser sends the latest geometry at most once per 50 ms. Peer updates
preserve the resize deadline while panes are remapped. If a peer opens
a tab that is still loading at the deadline, the browser sends the pending
resize using the peer's saved pane references. Hiding or detaching the
workspace flushes that edit immediately. This also covers edits made while
a pane waits for its resource or a terminal launch. The browser leaves out
panes reserved for launches and keeps the references of unresolved panes.
If a pane is still unresolved after one second, for example because its
remote is connecting, the browser saves the other edits in the same way.
That deadline also covers edits made while an earlier resize is waiting
for its own timer.
During the initial lookup this deadline applies only to divider edits
that still match the saved panes and assignments.
If the stored result of a save differs from the layout the browser predicted,
the browser checks the latest attached layout. A delayed save response
cannot undo a newer change from the watch.

Initial hydration and terminal creation hold back incomplete layouts.
When leaving a workspace during its initial restore, the browser can still
save a divider adjustment if the pane paths and assignments match the
stored layout after removing local reservations.
Incoming edits also merge against that shared layout. The browser puts
empty launch panes back around the edited panes while their paths still
match. If a peer removes the destination, the new terminal uses the
updated layout when it finishes launching.

Tiled and floating command panes reserve their destinations while
launching, even when a hidden pane needs fallback dimensions. Completing
a launch preserves a newer tab selection or solo choice. If creation
fails, the browser removes the empty command pane. A failed split returns
focus to the pane that requested it, even if a peer moved that pane in
the meantime, unless the user has already moved focus.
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
a peer moves it during the drag. A touch drag keeps the view under the
initial press and drops on the pane under the finger at release.
If the peer parks the dragged view, a center drop still groups it with
the target, even while the target is waiting for its resource.
If a peer restores a dragged dock item, a center
drop moves that existing pane into the target group. The browser uses
the target's bounds at drop time, even if a peer resized it during the drag.
This also applies to floating groups. A center drop on a floating pane
opens a new frame if the dock item is still parked.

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
absent-key CAS. Simultaneous tabs select the winner. Once the claim starts,
the browser removes a candidate only if the first claim confirms another
workspace won and the user never selected the candidate. If the reply is
lost, the browser keeps the workspace even when a retry finds an empty
device. Another tab may already have opened and closed that workspace.
Retry resumes a failed initial claim or attachment unless a newer
selection supersedes it.
If the claim commits during a reconnect, the browser waits for the
refreshed device list before selecting the workspace.
If the catalogue confirms that the first candidate has been deleted,
Retry creates a fresh workspace before claiming the device.
An existing empty device record is intentional
and reopens the session manager without creating another Default. New sessions
start with no active remotes; home is implicit.
