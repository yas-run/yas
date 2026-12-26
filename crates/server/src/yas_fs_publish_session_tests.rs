//! Session-level FS replay and admission contracts. Native publication
//! syscall failures live in yas_fs_publish_tests.rs.
use super::*;
use yas_wire::Decode;

fn runtime() -> Runtime {
    let app = crate::tests::process_transport::test_state(crate::process::Server::new(false, true));
    let mut runtime = Runtime::new(app);
    // Do not change process environment: tests may run alongside env-sensitive suites.
    let inner = Arc::get_mut(&mut runtime.inner).unwrap();
    inner.enabled = true;
    inner.writes_enabled = true;
    runtime
}

impl Session {
    async fn open(&self, request: &wire::Open) -> Result<wire::OpenResult, Error> {
        let body = self.publish_open(self.prepare_open(request, None).await?, usize::MAX)?;
        Ok(wire::OpenResult::decode(&body).unwrap())
    }
}

struct Fixture {
    directory: tempfile::TempDir,
    session: Session,
    request: wire::Publish,
}

impl Fixture {
    async fn new(mut runtime: Runtime, flags: u16, writes_enabled: bool) -> Self {
        Arc::get_mut(&mut runtime.inner).unwrap().writes_enabled = writes_enabled;
        let directory = tempfile::tempdir().unwrap();
        let root_path = fs::canonicalize(directory.path()).unwrap();
        let session = runtime.session([91; 16]).unwrap();
        let opened = session
            .open(&wire::Open {
                source: wire::RootSource::PlatformPath(os_path_bytes(&root_path)),
                flags,
                extensions: Extensions::default(),
            })
            .await
            .unwrap();
        let bytes = b"verified publication";
        fs::write(directory.path().join("source"), bytes).unwrap();
        let request = wire::Publish {
            root_handle: opened.root_handle,
            source: path(b"source"),
            destination: path(b"destination"),
            precondition: wire::Precondition::Absent,
            operation_id: [42; 16],
            byte_len: bytes.len() as u64,
            content_hash: *blake3::hash(bytes).as_bytes(),
            extensions: Extensions::default(),
        };
        Self {
            directory,
            session,
            request,
        }
    }

    fn file(&self, name: &str) -> PathBuf {
        self.directory.path().join(name)
    }

    fn assert_not_published(&self) {
        assert_eq!(
            fs::read(self.file("source")).unwrap(),
            b"verified publication"
        );
        assert!(!self.file("destination").exists());
        assert_eq!(fs::read_dir(self.directory.path()).unwrap().count(), 1);
        assert!(self.session.inner.replay.lock().unwrap().values.is_empty());
    }
}

fn path(component: &[u8]) -> wire::Path {
    wire::Path {
        components: vec![component.to_vec()],
    }
}

#[tokio::test]
async fn cancelled_or_oversized_reopen_leaves_the_current_root_unchanged() {
    let fixture = Fixture::new(runtime(), 0, true).await;
    let session = &fixture.session;
    let pending = session
        .prepare_open(
            &wire::Open {
                source: wire::RootSource::PlatformPath(os_path_bytes(fixture.directory.path())),
                flags: schema::fs::OPEN_READ_ONLY as u16,
                extensions: Extensions::default(),
            },
            None,
        )
        .await
        .unwrap();
    assert_eq!(pending.root.handle, fixture.request.root_handle);
    // A read-only reopen can also fail to fit its canonical path.
    assert_eq!(
        session.publish_open(pending.clone(), 1),
        Err(Error::ResourceExhausted)
    );
    // CANCEL wins the race with completion of this read-only OPEN.
    drop(pending);
    assert!(
        !session
            .opened(fixture.request.root_handle)
            .unwrap()
            .read_only
    );
}

#[tokio::test]
async fn captured_roots_still_resolve_after_a_pipelined_close() {
    let fixture = Fixture::new(runtime(), 0, true).await;
    let session = &fixture.session;
    let root_handle = fixture.request.root_handle;
    let path = wire::Path {
        components: Vec::new(),
    };
    let captured = session.roots();
    session.close(root_handle).unwrap();
    assert!(captured.resolved_path(root_handle, &path).await.is_ok());
    assert!(
        session
            .roots()
            .resolved_path(root_handle, &path)
            .await
            .is_err()
    );
}

#[test]
fn cleanup_runs_when_the_runtime_drops_the_queued_job() {
    let (started, ready) = std::sync::mpsc::channel();
    let (release, wait) = std::sync::mpsc::channel::<()>();
    let done = Arc::new(AtomicBool::new(false));
    let runtime = tokio::runtime::Builder::new_current_thread()
        .max_blocking_threads(1)
        .build()
        .unwrap();
    runtime.block_on(async {
        tokio::task::spawn_blocking(move || {
            started.send(()).unwrap();
            let _ = wait.recv();
        });
        ready.recv().unwrap();
        let done = Arc::clone(&done);
        cleanup_files(move || done.store(true, Ordering::Release));
    });
    assert!(!done.load(Ordering::Acquire));
    runtime.shutdown_background();
    release.send(()).unwrap();
    for _ in 0..200 {
        if done.load(Ordering::Acquire) {
            return;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    panic!("the queued cleanup never ran");
}

#[tokio::test]
async fn late_watches_and_stages_cannot_attach_to_a_reopened_root() {
    let fixture = Fixture::new(runtime(), 0, true).await;
    let session = &fixture.session;
    let root_handle = fixture.request.root_handle;
    let request = wire::Watch {
        root_handle,
        flags: 0,
        settle_ms: 0,
        inline_max: 0,
        ignore_patterns: String::new(),
        state: yas_wire::state::Watch {
            initial_credit: 1024 * 1024,
            resume: None,
            extensions: Extensions::default(),
        },
    };
    let watch = session
        .watch(session.opened(root_handle).unwrap(), &request)
        .await
        .unwrap();
    // These workers are dispatched before CLOSE but first polled after
    // the same numeric handle has been assigned to a fresh OPEN.
    let pending_watch = session.watch(session.opened(root_handle).unwrap(), &request);
    let stage_request = wire::StageWrite {
        root_handle,
        path: path(b"destination"),
        precondition: wire::Precondition::Absent,
        flags: 0,
        mode: 0o600,
        byte_len: 1,
        content_hash: *blake3::hash(b"x").as_bytes(),
        initial_receive_credit: 1,
        extensions: Extensions::default(),
    };
    let pending_stage =
        session.prepare_stage(session.opened(root_handle).unwrap(), stage_request.clone());
    let reopen = session
        .prepare_open(
            &wire::Open {
                source: wire::RootSource::PlatformPath(os_path_bytes(fixture.directory.path())),
                flags: 0,
                extensions: Extensions::default(),
            },
            None,
        )
        .await
        .unwrap();
    session.close(root_handle).unwrap();
    assert_eq!(session.publish_watch(&watch), Err(Error::NotFound));
    assert_eq!(
        wire::OpenResult::decode(&session.publish_open(reopen, usize::MAX).unwrap())
            .unwrap()
            .root_handle,
        root_handle
    );
    assert_eq!(session.publish_watch(&watch), Err(Error::NotFound));
    let late_watch = pending_watch.await.unwrap();
    assert_eq!(session.publish_watch(&late_watch), Err(Error::NotFound));
    assert_eq!(
        session.publish_stage(pending_stage.await.unwrap()),
        Err(Error::NotFound)
    );

    // A reopen without CLOSE preserves the lifetime, but a pending stage
    // must still observe newly read-only flags at publication.
    let prepared = session
        .prepare_stage(session.opened(root_handle).unwrap(), stage_request)
        .await
        .unwrap();
    let read_only = session
        .open(&wire::Open {
            source: wire::RootSource::PlatformPath(os_path_bytes(fixture.directory.path())),
            flags: schema::fs::OPEN_READ_ONLY as u16,
            extensions: Extensions::default(),
        })
        .await
        .unwrap();
    assert_eq!(read_only.root_handle, root_handle);
    assert_eq!(session.publish_stage(prepared), Err(Error::Permission));
    assert!(session.inner.watches.lock().unwrap().is_empty());
    assert!(session.inner.stages.lock().unwrap().is_empty());
}

#[test]
fn publish_capability_matches_native_directory_durability_support() {
    let runtime = runtime();
    assert_eq!(
        runtime.limits().supports(schema::fs::CAPABILITY_PUBLISH),
        cfg!(unix)
    );
    assert_eq!(
        runtime.limits().capabilities & !(schema::fs::CAPABILITY_PUBLISH as u32),
        wire::Limits::HARD.capabilities & !(schema::fs::CAPABILITY_PUBLISH as u32),
        "platform gating must not remove unrelated capabilities",
    );
}

#[tokio::test]
async fn publish_without_advertised_capability_is_rejected_before_touching_files() {
    let mut runtime = runtime();
    Arc::get_mut(&mut runtime.inner)
        .unwrap()
        .limits
        .capabilities &= !(schema::fs::CAPABILITY_PUBLISH as u32);
    let fixture = Fixture::new(runtime, 0, true).await;
    let error = fixture.session.publish(&fixture.request).await.unwrap_err();
    assert_eq!(error.kind(), &Error::Unsupported);
    fixture.assert_not_published();
}

#[cfg(not(unix))]
#[tokio::test]
async fn publish_is_unsupported_on_platforms_without_parent_directory_sync() {
    let fixture = Fixture::new(runtime(), 0, true).await;
    assert_eq!(
        fixture
            .session
            .publish(&fixture.request)
            .await
            .unwrap_err()
            .kind(),
        &Error::Unsupported
    );
    fixture.assert_not_published();
}

#[cfg(unix)]
#[tokio::test]
async fn publish_read_only_open_and_server_write_policy_both_deny_without_replay() {
    for (flags, writes_enabled) in [(schema::fs::OPEN_READ_ONLY as u16, true), (0, false)] {
        let fixture = Fixture::new(runtime(), flags, writes_enabled).await;
        let error = fixture.session.publish(&fixture.request).await.unwrap_err();
        assert_eq!(error.kind(), &Error::Permission);
        fixture.assert_not_published();
    }
}

fn absent_write(root_handle: u64, operation_id: [u8; 16]) -> wire::Apply {
    wire::Apply {
        root_handle,
        operation_id,
        flags: 0,
        items: vec![wire::ApplyItem::WriteInline {
            path: path(b"inline"),
            precondition: wire::Precondition::Absent,
            mode: 0o600,
            content: b"first".to_vec(),
            create_parents: false,
            in_place: false,
        }],
        extensions: Extensions::default(),
    }
}

#[tokio::test]
async fn concurrent_apply_replays_the_same_absent_write() {
    let fixture = Fixture::new(runtime(), 0, true).await;
    let request = absent_write(fixture.request.root_handle, [19; 16]);
    let apply = || fixture.session.apply(&request, 4096);
    let (a, b, c) = tokio::join!(apply(), apply(), apply());
    let replay = apply().await.unwrap();
    assert_eq!(fs::read(fixture.file("inline")).unwrap(), b"first");
    for result in [a, b, c] {
        assert_eq!(result.unwrap(), replay);
    }
}

#[tokio::test]
async fn concurrent_commit_replays_after_waiting_for_the_same_seal() {
    let fixture = Fixture::new(runtime(), 0, true).await;
    let session = &fixture.session;
    let root_handle = fixture.request.root_handle;
    let prepared = session
        .prepare_stage(
            session.opened(root_handle).unwrap(),
            wire::StageWrite {
                root_handle,
                path: path(b"new"),
                precondition: wire::Precondition::Absent,
                flags: 0,
                mode: 0o600,
                byte_len: 1,
                content_hash: *blake3::hash(b"x").as_bytes(),
                initial_receive_credit: 1,
                extensions: Extensions::default(),
            },
        )
        .await
        .unwrap();
    let staging_handle = session.publish_stage(prepared).unwrap().staging_handle;
    let batch = session
        .queue_stage(staging_handle, b"x".to_vec(), true)
        .unwrap()
        .unwrap();
    let request = wire::Commit {
        staging_handle,
        operation_id: [19; 16],
        flags: 0,
        extensions: Extensions::default(),
    };
    let conflicting = absent_write(root_handle, request.operation_id);
    let (a, b, reused, sealed) = tokio::join!(
        biased;
        session.commit(&request),
        session.commit(&request),
        session.apply(&conflicting, 4096),
        async {
            // A different operation ID must make progress before the seal.
            tokio::time::timeout(
                Duration::from_secs(5),
                session.apply(&absent_write(root_handle, [20; 16]), 4096),
            ).await.unwrap().unwrap();
            session.write_batch(staging_handle, batch).await
        },
    );
    sealed.unwrap();
    assert!(matches!(reused, Err(Error::Invalid(_))));
    assert_eq!(a.unwrap(), b.unwrap());
    assert_eq!(fs::read(fixture.file("new")).unwrap(), b"x");
}

#[cfg(unix)]
#[tokio::test]
async fn concurrent_publish_replays_one_operation_even_with_absent_precondition() {
    let fixture = Fixture::new(runtime(), 0, true).await;
    // The first call yields at spawn_blocking. The other calls must wait for its replay
    // recording, not publish again or fail the now-unsatisfied Absent precondition.
    let (first, second, third, fourth) = tokio::join!(
        fixture.session.publish(&fixture.request),
        fixture.session.publish(&fixture.request),
        fixture.session.publish(&fixture.request),
        fixture.session.publish(&fixture.request),
    );
    let first = first.unwrap();
    for replay in [second, third, fourth] {
        assert_eq!(replay.unwrap().encode().unwrap(), first.encode().unwrap());
    }
    assert_eq!(
        fs::read(fixture.file("destination")).unwrap(),
        b"verified publication"
    );
    assert_eq!(
        fs::read(fixture.file("source")).unwrap(),
        b"verified publication"
    );
    assert_eq!(fs::read_dir(fixture.directory.path()).unwrap().count(), 2);
    let replay = fixture.session.inner.replay.lock().unwrap();
    assert_eq!(replay.values.len(), 1);
    assert_eq!(replay.order.len(), 1);
    assert_eq!(replay.order.front(), Some(&fixture.request.operation_id));
}

#[cfg(unix)]
#[tokio::test]
async fn publish_replay_preserves_later_destination_and_does_not_reopen_source() {
    use std::os::unix::fs::MetadataExt;
    let fixture = Fixture::new(runtime(), 0, true).await;
    let mut request = fixture.request.clone();
    request.precondition = wire::Precondition::Any;
    let first = fixture.session.publish(&request).await.unwrap();
    fs::write(fixture.file("destination"), b"later independent edit").unwrap();
    let before = fs::metadata(fixture.file("destination")).unwrap();
    fs::remove_file(fixture.file("source")).unwrap();
    let replay = fixture.session.publish(&request).await.unwrap();
    assert_eq!(replay.encode().unwrap(), first.encode().unwrap());
    assert_eq!(
        fs::read(fixture.file("destination")).unwrap(),
        b"later independent edit"
    );
    let after = fs::metadata(fixture.file("destination")).unwrap();
    assert_eq!((after.dev(), after.ino()), (before.dev(), before.ino()));
    assert!(!fixture.file("source").exists());
    assert_eq!(fs::read_dir(fixture.directory.path()).unwrap().count(), 1);
}

#[cfg(unix)]
#[tokio::test]
async fn changed_publish_request_cannot_reuse_operation_id_or_replace_destination() {
    let fixture = Fixture::new(runtime(), 0, true).await;
    let original = fixture.session.publish(&fixture.request).await.unwrap();
    for field in [
        "destination",
        "source",
        "precondition",
        "length",
        "hash",
        "root",
    ] {
        let mut changed = fixture.request.clone();
        match field {
            "destination" => changed.destination = path(b"other"),
            "source" => changed.source = path(b"other-source"),
            "precondition" => changed.precondition = wire::Precondition::Any,
            "length" => changed.byte_len += 1,
            "hash" => changed.content_hash[0] ^= 1,
            "root" => {
                // Use a real open handle so rejection reaches request fingerprint checking.
                let second_root = tempfile::tempdir().unwrap();
                let opened = fixture
                    .session
                    .open(&wire::Open {
                        source: wire::RootSource::PlatformPath(os_path_bytes(second_root.path())),
                        flags: 0,
                        extensions: Extensions::default(),
                    })
                    .await
                    .unwrap();
                changed.root_handle = opened.root_handle;
            }
            _ => unreachable!(),
        }
        let error = fixture.session.publish(&changed).await.unwrap_err();
        assert_eq!(
            error.kind(),
            &Error::Invalid("FS operation ID reused with a different request"),
            "{field}"
        );
        assert_eq!(
            fs::read(fixture.file("destination")).unwrap(),
            b"verified publication"
        );
        assert!(!fixture.file("other").exists());
    }
    assert_eq!(
        fixture.session.publish(&fixture.request).await.unwrap(),
        original
    );
    assert_eq!(fixture.session.inner.replay.lock().unwrap().values.len(), 1);
}

#[cfg(unix)]
#[tokio::test]
async fn nondurable_publish_result_is_replayed_exactly_without_retrying_publication() {
    let fixture = Fixture::new(runtime(), 0, true).await;
    // Native sync failure injection is tested separately. Seed precisely the replay value
    // Session::publish records after publication with a failed parent-directory sync.
    let result = wire::PublishResult {
        durable: false,
        extensions: Extensions::default(),
    };
    fixture.session.remember_replay(
        fixture.request.operation_id,
        request_fingerprint(&fixture.request).unwrap(),
        ReplayValue::Publish(result.clone()),
    );
    fs::remove_file(fixture.file("source")).unwrap();
    for _ in 0..2 {
        assert_eq!(
            fixture.session.publish(&fixture.request).await.unwrap(),
            result
        );
    }
    assert_eq!(fs::read_dir(fixture.directory.path()).unwrap().count(), 0);
}

#[cfg(unix)]
#[tokio::test]
async fn fresh_open_does_not_reuse_a_directory_replaced_at_the_same_path() {
    let runtime = runtime();
    let base = tempfile::tempdir().unwrap();
    let current = base.path().join("work");
    let old = base.path().join("work-old");
    fs::create_dir(&current).unwrap();
    fs::write(current.join("source"), b"same bytes").unwrap();
    let first = runtime.session([81; 16]).unwrap();
    let open = || wire::Open {
        source: wire::RootSource::PlatformPath(os_path_bytes(&current)),
        flags: 0,
        extensions: Extensions::default(),
    };
    let a = first.open(&open()).await.unwrap();
    fs::rename(&current, &old).unwrap();
    fs::create_dir(&current).unwrap();
    fs::write(current.join("source"), b"same bytes").unwrap();
    let second = runtime.session([82; 16]).unwrap();
    let b = second.open(&open()).await.unwrap();
    assert_ne!(a.root_handle, b.root_handle);
    let request = |root_handle, operation_id| wire::Publish {
        root_handle,
        source: path(b"source"),
        destination: path(b"destination"),
        precondition: wire::Precondition::Absent,
        operation_id,
        byte_len: 10,
        content_hash: *blake3::hash(b"same bytes").as_bytes(),
        extensions: Extensions::default(),
    };
    assert!(
        second
            .publish(&request(b.root_handle, [83; 16]))
            .await
            .unwrap()
            .durable
    );
    assert_eq!(
        fs::read(current.join("destination")).unwrap(),
        b"same bytes"
    );
    assert!(!old.join("destination").exists());
    // Existing handles still retain the original authorized directory identity.
    assert!(
        first
            .publish(&request(a.root_handle, [84; 16]))
            .await
            .unwrap()
            .durable
    );
    assert_eq!(fs::read(old.join("destination")).unwrap(), b"same bytes");
    // A later OPEN of the unchanged current directory can reuse its actual identity.
    let again = second.open(&open()).await.unwrap();
    assert_eq!(again.root_handle, b.root_handle);
}
