//! Focus-independent clipboard access for headless clients (e.g. TUIs).
//! Ordinary wl_data_devices still receive their first selection on focus.

use super::*;
use std::sync::Mutex;
use wayland_protocols::ext::data_control::v1::server::{
    ext_data_control_device_v1 as device, ext_data_control_manager_v1 as manager,
    ext_data_control_offer_v1 as offer, ext_data_control_source_v1 as source,
};

pub(super) use device::ExtDataControlDeviceV1;
pub(super) use manager::ExtDataControlManagerV1;
use offer::ExtDataControlOfferV1;
pub(super) use source::ExtDataControlSourceV1;

/// A source is consumed exactly once, for either selection.
struct SourceData(Mutex<Option<Vec<String>>>);

impl Compositor {
    pub(super) fn offer_control_to(&self, device: &ExtDataControlDeviceV1, slot: SelectionSlot) {
        let offer = if let Some(selection) = self.selection(slot) {
            let Some(client) = device.client() else {
                return;
            };
            let mime_types = selection.mime_types();
            let Ok(offer) = client.create_resource::<ExtDataControlOfferV1, _, Self>(
                &self.display_handle,
                device.version(),
                LiveSelectionOffer::new(slot, selection, mime_types.clone()),
            ) else {
                return;
            };
            device.data_offer(&offer);
            for mime in mime_types {
                offer.offer(mime);
            }
            Some(offer)
        } else {
            None
        };
        match slot {
            SelectionSlot::Clipboard => device.selection(offer.as_ref()),
            SelectionSlot::Primary => device.primary_selection(offer.as_ref()),
        }
    }
}

impl GlobalDispatch<ExtDataControlManagerV1, ()> for Compositor {
    fn can_view(client: Client, _: &()) -> bool {
        client
            .get_data::<ClientState>()
            .is_some_and(|state| state.allow_data_control)
    }

    fn bind(
        _: &mut Self,
        _: &DisplayHandle,
        _: &Client,
        resource: New<ExtDataControlManagerV1>,
        _: &(),
        init: &mut DataInit<'_, Self>,
    ) {
        init.init(resource, ());
    }
}

impl Dispatch<ExtDataControlManagerV1, ()> for Compositor {
    fn request(
        state: &mut Self,
        _: &Client,
        _: &ExtDataControlManagerV1,
        request: manager::Request,
        _: &(),
        _: &DisplayHandle,
        init: &mut DataInit<'_, Self>,
    ) {
        match request {
            manager::Request::CreateDataSource { id } => {
                init.init(id, SourceData(Mutex::new(Some(Vec::new()))));
            }
            manager::Request::GetDataDevice { id, .. } => {
                let device = init.init(id, ());
                state.offer_control_to(&device, SelectionSlot::Clipboard);
                state.offer_control_to(&device, SelectionSlot::Primary);
                state.control_devices.push(device);
            }
            _ => {}
        }
    }
}

impl Dispatch<ExtDataControlDeviceV1, ()> for Compositor {
    fn request(
        state: &mut Self,
        _: &Client,
        device: &ExtDataControlDeviceV1,
        request: device::Request,
        _: &(),
        _: &DisplayHandle,
        _: &mut DataInit<'_, Self>,
    ) {
        let (slot, source) = match request {
            device::Request::SetSelection { source } => (SelectionSlot::Clipboard, source),
            device::Request::SetPrimarySelection { source } => (SelectionSlot::Primary, source),
            _ => return,
        };
        let selection = if let Some(source) = source {
            let data = source.data::<SourceData>().unwrap();
            let Some(mime_types) = data.0.lock().unwrap().take() else {
                device.post_error(
                    device::Error::UsedSource,
                    "data control source already used",
                );
                return;
            };
            Some(Selection::Control(source, mime_types))
        } else {
            None
        };
        state.set_selection(slot, selection);
    }

    fn destroyed(state: &mut Self, _: ClientId, device: &ExtDataControlDeviceV1, _: &()) {
        state.control_devices.retain(|d| d != device);
    }
}

impl Dispatch<ExtDataControlSourceV1, SourceData> for Compositor {
    fn request(
        _: &mut Self,
        _: &Client,
        source: &ExtDataControlSourceV1,
        request: source::Request,
        data: &SourceData,
        _: &DisplayHandle,
        _: &mut DataInit<'_, Self>,
    ) {
        if let source::Request::Offer { mime_type } = request {
            if let Some(types) = data.0.lock().unwrap().as_mut() {
                types.push(mime_type);
            } else {
                source.post_error(source::Error::InvalidOffer, "offer after setting selection");
            }
        }
    }

    fn destroyed(state: &mut Self, _: ClientId, source: &ExtDataControlSourceV1, _: &SourceData) {
        state.selection_source_destroyed(source.id());
    }
}

impl Dispatch<ExtDataControlOfferV1, LiveSelectionOffer> for Compositor {
    fn request(
        state: &mut Self,
        _: &Client,
        _: &ExtDataControlOfferV1,
        request: offer::Request,
        data: &LiveSelectionOffer,
        _: &DisplayHandle,
        _: &mut DataInit<'_, Self>,
    ) {
        if let offer::Request::Receive { mime_type, fd } = request {
            data.receive(state, mime_type, fd);
        }
    }
}
