//! Sections from the Recent sidebar, which lists every session, open as a tab or not: a session
//! goes into a section, a new one or out of its own by its uid (`tabs::session_uid`, its tab's).

use opencode_i18n::t;
use rune::Tx;

use super::{Section, naming, naming_step, state, update};
use crate::App;
use crate::tabs::pins::PinRef;

pub(crate) enum Dragged {
    Session(String),
    Pinned(PinRef),
}

pub(crate) fn drag_enabled(s: &App) -> bool {
    s.settings.sidebar_sections() && super::in_recent(s) && !state(s).doc.sections.is_empty()
}

/// Session `uid` to the end of section `id`.
pub fn add(s: &mut App, uid: &str, id: &str) {
    let doc = &state(s).doc;
    if doc.get(id).is_none() || doc.section_of(uid).is_some_and(|x| x.id == id) {
        return;
    }
    let uid = uid.to_owned();
    update(s, |d| {
        d.pull(std::slice::from_ref(&uid));
        if let Some(sec) = d.get_mut(id) {
            sec.members.push(uid);
        }
    });
}

/// Start with an optional session. Cancelling an empty creation discards the placeholder.
pub fn create(s: &mut App, uid: Option<&str>, tx: &mut Tx) {
    naming_step(s, naming::Event::Commit, tx);
    let id = crate::windows::store::new_id();
    let name = state(s).doc.unique_name(t!("rune.sections.new"), &id);
    let section = Section { id: id.clone(), name: name.clone(), collapsed: false, members: uid.into_iter().map(str::to_owned).collect() };
    update(s, |d| {
        d.pull(&section.members);
        d.sections.push(section);
    });
    let before = if uid.is_some() { name.as_str() } else { "" };
    naming_step(s, naming::Event::Start { section: &id, text: "", before, created: true }, tx);
    tx.scroll_into_view_in(crate::shell::navigation::list::SCROLL_KEY, format!("nav-sec-hdr-{}", list_id(&id)));
}

/// Session `uid` out of its section.
pub fn remove(s: &mut App, uid: &str) {
    if state(s).doc.section_of(uid).is_some() {
        let gone = [uid.to_owned()];
        update(s, |d| d.pull(&gone));
    }
}

pub(crate) fn assign_draft(s: &mut App, section: &str) {
    if let crate::Route::Draft(uid) = (*s.route).clone() {
        add(s, &uid, section);
    }
}

pub(crate) fn replace(s: &mut App, from: &str, to: String) {
    if state(s).doc.section_of(from).is_none() { return; }
    update(s, |doc| {
        doc.pull(std::slice::from_ref(&to));
        if let Some(member) = doc.sections.iter_mut().flat_map(|sec| &mut sec.members).find(|m| *m == from) {
            *member = to;
        }
    });
}

pub(crate) fn reorder(s: &mut App, id: &str, to: usize) {
    let sections = &state(s).doc.sections;
    let Some(from) = sections.iter().position(|sec| sec.id == id) else { return };
    if from == to || to >= sections.len() { return; }
    update(s, |doc| {
        let section = doc.sections.remove(from);
        doc.sections.insert(to, section);
    });
}

const PREFIX: &str = "section:";

/// Section `id`'s own id among the Recent sidebar's sections.
pub fn list_id(id: &str) -> String {
    format!("{PREFIX}{id}")
}

pub(crate) fn from_list_id(id: &str) -> Option<&str> {
    id.strip_prefix(PREFIX)
}
