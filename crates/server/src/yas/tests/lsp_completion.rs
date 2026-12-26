use super::*;
use yas_lsp_wire::request_kind::{OPEN, QUERY};

const FRAME: u32 = 4096;

async fn fixture() -> (Session, mpsc::Receiver<Internal>, TestOutbound) {
    let state =
        crate::tests::process_transport::test_state(crate::process::Server::new(false, true));
    completion::session(
        Services::from_state(&state),
        ReceiveLimits {
            max_frame: FRAME,
            ..ReceiveLimits::recommended(0)
        },
        family::LSP,
    )
    .await
}

async fn finish(
    session: &mut Session,
    receiver: &mut mpsc::Receiver<Internal>,
    out: &mut TestOutbound,
    outcome: LspOutcome,
) -> ResultPrefix {
    let kind = match outcome {
        LspOutcome::Open(_) => OPEN,
        LspOutcome::Query(..) => QUERY,
    };
    let frame = Frame {
        header: FrameHeader::request(family::LSP, kind, 10),
        payload: Vec::new(),
    };
    session
        .start_lsp_operation(frame, None, std::future::ready(()), |(), _| async move {
            outcome
        })
        .await
        .unwrap();
    let cancellation = session.cancellation.clone();
    loop {
        let event = timeout(TEST_TIMEOUT, receiver.recv())
            .await
            .unwrap()
            .unwrap();
        let complete = matches!(event, Internal::LspComplete { .. });
        let frames =
            completion::write_while(session.handle_internal(event), out, &cancellation).await;
        if complete {
            assert!(
                frames
                    .iter()
                    .all(|f| f.header.encoded_len() + f.payload.len() <= FRAME as usize)
            );
            return completion::result(&frames, 10);
        }
    }
}

fn open_request(root: &tempfile::TempDir) -> yas_lsp_wire::Open {
    yas_lsp_wire::Open {
        source: yas_lsp_wire::WorkspaceSource::PlatformPath(
            root.path().as_os_str().as_encoded_bytes().to_vec(),
        ),
        open_mode: yas_wire::schema::lsp::OPEN_AUTO_DISCOVER as u8,
        diagnostics_settle_ms: 0,
        language: String::new(),
        profile: String::new(),
        initialization_options: Vec::new(),
        extensions: Extensions::default(),
    }
}

async fn open_workspace(session: &Session, root: &tempfile::TempDir) -> yas_lsp_wire::OpenResult {
    let service = &session.lsp.as_ref().unwrap().session;
    let prepared = service
        .prepare_open(
            &open_request(root),
            None,
            None,
            ConnectionCancellation::default(),
        )
        .await
        .unwrap();
    service.publish_open(prepared).unwrap()
}

#[tokio::test]
async fn cancelled_open_skips_discovery_when_the_worker_starts() {
    let (session, _, _) = fixture().await;
    let service = &session.lsp.as_ref().unwrap().session;
    let root = tempfile::tempdir().unwrap();
    let cancel = ConnectionCancellation::default();
    cancel.cancel();
    assert!(matches!(
        service.prepare_open(&open_request(&root), None, None, cancel).await,
        Err(error) if error.status == Status::Cancelled
    ));
}

#[tokio::test]
async fn replacements_wait_for_cancelled_lsp_workers_within_the_live_request_limit() {
    let (mut session, mut receiver, mut out) = fixture().await;
    let cancellation = session.cancellation.clone();
    let slots = session.lsp.as_ref().unwrap().slots.clone();
    let limit = slots.available_permits() as u32;
    // Cancelled workers may still be reading from disk.
    let busy = slots.acquire_many_owned(limit).await.unwrap();
    let root = tempfile::tempdir().unwrap();
    let request = |id| Frame {
        header: FrameHeader::request(family::LSP, OPEN, id),
        payload: open_request(&root).encode().unwrap(),
    };
    for id in 1..=limit {
        let frames = completion::write_while(
            session.handle_request(request(id), None),
            &mut out,
            &cancellation,
        )
        .await;
        assert!(frames.is_empty(), "rejected live request {id}");
    }
    let excess = completion::write_while(
        session.handle_request(request(limit + 1), None),
        &mut out,
        &cancellation,
    )
    .await;
    assert_eq!(
        completion::result(&excess, limit + 1).status,
        Status::ResourceExhausted
    );
    for id in (1..=limit).rev() {
        completion::cancel_pending(&mut session, &mut out, id).await;
    }
    session.handle_request(request(1), None).await.unwrap();
    drop(busy);
    let retry = completion::next_completion(&mut receiver).await;
    let frames =
        completion::write_while(session.handle_internal(retry), &mut out, &cancellation).await;
    assert_eq!(completion::result(&frames, 1).status, Status::Ok);
}

#[tokio::test]
async fn cancelled_open_leaves_no_workspace_while_its_completion_is_queued() {
    let (mut session, mut receiver, mut out) = fixture().await;
    let service = session.lsp.as_ref().unwrap().session.clone();
    let cancellation = session.cancellation.clone();
    let root = tempfile::tempdir().unwrap();
    let request = Frame {
        header: FrameHeader::request(family::LSP, OPEN, 10),
        payload: open_request(&root).encode().unwrap(),
    };
    session.handle_request(request.clone(), None).await.unwrap();
    let old = completion::next_completion(&mut receiver).await;
    let Internal::LspComplete {
        result: LspOutcome::Open(Ok(open)),
        ..
    } = &old
    else {
        panic!("expected successful LSP OPEN preparation");
    };
    let handle = open.result.workspace_handle;
    completion::cancel_pending(&mut session, &mut out, 10).await;
    // The session can process the next OPEN before the old completion.
    // The cancelled request must not consume a workspace slot in the meantime.
    assert_eq!(
        service.buffer_snapshot(handle).unwrap_err().status,
        Status::NotFound
    );
    session.handle_request(request, None).await.unwrap();
    let retry = completion::next_completion(&mut receiver).await;
    let frames =
        completion::write_while(session.handle_internal(old), &mut out, &cancellation).await;
    assert!(frames.is_empty());
    let frames =
        completion::write_while(session.handle_internal(retry), &mut out, &cancellation).await;
    let result = completion::result(&frames, 10);
    assert_eq!(result.status, Status::Ok);
    let opened = yas_lsp_wire::OpenResult::decode(&result.body).unwrap();
    assert!(service.buffer_snapshot(opened.workspace_handle).is_ok());
}

#[tokio::test]
async fn oversized_open_never_publishes_its_workspace() {
    let (mut session, mut receiver, mut out) = fixture().await;
    let service = session.lsp.as_ref().unwrap().session.clone();
    let root = tempfile::tempdir().unwrap();
    let mut open = service
        .prepare_open(
            &open_request(&root),
            None,
            None,
            ConnectionCancellation::default(),
        )
        .await
        .unwrap();
    let handle = open.result.workspace_handle;
    open.result.canonical_root.resize(FRAME as usize, b'a');
    let result = finish(
        &mut session,
        &mut receiver,
        &mut out,
        LspOutcome::Open(Ok(open)),
    )
    .await;
    assert_eq!(result.status, Status::ResourceExhausted);
    assert_eq!(
        service.buffer_snapshot(handle).unwrap_err().status,
        Status::NotFound
    );
}

#[tokio::test]
async fn query_checks_frame_metadata_and_complete_message_credit() {
    let (mut session, mut receiver, mut out) = fixture().await;
    let root = tempfile::tempdir().unwrap();
    let handle = open_workspace(&session, &root).await.workspace_handle;
    let service = session.lsp.as_ref().unwrap().session.clone();
    let query = |credit, title_bytes, detail: String| {
        let records = vec![yas_lsp_wire::QueryRecord::Action(
            yas_lsp_wire::ActionRecord {
                title: "x".repeat(title_bytes),
                kind: "quickfix".into(),
                flags: 0,
                edits: Vec::new(),
                disabled_reason: String::new(),
            },
        )];
        LspOutcome::Query(
            credit,
            service.query_snapshot(handle).unwrap(),
            Ok(crate::yas_lsp_adapter::QueryData {
                query_status: if detail.is_empty() {
                    Status::Ok.code()
                } else {
                    Status::Unavailable.code()
                },
                flags: yas_wire::schema::lsp::PAGE_INCOMPLETE as u16,
                detail,
                total_hint: 1,
                next_cursor: Vec::new(),
                records,
            }),
        )
    };
    for outcome in [
        query(128, 8192, String::new()),
        query(16384, 8192, "d".repeat(FRAME as usize)),
    ] {
        let result = finish(&mut session, &mut receiver, &mut out, outcome).await;
        assert_eq!(result.status, Status::ResourceExhausted);
        assert!(session.outbound.is_empty());
    }
    let small = finish(
        &mut session,
        &mut receiver,
        &mut out,
        query(0, 100, String::new()),
    )
    .await;
    assert_eq!(small.status, Status::Ok);
    assert!(matches!(
        yas_lsp_wire::QueryPage::decode(&small.body)
            .unwrap()
            .delivery,
        yas_lsp_wire::PageDelivery::Inline(_)
    ));
    let large = finish(
        &mut session,
        &mut receiver,
        &mut out,
        query(16384, 8192, String::new()),
    )
    .await;
    assert_eq!(large.status, Status::Ok);
    let yas_lsp_wire::PageDelivery::Transfer(desc) = yas_lsp_wire::QueryPage::decode(&large.body)
        .unwrap()
        .delivery
    else {
        panic!("expected MESSAGE delivery")
    };
    assert_eq!(desc.max_chunk_bytes, FRAME - 29);
}

#[tokio::test]
async fn queued_query_rechecks_edits_and_workspace_lifetime_before_delivery() {
    use yas_lsp_wire::{ActionRecord, EditRecord, Position, QueryRecord, TextRange};
    let (mut session, mut receiver, mut out) = fixture().await;
    let service = session.lsp.as_ref().unwrap().session.clone();
    let root = tempfile::tempdir().unwrap();
    let handle = open_workspace(&session, &root).await.workspace_handle;
    let path = yas_fs_wire::Path {
        components: vec![b"a.rs".to_vec()],
    };
    let position = Position {
        line: 0,
        byte_column: 0,
    };
    let edit = EditRecord {
        path: path.clone(),
        expected_revision: 0,
        expected_content_hash: *blake3::hash(b"x").as_bytes(),
        range: TextRange {
            start: position,
            end: position,
        },
        replacement: b"y".to_vec(),
    };
    let action = |edits| {
        QueryRecord::Action(ActionRecord {
            title: "fix".into(),
            kind: "quickfix".into(),
            flags: 0,
            edits,
            disabled_reason: String::new(),
        })
    };
    let reply = |record| {
        LspOutcome::Query(
            0,
            service.query_snapshot(handle).unwrap(),
            Ok(crate::yas_lsp_adapter::QueryData {
                query_status: Status::Ok.code(),
                flags: 0,
                detail: String::new(),
                total_hint: 1,
                next_cursor: Vec::new(),
                records: vec![record],
            }),
        )
    };
    // A worker has finished, but the session sees BUFFER_PUT before LspComplete.
    let direct = reply(QueryRecord::Edit(edit.clone()));
    let nested = reply(action(vec![edit]));
    let read = reply(action(vec![]));
    service
        .buffer_put(&yas_lsp_wire::BufferPut {
            workspace_handle: handle,
            operation_id: [1; 16],
            expected_revision: 0,
            path,
            content: b"z".to_vec(),
            extensions: Extensions::default(),
        })
        .unwrap();
    for (outcome, status) in [
        (direct, Status::Stale),
        (nested, Status::Stale),
        (read, Status::Ok),
    ] {
        let result = finish(&mut session, &mut receiver, &mut out, outcome).await;
        assert_eq!(result.status, status);
    }
    let late = reply(action(vec![]));
    service.close(handle).unwrap();
    let result = finish(&mut session, &mut receiver, &mut out, late).await;
    assert_eq!(result.status, Status::Unavailable);
}
