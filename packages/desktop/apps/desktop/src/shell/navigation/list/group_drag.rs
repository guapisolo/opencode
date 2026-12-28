//! Reordering custom sections and project groups by their headers in the Recent sidebar.
//!
//! Project groups start in alphabetical order and keep their places as sessions update; a dragged
//! order is Manual's Group by Project's (`tabs::sections` `group_order`, saved beside its folds),
//! so the groups list alike in both sorts. A project not in it yet goes after the dragged ones,
//! by name.
//!
//! Follows the pinned rows' drag (`pin_drag.rs`): a press on a header lifts its group,
//! header and rows together, after 4 pt (8 pt on touch). It follows the pointer among the groups,
//! the groups it passes step aside, and letting go writes the new order. Escape or a lost gesture
//! puts it back, and the click a drag ends with doesn't fold the group.

use std::cell::{Cell, RefCell};

use opencode_kernel::{KernelBuilder, Slot};
use rune::{Drag, El, Phase, Tx};
use rustc_hash::FxHashMap;

use super::super::view_model::{NO_PROJECT, SectionHeading};
use crate::App;
use crate::tabs::sections::sessions;
use crate::view::sidebar::row_motion::GLIDE;

const MOUSE_SLOP: f32 = 4.0;
const TOUCH_SLOP: f32 = 8.0;

pub(crate) static GROUP_DRAG: Slot<GroupDrag> = Slot::new();
pub(crate) static GROUP_LIVE: Slot<GroupLive> = Slot::new();

/// Where each group's block last laid out, by section id, read when a drag lifts (no redraw on
/// report).
#[derive(Default)]
pub(crate) struct GroupLive {
    rects: RefCell<FxHashMap<String, [f32; 4]>>,
    /// Whether `list::view` is currently band-culling sections. While set, offscreen groups omit
    /// `on_layout_tx` reports and previously visited ones would retain stale window-Y rects after
    /// scrolling, so `lift_groups` reads complete list-local spans from `list::group_spans`.
    banded: Cell<bool>,
}

/// Records whether `list::view` is band-culling sections, clearing cached window-Y rects when
/// entering banded mode so stale scrolled-off coordinates cannot leak into a later unbanded lift.
pub(super) fn set_banded(s: &App, banded: bool) {
    let live = s.kernel.slots.untracked(&GROUP_LIVE);
    let was_banded = live.banded.replace(banded);
    if banded && !was_banded {
        live.rects.borrow_mut().clear();
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) enum GroupDrag {
    #[default]
    Idle,
    /// Group `id`'s header is down and the pointer hasn't gone past the slop.
    Pressed { id: String, touch: bool },
    /// Group `id` follows the pointer: it started at `from` of `ids` (top and height of each in
    /// `slots`), is over slot `to`, `dy` from where it started.
    Lifted { id: String, ids: Vec<String>, slots: Vec<[f32; 2]>, from: usize, to: usize, dy: f32 },
    /// Let go after a drag: the press the release sends to group `id`'s header doesn't fold it.
    /// Cleared by that press, or by `poll` on the next tick when no press arrives.
    Dropped { id: String },
}

pub(crate) enum Event<'a> {
    Down { id: &'a str, touch: bool },
    /// The pointer, `dx`/`dy` from the press; `groups` is the list's groups now, each with its
    /// block's top and height.
    Move { dx: f32, dy: f32, groups: &'a [(String, [f32; 2])] },
    /// The pointer let go, or the gesture was taken away (`cancelled`, Escape included).
    Up { cancelled: bool },
    /// Group `id`'s header press.
    Press { id: &'a str },
    /// `poll` clears an unconsumed drop on the next tick.
    Flush,
}

#[derive(Debug, PartialEq)]
pub(crate) enum Effect {
    None,
    Redraw,
    Reorder { ids: Vec<String>, from: usize, to: usize },
    /// Drop the press: it ends a drag.
    Swallow,
}

impl GroupDrag {
    pub fn lifted(&self, id: &str) -> bool {
        matches!(self, Self::Lifted { id: lifted, .. } if lifted == id)
    }

    /// How far group `id` sits from its place: the lifted group where the pointer has it, and a
    /// group between its place and the slot it's over one block toward its place.
    pub fn offset(&self, id: &str) -> f32 {
        let Self::Lifted { id: lifted, ids, slots, from, to, dy } = self else { return 0.0 };
        if id == lifted {
            return *dy;
        }
        let Some(i) = ids.iter().position(|g| g == id) else { return 0.0 };
        // The adjacent edges include the gap measured when the drag began.
        if *from < i && i <= *to {
            slots[*from][0] - slots[*from + 1][0]
        } else if *to <= i && i < *from {
            let bottom = |i: usize| slots[i][0] + slots[i][1];
            bottom(*from) - bottom(*from - 1)
        } else {
            0.0
        }
    }

    pub fn step(&mut self, event: Event<'_>) -> Effect {
        match (std::mem::take(self), event) {
            (_, Event::Down { id, touch }) => {
                *self = Self::Pressed { id: id.to_owned(), touch };
                Effect::None
            }
            (Self::Pressed { id, touch }, Event::Move { dx, dy, groups }) => {
                let from = groups.iter().position(|(g, _)| *g == id);
                let slop = if touch { TOUCH_SLOP } else { MOUSE_SLOP };
                let Some(from) = from.filter(|_| groups.len() > 1 && dx.is_finite() && dy.is_finite() && dx.hypot(dy) >= slop) else {
                    *self = Self::Pressed { id, touch };
                    return Effect::None;
                };
                let (ids, slots) = groups.iter().cloned().unzip();
                *self = Self::Lifted { id, ids, slots, from, to: from, dy: 0.0 };
                self.step(Event::Move { dx, dy, groups })
            }
            (Self::Lifted { id, ids, slots, from, .. }, Event::Move { dy, .. }) => {
                let (first, last, own) = (slots[0], slots[slots.len() - 1], slots[from]);
                let min_dy = first[0] - own[0];
                let max_dy = ((last[0] + last[1]) - (own[0] + own[1])).max(min_dy);
                let dy = if dy.is_finite() && min_dy.is_finite() && max_dy.is_finite() { dy.clamp(min_dy, max_dy) } else { 0.0 };
                // A group passes another once its leading edge crosses the other's middle, as
                // Manual's sections do (`tabs::sections::drag::section_slot`); groups differ in height.
                let mid = |s: &[f32; 2]| s[0] + s[1] / 2.0;
                let to = if dy < 0.0 {
                    let top = own[0] + dy;
                    from - slots[..from].iter().filter(|s| top < mid(s)).count()
                } else {
                    let bottom = own[0] + own[1] + dy;
                    from + slots[from + 1..].iter().filter(|s| bottom > mid(s)).count()
                };
                *self = Self::Lifted { id, ids, slots, from, to, dy };
                Effect::Redraw
            }
            (Self::Lifted { id, ids, from, to, .. }, Event::Up { cancelled }) => {
                if cancelled {
                    *self = Self::Idle;
                    return Effect::Redraw;
                }
                *self = Self::Dropped { id };
                if from == to {
                    return Effect::Redraw;
                }
                Effect::Reorder { ids, from, to }
            }
            (Self::Pressed { .. }, Event::Up { .. }) => Effect::None,
            (Self::Dropped { id }, Event::Press { id: pressed }) => {
                if id == pressed { Effect::Swallow } else { Effect::None }
            }
            (Self::Dropped { .. }, Event::Flush) => Effect::None,
            (state, _) => {
                *self = state;
                Effect::None
            }
        }
    }
}

pub(crate) fn register(builder: &mut KernelBuilder<App>) {
    builder.register_slot(&GROUP_DRAG);
    builder.register_slot(&GROUP_LIVE);
}

/// The two adjacent runs in Group by Project have independent orders.
pub(super) fn peer(id: &str, heading: Option<&SectionHeading>) -> bool {
    match heading {
        Some(SectionHeading::User { .. }) => sessions::from_list_id(id).is_some(),
        Some(SectionHeading::Project { .. }) => sessions::from_list_id(id).is_none(),
        _ => false,
    }
}

fn write_order(s: &mut App, mut ids: Vec<String>, from: usize, to: usize) {
    use crate::tabs::sections::model::GROUP;
    if let Some(id) = sessions::from_list_id(&ids[from]) {
        sessions::reorder(s, id, to);
        return;
    }
    let moved = ids.remove(from);
    ids.insert(to, moved);
    let order: Vec<String> = ids.into_iter().map(|id| if id == NO_PROJECT { GROUP.to_owned() } else { id }).collect();
    crate::tabs::sections::order_groups(s, &order);
}

/// Records group `id`'s laid-out block for the next lift.
fn note_rect(s: &App, id: &str, rect: [f32; 4]) {
    if !rect.iter().all(|v| v.is_finite()) || matches!(s.kernel.slots.untracked(&GROUP_DRAG), GroupDrag::Lifted { .. }) {
        return;
    }
    let live = s.kernel.slots.untracked(&GROUP_LIVE);
    if live.banded.get() {
        return;
    }
    let mut rects = live.rects.borrow_mut();
    if rects.get(id) != Some(&rect) {
        rects.insert(id.to_owned(), rect);
    }
}

/// Swallows the press that ends a drag on group `id`'s header.
pub(crate) fn take_press(s: &mut App, id: &str) -> bool {
    if s.kernel.slots.untracked(&GROUP_DRAG) == &GroupDrag::Idle {
        return false;
    }
    s.kernel.slots.get_mut(&GROUP_DRAG).step(Event::Press { id }) == Effect::Swallow
}

/// Clears `Dropped` on the next tick when no trailing press consumed it, so keyboard activation
/// isn't swallowed.
pub(crate) fn poll(s: &mut App) -> bool {
    if !matches!(s.kernel.slots.untracked(&GROUP_DRAG), GroupDrag::Dropped { .. }) {
        return false;
    }
    s.kernel.slots.get_mut(&GROUP_DRAG).step(Event::Flush);
    true
}

/// A group header's `on_drag`.
pub(crate) fn on_drag(s: &mut App, id: &str, d: &mut Drag, tx: &mut Tx) {
    if tx.button() != rune::PointerButton::Primary {
        return;
    }
    let effect = match d.phase {
        Phase::Down => {
            let mods = tx.mods();
            if mods.cmd || mods.shift {
                *s.kernel.slots.get_mut(&GROUP_DRAG) = GroupDrag::Idle;
                return;
            }
            let touch = session_view::style::touch_controls();
            s.kernel.slots.get_mut(&GROUP_DRAG).step(Event::Down { id, touch })
        }
        Phase::Move => {
            if matches!(s.kernel.slots.untracked(&GROUP_DRAG), GroupDrag::Idle | GroupDrag::Dropped { .. }) {
                return;
            }
            let groups = lift_groups(s, id);
            s.kernel.slots.get_mut(&GROUP_DRAG).step(Event::Move { dx: d.dx, dy: d.dy, groups: &groups })
        }
        Phase::Up => s.kernel.slots.get_mut(&GROUP_DRAG).step(Event::Up { cancelled: d.cancelled() }),
    };
    match effect {
        Effect::Redraw => tx.animated(),
        Effect::Reorder { ids, from, to } => {
            tx.animated();
            write_order(s, ids, from, to);
        }
        Effect::None | Effect::Swallow => {}
    }
    if matches!(s.kernel.slots.untracked(&GROUP_DRAG), GroupDrag::Dropped { .. }) {
        // Wake the next poll tick to flush `Dropped` after any same-frame trailing press had its
        // chance to swallow it.
        tx.wake_after(std::time::Duration::ZERO);
    }
}

/// The groups with their blocks' tops and heights, from their last layout when every group is
/// mounted and measured, or complete list-local spans from `list::group_spans` while
/// band-culling (or if any group has not yet reported a layout rect) so culled groups are never
/// omitted from the saved drag order. While lifted the slots the lift took are used instead, so
/// this only reads layout before the lift.
fn lift_groups(s: &App, id: &str) -> Vec<(String, [f32; 2])> {
    if matches!(s.kernel.slots.untracked(&GROUP_DRAG), GroupDrag::Lifted { .. }) {
        return Vec::new();
    }
    if s.kernel.slots.untracked(&GROUP_LIVE).banded.get() {
        return super::group_spans(s, id);
    }
    let (_, view) = super::super::cached_view(s);
    let out: Option<Vec<(String, [f32; 2])>> = {
        let live = s.kernel.slots.untracked(&GROUP_LIVE);
        let mut rects = live.rects.borrow_mut();
        rects.retain(|key, _| view.sections.iter().any(|sec| &sec.id == key));
        view.sections.iter()
            .filter(|sec| peer(id, sec.heading.as_ref()))
            .map(|sec| rects.get(&sec.id).map(|r| (sec.id.clone(), [r[1], r[3]])))
            .collect()
    };
    out.unwrap_or_else(|| super::group_spans(s, id))
}

/// Group `id`'s block: reports where it lays out, follows the pointer above the other groups
/// while lifted, and steps aside as another passes it.
pub(crate) fn block(block: El, id: &str, drag: &GroupDrag) -> El {
    let rect_id = id.to_owned();
    let block = block
        .on_layout_tx(move |s: &mut App, rect: [f32; 4], tx: &mut Tx| {
            tx.live_only();
            note_rect(s, &rect_id, rect);
        })
        .offset(0.0, drag.offset(id));
    if drag.lifted(id) {
        block.raise().offset_motion(rune::Anim::INSTANT)
    } else {
        block.offset_motion(GLIDE)
    }
}
