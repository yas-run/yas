//! Test backend completions independently of the connection's read and write tasks.
use super::*;

pub(super) async fn session(
    services: Services,
    receive: ReceiveLimits,
    family: u16,
) -> (Session, mpsc::Receiver<Internal>, TestOutbound) {
    let hello = ClientHello {
        min_minor: 1,
        max_minor: 1,
        receive,
        client_instance: [61; 16],
        client_name: "completion-order-test".to_owned(),
        client_release: "1".to_owned(),
        families: [family::TRANSFER, family]
            .into_iter()
            .map(|family_id| FamilyOffer {
                family_id,
                versions: vec![1],
                required: true,
            })
            .collect(),
        codecs: Vec::new(),
        extensions: Extensions::default(),
    };
    let negotiated = negotiate(&hello, &services, false, 0).unwrap();
    let outbound = test_outbound(
        OUTBOUND_URGENT_BUFFERED,
        OUTBOUND_CONTROL_BUFFERED,
        u64::from(SERVER_MAX_DECODED),
    );
    let (internal, receiver) = mpsc::channel(32);
    let session = Session::new(
        services,
        negotiated,
        outbound.sender.clone(),
        ConnectionCancellation::default(),
        internal,
        mpsc::channel(1).0,
        mpsc::channel(1).0,
        mpsc::channel(1).0,
        None,
        None,
        None,
        None,
        Arc::new(CreditBudget::new(SERVER_MAX_BUFFERED)),
        Arc::new(CreditBudget::new(SERVER_MAX_BUFFERED)),
        Arc::new(InboundTransferRegistry::new()),
        Arc::new(AtomicBool::new(false)),
        None,
        Arc::default(),
    )
    .await;
    (session, receiver, outbound)
}

/// The real writer confirms guarded results. This test writer also keeps every frame for
/// assertions, and never services the internal queue unless the test explicitly chooses it.
pub(super) async fn write_while(
    future: impl std::future::Future<Output = Result<(), ()>>,
    outbound: &mut TestOutbound,
    cancellation: &ConnectionCancellation,
) -> Vec<Frame> {
    let mut future = std::pin::pin!(future);
    let mut frames = Vec::new();
    timeout(TEST_TIMEOUT, async {
        loop {
            tokio::select! {
                biased;
                result = &mut future => {
                    result.unwrap();
                    break;
                }
                queued = outbound.receivers.recv(cancellation) => {
                    let mut queued = queued.unwrap();
                    if let Some(written) = queued.written.take() {
                        let _ = written.send(tokio::time::Instant::now());
                    }
                    frames.push(queued.frame);
                }
            }
        }
    })
    .await
    .unwrap();
    while let Some(mut queued) = outbound.receivers.try_ready() {
        if let Some(written) = queued.written.take() {
            let _ = written.send(tokio::time::Instant::now());
        }
        frames.push(queued.frame);
    }
    frames
}

pub(super) fn result(frames: &[Frame], id: u32) -> ResultPrefix {
    let frame = frames
        .iter()
        .find(|frame| frame.header.request_id == Some(id))
        .unwrap();
    assert_eq!(frame.header.class, Class::Result);
    ResultPrefix::decode(&frame.payload).unwrap()
}

pub(super) async fn cancel_pending(
    session: &mut Session,
    out: &mut TestOutbound,
    target_request_id: u32,
) {
    let cancellation = session.cancellation.clone();
    let cancel_id = target_request_id + 1;
    let cancel = Frame {
        header: FrameHeader::request(
            family::CORE,
            yas_wire::core::request_kind::CANCEL,
            cancel_id,
        ),
        payload: Cancel { target_request_id }.encode().unwrap(),
    };
    let frames = write_while(session.handle_request(cancel, None), out, &cancellation).await;
    assert_eq!(result(&frames, cancel_id).status, Status::Ok);
    assert_eq!(result(&frames, target_request_id).status, Status::Cancelled);
}

#[tokio::test]
async fn terminal_close_waits_only_for_its_earlier_cwd_lookups() {
    const HANDLE: u64 = 29;
    let suffix = yas_fs_wire::Path::default();
    let discover = yas_git_wire::QueryBody::Discover {
        source: yas_git_wire::RepositorySource::TerminalCwd {
            terminal_handle: HANDLE,
            suffix: suffix.clone(),
        },
        max_depth: 1,
        flags: 0,
    };
    let requests = [
        (
            family::FS,
            yas_wire::schema::fs::request::OPEN,
            yas_fs_wire::Open {
                source: yas_fs_wire::RootSource::TerminalCwd {
                    terminal_handle: HANDLE,
                    suffix: suffix.clone(),
                },
                flags: 0,
                extensions: Extensions::default(),
            }
            .encode()
            .unwrap(),
        ),
        (
            family::GIT,
            yas_git_wire::request_kind::OPEN,
            yas_git_wire::Open {
                source: yas_git_wire::RepositorySource::TerminalCwd {
                    terminal_handle: HANDLE,
                    suffix: suffix.clone(),
                },
                extensions: Extensions::default(),
            }
            .encode()
            .unwrap(),
        ),
        (
            family::GIT,
            yas_git_wire::request_kind::QUERY,
            yas_git_wire::Query {
                repository_handle: 0,
                max_records: 1,
                cursor: yas_git_wire::QueryCursor::Start,
                initial_receive_credit: 0,
                body: discover.clone(),
                extensions: Extensions::default(),
            }
            .encode()
            .unwrap(),
        ),
        (
            family::GIT,
            yas_git_wire::request_kind::WATCH_QUERY,
            yas_git_wire::WatchQuery {
                repository_handle: 1,
                max_records: 1,
                body: discover,
                state: Watch {
                    initial_credit: 4096,
                    resume: None,
                    extensions: Extensions::default(),
                },
            }
            .encode()
            .unwrap(),
        ),
        (
            family::LSP,
            yas_lsp_wire::request_kind::OPEN,
            yas_lsp_wire::Open {
                source: yas_lsp_wire::WorkspaceSource::TerminalCwd {
                    terminal_handle: HANDLE,
                    suffix,
                },
                open_mode: yas_wire::schema::lsp::OPEN_AUTO_DISCOVER as u8,
                diagnostics_settle_ms: 0,
                language: String::new(),
                profile: String::new(),
                initialization_options: Vec::new(),
                extensions: Extensions::default(),
            }
            .encode()
            .unwrap(),
        ),
        (
            family::PROCESS,
            yas_process_wire::request_kind::SPAWN,
            yas_process_wire::Spawn {
                operation_id: [1; 16],
                flags: yas_wire::schema::process::SPAWN_MERGE_STDERR as u16,
                environment_kind: yas_process_wire::EnvironmentKind::Empty,
                cwd: yas_process_wire::Cwd::Terminal(HANDLE),
                argv: vec![executable("cat")],
                env: Vec::new(),
                stdout_receive_credit: 1024,
                stderr_receive_credit: 0,
                extensions: Extensions::default(),
            }
            .encode()
            .unwrap(),
        ),
    ];
    for (family, kind, payload) in requests {
        let state =
            crate::tests::process_transport::test_state(crate::process::Server::new(false, true));
        let (mut session, _receiver, mut out) = session(
            Services::from_state(&state),
            ReceiveLimits::recommended(0),
            family,
        )
        .await;
        let cancellation = session.cancellation.clone();
        let request = Frame {
            header: FrameHeader {
                sensitive: true,
                ..FrameHeader::request(family, kind, 10)
            },
            payload,
        };
        // Hold the real lookup on the application mutex. Dispatch and
        // unrelated terminals are independent of this worker.
        // A terminal lookup must finish even while cancelled queries
        // occupy every worker. CLOSE cannot wait for the full query.
        let slots = match (family, kind) {
            (family::GIT, yas_git_wire::request_kind::QUERY) => {
                Some(&session.git.as_ref().unwrap().query_slots)
            }
            (family::LSP, _) => Some(&session.lsp.as_ref().unwrap().slots),
            _ => None,
        };
        let _busy = if let Some(slots) = slots {
            Some(
                slots
                    .clone()
                    .acquire_many_owned(slots.available_permits() as u32)
                    .await
                    .unwrap(),
            )
        } else {
            None
        };
        let guard = state.session.lock().await;
        assert!(
            write_while(
                session.handle_request(request, None),
                &mut out,
                &cancellation
            )
            .await
            .is_empty(),
            "family {family}"
        );
        let close = |id, terminal_handle| Frame {
            header: FrameHeader::request(
                family::TERMINAL,
                yas_wire::schema::terminal::request::CLOSE,
                id,
            ),
            payload: yas_terminal::Close {
                terminal_handle,
                operation_id: [id as u8; 16],
            }
            .encode()
            .unwrap(),
        };
        let other = write_while(
            session.close_terminal(close(11, HANDLE + 1)),
            &mut out,
            &cancellation,
        )
        .await;
        assert_eq!(result(&other, 11).status, Status::NotFound);
        let mut closing = std::pin::pin!(session.close_terminal(close(12, HANDLE)));
        tokio::select! {
            biased;
            _ = &mut closing => panic!("CLOSE overtook cwd lookup for family {family} kind {kind}"),
            _ = std::future::ready(()) => {}
        }
        drop(guard);
        let frames = write_while(closing, &mut out, &cancellation).await;
        assert_eq!(result(&frames, 12).status, Status::NotFound);
    }
}

#[tokio::test]
async fn cancelled_terminal_completion_cannot_settle_a_reused_request_id() {
    use crate::yas_terminal_queries::Error;
    use yas_wire::schema::terminal::request::CWD;

    let state =
        crate::tests::process_transport::test_state(crate::process::Server::new(false, true));
    let (mut session, _, mut out) = session(
        Services::from_state(&state),
        ReceiveLimits::recommended(0),
        family::TERMINAL,
    )
    .await;
    let cancellation = session.cancellation.clone();
    let queue = |session: &mut Session, error| {
        let task = tokio::spawn(async {});
        let task_id = task.id();
        session.pending_requests.insert(
            10,
            PendingRequest {
                family: family::TERMINAL,
                kind: CWD,
                operation: PendingOperation::TerminalQuery {
                    task,
                    initial_receive_credit: 64,
                },
            },
        );
        Internal::TerminalQueryComplete {
            request_id: 10,
            task_id,
            outcome: Err(error),
        }
    };
    let old = queue(&mut session, Error::NotFound);
    cancel_pending(&mut session, &mut out, 10).await;
    // The next CWD has the same family, kind and request ID as the first.
    let new = queue(&mut session, Error::Stale);
    let frames = write_while(session.handle_internal(old), &mut out, &cancellation).await;
    assert!(frames.is_empty());
    let frames = write_while(session.handle_internal(new), &mut out, &cancellation).await;
    assert_eq!(result(&frames, 10).status, Status::Stale);
}

#[tokio::test]
async fn terminal_query_delivery_accounts_for_metadata_and_receive_credit() {
    use yas_terminal::{QueryBody, QueryCursor, QueryDelivery, QueryNextCursor};
    use yas_wire::schema::terminal as schema;

    const FRAME: u32 = 4096;
    let state =
        crate::tests::process_transport::test_state(crate::process::Server::new(false, true));
    let (mut session, _receiver, mut out) = session(
        Services::from_state(&state),
        ReceiveLimits {
            max_frame: FRAME,
            ..ReceiveLimits::recommended(0)
        },
        family::TERMINAL,
    )
    .await;
    let cancellation = session.cancellation.clone();
    let next_cursor = Some(QueryNextCursor::Read(QueryCursor {
        kind: schema::READ_CURSOR_ABSOLUTE as u8,
        a: 10,
        b: 5,
    }));
    // A reply just below the frame limit overflows once the cursor and
    // total line count are included. Zero credit requires inline delivery.
    for (len, credit, expected) in [
        (100, 0, Status::Ok),
        (FRAME as usize - 64, 0, Status::ResourceExhausted),
        (FRAME as usize - 64, 8192, Status::Ok),
    ] {
        let task = tokio::spawn(async {});
        let task_id = task.id();
        session.pending_requests.insert(
            10,
            PendingRequest {
                family: family::TERMINAL,
                kind: schema::request::READ,
                operation: PendingOperation::TerminalQuery {
                    task,
                    initial_receive_credit: credit,
                },
            },
        );
        let event = Internal::TerminalQueryComplete {
            request_id: 10,
            task_id,
            outcome: Ok((
                crate::yas_terminal_queries::QueryData {
                    content_kind: schema::CONTENT_TEXT as u8,
                    encoding: schema::QUERY_ENCODING_UTF8 as u8,
                    flags: 0,
                    bytes: vec![b'x'; len],
                    next_cursor,
                    total_lines: Some(23),
                },
                false,
            )),
        };
        let frames = write_while(session.handle_internal(event), &mut out, &cancellation).await;
        assert!(
            frames
                .iter()
                .all(|f| f.header.encoded_len() + f.payload.len() <= FRAME as usize)
        );
        let result = result(&frames, 10);
        assert_eq!(result.status, expected);
        if credit == 0 {
            assert!(session.outbound.is_empty());
        }
        if result.status.is_ok() {
            let body = QueryBody::decode(&result.body).unwrap();
            body.validate_receive_credit(credit).unwrap();
            assert_eq!(body.next_cursor, next_cursor);
            assert_eq!(body.total_lines, Some(23));
            assert_eq!(
                matches!(body.delivery, QueryDelivery::Transfer(_)),
                credit != 0
            );
        }
    }
}

pub(super) async fn next_completion(receiver: &mut mpsc::Receiver<Internal>) -> Internal {
    timeout(TEST_TIMEOUT, async {
        loop {
            match receiver.recv().await.unwrap() {
                Internal::GcUploadStages => continue,
                event @ (Internal::RelayConnectComplete { .. }
                | Internal::GitComplete { .. }
                | Internal::NetOpenComplete { .. }
                | Internal::LspComplete { .. }
                | Internal::FsOperationComplete { .. }) => return event,
                _ => panic!("unexpected event while waiting for completion"),
            }
        }
    })
    .await
    .unwrap()
}

/// Dispatch CANCEL after a worker has queued its completion, then retry with
/// the exact same request and operation IDs before draining either completion.
async fn retry_queued_connect(services: Services, request: Frame, expected: Status) {
    let (mut session, mut receiver, mut out) = session(
        services,
        ReceiveLimits::recommended(0),
        request.header.family,
    )
    .await;
    let id = request.header.request_id.unwrap();
    let cancellation = session.cancellation.clone();
    session.handle_request(request.clone(), None).await.unwrap();
    let old = next_completion(&mut receiver).await;
    cancel_pending(&mut session, &mut out, id).await;
    session.handle_request(request, None).await.unwrap();
    let new = next_completion(&mut receiver).await;
    let frames = write_while(session.handle_internal(old), &mut out, &cancellation).await;
    assert!(frames.is_empty());
    assert!(session.pending_requests.contains_key(&id));
    assert!(session.relay_transfers.is_empty());
    assert!(
        session
            .net
            .as_ref()
            .is_none_or(|net| net.operations.is_empty())
    );
    let frames = write_while(session.handle_internal(new), &mut out, &cancellation).await;
    assert_eq!(result(&frames, id).status, expected);
    assert!(!session.pending_requests.contains_key(&id));
}

#[tokio::test]
async fn cancelled_relay_completion_cannot_publish_its_connection_on_retry() {
    let catalogue = Arc::new(RelayRouteCatalog::new());
    catalogue
        .replace_snapshot([("child", "socket:test")])
        .unwrap();
    let route = catalogue.snapshot().routes[0].clone();
    let (stream, mut peer) = tokio::io::duplex(128);
    let first = StdMutex::new(Some(stream));
    let connector: Arc<dyn RelayConnector> = Arc::new(move |_uri: String| {
        let stream = first.lock().unwrap().take();
        async move {
            let stream = stream.ok_or_else(|| "retry unavailable".to_owned())?;
            let (reader, writer) = tokio::io::split(stream);
            Ok((
                Box::new(reader) as RelayRead,
                Box::new(writer) as RelayWrite,
            ))
        }
    });
    let request = Frame {
        header: FrameHeader::request(family::RELAY, yas_wire::schema::relay::request::CONNECT, 10),
        payload: yas_wire::relay::Connect {
            route_handle: route.route_handle,
            generation: route.generation,
            initial_receive_credit: 64,
            extensions: Extensions::default(),
        }
        .encode()
        .unwrap(),
    };
    retry_queued_connect(
        test_services(Some(catalogue), connector, None),
        request,
        Status::Unavailable,
    )
    .await;
    assert_eq!(
        timeout(TEST_TIMEOUT, peer.read(&mut [0]))
            .await
            .unwrap()
            .unwrap(),
        0
    );
}

#[tokio::test]
async fn cancelled_net_completion_cannot_record_a_replay_for_the_retry() {
    let request = Frame {
        header: FrameHeader::request(family::NET, yas_wire::schema::net::request::OPEN, 10),
        payload: yas_net::Open {
            operation_id: [5; 16],
            // This Unix-only test gets a deterministic failure from the worker.
            address: yas_net::Address::WindowsPipe {
                requested_mode: yas_net::PipeMode::Byte,
                name: "test".into(),
            },
            delivery_preference: yas_net::DeliveryPreference::NotApplicable,
            drop_policy: yas_net::DropPolicy::NotApplicable,
            initial_receive_credit: 64,
            early_data: Vec::new(),
            tls_options: None,
            extensions: Extensions::default(),
        }
        .encode()
        .unwrap(),
    };
    retry_queued_connect(
        test_services(None, unavailable_connector(), None),
        request,
        Status::Unsupported,
    )
    .await;
}

#[tokio::test]
async fn cancelled_fs_stage_does_not_consume_staging_quota_on_retry() {
    use yas_wire::schema::fs::request::STAGE_WRITE;

    let state =
        crate::tests::process_transport::test_state(crate::process::Server::new(false, true));
    let (mut session, mut receiver, mut out) = session(
        Services::from_state(&state),
        ReceiveLimits::recommended(0),
        family::FS,
    )
    .await;
    let cancellation = session.cancellation.clone();
    let root = tempfile::tempdir().unwrap();
    let service = &session.fs.as_ref().unwrap().session;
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
    let request = Frame {
        header: FrameHeader::request(family::FS, STAGE_WRITE, 10),
        payload: yas_fs_wire::StageWrite {
            root_handle,
            path: yas_fs_wire::Path {
                components: vec![b"file".to_vec()],
            },
            precondition: yas_fs_wire::Precondition::Absent,
            flags: 0,
            mode: 0o600,
            byte_len: yas_fs_wire::Limits::HARD.max_staged_bytes,
            content_hash: [1; 32],
            initial_receive_credit: 64,
            extensions: Extensions::default(),
        }
        .encode()
        .unwrap(),
    };

    // Both workers can finish before the dispatcher consumes the first
    // completion. Only a live request should reserve the upload quota.
    session.handle_request(request.clone(), None).await.unwrap();
    let old = next_completion(&mut receiver).await;
    cancel_pending(&mut session, &mut out, 10).await;
    session.handle_request(request.clone(), None).await.unwrap();
    let retry = next_completion(&mut receiver).await;
    let frames = write_while(session.handle_internal(old), &mut out, &cancellation).await;
    assert!(frames.is_empty());
    let frames = write_while(session.handle_internal(retry), &mut out, &cancellation).await;
    assert_eq!(result(&frames, 10).status, Status::Ok);
    assert_eq!(session.fs.as_ref().unwrap().transfers.len(), 1);

    // A published stage still counts until it is consumed or discarded.
    session.handle_request(request, None).await.unwrap();
    let next = next_completion(&mut receiver).await;
    let frames = write_while(session.handle_internal(next), &mut out, &cancellation).await;
    assert_eq!(result(&frames, 10).status, Status::ResourceExhausted);
}
