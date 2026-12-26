use std::collections::BTreeMap;
use std::path::PathBuf;
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use yas_git::native::{
    self, BlameRecord, DiffRecord, DiffRequest, Endpoint, LogRequest, PatchRecord, PatchRequest,
    PatchResult, ReflogRecord, StateEvent, StateRecord, Status, WorktreeRecord,
};
use yas_git::{Cancel, StateOptions};

struct Repository(PathBuf);

impl Repository {
    fn new() -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(1);
        let path = std::env::temp_dir().join(format!(
            "yas-git-native-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::create_dir_all(&path).unwrap();
        // Git reports canonical worktree paths. macOS exposes its temporary
        // directory through `/var`, which resolves to `/private/var`, so keep
        // the fixture path in the same form on every platform.
        let repository = Self(std::fs::canonicalize(path).unwrap());
        repository.git(&["init", "-q"]);
        repository.git(&["config", "user.name", "YAS Test"]);
        repository.git(&["config", "user.email", "yas@example.invalid"]);
        repository
    }

    fn git(&self, args: &[&str]) -> String {
        // Compare with Git's built-in diff and default fetch behavior even
        // when the developer has configured external tools or custom flags.
        let output = Command::new("git")
            .env(
                "GIT_CONFIG_GLOBAL",
                if cfg!(windows) { "NUL" } else { "/dev/null" },
            )
            .args(args)
            .current_dir(&self.0)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "git {args:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8_lossy(&output.stdout).trim().to_owned()
    }

    fn remote_path(&self) -> String {
        let path = self.0.to_str().unwrap();
        // Git parses remote paths as URLs. A Windows canonical path starts
        // with `\\?\`, which Git mistakes for an SSH host instead of a drive.
        #[cfg(windows)]
        let path = path
            .strip_prefix(r"\\?\")
            .unwrap_or(path)
            .replace('\\', "/");
        path.to_owned()
    }

    fn write(&self, path: &str, bytes: &[u8]) {
        let path = self.0.join(path);
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        std::fs::write(path, bytes).unwrap();
    }

    fn commit(&self, message: &str) {
        self.git(&["add", "."]);
        self.git(&["commit", "-q", "-m", message]);
    }

    fn commit_at(&self, seconds: u64, message: &str) {
        let date = format!("{seconds} +0000");
        let status = Command::new("git")
            .args(["commit", "-q", "--allow-empty", "-m", message])
            .env(
                "GIT_CONFIG_GLOBAL",
                if cfg!(windows) { "NUL" } else { "/dev/null" },
            )
            .env("GIT_AUTHOR_DATE", &date)
            .env("GIT_COMMITTER_DATE", &date)
            .current_dir(&self.0)
            .status()
            .unwrap();
        assert!(status.success());
    }

    fn worktree_watches(&self) -> Vec<PathBuf> {
        // gix discovery simplifies Windows verbatim paths, while the fixture
        // uses canonical paths. Compare the same spelling on both sides.
        yas_git::debug_worktree_watches(&self.0.join(".git"))
            .unwrap()
            .into_iter()
            .map(|path| std::fs::canonicalize(path).unwrap())
            .collect()
    }

    /// Waits for the engine to arm or disarm `dir`. The status snapshot can
    /// reflect an index written after its pass reconciled the watch set, so
    /// the set catches up on the pass that index event triggers.
    fn wait_for_watch(&self, dir: &str, armed: bool) {
        let path = self.0.join(dir);
        let held = yas_git::debug_wait_worktree_watches(
            &self.0.join(".git"),
            std::time::Duration::from_secs(5),
            |watches| {
                watches
                    .iter()
                    .any(|watch| std::fs::canonicalize(watch).is_ok_and(|watch| watch == path))
                    == armed
            },
        );
        assert!(
            held,
            "worktree watch on {dir} never became armed={armed} within 5 s"
        );
    }
}

impl Drop for Repository {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn path(value: &str) -> Vec<Vec<u8>> {
    value
        .split('/')
        .map(|part| part.as_bytes().to_vec())
        .collect()
}

fn open(repository: &Repository) -> (yas_git::RepoHandle, native::Oid) {
    let (handle, info) = native::open_path(&repository.0).unwrap();
    assert_eq!(info.object_format, native::ObjectFormat::Sha1);
    let resolved = handle.native_resolve("HEAD", &Cancel::default()).unwrap();
    (handle, resolved.tips[0])
}

fn resolve(handle: &yas_git::RepoHandle, spec: &str) -> native::Oid {
    handle
        .native_resolve(spec, &Cancel::default())
        .unwrap()
        .tips[0]
}

struct StateStream {
    handle: yas_git::StateHandle,
    events: std::sync::mpsc::Receiver<StateEvent>,
}

impl StateStream {
    fn new(repository: &yas_git::RepoHandle, options: StateOptions) -> Self {
        let (sender, events) = std::sync::mpsc::channel();
        let handle = repository
            .start_native_state(options, Box::new(move |event| sender.send(event).is_ok()));
        Self { handle, events }
    }

    fn status(&self) -> BTreeMap<String, (u8, u8)> {
        let StateEvent::Snapshot { state_id, records } = self
            .events
            .recv_timeout(Duration::from_secs(5))
            .expect("state snapshot timed out")
        else {
            panic!("state engine closed unexpectedly")
        };
        self.handle.ack(state_id);
        records
            .into_iter()
            .filter_map(|record| match record {
                StateRecord::Status {
                    path,
                    index_status,
                    worktree_status,
                    ..
                } => Some((
                    path.iter()
                        .map(|part| String::from_utf8_lossy(part))
                        .collect::<Vec<_>>()
                        .join("/"),
                    (index_status, worktree_status),
                )),
                _ => None,
            })
            .collect()
    }
}

fn status_options(untracked: bool, ignored: bool) -> StateOptions {
    StateOptions {
        status: true,
        untracked,
        ignored,
        refs_latency: Duration::from_millis(5),
        status_latency: Duration::from_millis(5),
        ..Default::default()
    }
}

#[test]
fn semantic_reads_cover_log_tree_and_blob() {
    let repository = Repository::new();
    repository.write("src/main.rs", b"fn main() {}\n");
    repository.commit("first");
    let (handle, head) = open(&repository);
    let cancel = Cancel::default();
    let log = handle
        .native_log(
            &LogRequest {
                flags: 0,
                limit: 16,
                path: Vec::new(),
                tips: vec![head],
                hides: Vec::new(),
            },
            &cancel,
        )
        .unwrap();
    assert!(log.records.iter().any(|record| matches!(
        record,
        native::LogRecord::Commit { message, .. } if message == b"first"
    )));
    let tree = handle
        .native_tree(head, &path("src"), &[], &cancel)
        .unwrap();
    let blob = tree
        .records
        .iter()
        .find_map(|record| match record {
            native::TreeRecord::Entry { object, name, .. } if name == b"main.rs" => Some(*object),
            _ => None,
        })
        .unwrap();
    assert_eq!(
        handle.native_blob(blob, None, 0, 1024, 0).unwrap().bytes,
        b"fn main() {}\n"
    );
    assert_eq!(
        handle
            .native_blob(head, Some(&path("src/main.rs")), 0, 1024, 0)
            .unwrap()
            .bytes,
        b"fn main() {}\n"
    );
}

#[test]
fn path_reads_stop_at_gitlinks_even_if_the_commit_is_local() {
    let repository = Repository::new();
    repository.write("src/file", b"parent\n");
    repository.commit("base");
    let local = repository.git(&["rev-parse", "HEAD"]);
    // A linked worktree can share the parent's object database, while
    // a submodule's commit usually lives only in its own repository.
    for (name, id) in [("linked", local), ("external", "a".repeat(40))] {
        repository.git(&["update-index", "--add", "--cacheinfo", "160000", &id, name]);
    }
    repository.git(&["commit", "-qm", "gitlinks"]);
    let (handle, head) = open(&repository);
    let cancel = Cancel::default();
    for name in ["linked", "external"] {
        for (file, expected) in [
            (format!("{name}/src"), Status::NotFound),
            (name.to_owned(), Status::WrongType),
        ] {
            let file = path(&file);
            assert_eq!(
                handle
                    .native_tree(head, &file, &[], &cancel)
                    .unwrap_err()
                    .status,
                expected
            );
            assert_eq!(
                handle
                    .native_blob(head, Some(&file), 0, 1024, 0)
                    .unwrap_err()
                    .status,
                expected
            );
            assert_eq!(
                handle
                    .native_blame(head, &file, 1, 16, 0, &cancel)
                    .unwrap_err()
                    .status,
                expected
            );
        }
    }
}

#[test]
fn semantic_diff_patch_and_index_have_no_packet_round_trip() {
    let repository = Repository::new();
    repository.write("file.txt", b"old\n");
    repository.commit("base");
    let (handle, head) = open(&repository);
    repository.write("file.txt", b"new\n");
    let cancel = Cancel::default();
    let diff = handle
        .native_diff(
            &DiffRequest {
                flags: 0,
                rename_threshold: 0,
                old: Endpoint::Commit(head),
                new: Endpoint::Worktree,
                path: Vec::new(),
                after: Vec::new(),
            },
            &cancel,
        )
        .unwrap();
    assert!(diff.records.iter().any(|record| matches!(
        record,
        DiffRecord::Entry { new_path: Some(value), .. } if value == &path("file.txt")
    )));
    let patch = handle
        .native_patch(
            &PatchRequest {
                flags: 0,
                context_lines: 3,
                rename_threshold: 0,
                old: Endpoint::Commit(head),
                new: Endpoint::Worktree,
                path: path("file.txt"),
                max_bytes: 64 * 1024,
                after: Vec::new(),
                after_position: 0,
                after_offset: 0,
                after_snapshot: 0,
            },
            &cancel,
        )
        .unwrap();
    let PatchResult::Structured(records) = patch else {
        panic!("expected a structured patch")
    };
    assert!(records.iter().any(|record| matches!(record,
        PatchRecord::File { new_path: Some(value), .. } if value == &path("file.txt")
    )));
    assert!(records.iter().any(|record| matches!(record,
        PatchRecord::Row { old_text, new_text, .. }
            if old_text == b"old" && new_text == b"new"
    )));
    assert!(
        !handle
            .native_index(&[], &[], &cancel)
            .unwrap()
            .records
            .is_empty()
    );
}

fn patch_request(old: Endpoint, new: Endpoint) -> PatchRequest {
    PatchRequest {
        flags: 0,
        context_lines: 3,
        rename_threshold: 0,
        old,
        new,
        path: vec![],
        max_bytes: 0,
        after: vec![],
        after_position: 0,
        after_offset: 0,
        after_snapshot: 0,
    }
}

fn patch_page(handle: &yas_git::RepoHandle, request: &PatchRequest) -> Vec<PatchRecord> {
    let PatchResult::Structured(records) = handle
        .native_patch_page(request, 4096, 4 * 1024 * 1024, &Cancel::default())
        .unwrap()
    else {
        panic!("expected structured rows")
    };
    records
}

#[test]
fn text_patch_does_not_report_a_partial_change_set_as_complete() {
    let repository = Repository::new();
    repository.write("a", b"first\n");
    repository.write("b", b"second\n");
    repository.commit("base");
    let (handle, head) = open(&repository);
    let mut request = patch_request(Endpoint::Empty, Endpoint::Commit(head));
    request.flags = 1 << 6; // TEXT
    let page = |req: &PatchRequest| handle.native_patch_page(req, 16, 1024, &Cancel::default());
    let PatchResult::Text(full) = page(&request).unwrap() else {
        panic!()
    };
    let header = b"diff --git a/b ";
    let second = full
        .windows(header.len())
        .position(|w| w == header)
        .unwrap();
    for limit in [second, full.len() - 1] {
        request.max_bytes = limit as u32;
        assert_eq!(
            page(&request).unwrap_err().status,
            Status::ResourceExhausted
        );
    }
    request.max_bytes = full.len() as u32;
    assert_eq!(page(&request).unwrap(), PatchResult::Text(full));
    // A structured cursor must not turn a suffix into a complete text patch.
    request.after = path("a");
    assert_eq!(page(&request).unwrap_err().status, Status::Invalid);
}

#[test]
fn text_patch_does_not_replace_over_limit_text_with_a_binary_marker() {
    let repository = Repository::new();
    repository.write("a", &[b'x'; 1024]);
    repository.commit("base");
    let (mut handle, head) = open(&repository);
    std::sync::Arc::make_mut(&mut handle.budgets).blob_max = 512;
    let mut request = patch_request(Endpoint::Empty, Endpoint::Commit(head));
    request.flags = 1 << 6; // TEXT
    assert_eq!(
        handle
            .native_patch(&request, &Cancel::default())
            .unwrap_err()
            .status,
        Status::ResourceExhausted
    );

    // A pure rename is fully described without reading the large blob.
    repository.git(&["mv", "a", "b"]);
    repository.commit("rename");
    request.old = Endpoint::Commit(head);
    request.new = Endpoint::Commit(resolve(&handle, "HEAD"));
    request.flags |= 1; // RENAMES
    let PatchResult::Text(text) = handle.native_patch(&request, &Cancel::default()).unwrap() else {
        panic!()
    };
    assert_eq!(
        String::from_utf8(text).unwrap().trim_end(),
        repository.git(&["diff", "-M", "HEAD^", "HEAD"])
    );
}

#[test]
fn text_patch_skips_blob_reads_for_exact_renames_and_mode_changes() {
    let repository = Repository::new();
    repository.write("a", b"move\n");
    repository.write("b", b"executable\n");
    repository.commit("base");
    repository.git(&["mv", "a", "c"]);
    repository.git(&["update-index", "--chmod=+x", "b"]);
    let expected = repository.git(&["diff", "--cached", "--full-index"]);
    // Simulate a partial clone. The index and trees alone describe
    // this patch, even if neither blob is locally available.
    for spec in [":b", ":c"] {
        let id = repository.git(&["rev-parse", spec]);
        let (dir, name) = id.split_at(2);
        std::fs::rename(
            repository.0.join(".git/objects").join(dir).join(name),
            repository.0.join(".git").join(name),
        )
        .unwrap();
    }
    let (handle, head) = open(&repository);
    let mut request = patch_request(Endpoint::Commit(head), Endpoint::Index);
    request.flags = 1 | (1 << 6); // RENAMES | TEXT
    let PatchResult::Text(patch) = handle.native_patch(&request, &Cancel::default()).unwrap()
    else {
        panic!()
    };
    assert_eq!(String::from_utf8(patch).unwrap().trim_end(), expected);
}

#[test]
fn text_patch_checks_oversized_worktree_adds_and_deletes_before_reading_them() {
    let repository = Repository::new();
    repository.git(&["commit", "-qm", "base", "--allow-empty"]);
    let (handle, _) = open(&repository);
    const SIZE: usize = 2 * 1024 * 1024;
    repository.write("file", &vec![b'x'; SIZE]);
    for (old, new) in [
        (Endpoint::Index, Endpoint::Worktree),
        (Endpoint::Worktree, Endpoint::Index),
    ] {
        let mut request = patch_request(old, new);
        request.flags = (1 << 1) | (1 << 6); // UNTRACKED | TEXT
        request.max_bytes = 1024;
        let before = thread_read_count();
        assert_eq!(
            handle
                .native_patch(&request, &Cancel::default())
                .unwrap_err()
                .status,
            Status::ResourceExhausted
        );
        if let (Some(before), Some(after)) = (before, thread_read_count()) {
            assert!(
                after - before < SIZE as u64,
                "read {} bytes",
                after - before
            );
        }
    }

    // A binary patch may be much smaller than its input.
    repository.write("file", &vec![0; SIZE]);
    let mut request = patch_request(Endpoint::Index, Endpoint::Worktree);
    request.flags = (1 << 1) | (1 << 6); // UNTRACKED | TEXT
    request.max_bytes = 1024;
    let PatchResult::Text(patch) = handle.native_patch(&request, &Cancel::default()).unwrap()
    else {
        panic!()
    };
    assert!(patch.ends_with(b"Binary files /dev/null and b/file differ\n"));
}

#[test]
fn text_patch_counts_prefixes_and_missing_newlines_for_one_sided_hunks() {
    let repository = Repository::new();
    repository.write("remove", b"first\nsecond");
    repository.commit("base");
    repository.git(&["rm", "-q", "remove"]);
    let mut bytes = vec![b'\n'; 4096];
    bytes.extend_from_slice(b"last");
    repository.write("add", &bytes);
    repository.git(&["add", "add"]);
    let (handle, head) = open(&repository);
    let mut request = patch_request(Endpoint::Commit(head), Endpoint::Index);
    request.flags = 1 << 6; // TEXT
    // Repository::git trims the final newline, so this is one byte short.
    request.max_bytes = repository.git(&["diff", "--cached", "--full-index"]).len() as u32;
    assert_eq!(
        handle
            .native_patch(&request, &Cancel::default())
            .unwrap_err()
            .status,
        Status::ResourceExhausted
    );
    request.max_bytes += 1;
    assert_index_patch(&repository, &handle, request);
}

#[test]
fn native_patch_defaults_to_configured_page_limits() {
    let repository = Repository::new();
    repository.write("a", b"first\nsecond\n");
    repository.commit("base");
    let (mut handle, head) = open(&repository);
    let request = patch_request(Endpoint::Empty, Endpoint::Commit(head));
    for (records, bytes) in [(2, 1024), (32, 96)] {
        let limits = std::sync::Arc::make_mut(&mut handle.budgets);
        limits.entries_max = records;
        limits.bytes_max = bytes;
        let PatchResult::Structured(page) =
            handle.native_patch(&request, &Cancel::default()).unwrap()
        else {
            panic!()
        };
        assert!(matches!(page.as_slice(), [
            PatchRecord::File { .. },
            PatchRecord::Row { new_line: 1, .. },
            PatchRecord::Cursor { after, position: 1, .. }
        ] if after == &path("a")));
    }
}

#[test]
fn patch_page_never_skips_a_file_when_only_its_header_fits() {
    let repository = Repository::new();
    repository.write("a", b"first\n");
    repository.write("b", b"second\n");
    repository.commit("base");
    let (handle, head) = open(&repository);
    let cancel = Cancel::default();
    let mut request = patch_request(Endpoint::Empty, Endpoint::Commit(head));
    let page =
        |request: &PatchRequest, limit| handle.native_patch_page(request, limit, 1024, &cancel);
    // A header by itself cannot advance past a file with pending rows.
    assert_eq!(
        page(&request, 1).unwrap_err().status,
        Status::ResourceExhausted
    );
    let PatchResult::Structured(first) = page(&request, 3).unwrap() else {
        panic!()
    };
    assert!(matches!(first.as_slice(), [
        PatchRecord::File { .. },
        PatchRecord::Row { new_text, .. },
        PatchRecord::Cursor { after, position: 0, offset: 0, snapshot: 0 },
    ] if new_text == b"first" && after == &path("a")));
    request.after = path("a");
    let PatchResult::Structured(second) = page(&request, 3).unwrap() else {
        panic!()
    };
    assert!(matches!(second.as_slice(), [
        PatchRecord::File { .. },
        PatchRecord::Row { new_text, .. },
    ] if new_text == b"second"));
}

#[test]
fn patch_page_uses_wire_lengths_for_paths_and_base_ids() {
    let repository = Repository::new();
    repository.write("dir/%", b"x\n");
    repository.commit("base");
    let (handle, head) = open(&repository);
    let cancel = Cancel::default();
    let page = |old, bytes| {
        let request = patch_request(old, Endpoint::Commit(head));
        handle.native_patch_page(&request, 8, bytes, &cancel)
    };

    // File metadata and raw path (20 + 10), then one highlighted byte
    // (32 + 8 + 1). The engine escapes '%' internally as '%25'.
    assert_eq!(
        page(Endpoint::Empty, 70).unwrap_err().status,
        Status::ResourceExhausted
    );
    let PatchResult::Structured(records) = page(Endpoint::Empty, 71).unwrap() else {
        panic!()
    };
    assert!(matches!(records.as_slice(), [
        PatchRecord::File { new_path: Some(name), .. },
        PatchRecord::Row { fragment: None, new_text, .. }
    ] if name == &path("dir/%") && new_text == b"x"));

    // A SHA-1 base record has an 8-byte envelope and a 24-byte object ID.
    let PatchResult::Structured(records) = page(Endpoint::MergeBase(head), 32).unwrap() else {
        panic!()
    };
    assert_eq!(records, [PatchRecord::Base(head)]);
}

fn inline_patch(
    handle: &yas_git::RepoHandle,
    request: &PatchRequest,
    inline_bytes: usize,
) -> Result<Vec<PatchRecord>, native::Failure> {
    let delivery = native::QueryDelivery {
        inline_bytes,
        transfer_bytes: 0,
    };
    let PatchResult::Structured(records) =
        handle.native_patch_page_for_delivery(request, 8, 1024, delivery, &Cancel::default())?
    else {
        panic!()
    };
    Ok(records)
}

#[test]
fn inline_patch_reserves_the_cursor_for_the_row_it_sends() {
    let repository = Repository::new();
    repository.write("a", b"x\nabcdefghijklmnopqrstuvwxyz0123456789\ntail\n");
    repository.commit("base");
    let (handle, head) = open(&repository);
    let mut request = patch_request(Endpoint::Empty, Endpoint::Commit(head));
    // Path "a" costs five bytes in the header and again in the cursor.
    let first = inline_patch(&handle, &request, 25 + 41 + 21).unwrap();
    assert!(matches!(first.as_slice(), [
        PatchRecord::File { .. },
        PatchRecord::Row { new_line: 1, fragment: None, new_text, .. },
        PatchRecord::Cursor { position: 1, offset: 0, .. },
    ] if new_text == b"x"));
    request.after = path("a");
    request.after_position = 1;
    // A fragment needs another 16 bytes of cursor metadata.
    let second = inline_patch(&handle, &request, 25 + 44 + 8 + 3 + 37).unwrap();
    assert!(matches!(second.as_slice(), [
        PatchRecord::File { .. },
        PatchRecord::Row { fragment: Some((0, true)), new_text, .. },
        PatchRecord::Cursor { position: 1, offset: 3, .. },
    ] if new_text == b"abc"));
    // The final fragment of this row can use the regular cursor again.
    request.after_offset = 3;
    let third = inline_patch(&handle, &request, 25 + 44 + 8 + 33 + 21).unwrap();
    assert!(matches!(third.as_slice(), [
        PatchRecord::File { .. },
        PatchRecord::Row { fragment: Some((3, false)), new_text, .. },
        PatchRecord::Cursor { position: 2, offset: 0, .. },
    ] if new_text == b"defghijklmnopqrstuvwxyz0123456789"));
}

#[test]
fn inline_patch_spends_cursor_space_on_a_complete_last_row() {
    let repository = Repository::new();
    repository.write("a", &[b'x'; 100]);
    repository.commit("base");
    let (handle, head) = open(&repository);
    let mut request = patch_request(Endpoint::Empty, Endpoint::Commit(head));

    // File header, full row, one span, and 100 text bytes. There is no
    // cursor on the last page, even if a shorter fragment would fit.
    let full = 25 + 32 + 8 + 100;
    let page = inline_patch(&handle, &request, full).unwrap();
    assert!(matches!(page.as_slice(), [
        PatchRecord::File { .. },
        PatchRecord::Row { fragment: None, new_text, .. },
    ] if new_text.len() == 100));

    // One byte short, the page must reserve the full fragment cursor.
    let first = inline_patch(&handle, &request, full - 1).unwrap();
    assert!(matches!(first.as_slice(), [
        PatchRecord::File { .. },
        PatchRecord::Row { fragment: Some((0, true)), new_text, .. },
        PatchRecord::Cursor { offset: 50, position: 0, .. },
    ] if new_text.len() == 50));
    request.after = path("a");
    request.after_offset = 50;
    let tail = inline_patch(&handle, &request, 25 + 44 + 8 + 50).unwrap();
    assert!(matches!(tail.as_slice(), [
        PatchRecord::File { .. },
        PatchRecord::Row { fragment: Some((50, false)), new_text, .. },
    ] if new_text.len() == 50));
}

#[test]
fn inline_patch_spends_cursor_space_on_a_final_header() {
    for (bytes, chmod) in [
        (&b""[..], false),
        (&b"\0binary"[..], false),
        (&b"mode"[..], true),
    ] {
        let repository = Repository::new();
        repository.write("b", bytes);
        repository.commit("base");
        repository.write("a", b"x\n");
        repository.git(&["add", "a"]);
        let (handle, head) = open(&repository);
        let old = if chmod {
            repository.git(&["update-index", "--chmod=+x", "b"]);
            Endpoint::Commit(head)
        } else {
            Endpoint::Empty
        };
        let request = patch_request(old, Endpoint::Index);
        let full = 25 + 41 + if chmod { 30 } else { 25 };
        let page = inline_patch(&handle, &request, full).unwrap();
        assert!(matches!(page.as_slice(), [
            PatchRecord::File { .. },
            PatchRecord::Row { .. },
            PatchRecord::File { new_path: Some(last), .. },
        ] if last == &path("b")));
        let short = inline_patch(&handle, &request, full - 1).unwrap();
        assert!(
            matches!(short.last(), Some(PatchRecord::Cursor { after, .. }) if after == &path("a"))
        );
    }
}

#[test]
fn inline_patch_can_fit_a_shorter_tail_in_place_of_a_long_cursor() {
    let repository = Repository::new();
    repository.write(&"a".repeat(24), b"x\n");
    repository.write("b", b"");
    repository.commit("base");
    let (handle, head) = open(&repository);
    let request = patch_request(Endpoint::Empty, Endpoint::Commit(head));
    // The entire second file takes only 25 bytes, less than the first
    // file's 44-byte cursor. Check both sides of the no-cursor boundary.
    let page = |inline_bytes| inline_patch(&handle, &request, inline_bytes);
    assert_eq!(
        page(48 + 41 + 24).unwrap_err().status,
        Status::ResourceExhausted
    );
    let records = page(48 + 41 + 25).unwrap();
    assert!(matches!(records.as_slice(), [
        PatchRecord::File { .. },
        PatchRecord::Row { .. },
        PatchRecord::File { new_path: Some(last), .. },
    ] if last == &path("b")));
}

#[test]
fn patch_keeps_the_last_resumable_prefix_across_a_long_path() {
    let repository = Repository::new();
    for name in ["a", "bbb", "c"] {
        repository.write(name, b"x\ny\n");
    }
    repository.commit("base");
    let (handle, head) = open(&repository);
    let request = patch_request(Endpoint::Empty, Endpoint::Commit(head));
    let page = |request: &PatchRequest, max_records, max_cursor_bytes, transfer_cursor_bytes| {
        let limits = native::ListingLimits {
            max_records,
            can_encode_path: |_| true,
            max_cursor_bytes,
            transfer_cursor_bytes,
            delivery: native::QueryDelivery {
                inline_bytes: 64,
                transfer_bytes: 1024,
            },
        };
        let PatchResult::Structured(records) = handle
            .native_patch_with_limits(request, limits, 1024, &Cancel::default())
            .unwrap()
        else {
            panic!()
        };
        records
    };
    // Both row and whole-file cursors need 21 bytes for "a", 23 for "bbb".
    for (cap, transfer) in [(21, 64), (64, 21)] {
        for records in [5, 6] {
            let first = page(&request, records, cap, transfer);
            assert!(matches!(first.as_slice(), [
                PatchRecord::File { .. }, PatchRecord::Row { .. }, PatchRecord::Row { .. },
                PatchRecord::Cursor { after, position: 0, .. },
            ] if after == &path("a")));
            let mut resume = request.clone();
            resume.after = path("a");
            let tail = page(&resume, 6, cap, transfer);
            assert_eq!(tail.len(), 6);
            assert!(
                matches!(&tail[0], PatchRecord::File { new_path: Some(p), .. } if p == &path("bbb"))
            );
        }
    }
    // A long path inside a complete page needs no cursor of its own.
    let complete = page(&request, 9, 21, 21);
    assert_eq!(complete.len(), 9);
    assert!(!matches!(complete.last(), Some(PatchRecord::Cursor { .. })));
}

#[test]
fn patch_paging_respects_the_merge_base_walk_budget() {
    let repository = Repository::new();
    repository.write("a", b"before\n");
    repository.commit("base");
    repository.write("a", b"after\n");
    repository.commit("head");
    let (mut handle, head) = open(&repository);
    let old = resolve(&handle, "HEAD^");
    std::sync::Arc::make_mut(&mut handle.budgets).walk_max = 1;
    let request = patch_request(Endpoint::MergeBase(old), Endpoint::Commit(head));
    assert_eq!(
        handle
            .native_patch_page(&request, 8, 1024, &Cancel::default())
            .unwrap_err()
            .status,
        Status::ResourceExhausted
    );
}

#[test]
fn patch_pages_resume_across_a_104_mib_commit_blob() {
    use std::io::{BufWriter, Write};

    let repository = Repository::new();
    let mut line = vec![b'x'; 1024];
    line[1023] = b'\n';
    const ROWS: u32 = 104 * 1024;
    let mut file = BufWriter::new(std::fs::File::create(repository.0.join("large")).unwrap());
    for _ in 0..ROWS {
        file.write_all(&line).unwrap();
    }
    drop(file);
    repository.commit("large");
    let (handle, head) = open(&repository);
    let mut request = patch_request(Endpoint::Empty, Endpoint::Commit(head));
    let mut rows = 0;
    loop {
        let records = patch_page(&handle, &request);
        assert!(matches!(
            records.first(),
            Some(PatchRecord::File { binary: false, .. })
        ));
        let mut more = false;
        for record in records.into_iter().skip(1) {
            match record {
                PatchRecord::Row {
                    new_line, new_text, ..
                } => {
                    rows += 1;
                    assert_eq!(new_line, rows);
                    assert_eq!(new_text, &line[..1023]);
                }
                PatchRecord::Cursor {
                    after,
                    position,
                    offset: 0,
                    snapshot: 0,
                } => {
                    assert!(position > request.after_position);
                    assert_eq!(position, u64::from(rows));
                    request.after = after;
                    request.after_position = position;
                    more = true;
                }
                _ => panic!("unexpected patch record"),
            }
        }
        if !more {
            break;
        }
    }
    assert_eq!(rows, ROWS);
}

#[test]
fn diff_rejects_an_incomplete_untracked_scan() {
    let repository = Repository::new();
    repository.git(&["read-tree", "--empty"]);
    repository.write("a", b"one");
    repository.write("b", b"two");
    let (mut handle, _) = native::open_path(&repository.0).unwrap();
    std::sync::Arc::make_mut(&mut handle.budgets).untracked_scan_max = 1;
    let request = DiffRequest {
        flags: 1 << 1, // UNTRACKED
        rename_threshold: 0,
        old: Endpoint::Empty,
        new: Endpoint::Worktree,
        path: Vec::new(),
        after: Vec::new(),
    };
    assert_eq!(
        handle
            .native_diff(&request, &Cancel::default())
            .unwrap_err()
            .status,
        Status::ResourceExhausted
    );
}

#[test]
fn patch_paging_uses_client_limits_and_a_fresh_worktree_on_restart() {
    let repository = Repository::new();
    repository.git(&["read-tree", "--empty"]);
    for index in 0..40 {
        repository.write(&format!("file-{index:02}"), b"one\ntwo\n");
    }
    let (mut handle, _) = native::open_path(&repository.0).unwrap();
    let budgets = std::sync::Arc::make_mut(&mut handle.budgets);
    budgets.untracked_scan_max = 2;
    budgets.entries_max = 2;
    budgets.bytes_max = 2;
    budgets.blob_max = 2;
    let mut request = patch_request(Endpoint::Empty, Endpoint::Worktree);
    request.flags = 1 << 1; // UNTRACKED
    request.max_bytes = 100;
    let first = patch_page(&handle, &request);
    assert!(matches!(
        first.last(),
        Some(PatchRecord::Cursor { position: 1, .. })
    ));
    // Both starts issue the same cursor. The abandoned page must not
    // supply the second row to a fresh read of a different version.
    repository.write("file-00", b"new\nend\n");
    let mut rows = 0;
    loop {
        let records = patch_page(&handle, &request);
        for record in &records {
            if let PatchRecord::Row { new_text, .. } = record {
                assert_eq!(
                    new_text.as_slice(),
                    if rows == 0 {
                        b"new"
                    } else if rows == 1 {
                        b"end"
                    } else if rows % 2 == 0 {
                        b"one"
                    } else {
                        b"two"
                    }
                );
                rows += 1;
            }
        }
        let Some(PatchRecord::Cursor {
            after,
            position,
            offset: 0,
            snapshot: 0,
        }) = records.last()
        else {
            break;
        };
        assert_ne!((&request.after, request.after_position), (after, *position));
        request.after = after.clone();
        request.after_position = *position;
        request.max_bytes = 1024;
    }
    assert_eq!(rows, 80);
}

// On Linux, count this thread's reads independently of parallel tests.
fn thread_read_count() -> Option<u64> {
    let io = std::fs::read_to_string("/proc/thread-self/io").ok()?;
    io.lines()
        .find_map(|line| line.strip_prefix("rchar: ")?.parse().ok())
}

#[cfg(unix)]
#[test]
fn worktree_patches_follow_git_executable_bit_rules() {
    use std::os::unix::fs::PermissionsExt;
    let repository = Repository::new();
    let chmod = |path: &str, mode| {
        std::fs::set_permissions(
            repository.0.join(path),
            std::fs::Permissions::from_mode(mode),
        )
        .unwrap();
    };
    repository.git(&["config", "core.filemode", "true"]);
    repository.write("plain", b"before\n");
    repository.write("script", b"script\n");
    chmod("script", 0o755);
    repository.commit("base");
    let request = patch_request(Endpoint::Index, Endpoint::Worktree);
    let (handle, _) = open(&repository);
    chmod("plain", 0o655);
    assert!(repository.git(&["diff", "--raw"]).is_empty());
    assert!(patch_page(&handle, &request).is_empty());

    chmod("plain", 0o755);
    chmod("script", 0o644);
    assert_eq!(patch_page(&handle, &request).len(), 2);
    // Repository opens share their configuration while a handle is alive.
    drop(handle);
    repository.git(&["config", "core.filemode", "false"]);
    let (handle, _) = open(&repository);
    assert!(repository.git(&["diff", "--raw"]).is_empty());
    assert!(patch_page(&handle, &request).is_empty());
    repository.write("plain", b"after\n");
    let mut text = request;
    text.flags = 1 << 6; // TEXT
    let PatchResult::Text(patch) = handle.native_patch(&text, &Cancel::default()).unwrap() else {
        panic!()
    };
    assert_eq!(
        String::from_utf8_lossy(&patch).trim_end(),
        repository.git(&["diff", "--full-index"])
    );
}

#[test]
fn worktree_patch_reads_symlinks_checked_out_as_plain_files() {
    let repository = Repository::new();
    repository.git(&["config", "core.symlinks", "false"]);
    repository.write("link", b"target");
    repository.git(&["add", "link"]);
    let id = repository.git(&["rev-parse", ":link"]);
    repository.git(&["update-index", "--cacheinfo", "120000", &id, "link"]);
    repository.git(&["commit", "-qm", "base"]);
    let (handle, _) = open(&repository);
    let request = patch_request(Endpoint::Index, Endpoint::Worktree);
    assert!(repository.git(&["diff", "--raw"]).is_empty());
    assert!(patch_page(&handle, &request).is_empty());
    repository.write("link", b"different");
    assert!(matches!(patch_page(&handle, &request).as_slice(), [
        PatchRecord::File { status: b'M', .. },
        PatchRecord::Row { old_text, new_text, .. }
    ] if old_text == b"target" && new_text == b"different"));
}

#[test]
fn patch_under_a_former_gitlink_does_not_need_the_submodule_commit() {
    let repository = Repository::new();
    // The submodule commit lives outside the parent object database.
    repository.git(&[
        "update-index",
        "--add",
        "--cacheinfo",
        "160000",
        &"a".repeat(40),
        "dep",
    ]);
    repository.git(&["commit", "-qm", "submodule"]);
    repository.git(&["rm", "--cached", "dep"]);
    repository.write("dep/child", b"vendored\n");
    repository.git(&["add", "dep/child"]);
    assert_eq!(
        repository.git(&["diff", "--cached", "--name-status", "--", "dep/child"]),
        "A\tdep/child"
    );
    let (handle, head) = open(&repository);
    let mut request = patch_request(Endpoint::Commit(head), Endpoint::Index);
    request.path = path("dep/child");
    assert!(matches!(patch_page(&handle, &request).as_slice(), [
        PatchRecord::File { status: b'A', new_path: Some(name), .. },
        PatchRecord::Row { new_text, .. },
    ] if name == &path("dep/child") && new_text == b"vendored"));
}

#[test]
fn patch_keeps_nested_checkouts_out_of_the_parent_untracked_walk() {
    let repository = Repository::new();
    repository.write("mixed/tracked", b"parent\n");
    repository.commit("base");
    let id = repository.git(&["rev-parse", "HEAD"]);
    repository.git(&["worktree", "add", "-q", "--detach", "linked", "HEAD"]);
    repository.git(&["init", "-q", "unborn"]);
    repository.write("unborn/child", b"nested\n");
    // The parent already tracks a file inside mixed. Its siblings
    // still count as untracked, but Git metadata never does.
    repository.git(&["init", "-q", "mixed"]);
    repository.write("mixed/sibling", b"outer\n");
    assert_eq!(
        repository.git(&["status", "--porcelain", "--untracked-files=all"]),
        "?? linked/\n?? mixed/sibling\n?? unborn/"
    );
    let (mut handle, _) = open(&repository);
    std::sync::Arc::make_mut(&mut handle.budgets).patch_scan_max = 12;
    let mut request = patch_request(Endpoint::Index, Endpoint::Worktree);
    request.flags = 1 << 1; // UNTRACKED
    assert!(matches!(patch_page(&handle, &request).as_slice(), [
        PatchRecord::File { status: b'A', new_path: Some(linked), .. },
        PatchRecord::Row { new_text: commit, .. },
        PatchRecord::File { status: b'A', new_path: Some(sibling), .. },
        PatchRecord::Row { new_text: content, .. },
        PatchRecord::File { status: b'A', new_path: Some(unborn), .. },
    ] if linked == &path("linked") && commit == format!("Subproject commit {id}").as_bytes()
        && sibling == &path("mixed/sibling") && content == b"outer"
        && unborn == &path("unborn")));
    for file in ["linked/mixed/tracked", "unborn/child", "mixed/.git/config"] {
        request.path = path(file);
        assert!(patch_page(&handle, &request).is_empty());
    }
    let status = StateStream::new(&handle, status_options(true, false)).status();
    assert_eq!(
        status,
        BTreeMap::from([
            ("linked".to_string(), (b'?', b'?')),
            ("mixed/sibling".to_string(), (b'?', b'?')),
            ("unborn".to_string(), (b'?', b'?')),
        ])
    );

    request.flags |= 1 << 6; // TEXT
    request.path = path("unborn");
    assert_eq!(
        handle
            .native_patch(&request, &Cancel::default())
            .unwrap_err()
            .status,
        Status::NotFound
    );
    request.path = path("linked");
    let PatchResult::Text(patch) = handle.native_patch(&request, &Cancel::default()).unwrap()
    else {
        panic!()
    };
    repository.git(&["add", "linked"]);
    assert_eq!(
        String::from_utf8_lossy(&patch).trim_end(),
        repository.git(&["diff", "--cached", "--full-index"])
    );
}

#[cfg(unix)]
#[test]
fn patch_ignores_untracked_sockets_and_keeps_symlinks() {
    let repository = Repository::new();
    repository.write("tracked", b"before\n");
    repository.commit("base");
    let (handle, _) = open(&repository);
    let _socket = std::os::unix::net::UnixListener::bind(repository.0.join("s")).unwrap();
    std::os::unix::fs::symlink("s", repository.0.join("link")).unwrap();
    repository.write("tracked", b"after\n");
    let mut request = patch_request(Endpoint::Index, Endpoint::Worktree);
    request.flags = 1 << 1; // UNTRACKED
    assert!(matches!(patch_page(&handle, &request).as_slice(), [
        PatchRecord::File { new_path: Some(link), .. },
        PatchRecord::Row { new_text: target, .. },
        PatchRecord::File { new_path: Some(tracked), .. },
        PatchRecord::Row { new_text, .. }
    ] if link == &path("link") && target == b"s"
        && tracked == &path("tracked") && new_text == b"after"));
}

#[cfg(unix)]
#[test]
fn patch_reports_the_loss_of_a_tracked_file_replaced_by_a_socket() {
    let repository = Repository::new();
    repository.write("a", b"before\n");
    repository.commit("base");
    let (handle, _) = open(&repository);
    let name = repository.0.join("a");
    std::fs::remove_file(&name).unwrap();
    let _socket = std::os::unix::net::UnixListener::bind(name).unwrap();
    let request = patch_request(Endpoint::Index, Endpoint::Worktree);
    assert!(matches!(patch_page(&handle, &request).as_slice(), [
        PatchRecord::File { status: b'D', old_path: Some(old), new_path: None, .. },
        PatchRecord::Row { old_text, new_line: 0, .. }
    ] if old == &path("a") && old_text == b"before"));
}

#[test]
fn skipped_worktree_files_keep_their_index_contents() {
    let repository = Repository::new();
    repository.write("file", b"before\n");
    repository.commit("base");
    repository.write("file", b"staged\n");
    repository.git(&["add", "file"]);
    repository.git(&["update-index", "--skip-worktree", "file"]);
    std::fs::remove_file(repository.0.join("file")).unwrap();
    let (handle, head) = open(&repository);

    assert!(repository.git(&["diff"]).is_empty());
    let request = patch_request(Endpoint::Index, Endpoint::Worktree);
    assert!(patch_page(&handle, &request).is_empty());
    let request = patch_request(Endpoint::Commit(head), Endpoint::Worktree);
    assert!(matches!(patch_page(&handle, &request).as_slice(), [
        PatchRecord::File { status: b'M', .. },
        PatchRecord::Row { old_text, new_text, .. },
    ] if old_text == b"before" && new_text == b"staged"));
    let state = StateStream::new(&handle, status_options(true, false));
    assert_eq!(state.status()["file"], (b'M', b' '));
    // Outside sparse checkout an explicit skip flag still applies on disk.
    repository.write("file", b"edited\n");
    let request = patch_request(Endpoint::Index, Endpoint::Worktree);
    assert!(patch_page(&handle, &request).is_empty());
    assert!(repository.git(&["diff"]).is_empty());
}

#[test]
fn sparse_checkout_compares_files_restored_outside_the_cone() {
    for mode in ["--no-sparse-index", "--sparse-index"] {
        let repository = Repository::new();
        repository.write("in/file", b"inside\n");
        repository.write("out/nested/file", b"before\n");
        repository.write("out/other", b"excluded\n");
        repository.commit("base");
        repository.git(&["sparse-checkout", "set", "--cone", mode, "in"]);
        let (handle, _) = open(&repository);
        // An editor can recreate this tracked file before another Git
        // command has a chance to refresh the SKIP_WORKTREE flags.
        repository.write("out/nested/file", b"after\n");
        let mut request = patch_request(Endpoint::Index, Endpoint::Worktree);
        for filter in [Vec::new(), path("out/nested/file")] {
            request.path = filter;
            for flags in [0, 1 << 1] {
                request.flags = flags;
                assert!(matches!(patch_page(&handle, &request).as_slice(), [
                    PatchRecord::File { status: b'M', new_path: Some(name), .. },
                    PatchRecord::Row { old_text, new_text, .. }
                ] if name == &path("out/nested/file") && old_text == b"before" && new_text == b"after"));
            }
        }
        let state = StateStream::new(&handle, status_options(false, false));
        assert_eq!(state.status()["out/nested/file"], (b' ', b'M'));
        assert_eq!(repository.git(&["diff", "--name-only"]), "out/nested/file");
    }
}

#[test]
fn sparse_index_preserves_crlf_in_restored_auto_text_files() {
    let repository = Repository::new();
    let name = "out/nested/file";
    let content = b"old\r\ncontext\r\n";
    repository.write(".gitattributes", b"out/** -text\n");
    repository.write("in/file", b"inside\n");
    repository.write(name, content);
    repository.commit("base");
    repository.write(".gitattributes", b"out/** text=auto\n");
    repository.commit("auto text");
    repository.git(&["sparse-checkout", "set", "--cone", "--sparse-index", "in"]);
    assert!(
        repository
            .git(&["ls-files", "--sparse"])
            .lines()
            .any(|entry| entry == "out/")
    );
    let (handle, _) = open(&repository);

    // Restore the file before Git has expanded the sparse directory.
    repository.write(name, content);
    let request = patch_request(Endpoint::Index, Endpoint::Worktree);
    assert!(patch_page(&handle, &request).is_empty());

    repository.write(name, b"changed\r\ncontext\r\n");
    let mut added = patch_request(Endpoint::Empty, Endpoint::Worktree);
    added.path = path(name);
    assert!(matches!(patch_page(&handle, &added).as_slice(), [
        PatchRecord::File { .. },
        PatchRecord::Row { new_text, .. },
        PatchRecord::Row { .. },
    ] if new_text == b"changed\r"));
    let mut text = request;
    text.flags = 1 << 6; // TEXT
    let PatchResult::Text(patch) = handle.native_patch(&text, &Cancel::default()).unwrap() else {
        panic!()
    };
    assert_eq!(
        String::from_utf8_lossy(&patch).trim_end(),
        repository.git(&["diff", "--full-index"])
    );
}

#[test]
fn sparse_index_uses_attributes_in_excluded_directories() {
    let repository = Repository::new();
    repository.write("in/file", b"inside\n");
    repository.write("out/.gitattributes", b"nested/file text\n");
    repository.write("out/nested/file", b"first\nsecond\n");
    repository.commit("base");
    repository.git(&["sparse-checkout", "set", "--cone", "--sparse-index", "in"]);
    let (handle, _) = open(&repository);
    repository.write("out/nested/file", b"first\r\nsecond\r\n");
    let mut request = patch_request(Endpoint::Index, Endpoint::Worktree);
    assert!(patch_page(&handle, &request).is_empty());

    // An attribute file on disk still takes precedence over its indexed version.
    repository.write("out/.gitattributes", b"nested/file -text\n");
    request.path = path("out/nested/file");
    assert!(matches!(patch_page(&handle, &request).as_slice(), [
        PatchRecord::File { .. },
        PatchRecord::Row { new_text, .. },
        PatchRecord::Row { .. }
    ] if new_text == b"first\r"));
    std::fs::remove_file(repository.0.join("out/.gitattributes")).unwrap();
    assert!(repository.git(&["diff"]).is_empty());
}

#[test]
fn sparse_index_keeps_untracked_nested_checkouts_separate() {
    let repository = Repository::new();
    repository.write("in/file", b"inside\n");
    repository.write("out/nested/file", b"first\n");
    repository.commit("base");
    repository.git(&["sparse-checkout", "set", "--cone", "--sparse-index", "in"]);
    let (handle, _) = open(&repository);
    repository.git(&["init", "-q", "out/other"]);
    repository.write("out/other/child", b"new\n");
    let mut request = patch_request(Endpoint::Index, Endpoint::Worktree);
    request.flags = 1 << 1; // UNTRACKED
    assert!(matches!(patch_page(&handle, &request).as_slice(), [
        PatchRecord::File { status: b'A', new_path: Some(p), .. }
    ] if p == &path("out/other")));
    request.path = path("out/other/child");
    assert!(patch_page(&handle, &request).is_empty());
    assert_eq!(
        repository.git(&["status", "--porcelain", "--untracked-files=all"]),
        "?? out/other/"
    );
}

#[test]
fn sparse_index_directories_compare_as_their_tracked_files() {
    let repository = Repository::new();
    repository.write("excluded/nested/file", b"before\n");
    repository.write("included/file", b"included\n");
    repository.commit("base");
    repository.write("excluded/nested/file", b"after\n");
    repository.commit("next");
    repository.git(&[
        "sparse-checkout",
        "set",
        "--cone",
        "--sparse-index",
        "included",
    ]);
    let (handle, head) = open(&repository);
    let base = resolve(&handle, "HEAD^");
    for endpoint in [Endpoint::Index, Endpoint::Worktree] {
        let request = patch_request(Endpoint::Commit(head), endpoint);
        assert!(patch_page(&handle, &request).is_empty());
        let mut request = patch_request(Endpoint::Commit(base), endpoint);
        for filter in [
            Vec::new(),
            path("excluded"),
            path("excluded/nested"),
            path("excluded/nested/file"),
        ] {
            request.path = filter;
            assert!(matches!(patch_page(&handle, &request).as_slice(), [
                PatchRecord::File { status: b'M', new_path: Some(name), .. },
                PatchRecord::Row { old_text, new_text, .. },
            ] if name == &path("excluded/nested/file") && old_text == b"before" && new_text == b"after"));
        }
    }
}

#[test]
fn sparse_index_enumeration_resumes_inside_an_excluded_directory() {
    let repository = Repository::new();
    repository.write("excluded/nested/a", b"first\n");
    repository.write("excluded/z", b"second\n");
    repository.write("included/file", b"included\n");
    repository.commit("base");
    repository.git(&[
        "sparse-checkout",
        "set",
        "--cone",
        "--sparse-index",
        "included",
    ]);
    let (mut handle, _) = open(&repository);
    std::sync::Arc::make_mut(&mut handle.budgets).entries_max = 1;
    let read = |filter: &[Vec<u8>], after: &[Vec<u8>]| {
        handle
            .native_index(filter, after, &Cancel::default())
            .unwrap()
            .records
    };
    let mut after = Vec::new();
    for file in ["excluded/nested/a", "excluded/z", "included/file"] {
        let page = read(&[], &after);
        let skipped = file.starts_with("excluded/");
        assert!(matches!(&page[0], native::IndexRecord::Entry {
            path: name, skip_worktree, mode: 0o100644, stage: 0, ..
        } if name == &path(file) && *skip_worktree == skipped));
        if skipped {
            assert!(
                matches!(&page[1..], [native::IndexRecord::Cursor(name)] if name == &path(file))
            );
            assert_eq!(read(&path(file), &[]), page[..1]);
            after = path(file);
        } else {
            assert_eq!(page.len(), 1);
        }
    }
}

#[test]
fn patch_defers_large_worktree_text_until_its_page() {
    let repository = Repository::new();
    // Even CRLF normalization cannot shrink this file to its old size.
    repository.write(".gitattributes", b"b text\n");
    repository.write("a", b"one\n");
    repository.write("b", b"two\n");
    repository.commit("base");
    let (handle, _) = open(&repository);
    repository.write("a", b"one changed\n");
    const SIZE: usize = 8 * 1024 * 1024;
    repository.write("b", &vec![b'x'; SIZE]);
    let mut request = patch_request(Endpoint::Index, Endpoint::Worktree);
    // Stop at the record limit, or with room for just a file header
    // under either the remaining record count or byte budget.
    const RAW: u16 = 1 << 5;
    for (flags, records, bytes) in [(RAW, 2, 1024), (0, 2, 1024), (0, 3, 1024), (0, 4, 144)] {
        request.flags = flags;
        let before = thread_read_count();
        let PatchResult::Structured(first) = handle
            .native_patch_page(&request, records, bytes, &Cancel::default())
            .unwrap()
        else {
            panic!()
        };
        if let (Some(before), Some(after)) = (before, thread_read_count()) {
            assert!(
                after - before < SIZE as u64,
                "read {} bytes",
                after - before
            );
        }
        assert!(matches!(first.last(), Some(PatchRecord::Cursor {
            after, position: 0, ..
        }) if after == &path("a")));
    }
    request.after = path("a");
    let second = patch_page(&handle, &request);
    assert!(matches!(&second[1], PatchRecord::Row {
        fragment: Some((0, true)), old_text, new_text, ..
    } if old_text == b"two" && !new_text.is_empty() && new_text.iter().all(|&b| b == b'x')));
}

#[test]
fn patch_ignores_only_whitespace_changes_to_line_endings() {
    let repository = Repository::new();
    repository.write("file", b"before\rspace\nold\nlast\n");
    repository.commit("base");
    let (handle, head) = open(&repository);
    repository.write("file", b"before space\nold\nlast");
    repository.git(&["add", "file"]);
    let mut request = patch_request(Endpoint::Commit(head), Endpoint::Index);
    assert!(!patch_page(&handle, &request).is_empty());
    for (flags, git_flag) in [(1 << 3, "-b"), (1 << 4, "-w")] {
        request.flags = flags;
        assert!(repository.git(&["diff", "--cached", git_flag]).is_empty());
        assert!(patch_page(&handle, &request).is_empty());
    }
    // Git uses the new spelling of ignored whitespace in hunk context.
    repository.write("file", b"before space\nnew\nlast");
    repository.git(&["add", "file"]);
    for (flags, git_flag) in [(1 << 3, "-b"), (1 << 4, "-w")] {
        request.flags = flags | (1 << 6); // TEXT
        let PatchResult::Text(patch) = handle.native_patch(&request, &Cancel::default()).unwrap()
        else {
            panic!()
        };
        assert_eq!(
            String::from_utf8_lossy(&patch).trim_end(),
            repository.git(&["diff", "--cached", "--full-index", git_flag])
        );
    }
}

#[test]
fn patch_keeps_unterminated_whitespace_lines_aligned() {
    let repository = Repository::new();
    repository.write("a", b"first\n  ");
    repository.write("b", b"first\n");
    repository.commit("base");
    repository.write("a", b"first\nsecond\n");
    repository.write("b", b"first\n\t");
    repository.git(&["add", "a", "b"]);
    let (handle, head) = open(&repository);
    for flags in [1 << 3, 1 << 4] {
        // IGNORE_SPACE_CHANGE and IGNORE_ALL_SPACE ignore whitespace,
        // but adding or replacing a whole line still counts.
        let mut request = patch_request(Endpoint::Commit(head), Endpoint::Index);
        request.flags = flags;
        assert!(matches!(patch_page(&handle, &request).as_slice(), [
            PatchRecord::File { .. },
            PatchRecord::Row { .. },
            PatchRecord::Row { old_line: 2, new_line: 2, old_text, new_text, .. },
            PatchRecord::File { .. },
            PatchRecord::Row { .. },
            PatchRecord::Row { old_line: 0, new_line: 2, .. },
        ] if old_text == b"  " && new_text == b"second"));
        assert_index_patch(&repository, &handle, request);
    }
}

#[test]
fn patch_raw_reads_crlf_content_when_git_considers_the_worktree_clean() {
    let repository = Repository::new();
    repository.write(".gitattributes", b"file text\n");
    repository.write("file", b"line\r\n");
    std::fs::File::options()
        .write(true)
        .open(repository.0.join("file"))
        .unwrap()
        .set_modified(std::time::UNIX_EPOCH + Duration::from_secs(1))
        .unwrap();
    repository.commit("base");
    let (handle, _) = open(&repository);
    let mut request = patch_request(Endpoint::Index, Endpoint::Worktree);
    assert!(patch_page(&handle, &request).is_empty());
    request.flags = 1 << 5; // RAW
    assert!(matches!(patch_page(&handle, &request).as_slice(), [
        PatchRecord::File { .. },
        PatchRecord::Row { old_text, new_text, .. },
    ] if old_text == b"line" && new_text == b"line\r"));
}

#[test]
fn text_patch_uses_only_rename_headers_for_an_exact_worktree_move() {
    let repository = Repository::new();
    repository.write("before", b"unchanged\n");
    repository.commit("base");
    let (handle, _) = open(&repository);
    std::fs::rename(repository.0.join("before"), repository.0.join("after")).unwrap();
    let mut request = patch_request(Endpoint::Index, Endpoint::Worktree);
    request.flags = 1 | (1 << 1) | (1 << 6); // RENAMES | UNTRACKED | TEXT
    request.rename_threshold = 50;
    let PatchResult::Text(patch) = handle.native_patch(&request, &Cancel::default()).unwrap()
    else {
        panic!()
    };
    repository.git(&["add", "."]);
    assert_eq!(
        String::from_utf8_lossy(&patch).trim_end(),
        repository.git(&["diff", "--cached", "--full-index", "-M50%"])
    );
}

#[test]
fn patch_scores_worktree_renames_after_eol_conversion() {
    let repository = Repository::new();
    repository.write(".gitattributes", b"*.txt text\n");
    repository.write("before.txt", b"one\ntwo\n");
    repository.commit("base");
    let (handle, _) = open(&repository);
    std::fs::remove_file(repository.0.join("before.txt")).unwrap();
    repository.write("after.txt", b"one\r\ntwo\r\n");

    for (old, new) in [
        (Endpoint::Index, Endpoint::Worktree),
        (Endpoint::Worktree, Endpoint::Index),
    ] {
        let mut request = patch_request(old, new);
        request.flags = 3; // RENAMES | UNTRACKED
        request.rename_threshold = 100;
        assert!(matches!(
            patch_page(&handle, &request).as_slice(),
            [PatchRecord::File {
                status: b'R',
                similarity_percent: 100,
                ..
            }]
        ));
        request.flags |= 1 << 5; // RAW
        assert!(
            !patch_page(&handle, &request)
                .iter()
                .any(|record| matches!(record, PatchRecord::File { status: b'R', .. }))
        );
    }
}

#[test]
fn patch_honors_core_autocrlf_and_explicit_text_opt_out() {
    for setting in ["true", "input"] {
        let repository = Repository::new();
        repository.git(&["config", "core.autocrlf", setting]);
        repository.write(".gitattributes", b"raw -text\n");
        repository.write("file", b"old\ncontext\n");
        repository.write("raw", b"old\ncontext\n");
        repository.commit("base");
        let (handle, _) = open(&repository);
        let mut request = patch_request(Endpoint::Index, Endpoint::Worktree);
        repository.write("file", b"old\r\ncontext\r\n");
        assert!(patch_page(&handle, &request).is_empty(), "{setting}");
        request.flags = 1 << 5; // RAW
        assert!(!patch_page(&handle, &request).is_empty(), "{setting}");
        assert!(repository.git(&["diff"]).is_empty());

        repository.write("file", b"new\r\ncontext\r\n");
        repository.write("raw", b"new\r\ncontext\r\n");
        request.flags = 1 << 6; // TEXT
        let PatchResult::Text(patch) = handle.native_patch(&request, &Cancel::default()).unwrap()
        else {
            panic!()
        };
        assert_eq!(
            String::from_utf8_lossy(&patch).trim_end(),
            repository.git(&["diff", "--full-index"]),
            "{setting}"
        );
    }
}

#[test]
fn patch_normalizes_worktree_eol_in_both_directions() {
    let repository = Repository::new();
    repository.write(".gitattributes", b"file text\n");
    repository.write("file", b"old\ncontext\n");
    repository.commit("base");
    let (handle, _) = open(&repository);
    for (old, new) in [
        (Endpoint::Index, Endpoint::Worktree),
        (Endpoint::Worktree, Endpoint::Index),
    ] {
        let request = patch_request(old, new);
        repository.write("file", b"old\r\ncontext\r\n");
        assert!(patch_page(&handle, &request).is_empty());
        let raw = PatchRequest {
            flags: 1 << 5,
            ..request.clone()
        };
        assert!(!patch_page(&handle, &raw).is_empty());
        repository.write("file", b"changed\r\ncontext\r\n");
        let page = patch_page(&handle, &request);
        let (before, after) = if old == Endpoint::Index {
            ("old", "changed")
        } else {
            ("changed", "old")
        };
        assert!(matches!(page.as_slice(), [
            PatchRecord::File { .. },
            PatchRecord::Row { old_text, new_text, .. },
            PatchRecord::Row { old_text: old_context, new_text: new_context, .. },
        ] if old_text == before.as_bytes() && new_text == after.as_bytes()
            && old_context == b"context" && new_context == b"context"));
    }
}

#[test]
fn patch_applies_text_rules_when_a_path_opts_out_of_a_filter() {
    let repository = Repository::new();
    repository.write(
        ".gitattributes",
        b"*.txt filter=external\na.txt -filter text\n",
    );
    repository.write("a.txt", b"before\n");
    repository.write("b.txt", b"before\n");
    repository.commit("base");
    let (handle, _) = open(&repository);
    let request = patch_request(Endpoint::Index, Endpoint::Worktree);
    repository.write("a.txt", b"before\r\n");
    assert!(patch_page(&handle, &request).is_empty());

    repository.write("a.txt", b"after\r\n");
    repository.write("b.txt", b"after\r\n");
    assert!(matches!(patch_page(&handle, &request).as_slice(), [
        PatchRecord::File { filtered: false, .. },
        PatchRecord::Row { new_text, .. },
        PatchRecord::File { filtered: true, .. },
    ] if new_text == b"after"));
}

#[cfg(unix)]
#[test]
fn patch_does_not_apply_clean_filters_to_symlink_targets() {
    use std::os::unix::fs::symlink;
    let repository = Repository::new();
    repository.write(".gitattributes", b"*.bin filter=custom\n");
    let link = repository.0.join("file.bin");
    symlink("before", &link).unwrap();
    repository.commit("base");
    let (handle, head) = open(&repository);
    std::fs::remove_file(&link).unwrap();
    symlink("after", &link).unwrap();
    let request = patch_request(Endpoint::Index, Endpoint::Worktree);
    assert!(matches!(patch_page(&handle, &request).as_slice(), [
        PatchRecord::File { filtered: false, .. },
        PatchRecord::Row { old_text, new_text, .. }
    ] if old_text == b"before" && new_text == b"after"));
    repository.git(&["add", "."]);
    assert_index_patch(
        &repository,
        &handle,
        patch_request(Endpoint::Commit(head), Endpoint::Index),
    );
}

#[test]
fn patch_checks_for_a_clean_filter_on_the_rename_source() {
    let repository = Repository::new();
    repository.write(".gitattributes", b"*.bin filter=custom\n");
    repository.write("old.bin", b"common line\nold\n");
    repository.commit("base");
    let (handle, head) = open(&repository);
    repository.git(&["rm", "old.bin"]);
    repository.write("new.txt", b"common line\nnew\n");
    repository.git(&["add", "."]);
    let mut request = patch_request(Endpoint::Commit(head), Endpoint::Index);
    request.flags = 1; // RENAMES
    request.rename_threshold = 50;
    assert!(matches!(
        patch_page(&handle, &request).as_slice(),
        [PatchRecord::File {
            status: b'R',
            filtered: true,
            ..
        }]
    ));
    let diff = handle
        .native_diff(
            &DiffRequest {
                flags: 1,
                rename_threshold: 50,
                old: request.old,
                new: request.new,
                path: vec![],
                after: vec![],
            },
            &Cancel::default(),
        )
        .unwrap();
    assert!(matches!(
        diff.records.as_slice(),
        [DiffRecord::Entry {
            status: b'R',
            filtered: true,
            ..
        }]
    ));
    request.flags |= 1 << 5; // RAW
    assert!(matches!(
        patch_page(&handle, &request).first(),
        Some(PatchRecord::File {
            filtered: false,
            ..
        })
    ));
}

#[test]
fn patch_auto_text_preserves_crlf_already_in_the_index() {
    let repository = Repository::new();
    repository.write(".gitattributes", b"file -text\n");
    repository.write("file", b"old\r\ncontext\r\n");
    repository.commit("base");
    repository.write(".gitattributes", b"file text=auto\n");
    repository.git(&["add", ".gitattributes"]);
    let (handle, _) = open(&repository);
    let forward = patch_request(Endpoint::Index, Endpoint::Worktree);
    let reverse = patch_request(Endpoint::Worktree, Endpoint::Index);
    // Force a content check even when the file is unchanged.
    std::fs::File::options()
        .write(true)
        .open(repository.0.join("file"))
        .unwrap()
        .set_modified(std::time::UNIX_EPOCH + Duration::from_secs(1))
        .unwrap();
    assert!(patch_page(&handle, &forward).is_empty());
    assert!(patch_page(&handle, &reverse).is_empty());
    assert!(repository.git(&["diff"]).is_empty());

    repository.write("file", b"changed\r\ncontext\r\n");
    // The index also governs EOL conversion when neither endpoint names it.
    let mut added = patch_request(Endpoint::Empty, Endpoint::Worktree);
    added.path = path("file");
    assert!(matches!(patch_page(&handle, &added).as_slice(), [
        PatchRecord::File { .. },
        PatchRecord::Row { new_text, .. },
        PatchRecord::Row { .. },
    ] if new_text == b"changed\r"));
    for request in [forward, reverse] {
        assert!(matches!(patch_page(&handle, &request).as_slice(), [
            PatchRecord::File { .. },
            PatchRecord::Row { .. },
            PatchRecord::Row { old_text, new_text, old_spans, new_spans, .. },
        ] if old_text == b"context\r" && new_text == old_text
            && old_spans.is_empty() && new_spans.is_empty()));
    }
}

fn assert_index_patch(
    repository: &Repository,
    handle: &yas_git::RepoHandle,
    mut request: PatchRequest,
) {
    request.flags |= 1 << 6; // TEXT
    let PatchResult::Text(patch) = handle.native_patch(&request, &Cancel::default()).unwrap()
    else {
        panic!()
    };
    assert_eq!(
        String::from_utf8_lossy(&patch).trim_end(),
        repository.git(&["diff", "--cached", "--full-index"])
    );
    let expected_tree = repository.git(&["write-tree"]);
    repository.write(".git/change.patch", &patch);
    repository.git(&["reset", "-q", "HEAD"]);
    repository.git(&["apply", "--cached", ".git/change.patch"]);
    assert_eq!(repository.git(&["write-tree"]), expected_tree);
}

#[test]
fn patch_renders_gitlinks_without_reading_submodule_objects() {
    let repository = Repository::new();
    let stage = |id: &str| {
        repository.git(&["update-index", "--add", "--cacheinfo", "160000", id, "dep"]);
    };
    let before = "a".repeat(40);
    let after = "b".repeat(40);
    stage(&before);
    repository.git(&["commit", "-qm", "base"]);
    stage(&after);

    let (handle, head) = open(&repository);
    let request = patch_request(Endpoint::Commit(head), Endpoint::Index);
    assert!(matches!(patch_page(&handle, &request).as_slice(), [
        PatchRecord::File { status: b'M', .. },
        PatchRecord::Row { old_text, new_text, .. },
    ] if old_text == format!("Subproject commit {before}").as_bytes()
        && new_text == format!("Subproject commit {after}").as_bytes()));
    assert_index_patch(&repository, &handle, request);
}

#[test]
fn patch_shows_a_worktree_file_replacing_a_gitlink() {
    let repository = Repository::new();
    let commit = "a".repeat(40);
    repository.git(&[
        "update-index",
        "--add",
        "--cacheinfo",
        "160000",
        &commit,
        "dep",
    ]);
    repository.git(&["commit", "-qm", "base"]);
    let (handle, _) = open(&repository);
    let mut request = patch_request(Endpoint::Index, Endpoint::Worktree);
    // An uninitialized submodule directory is clean.
    std::fs::create_dir(repository.0.join("dep")).unwrap();
    assert!(patch_page(&handle, &request).is_empty());
    std::fs::remove_dir(repository.0.join("dep")).unwrap();
    repository.write("dep", b"regular file\n");
    assert!(matches!(patch_page(&handle, &request).as_slice(), [
        PatchRecord::File { status: b'T', .. },
        PatchRecord::Row { old_text, new_text, .. },
    ] if old_text == format!("Subproject commit {commit}").as_bytes()
        && new_text == b"regular file"));

    request.flags = 1 << 6; // TEXT
    let PatchResult::Text(patch) = handle.native_patch(&request, &Cancel::default()).unwrap()
    else {
        panic!()
    };
    assert_eq!(
        String::from_utf8_lossy(&patch).trim_end(),
        repository.git(&["diff", "--full-index"])
    );
}

#[test]
fn patch_keeps_all_exact_renames_of_duplicate_objects() {
    let repository = Repository::new();
    let stage_link = |name: &str| {
        repository.git(&[
            "update-index",
            "--add",
            "--cacheinfo",
            "160000",
            &"a".repeat(40),
            name,
        ]);
    };
    for name in ["a", "b"] {
        repository.write(name, &[b'x'; 1024]);
    }
    repository.git(&["add", "a", "b"]);
    stage_link("one");
    stage_link("two");
    repository.git(&["commit", "-qm", "base"]);
    repository.git(&["mv", "a", "c"]);
    repository.git(&["mv", "b", "d"]);
    repository.git(&["update-index", "--remove", "one", "two"]);
    stage_link("new-one");
    stage_link("new-two");

    let (mut handle, head) = open(&repository);
    std::sync::Arc::make_mut(&mut handle.budgets).blob_max = 512;
    let mut request = patch_request(Endpoint::Commit(head), Endpoint::Index);
    request.flags = 1; // RENAMES
    for threshold in [0, 50] {
        request.rename_threshold = threshold;
        let records = patch_page(&handle, &request);
        assert_eq!(records.len(), 4);
        assert!(records.iter().all(|record| matches!(
            record,
            PatchRecord::File {
                status: b'R',
                similarity_percent: 100,
                ..
            }
        )));
    }
    // Falling back to a deletion and addition would exceed the blob limit.
    assert_index_patch(&repository, &handle, request);
}

#[test]
fn patch_does_not_pair_renames_across_file_types() {
    let repository = Repository::new();
    repository.write("a", b"target");
    repository.commit("base");
    let blob = repository.git(&["rev-parse", ":a"]);
    repository.git(&["rm", "-q", "--cached", "a"]);
    repository.git(&["update-index", "--add", "--cacheinfo", "120000", &blob, "b"]);
    let (handle, head) = open(&repository);
    let mut request = patch_request(Endpoint::Commit(head), Endpoint::Index);
    request.flags = 1; // RENAMES
    for threshold in [0, 50] {
        request.rename_threshold = threshold;
        assert!(matches!(
            patch_page(&handle, &request).as_slice(),
            [
                PatchRecord::File { status: b'D', .. },
                PatchRecord::Row { .. },
                PatchRecord::File { status: b'A', .. },
                PatchRecord::Row { .. }
            ]
        ));
    }
    assert_index_patch(&repository, &handle, request);
}

#[test]
fn text_patch_skips_a_million_short_lines_between_hunks() {
    let repository = Repository::new();
    let blank = "\n".repeat(1_000_000);
    let content = |a, b| format!("start\n{a}\nsecond heading\n{blank}{b}");
    repository.write("file", content("old", "tail").as_bytes());
    repository.commit("base");
    repository.write("file", content("new", "end").as_bytes());
    repository.git(&["add", "file"]);
    let (handle, head) = open(&repository);
    let mut request = patch_request(Endpoint::Commit(head), Endpoint::Index);
    request.flags = 1 << 6; // TEXT
    request.max_bytes = 512;
    let PatchResult::Text(patch) = handle.native_patch(&request, &Cancel::default()).unwrap()
    else {
        panic!()
    };
    let text = std::str::from_utf8(&patch).unwrap();
    assert!(text.contains(" start\n-old\n+new\n second heading\n"));
    let n = blank.len() + 1;
    assert!(text.contains(&format!("@@ -{n},4 +{n},4 @@ second heading\n")));
    assert!(
        text.ends_with("-tail\n\\ No newline at end of file\n+end\n\\ No newline at end of file\n")
    );
}

#[test]
fn text_patch_limits_long_hunk_headings_to_git_size() {
    let repository = Repository::new();
    let heading = "x".repeat(8192);
    let content = |a, b| format!("{heading}\n\n\n\n\n{a}\n\n\n\n\n\n\n\n\n{b}\n\n\n\n\n");
    repository.write("file", content(1, 3).as_bytes());
    repository.commit("base");
    repository.write("file", content(2, 4).as_bytes());
    repository.git(&["add", "file"]);
    let (handle, head) = open(&repository);
    let mut request = patch_request(Endpoint::Commit(head), Endpoint::Index);
    // Both changes fit with Git's 80-byte heading on each hunk.
    request.max_bytes = 512;
    assert_index_patch(&repository, &handle, request);
}

#[test]
fn text_patch_quotes_paths_for_git_apply() {
    let repository = Repository::new();
    repository.write("100%", b"content\n");
    repository.commit("base");
    repository.git(&["mv", "100%", "new %"]);
    repository.write("with spaces", b"other\n");
    #[cfg(unix)]
    repository.write("with\nnewline", b"newline\n");
    #[cfg(target_os = "linux")]
    {
        use std::os::unix::ffi::OsStrExt;
        let name = std::ffi::OsStr::from_bytes(b"with \xff");
        std::fs::write(repository.0.join(name), b"non-UTF-8\n").unwrap();
    }
    repository.git(&["add", "."]);
    let (handle, head) = open(&repository);
    let mut request = patch_request(Endpoint::Commit(head), Endpoint::Index);
    request.flags = 1; // RENAMES
    assert_index_patch(&repository, &handle, request);
}

#[test]
fn text_patch_replays_changes_between_gitlinks_symlinks_and_regular_files() {
    let repository = Repository::new();
    let stage = |mode: &str, id: &str, path: &str| {
        repository.git(&["update-index", "--add", "--cacheinfo", mode, id, path]);
    };
    let commit = "a".repeat(40);
    repository.write("empty", b"");
    repository.write("link", b"target");
    repository.git(&["add", "empty", "link"]);
    stage("160000", &commit, "dep");
    repository.git(&["commit", "-qm", "base"]);
    repository.write("dep", b"regular file\n");
    repository.git(&["add", "dep"]);
    stage("160000", &commit, "empty");
    // Use the same blob as a symlink target, even on platforms without symlinks.
    stage("120000", &repository.git(&["rev-parse", ":link"]), "link");

    let (handle, head) = open(&repository);
    let mut request = patch_request(Endpoint::Commit(head), Endpoint::Index);
    for flags in [0, 1 << 4] {
        // Default comparison and IGNORE_ALL_SPACE
        request.flags = flags;
        assert_eq!(
            patch_page(&handle, &request)
                .iter()
                .filter(|record| matches!(record, PatchRecord::File { status: b'T', .. }))
                .count(),
            3
        );
        assert_index_patch(&repository, &handle, request.clone());
    }
}

#[test]
fn binary_worktree_patches_apply_in_both_directions() {
    let repository = Repository::new();
    repository.write("tracked", b"\0before");
    repository.commit("base");
    let (handle, _) = open(&repository);
    repository.write("tracked", b"\0after");
    repository.write("untracked", b"\0new");
    for reverse in [false, true] {
        let mut request = if reverse {
            patch_request(Endpoint::Worktree, Endpoint::Index)
        } else {
            patch_request(Endpoint::Index, Endpoint::Worktree)
        };
        request.flags = (1 << 1) | (1 << 6) | (1 << 9); // UNTRACKED | TEXT | BINARY
        let PatchResult::Text(patch) = handle.native_patch(&request, &Cancel::default()).unwrap()
        else {
            panic!()
        };
        repository.write(".git/change.patch", &patch);
        let mut args = vec!["apply", "--cached"];
        if reverse {
            args.push("--reverse");
        }
        args.push(".git/change.patch");
        repository.git(&args);
        assert_eq!(repository.git(&["show", ":tracked"]).as_bytes(), b"\0after");
        assert_eq!(repository.git(&["show", ":untracked"]).as_bytes(), b"\0new");
        repository.git(&["reset", "-q", "HEAD"]);
    }
}

#[test]
fn patch_preserves_binary_crlf_under_auto_text() {
    let repository = Repository::new();
    repository.write(".gitattributes", b"*.bin text=auto\n");
    repository.write("file.bin", b"\0old\nvalue");
    repository.commit("base");
    let (handle, _) = open(&repository);
    let bytes = b"\0old\r\nvalue";
    repository.write("file.bin", bytes);
    for (old, new) in [
        (Endpoint::Index, Endpoint::Worktree),
        (Endpoint::Worktree, Endpoint::Index),
    ] {
        let mut request = patch_request(old, new);
        // IGNORE_SPACE_CHANGE and IGNORE_ALL_SPACE apply only to text.
        for flags in [0, 1 << 3, 1 << 4] {
            request.flags = flags;
            assert!(matches!(
                patch_page(&handle, &request).as_slice(),
                [PatchRecord::File { binary: true, .. }]
            ));
        }
    }

    let mut request = patch_request(Endpoint::Index, Endpoint::Worktree);
    request.flags = (1 << 4) | (1 << 6) | (1 << 9); // IGNORE_ALL_SPACE | TEXT | BINARY
    let PatchResult::Text(patch) = handle.native_patch(&request, &Cancel::default()).unwrap()
    else {
        panic!()
    };
    repository.write("change.patch", &patch);
    repository.git(&["apply", "--cached", "change.patch"]);
    assert_eq!(repository.git(&["show", ":file.bin"]).as_bytes(), bytes);
}

#[test]
fn patch_skips_large_worktree_binary_bodies_and_compares_equal_sizes() {
    let repository = Repository::new();
    let mut bytes = vec![0; 16384];
    repository.write("a", &bytes);
    repository.write("removed", b"removed\n");
    repository.commit("base");
    let (handle, _) = open(&repository);
    let mut request = patch_request(Endpoint::Index, Endpoint::Worktree);
    let overwrite = |bytes: &[u8]| {
        repository.write("a", bytes);
        // Force a stat mismatch even on coarse timestamp filesystems.
        std::fs::File::options()
            .write(true)
            .open(repository.0.join("a"))
            .unwrap()
            .set_modified(std::time::UNIX_EPOCH + Duration::from_secs(1))
            .unwrap();
    };
    overwrite(&bytes);
    assert!(patch_page(&handle, &request).is_empty());
    *bytes.last_mut().unwrap() = 1;
    overwrite(&bytes);
    assert!(matches!(
        patch_page(&handle, &request).as_slice(),
        [PatchRecord::File { binary: true, .. }]
    ));

    // Both the size-changed and untracked files are sparse. Scoring
    // possible renames must also stop at the binary prefix.
    const SIZE: u64 = 32 * 1024 * 1024;
    for path in ["a", "new"] {
        std::fs::File::create(repository.0.join(path))
            .unwrap()
            .set_len(SIZE)
            .unwrap();
    }
    std::fs::remove_file(repository.0.join("removed")).unwrap();
    request.flags = 3; // RENAMES | UNTRACKED
    request.rename_threshold = 50;
    let before = thread_read_count();
    let page = patch_page(&handle, &request);
    if let (Some(before), Some(after)) = (before, thread_read_count()) {
        assert!(after - before < SIZE, "read {} bytes", after - before);
    }
    assert!(matches!(
        page.as_slice(),
        [
            PatchRecord::File { binary: true, .. },
            PatchRecord::File { binary: true, .. },
            PatchRecord::File { binary: false, .. },
            PatchRecord::Row { .. }
        ]
    ));
}

#[test]
fn patch_pairs_tied_rename_sources_in_path_order_without_reusing_them() {
    let repository = Repository::new();
    for file in ["before/a", "before/b"] {
        repository.write(file, b"one\ntwo\n");
    }
    repository.commit("base");
    repository.git(&["rm", "-q", "-r", "before"]);
    repository.write("after/a", b"one\nxyz\n");
    repository.write("after/b", b"two\nabc\n");
    repository.git(&["add", "after"]);
    let (handle, head) = open(&repository);
    let mut request = patch_request(Endpoint::Commit(head), Endpoint::Index);
    request.flags = 1;
    request.rename_threshold = 50;
    let renames = patch_page(&handle, &request)
        .into_iter()
        .filter_map(|record| match record {
            PatchRecord::File {
                old_path: Some(old),
                new_path: Some(new),
                status: b'R',
                similarity_percent: 50,
                ..
            } => Some((old, new)),
            _ => None,
        })
        .collect::<Vec<_>>();
    assert_eq!(
        renames,
        [
            (path("before/a"), path("after/a")),
            (path("before/b"), path("after/b")),
        ]
    );
}

#[test]
fn patch_skips_plausible_rename_sources_for_binary_additions() {
    const SIZE: usize = 4 * 1024 * 1024;
    let repository = Repository::new();
    repository.write("a", b"before\n");
    repository.write("b", &vec![0; SIZE]);
    repository.commit("base");
    repository.write("a", b"after\n");
    std::fs::remove_file(repository.0.join("b")).unwrap();
    repository.write("c", &vec![b'x'; SIZE]);
    let (handle, _) = open(&repository);
    // In reverse, "b" is a binary addition. Even though the sizes
    // match, there is no need to read "c" while paging through "a".
    let mut request = patch_request(Endpoint::Worktree, Endpoint::Index);
    request.flags = 3; // RENAMES | UNTRACKED
    request.rename_threshold = 50;
    let before = thread_read_count();
    let PatchResult::Structured(page) = handle
        .native_patch_page(&request, 2, 1024, &Cancel::default())
        .unwrap()
    else {
        panic!()
    };
    if let (Some(before), Some(after)) = (before, thread_read_count()) {
        assert!(
            after - before < SIZE as u64,
            "read {} bytes",
            after - before
        );
    }
    assert!(matches!(page.last(), Some(PatchRecord::Cursor {
        after, position: 0, ..
    }) if after == &path("a")));
}

#[test]
fn patch_defers_large_text_that_cannot_meet_the_rename_threshold() {
    let repository = Repository::new();
    repository.write("a", b"first\n");
    repository.write("b", b"one\n");
    repository.commit("base");
    let (handle, _) = open(&repository);
    repository.write("a", b"first changed\n");
    std::fs::remove_file(repository.0.join("b")).unwrap();
    // Exactly 50% similarity by byte weight, in either direction.
    repository.write("c", b"one\ntwo\ntri\n");
    const SIZE: usize = 8 * 1024 * 1024;
    repository.write("d", &vec![b'x'; SIZE]);

    for (old, new) in [
        (Endpoint::Index, Endpoint::Worktree),
        (Endpoint::Worktree, Endpoint::Index),
    ] {
        let mut request = patch_request(old, new);
        request.flags = 3; // RENAMES | UNTRACKED
        request.rename_threshold = 50;
        let page = |req: &PatchRequest, limit| {
            let PatchResult::Structured(records) = handle
                .native_patch_page(req, limit, 1024, &Cancel::default())
                .unwrap()
            else {
                panic!()
            };
            records
        };
        let before = thread_read_count();
        let first = page(&request, 2);
        if let (Some(before), Some(after)) = (before, thread_read_count()) {
            assert!(
                after - before < SIZE as u64,
                "read {} bytes",
                after - before
            );
        }
        assert!(matches!(first.last(), Some(PatchRecord::Cursor {
            after, position: 0, ..
        }) if after == &path("a")));
        request.after = path("a");
        assert!(matches!(
            page(&request, 4).first(),
            Some(PatchRecord::File {
                status: b'R',
                similarity_percent: 50,
                ..
            })
        ));
    }
}

#[test]
fn patch_preserves_binary_flags_for_exact_renames() {
    let repository = Repository::new();
    repository.write("a", b"text\n");
    repository.write("b", b"\0binary");
    repository.commit("base");
    let (handle, head) = open(&repository);
    repository.git(&["mv", "a", "c"]);
    repository.git(&["mv", "b", "d"]);
    let mut request = patch_request(Endpoint::Commit(head), Endpoint::Index);
    request.flags = 1; // RENAMES
    assert!(matches!(
        patch_page(&handle, &request).as_slice(),
        [
            PatchRecord::File {
                status: b'R',
                binary: false,
                ..
            },
            PatchRecord::File {
                status: b'R',
                binary: true,
                ..
            }
        ]
    ));
}

#[test]
fn patch_skips_large_worktree_text_when_the_other_blob_is_binary() {
    let repository = Repository::new();
    repository.write("a", b"\0binary");
    repository.commit("base");
    let (handle, _) = open(&repository);
    const SIZE: usize = 8 * 1024 * 1024;
    repository.write("a", &vec![b'x'; SIZE]);
    for (old, new) in [
        (Endpoint::Index, Endpoint::Worktree),
        (Endpoint::Worktree, Endpoint::Index),
    ] {
        let request = patch_request(old, new);
        let before = thread_read_count();
        let page = patch_page(&handle, &request);
        if let (Some(before), Some(after)) = (before, thread_read_count()) {
            assert!(
                after - before < SIZE as u64,
                "read {} bytes",
                after - before
            );
        }
        assert!(matches!(
            page.as_slice(),
            [PatchRecord::File { binary: true, .. }]
        ));
    }
}

#[cfg(unix)]
#[test]
fn worktree_replacement_preserving_mtime_is_not_clean() {
    let repository = Repository::new();
    let modified = std::time::UNIX_EPOCH + Duration::from_secs(30);
    let write = |path: &str, data: &[u8]| {
        use std::io::Write;
        let mut file = std::fs::File::create(repository.0.join(path)).unwrap();
        file.write_all(data).unwrap();
        file.set_modified(modified).unwrap();
    };
    write("file", b"before\n");
    repository.commit("base");
    let (handle, _) = open(&repository);
    write("replacement", b"change\n");
    std::fs::rename(repository.0.join("replacement"), repository.0.join("file")).unwrap();
    let request = patch_request(Endpoint::Index, Endpoint::Worktree);
    assert!(matches!(patch_page(&handle, &request).as_slice(), [
        PatchRecord::File { status: b'M', .. },
        PatchRecord::Row { old_text, new_text, .. }
    ] if old_text == b"before" && new_text == b"change"));
    let state = StateStream::new(&handle, status_options(false, false));
    assert_eq!(state.status()["file"], (b' ', b'M'));
}

#[cfg(unix)]
#[test]
fn filtered_files_stay_clean_when_only_their_change_time_moves() {
    use std::os::unix::fs::{MetadataExt, PermissionsExt};
    const PATCH_TEXT: u16 = 1 << 6;
    let repository = Repository::new();
    repository.write(".gitattributes", b"file filter=custom\n");
    repository.write("file", b"before\n");
    let file = repository.0.join("file");
    // Keep the index entry out of the racy window.
    std::fs::File::options()
        .write(true)
        .open(&file)
        .unwrap()
        .set_modified(std::time::UNIX_EPOCH + Duration::from_secs(30))
        .unwrap();
    repository.commit("base");
    let (handle, _) = open(&repository);
    let changed = || {
        let md = std::fs::metadata(&file).unwrap();
        (md.ctime(), md.ctime_nsec())
    };
    let original = changed();
    // YAS cannot run the filter to rule out a content change.
    std::fs::hard_link(&file, repository.0.join(".git/backup")).unwrap();
    assert_ne!(changed(), original);
    let mut request = patch_request(Endpoint::Index, Endpoint::Worktree);
    assert_eq!(patch_page(&handle, &request), []);
    let state = StateStream::new(&handle, status_options(false, false));
    assert!(!state.status().contains_key("file"));

    std::fs::set_permissions(&file, PermissionsExt::from_mode(0o755)).unwrap();
    request.flags = PATCH_TEXT;
    let text = |request| match handle.native_patch(request, &Cancel::default()).unwrap() {
        PatchResult::Text(text) => String::from_utf8(text).unwrap(),
        _ => panic!("expected a text patch"),
    };
    assert_eq!(
        text(&request),
        "diff --git a/file b/file\nold mode 100644\nnew mode 100755\n"
    );
    repository.write("file", b"change\n");
    assert!(text(&request).ends_with("Binary files a/file and b/file differ\n"));
}

#[test]
fn patch_rejects_a_missing_or_replaced_worktree_file_on_a_later_page() {
    let repository = Repository::new();
    repository.write("a", b"first\n");
    repository.write("b", b"second\n");
    repository.commit("base");
    let (handle, _) = open(&repository);
    repository.write("a", b"first changed\n");
    let cancel = Cancel::default();
    let check = |replace: fn(&Repository)| {
        repository.write("b", &[b'b'; 16384]);
        let mut request = patch_request(Endpoint::Index, Endpoint::Worktree);
        let PatchResult::Structured(first) = handle
            .native_patch_page(&request, 2, 1024, &cancel)
            .unwrap()
        else {
            panic!()
        };
        let Some(PatchRecord::Cursor {
            after, position: 0, ..
        }) = first.last()
        else {
            panic!()
        };
        request.after = after.clone();
        replace(&repository);
        assert_eq!(
            handle.native_patch(&request, &cancel).unwrap_err().status,
            Status::Conflict
        );
    };
    check(|repo| std::fs::remove_file(repo.0.join("b")).unwrap());
    // A revert must not appear as a modification with no changed rows.
    check(|repo| repo.write("b", b"second\n"));
    #[cfg(unix)]
    check(|repo| {
        // An in-place copy may restore the mtime of the original file.
        use std::os::unix::fs::MetadataExt;
        let file = std::fs::File::options()
            .write(true)
            .open(repo.0.join("b"))
            .unwrap();
        let original = file.metadata().unwrap();
        let changed = |md: &std::fs::Metadata| (md.ctime(), md.ctime_nsec());
        repo.write("b", &[b'c'; 16384]);
        let start = std::time::Instant::now();
        loop {
            file.set_modified(original.modified().unwrap()).unwrap();
            if changed(&file.metadata().unwrap()) != changed(&original) {
                break;
            }
            assert!(start.elapsed() < Duration::from_secs(3));
            std::thread::sleep(Duration::from_millis(10));
        }
    });
    // A newly installed symlink must not supply the target file's bytes.
    #[cfg(unix)]
    check(|repo| {
        std::fs::remove_file(repo.0.join("b")).unwrap();
        std::os::unix::fs::symlink("a", repo.0.join("b")).unwrap();
    });
}

#[test]
fn patch_rejects_a_stale_completed_file_cursor_after_eviction() {
    for new in [Endpoint::Index, Endpoint::Worktree] {
        let repository = Repository::new();
        repository.write("a", b"first\n");
        repository.write("b", b"second\n");
        repository.commit("base");
        let (handle, _) = open(&repository);
        let mut request = patch_request(Endpoint::Empty, new);
        let cancel = Cancel::default();
        let PatchResult::Structured(first) = handle
            .native_patch_page(&request, 2, 1024, &cancel)
            .unwrap()
        else {
            panic!()
        };
        assert!(matches!(first.last(), Some(PatchRecord::Cursor {
            after, position: 0, offset: 0, ..
        }) if after == &path("a")));
        request.after = path("a");
        handle.pending_patch_cleanup()();
        assert!(matches!(patch_page(&handle, &request).as_slice(), [
            PatchRecord::File { new_path: Some(name), .. },
            PatchRecord::Row { new_text, .. },
        ] if name == &path("b") && new_text == b"second"));

        // Moving the completed file past the cursor would include it twice.
        // Moving the remaining file before it would silently lose that file.
        for (from, to) in [("a", "z"), ("b", "0")] {
            repository.git(&["mv", from, to]);
            assert_eq!(
                handle.native_patch(&request, &cancel).unwrap_err().status,
                Status::Conflict
            );
            repository.git(&["mv", to, from]);
        }
    }
}

#[test]
fn patch_rejects_a_stale_row_cursor_after_eviction() {
    let repository = Repository::new();
    repository.write("a", b"first\nsecond\n");
    repository.write("b", b"third\n");
    repository.commit("base");
    let (handle, _) = open(&repository);
    let mut request = patch_request(Endpoint::Empty, Endpoint::Worktree);
    let cancel = Cancel::default();
    let PatchResult::Structured(first) = handle
        .native_patch_page(&request, 2, 1024, &cancel)
        .unwrap()
    else {
        panic!()
    };
    let Some(PatchRecord::Cursor {
        after, position: 1, ..
    }) = first.last()
    else {
        panic!()
    };
    request.after = after.clone();
    request.after_position = 1;
    handle.pending_patch_cleanup()();
    // The browser expects the same file header followed by at least one
    // pending row. None of these replacements can satisfy that cursor.
    for replacement in [Some(&b"first\n"[..]), Some(&b"\0binary"[..]), None] {
        match replacement {
            Some(bytes) => repository.write("a", bytes),
            None => std::fs::remove_file(repository.0.join("a")).unwrap(),
        }
        assert_eq!(
            handle.native_patch(&request, &cancel).unwrap_err().status,
            Status::Conflict
        );
    }
}

#[test]
fn patch_row_and_gap_positions_survive_cache_eviction() {
    let repository = Repository::new();
    let lines = (1..=9000)
        .map(|i| format!("line {i}\n"))
        .collect::<String>();
    repository.write("a", lines.as_bytes());
    repository.commit("base");
    let (handle, head) = open(&repository);
    let edited = lines
        .replace("line 2\n", "line two\nextra\n")
        .replace("line 8998\n", "")
        // The two sides have different byte offsets in every window.
        .replace("line ", "line   ");
    repository.write("a", edited.as_bytes());
    fn source_line(text: &str, number: u32) -> &[u8] {
        match number {
            0 => b"",
            _ => text.lines().nth(number as usize - 1).unwrap().as_bytes(),
        }
    }
    let cancel = Cancel::default();
    let mut request = patch_request(Endpoint::Commit(head), Endpoint::Worktree);
    request.context_lines = 1;
    request.flags = 1 << 3; // IGNORE_SPACE_CHANGE
    let mut rows = Vec::new();
    loop {
        let PatchResult::Structured(records) = handle
            .native_patch_page(&request, 2, 1024, &cancel)
            .unwrap()
        else {
            panic!()
        };
        match &records[1] {
            PatchRecord::Row {
                old_line,
                new_line,
                old_text,
                new_text,
                ..
            } => {
                assert_eq!(old_text, source_line(&lines, *old_line));
                assert_eq!(new_text, source_line(&edited, *new_line));
                rows.push((*old_line, *new_line));
            }
            PatchRecord::Gap { old_line, new_line } => {
                assert_eq!((*old_line, *new_line), (4, 5));
                rows.push((0, 0));
            }
            _ => panic!("expected a row or gap"),
        }
        let Some(PatchRecord::Cursor {
            after,
            position,
            offset: 0,
            snapshot: 0,
        }) = records.last()
        else {
            break;
        };
        assert_eq!(*position as usize, rows.len());
        request.after = after.clone();
        request.after_position = *position;
        if rows.len() == 5 {
            handle.pending_patch_cleanup()();
        }
    }
    assert_eq!(
        rows,
        [
            (1, 1),
            (2, 2),
            (0, 3),
            (3, 4),
            (0, 0),
            (8997, 8998),
            (8998, 0),
            (8999, 8999)
        ]
    );
}

#[test]
fn patch_fragments_preserve_both_sides_and_restart_inside_a_row() {
    let repository = Repository::new();
    let old = "a".repeat(90);
    let new = "b".repeat(88);
    repository.write("a", format!("{old}\nend\n").as_bytes());
    repository.commit("old");
    let (handle, head) = open(&repository);
    repository.write("a", format!("{new}\nend\n").as_bytes());
    let cancel = Cancel::default();
    let mut request = patch_request(Endpoint::Commit(head), Endpoint::Worktree);
    request.context_lines = 1;
    request.max_bytes = 50;
    let page = |req: &PatchRequest| handle.native_patch_page(req, 16, 1024, &cancel);
    // Too small for the header, fragment metadata and even one byte.
    assert_eq!(
        page(&request).unwrap_err().status,
        Status::ResourceExhausted
    );
    request.max_bytes = 115;
    let mut before = Vec::new();
    let mut after = Vec::new();
    let mut crossed = false;
    loop {
        let PatchResult::Structured(records) = page(&request).unwrap() else {
            panic!()
        };
        let [
            PatchRecord::File { .. },
            PatchRecord::Row {
                fragment: Some((start, more)),
                old_line: 1,
                new_line: 1,
                old_text,
                new_text,
                old_spans,
                new_spans,
            },
            PatchRecord::Cursor {
                after: key,
                position,
                offset,
                snapshot,
            },
        ] = records.as_slice()
        else {
            panic!("{records:?}")
        };
        assert_eq!(*start, request.after_offset);
        assert_eq!(key, &path("a"));
        crossed |= !old_text.is_empty() && !new_text.is_empty();
        for (text, spans) in [(old_text, old_spans), (new_text, new_spans)] {
            if text.is_empty() {
                assert!(spans.is_empty());
            } else {
                assert_eq!(spans, &[(0, text.len() as u32)]);
            }
        }
        before.extend_from_slice(old_text);
        after.extend_from_slice(new_text);
        request.after = key.clone();
        request.after_position = *position;
        request.after_offset = *offset;
        request.after_snapshot = *snapshot;
        assert_eq!(*snapshot != 0, *more);
        if !more {
            // The final fragment ends the page before the context row.
            assert_eq!((*position, *offset), (1, 0));
            break;
        }
        assert_eq!(*position, 0);
        assert_eq!(*offset, (before.len() + after.len()) as u64);
        assert!(*offset > *start);
        if *start == 0 {
            handle.pending_patch_cleanup()();
            request.max_bytes += 7;
        }
    }
    assert!(crossed);
    assert_eq!(before, old.as_bytes());
    assert_eq!(after, new.as_bytes());
    let PatchResult::Structured(tail) = page(&request).unwrap() else {
        panic!()
    };
    assert!(matches!(
        tail.as_slice(),
        [
            PatchRecord::File { .. },
            PatchRecord::Row {
                fragment: None,
                old_line: 2,
                new_line: 2,
                ..
            }
        ]
    ));
    request.after_offset = u64::MAX;
    assert_eq!(page(&request).unwrap_err().status, Status::Invalid);
}

#[test]
fn mutable_patch_fragments_cannot_splice_two_versions_of_a_line() {
    for (old, new) in [
        (Endpoint::Index, Endpoint::Empty),
        (Endpoint::Empty, Endpoint::Worktree),
    ] {
        let repository = Repository::new();
        repository.write("a", &[b'a'; 256]);
        repository.commit("base");
        let (handle, _) = open(&repository);
        let mut start = patch_request(old, new);
        start.max_bytes = 115;
        let resume = || {
            let first = patch_page(&handle, &start);
            let Some(PatchRecord::Cursor {
                after,
                position: 0,
                offset,
                snapshot,
            }) = first.last()
            else {
                panic!("expected first-row fragment cursor")
            };
            assert_ne!(*snapshot, 0);
            PatchRequest {
                after: after.clone(),
                after_offset: *offset,
                after_snapshot: *snapshot,
                ..start.clone()
            }
        };
        let original = resume();
        repository.write("a", &[b'b'; 256]);
        repository.git(&["add", "a"]);
        // The pinned bytes are still available until another pane starts
        // the same query. Its first cursor has identical coordinates.
        let page = patch_page(&handle, &original);
        assert!(
            matches!(&page[1], PatchRecord::Row { old_text, new_text, .. }
            if old_text.iter().chain(new_text).all(|&b| b == b'a'))
        );
        let updated = resume();
        assert_eq!(updated.after_offset, original.after_offset);
        assert_ne!(updated.after_snapshot, original.after_snapshot);
        let result = handle.native_patch_page(&original, 16, 1024, &Cancel::default());
        assert_eq!(result.unwrap_err().status, Status::Conflict);
        // Eviction alone is fine when reconstructing the unchanged version.
        handle.pending_patch_cleanup()();
        let page = patch_page(&handle, &updated);
        assert!(
            matches!(&page[1], PatchRecord::Row { old_text, new_text, .. }
            if old_text.iter().chain(new_text).all(|&b| b == b'b'))
        );
    }
}

#[test]
fn patch_line_larger_than_one_wire_page_finishes_before_the_next_file() {
    let repository = Repository::new();
    const PAGE: usize = 4 * 1024 * 1024;
    let text = vec![b'x'; PAGE + 100];
    repository.write("a", &text);
    repository.write("b", b"tail\n");
    repository.commit("large line");
    // Make rebuilding the attributes stack observable in the read counter.
    let attributes = b"# comment\n".repeat(32 * 1024);
    repository.write(".git/test-attributes", &attributes);
    repository.git(&[
        "config",
        "core.attributesFile",
        &format!("{}/.git/test-attributes", repository.remote_path()),
    ]);
    let (handle, head) = open(&repository);
    let mut request = patch_request(Endpoint::Empty, Endpoint::Commit(head));
    let mut joined = Vec::new();
    for more in [true, false] {
        let before = thread_read_count();
        let records = patch_page(&handle, &request);
        if !more && let (Some(before), Some(after)) = (before, thread_read_count()) {
            assert!(
                after - before < attributes.len() as u64,
                "read {} bytes",
                after - before
            );
        }
        let [
            PatchRecord::File { .. },
            PatchRecord::Row {
                fragment: Some((start, continues)),
                old_line: 0,
                new_line: 1,
                new_text,
                new_spans,
                ..
            },
            PatchRecord::Cursor {
                after,
                position: 0,
                offset,
                snapshot: 0,
            },
        ] = records.as_slice()
        else {
            panic!("expected a fragment followed by a cursor")
        };
        assert_eq!(*start as usize, joined.len());
        assert_eq!(*continues, more);
        assert_eq!(new_spans, &[(0, new_text.len() as u32)]);
        joined.extend_from_slice(new_text);
        assert_eq!(*offset as usize, if more { joined.len() } else { 0 });
        request.after = after.clone();
        request.after_offset = *offset;
    }
    assert_eq!(joined, text);
    let tail = patch_page(&handle, &request);
    assert!(
        matches!(tail.as_slice(), [PatchRecord::File {..}, PatchRecord::Row { fragment: None, new_text, .. }] if new_text == b"tail")
    );
}

#[test]
fn dense_patch_keeps_line_numbers_and_context_across_alignment_windows() {
    let repository = Repository::new();
    let lines = |edited| {
        (0..15_000)
            .map(|i| {
                let prefix = if edited && i % 3 != 0 { "new" } else { "old" };
                format!("{prefix} {i}\n")
            })
            .collect::<String>()
    };
    repository.write("file", lines(false).as_bytes());
    repository.commit("base");
    repository.write("file", lines(true).as_bytes());
    repository.git(&["add", "file"]);
    let (handle, head) = open(&repository);
    let mut request = patch_request(Endpoint::Commit(head), Endpoint::Index);
    let mut count = 0;
    loop {
        let page = patch_page(&handle, &request);
        for record in &page {
            if let PatchRecord::Row {
                old_line,
                new_line,
                old_text,
                new_text,
                ..
            } = record
            {
                assert_eq!((*old_line, *new_line), (count + 1, count + 1));
                assert_eq!(old_text == new_text, count % 3 == 0);
                count += 1;
            }
        }
        let Some(PatchRecord::Cursor {
            after, position, ..
        }) = page.last()
        else {
            break;
        };
        request.after = after.clone();
        request.after_position = *position;
    }
    assert_eq!(count, 15_000);
    assert_index_patch(
        &repository,
        &handle,
        patch_request(Endpoint::Commit(head), Endpoint::Index),
    );
}

#[test]
fn text_patch_keeps_context_after_a_large_insertion_or_deletion() {
    for insert in [true, false] {
        let repository = Repository::new();
        let contents = |extra| {
            (0..12_000)
                .map(|i| {
                    if extra && i == 4010 {
                        format!("{}row {i}\n", "added\n".repeat(9000))
                    } else {
                        format!("row {i}\n")
                    }
                })
                .collect::<String>()
        };
        repository.write("file", contents(!insert).as_bytes());
        repository.commit("base");
        repository.write("file", contents(insert).as_bytes());
        repository.git(&["add", "file"]);
        let (handle, head) = open(&repository);
        assert_index_patch(
            &repository,
            &handle,
            patch_request(Endpoint::Commit(head), Endpoint::Index),
        );
    }
}

#[test]
fn patch_refines_the_middle_of_a_long_line_in_word_and_character_modes() {
    let repository = Repository::new();
    let padding = ",".repeat(512 * 1024);
    let line = |word| format!("{padding}{word}{padding}\n");
    repository.write("a", line("fooX").as_bytes());
    repository.commit("base");
    let (handle, head) = open(&repository);
    repository.write("a", line("fooYZ").as_bytes());
    for (flags, start, old_len, new_len) in [(0, 0, 4, 5), (1 << 7, 3, 1, 2)] {
        let mut request = patch_request(Endpoint::Commit(head), Endpoint::Worktree);
        request.flags = flags;
        let records = patch_page(&handle, &request);
        let PatchRecord::Row {
            old_spans,
            new_spans,
            ..
        } = &records[1]
        else {
            panic!()
        };
        let offset = padding.len() as u32 + start;
        assert_eq!(old_spans, &[(offset, old_len)]);
        assert_eq!(new_spans, &[(offset, new_len)]);
    }
}

#[test]
fn patch_bounds_dense_intraline_diffs_without_truncating_the_row() {
    let repository = Repository::new();
    let line = |punctuation: &str| {
        let run = punctuation.repeat(150_000);
        format!("start{run}:{run}end")
    };
    let old = line(",");
    let new = line(".");
    repository.write("a", old.as_bytes());
    repository.commit("old");
    let (handle, head) = open(&repository);
    repository.write("a", new.as_bytes());
    for flags in [0, 1 << 7] {
        let mut request = patch_request(Endpoint::Commit(head), Endpoint::Worktree);
        request.flags = flags;
        let records = patch_page(&handle, &request);
        let PatchRecord::Row {
            old_text,
            new_text,
            old_spans,
            new_spans,
            ..
        } = &records[1]
        else {
            panic!()
        };
        assert_eq!(old_text, old.as_bytes());
        assert_eq!(new_text, new.as_bytes());
        // Retain the matching ends but skip token-by-token refinement.
        assert_eq!(old_spans, &[(5, 300_001)]);
        assert_eq!(new_spans, old_spans);
    }
    let spaced = format!("start{}end", " ".repeat(300_001));
    repository.write("a", spaced.as_bytes());
    let mut request = patch_request(Endpoint::Commit(head), Endpoint::Worktree);
    request.flags = (1 << 7) | (1 << 4); // CHAR_SPANS | IGNORE_ALL_SPACE
    assert!(matches!(
        &patch_page(&handle, &request)[1],
        PatchRecord::Row { old_spans, new_spans, .. }
            if old_spans == &[(5, 300_001)] && new_spans.is_empty()
    ));
}

#[test]
fn patch_preserves_more_than_4096_spans_per_side() {
    let repository = Repository::new();
    let line = |word| {
        (0..4200)
            .map(|i| format!("id{i} {word} "))
            .collect::<String>()
    };
    repository.write("a", line("a").as_bytes());
    repository.commit("old");
    let (handle, head) = open(&repository);
    repository.write("a", line("b").as_bytes());
    let mut request = patch_request(Endpoint::Commit(head), Endpoint::Worktree);
    let mut old_count = 0;
    let mut new_count = 0;
    loop {
        let records = patch_page(&handle, &request);
        let PatchRecord::Row {
            fragment: Some((start, more)),
            old_text,
            new_text,
            old_spans,
            new_spans,
            ..
        } = &records[1]
        else {
            panic!("expected a fragmented row")
        };
        assert_eq!(*start, request.after_offset);
        for (text, spans, expected) in [(old_text, old_spans, b'a'), (new_text, new_spans, b'b')] {
            assert!(spans.len() <= 4096);
            for &(start, length) in spans {
                assert_eq!(length, 1);
                assert_eq!(text[start as usize], expected);
            }
        }
        old_count += old_spans.len();
        new_count += new_spans.len();
        if !more {
            assert_eq!(records.len(), 2);
            break;
        }
        let PatchRecord::Cursor {
            after,
            position: 0,
            offset,
            snapshot,
        } = &records[2]
        else {
            panic!()
        };
        assert!(*offset > request.after_offset);
        request.after = after.clone();
        request.after_offset = *offset;
        request.after_snapshot = *snapshot;
    }
    assert_eq!((old_count, new_count), (4200, 4200));
}

#[test]
fn log_pages_resume_from_tips_they_never_reached() {
    let repository = Repository::new();
    // A merge whose side branch is older than everything on the first-parent
    // line: a one-commit page walks the newer line and leaves the side's tip
    // pending.
    repository.commit_at(1_700_001_000, "base");
    repository.git(&["checkout", "-q", "-b", "side"]);
    repository.commit_at(1_700_002_000, "side");
    repository.git(&["checkout", "-q", "-"]);
    repository.commit_at(1_700_003_000, "main 1");
    repository.commit_at(1_700_004_000, "main 2");
    repository.git(&["merge", "-q", "--no-ff", "--no-edit", "side"]);
    let (handle, head) = open(&repository);

    let walk = |tips: Vec<native::Oid>, limit| {
        handle
            .native_log(
                &LogRequest {
                    flags: 0,
                    limit,
                    path: Vec::new(),
                    tips,
                    hides: Vec::new(),
                },
                &Cancel::default(),
            )
            .unwrap()
    };
    let commits = |page: &native::LogPage| {
        page.records
            .iter()
            .filter_map(|record| match record {
                native::LogRecord::Commit { object, .. } => Some(*object),
                _ => None,
            })
            .collect::<Vec<_>>()
    };
    let mut whole = commits(&walk(vec![head], 16));
    assert_eq!(whole.len(), 5);

    let mut paged = Vec::new();
    let mut tips = vec![head];
    loop {
        let page = walk(tips, 1);
        paged.extend(commits(&page));
        if !page.more {
            break;
        }
        tips = page.frontier;
    }
    whole.sort();
    paged.sort();
    assert_eq!(paged, whole);
}

#[test]
fn log_follow_resumes_at_the_renamed_file_when_an_unchanged_copy_sorts_first() {
    let repository = Repository::new();
    repository.write("a", b"shared");
    repository.write("source", b"initial");
    repository.commit("original");
    repository.write("before/file", b"initial");
    repository.commit("copy");
    repository.write("before/file", b"shared");
    repository.commit("edit");
    // The rename is newer than the graph. Its parent and older names
    // must resolve the same way through the cached tree and parent IDs.
    repository.git(&["commit-graph", "write", "--reachable"]);
    repository.git(&["mv", "before/file", "after"]);
    repository.commit("rename");
    assert_follow_pages(
        &repository,
        "after",
        &[
            Some("before/file"),
            Some("before/file"),
            Some("source"),
            None,
        ],
    );
}

#[test]
fn log_path_filter_and_commit_records_agree_with_replacements() {
    let repository = Repository::new();
    for name in ["a", "b", "c"] {
        repository.write(name, b"content");
        repository.commit(name);
    }
    repository.git(&["commit-graph", "write", "--reachable"]);
    repository.git(&["replace", "HEAD~1", "HEAD~2"]);
    let history = |graph| {
        repository.git(&["config", "core.commitGraph", graph]);
        let (handle, head) = open(&repository);
        handle
            .native_log(
                &LogRequest {
                    flags: 0,
                    limit: 10,
                    path: path("b"),
                    tips: vec![head],
                    hides: vec![],
                },
                &Cancel::default(),
            )
            .unwrap()
            .records
    };
    for enabled in ["false", "true"] {
        repository.git(&["config", "core.useReplaceRefs", enabled]);
        assert_eq!(history("true"), history("false"));
    }
}

#[test]
fn log_follow_finds_a_file_moved_over_its_parent_directory() {
    let repository = Repository::new();
    repository.write("dir/file", b"first");
    repository.commit("original");
    repository.write("dir/file", b"last");
    repository.commit("edit");
    repository.git(&["rm", "-q", "dir/file"]);
    repository.write("dir", b"last");
    repository.commit("flatten");
    assert_follow_pages(
        &repository,
        "dir",
        &[Some("dir/file"), Some("dir/file"), None],
    );
}

#[test]
fn log_follow_can_resume_when_the_path_used_to_be_a_directory() {
    let repository = Repository::new();
    repository.write("dir/file", b"old");
    repository.commit("original");
    repository.git(&["rm", "-q", "dir/file"]);
    repository.write("dir", b"unrelated");
    repository.commit("replace");
    assert_follow_pages(&repository, "dir", &[Some("dir"), None]);
}

#[test]
fn log_follow_does_not_pair_a_symlink_with_a_regular_file() {
    let repository = Repository::new();
    repository.write("regular", b"target");
    repository.commit("original");
    let blob = repository.git(&["rev-parse", ":regular"]);
    repository.git(&["rm", "-q", "--cached", "regular"]);
    repository.git(&[
        "update-index",
        "--add",
        "--cacheinfo",
        "120000",
        &blob,
        "link",
    ]);
    repository.git(&["commit", "-qm", "link"]);
    // The second page visits the parent but finds no matching commits.
    assert_follow_pages(&repository, "link", &[None, None]);
}

fn assert_follow_pages(repository: &Repository, file: &str, paths: &[Option<&str>]) {
    let (handle, head) = open(repository);
    let mut request = LogRequest {
        flags: 1 << 3, // LOG_FOLLOW
        limit: 1,
        path: path(file),
        tips: vec![head],
        hides: Vec::new(),
    };
    let mut followed = None;
    let mut messages = Vec::new();
    for (index, next) in paths.iter().enumerate() {
        let page = handle
            .native_log_for_delivery(
                &request,
                followed.as_deref(),
                native::QueryDelivery {
                    inline_bytes: 4096,
                    transfer_bytes: 0,
                },
                &Cancel::default(),
            )
            .unwrap();
        for record in page.records {
            let native::LogRecord::Commit { message, .. } = record else {
                panic!()
            };
            messages.push(String::from_utf8(message).unwrap());
        }
        assert_eq!(page.more, index + 1 < paths.len());
        assert_eq!(page.follow_path, next.map(path));
        followed = page.follow_path;
        request.tips = page.frontier;
    }
    let git = repository.git(&["log", "--follow", "--format=%s", "--", file]);
    assert_eq!(messages.join("\n"), git);
}

#[test]
fn filtered_log_pages_include_mode_changes_of_the_same_blob() {
    let repository = Repository::new();
    repository.write("file", b"target");
    repository.commit("base");
    repository.git(&["update-index", "--chmod=+x", "file"]);
    repository.git(&["commit", "-qm", "executable"]);
    let blob = repository.git(&["rev-parse", ":file"]);
    repository.git(&["update-index", "--cacheinfo", "120000", &blob, "file"]);
    repository.git(&["commit", "-qm", "symlink"]);

    let (handle, head) = open(&repository);
    let mut request = LogRequest {
        flags: 1 << 4, // LOG_PATH_OIDS
        limit: 1,
        path: path("file"),
        tips: vec![head],
        hides: Vec::new(),
    };
    for mode in [0o120000, 0o100755, 0o100644] {
        let page = handle.native_log(&request, &Cancel::default()).unwrap();
        assert!(matches!(page.records.as_slice(), [
            native::LogRecord::Commit { object, .. },
            native::LogRecord::PathAt { mode: actual, .. },
        ] if object == &request.tips[0] && *actual == mode));
        assert_eq!(page.more, mode != 0o100644);
        request.tips = page.frontier;
    }
}

#[test]
fn filtered_log_keeps_a_merge_on_the_frontier_when_its_parents_would_overflow() {
    let repository = Repository::new();
    repository.write("file", b"base");
    repository.commit("base");
    repository.git(&["checkout", "-q", "-b", "side"]);
    repository.write("file", b"side");
    repository.commit("side");
    repository.git(&["checkout", "-q", "-"]);
    // The merge doesn't change the requested file against its first parent.
    repository.git(&["merge", "-q", "--no-ff", "-s", "ours", "--no-edit", "side"]);
    repository.write("file", b"tip");
    repository.commit("tip");
    let (handle, head) = open(&repository);
    let mut request = LogRequest {
        flags: 0,
        limit: 10,
        path: path("file"),
        tips: vec![head],
        hides: Vec::new(),
    };
    // Room for the tip and one pending SHA-1, but not both merge parents.
    let tip_bytes = 48 + 3 * 24 + 2 * ("YAS Test".len() + "yas@example.invalid".len()) + 3;
    let page = handle
        .native_log_for_delivery(
            &request,
            None,
            native::QueryDelivery {
                inline_bytes: tip_bytes + 8 + 24,
                transfer_bytes: 0,
            },
            &Cancel::default(),
        )
        .unwrap();
    assert!(
        matches!(&page.records[..], [native::LogRecord::Commit { object, .. }] if *object == head)
    );
    assert_eq!(page.frontier, vec![resolve(&handle, "HEAD^")]);
    request.tips = page.frontier;
    let rest = handle.native_log(&request, &Cancel::default()).unwrap();
    assert_eq!(rest.records.len(), 2);
    assert!(!rest.more);
}

#[test]
fn log_walk_budget_of_one_advances_and_zero_returns_an_error() {
    let repository = Repository::new();
    repository.write("file", b"base");
    repository.commit("base");
    repository.write("file", b"next");
    repository.commit("next");
    let (mut handle, head) = open(&repository);
    let mut request = LogRequest {
        flags: 0,
        limit: 10,
        path: Vec::new(),
        tips: vec![head],
        hides: Vec::new(),
    };
    std::sync::Arc::make_mut(&mut handle.budgets).walk_max = 1;
    let page = handle.native_log(&request, &Cancel::default()).unwrap();
    assert_eq!(page.records.len(), 1);
    assert_eq!(page.frontier, vec![resolve(&handle, "HEAD^")]);
    request.tips = page.frontier;
    let page = handle.native_log(&request, &Cancel::default()).unwrap();
    assert_eq!(page.records.len(), 1);
    assert!(!page.more);
    std::sync::Arc::make_mut(&mut handle.budgets).walk_max = 0;
    assert_eq!(
        handle
            .native_log(&request, &Cancel::default())
            .unwrap_err()
            .status,
        Status::ResourceExhausted
    );
}

#[test]
fn shallow_boundary_commits_have_no_parents() {
    let source = Repository::new();
    source.git(&["commit", "-q", "--allow-empty", "-m", "one"]);
    source.git(&["commit", "-q", "--allow-empty", "-m", "two"]);
    source.git(&["branch", "base"]);
    source.git(&["checkout", "-q", "-b", "pr"]);
    source.git(&["commit", "-q", "--allow-empty", "-m", "three"]);

    // `two` is the shallow boundary: its parent `one` was never fetched.
    let consumer = Repository::new();
    let remote = source.remote_path();
    consumer.git(&[
        "fetch",
        "-q",
        "--depth",
        "1",
        &remote,
        "base:refs/heads/base",
    ]);
    consumer.git(&["fetch", "-q", &remote, "pr:refs/heads/pr"]);
    let (handle, _) = native::open_path(&consumer.0).unwrap();
    let cancel = Cancel::default();
    let (base, pr) = (resolve(&handle, "base"), resolve(&handle, "pr"));
    assert_eq!(
        handle.native_merge_base(&[base, pr], &cancel).unwrap(),
        vec![base]
    );
    assert!(
        handle
            .native_resolve("base^@", &cancel)
            .unwrap()
            .tips
            .is_empty()
    );

    let log = handle
        .native_log(
            &LogRequest {
                flags: 0,
                limit: 1,
                path: Vec::new(),
                tips: vec![base],
                hides: Vec::new(),
            },
            &cancel,
        )
        .unwrap();
    assert!(!log.more);
    assert!(matches!(
        log.records.as_slice(),
        [native::LogRecord::Commit { object, parents, .. }] if *object == base && parents.is_empty()
    ));
}

#[test]
fn merge_base_follows_a_deepened_shallow_boundary() {
    let source = Repository::new();
    source.git(&["commit", "-q", "--allow-empty", "-m", "one"]);
    source.git(&["checkout", "-q", "-b", "left"]);
    source.git(&["commit", "-q", "--allow-empty", "-m", "left"]);
    source.git(&["checkout", "-q", "-b", "right", "HEAD~1"]);
    source.git(&["commit", "-q", "--allow-empty", "-m", "right"]);

    // Both tips are shallow roots, so they share nothing until deepened.
    let consumer = Repository::new();
    let remote = source.remote_path();
    for branch in ["left", "right"] {
        consumer.git(&[
            "fetch",
            "-q",
            "--depth",
            "1",
            &remote,
            &format!("{branch}:refs/heads/{branch}"),
        ]);
    }
    let (handle, _) = native::open_path(&consumer.0).unwrap();
    let cancel = Cancel::default();
    let tips = [resolve(&handle, "left"), resolve(&handle, "right")];
    assert!(handle.native_merge_base(&tips, &cancel).unwrap().is_empty());

    consumer.git(&[
        "fetch",
        "-q",
        "--unshallow",
        &remote,
        "left:refs/heads/left",
    ]);
    assert_eq!(
        handle.native_merge_base(&tips, &cancel).unwrap(),
        vec![resolve(&handle, "left~1")]
    );
}

#[test]
fn log_ranges_hide_shared_history_even_when_a_parent_is_newer_than_its_child() {
    let repository = Repository::new();
    repository.commit_at(1_700_000_003, "base");
    repository.git(&["branch", "topic"]);
    repository.commit_at(1_700_000_002, "behind");
    repository.commit_at(1_700_000_004, "hidden");
    repository.git(&["branch", "exclude"]);
    repository.git(&["checkout", "-q", "topic"]);
    repository.commit_at(1_700_000_005, "tip");
    repository.git(&["merge", "-q", "--no-ff", "-m", "merge", "exclude"]);
    repository.git(&[
        "remote",
        "add",
        "origin",
        "https://example.invalid/repository",
    ]);
    repository.git(&["update-ref", "refs/remotes/origin/exclude", "exclude"]);
    repository.git(&["branch", "--set-upstream-to", "origin/exclude"]);

    // The merge reaches base via tip. The excluded side reaches the same
    // base via an older child, so date order alone cannot prune it.
    let (handle, head) = open(&repository);
    let cancel = Cancel::default();
    let expected = vec![head, resolve(&handle, "HEAD^")];
    for limit in [1, 2, 20] {
        let mut request = LogRequest {
            flags: 0,
            limit,
            path: Vec::new(),
            tips: vec![head],
            hides: vec![resolve(&handle, "exclude")],
        };
        let mut objects = Vec::new();
        loop {
            let page = handle.native_log(&request, &cancel).unwrap();
            for record in page.records {
                let native::LogRecord::Commit { object, .. } = record else {
                    panic!()
                };
                objects.push(object);
            }
            if !page.more {
                break;
            }
            assert!(objects.len() < expected.len());
            request.tips = page.frontier;
        }
        assert_eq!(objects, expected);
    }

    let stream = StateStream::new(
        &handle,
        StateOptions {
            tracking: true,
            ..StateOptions::default()
        },
    );
    let counts = watch_snapshot(&stream).into_iter().find_map(|r| match r {
        StateRecord::Upstream {
            counts_valid: true,
            ahead,
            behind,
            ..
        } => Some((ahead, behind)),
        _ => None,
    });
    assert_eq!(counts, Some((2, 0)));
}

#[test]
fn log_exclusions_spend_the_walk_budget_on_the_requested_range() {
    let repository = Repository::new();
    for i in 0..6 {
        repository.commit_at(1_700_000_000 + i, &format!("commit {i}"));
    }
    let (mut handle, head) = open(&repository);
    // Alternating the two sides would also read the two commits before
    // the base, exhausting this budget before returning even one page.
    std::sync::Arc::make_mut(&mut handle.budgets).walk_max = 3;
    let mut request = LogRequest {
        flags: 0,
        limit: 1,
        path: Vec::new(),
        tips: vec![head],
        hides: vec![resolve(&handle, "HEAD~3")],
    };
    for i in 0..3 {
        let page = handle.native_log(&request, &Cancel::default()).unwrap();
        let expected = resolve(&handle, &format!("HEAD~{i}"));
        assert!(
            matches!(page.records.as_slice(), [native::LogRecord::Commit { object, .. }] if *object == expected)
        );
        assert_eq!(page.more, i < 2);
        request.tips = page.frontier;
    }
}

#[test]
fn log_exclusions_stop_at_all_parents_of_a_merge() {
    let repository = Repository::new();
    repository.git(&["commit", "-q", "--allow-empty", "-m", "base"]);
    repository.git(&["checkout", "-q", "-b", "side"]);
    repository.git(&["commit", "-q", "--allow-empty", "-m", "side"]);
    repository.git(&["checkout", "-q", "-"]);
    repository.git(&["commit", "-q", "--allow-empty", "-m", "main"]);
    repository.git(&["merge", "-q", "--no-ff", "--no-edit", "side"]);
    repository.git(&["commit-graph", "write", "--reachable"]);

    let (mut handle, head) = open(&repository);
    let cancel = Cancel::default();
    let range = handle.native_resolve("HEAD^!", &cancel).unwrap();
    assert_eq!(range.hides.len(), 2);
    std::sync::Arc::make_mut(&mut handle.budgets).walk_max = 1;
    let mut request = LogRequest {
        flags: 0,
        limit: 1,
        path: Vec::new(),
        tips: range.tips,
        hides: range.hides,
    };
    let page = handle.native_log(&request, &cancel).unwrap();
    assert!(
        matches!(page.records.as_slice(), [native::LogRecord::Commit { object, .. }] if *object == head)
    );
    assert!(!page.more);

    // In reverse, expanding the merge hides both positive tips.
    std::mem::swap(&mut request.tips, &mut request.hides);
    let page = handle.native_log(&request, &cancel).unwrap();
    assert!(page.records.is_empty());
    assert!(!page.more);
}

#[test]
fn log_exclusions_stop_at_the_shared_tail_and_respect_the_walk_budget() {
    let repository = Repository::new();
    for message in ["old", "base", "tip"] {
        repository.git(&["commit", "-q", "--allow-empty", "-m", message]);
    }
    let (mut handle, head) = open(&repository);
    let cancel = Cancel::default();
    let mut request = LogRequest {
        flags: 0,
        limit: 1,
        path: Vec::new(),
        tips: vec![head],
        hides: vec![resolve(&handle, "HEAD^")],
    };
    // Reading the tip alone proves that the excluded side contains
    // everything older. No need to traverse it back to the root.
    std::sync::Arc::make_mut(&mut handle.budgets).walk_max = 1;
    let page = handle.native_log(&request, &cancel).unwrap();
    assert_eq!(page.records.len(), 1);
    assert!(!page.more);
    request.hides = vec![resolve(&handle, "HEAD~2")];
    assert_eq!(
        handle.native_log(&request, &cancel).unwrap_err().status,
        Status::ResourceExhausted
    );
}

#[test]
fn log_preserves_parent_order_for_equal_dates_across_pages() {
    let repository = Repository::new();
    repository.commit_at(1_700_000_000, "base");
    repository.git(&["branch", "base"]);
    for branch in ["one", "two", "three", "four"] {
        repository.git(&["checkout", "-q", "-b", branch, "base"]);
        repository.commit_at(1_700_000_001, branch);
    }
    repository.git(&[
        "merge",
        "-q",
        "-s",
        "ours",
        "--no-edit",
        "one",
        "two",
        "three",
    ]);
    repository.git(&["commit-graph", "write", "--reachable"]);
    let (handle, head) = open(&repository);
    let expected = repository.git(&["log", "--format=%s"]);
    let expected: Vec<_> = expected.lines().collect();

    for limit in 1..=6 {
        let mut request = LogRequest {
            flags: 0,
            limit,
            path: vec![],
            tips: vec![head],
            hides: vec![],
        };
        let mut messages = Vec::new();
        loop {
            let page = handle.native_log(&request, &Cancel::default()).unwrap();
            for record in page.records {
                let native::LogRecord::Commit { message, .. } = record else {
                    panic!()
                };
                messages.push(String::from_utf8(message).unwrap());
            }
            if !page.more {
                break;
            }
            assert!(messages.len() < expected.len());
            request.tips = page.frontier;
        }
        assert_eq!(messages, expected, "page size {limit}");
    }
}

#[test]
fn first_parent_log_picks_the_newest_tip_again_after_each_page() {
    let repository = Repository::new();
    repository.commit_at(1_700_000_001, "root");
    repository.commit_at(1_700_000_003, "middle");
    repository.commit_at(1_700_000_004, "tip");
    let (handle, head) = open(&repository);
    let mid = resolve(&handle, "HEAD^");
    let root = resolve(&handle, "HEAD~2");
    for limit in 1..=3 {
        let mut request = LogRequest {
            flags: 1, // FIRST_PARENT
            limit,
            path: vec![],
            tips: vec![root, head],
            hides: vec![],
        };
        let mut objects = Vec::new();
        loop {
            let page = handle.native_log(&request, &Cancel::default()).unwrap();
            for record in page.records {
                let native::LogRecord::Commit { object, .. } = record else {
                    panic!()
                };
                objects.push(object);
            }
            if !page.more {
                break;
            }
            assert!(objects.len() < 3);
            request.tips = page.frontier;
        }
        assert_eq!(objects, [head, mid, root]);
    }
}

#[test]
fn first_parent_log_keeps_every_parent_of_a_merge() {
    // The wire's LOG_FIRST_PARENT, which native requests carry unchanged.
    const LOG_FIRST_PARENT: u8 = 1 << 0;
    let repository = Repository::new();
    repository.git(&["commit", "-q", "--allow-empty", "-m", "base"]);
    repository.git(&["checkout", "-q", "-b", "side"]);
    repository.git(&["commit", "-q", "--allow-empty", "-m", "side"]);
    repository.git(&["checkout", "-q", "-"]);
    repository.git(&["merge", "-q", "--no-ff", "--no-edit", "side"]);
    let (handle, head) = open(&repository);
    let log = handle
        .native_log(
            &LogRequest {
                flags: LOG_FIRST_PARENT,
                limit: 1,
                path: Vec::new(),
                tips: vec![head],
                hides: Vec::new(),
            },
            &Cancel::default(),
        )
        .unwrap();
    assert!(matches!(
        log.records.as_slice(),
        [native::LogRecord::Commit { parents, .. }] if parents.len() == 2
    ));
}

#[test]
fn parent_steps_stop_at_a_shallow_boundary() {
    let source = Repository::new();
    source.git(&["commit", "-q", "--allow-empty", "-m", "one"]);
    source.git(&["branch", "old"]);
    source.git(&["commit", "-q", "--allow-empty", "-m", "two"]);
    source.git(&["branch", "base"]);
    source.git(&["commit", "-q", "--allow-empty", "-m", "three"]);

    // `two` stays a shallow boundary even though fetching `old` brought its
    // parent `one` into the object store.
    let consumer = Repository::new();
    let remote = source.remote_path();
    consumer.git(&[
        "fetch",
        "-q",
        "--depth",
        "1",
        &remote,
        "base:refs/heads/base",
    ]);
    consumer.git(&["fetch", "-q", &remote, "old:refs/heads/old"]);
    consumer.git(&["fetch", "-q", &remote, "HEAD:refs/heads/head"]);
    let (handle, _) = native::open_path(&consumer.0).unwrap();
    let cancel = Cancel::default();
    for spec in ["base^", "base~1", "head~2", "old..base^"] {
        let error = handle.native_resolve(spec, &cancel).unwrap_err();
        assert_eq!(error.status, Status::NotFound, "{spec}");
    }
    let base = resolve(&handle, "base");
    assert_eq!(resolve(&handle, "head^"), base);
    assert_eq!(resolve(&handle, "head~1^0"), base);
}

#[test]
fn text_patch_headers_match_git_for_pure_renames_and_binary_adds() {
    // The wire's PATCH_RENAMES and PATCH_TEXT, which native requests carry
    // unchanged.
    const PATCH_RENAMES: u16 = 1 << 0;
    const PATCH_TEXT: u16 = 1 << 6;
    let repository = Repository::new();
    repository.write("text.txt", b"one\ntwo\n");
    repository.write("old.bin", b"\0old");
    repository.commit("base");
    let (handle, old) = open(&repository);
    repository.git(&["mv", "text.txt", "moved.txt"]);
    repository.git(&["rm", "-q", "old.bin"]);
    repository.write("new.bin", b"\0new");
    repository.commit("move");
    let new = resolve(&handle, "HEAD");
    let patch = handle
        .native_patch(
            &PatchRequest {
                flags: PATCH_TEXT | PATCH_RENAMES,
                context_lines: 3,
                rename_threshold: 50,
                old: Endpoint::Commit(old),
                new: Endpoint::Commit(new),
                path: Vec::new(),
                max_bytes: 64 * 1024,
                after: Vec::new(),
                after_position: 0,
                after_offset: 0,
                after_snapshot: 0,
            },
            &Cancel::default(),
        )
        .unwrap();
    let PatchResult::Text(text) = patch else {
        panic!("expected a text patch")
    };
    let git = repository.git(&["diff", "--full-index", "-M50%", "HEAD~1", "HEAD"]);
    assert_eq!(String::from_utf8(text).unwrap().trim_end(), git);
}

#[test]
fn text_patch_omits_file_labels_without_hunks() {
    const PATCH_RENAMES: u16 = 1 << 0;
    const PATCH_IGNORE_SPACE_CHANGE: u16 = 1 << 3;
    const PATCH_TEXT: u16 = 1 << 6;
    let repository = Repository::new();
    let body = |gap: &str| (0..20).fold(String::new(), |s, i| s + &format!("line{gap}{i}\n"));
    repository.write("mode", body(" ").as_bytes());
    repository.write("old", body(" ").replace("line", "word").as_bytes());
    repository.write("tail", b"before\n");
    repository.commit("base");
    let (handle, old) = open(&repository);
    let spaced = |text: String| text.replacen(' ', "  ", 1).into_bytes();
    repository.write("mode", &spaced(body(" ")));
    repository.git(&["rm", "-q", "old"]);
    repository.write("new", &spaced(body(" ").replace("line", "word")));
    // A later file must not inherit the labels of one without hunks.
    repository.write("tail", b"after\n");
    repository.git(&["add", "."]);
    repository.git(&["update-index", "--chmod=+x", "mode"]);
    repository.git(&["commit", "-qm", "whitespace"]);
    let mut request = patch_request(
        Endpoint::Commit(old),
        Endpoint::Commit(resolve(&handle, "HEAD")),
    );
    request.flags = PATCH_TEXT | PATCH_RENAMES | PATCH_IGNORE_SPACE_CHANGE;
    request.rename_threshold = 50;
    let PatchResult::Text(text) = handle.native_patch(&request, &Cancel::default()).unwrap() else {
        panic!("expected a text patch")
    };
    let text = String::from_utf8(text).unwrap();
    // Git scores similarity differently.
    let lines = |text: &str| {
        text.lines()
            .filter(|line| !line.starts_with("similarity index"))
            .map(str::to_owned)
            .collect::<Vec<_>>()
    };
    let git = repository.git(&["diff", "--full-index", "-b", "-M50%", "HEAD~1", "HEAD"]);
    assert_eq!(lines(&text), lines(&git));
    assert_eq!(text.matches("\n--- ").count(), 1);
}

#[test]
fn text_patch_reports_filtered_content_changed_along_with_its_mode() {
    const PATCH_TEXT: u16 = 1 << 6;
    let repository = Repository::new();
    repository.write(
        ".gitattributes",
        b"both filter=custom\nmode filter=custom\n",
    );
    repository.write("both", b"before\n");
    repository.write("mode", b"same\n");
    repository.commit("base");
    let (handle, old) = open(&repository);
    repository.write("both", b"after\n");
    repository.git(&["add", "."]);
    repository.git(&["update-index", "--chmod=+x", "both", "mode"]);
    repository.git(&["commit", "-qm", "change"]);
    let mut request = patch_request(
        Endpoint::Commit(old),
        Endpoint::Commit(resolve(&handle, "HEAD")),
    );
    request.flags = PATCH_TEXT;
    let PatchResult::Text(text) = handle.native_patch(&request, &Cancel::default()).unwrap() else {
        panic!("expected a text patch")
    };
    let object = |spec| repository.git(&["rev-parse", spec]);
    assert_eq!(
        String::from_utf8(text).unwrap(),
        format!(
            "diff --git a/both b/both\nold mode 100644\nnew mode 100755\nindex {}..{}\n\
             Binary files a/both and b/both differ\n\
             diff --git a/mode b/mode\nold mode 100644\nnew mode 100755\n",
            object("HEAD~1:both"),
            object("HEAD:both"),
        )
    );
}

#[test]
fn semantic_state_stream_is_typed_and_acked() {
    let repository = Repository::new();
    repository.write("tracked", b"one\n");
    repository.commit("base");
    repository.git(&[
        "remote",
        "add",
        "origin",
        "https://example.invalid/repository",
    ]);
    let (handle, _) = open(&repository);
    repository.write("tracked", b"two\n");
    repository.write("untracked", b"new\n");
    let (tx, rx) = std::sync::mpsc::channel();
    let state = handle.start_native_state(
        StateOptions {
            status: true,
            untracked: true,
            remotes: true,
            refs_latency: Duration::from_millis(5),
            status_latency: Duration::from_millis(5),
            ..StateOptions::default()
        },
        Box::new(move |event| tx.send(event).is_ok()),
    );
    let StateEvent::Snapshot { state_id, records } =
        rx.recv_timeout(Duration::from_secs(5)).unwrap()
    else {
        panic!("state engine closed unexpectedly")
    };
    assert!(
        records
            .iter()
            .any(|record| matches!(record, StateRecord::Head { .. }))
    );
    assert!(records.iter().any(|record| matches!(record,
        StateRecord::Status { path: value, .. } if value == &path("tracked")
    )));
    assert!(records.iter().any(|record| matches!(record,
        StateRecord::Status { path: value, .. } if value == &path("untracked")
    )));
    assert!(records.iter().any(|record| matches!(record,
        StateRecord::Remote { name, fetch_url, .. }
            if name == b"origin" && fetch_url.starts_with(b"https://example.invalid")
    )));
    state.ack(state_id);
}

fn watch_snapshot(stream: &StateStream) -> Vec<StateRecord> {
    let StateEvent::Snapshot { state_id, records } =
        stream.events.recv_timeout(Duration::from_secs(5)).unwrap()
    else {
        panic!("state engine closed unexpectedly")
    };
    stream.handle.ack(state_id);
    records
}

#[test]
fn worktree_generation_follows_other_checkouts_and_lock_reasons() {
    let repository = Repository::new();
    repository.git(&["commit", "-q", "--allow-empty", "-m", "base"]);
    repository.git(&["commit", "-q", "--allow-empty", "-m", "tip"]);
    repository.git(&["worktree", "add", "-q", "--detach", "linked", "HEAD"]);
    repository.git(&["worktree", "lock", "--reason", "busy", "linked"]);

    let (main, _) = open(&repository);
    let (linked, _) = native::open_path(&repository.0.join("linked")).unwrap();
    let generation = |stream: &StateStream| {
        watch_snapshot(stream)
            .into_iter()
            .find_map(|r| match r {
                StateRecord::WorktreeGeneration { count: 2, digest } => Some(digest),
                _ => None,
            })
            .expect("generation for both checkouts")
    };
    let stream = StateStream::new(&main, StateOptions::default());
    // A status watch can come and go while the refs watch stays active.
    let status = StateStream::new(&main, status_options(false, false));
    watch_snapshot(&status);
    drop(status);
    repository.wait_for_watch(".git", false);
    let tip = generation(&stream);
    // A detached checkout can move without changing any shared ref.
    repository.git(&["-C", "linked", "checkout", "-q", "--detach", "HEAD^"]);
    let base = generation(&stream);
    assert_ne!(base, tip);
    // The final state of an unlock/relock burst can still be locked.
    repository.write(".git/worktrees/linked/locked", b"in use elsewhere\n");
    assert_ne!(generation(&stream), base);

    // From a linked checkout the main worktree's HEAD is also private.
    let stream = StateStream::new(&linked, StateOptions::default());
    let attached = generation(&stream);
    repository.git(&["checkout", "-q", "--detach", "HEAD"]);
    assert_ne!(generation(&stream), attached);
}

#[test]
fn state_preserves_literal_ref_names_for_tracking_and_queries() {
    let repository = Repository::new();
    let branch = "refs/heads/topic%2Fone";
    let upstream = "refs/remotes/origin/up%2Fstream";
    repository.git(&["symbolic-ref", "HEAD", branch]);
    repository.git(&["commit", "-q", "--allow-empty", "-m", "base"]);
    repository.git(&[
        "remote",
        "add",
        "origin",
        "https://example.invalid/repository",
    ]);
    repository.git(&["update-ref", upstream, "HEAD"]);
    repository.git(&["symbolic-ref", "refs/remotes/origin/HEAD", upstream]);
    repository.git(&["branch", "--set-upstream-to", "origin/up%2Fstream"]);
    repository.git(&["branch", "unrelated"]);
    let (mut handle, head) = open(&repository);
    // Keep HEAD's branch, its upstream and the symbolic remote HEAD.
    std::sync::Arc::make_mut(&mut handle.budgets).entries_max = 3;
    let stream = StateStream::new(
        &handle,
        StateOptions {
            tracking: true,
            remotes: true,
            ..StateOptions::default()
        },
    );
    let records = watch_snapshot(&stream);
    assert!(records.iter().any(|r| matches!(r,
        StateRecord::Head { symbolic_target, .. } if symbolic_target == branch.as_bytes()
    )));
    assert!(records.iter().any(|r| matches!(r,
        StateRecord::Ref { name, .. } if name == upstream.as_bytes()
    )));
    assert!(records.iter().any(|r| matches!(r,
        StateRecord::Ref { name, symbolic: true, symbolic_target, .. }
            if name == b"refs/remotes/origin/HEAD" && symbolic_target == upstream.as_bytes()
    )));
    assert!(records.iter().any(|r| matches!(r,
        StateRecord::Remote { name, default: true, .. } if name == b"origin"
    )));
    let (name, tracking) = records
        .iter()
        .find_map(|r| match r {
            StateRecord::Upstream {
                name,
                upstream,
                gone: false,
                ..
            } => Some((name, upstream)),
            _ => None,
        })
        .expect("tracking branch");
    assert_eq!(tracking, upstream.as_bytes());
    let name = std::str::from_utf8(name).unwrap();
    assert_eq!(name, branch);
    assert_eq!(resolve(&handle, name), head);
    let log = handle
        .native_reflog(name, 0, 1, 0, &Cancel::default())
        .unwrap();
    assert!(matches!(
        log.records.as_slice(),
        [ReflogRecord::Entry { .. }]
    ));
}

#[test]
fn narrow_watches_keep_upstreams_past_the_shared_ref_limit() {
    let repository = Repository::new();
    repository.git(&["commit", "--allow-empty", "-qm", "base"]);
    repository.git(&["branch", "-M", "zzz"]);
    for branch in ["aaa", "aab", "aac", "aad", "aae", "aaf", "yyy"] {
        repository.git(&["branch", branch]);
    }
    repository.git(&[
        "remote",
        "add",
        "origin",
        "https://example.invalid/repository",
    ]);
    for name in ["yyy", "zzz"] {
        repository.git(&["update-ref", &format!("refs/remotes/origin/{name}"), "HEAD"]);
        repository.git(&[
            "branch",
            "--set-upstream-to",
            &format!("origin/{name}"),
            name,
        ]);
    }
    let (mut handle, _) = open(&repository);
    std::sync::Arc::make_mut(&mut handle.budgets).entries_max = 1;
    let watch = |ref_prefixes| {
        StateStream::new(
            &handle,
            StateOptions {
                tracking: true,
                ref_prefixes,
                ..StateOptions::default()
            },
        )
    };
    let check = |stream: &StateStream, expected: &[u8]| {
        let records = watch_snapshot(stream);
        assert!(
            records
                .iter()
                .any(|r| matches!(r, StateRecord::Ref { name, .. } if name == expected))
        );
        assert!(
            records
                .iter()
                .any(|r| matches!(r, StateRecord::Upstream { name, .. } if name == expected))
        );
    };
    // Another watch's extra candidates must not change this snapshot.
    let upstreams = |stream: &StateStream| {
        watch_snapshot(stream)
            .into_iter()
            .filter_map(|record| match record {
                StateRecord::Upstream { name, .. } => Some(name),
                _ => None,
            })
            .collect::<Vec<_>>()
    };
    let original = watch(vec![]);
    let expected = upstreams(&original);
    assert_eq!(expected, [b"refs/heads/zzz".to_vec()]);
    let narrow = watch(vec!["refs/heads/yyy".into()]);
    check(&narrow, b"refs/heads/yyy");
    assert_eq!(upstreams(&watch(vec![])), expected);
    let all = watch(vec![]);
    check(&all, b"refs/heads/zzz");
    check(&watch(vec!["refs/heads/yyy".into()]), b"refs/heads/yyy");
}

#[test]
fn state_matches_literal_ref_prefixes_before_and_after_sharing() {
    let repository = Repository::new();
    repository.git(&["commit", "-q", "--allow-empty", "-m", "base"]);
    for branch in ["topic%2Fone", "topic/one", "topic%252Fone"] {
        repository.git(&["branch", branch]);
    }
    let (mut handle, _) = open(&repository);
    // The all-refs watch exhausts its budget on the HEAD branch alone.
    std::sync::Arc::make_mut(&mut handle.budgets).entries_max = 1;
    let narrow = StateOptions {
        ref_prefixes: vec!["refs/heads/topic%2F".into()],
        ..StateOptions::default()
    };
    let check = |stream: &StateStream| {
        let names = watch_snapshot(stream)
            .into_iter()
            .filter_map(|record| match record {
                StateRecord::Ref { name, .. } if name.starts_with(b"refs/") => Some(name),
                _ => None,
            })
            .collect::<Vec<_>>();
        assert_eq!(names, [b"refs/heads/topic%2Fone".to_vec()]);
    };
    let first = StateStream::new(&handle, narrow.clone());
    check(&first);
    let all = StateStream::new(&handle, StateOptions::default());
    watch_snapshot(&all);
    check(&StateStream::new(&handle, narrow));
}

#[cfg(target_os = "linux")]
#[test]
fn state_distinguishes_non_utf8_refs_from_literal_percent_escapes() {
    use std::os::unix::ffi::OsStrExt;

    let repository = Repository::new();
    repository.git(&["commit", "-q", "--allow-empty", "-m", "base"]);
    repository.git(&["branch", "topic%FF"]);
    let name = std::ffi::OsStr::from_bytes(b".git/refs/heads/topic\xff");
    std::fs::write(
        repository.0.join(name),
        format!("{}\n", repository.git(&["rev-parse", "HEAD"])),
    )
    .unwrap();
    let (handle, _) = open(&repository);
    let records = watch_snapshot(&StateStream::new(&handle, StateOptions::default()));
    for expected in [b"refs/heads/topic%FF".as_slice(), b"refs/heads/topic\xff"] {
        assert!(
            records
                .iter()
                .any(|r| matches!(r, StateRecord::Ref { name, .. } if name == expected))
        );
    }
}

#[test]
fn discovery_returns_platform_paths() {
    let repository = Repository::new();
    repository.write("tracked", b"one\n");
    repository.commit("base");
    let page = native::discover_path(0, 1, &repository.0, None, &Cancel::default()).unwrap();
    assert!(page.records.iter().any(|record| matches!(
        record,
        native::DiscoveryRecord::Repository { git_dir, .. } if git_dir.starts_with(&repository.0)
    )));
}

#[test]
fn semantic_history_helpers_cover_resolve_merge_base_blame_and_reflog() {
    let repository = Repository::new();
    repository.write("story.txt", b"first\nsecond\n");
    repository.commit("first");
    repository.write("story.txt", b"first\nchanged\n");
    repository.commit("second");
    let (handle, head) = open(&repository);
    let parent = resolve(&handle, "HEAD^");
    let range = handle
        .native_resolve("HEAD^..HEAD", &Cancel::default())
        .unwrap();
    assert_eq!(range.tips, vec![head]);
    assert_eq!(range.hides, vec![parent]);
    assert_eq!(
        handle
            .native_merge_base(&[head, parent], &Cancel::default())
            .unwrap(),
        vec![parent]
    );

    let blame = handle
        .native_blame(head, &path("story.txt"), 1, 16, 0, &Cancel::default())
        .unwrap();
    assert!(blame.records.iter().any(|record| matches!(record,
        BlameRecord::Range { commit, .. } if *commit == parent
    )));
    assert!(blame.records.iter().any(|record| matches!(record,
        BlameRecord::Range { commit, .. } if *commit == head
    )));

    let reflog = handle
        .native_reflog("HEAD", 0, 16, 0, &Cancel::default())
        .unwrap();
    assert!(reflog.records.iter().any(|record| matches!(record,
        ReflogRecord::Entry { message, new_object, .. }
            if message.windows(b"second".len()).any(|part| part == b"second")
                && *new_object == head
    )));
}

#[test]
fn semantic_worktrees_submodules_and_invalid_paths_are_typed() {
    let child = Repository::new();
    child.write("child.txt", b"child\n");
    child.commit("child");

    let parent = Repository::new();
    parent.write("parent.txt", b"parent\n");
    parent.commit("parent");
    parent.git(&[
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        "-q",
        &child.remote_path(),
        "deps/child",
    ]);
    parent.commit("submodule");
    let (handle, _) = open(&parent);

    let worktrees = handle.native_worktrees(0, &Cancel::default()).unwrap();
    assert!(worktrees.records.iter().any(|record| matches!(record,
        WorktreeRecord::Worktree { main: true, path: Some(value), .. } if value == &parent.0
    )));

    let (_, info) = native::open_submodule_path(&handle, std::path::Path::new("deps/child"))
        .expect("open initialized submodule");
    assert!(
        info.worktree_path
            .as_deref()
            .is_some_and(|value| value.ends_with("deps/child"))
    );

    let error = handle
        .native_tree([0; 32], &[b"bad/slash".to_vec()], &[], &Cancel::default())
        .unwrap_err();
    assert_eq!(error.status, Status::Invalid);
}

#[test]
fn semantic_fetch_reports_local_remote_ref_updates() {
    if !native::fetch_available() {
        return;
    }
    let source = Repository::new();
    source.write("remote.txt", b"remote\n");
    source.commit("remote");

    let consumer = Repository::new();
    consumer.git(&["remote", "add", "origin", &source.remote_path()]);
    let (handle, _) = native::open_path(&consumer.0).unwrap();
    let result = handle
        .native_fetch("origin", &[], 0, 10_000, &Cancel::default())
        .unwrap();
    assert!(result.refs.iter().any(|reference| {
        reference.status == Status::Ok
            && reference.new_ref
            && reference.name.starts_with(b"refs/remotes/origin/")
    }));
}

#[cfg(unix)]
#[test]
fn fetch_timeout_reports_timeout_and_kills_what_git_started() {
    if !native::fetch_available() {
        return;
    }
    let source = Repository::new();
    source.git(&["commit", "-q", "--allow-empty", "-m", "remote"]);
    let consumer = Repository::new();
    consumer.git(&["remote", "add", "origin", &source.remote_path()]);
    // The remote side stalls past the deadline, leaving its pid behind.
    let pid_file = consumer.0.join("upload-pack.pid");
    consumer.git(&[
        "config",
        "remote.origin.uploadpack",
        &format!(
            "echo $$ > '{}'; sleep 30; git-upload-pack",
            pid_file.display()
        ),
    ]);
    let (handle, _) = native::open_path(&consumer.0).unwrap();
    let error = handle
        .native_fetch("origin", &[], 0, 500, &Cancel::default())
        .unwrap_err();
    assert_eq!(error.status, Status::Timeout);

    let pid = std::fs::read_to_string(&pid_file).unwrap();
    let alive = || {
        Command::new("kill")
            .args(["-0", pid.trim()])
            .stderr(std::process::Stdio::null())
            .status()
            .unwrap()
            .success()
    };
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    while alive() && std::time::Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(20));
    }
    assert!(!alive(), "upload-pack {} outlived the fetch", pid.trim());
}

fn watched_file_status(stream: &StateStream, staged: u8, unstaged: u8) -> native::Oid {
    watch_snapshot(stream)
        .into_iter()
        .find_map(|record| match record {
            StateRecord::Status {
                index_status,
                worktree_status,
                object,
                path: name,
                ..
            } if name == path("file") => {
                assert_eq!((index_status, worktree_status), (staged, unstaged));
                Some(object)
            }
            _ => None,
        })
        .expect("file status")
}

#[test]
fn status_republishes_changes_to_the_staged_blob() {
    let repository = Repository::new();
    repository.write("file", b"initial\n");
    repository.commit("base");
    repository.write("file", b"first\n");
    repository.git(&["add", "file"]);
    let first = repository.git(&["rev-parse", ":file"]);
    let (handle, _) = open(&repository);
    let stream = StateStream::new(
        &handle,
        StateOptions {
            status: true,
            refs_latency: Duration::from_millis(5),
            status_latency: Duration::from_millis(300),
            ..StateOptions::default()
        },
    );
    // Staging each edit in the same settle window leaves the worktree
    // clean. The public status object is only for worktree content.
    assert_eq!(watched_file_status(&stream, b'M', b' '), [0; 32]);
    repository.write("file", b"second\n");
    repository.git(&["add", "file"]);
    assert_eq!(watched_file_status(&stream, b'M', b' '), [0; 32]);

    // Updating only the index can also leave the same worktree hash
    // alongside the same two status letters.
    repository.write("file", b"unstaged\n");
    let disk = watched_file_status(&stream, b'M', b'M');
    assert_ne!(disk, [0; 32]);
    repository.git(&["update-index", "--cacheinfo", "100644", &first, "file"]);
    assert_eq!(watched_file_status(&stream, b'M', b'M'), disk);
}

#[test]
fn status_republishes_unhashed_worktree_edits() {
    for untracked in [false, true] {
        let repository = Repository::new();
        repository.write(if untracked { "other" } else { "file" }, b"base\n");
        repository.commit("base");
        repository.write("file", b"first change\n");
        let (mut handle, _) = open(&repository);
        let (index, worktree) = if untracked {
            (b'?', b'?')
        } else {
            // Exceed the status read limit while still fitting in a patch.
            std::sync::Arc::make_mut(&mut handle.budgets).blob_max = 8;
            (b' ', b'M')
        };
        let stream = StateStream::new(&handle, status_options(untracked, false));
        assert_eq!(watched_file_status(&stream, index, worktree), [0; 32]);
        repository.write("file", b"second change\n");
        assert_eq!(watched_file_status(&stream, index, worktree), [0; 32]);

        let mut request = patch_request(Endpoint::Index, Endpoint::Worktree);
        request.flags = if untracked { 1 << 1 } else { 0 };
        assert!(patch_page(&handle, &request).iter().any(|record| matches!(
            record, PatchRecord::Row { new_text, .. } if new_text == b"second change"
        )));
    }
}

#[test]
fn status_rechecks_line_endings_on_gitdir_changes() {
    let repository = Repository::new();
    repository.git(&["config", "core.autocrlf", "false"]);
    repository.write("file", b"line\n");
    repository.commit("base");
    repository.write("file", b"line\r\n");
    let (handle, _) = open(&repository);
    let refs = StateStream::new(&handle, StateOptions::default());
    watch_snapshot(&refs);
    let state = StateStream::new(&handle, status_options(false, false));
    // A diff tile can hold another open on the same repository.
    let (tile, _) = open(&repository);
    let request = patch_request(Endpoint::Index, Endpoint::Worktree);
    assert_eq!(state.status()["file"], (b' ', b'M'));
    assert!(!patch_page(&tile, &request).is_empty());

    repository.git(&["config", "core.autocrlf", "input"]);
    assert!(state.status().is_empty());
    assert!(patch_page(&tile, &request).is_empty());
    repository.write(".git/info/attributes", b"file -text\n");
    assert_eq!(state.status()["file"], (b' ', b'M'));
    assert!(!patch_page(&tile, &request).is_empty());
}

#[test]
fn status_republishes_untracked_line_ending_rule_changes() {
    let repository = Repository::new();
    repository.git(&["config", "core.autocrlf", "false"]);
    repository.write("tracked", b"base\n");
    repository.commit("base");
    repository.write("file", b"line\r\n");
    let (handle, _) = open(&repository);
    let stream = StateStream::new(&handle, status_options(true, false));
    let mut request = patch_request(Endpoint::Index, Endpoint::Worktree);
    request.flags = 1 << 1; // UNTRACKED
    let check = |expected: &[u8]| {
        assert_eq!(watched_file_status(&stream, b'?', b'?'), [0; 32]);
        assert!(matches!(patch_page(&handle, &request).as_slice(), [
            PatchRecord::File { .. },
            PatchRecord::Row { new_text, .. }
        ] if new_text == expected));
    };
    check(b"line\r");
    repository.git(&["config", "core.autocrlf", "input"]);
    check(b"line");
    repository.write(".git/info/attributes", b"file -text\n");
    check(b"line\r");
}

#[test]
fn status_republishes_filter_changes_without_a_content_change() {
    let repository = Repository::new();
    repository.write("file", b"base\n");
    repository.commit("base");
    repository.write("file", b"edited\n");
    let (handle, _) = open(&repository);
    let stream = StateStream::new(&handle, status_options(false, false));
    let request = patch_request(Endpoint::Index, Endpoint::Worktree);
    let oid = watched_file_status(&stream, b' ', b'M');
    assert_eq!(patch_page(&handle, &request).len(), 2);

    repository.write(".git/info/attributes", b"file filter=example\n");
    assert_eq!(watched_file_status(&stream, b' ', b'M'), oid);
    assert!(matches!(
        patch_page(&handle, &request).as_slice(),
        [PatchRecord::File { filtered: true, .. }]
    ));
}

#[test]
fn status_republishes_filter_changes_on_a_rename_source() {
    let repository = Repository::new();
    repository.write("old", b"base\n");
    repository.commit("base");
    repository.git(&["mv", "old", "file"]);
    let (handle, head) = open(&repository);
    let stream = StateStream::new(&handle, status_options(false, false));
    let mut request = patch_request(Endpoint::Commit(head), Endpoint::Index);
    request.flags = 1; // RENAMES
    let check = |expected| {
        assert_eq!(watched_file_status(&stream, b'R', b' '), [0; 32]);
        assert!(matches!(patch_page(&handle, &request).as_slice(), [
            PatchRecord::File { status: b'R', filtered, .. }
        ] if *filtered == expected));
    };
    check(false);
    repository.write(".git/info/attributes", b"old filter=example\n");
    check(true);
}

#[test]
fn status_rechecks_line_endings_when_attributes_change() {
    let repository = Repository::new();
    repository.git(&["config", "core.autocrlf", "input"]);
    repository.write(".gitattributes", b"# default\n");
    repository.write("file", b"line\n");
    repository.commit("base");
    repository.write("file", b"line\r\n");
    let (handle, _) = open(&repository);
    let state = StateStream::new(&handle, status_options(false, false));
    assert!(state.status().is_empty());

    // The disk signature and index ID of file stay the same. Only the
    // attribute changes, invalidating the previously clean comparison.
    repository.write(".gitattributes", b"file -text\n");
    assert_eq!(state.status()["file"], (b' ', b'M'));
    repository.write(".gitattributes", b"file text\n");
    assert!(!state.status().contains_key("file"));
    repository.write("file", b"edited\r\n");
    assert_eq!(state.status()["file"], (b' ', b'M'));
}

#[test]
fn status_keeps_tracked_files_and_ancestors_observable_despite_ignore_rules() {
    for untracked in [false, true] {
        let repository = Repository::new();
        repository.write("tracked.log", b"initial\n");
        repository.write("generated/nested/tracked", b"initial\n");
        repository.commit("track files before adding ignore rules");
        repository.write(".gitignore", b"*.log\ngenerated/\n");
        repository.commit("ignore tracked paths");
        repository.write("generated/cache/ignored", b"ignored\n");
        let (handle, _) = open(&repository);
        let state = StateStream::new(&handle, status_options(untracked, false));
        assert!(state.status().is_empty());
        let watches = repository.worktree_watches();
        assert!(watches.contains(&repository.0.join("generated/nested")));
        assert!(!watches.contains(&repository.0.join("generated/cache")));

        repository.write("tracked.log", b"modified tracked file\n");
        assert_eq!(state.status()["tracked.log"], (b' ', b'M'));
        repository.write("generated/nested/tracked", b"modified tracked descendant\n");
        assert_eq!(state.status()["generated/nested/tracked"], (b' ', b'M'));
        std::fs::remove_file(repository.0.join("tracked.log")).unwrap();
        assert_eq!(state.status()["tracked.log"], (b' ', b'D'));
    }
}

#[test]
fn index_changes_reconcile_tracked_exceptions_to_ignore_pruning() {
    let repository = Repository::new();
    repository.write(".gitignore", b"generated/\n");
    repository.commit("base");
    repository.write("generated/nested/tracked", b"initial\n");
    let (handle, _) = open(&repository);
    let state = StateStream::new(&handle, status_options(true, false));
    assert!(state.status().is_empty());
    let watches = || repository.worktree_watches();
    assert!(!watches().contains(&repository.0.join("generated")));

    repository.git(&["add", "-f", "generated/nested/tracked"]);
    assert_eq!(state.status()["generated/nested/tracked"], (b'A', b' '));
    repository.wait_for_watch("generated/nested", true);
    repository.write("generated/nested/tracked", b"modified after force-add\n");
    assert_eq!(state.status()["generated/nested/tracked"], (b'A', b'M'));

    repository.git(&["rm", "--cached", "-f", "generated/nested/tracked"]);
    assert!(state.status().is_empty());
    repository.wait_for_watch("generated", false);
}

#[test]
fn status_budgets_are_independent_across_shared_selections() {
    for ignored in [false, true] {
        let repository = Repository::new();
        repository.write("z-tracked", b"initial\n");
        repository.write(".gitignore", if ignored { b"a-generated/\n" } else { b"" });
        repository.commit("base");
        repository.write("z-tracked", b"modified\n");
        repository.write("z-untracked", b"untracked\n");
        for index in 0..10 {
            repository.write(&format!("a-generated/{index}"), b"generated\n");
        }
        let (mut handle, _) = open(&repository);
        handle.budgets = std::sync::Arc::new(yas_git::Budgets {
            entries_max: 8,
            ..Default::default()
        });
        // Tracked-only beside untracked, then untracked beside ignored:
        // each broader selection exhausts its own budget before z-tracked.
        let selected_options = status_options(ignored, false);
        let selected = StateStream::new(&handle, selected_options.clone());
        let expected = selected.status();
        assert_eq!(expected["z-tracked"], (b' ', b'M'));
        assert_eq!(expected.contains_key("z-untracked"), ignored);
        let broader = StateStream::new(&handle, status_options(true, ignored));
        let broad_status = broader.status();
        assert_eq!(broad_status.len(), 8);
        assert!(
            broad_status
                .keys()
                .all(|name| name.starts_with("a-generated/"))
        );

        // Attaching in the other order must also use the selected budget.
        let another = StateStream::new(&handle, selected_options);
        assert_eq!(another.status(), expected);
        repository.write("z-tracked", b"modified again\n");
        assert_eq!(selected.status(), expected);
        assert_eq!(another.status(), expected);
    }
}

#[test]
fn nested_status_paths_share_index_and_ignore_rules() {
    let repository = Repository::new();
    repository.write("nested/tracked", b"initial\n");
    repository.write("nested/.gitignore", b"*.log\ncache/\n");
    repository.commit("base");
    repository.write("nested/tracked", b"modified\n");
    repository.write("nested/untracked", b"untracked\n");
    repository.write("nested/ignored.log", b"ignored\n");
    repository.write("nested/cache/ignored", b"ignored\n");
    let (handle, _) = open(&repository);

    // Keep the shared engine alive while widening its status demand.
    let mut states = Vec::new();
    for (untracked, ignored) in [(false, false), (true, false), (true, true)] {
        let state = StateStream::new(&handle, status_options(untracked, ignored));
        let mut expected = BTreeMap::from([("nested/tracked".to_owned(), (b' ', b'M'))]);
        if untracked {
            expected.insert("nested/untracked".to_owned(), (b'?', b'?'));
        }
        if ignored {
            expected.insert("nested/ignored.log".to_owned(), (b'!', b'!'));
            expected.insert("nested/cache/ignored".to_owned(), (b'!', b'!'));
        }
        assert_eq!(state.status(), expected);
        assert_eq!(
            repository
                .worktree_watches()
                .contains(&repository.0.join("nested/cache")),
            ignored
        );
        states.push(state);
    }
}

#[test]
fn non_status_subscribers_do_not_widen_status_collection() {
    let repository = Repository::new();
    repository.write(".gitignore", b"ignored/\n");
    repository.write("tracked", b"initial\n");
    repository.commit("base");
    repository.write("ignored/nested/file", b"ignored\n");
    repository.write("tracked", b"modified\n");
    let (handle, _) = open(&repository);
    let refs = StateStream::new(
        &handle,
        StateOptions {
            status: false,
            ..status_options(true, true)
        },
    );
    assert!(refs.status().is_empty());
    let selected = StateStream::new(&handle, status_options(true, false));
    assert_eq!(selected.status().len(), 1);
    let watches = repository.worktree_watches();
    assert!(!watches.contains(&repository.0.join("ignored")));
    assert_eq!(
        yas_git::debug_status_recomputes(&repository.0.join(".git")),
        1
    );
}

#[test]
fn reattached_status_selection_observes_changes_made_while_pruned() {
    let repository = Repository::new();
    repository.write(".gitignore", b"ignored/\n");
    repository.commit("base");
    repository.write("ignored/first", b"ignored\n");
    let (handle, _) = open(&repository);
    let selected = StateStream::new(&handle, status_options(true, false));
    assert!(selected.status().is_empty());
    let broader = StateStream::new(&handle, status_options(true, true));
    assert_eq!(broader.status().len(), 1);
    drop(broader);

    // Wait for the asynchronous detach to disarm this directory. Writes
    // inside it then cannot invalidate a cached ignored-status segment.
    repository.wait_for_watch("ignored", false);
    repository.write("ignored/second", b"new ignored file\n");
    let broader = StateStream::new(&handle, status_options(true, true));
    assert_eq!(broader.status().len(), 2);
}

#[test]
fn patches_of_one_repository_keep_their_own_continuations() {
    let repository = Repository::new();
    repository.git(&["config", "core.autocrlf", "false"]);
    repository.write("tracked", b"base\n");
    repository.commit("base");
    repository.write("a", "one\n".repeat(50).as_bytes());
    repository.write("b", "one\n".repeat(50).as_bytes());
    let (handle, _) = native::open_path(&repository.0).unwrap();
    let request = |name: &str| {
        let mut request = patch_request(Endpoint::Empty, Endpoint::Worktree);
        request.flags = 1 << 1; // UNTRACKED
        request.max_bytes = 256;
        request.path = path(name);
        request
    };
    let mut requests = [request("a"), request("b")];
    let mut resume = |handle: &yas_git::RepoHandle, index: usize| {
        let request = &mut requests[index];
        let records = patch_page(handle, request);
        let Some(PatchRecord::Cursor {
            after, position, ..
        }) = records.last()
        else {
            panic!("expected another page");
        };
        request.after = after.clone();
        request.after_position = *position;
    };
    resume(&handle, 0);
    resume(&handle, 1);
    // Reading either file again would now fail, so both patches can only
    // continue from what the engine kept in memory.
    std::fs::remove_file(repository.0.join("a")).unwrap();
    std::fs::remove_file(repository.0.join("b")).unwrap();
    for index in [0, 1, 0, 1] {
        resume(&handle, index);
    }
    // The timer that expires one page also expires everything older.
    handle.pending_patch_cleanup()();
    assert!(
        handle
            .native_patch_page(&requests[0], 4096, 4 * 1024 * 1024, &Cancel::default())
            .is_err()
    );
}

#[test]
fn patch_auto_text_respects_the_blob_limit_for_an_unrelated_index_version() {
    let repository = Repository::new();
    repository.write(".gitattributes", b"file text=auto\n");
    repository.write("file", b"old\n");
    repository.commit("base");
    repository.write("file", &[b'x'; 65536]);
    repository.git(&["add", "file"]);
    repository.write("file", b"new\r\n");
    let (mut handle, head) = open(&repository);
    let limits = std::sync::Arc::make_mut(&mut handle.budgets);
    limits.patch_blob_max = 1024;
    limits.blob_max = 1024;
    for (old, new) in [
        (Endpoint::Commit(head), Endpoint::Worktree),
        (Endpoint::Worktree, Endpoint::Commit(head)),
    ] {
        let mut request = patch_request(old, new);
        assert!(matches!(
            patch_page(&handle, &request).as_slice(),
            [PatchRecord::File { binary: true, .. }]
        ));
        request.flags = 1 << 6; // TEXT
        assert_eq!(
            handle
                .native_patch(&request, &Cancel::default())
                .unwrap_err()
                .status,
            Status::ResourceExhausted
        );
    }
}

#[test]
fn oversized_worktree_text_still_compares_clean_across_crlf_boundaries() {
    let repository = Repository::new();
    repository.write(".gitattributes", b"forced text\nauto text=auto\n");
    let mut lf = vec![b'x'; 65535];
    lf.extend_from_slice(b"\nlast\n");
    for path in ["forced", "auto"] {
        repository.write(path, &lf);
    }
    repository.commit("base");
    let (mut handle, _) = open(&repository);
    std::sync::Arc::make_mut(&mut handle.budgets).patch_blob_max = 16384;
    let mut crlf = vec![b'x'; 65535];
    crlf.extend_from_slice(b"\r\nlast\r\n");
    for path in ["forced", "auto"] {
        repository.write(path, &crlf);
    }
    let mut request = patch_request(Endpoint::Index, Endpoint::Worktree);
    for flags in [0, 1 << 4] {
        request.flags = flags;
        assert!(patch_page(&handle, &request).is_empty());
        std::mem::swap(&mut request.old, &mut request.new);
    }
    // A real content change must still be listed without reading the blob.
    crlf[0] = b'y';
    repository.write("auto", &crlf);
    assert!(matches!(patch_page(&handle, &request).as_slice(), [
        PatchRecord::File { binary: true, new_path, .. }
    ] if new_path == &Some(path("auto"))));
}

#[test]
fn patch_lists_a_side_over_its_read_limit_without_rows() {
    let repository = Repository::new();
    repository.write("large", &b"text\n".repeat(1000));
    repository.write("small", b"text\n");
    repository.commit("base");
    let (mut handle, head) = open(&repository);
    std::sync::Arc::make_mut(&mut handle.budgets).patch_blob_max = 1024;
    for new in [Endpoint::Commit(head), Endpoint::Worktree] {
        let records = patch_page(&handle, &patch_request(Endpoint::Empty, new));
        assert!(
            matches!(
                records.as_slice(),
                [
                    PatchRecord::File { binary: true, .. },
                    PatchRecord::File { binary: false, .. },
                    PatchRecord::Row { .. },
                ]
            ),
            "{records:?}"
        );
    }
}

#[test]
fn reflog_uses_the_literal_ref_name() {
    let repository = Repository::new();
    repository.git(&["commit", "-q", "--allow-empty", "-m", "base"]);
    for name in ["refs/heads/topic/one", "refs/heads/topic%2Fone"] {
        repository.git(&["update-ref", "--create-reflog", "-m", name, name, "HEAD"]);
    }
    let (handle, _) = open(&repository);
    let name = "refs/heads/topic%2Fone";
    let page = handle
        .native_reflog(name, 0, 1, 0, &Cancel::default())
        .unwrap();
    assert!(matches!(
        page.records.as_slice(),
        [ReflogRecord::Entry { message, .. }] if message == name.as_bytes()
    ));
}

#[test]
fn reflog_pages_across_messages_larger_than_the_read_buffer() {
    let repository = Repository::new();
    repository.git(&["commit", "-q", "--allow-empty", "-m", "base"]);
    let head = repository.git(&["rev-parse", "HEAD"]);
    let long = "x".repeat(100_000);
    let messages = ["oldest", long.as_str(), "newest"];
    let log = messages
        .iter()
        .map(|msg| format!("{head} {head} YAS <yas@example.invalid> 1700000000 +0000\t{msg}\n"))
        .collect::<String>();
    repository.write(".git/logs/HEAD", log.as_bytes());
    let (mut handle, _) = open(&repository);
    // The middle record fits exactly, including its 86-byte SHA-1
    // record header. Only the byte budget forces these page breaks.
    std::sync::Arc::make_mut(&mut handle.budgets).bytes_max = long.len() + 86;
    for oldest_first in [false, true] {
        for pos in 0..3 {
            let page = handle
                .native_reflog("HEAD", u8::from(oldest_first), 3, pos, &Cancel::default())
                .unwrap();
            let index = if oldest_first { pos } else { 2 - pos } as usize;
            assert!(matches!(
                page.records.first(),
                Some(ReflogRecord::Entry { message, .. }) if message == messages[index].as_bytes()
            ));
            if pos < 2 {
                assert!(matches!(
                    page.records.last(),
                    Some(ReflogRecord::Cursor(next)) if *next == pos + 1
                ));
            } else {
                assert_eq!(page.records.len(), 1);
            }
        }
    }
    // Even the largest permitted reverse window cannot hold this entry.
    std::sync::Arc::make_mut(&mut handle.budgets).bytes_max = 1024;
    for flags in [0, 1] {
        let error = handle
            .native_reflog("HEAD", flags, 3, 1, &Cancel::default())
            .unwrap_err();
        assert_eq!(error.status, Status::ResourceExhausted);
    }
}

#[test]
fn oldest_reflog_page_does_not_read_the_rest_of_the_file() {
    let repository = Repository::new();
    repository.git(&["commit", "-q", "--allow-empty", "-m", "base"]);
    let (handle, _) = open(&repository);
    let log = repository.0.join(".git/logs/HEAD");
    let first = std::fs::read(&log).unwrap();
    // Two complete entries suffice for a one-entry page and its cursor.
    std::fs::write(&log, first.repeat(2)).unwrap();
    std::fs::OpenOptions::new()
        .write(true)
        .open(&log)
        .unwrap()
        .set_len(64 * 1024 * 1024)
        .unwrap();
    let before = thread_read_count();
    let page = handle
        .native_reflog("HEAD", 1, 1, 0, &Cancel::default())
        .unwrap();
    assert!(matches!(
        page.records.as_slice(),
        [ReflogRecord::Entry { .. }, ReflogRecord::Cursor(1)]
    ));
    if let (Some(before), Some(after)) = (before, thread_read_count()) {
        assert!(
            after - before < 1024 * 1024,
            "read {} bytes",
            after - before
        );
    }
}

#[test]
fn reflog_resolves_worktree_private_and_shared_logs_in_both_orders() {
    let repository = Repository::new();
    repository.git(&["commit", "-q", "--allow-empty", "-m", "base"]);
    repository.git(&["worktree", "add", "-q", "--detach", "linked", "HEAD"]);
    let head = repository.git(&["rev-parse", "HEAD"]);
    let branch = repository.git(&["symbolic-ref", "HEAD"]);
    for (name, message) in [
        ("logs/HEAD".to_owned(), "main"),
        ("worktrees/linked/logs/HEAD".to_owned(), "linked"),
        (format!("logs/{branch}"), "shared"),
    ] {
        let line = format!("{head} {head} YAS <yas@example.invalid> 1700000000 +0000\t{message}\n");
        repository.write(&format!(".git/{name}"), line.as_bytes());
    }
    let (handle, _) = native::open_path(&repository.0.join("linked")).unwrap();
    for (name, expected) in [
        ("HEAD", "linked"),
        ("main-worktree/HEAD", "main"),
        ("worktrees/linked/HEAD", "linked"),
        (branch.as_str(), "shared"),
    ] {
        for flags in [0, 1] {
            let page = handle
                .native_reflog(name, flags, 1, 0, &Cancel::default())
                .unwrap();
            assert!(
                matches!(
                    page.records.as_slice(),
                    [ReflogRecord::Entry { message, .. }] if message == expected.as_bytes()
                ),
                "{name} {flags}: {:?}",
                page.records
            );
        }
    }
}

#[test]
fn worktrees_preserve_literal_branch_names_and_bound_lock_reads() {
    let repository = Repository::new();
    repository.git(&["commit", "-q", "--allow-empty", "-m", "base"]);
    repository.git(&["worktree", "add", "-q", "-b", "topic%2Fone", "linked"]);
    repository.git(&["worktree", "lock", "--reason", "50% complete", "linked"]);
    let (mut handle, _) = open(&repository);
    let cancel = Cancel::default();
    let page = handle.native_worktrees(1, &cancel).unwrap();
    let [
        WorktreeRecord::Worktree {
            branch,
            lock_reason,
            locked: true,
            ..
        },
    ] = page.records.as_slice()
    else {
        panic!("expected a locked worktree");
    };
    assert_eq!(branch, b"refs/heads/topic%2Fone");
    assert_eq!(lock_reason, "50% complete");

    std::sync::Arc::make_mut(&mut handle.budgets).bytes_max = 1024;
    repository.write(".git/worktrees/linked/locked", &vec![b'x'; 2 * 1024 * 1024]);
    let before = thread_read_count();
    let page = handle.native_worktrees(0, &cancel).unwrap();
    assert!(matches!(
        page.records.as_slice(),
        [
            WorktreeRecord::Worktree { main: true, .. },
            WorktreeRecord::Cursor(1)
        ]
    ));
    let error = handle.native_worktrees(1, &cancel).unwrap_err();
    assert_eq!(error.status, Status::ResourceExhausted);
    if let (Some(before), Some(after)) = (before, thread_read_count()) {
        assert!(
            after - before < 1024 * 1024,
            "read {} bytes",
            after - before
        );
    }
}
