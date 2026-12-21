//! A browser paste has to reach the app as the type it actually is.
//!
//! The selection the browser hands us is one MIME type and a blob of bytes,
//! and the only thing telling an app what those bytes are is the type we
//! advertise.  Text used to be the only thing that arrived, so the data
//! device answered `text/plain` unconditionally -- which for an image is
//! not a lenient alias, it is a lie the client cannot detect.  These tests
//! pin what the app sees, because nothing on the compositor side
//! distinguishes the two cases.

#![cfg(target_os = "linux")]

use std::io::{Read, Write};
use std::os::fd::AsFd;
use std::os::unix::net::UnixStream;
use std::sync::Arc;
use std::sync::mpsc::RecvTimeoutError;
use std::time::{Duration, Instant};

use wayland_client::protocol::{
    wl_data_device, wl_data_device_manager, wl_data_offer, wl_data_source, wl_registry, wl_seat,
};
use wayland_client::{Connection, Dispatch, EventQueue, QueueHandle, delegate_noop};

use wayland_protocols::ext::data_control::v1::client::{
    ext_data_control_device_v1 as control_device, ext_data_control_manager_v1 as control_manager,
    ext_data_control_offer_v1 as control_offer, ext_data_control_source_v1 as control_source,
};
use yas_compositor::{
    CompositorCommand, CompositorEvent, CompositorHandle, spawn_compositor_without_renderer,
};

#[derive(Default)]
struct App {
    ddm: Option<wl_data_device_manager::WlDataDeviceManager>,
    seat: Option<wl_seat::WlSeat>,
    control_manager: Option<control_manager::ExtDataControlManagerV1>,
    control_clipboard: Option<control_offer::ExtDataControlOfferV1>,
    control_primary: Option<control_offer::ExtDataControlOfferV1>,
    control_types: Vec<String>,
    control_cancelled: bool,
    /// MIME types advertised on the most recent offer, in arrival order.
    offered: Vec<String>,
    /// The offer the compositor last named as the selection.
    selection: Option<wl_data_offer::WlDataOffer>,
    source_sends: Vec<String>,
    source_send_delay: Duration,
}

impl Dispatch<wl_registry::WlRegistry, ()> for App {
    fn event(
        state: &mut Self,
        registry: &wl_registry::WlRegistry,
        event: wl_registry::Event,
        _: &(),
        _: &Connection,
        qh: &QueueHandle<Self>,
    ) {
        let wl_registry::Event::Global {
            name, interface, ..
        } = event
        else {
            return;
        };
        match interface.as_str() {
            "wl_data_device_manager" => {
                state.ddm = Some(
                    registry.bind::<wl_data_device_manager::WlDataDeviceManager, _, _>(
                        name,
                        3,
                        qh,
                        (),
                    ),
                );
            }
            "ext_data_control_manager_v1" => {
                state.control_manager = Some(registry.bind(name, 1, qh, ()));
            }
            "wl_seat" => {
                state.seat = Some(registry.bind::<wl_seat::WlSeat, _, _>(name, 7, qh, ()));
            }
            _ => {}
        }
    }
}

impl Dispatch<wl_data_device::WlDataDevice, ()> for App {
    fn event(
        state: &mut Self,
        _: &wl_data_device::WlDataDevice,
        event: wl_data_device::Event,
        _: &(),
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        match event {
            // A fresh offer supersedes whatever was advertised before it.
            wl_data_device::Event::DataOffer { .. } => state.offered.clear(),
            wl_data_device::Event::Selection { id } => state.selection = id,
            _ => {}
        }
    }

    wayland_client::event_created_child!(App, wl_data_device::WlDataDevice, [
        wl_data_device::EVT_DATA_OFFER_OPCODE => (wl_data_offer::WlDataOffer, ()),
    ]);
}

impl Dispatch<wl_data_offer::WlDataOffer, ()> for App {
    fn event(
        state: &mut Self,
        _: &wl_data_offer::WlDataOffer,
        event: wl_data_offer::Event,
        _: &(),
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        if let wl_data_offer::Event::Offer { mime_type } = event {
            state.offered.push(mime_type);
        }
    }
}

impl Dispatch<wl_data_source::WlDataSource, ()> for App {
    fn event(
        state: &mut Self,
        _: &wl_data_source::WlDataSource,
        event: wl_data_source::Event,
        _: &(),
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        if let wl_data_source::Event::Send { mime_type, fd } = event {
            std::thread::sleep(state.source_send_delay);
            let mut file = std::fs::File::from(fd);
            file.write_all(PNG).expect("write clipboard image");
            state.source_sends.push(mime_type);
        }
    }
}

delegate_noop!(App: ignore control_manager::ExtDataControlManagerV1);

impl Dispatch<control_device::ExtDataControlDeviceV1, ()> for App {
    fn event(
        state: &mut Self,
        _: &control_device::ExtDataControlDeviceV1,
        event: control_device::Event,
        _: &(),
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        match event {
            control_device::Event::DataOffer { .. } => state.control_types.clear(),
            control_device::Event::Selection { id } => state.control_clipboard = id,
            control_device::Event::PrimarySelection { id } => state.control_primary = id,
            _ => {}
        }
    }

    wayland_client::event_created_child!(App, control_device::ExtDataControlDeviceV1, [
        control_device::EVT_DATA_OFFER_OPCODE => (control_offer::ExtDataControlOfferV1, ()),
    ]);
}

impl Dispatch<control_offer::ExtDataControlOfferV1, ()> for App {
    fn event(
        state: &mut Self,
        _: &control_offer::ExtDataControlOfferV1,
        event: control_offer::Event,
        _: &(),
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        if let control_offer::Event::Offer { mime_type } = event {
            state.control_types.push(mime_type);
        }
    }
}

impl Dispatch<control_source::ExtDataControlSourceV1, ()> for App {
    fn event(
        state: &mut Self,
        _: &control_source::ExtDataControlSourceV1,
        event: control_source::Event,
        _: &(),
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        match event {
            control_source::Event::Send { mime_type, fd } => {
                std::fs::File::from(fd).write_all(PNG).unwrap();
                state.source_sends.push(mime_type);
            }
            control_source::Event::Cancelled => state.control_cancelled = true,
            _ => {}
        }
    }
}

delegate_noop!(App: ignore wl_seat::WlSeat);
delegate_noop!(App: ignore wl_data_device_manager::WlDataDeviceManager);

fn answer_source_send(queue: &mut EventQueue<App>, app: &mut App) {
    let deadline = Instant::now() + Duration::from_secs(2);
    while app.source_sends.is_empty() {
        assert!(
            Instant::now() < deadline,
            "clipboard owner received no send"
        );
        // A roundtrip can finish before the compositor handles ClipboardGet
        // or the other client's receive. Keep dispatching until Send arrives.
        queue.roundtrip(app).expect("owner answers clipboard send");
    }
}

struct Fixture {
    app: App,
    queue: EventQueue<App>,
    conn: Connection,
    handle: Option<CompositorHandle>,
}

impl Drop for Fixture {
    fn drop(&mut self) {
        if let Some(handle) = self.handle.take() {
            handle.stop();
        }
    }
}

impl Fixture {
    fn new() -> Self {
        let handle = spawn_compositor_without_renderer(false, Arc::new(|| {}));
        let stream =
            UnixStream::connect(&handle.socket_name).expect("connect to compositor socket");
        let conn = Connection::from_socket(stream).expect("wayland connection");
        let mut queue = conn.new_event_queue();
        let qh = queue.handle();
        conn.display().get_registry(&qh, ());

        let mut app = App::default();
        queue.roundtrip(&mut app).expect("registry roundtrip");
        let ddm = app.ddm.clone().expect("wl_data_device_manager advertised");
        let seat = app.seat.clone().expect("wl_seat advertised");
        // The device has to exist before the selection is set: the offer is
        // pushed to whichever devices are connected at that moment.
        let _device = ddm.get_data_device(&seat, &qh, ());
        queue.roundtrip(&mut app).expect("device roundtrip");

        Self {
            app,
            queue,
            conn,
            handle: Some(handle),
        }
    }

    /// Bind without ever creating a surface, as a TUI does on Ctrl+V.
    fn bind_control(&mut self) -> control_device::ExtDataControlDeviceV1 {
        let device = self
            .app
            .control_manager
            .as_ref()
            .expect("data control manager")
            .get_data_device(self.app.seat.as_ref().unwrap(), &self.queue.handle(), ());
        self.queue.roundtrip(&mut self.app).unwrap();
        device
    }

    /// Put an external (browser/CLI) selection on the clipboard and settle.
    fn offer(&mut self, mime_type: &str, data: &[u8]) {
        let handle = self.handle.as_ref().expect("compositor running");
        handle
            .command_tx
            .send(CompositorCommand::ClipboardOffer {
                mime_type: mime_type.to_string(),
                data: data.to_vec(),
            })
            .expect("send command");
        handle.wake();
        // The command is handled on the compositor's own thread.
        std::thread::sleep(Duration::from_millis(50));
        self.queue.roundtrip(&mut self.app).expect("roundtrip");
    }

    /// Ask the current selection for one MIME type and read what comes back.
    fn receive(&mut self, mime_type: &str) -> Vec<u8> {
        let offer = self.app.selection.clone().expect("a selection was offered");
        let (mut reader, writer) = UnixStream::pair().expect("pipe");
        offer.receive(mime_type.to_string(), writer.as_fd());
        // Flush the request (and the fd with it) before dropping our end,
        // or the compositor gets a socket that is already closed.
        self.conn.flush().expect("flush");
        drop(writer);
        std::thread::sleep(Duration::from_millis(50));
        // A type we were not offered gets the fd closed empty, so bound the
        // read rather than waiting on an EOF that a broken compositor might
        // never send.
        reader
            .set_read_timeout(Some(Duration::from_secs(2)))
            .expect("read timeout");
        let mut buf = Vec::new();
        let _ = reader.read_to_end(&mut buf);
        buf
    }

    /// Drain compositor events, asserting the channel stayed alive.
    fn drain_events(&mut self) -> Vec<CompositorEvent> {
        let handle = self.handle.as_ref().expect("compositor running");
        let mut out = Vec::new();
        loop {
            match handle.event_rx.recv_timeout(Duration::from_millis(50)) {
                Ok(ev) => out.push(ev),
                Err(RecvTimeoutError::Timeout) => break,
                Err(e) => panic!("compositor event channel closed: {e}"),
            }
        }
        out
    }
}

const PNG: &[u8] = &[0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, 0xde, 0xad];

#[test]
fn headless_reader_receives_a_preexisting_large_image_before_draining_the_pipe() {
    let mut fx = Fixture::new();
    let mut image = PNG.to_vec();
    image.resize(2 * 1024 * 1024, 0x85);
    fx.offer("image/png", &image);
    let _device = fx.bind_control();
    assert_eq!(fx.app.control_types, ["image/png"]);
    let offer = fx.app.control_clipboard.clone().unwrap();
    let (mut reader, writer) = std::io::pipe().unwrap();
    offer.receive("image/png".into(), writer.as_fd());
    drop(writer);

    // A client may roundtrip before reading a single byte. Let the reader
    // drain after a timeout as well so a regression fails instead of hanging.
    let (ready, wait) = std::sync::mpsc::channel();
    let drain = std::thread::spawn(move || {
        let completed = wait.recv_timeout(Duration::from_secs(2)).is_ok();
        let mut bytes = Vec::new();
        reader.read_to_end(&mut bytes).unwrap();
        (completed, bytes)
    });
    fx.queue.roundtrip(&mut fx.app).unwrap();
    let _ = ready.send(());
    let (completed, bytes) = drain.join().unwrap();
    assert!(completed, "clipboard transfer blocked Wayland dispatch");
    assert!(
        bytes == image,
        "truncated clipboard image: {} bytes",
        bytes.len()
    );

    // A stale offer must not read either the old or the replacement image.
    fx.offer("image/png", PNG);
    let (mut reader, writer) = std::io::pipe().unwrap();
    offer.receive("image/png".into(), writer.as_fd());
    drop(writer);
    fx.queue.roundtrip(&mut fx.app).unwrap();
    assert_eq!(reader.read(&mut [0]).unwrap(), 0);
}

#[test]
fn headless_reader_can_request_a_wayland_owners_image() {
    let mut fx = Fixture::new();
    let qh = fx.queue.handle();
    let manager = fx.app.ddm.as_ref().unwrap();
    let device = manager.get_data_device(fx.app.seat.as_ref().unwrap(), &qh, ());
    let source = manager.create_data_source(&qh, ());
    source.offer("image/png".into());
    device.set_selection(Some(&source), 1);
    let _control = fx.bind_control();
    let offer = fx.app.control_clipboard.as_ref().unwrap();
    let (mut reader, writer) = std::io::pipe().unwrap();
    offer.receive("image/png".into(), writer.as_fd());
    drop(writer);
    answer_source_send(&mut fx.queue, &mut fx.app);
    let mut bytes = Vec::new();
    reader.read_to_end(&mut bytes).unwrap();
    assert_eq!(bytes, PNG);
    assert_eq!(fx.app.source_sends, ["image/png"]);
    source.destroy();
    fx.queue.roundtrip(&mut fx.app).unwrap();
    assert!(fx.app.control_clipboard.is_none());
}

#[test]
fn data_control_publishes_to_wayland_and_selection_without_conflating_primary() {
    let mut fx = Fixture::new();
    let device = fx.bind_control();
    let manager = fx.app.control_manager.as_ref().unwrap();
    let primary = manager.create_data_source(&fx.queue.handle(), ());
    primary.offer("text/plain".into());
    device.set_primary_selection(Some(&primary));
    let source = manager.create_data_source(&fx.queue.handle(), ());
    source.offer("image/png".into());
    device.set_selection(Some(&source));
    // The source is independent of the publishing device. A replacement
    // device must still see both selections after the first is destroyed.
    device.destroy();
    fx.queue.roundtrip(&mut fx.app).unwrap();
    fx.app.control_clipboard = None;
    fx.app.control_primary = None;
    let _reader = fx.bind_control();
    assert_eq!(fx.app.offered, ["image/png"]);
    assert!(fx.app.control_primary.is_some());
    assert!(fx.app.control_clipboard.is_some());
    let generation = fx
        .drain_events()
        .into_iter()
        .find_map(|event| match event {
            CompositorEvent::ClipboardOwner {
                wayland: true,
                mime_types,
                generation,
            } if mime_types == ["image/png"] => Some(generation),
            _ => None,
        })
        .expect("data control owner was not published");

    let handle = fx.handle.as_ref().unwrap();
    let (reply, response) = std::sync::mpsc::sync_channel(1);
    handle
        .command_tx
        .send(CompositorCommand::ClipboardGet {
            generation,
            mime_type: "image/png".into(),
            reply,
        })
        .unwrap();
    handle.wake();
    answer_source_send(&mut fx.queue, &mut fx.app);
    assert_eq!(
        response
            .recv_timeout(Duration::from_secs(2))
            .unwrap()
            .unwrap(),
        PNG
    );

    fx.offer("text/plain", b"new selection");
    assert!(fx.app.control_cancelled);
    assert!(fx.app.control_primary.is_some());
    source.destroy();
    primary.destroy();
    fx.queue.roundtrip(&mut fx.app).unwrap();
    assert!(fx.app.control_primary.is_none());
    assert!(fx.app.control_clipboard.is_some());
    assert_eq!(fx.receive("text/plain"), b"new selection");
}

#[test]
fn an_image_selection_is_advertised_as_the_image_type_alone() {
    let mut fx = Fixture::new();
    fx.offer("image/png", PNG);
    assert_eq!(fx.app.offered, vec!["image/png".to_string()]);
    assert!(fx.app.selection.is_some(), "no selection was announced");
}

#[test]
fn an_image_selection_reads_back_byte_for_byte() {
    let mut fx = Fixture::new();
    fx.offer("image/png", PNG);
    assert_eq!(fx.receive("image/png"), PNG);
}

#[test]
fn an_image_selection_hands_a_text_request_nothing() {
    let mut fx = Fixture::new();
    fx.offer("image/png", PNG);
    // The text aliases belong to text.  Answering them with PNG bytes would
    // make a text editor paste binary it has no way to recognise.
    assert!(fx.receive("text/plain").is_empty());
    assert!(fx.receive("text/plain;charset=utf-8").is_empty());
    assert!(fx.receive("UTF8_STRING").is_empty());
}

#[test]
fn a_text_selection_still_answers_to_every_alias() {
    let mut fx = Fixture::new();
    fx.offer("text/plain;charset=utf-8", b"hello");
    assert_eq!(
        fx.app.offered,
        vec![
            "text/plain;charset=utf-8".to_string(),
            "text/plain".to_string(),
            "UTF8_STRING".to_string(),
        ]
    );
    assert_eq!(fx.receive("text/plain"), b"hello");
    assert_eq!(fx.receive("UTF8_STRING"), b"hello");
    assert_eq!(fx.receive("image/png"), b"");
}

#[test]
fn replacing_a_text_selection_with_an_image_withdraws_the_text_types() {
    let mut fx = Fixture::new();
    fx.offer("text/plain;charset=utf-8", b"hello");
    fx.offer("image/png", PNG);
    // A stale text alias here would let an app paste the *previous*
    // selection's bytes long after they were replaced.
    assert_eq!(fx.app.offered, vec!["image/png".to_string()]);
    assert_eq!(fx.receive("image/png"), PNG);
    assert!(fx.receive("text/plain").is_empty());
    fx.drain_events();
}

#[test]
fn gtk_reasserting_the_current_source_keeps_one_clipboard_generation() {
    let mut fx = Fixture::new();
    let qh = fx.queue.handle();
    let ddm = fx.app.ddm.as_ref().unwrap();
    let device = ddm.get_data_device(fx.app.seat.as_ref().unwrap(), &qh, ());
    let source = ddm.create_data_source(&qh, ());
    source.offer("text/plain".into());
    device.set_selection(Some(&source), 34);
    source.offer("SAVE_TARGETS".into());
    device.set_selection(Some(&source), 34);
    fx.queue.roundtrip(&mut fx.app).expect("GTK copy");
    assert!(fx.app.selection.is_some());
    let _reader = fx.bind_control();
    assert_eq!(fx.app.control_types, ["text/plain", "SAVE_TARGETS"]);
    assert_eq!(
        fx.drain_events()
            .iter()
            .filter(|event| matches!(event, CompositorEvent::ClipboardOwner { .. }))
            .count(),
        1,
    );
}

#[test]
fn a_wayland_clients_image_selection_splices_directly_to_another_client() {
    let mut fx = Fixture::new();

    // A second Wayland client is the clipboard owner (Slack); the fixture's
    // original client is the eventual paste target (Legcord).
    let socket = fx
        .handle
        .as_ref()
        .expect("compositor running")
        .socket_name
        .clone();
    let stream = UnixStream::connect(socket).expect("connect owner");
    let owner_conn = Connection::from_socket(stream).expect("owner connection");
    let mut owner_queue = owner_conn.new_event_queue();
    let owner_qh = owner_queue.handle();
    owner_conn.display().get_registry(&owner_qh, ());
    let mut owner = App {
        source_send_delay: Duration::from_millis(25),
        ..App::default()
    };
    owner_queue
        .roundtrip(&mut owner)
        .expect("owner registry roundtrip");
    let ddm = owner.ddm.clone().expect("owner ddm");
    let seat = owner.seat.clone().expect("owner seat");
    let device = ddm.get_data_device(&seat, &owner_qh, ());
    let source = ddm.create_data_source(&owner_qh, ());
    source.offer("image/png".to_string());
    device.set_selection(Some(&source), 0);
    owner_queue
        .roundtrip(&mut owner)
        .expect("publish owner selection");

    std::thread::sleep(Duration::from_millis(50));
    let events = fx.drain_events();
    let generation = events
        .iter()
        .find_map(|event| match event {
            CompositorEvent::ClipboardOwner {
                wayland: true,
                generation,
                mime_types,
            } if mime_types == &["image/png".to_string()] => Some(*generation),
            _ => None,
        })
        .expect("the web side must learn that browser paste may not replace this selection");

    // Selection GET asks the compositor to fetch lazily from the owner. The
    // owner deliberately answers after the old fixed 5 ms read delay, proving
    // the fetch waits for readable data instead of spuriously returning none.
    let (reply, response) = std::sync::mpsc::sync_channel(1);
    let handle = fx.handle.as_ref().expect("compositor running");
    handle
        .command_tx
        .send(CompositorCommand::ClipboardGet {
            generation,
            mime_type: "image/png".to_owned(),
            reply,
        })
        .expect("send clipboard get");
    handle.wake();

    // A source which has not answered yet must not stall the compositor's
    // command/event loop. The MIME query queues behind ClipboardGet and still
    // completes before the source pipe is serviced.
    let (list_reply, list_response) = std::sync::mpsc::sync_channel(1);
    handle
        .command_tx
        .send(CompositorCommand::ClipboardListMimes { reply: list_reply })
        .expect("send clipboard MIME query");
    handle.wake();
    assert_eq!(
        list_response
            .recv_timeout(Duration::from_millis(250))
            .expect("clipboard GET blocked compositor commands"),
        vec!["image/png".to_string()],
    );

    answer_source_send(&mut owner_queue, &mut owner);
    assert_eq!(
        response
            .recv_timeout(Duration::from_secs(2))
            .expect("clipboard get reply")
            .expect("clipboard get content"),
        PNG,
    );
    owner.source_sends.clear();

    fx.queue
        .roundtrip(&mut fx.app)
        .expect("target selection roundtrip");
    assert_eq!(fx.app.offered, vec!["image/png".to_string()]);

    let offer = fx.app.selection.clone().expect("target selection offer");
    let (mut reader, writer) = UnixStream::pair().expect("transfer pipe");
    offer.receive("image/png".to_string(), writer.as_fd());
    fx.conn.flush().expect("flush target receive");
    drop(writer);
    answer_source_send(&mut owner_queue, &mut owner);

    reader
        .set_read_timeout(Some(Duration::from_secs(2)))
        .expect("read timeout");
    let mut bytes = Vec::new();
    reader.read_to_end(&mut bytes).expect("read image");
    assert_eq!(bytes, PNG);
    assert_eq!(owner.source_sends, vec!["image/png".to_string()]);

    source.destroy();
    owner_queue
        .roundtrip(&mut owner)
        .expect("destroy owner selection");
    std::thread::sleep(Duration::from_millis(50));
    assert!(
        fx.drain_events().iter().any(|event| matches!(
            event,
            CompositorEvent::ClipboardOwner {
                wayland: false,
                generation: _,
                mime_types,
            } if mime_types.is_empty()
        )),
        "destroying the owner must re-enable browser clipboard import"
    );

    let (stale_reply, stale_response) = std::sync::mpsc::sync_channel(1);
    let handle = fx.handle.as_ref().expect("compositor running");
    handle
        .command_tx
        .send(CompositorCommand::ClipboardGet {
            generation,
            mime_type: "image/png".to_owned(),
            reply: stale_reply,
        })
        .expect("send stale clipboard get");
    handle.wake();
    assert_eq!(
        stale_response
            .recv_timeout(Duration::from_millis(250))
            .expect("stale clipboard get reply"),
        None,
        "an old Selection revision must not read from a replacement owner",
    );
}
