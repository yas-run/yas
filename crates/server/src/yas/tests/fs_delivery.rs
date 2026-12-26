use super::*;
use yas_wire::schema::fs::request::{APPLY, FETCH, GREP, OPEN, READ};
use yas_wire::schema::transfer::event;

#[tokio::test]
async fn oversized_conflict_detail_preserves_the_status() {
    let state =
        crate::tests::process_transport::test_state(crate::process::Server::new(false, true));
    let (session, _receiver, mut out) = completion::session(
        Services::from_state(&state),
        ReceiveLimits {
            max_frame: 4096,
            ..ReceiveLimits::recommended(0)
        },
        family::FS,
    )
    .await;
    for (count, expect_detail) in [(1, true), (32, false)] {
        let conflict = yas_fs_wire::ConflictDetail {
            path: yas_fs_wire::Path {
                components: vec![vec![b'a'; 128]; count],
            },
            current_present: false,
            current_entry_revision: 0,
            modified_unix_ns: 0,
            current_hash: None,
        };
        let frames = completion::write_while(
            session.send_fs_error_parts(
                yas_wire::schema::fs::request::COMMIT,
                10,
                crate::yas_fs::Error::Conflict(conflict.clone()),
            ),
            &mut out,
            &session.cancellation,
        )
        .await;
        let result = completion::result(&frames, 10);
        assert_eq!(result.status, Status::Conflict);
        assert_eq!(
            yas_fs_wire::ConflictDetail::from_result_detail(&result.detail).unwrap(),
            expect_detail.then_some(conflict),
        );
    }
}

async fn open_root(client: &mut DuplexStream, codec: &FrameCodec, root: &std::path::Path) -> u64 {
    write_request(
        client,
        codec,
        family::FS,
        OPEN,
        10,
        &yas_fs_wire::Open {
            source: yas_fs_wire::RootSource::PlatformPath(
                root.as_os_str().as_encoded_bytes().to_vec(),
            ),
            flags: 0,
            extensions: Extensions::default(),
        },
    )
    .await;
    let opened = next_sensitive_result(client, codec, family::FS, OPEN, 10).await;
    yas_fs_wire::OpenResult::decode(&opened.body)
        .unwrap()
        .root_handle
}

#[tokio::test]
async fn fs_reads_keep_their_open_root_across_a_following_close() {
    let state =
        crate::tests::process_transport::test_state(crate::process::Server::new(false, true));
    let (mut session, mut receiver, mut out) = completion::session(
        Services::from_state(&state),
        ReceiveLimits::recommended(0),
        family::FS,
    )
    .await;
    let cancellation = session.cancellation.clone();
    let root = tempfile::tempdir().unwrap();
    std::fs::write(root.path().join("file"), b"hello").unwrap();
    let service = session.fs.as_ref().unwrap().session.clone();
    let opened = service
        .prepare_open(
            &yas_fs_wire::Open {
                source: yas_fs_wire::RootSource::PlatformPath(
                    root.path().as_os_str().as_encoded_bytes().to_vec(),
                ),
                flags: 0,
                extensions: Extensions::default(),
            },
            None,
        )
        .await
        .unwrap();
    let body = service.publish_open(opened, usize::MAX).unwrap();
    let root_handle = yas_fs_wire::OpenResult::decode(&body).unwrap().root_handle;
    let path = yas_fs_wire::Path {
        components: vec![b"file".to_vec()],
    };
    let fetch = Frame {
        header: FrameHeader::request(family::FS, FETCH, 10),
        payload: yas_fs_wire::Fetch {
            root_handle,
            path: path.clone(),
            expected_hash: None,
            initial_receive_credit: 0,
            extensions: Extensions::default(),
        }
        .encode()
        .unwrap(),
    };
    let read = Frame {
        header: FrameHeader::request(family::FS, READ, 11),
        payload: yas_fs_wire::Read {
            root_handle,
            questions: vec![yas_fs_wire::ReadQuestion {
                path,
                kind: yas_wire::schema::fs::READ_CONTENT as u16,
                flags: 0,
            }],
            initial_receive_credit: 0,
            extensions: Extensions::default(),
        }
        .encode()
        .unwrap(),
    };
    // Close before either worker is first polled on this single-threaded executor.
    session.handle_request(fetch.clone(), None).await.unwrap();
    session.handle_request(read.clone(), None).await.unwrap();
    service.close(root_handle).unwrap();
    let mut statuses = Vec::new();
    for _ in 0..2 {
        let event = completion::next_completion(&mut receiver).await;
        let Internal::FsOperationComplete { request_id, .. } = &event else {
            panic!()
        };
        let id = *request_id;
        let frames =
            completion::write_while(session.handle_internal(event), &mut out, &cancellation).await;
        statuses.push(completion::result(&frames, id).status);
    }
    assert_eq!(statuses, [Status::Ok, Status::Ok]);
    for request in [fetch, read] {
        let id = request.header.request_id.unwrap();
        let late = completion::write_while(
            session.handle_request(request, None),
            &mut out,
            &cancellation,
        )
        .await;
        assert_eq!(completion::result(&late, id).status, Status::NotFound);
    }
}

#[tokio::test]
async fn fs_apply_checks_reply_capacity_before_writing() {
    let root = tempfile::tempdir().unwrap();
    let (mut client, codec, server_task) = small_frame_session(family::FS, 4096).await;
    let root_handle = open_root(&mut client, &codec, root.path()).await;
    let apply = async |client: &mut DuplexStream, id, request: &yas_fs_wire::Apply| {
        write_request(client, &codec, family::FS, APPLY, id, request).await;
        next_sensitive_result(client, &codec, family::FS, APPLY, id).await
    };
    let path = |index: usize| yas_fs_wire::Path {
        components: vec![index.to_string().into_bytes()],
    };
    // A successful write returns 58 bytes including its hash. With the
    // Result envelope, 70 fit and 71 don't, even though both requests fit.
    let mut request = yas_fs_wire::Apply {
        root_handle,
        operation_id: [1; 16],
        flags: 0,
        items: (0..71)
            .map(|index| yas_fs_wire::ApplyItem::WriteInline {
                path: path(index),
                precondition: yas_fs_wire::Precondition::Absent,
                mode: 0o600,
                content: vec![b'x'],
                create_parents: false,
                in_place: false,
            })
            .collect(),
        extensions: Extensions::default(),
    };
    let rejected = apply(&mut client, 11, &request).await;
    assert_eq!(rejected.status, Status::ResourceExhausted);
    assert_eq!(std::fs::read_dir(root.path()).unwrap().count(), 0);

    request.items.pop();
    request.operation_id = [2; 16];
    let applied = apply(&mut client, 12, &request).await;
    assert_eq!(applied.status, Status::Ok);
    let result = yas_fs_wire::ApplyResult::decode(&applied.body).unwrap();
    assert_eq!(result.items.len(), 70);
    assert!(
        result
            .items
            .iter()
            .all(|item| item.status == Status::Ok.code())
    );
    assert_eq!(std::fs::read_dir(root.path()).unwrap().count(), 70);
    let replay = apply(&mut client, 13, &request).await;
    assert_eq!(replay.body, applied.body);

    // The conflict hashes fit alongside the successful write, but the
    // diagnostic strings do not. Replay must preserve the mixed outcome.
    std::fs::remove_file(root.path().join("0")).unwrap();
    request.operation_id = [3; 16];
    let mixed = apply(&mut client, 14, &request).await;
    assert_eq!(mixed.status, Status::Ok);
    let result = yas_fs_wire::ApplyResult::decode(&mixed.body).unwrap();
    assert_eq!(result.items.len(), 70);
    assert_eq!(result.items[0].status, Status::Ok.code());
    assert!(
        result.items[1..]
            .iter()
            .all(|item| item.status == Status::Conflict.code())
    );
    assert!(result.items.iter().all(|item| item.content_hash.is_some()));
    let replay = apply(&mut client, 15, &request).await;
    assert_eq!(replay.body, mixed.body);

    // Unconditional removals need no hash space. Keep the typed error for
    // the missing file when there is room.
    request.operation_id = [4; 16];
    let remove = |index| yas_fs_wire::ApplyItem::Remove {
        path: path(index),
        precondition: yas_fs_wire::Precondition::Any,
        flags: 0,
    };
    request.items = (0..71).map(remove).collect();
    let removed = apply(&mut client, 16, &request).await;
    assert_eq!(removed.status, Status::Ok);
    let result = yas_fs_wire::ApplyResult::decode(&removed.body).unwrap();
    assert_eq!(result.items.len(), 71);
    assert!(
        result.items[..70]
            .iter()
            .all(|item| item.status == Status::Ok.code())
    );
    assert_eq!(result.items[70].status, Status::NotFound.code());
    assert_eq!(result.os_errors().unwrap()[0].0, 70);
    assert_eq!(std::fs::read_dir(root.path()).unwrap().count(), 0);

    // At 156 removals just the statuses fit, without the OS error list.
    request.operation_id = [5; 16];
    request.items = (0..156).map(remove).collect();
    let missing = apply(&mut client, 17, &request).await;
    assert_eq!(missing.status, Status::Ok);
    let result = yas_fs_wire::ApplyResult::decode(&missing.body).unwrap();
    assert_eq!(result.items.len(), 156);
    assert!(
        result
            .items
            .iter()
            .all(|item| item.status == Status::NotFound.code())
    );
    assert!(result.os_errors().unwrap().is_empty());
    drop(client);
    timeout(TEST_TIMEOUT, server_task).await.unwrap().unwrap();
}

#[tokio::test]
async fn fs_replies_respect_small_frames_and_message_credit() {
    const FRAME: u32 = 4096;
    let root = tempfile::tempdir().unwrap();
    let contents = b"needle and a line of context\n".repeat(240);
    std::fs::write(root.path().join("file"), &contents).unwrap();
    let (mut client, codec, server_task) = small_frame_session(family::FS, FRAME).await;
    let root_handle = open_root(&mut client, &codec, root.path()).await;
    let path = yas_fs_wire::Path {
        components: vec![b"file".to_vec()],
    };

    // READ needs one complete MESSAGE, larger than either the frame or credit.
    write_request(
        &mut client,
        &codec,
        family::FS,
        READ,
        11,
        &yas_fs_wire::Read {
            root_handle,
            questions: vec![yas_fs_wire::ReadQuestion {
                path: path.clone(),
                kind: yas_wire::schema::fs::READ_CONTENT as u16,
                flags: 0,
            }],
            initial_receive_credit: 2048,
            extensions: Extensions::default(),
        },
    )
    .await;
    let read = next_sensitive_result(&mut client, &codec, family::FS, READ, 11).await;
    assert_eq!(read.status, Status::ResourceExhausted);

    // FETCH of the same file fits the FS inline cap, but needs a BYTE stream here.
    write_request(
        &mut client,
        &codec,
        family::FS,
        FETCH,
        12,
        &yas_fs_wire::Fetch {
            root_handle,
            path,
            expected_hash: None,
            initial_receive_credit: contents.len() as u64,
            extensions: Extensions::default(),
        },
    )
    .await;
    let fetch = next_sensitive_result(&mut client, &codec, family::FS, FETCH, 12).await;
    let Delivery::Transfer(download) = yas_fs_wire::ContentResult::decode(&fetch.body)
        .unwrap()
        .content
        .delivery
    else {
        panic!("expected BYTE transfer");
    };
    assert_eq!(
        collect_byte_transfer(&mut client, &codec, download.transfer_id).await,
        contents
    );

    // GREP uses page-relative file indices even in one-record MESSAGE batches.
    write_request(
        &mut client,
        &codec,
        family::FS,
        GREP,
        13,
        &yas_fs_wire::Grep {
            root_handle,
            query: b"needle".to_vec(),
            flags: 0,
            max_results: 256,
            max_per_file: 0,
            cursor: Vec::new(),
            initial_receive_credit: 32 * 1024,
            extensions: Extensions::default(),
        },
    )
    .await;
    let grep = next_sensitive_result(&mut client, &codec, family::FS, GREP, 13).await;
    let mut page = yas_fs_wire::QueryPage::decode(&grep.body).unwrap();
    let yas_fs_wire::PageDelivery::Transfer(desc) = &page.delivery else {
        panic!("expected MESSAGE transfer");
    };
    let mut records = Vec::new();
    loop {
        let frame = next_frame(&mut client, &codec).await;
        assert!(frame.header.sensitive);
        if frame.header.kind == event::CLOSE {
            let close = Close::decode(&frame.payload).unwrap();
            assert_eq!(close.transfer_id, desc.transfer_id);
            assert_eq!(close.status, Status::Ok.code());
            break;
        }
        assert_eq!(frame.header.kind, event::MESSAGE_DATA);
        let message = MessageData::decode(&frame.payload).unwrap();
        assert_eq!(message.transfer_id, desc.transfer_id);
        let batch = yas_fs_wire::QueryRecordBatch::decode(&message.data).unwrap();
        assert_eq!(batch.first_record_index as usize, records.len());
        records.extend(batch.records);
    }
    page.delivery = yas_fs_wire::PageDelivery::Inline(records);
    assert_eq!(page.inline_records().unwrap().unwrap().len(), 241);
    drop(client);
    timeout(TEST_TIMEOUT, server_task).await.unwrap().unwrap();
}

#[cfg(unix)]
#[tokio::test]
async fn large_upload_leaves_room_for_control_frames_between_writes() {
    use yas_wire::schema::fs::request::{CLOSE, STAGE_WRITE};

    const WINDOW: u64 = 64 * 1024;
    let root = tempfile::tempdir().unwrap();
    let state =
        crate::tests::process_transport::test_state(crate::process::Server::new(false, true));
    let (mut client, codec, _, server_task) = start_registered_session_with_receive(
        state,
        &[family::TRANSFER, family::FS],
        WINDOW + INBOUND_FLOW_HEADROOM,
    )
    .await;
    let root_handle = open_root(&mut client, &codec, root.path()).await;

    let baseline = server_diagnostics(&mut client, &codec, 1)
        .await
        .aggregate_receive_buffered;
    // The CLI requests enough credit for the entire file. Both the initial
    // grant and subsequent grants must leave the reader able to accept CLOSE.
    write_request(
        &mut client,
        &codec,
        family::FS,
        STAGE_WRITE,
        2,
        &yas_fs_wire::StageWrite {
            root_handle,
            path: yas_fs_wire::Path {
                components: vec![b"file".to_vec()],
            },
            precondition: yas_fs_wire::Precondition::Absent,
            flags: 0,
            mode: 0o600,
            byte_len: 3 * WINDOW,
            content_hash: [1; 32],
            initial_receive_credit: 3 * WINDOW,
            extensions: Extensions::default(),
        },
    )
    .await;
    let result = next_sensitive_result(&mut client, &codec, family::FS, STAGE_WRITE, 2).await;
    let upload = yas_fs_wire::StageWriteResult::decode(&result.body)
        .unwrap()
        .descriptor;
    let granted = upload.receiver_send_credit;
    assert!(granted > 0 && granted < WINDOW);
    assert_eq!(
        server_diagnostics(&mut client, &codec, 3)
            .await
            .aggregate_receive_buffered,
        baseline + granted,
    );
    write_sensitive_transfer_event(
        &mut client,
        &codec,
        event::BYTE_DATA,
        &ByteData {
            transfer_id: upload.transfer_id,
            offset: 0,
            data: vec![0; granted as usize],
        },
    )
    .await;
    let frame = next_frame(&mut client, &codec).await;
    assert_eq!(frame.header.kind, event::CREDIT);
    let credit = Credit::decode(&frame.payload).unwrap();
    assert_eq!(credit.cumulative_limit, 2 * granted);

    write_request(
        &mut client,
        &codec,
        family::FS,
        CLOSE,
        4,
        &yas_fs_wire::Close {
            root_handle,
            extensions: Extensions::default(),
        },
    )
    .await;
    let closed = next_sensitive_result(&mut client, &codec, family::FS, CLOSE, 4).await;
    assert_eq!(closed.status, Status::Ok);
    let frame = next_frame(&mut client, &codec).await;
    assert_eq!(frame.header.kind, event::RESET);
    assert_eq!(
        Reset::decode(&frame.payload).unwrap().transfer_id,
        upload.transfer_id
    );
    drop(client);
    timeout(TEST_TIMEOUT, server_task).await.unwrap().unwrap();
}
