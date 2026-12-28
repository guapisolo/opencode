//! Settings > Preferences > Navigation: Tabs or Sidebar and spacing shared by both sidebar sorts.

use opencode_i18n::t;
use opencode_runtime::sections::model::SidebarSpacing;
use opencode_ui::palette::Pal;
use opencode_ui::popup::PopupHost;
use rune::{El, Tx};

use crate::host::SettingsHost;
use crate::mode_card::{Sketch, card, group};
use crate::new_navigation::{MAX_ROW_GAP, MAX_SECTION_GAP, NavMode, SidebarSort};
use crate::preferences::PreferenceRow;
use crate::{change_settings, setting, setting_at};

fn pick_mode(host: &mut dyn SettingsHost, mode: NavMode, tx: &mut Tx) {
    change_settings(host, |x| x.new_navigation.mode = mode);
    host.sync_tab_layout(tx);
}

pub(crate) const PREFERENCES: &[PreferenceRow] = &[];

/// Navigation rows at the top of Settings > Preferences.
pub(crate) fn rows<H: SettingsHost + PopupHost + 'static>(s: &H, p: &Pal) -> Vec<(&'static str, El)> {
    let nav = &s.settings().new_navigation;
    let cards = NavMode::ALL.into_iter().fold(
        group("new-navigation-mode", t!("navigation.setting.mode.title")),
        |r, mode| {
            let (key, sketch) = match mode {
                NavMode::Tabs => ("new-nav-mode-tabs", Sketch::Top),
                NavMode::Sessions if nav.sidebar_sort == SidebarSort::Manual => ("new-nav-mode-sessions", Sketch::Side),
                NavMode::Sessions => ("new-nav-mode-sessions", Sketch::List),
            };
            r.child(
                card(p, key, mode.label(), sketch, mode == nav.mode)
                    .on_press(move |s: &mut H, tx: &mut Tx| pick_mode(s, mode, tx)),
            )
        },
    );
    let mut rows = vec![(
        "settings-navigation-mode",
        setting_at(
            p,
            "settings-navigation-mode",
            t!("navigation.setting.mode.title"),
            t!("navigation.setting.mode.description"),
            cards,
            false,
        ),
    )];
    let defaults = SidebarSpacing::default();
    let mut gap_row = |key: &'static str, title: &str, current: u8, default: u8, max: u8, set: fn(&mut SidebarSpacing, u8)| {
        let options = (0..=max).map(|n| {
            let label = if n == default { format!("{n} pt ({})", t!("common.default")) } else { format!("{n} pt") };
            (n.to_string(), label)
        }).collect();
        let control = super::select_cb(s, p, key, title, options, &current.to_string(), move |host, id, _| {
            if let Ok(value) = id.parse() {
                change_settings(host, |x| set(&mut x.new_navigation.spacing, value));
            }
        });
        rows.push((key, setting(p, key, title, "", control)));
    };
    gap_row("sidebar-section-gap", t!("rune.navigation.spacing.section"), nav.spacing.section, defaults.section, MAX_SECTION_GAP, |g, n| g.section = n);
    gap_row("sidebar-row-gap", t!("rune.navigation.spacing.row"), nav.spacing.row, defaults.row, MAX_ROW_GAP, |g, n| g.row = n);
    rows
}
