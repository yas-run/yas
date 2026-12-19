//! Per-generation terminal chrome. Only bounded plain text reaches viewers.
//! Kitty identifiers and reply policy stay on the server that owns the PTY.
use base64::{
    Engine,
    engine::general_purpose::{STANDARD, STANDARD_NO_PAD},
};
use std::collections::VecDeque;
use std::time::{Duration, Instant};
use yas_wire::schema::terminal as tags;
use yas_wire::terminal::{Notification, Notifications, Progress, ProgressState};

#[derive(Default)]
pub(crate) struct TerminalIndicators {
    pub attention_revision: u64,
    pub attention_requested: bool,
    pub progress: Option<Progress>,
    pub badge: String,
    next_revision: u64,
    pending: VecDeque<(String, Draft)>,
    active: VecDeque<Active>,
}

#[derive(Default)]
struct Draft {
    title: Vec<u8>,
    body: Vec<u8>,
    buttons: Vec<u8>,
    no_focus: bool,
    occasion: u8,
    urgency: Option<u8>,
    report: bool,
    close: bool,
    timeout: u32,
}

struct Active {
    id: String,
    item: Notification,
    report: bool,
    close: bool,
    expires: Option<Instant>,
}

fn base64(bytes: &[u8]) -> Option<Vec<u8>> {
    STANDARD
        .decode(bytes)
        .or_else(|_| STANDARD_NO_PAD.decode(bytes))
        .ok()
}

fn plain(bytes: Vec<u8>) -> Option<String> {
    let text = String::from_utf8(bytes).ok()?;
    (!text
        .chars()
        .any(|c| c.is_control() && c != '\n' && c != '\t'))
    .then_some(text)
}

fn close_report(id: &str) -> String {
    format!(
        "\x1b]99;i={}:p=close;\x1b\\",
        if id.is_empty() { "0" } else { id }
    )
}

impl TerminalIndicators {
    pub fn request_attention(&mut self) {
        self.attention_revision = self.attention_revision.saturating_add(1);
        self.attention_requested = true;
    }

    pub fn notifications(&self) -> Notifications {
        Notifications(self.active.iter().map(|n| n.item.clone()).collect())
    }

    /// Consume each revision at most once, even with multiple viewers.
    pub fn act(&mut self, revision: u64, action: u8) -> Option<String> {
        let index = self
            .active
            .iter()
            .position(|n| n.item.revision == revision)?;
        let item = &self.active[index];
        if item.expires.is_some_and(|t| t <= Instant::now())
            || usize::from(action) > item.item.buttons.len() + tags::NOTIFICATION_ACTIVATE as usize
        {
            return None;
        }
        let item = self.active.remove(index)?;
        let mut reply = String::new();
        if item.report && u64::from(action) != tags::NOTIFICATION_DISMISS {
            let id = if item.id.is_empty() { "0" } else { &item.id };
            let button = u64::from(action) - tags::NOTIFICATION_ACTIVATE;
            let number = if button == 0 {
                String::new()
            } else {
                button.to_string()
            };
            reply = format!("\x1b]99;i={id};{number}\x1b\\");
        }
        if item.close {
            reply.push_str(&close_report(&item.id));
        }
        Some(reply)
    }

    pub fn expire(&mut self, now: Instant, mut reply: impl FnMut(String)) {
        self.active.retain(|n| {
            let expired = n.expires.is_some_and(|t| t <= now);
            if expired && n.close {
                reply(close_report(&n.id));
            }
            !expired
        });
    }

    pub fn osc(&mut self, payload: &[u8], replies: &mut Vec<String>) {
        if payload.len() > super::journal::CARRY_MAX {
            return;
        }
        if let Some(fields) = payload.strip_prefix(b"9;4;") {
            self.update_progress(fields);
        } else if let Some(encoded) = payload.strip_prefix(b"1337;SetBadgeFormat=") {
            if let Some(text) = base64(encoded).and_then(plain)
                && text.len() <= tags::MAX_BADGE_BYTES as usize
            {
                self.badge = text;
            }
        } else if let Some(message) = payload.strip_prefix(b"9;") {
            // Numeric OSC 9 subcommands belong to ConEmu, not iTerm notifications.
            if let Some(head) = message.split(|&b| b == b';').next()
                && head.len() < message.len()
                && !head.is_empty()
                && head.iter().all(u8::is_ascii_digit)
            {
                return;
            }
            self.publish(
                "",
                Draft {
                    title: message.to_vec(),
                    ..Default::default()
                },
                replies,
            );
        } else if let Some(message) = payload.strip_prefix(b"777;notify;") {
            let mut fields = message.splitn(2, |&b| b == b';');
            let title = fields.next().unwrap_or_default();
            if let Some(body) = fields.next() {
                self.publish(
                    "",
                    Draft {
                        title: title.to_vec(),
                        body: body.to_vec(),
                        ..Default::default()
                    },
                    replies,
                );
            }
        } else if let Some(message) = payload.strip_prefix(b"99;") {
            self.kitty(message, replies);
        }
    }

    fn update_progress(&mut self, fields: &[u8]) {
        let mut fields = fields.split(|&b| b == b';');
        let state = match fields.next() {
            Some(b"0") => None,
            Some(b"1") => Some(ProgressState::Normal),
            Some(b"2") => Some(ProgressState::Error),
            Some(b"3") => Some(ProgressState::Indeterminate),
            Some(b"4") => Some(ProgressState::Paused),
            _ => return,
        };
        let percent = match fields.next() {
            None | Some(b"") if state == Some(ProgressState::Normal) => return,
            None | Some(b"") => self.progress.map_or(100, |old| old.percent),
            Some(digits) if digits.iter().all(u8::is_ascii_digit) => digits
                .iter()
                .fold(0u16, |n, b| (n * 10 + u16::from(b - b'0')).min(100))
                as u8,
            _ => return,
        };
        if fields.next().is_some() {
            return;
        }
        self.progress = state.map(|state| Progress {
            state,
            percent: if state == ProgressState::Indeterminate {
                0
            } else {
                percent
            },
        });
    }

    fn kitty(&mut self, message: &[u8], replies: &mut Vec<String>) {
        let mut fields = message.splitn(2, |&b| b == b';');
        let Ok(meta) = std::str::from_utf8(fields.next().unwrap_or_default()) else {
            return;
        };
        let Some(payload) = fields.next() else { return };
        let pairs = meta.split(':').filter_map(|pair| pair.split_once('='));
        let get = |key| pairs.clone().find_map(|(k, v)| (k == key).then_some(v));
        let id = get("i").unwrap_or("");
        if id.len() > 128
            || !id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_-+.".contains(&b))
        {
            return;
        }
        let kind = get("p").unwrap_or("title");
        let reply_id = if id.is_empty() { "0" } else { id };
        match kind {
            "?" => {
                replies.push(format!("\x1b]99;i={reply_id}:p=?;a=focus,report:c=1:o=always,unfocused,invisible:p=title,body,buttons,close,alive:u=0,1,2:w=1\x1b\\"));
                return;
            }
            "alive" => {
                let ids = self
                    .active
                    .iter()
                    .map(|n| n.id.as_str())
                    .filter(|id| !id.is_empty())
                    .collect::<Vec<_>>()
                    .join(",");
                replies.push(format!("\x1b]99;i={reply_id}:p=alive;{ids}\x1b\\"));
                return;
            }
            "close" => {
                if !id.is_empty() {
                    self.pending.retain(|(key, _)| key != id);
                    self.active.retain(|n| {
                        if n.id != id {
                            return true;
                        }
                        if n.close {
                            replies.push(close_report(id));
                        }
                        false
                    });
                }
                return;
            }
            "title" | "body" | "buttons" => {}
            _ => return,
        }
        let mut draft = self
            .pending
            .iter()
            .position(|(key, _)| key == id)
            .and_then(|i| self.pending.remove(i))
            .map(|(_, draft)| draft)
            .unwrap_or_default();
        for (key, value) in pairs.clone() {
            match key {
                "a" => {
                    for action in value.split(',') {
                        match action {
                            "focus" => draft.no_focus = false,
                            "-focus" => draft.no_focus = true,
                            "report" => draft.report = true,
                            "-report" => draft.report = false,
                            _ => {}
                        }
                    }
                }
                "o" => {
                    draft.occasion = match value {
                        "unfocused" => tags::NOTIFICATION_UNFOCUSED as u8,
                        "invisible" => tags::NOTIFICATION_INVISIBLE as u8,
                        _ => 0,
                    }
                }
                "u" => draft.urgency = value.parse().ok().filter(|&v| v <= 2),
                "c" => draft.close = value == "1",
                "w" => draft.timeout = value.parse().unwrap_or_default(),
                _ => {}
            }
        }
        let text = match kind {
            "body" => &mut draft.body,
            "buttons" => &mut draft.buttons,
            _ => &mut draft.title,
        };
        if get("e") == Some("1") {
            let Some(bytes) = base64(payload) else { return };
            text.extend_from_slice(&bytes);
        } else {
            text.extend_from_slice(payload);
        }
        if draft.title.len() + draft.body.len() + draft.buttons.len()
            > tags::MAX_NOTIFICATION_TEXT_BYTES as usize
        {
            return;
        }
        if get("d") == Some("0") {
            if self.pending.len() >= tags::MAX_NOTIFICATIONS as usize {
                self.pending.pop_front();
            }
            self.pending.push_back((id.to_owned(), draft));
        } else {
            self.publish(id, draft, replies);
        }
    }

    fn publish(&mut self, id: &str, draft: Draft, replies: &mut Vec<String>) {
        let (Some(mut title), Some(mut body), Some(buttons)) =
            (plain(draft.title), plain(draft.body), plain(draft.buttons))
        else {
            return;
        };
        if title.is_empty() {
            std::mem::swap(&mut title, &mut body);
        }
        let item = Notification {
            revision: self.next_revision.saturating_add(1),
            flags: draft.occasion
                | if draft.no_focus {
                    0
                } else {
                    tags::NOTIFICATION_FOCUS as u8
                },
            urgency: draft.urgency.unwrap_or(1),
            title,
            body,
            buttons: if buttons.is_empty() {
                Vec::new()
            } else {
                buttons.split('\u{2028}').map(str::to_owned).collect()
            },
        };
        if item.validate().is_err() {
            return;
        }
        self.next_revision = item.revision;
        if !id.is_empty() {
            self.active.retain(|n| n.id != id);
        }
        if self.active.len() >= tags::MAX_NOTIFICATIONS as usize
            && let Some(old) = self.active.pop_front()
            && old.close
        {
            replies.push(close_report(&old.id));
        }
        self.active.push_back(Active {
            id: id.to_owned(),
            item,
            report: draft.report,
            close: draft.close,
            expires: (draft.timeout > 0)
                .then(|| Instant::now() + Duration::from_millis(draft.timeout.into())),
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn progress_is_distinct_from_osc_9_messages() {
        let mut state = TerminalIndicators::default();
        let mut replies = Vec::new();
        for (fields, expected, percent) in [
            ("1;47", ProgressState::Normal, 47),
            ("4", ProgressState::Paused, 47),
            ("2;", ProgressState::Error, 47),
            ("1;999", ProgressState::Normal, 100),
            ("3", ProgressState::Indeterminate, 0),
        ] {
            state.osc(format!("9;4;{fields}").as_bytes(), &mut replies);
            assert_eq!(
                state.progress,
                Some(Progress {
                    state: expected,
                    percent
                })
            );
        }
        for bad in ["9;4;2;-1", "9;4;1;", "9;4;8;10", "9;4;1;2;x", "9;9;dir"] {
            state.osc(bad.as_bytes(), &mut replies);
        }
        assert_eq!(state.progress.unwrap().state, ProgressState::Indeterminate);
        state.osc(b"9;4;0;", &mut replies);
        assert!(state.progress.is_none());
        assert!(state.active.is_empty());
        state.osc(b"9;Build done", &mut replies);
        state.osc(b"777;notify;Tests;one;two", &mut replies);
        assert_eq!(state.active[0].item.title, "Build done");
        assert_eq!(state.active[1].item.body, "one;two");
        assert!(replies.is_empty());
    }

    #[test]
    fn badges_are_bounded_plain_text() {
        let mut state = TerminalIndicators::default();
        let mut replies = Vec::new();
        state.osc(b"1337;SetBadgeFormat=ZGV2", &mut replies);
        for bad in ["!", "Gw==", &STANDARD.encode(vec![b'x'; 257])] {
            state.osc(
                format!("1337;SetBadgeFormat={bad}").as_bytes(),
                &mut replies,
            );
            assert_eq!(state.badge, "dev");
        }
        state.osc(b"1337;SetBadgeFormat=", &mut replies);
        assert!(state.badge.is_empty());
    }

    #[test]
    fn kitty_buttons_are_bound_to_one_live_revision() {
        let mut state = TerminalIndicators::default();
        let mut replies = Vec::new();
        state.osc(b"99;i=build;old", &mut replies);
        state.osc(
            b"99;i=build:d=0:a=report,-focus:o=unfocused:c=1;Title",
            &mut replies,
        );
        state.osc(b"99;i=build:d=0:p=body:e=1;Ym9keQ==", &mut replies);
        assert_eq!(state.active[0].item.title, "old");
        state.osc(
            "99;i=build:p=buttons;Open\u{2028}Later".as_bytes(),
            &mut replies,
        );
        assert_eq!(state.active.len(), 1);
        let item = &state.active[0].item;
        assert_eq!(item.title, "Title");
        assert_eq!(item.body, "body");
        assert_eq!(item.buttons, ["Open", "Later"]);
        assert_eq!(item.flags, tags::NOTIFICATION_UNFOCUSED as u8);
        assert_eq!(state.act(1, 1), None);
        assert_eq!(state.act(2, 4), None);
        assert_eq!(
            state.act(2, 3).as_deref(),
            Some("\x1b]99;i=build;2\x1b\\\x1b]99;i=build:p=close;\x1b\\")
        );
        assert_eq!(state.act(2, 3), None);
        assert!(replies.is_empty());
    }

    #[test]
    fn kitty_expiry_queries_and_cancellation() {
        let mut state = TerminalIndicators::default();
        let mut replies = Vec::new();
        state.osc(b"99;i=b!d:a=report;bad id", &mut replies);
        state.osc(b"99;i=bad:e=1;!!!!", &mut replies);
        state.osc(b"99;i=test:c=1:w=200;job", &mut replies);
        state.osc(b"99;i=query:p=alive;", &mut replies);
        assert_eq!(replies.pop().unwrap(), "\x1b]99;i=query:p=alive;test\x1b\\");
        state.expire(Instant::now() + Duration::from_secs(1), |r| replies.push(r));
        assert_eq!(replies.pop().unwrap(), close_report("test"));
        state.osc(b"99;i=other;job", &mut replies);
        state.osc(b"99;i=other:p=close;", &mut replies);
        assert!(state.active.is_empty());
        for i in 0..10 {
            state.osc(format!("99;i={i};job").as_bytes(), &mut replies);
            state.osc(format!("99;i={i}:d=0;part").as_bytes(), &mut replies);
        }
        assert_eq!(state.active.len(), tags::MAX_NOTIFICATIONS as usize);
        assert_eq!(state.pending.len(), tags::MAX_NOTIFICATIONS as usize);
    }
}
