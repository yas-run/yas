use super::*;
use yas_git_wire::{
    QueryCursor, QueryRecord, TypedRecord,
    request_kind::{OPEN, QUERY},
};
use yas_wire::schema::transfer::event;

#[tokio::test]
async fn byte_transfers_reserve_space_for_the_event_header_and_offset() {
    let peer = ReceiveLimits {
        max_frame: 64 * 1024,
        ..ReceiveLimits::recommended(0)
    };
    let control = FlowControl::for_transfer(
        peer.max_buffered,
        Arc::new(CreditBudget::new(peer.max_buffered)),
        peer,
        Mode::Byte,
    );
    let cancel = ConnectionCancellation::default();
    let available = control
        .available(0, TRANSFER_CHUNK, &cancel, &cancel)
        .await
        .unwrap();
    let event = ByteData {
        transfer_id: 2,
        offset: 0,
        data: vec![0; available],
    };
    let header = FrameHeader::event(family::TRANSFER, event::BYTE_DATA);
    assert_eq!(
        header.encoded_len() + event.encode().unwrap().len(),
        peer.max_frame as usize
    );
}

#[tokio::test]
async fn completed_pages_release_credit_before_dispatch_handles_transfer_finished() {
    // The peer can read CLOSE and request another page while the dispatcher
    // is still processing the last CREDIT for this one.
    for mode in [Mode::Message, Mode::Byte] {
        let budget = Arc::new(CreditBudget::new(1024));
        let control = Arc::new(FlowControl::new(1024, budget.clone()));
        let mut out = test_outbound(4096, 4096, 4096);
        let (internal, _pending) = mpsc::channel(1);
        let cancellation = ConnectionCancellation::default();
        match mode {
            Mode::Message => {
                let _published = spawn_message_transfer_confirmed(
                    2,
                    vec![vec![42]],
                    control.clone(),
                    out.sender.clone(),
                    internal,
                    cancellation.clone(),
                    true,
                );
            }
            Mode::Byte => spawn_byte_transfer_with_sensitivity(
                2,
                vec![42],
                control.clone(),
                out.sender.clone(),
                internal,
                cancellation.clone(),
                None,
                true,
            ),
        }
        let close = timeout(TEST_TIMEOUT, async {
            let _data = out.receivers.recv(&cancellation).await.unwrap();
            out.receivers.recv(&cancellation).await.unwrap()
        })
        .await
        .unwrap();
        assert_eq!(close.frame.header.kind, event::CLOSE);
        assert!(control.grant(1025));
        assert_eq!(FlowControl::new(1024, budget).initial_limit(), 1024);
    }
}

const FRAME: u32 = 4096;

async fn open_repository(
    max_frame: u32,
    root: &std::path::Path,
) -> (
    DuplexStream,
    FrameCodec,
    tokio::task::JoinHandle<()>,
    ResultPrefix,
) {
    let (mut client, codec, server_task) = small_frame_session(family::GIT, max_frame).await;
    write_request(
        &mut client,
        &codec,
        family::GIT,
        OPEN,
        10,
        &yas_git_wire::Open {
            source: yas_git_wire::RepositorySource::PlatformPath(
                root.as_os_str().as_encoded_bytes().to_vec(),
            ),
            extensions: Extensions::default(),
        },
    )
    .await;
    let opened = next_sensitive_result(&mut client, &codec, family::GIT, OPEN, 10).await;
    (client, codec, server_task, opened)
}

// The OPEN answer repeats the worktree prefix in the canonical git directory.
#[cfg(target_os = "linux")]
#[tokio::test]
async fn oversized_git_open_does_not_close_the_session() {
    let root = tempfile::tempdir().unwrap();
    let deep = root.path().join(format!("{}/", "a".repeat(220)).repeat(10));
    std::fs::create_dir_all(&deep).unwrap();
    assert!(
        std::process::Command::new("git")
            .args(["init", "-q"])
            .current_dir(&deep)
            .status()
            .unwrap()
            .success()
    );
    let (mut client, codec, server_task, opened) = open_repository(FRAME, &deep).await;
    assert_eq!(opened.status, Status::ResourceExhausted);
    let ping = yas_wire::core::request_kind::PING;
    write_request(
        &mut client,
        &codec,
        family::CORE,
        ping,
        11,
        &Ping {
            sender_monotonic_ns: 1,
        },
    )
    .await;
    assert_eq!(
        next_result(&mut client, &codec, family::CORE, ping, 11)
            .await
            .status,
        Status::Ok
    );
    drop(client);
    timeout(TEST_TIMEOUT, server_task).await.unwrap().unwrap();
}

async fn open_patch(
    max_frame: u32,
    root: &std::path::Path,
    path: &str,
    line: &[u8],
    credit: u64,
) -> (
    DuplexStream,
    FrameCodec,
    tokio::task::JoinHandle<()>,
    yas_git_wire::Query,
) {
    std::fs::create_dir_all(root.join(path).parent().unwrap()).unwrap();
    std::fs::write(root.join(path), line).unwrap();
    for args in [["init", "-q"], ["add", path]] {
        assert!(
            std::process::Command::new("git")
                .args(args)
                .current_dir(root)
                .status()
                .unwrap()
                .success()
        );
    }
    let (client, codec, server_task, opened) = open_repository(max_frame, root).await;
    assert_eq!(opened.status, Status::Ok);
    let query = yas_git_wire::Query {
        repository_handle: yas_git_wire::OpenResult::decode(&opened.body)
            .unwrap()
            .repository_handle,
        max_records: 0,
        initial_receive_credit: credit,
        cursor: QueryCursor::Start,
        body: yas_git_wire::QueryBody::Patch {
            left: yas_git_wire::QueryEndpoint::Empty,
            right: yas_git_wire::QueryEndpoint::Index,
            path: None,
            context_lines: 0,
            rename_threshold: 0,
            max_bytes: 0,
            flags: 0,
        },
        extensions: Extensions(vec![yas_git_wire::patch_fragment_extension()]),
    };
    (client, codec, server_task, query)
}

#[test]
fn cancel_skips_git_opens_queued_behind_other_disk_work() {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .max_blocking_threads(1)
        .build()
        .unwrap()
        .block_on(async {
            let state = crate::tests::process_transport::test_state(crate::process::Server::new(
                false, true,
            ));
            let session = crate::yas_git_adapter::Runtime::new(state)
                .session()
                .unwrap();
            let cancel = session.cancel_token();
            let root = tempfile::tempdir().unwrap();
            let request = yas_git_wire::Open {
                source: yas_git_wire::RepositorySource::PlatformPath(
                    root.path().as_os_str().as_encoded_bytes().to_vec(),
                ),
                extensions: Extensions::default(),
            };
            let release = hold_worker();
            let request = session.prepare_open(request).unwrap();
            let mut opening = std::pin::pin!(session.open(request, None, cancel.clone()));
            // Poll through the initial cancellation check and into spawn_blocking.
            tokio::select! {
                biased;
                _ = &mut opening => panic!("worker was busy"),
                _ = std::future::ready(()) => {}
            }
            cancel.cancel();
            release.send(()).unwrap();
            assert!(matches!(opening.await, Err(error) if error.status == Status::Cancelled));
        });
}

async fn publish_repository(
    service: &crate::yas_git_adapter::Session,
    path: &std::path::Path,
) -> u64 {
    let prepared = service
        .prepare_open(yas_git_wire::Open {
            source: yas_git_wire::RepositorySource::PlatformPath(
                path.as_os_str().as_encoded_bytes().to_vec(),
            ),
            extensions: Extensions::default(),
        })
        .unwrap();
    let opened = service
        .open(prepared, None, yas_git::Cancel::default())
        .await
        .unwrap();
    yas_git_wire::OpenResult::decode(&service.publish_open(opened, FRAME as usize).unwrap())
        .unwrap()
        .repository_handle
}

#[tokio::test]
async fn git_reads_keep_their_repository_when_close_precedes_the_first_worker_poll() {
    let root = tempfile::tempdir().unwrap();
    for path in [".", "child"] {
        assert!(
            std::process::Command::new("git")
                .args(["init", "-q", path])
                .current_dir(root.path())
                .status()
                .unwrap()
                .success()
        );
    }
    let state =
        crate::tests::process_transport::test_state(crate::process::Server::new(false, true));
    let (mut session, mut receiver, mut out) = completion::session(
        Services::from_state(&state),
        ReceiveLimits::recommended(0),
        family::GIT,
    )
    .await;
    let service = session.git.as_ref().unwrap().session.clone();
    let repository_handle = publish_repository(&service, root.path()).await;
    let query = Frame {
        header: FrameHeader::request(family::GIT, QUERY, 10),
        payload: yas_git_wire::Query {
            repository_handle,
            max_records: 1,
            cursor: QueryCursor::Start,
            initial_receive_credit: 0,
            body: yas_git_wire::QueryBody::Worktrees,
            extensions: Extensions::default(),
        }
        .encode()
        .unwrap(),
    };
    let child = Frame {
        header: FrameHeader::request(family::GIT, OPEN, 12),
        payload: yas_git_wire::Open {
            source: yas_git_wire::RepositorySource::Submodule {
                parent_repository: repository_handle,
                path: yas_fs_wire::Path {
                    components: vec![b"child".to_vec()],
                },
            },
            extensions: Extensions::default(),
        }
        .encode()
        .unwrap(),
    };
    session
        .start_git_operation(query.clone(), None)
        .await
        .unwrap();
    session.start_git_operation(child, None).await.unwrap();
    service.close(repository_handle).unwrap();
    let cancellation = session.cancellation.clone();
    let mut statuses = Vec::new();
    for _ in 0..2 {
        let event = completion::next_completion(&mut receiver).await;
        let Internal::GitComplete { frame, .. } = &event else {
            panic!()
        };
        let id = frame.header.request_id.unwrap();
        let frames =
            completion::write_while(session.handle_internal(event), &mut out, &cancellation).await;
        statuses.push(completion::result(&frames, id).status);
    }
    assert_eq!(statuses, [Status::Ok, Status::Ok]);
    // The pinned references are private to the admitted requests.
    let late = completion::write_while(
        session.start_git_operation(query, None),
        &mut out,
        &cancellation,
    )
    .await;
    assert_eq!(completion::result(&late, 10).status, Status::NotFound);
}

#[cfg(unix)]
#[tokio::test]
async fn pending_fetch_pins_its_repository_and_operation_id_before_the_worker_runs() {
    use yas_git_wire::request_kind::FETCH;

    if !yas_git::native::fetch_available() {
        return;
    }
    let root = tempfile::tempdir().unwrap();
    for args in [
        &["init", "-q"][..],
        &["commit", "--allow-empty", "-qm", "base"],
    ] {
        assert!(
            std::process::Command::new("git")
                .args(["-c", "user.name=t", "-c", "user.email=t@t"])
                .args(args)
                .current_dir(root.path())
                .status()
                .unwrap()
                .success()
        );
    }
    let state =
        crate::tests::process_transport::test_state(crate::process::Server::new(false, true));
    let (mut session, mut receiver, mut out) = completion::session(
        Services::from_state(&state),
        ReceiveLimits::recommended(0),
        family::GIT,
    )
    .await;
    let service = session.git.as_ref().unwrap().session.clone();
    let repository_handle = publish_repository(&service, root.path()).await;
    let fetch = |id, timeout_ms| Frame {
        header: FrameHeader::request(family::GIT, FETCH, id),
        payload: yas_git_wire::Fetch {
            repository_handle,
            operation_id: [1; 16],
            flags: 0,
            timeout_ms,
            remote: b".".to_vec(),
            refspecs: vec![b"HEAD:refs/yas/test".to_vec()],
            extensions: Extensions::default(),
        }
        .encode()
        .unwrap(),
    };
    // This task does not yield between admission and CLOSE. The worker
    // must keep its own handle even when first polled after that boundary.
    session
        .start_git_operation(fetch(11, 10_000), None)
        .await
        .unwrap();
    service.close(repository_handle).unwrap();
    let cancellation = session.cancellation.clone();
    for (id, timeout_ms, status) in [(12, 10_000, Status::Busy), (13, 20_000, Status::Conflict)] {
        let frames = completion::write_while(
            session.start_git_operation(fetch(id, timeout_ms), None),
            &mut out,
            &cancellation,
        )
        .await;
        assert_eq!(completion::result(&frames, id).status, status);
    }
    let result = loop {
        let event = timeout(TEST_TIMEOUT, receiver.recv())
            .await
            .unwrap()
            .unwrap();
        let complete = matches!(event, Internal::GitComplete { .. });
        let frames =
            completion::write_while(session.handle_internal(event), &mut out, &cancellation).await;
        if complete {
            break completion::result(&frames, 11);
        }
    };
    assert_eq!(result.status, Status::Ok);
    assert_eq!(
        yas_git_wire::FetchResult::decode(&result.body)
            .unwrap()
            .refs[0]
            .status,
        Status::Ok.code()
    );
}

#[cfg(unix)]
#[tokio::test]
async fn oversized_git_fetch_reports_completion_and_keeps_the_session_live() {
    if !yas_git::native::fetch_available() {
        return;
    }
    let root = tempfile::tempdir().unwrap();
    let (mut client, codec, server_task, query) =
        open_patch(FRAME, root.path(), "a", b"text", 0).await;
    assert!(
        std::process::Command::new("git")
            .args([
                "-c",
                "user.name=t",
                "-c",
                "user.email=t@t",
                "commit",
                "-qm",
                "base"
            ])
            .current_dir(root.path())
            .status()
            .unwrap()
            .success()
    );
    // Fetch locally. The request fits in 4 KiB, but each returned ref
    // also includes an object ID and status.
    let fetch = yas_git_wire::request_kind::FETCH;
    write_request(
        &mut client,
        &codec,
        family::GIT,
        fetch,
        11,
        &yas_git_wire::Fetch {
            repository_handle: query.repository_handle,
            operation_id: [1; 16],
            flags: 0,
            timeout_ms: 10_000,
            remote: b".".to_vec(),
            refspecs: (0..100)
                .map(|id| format!("HEAD:refs/yas/test{id}").into_bytes())
                .collect(),
            extensions: Extensions::default(),
        },
    )
    .await;
    for done in [false, true] {
        let frame = next_frame(&mut client, &codec).await;
        assert_eq!(frame.header.kind, yas_git_wire::event_kind::PROGRESS);
        let progress = yas_git_wire::Progress::decode(&frame.payload).unwrap();
        assert_eq!(
            progress.flags & yas_wire::schema::git::PROGRESS_DONE as u8 != 0,
            done
        );
        if done {
            assert_eq!(progress.current, 100);
        }
    }
    let result = next_sensitive_result(&mut client, &codec, family::GIT, fetch, 11).await;
    assert_eq!(result.status, Status::ResourceExhausted);
    write_request(&mut client, &codec, family::GIT, QUERY, 12, &query).await;
    assert_eq!(
        next_sensitive_result(&mut client, &codec, family::GIT, QUERY, 12)
            .await
            .status,
        Status::Ok
    );
    drop(client);
    timeout(TEST_TIMEOUT, server_task).await.unwrap().unwrap();
}

#[tokio::test]
async fn small_frames_can_page_a_large_row_without_transfer_credit() {
    let root = tempfile::tempdir().unwrap();
    let line = vec![b'x'; 10 * 1024];
    let (mut client, codec, server_task, query) =
        open_patch(FRAME, root.path(), "line", &line, 0).await;
    // A Git v1 reader that cannot decode fragments must receive a typed
    // failure without losing its session or the open repository.
    let mut legacy = query.clone();
    legacy.extensions = Extensions::default();
    write_request(&mut client, &codec, family::GIT, QUERY, 11, &legacy).await;
    let result = next_sensitive_result(&mut client, &codec, family::GIT, QUERY, 11).await;
    assert_eq!(result.status, Status::ResourceExhausted);
    let (old, new) = read_inline_row(&mut client, &codec, query, Vec::new()).await;
    assert!(old.is_empty());
    assert_eq!(new, line);
    drop(client);
    timeout(TEST_TIMEOUT, server_task).await.unwrap().unwrap();
}

// The header repeats the path on both sides, the cursor only once.
#[cfg(target_os = "linux")]
#[tokio::test]
async fn modified_file_can_page_inline_when_its_header_exceeds_half_the_frame() {
    let root = tempfile::tempdir().unwrap();
    let path = format!("{}line", format!("{}/", "a".repeat(220)).repeat(5));
    let (mut client, codec, server_task, mut query) =
        open_patch(FRAME, root.path(), &path, b"before", 0).await;
    let line = vec![b'x'; 4096];
    std::fs::write(root.path().join(path), &line).unwrap();
    let yas_git_wire::QueryBody::Patch { left, right, .. } = &mut query.body else {
        unreachable!()
    };
    *left = yas_git_wire::QueryEndpoint::Index;
    *right = yas_git_wire::QueryEndpoint::Worktree;
    let (old, new) = read_inline_row(&mut client, &codec, query, Vec::new()).await;
    assert_eq!(old, b"before");
    assert_eq!(new, line);
    drop(client);
    timeout(TEST_TIMEOUT, server_task).await.unwrap().unwrap();
}

async fn read_inline_row(
    client: &mut DuplexStream,
    codec: &FrameCodec,
    mut query: yas_git_wire::Query,
    mut new: Vec<u8>,
) -> (Vec<u8>, Vec<u8>) {
    let mut old = Vec::new();
    for id in 12..32 {
        write_request(client, codec, family::GIT, QUERY, id, &query).await;
        let result = next_sensitive_result(client, codec, family::GIT, QUERY, id).await;
        assert_eq!(result.status, Status::Ok);
        let page = yas_git_wire::QueryPage::decode(&result.body).unwrap();
        let yas_git_wire::PageDelivery::Inline(records) = page.delivery else {
            panic!("expected inline delivery");
        };
        let Some(QueryRecord::PatchRowFragment(fragment)) =
            QueryRecord::decode_typed(records.last().unwrap()).unwrap()
        else {
            panic!("expected row fragment");
        };
        assert_eq!(fragment.offset, (old.len() + new.len()) as u64);
        old.extend_from_slice(&fragment.row.old_text);
        new.extend_from_slice(&fragment.row.new_text);
        query.cursor = page.next_cursor;
        if !fragment.more {
            break;
        }
    }
    assert_eq!(query.cursor, QueryCursor::Start);
    (old, new)
}

// A >2 KiB filesystem path exceeds the native limit on some platforms.
#[cfg(target_os = "linux")]
#[tokio::test]
async fn a_final_inline_page_can_use_the_space_reserved_for_its_cursor() {
    let root = tempfile::tempdir().unwrap();
    let path = format!("{}line", format!("{}/", "a".repeat(220)).repeat(10));
    let (mut client, codec, server_task, query) =
        open_patch(FRAME, root.path(), &path, b"text", 0).await;
    write_request(&mut client, &codec, family::GIT, QUERY, 11, &query).await;
    let result = next_sensitive_result(&mut client, &codec, family::GIT, QUERY, 11).await;
    assert_eq!(result.status, Status::Ok);
    let page = yas_git_wire::QueryPage::decode(&result.body).unwrap();
    assert_eq!(page.next_cursor, QueryCursor::Start);
    assert!(
        matches!(page.delivery, yas_git_wire::PageDelivery::Inline(records) if records.len() == 2)
    );
    drop(client);
    timeout(TEST_TIMEOUT, server_task).await.unwrap().unwrap();
}

#[tokio::test]
async fn text_smaller_than_the_inline_cap_can_stream_through_a_smaller_window() {
    let root = tempfile::tempdir().unwrap();
    let line = vec![b'x'; 10 * 1024];
    let (mut client, codec, server_task, mut query) =
        open_patch(FRAME, root.path(), "line", &line, 2048).await;
    let yas_git_wire::QueryBody::Patch { flags, .. } = &mut query.body else {
        unreachable!()
    };
    *flags = yas_wire::schema::git::PATCH_TEXT as u16;
    query.extensions = Extensions::default();
    write_request(&mut client, &codec, family::GIT, QUERY, 11, &query).await;
    let result = next_sensitive_result(&mut client, &codec, family::GIT, QUERY, 11).await;
    assert_eq!(result.status, Status::Ok);
    let page = yas_git_wire::QueryPage::decode(&result.body).unwrap();
    let yas_git_wire::PageDelivery::Inline(records) = page.delivery else {
        panic!("expected a single inline content descriptor");
    };
    let Some(QueryRecord::PatchContent(content)) = QueryRecord::decode_typed(&records[0]).unwrap()
    else {
        panic!("expected text patch");
    };
    let yas_git_wire::ContentDelivery::Transfer(desc) = content.delivery else {
        panic!("expected BYTE delivery");
    };
    assert_eq!(desc.sender_send_credit, query.initial_receive_credit);
    let mut bytes = Vec::new();
    loop {
        let frame = next_frame(&mut client, &codec).await;
        assert_eq!(frame.header.family, family::TRANSFER);
        assert!(frame.header.sensitive);
        if frame.header.kind == event::CLOSE {
            let close = Close::decode(&frame.payload).unwrap();
            assert_eq!(close.transfer_id, desc.transfer_id);
            assert_eq!(close.final_data_bytes, content.byte_len);
            break;
        }
        assert_eq!(frame.header.kind, event::BYTE_DATA);
        let data = ByteData::decode(&frame.payload).unwrap();
        assert_eq!(data.transfer_id, desc.transfer_id);
        assert_eq!(data.offset, bytes.len() as u64);
        bytes.extend_from_slice(&data.data);
        write_event(
            &mut client,
            &codec,
            family::TRANSFER,
            event::CREDIT,
            &Credit {
                transfer_id: desc.transfer_id,
                cumulative_limit: bytes.len() as u64 + query.initial_receive_credit,
            },
        )
        .await;
    }
    assert_eq!(bytes.len() as u64, content.byte_len);
    assert!(bytes.starts_with(b"diff --git a/line b/line"));
    assert!(
        bytes
            .split(|&b| b == b'\n')
            .any(|row| row.strip_prefix(b"+") == Some(line.as_slice()))
    );
    drop(client);
    timeout(TEST_TIMEOUT, server_task).await.unwrap().unwrap();
}

#[tokio::test]
async fn patch_fragments_fit_the_receive_window_and_negotiated_frames() {
    const CREDIT: u64 = 160 * 1024;
    let root = tempfile::tempdir().unwrap();
    let line = vec![b'x'; 260 * 1024];
    let (mut client, codec, server_task, mut query) =
        open_patch(FRAME, root.path(), "line", &line, CREDIT).await;
    // A small page fits inline even when the frame is smaller than the
    // maximum possible cursor. It needs no Transfer credit.
    let mut small = query.clone();
    small.initial_receive_credit = 0;
    let yas_git_wire::QueryBody::Patch { max_bytes, .. } = &mut small.body else {
        unreachable!()
    };
    *max_bytes = 1024;
    write_request(&mut client, &codec, family::GIT, QUERY, 20, &small).await;
    let result = next_sensitive_result(&mut client, &codec, family::GIT, QUERY, 20).await;
    assert_eq!(result.status, Status::Ok);
    let page = yas_git_wire::QueryPage::decode(&result.body).unwrap();
    assert!(matches!(
        page.delivery,
        yas_git_wire::PageDelivery::Inline(_)
    ));
    assert!(matches!(
        page.next_cursor,
        QueryCursor::PatchFragment { .. }
    ));

    let mut bytes = Vec::new();
    for id in [11, 12] {
        write_request(&mut client, &codec, family::GIT, QUERY, id, &query).await;
        let result = next_sensitive_result(&mut client, &codec, family::GIT, QUERY, id).await;
        assert_eq!(result.status, Status::Ok);
        let page = yas_git_wire::QueryPage::decode(&result.body).unwrap();
        let yas_git_wire::PageDelivery::Transfer(desc) = page.delivery else {
            panic!("expected MESSAGE delivery")
        };
        assert_eq!(desc.sender_send_credit, CREDIT);
        assert_eq!(desc.max_chunk_bytes, FRAME - 29);
        let mut receiver = yas_wire::transfer::MessageReceiver::new(&desc).unwrap();
        let mut message = Vec::new();
        loop {
            let frame = next_frame(&mut client, &codec).await;
            assert_eq!(frame.header.family, family::TRANSFER);
            assert!(frame.header.sensitive);
            assert!(frame.payload.len() + frame.header.encoded_len() <= FRAME as usize);
            if frame.header.kind == event::CLOSE {
                let close = Close::decode(&frame.payload).unwrap();
                assert_eq!(close.transfer_id, desc.transfer_id);
                assert_eq!(close.status, Status::Ok.code());
                assert!(close.final_data_bytes <= CREDIT);
                assert!(message.is_empty());
                break;
            }
            assert_eq!(frame.header.kind, event::MESSAGE_DATA);
            let data = MessageData::decode(&frame.payload).unwrap();
            assert_eq!(data.transfer_id, desc.transfer_id);
            message.extend_from_slice(&data.data);
            if receiver.accept(&data).unwrap() {
                let record = TypedRecord::decode_message(&message).unwrap();
                if let Some(QueryRecord::PatchRowFragment(fragment)) =
                    QueryRecord::decode_typed(&record).unwrap()
                {
                    assert_eq!(fragment.offset, bytes.len() as u64);
                    assert_eq!(fragment.more, id == 11);
                    bytes.extend_from_slice(&fragment.row.new_text);
                }
                message.clear();
            }
        }
        query.cursor = page.next_cursor;
        if id == 11 {
            assert!(
                matches!(query.cursor, QueryCursor::PatchFragment { offset, snapshot, .. } if offset == bytes.len() as u64 && snapshot != 0)
            );
        }
    }
    assert_eq!(query.cursor, QueryCursor::Start);
    assert_eq!(bytes, line);
    drop(client);
    timeout(TEST_TIMEOUT, server_task).await.unwrap().unwrap();
}

#[tokio::test]
async fn watched_patch_fits_state_and_resumes_as_a_query() {
    use yas_git_wire::{
        event_kind::{QUERY_STATE, QUERY_STATE_ACK},
        request_kind::WATCH_QUERY,
    };
    let root = tempfile::tempdir().unwrap();
    let line = vec![b'x'; SERVER_MAX_FRAME as usize + 1024];
    let (mut client, codec, server_task, mut query) =
        open_patch(SERVER_MAX_FRAME, root.path(), "line", &line, 0).await;
    let mut credit = u64::from(SERVER_MAX_FRAME);
    write_request(
        &mut client,
        &codec,
        family::GIT,
        WATCH_QUERY,
        11,
        &yas_git_wire::WatchQuery {
            repository_handle: query.repository_handle,
            max_records: 0,
            body: query.body.clone(),
            state: Watch {
                initial_credit: credit,
                resume: None,
                extensions: query.extensions.clone(),
            },
        },
    )
    .await;
    let result = next_sensitive_result(&mut client, &codec, family::GIT, WATCH_QUERY, 11).await;
    assert_eq!(result.status, Status::Ok);
    let watch = WatchResult::decode(&result.body).unwrap();
    let mut joined = Vec::new();
    for phase in [
        Phase::SnapshotBegin,
        Phase::SnapshotRecords,
        Phase::SnapshotEnd,
    ] {
        let frame = next_frame(&mut client, &codec).await;
        assert_eq!(frame.header.kind, QUERY_STATE);
        let state = yas_git_wire::QueryState::decode(&frame.payload).unwrap();
        assert_eq!(state.event.phase, phase);
        if let Some(value) = state.value().unwrap() {
            assert_eq!(value.status, Status::Ok, "{}", value.detail);
            let page = value.page.unwrap();
            let yas_git_wire::PageDelivery::Inline(records) = page.delivery else {
                panic!("expected inline watched page");
            };
            let Some(QueryRecord::PatchRowFragment(fragment)) =
                QueryRecord::decode_typed(records.last().unwrap()).unwrap()
            else {
                panic!("expected first row fragment");
            };
            assert!(fragment.more);
            assert_eq!(fragment.offset, 0);
            joined.extend_from_slice(&fragment.row.new_text);
            query.cursor = page.next_cursor;
        }
        credit += frame.payload.len() as u64;
        write_event(
            &mut client,
            &codec,
            family::GIT,
            QUERY_STATE_ACK,
            &StateAck {
                subscription_id: watch.subscription_id,
                applied_revision: u64::from(phase == Phase::SnapshotEnd),
                cumulative_byte_limit: credit,
            },
        )
        .await;
    }
    assert!(matches!(query.cursor, QueryCursor::PatchFragment { .. }));
    let (old, new) = read_inline_row(&mut client, &codec, query, joined).await;
    assert!(old.is_empty());
    assert_eq!(new, line);
    drop(client);
    timeout(TEST_TIMEOUT, server_task).await.unwrap().unwrap();
}

fn discover(id: u32, root: &std::path::Path) -> Frame {
    Frame {
        header: FrameHeader::request(family::GIT, QUERY, id),
        payload: yas_git_wire::Query {
            repository_handle: 0,
            max_records: 1,
            cursor: QueryCursor::Start,
            initial_receive_credit: 0,
            body: yas_git_wire::QueryBody::Discover {
                source: yas_git_wire::RepositorySource::PlatformPath(
                    root.as_os_str().as_encoded_bytes().to_vec(),
                ),
                max_depth: 1,
                flags: 0,
            },
            extensions: Extensions::default(),
        }
        .encode()
        .unwrap(),
    }
}

#[tokio::test]
async fn queries_wait_for_cancelled_work_instead_of_being_refused() {
    let state =
        crate::tests::process_transport::test_state(crate::process::Server::new(false, true));
    let (mut session, mut receiver, mut out) = completion::session(
        Services::from_state(&state),
        ReceiveLimits::recommended(0),
        family::GIT,
    )
    .await;
    let cancellation = session.cancellation.clone();
    let root = tempfile::tempdir().unwrap();
    let limit = yas_git_wire::Limits::HARD.max_concurrent_queries;
    // Workers for queries the peer cancelled still hold every slot.
    let slots = session.git.as_ref().unwrap().query_slots.clone();
    let busy = slots.clone().acquire_many_owned(limit).await.unwrap();
    for id in 0..limit {
        session
            .start_git_operation(discover(10 + 2 * id, root.path()), None)
            .await
            .unwrap();
    }
    // The negotiated limit still applies to queries the peer has not cancelled.
    let refused = completion::write_while(
        session.start_git_operation(discover(100, root.path()), None),
        &mut out,
        &cancellation,
    )
    .await;
    assert_eq!(
        completion::result(&refused, 100).status,
        Status::ResourceExhausted
    );
    completion::cancel_pending(&mut session, &mut out, 10).await;
    session
        .start_git_operation(discover(102, root.path()), None)
        .await
        .unwrap();
    drop(busy);
    // On this single-threaded executor the queued tasks have not polled
    // the semaphore yet. A newly free worker does not increase the limit.
    let extra = completion::write_while(
        session.start_git_operation(discover(104, root.path()), None),
        &mut out,
        &cancellation,
    )
    .await;
    assert_eq!(
        completion::result(&extra, 104).status,
        Status::ResourceExhausted
    );
    let mut finished = Vec::new();
    while finished.len() < limit as usize {
        let event = timeout(TEST_TIMEOUT, receiver.recv())
            .await
            .unwrap()
            .unwrap();
        let Internal::GitComplete { frame, .. } = &event else {
            continue;
        };
        let id = frame.header.request_id.unwrap();
        let frames =
            completion::write_while(session.handle_internal(event), &mut out, &cancellation).await;
        assert_eq!(completion::result(&frames, id).status, Status::Ok);
        finished.push(id);
    }
    // The cancelled query gave up its place without running.
    assert!(!finished.contains(&10) && finished.contains(&102));
    assert_eq!(slots.available_permits(), limit as usize);
}

#[tokio::test]
async fn disconnect_cancels_queries_but_lets_a_fetch_finish() {
    let state =
        crate::tests::process_transport::test_state(crate::process::Server::new(false, true));
    let (mut session, _receiver, _out) = completion::session(
        Services::from_state(&state),
        ReceiveLimits::recommended(0),
        family::GIT,
    )
    .await;
    let root = tempfile::tempdir().unwrap();
    assert!(
        std::process::Command::new("git")
            .args(["init", "-q"])
            .current_dir(root.path())
            .status()
            .unwrap()
            .success()
    );
    let service = session.git.as_ref().unwrap().session.clone();
    let repository_handle = publish_repository(&service, root.path()).await;
    let prepared = service.prepare_fetch(yas_git_wire::Fetch {
        repository_handle,
        operation_id: [1; 16],
        flags: 0,
        timeout_ms: 0,
        remote: b".".to_vec(),
        refspecs: Vec::new(),
        extensions: Extensions::default(),
    });
    let Ok(fetch) = prepared else {
        // Git fetch can be disabled in the environment.
        return;
    };
    let mut pending = |id, kind, fetch| {
        let cancel = yas_git::Cancel::default();
        session.pending_requests.insert(
            id,
            PendingRequest {
                family: family::GIT,
                kind,
                operation: PendingOperation::Git {
                    cancel: cancel.clone(),
                    fetch,
                    _waiting: oneshot::channel().0,
                },
            },
        );
        cancel
    };
    let query = pending(10, QUERY, None);
    let fetch = pending(12, yas_git_wire::request_kind::FETCH, Some(Arc::new(fetch)));
    drop(session);
    assert!(query.is_cancelled());
    assert!(!fetch.is_cancelled());
}
