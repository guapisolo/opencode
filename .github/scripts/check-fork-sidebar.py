"""Run from packages/desktop with the previous and candidate macOS app paths."""

import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import time
from contextlib import closing
from pathlib import Path

PIN = "ses_fx0003aaaaaaaaaaaaaaaaaa"
OTHER = "ses_fx0006aaaaaaaaaaaaaaaaaa"
SESSION = "ses_fx0010aaaaaaaaaaaaaaaaaa"


def require(condition, message):
    if not condition:
        raise SystemExit(f"[accept] {message}")


def run(app, home, events, *, live=False):
    home.mkdir(exist_ok=True, mode=0o700)
    env = {
        "HOME": str(home),
        "CFFIXED_USER_HOME": str(home),
        "RUNE_DIRS_ROOT": str(home / "rune"),
        "XDG_CONFIG_HOME": str(home / "config"),
        "XDG_CACHE_HOME": str(home / "cache"),
        "XDG_DATA_HOME": str(home / "data"),
        "XDG_STATE_HOME": str(home / "state"),
        "TMPDIR": str(home) + "/",
        "PATH": "/usr/bin:/bin:/usr/sbin:/sbin",
        "LANG": "en_US.UTF-8",
        "OPENCODE_DISABLE_AUTOUPDATE": "1",
    }
    if live:
        mode = ["--live", "--no-local-server", "--read-only", "--harness-writes"]
    else:
        mode = ["--fixture", "apps/desktop/assets/fixture.json", "--scene", "sidebar-recent-pinned"]
    script, tree = home / "input.json", home / "tree.json"
    tree.unlink(missing_ok=True)
    script.write_text(json.dumps({"events": events}))
    end = max((e["t"] + e.get("dur", 0) for e in events), default=0) + 1.2
    # A tree-only capture runs the native layout and input loop without a GPU on hosted macOS.
    args = [
        app / "Contents/MacOS/OpenCode",
        *mode,
        "--size",
        "1240x940",
        "--scale",
        "1",
        "--script",
        script,
        "--at",
        str(end),
        "--tree",
        tree,
    ]
    result = subprocess.run(args, check=False, env=env, stdin=subprocess.DEVNULL, capture_output=True, timeout=30)
    if result.returncode:
        raise SystemExit(
            f"[accept] Desktop exited {result.returncode}: {result.stderr[-600:].decode(errors='replace')}"
        )
    nodes = [
        e
        for e in json.loads(tree.read_bytes())["elements"]
        if e.get("key") and e["rect"][0] < 245 and e["rect"][2] > 0
    ]
    require(any(e["key"] == "navigation-view" for e in nodes), "Recent sidebar missing")
    return nodes


def y(node):
    return round(node["rect"][1] + node["rect"][3] / 2)


def headers(nodes):
    return sorted((e for e in nodes if e["key"].startswith("nav-sec-hdr-section:")), key=y)


def drag(t, start, end):
    return {"t": t, "type": "drag", "x": 78, "y": start, "dy": end - start, "dur": 0.6}


def migrate(old, new, home, enabled):
    # Only the previous app imports this file. The candidate gets its real SQLite output.
    data = home / "rune/data/rune-opencode"
    data.mkdir(parents=True)
    sections = [
        {"id": "work", "name": "Work", "collapsed": False, "tabs": [SESSION]},
        {"id": "wait", "name": "Wait", "collapsed": True, "tabs": [PIN]},
        {"id": "later", "name": "Later", "collapsed": False, "tabs": []},
    ]
    nav = {
        "mode": "sessions",
        "sidebarSort": "recent",
        "groupBy": "none",
        "showTime": False,
        "sectionGap": 14,
        "rowGap": 5,
    }
    seed = data / "opencode.global.dat"
    seed.write_text(
        json.dumps(
            {
                "rune.settings": {"sidebarSections": enabled},
                "settings.v3": {"navigation": nav},
                "sidebar.sections": {"v": 2, "sections": sections},
            }
        )
    )
    # Saving an unrelated preference used to discard fork-only settings.
    save = [
        {"t": 0.45, "type": "tap", "key": "navigation-view"},
        {"t": 0.85, "type": "tap", "key": "popup-item-navv:row"},
        {"t": 1.3, "type": "tap", "key": "popup-item-navv:toggle:time"},
        {"t": 1.85, "type": "key", "name": "Escape"},
        {"t": 2.1, "type": "key", "name": "Escape"},
    ]

    def persisted(expected, show_time):
        db = data / "opencode.sqlite"
        with closing(sqlite3.connect(db.as_uri() + "?mode=ro", uri=True)) as conn:
            settings = {
                k: json.loads(v)
                for k, v in conn.execute(
                    "SELECT key, value FROM state WHERE name='opencode.global.dat' "
                    "AND key IN ('rune.settings','settings.v3','sidebar.sections')"
                )
            }
        require(
            settings["rune.settings"].get("sidebarSections") is enabled, "sidebarSections was dropped or flipped"
        )
        require(settings["sidebar.sections"]["sections"] == expected, "order, membership or folds changed")
        saved = settings["settings.v3"]["navigation"]
        require(
            all(saved.get(k) == v for k, v in dict(nav, showTime=show_time).items()),
            "Recent navigation or custom spacing did not persist",
        )

    def check(phase, events, expected, show_time):
        print(f"[accept] sidebarSections={enabled}: {phase}", flush=True)
        nodes = run(new, home, events, live=True)
        persisted(expected, show_time)
        controls = {n["key"] for n in nodes if n["key"].startswith("nav-section-new-")}
        require(
            controls == ({"nav-section-new-" + s["id"] for s in expected} if enabled else set()),
            "rendered section controls disagree with saved setting",
        )
        rows = headers(nodes)
        if enabled:
            require(
                [(n["key"], n["expanded"]) for n in rows]
                == [("nav-sec-hdr-section:" + s["id"], not s["collapsed"]) for s in expected],
                "rendered section order or folds changed",
            )
        return rows

    print(f"[accept] sidebarSections={enabled}: previous import", flush=True)
    run(old, home, [], live=True)
    persisted(sections, False)
    seed.unlink(missing_ok=True)
    rows = check("upgrade", [], sections, False)
    if enabled:
        save.append(drag(2.85, y(rows[0]), y(rows[-1])))
        sections = sections[1:] + sections[:1]
    check("save", save, sections, True)
    check("restart", [], sections, True)


def gestures(app, root):
    def scene(name, events):
        print(f"[accept] {name}", flush=True)
        return run(app, root / name, events)

    pin, other, session = PIN, OTHER, SESSION
    names = ["Work", "Wait", "Later"]

    def pins(nodes, expected):
        actual = sorted((e for e in nodes if e["key"].startswith("pin-sidecar\0")), key=y)
        require([e["key"].split("\0")[1] for e in actual] == expected, "incorrect pin order or count")
        return [y(n) for n in actual]

    def member(nodes, uid, group):
        rows = [n for n in nodes if n["key"] in ("nav-row-" + uid, "pin-sidecar\0" + uid)]
        target = (
            "status:idle"
            if group == "Recent"
            else next(n["key"][len("nav-sec-hdr-") :] for n in headers(nodes) if n["label"] == group)
        )
        require(
            len(rows) == 1 and f"/sec-block-{target}/" in rows[0]["path"],
            f"{uid} not shown exactly once in {group}",
        )
        return y(rows[0])

    def groups(nodes, expected):
        rows = headers(nodes)
        require([e["label"] for e in rows] == expected, f"expected section order {expected}")
        return [y(n) for n in rows]

    default = scene("default", [])
    first, second = pins(default, [pin, other])
    idle = member(default, session, "Recent")
    auto = scene("unpin-without-sections", [drag(0.4, first, idle)])
    pins(auto, [other])
    member(auto, pin, "Recent")
    pins(scene("pin-sort", [drag(0.4, first, second + 7)]), [other, pin])
    pins(scene("pin-outside", [dict(drag(0.4, first, idle), dx=445)]), [pin, other])

    setup = [
        {"t": 0.25, "type": "key", "name": ",", "cmd": True},
        {"t": 0.8, "type": "tap", "key": "settings-search-input"},
        {"t": 1.1, "type": "type", "text": "Sidebar sections", "every": 0.02},
        {"t": 1.95, "type": "tap", "key": "settings-result-0"},
        {"t": 3.1, "type": "tap", "key": "sidebar-sections-switch"},
        {"t": 3.9, "type": "tap", "key": "settings-back"},
    ]
    for i, name in enumerate(names):
        t = 5 + i * 2.3
        setup.extend(
            [
                {"t": t + 0.25, "type": "tap", "key": "navigation-view"},
                {"t": t + 0.65, "type": "tap", "key": "popup-item-navv:actions"},
                {"t": t + 1, "type": "tap", "key": "popup-item-navv:newSection"},
                {"t": t + 1.45, "type": "type", "text": name, "every": 0.035},
                {"t": t + 1.9, "type": "key", "name": "Enter"},
            ]
        )
    empty = scene("create", setup)
    work = groups(empty, names)[0]
    pins(empty, [pin, other])
    recent = member(empty, session, "Recent")
    back = scene("unpin-to-recent", setup + [drag(12.3, first, recent)])
    pins(back, [other])
    member(back, pin, "Recent")
    cancel = scene("pin-cancel", setup + [drag(12.3, first, work), {"t": 12.84, "type": "key", "name": "Escape"}])
    pins(cancel, [pin, other])
    folded = scene(
        "pin-to-folded",
        setup
        + [
            {"t": 12.2, "type": "tap", "x": 78, "y": work},
            drag(13, first, work),
            {"t": 14.5, "type": "tap", "x": 78, "y": work - (second - first)},
        ],
    )
    pins(folded, [other])
    member(folded, pin, "Work")

    into = setup + [drag(12.3, recent, work + 20)]
    one = scene("session-into", into)
    member(one, session, "Work")
    filled = into + [drag(13.8, first, groups(one, names)[1] + 15)]
    two = scene("pin-into", filled)
    pins(two, [other])
    work, wait, later = groups(two, names)
    child = member(two, session, "Work")
    peer = member(two, pin, "Wait")
    repin = filled + [
        {"t": 15.3, "type": "tap", "x": 78, "y": peer, "button": "secondary"},
        {"t": 15.8, "type": "tap", "key": "popup-item-pin"},
    ]
    again = scene("pin-from-section", repin)
    pinned = pins(again, [other, pin])[1]
    clear = scene("unpin-clears-membership", repin + [drag(16.6, pinned, recent)])
    pins(clear, [other])
    groups(clear, names)
    member(clear, pin, "Recent")
    moved = scene("session-between", filled + [drag(15.3, child, wait)])
    groups(moved, names)
    member(moved, session, "Wait")
    member(moved, pin, "Wait")
    recent_top = y(next(n for n in two if n["key"] == "nav-sec-hdr-status:idle"))
    out = scene("session-out", filled + [drag(15.3, child, recent_top)])
    groups(out, names)
    member(out, session, "Recent")

    target = wait + 12
    held = filled + [
        {"t": 15.3, "type": "down", "x": 78, "y": work},
        {"t": 15.5, "type": "move", "x": 78, "y": work + 20},
        {"t": 15.8, "type": "move", "x": 78, "y": target},
    ]
    for label, events, expected, top in [
        ("section-held", held, ["Wait", "Work", "Later"], target),
        ("section-drop", filled + [drag(15.3, work, target)], ["Wait", "Work", "Later"], wait),
        (
            "section-escape",
            held + [{"t": 16, "type": "key", "name": "Escape"}, {"t": 16.2, "type": "up", "x": 78, "y": target}],
            names,
            work,
        ),
    ]:
        nodes = scene(label, events)
        positions = dict(zip(expected, groups(nodes, expected)))
        other_top = wait if expected == names else work
        require(
            abs(positions["Work"] - top) <= 2
            and abs(positions["Wait"] - other_top) <= 2
            and abs(positions["Later"] - later) <= 2,
            "wrong section preview or landing",
        )
        require(
            abs(member(nodes, session, "Work") - top - (child - work)) <= 2
            and abs(member(nodes, pin, "Wait") - other_top - (peer - wait)) <= 2,
            "session did not move with its section",
        )


if __name__ == "__main__":
    os.umask(0o077)
    started = time.monotonic()
    old, new = map(Path, sys.argv[1:])
    for app in (old, new):
        subprocess.run(["codesign", "--verify", "--deep", "--strict", app], check=True, timeout=30)
    with tempfile.TemporaryDirectory(prefix="opencode-sidebar-") as directory:
        root = Path(directory)
        for enabled in (True, False):
            migrate(old, new, root / str(enabled), enabled)
        gestures(new, root)
    print(f"[accept] PASS: migration, session and section drag ({time.monotonic() - started:.1f}s)")
