# OpenCode fork requirements

The tip of [the fork's `dev` branch](https://github.com/guapisolo/opencode/tree/dev) determines which commits to replay. This document at that same commit defines the behavior the replay must preserve. A merged pull request can extend `dev` beyond the last named feature branch.

Update the relevant requirement and its source when a feature changes. Keep existing IDs stable. Give new behavior a new `## F<number> <title>` section. Record the reason for superseding a requirement and refresh code references when implementations move. Report undocumented changes with the relevant PR, behavior and missing evidence. Never weaken a requirement to match a candidate.

## How to review a replay

Read the requirements from the frozen fork tip before replay. After build and verification, compare the original behavior, upstream changes and final candidate for every ID. Trace the implementation, callers and tests. An equivalent upstream implementation can satisfy a requirement. Report source evidence, runtime checks and installation status separately.

| Verdict | Evidence |
| --- | --- |
| `PASS` | Cite the path and symbol that implement the behavior and explain how the caller reaches it. |
| `WARN` | Identify missing evidence or a known runtime limitation. |
| `FAIL` | Show which requirement is broken and where. |

Record `regression` separately. Set it only when the frozen fork provided the behavior and the candidate lost or broke it. Cite both versions. Keep existing gaps visible with their original verdict. Stop publication on an incomplete review, an invalid result or a confirmed regression. Build, verification and privacy checks remain mandatory.

For F06–F08, run [the sidebar checks](../.github/scripts/check-fork-sidebar.py) on macOS before publishing a replay. The previous app imports synthetic profiles with `sidebarSections` both on and off. The candidate must preserve the saved choice, spacing, section order, folds and membership across upgrade, an unrelated preference change and restart. Exercise session and section drags separately. The [fork workflow](../.github/workflows/fork-sidebar.yml) repeats these checks on pull requests and pushes to `dev`, using the previous `dev` revision as the migration source even after a force push.

## F01 Cursor integration and model discovery

[PR #1](https://github.com/guapisolo/opencode/pull/1). Local OpenCode supports Cursor with a stored key or a supported environment variable. Without a key, it can use an authenticated `cursor-agent`. Remote environments must not start local processes. Load the SDK on demand. Discover models dynamically, preserve reasoning, extended-context and fast variants, and pass the user's selection to the request.

Check `packages/core/src/plugin/provider.ts`, `packages/core/src/plugin/provider/cursor/{index,catalog,sdk}.ts` and `packages/core/test/plugin/provider-cursor.test.ts`. Seeing only the built-in `auto` and `composer-2.5` entries proves fallback availability. Report `WARN` if discovery stays there after connectivity returns. Only a completed model request establishes chat availability.

## F02 Cursor tool continuation and usage

[PR #1](https://github.com/guapisolo/opencode/pull/1). Associate synthetic attachments such as images and PDFs with their original tool calls and resume the waiting SDK request without restarting or looping. Parallel tool calls can reach the bridge in several batches. Run each call once and return its real result to the same request. A genuine new prompt can interrupt it. Release resources when a session is deleted or the plugin unloads. Account for usage per model call without counting cumulative totals repeatedly across steps.

When a request starts a new Cursor agent, including one that writes a compaction summary, or continues one after an interrupted run, send the full text and the images of every message the agent has not seen. Never shorten it. Keep each tool call's name, arguments and ID with its result. Label roles so that assistant text and tool output never read as the user's prompt.

Continue an agent, also with another Cursor model, only while it holds the start of OpenCode's current history. Compaction, undo and turns on another provider can change that history without changing its length, and Cursor can replace an agent's history with its own summary. Start a new agent in those cases. Also start one when two runs in a row are interrupted, because every catch-up repeats messages the agent already has and fills its context.

Cursor hides a tool result from the model once its text passes 40,000 UTF-8 bytes and shows only a file path. OpenCode allows 50 KiB. Send the start and end of such a result to the running agent, with a note that names the file holding the full text. OpenCode's own history keeps the whole result.

Check attachment matching, cancellation, usage events, `renderMessages`, `hashHistory`, `fitToolResult` and `canContinue` in `packages/core/src/plugin/provider/cursor/{protocol,runtime}.ts` and the media, multi-step, tool batch, tool result size, agent reuse and history cases in `packages/core/test/plugin/provider-cursor.test.ts`. The cut itself is `truncate` in `packages/core/src/tool-output.ts`.

## F03 Independent projects under container directories

[PR #2](https://github.com/guapisolo/opencode/pull/2). The optional global `project_containers` setting supports live updates, `~`, canonical paths and nested containers. Each direct child of the nearest container owns its descendants without repository markers. Nested Git and Mercurial repositories remain independent. A container root cannot be its own child, but it can be a direct child of an outer container. Preserve default behavior when unset. Parent repository discovery, external file permissions and VCS initialization must respect the child boundary.

Compare sibling projects, a nested repository and an ordinary directory. Check config normalization, `packages/core/src/{project,file-access,vcs}.ts` and `packages/core/test/{project,location,file-access,vcs}.test.ts`, including the nested root in `Project.containers`.

## F04 One-way project isolation

[PR #3](https://github.com/guapisolo/opencode/pull/3). Public callers may search and read only public sessions. An isolated project can access public sessions and its own sessions, never those of another isolated project. Preserve this boundary across shared project IDs, subdirectories and linked worktrees. Respect `isolated_projects` and active `# NDA` markers. Ignore fenced examples, distinguish lifted restrictions from active ones and handle unreadable or malformed markers conservatively.

Check `packages/core/src/project/isolation.ts`, `packages/core/src/session/search.ts`, `packages/core/src/tool/plugin/session-search.ts` and `packages/core/test/session-search-isolation.test.ts`. Apply access filtering before ranking cutoffs and pagination. Denied reads must reveal no metadata. Use synthetic fixtures only.

## F05 User prompt hooks

[PR #3](https://github.com/guapisolo/opencode/pull/3). Run local `hooks.user_prompt_submit` commands in the request directory. Supply `UserPromptSubmit` JSON on stdin with `cwd`, `session_id`, `prompt` and `hook_event_name`. Accept both `hookSpecificOutput.additionalContext` and top-level `additionalContext`. Preserve the context across context assembly, compaction and generation. A timeout, nonzero exit or unusable output must leave normal input usable.

Check `packages/core/src/plugin/{internal,prompt-hooks}.ts`, `packages/schema/src/config/hooks.ts` and `packages/core/test/plugin/prompt-hooks.test.ts`. Use fixture commands instead of the user's configured hooks.

## F06 Persistent sections in Recent

[PR #4](https://github.com/guapisolo/opencode/pull/4) and [PR #5](https://github.com/guapisolo/opencode/pull/5). With `sidebarSections` enabled, Recent offers **List options → Actions → New section**. Users can name and reorder sections, move sessions and start a session inside a section. Moving out the last session keeps the empty section. Names and order survive reloads. Show each session once. Previews include up to ten root sessions and keep the selection visible. Undoing a deletion must respect later moves. Manual continues to show open tabs.

Dragging a custom section header moves the whole visible block. Its peers make room during the drag so the landing position is visible before release. Save that order on release; cancelling restores the previous order. Section moves leave project group order, session membership and folds intact.

Check persistence in `packages/desktop/crates/opencode-runtime/src/sections/model.rs` and navigation, menus and `tabs/sections` under `packages/desktop/apps/desktop/src/shell/`. Compare the preview in `navigation/list/group_drag.rs` with the order saved by `tabs/sections/sessions.rs`. A CLI build or an installed official Desktop bundle cannot verify custom Desktop behavior.

## F07 Dragging pinned sessions out of Pinned

[PR #5](https://github.com/guapisolo/opencode/pull/5) added drops onto custom sections in Recent. Dropping on a section header or body, including a collapsed header, assigns the section and removes the pin.

Dropping on the automatic list removes the pin and any previous section membership. Let the current grouping and sort determine where the session appears. This replaces reorder-only dragging in Recent without custom sections so users can drag a pin back without creating a section first. Preserve reordering within Pinned and the existing gestures in Manual. Cancelling or releasing outside a valid target preserves the pin and its membership.

Under `packages/desktop/apps/desktop/src/shell/`, trace the drag payload, target and drop handling in `navigation/{pin_drag,row,list/section}.rs`, `tabs/sections/sessions.rs` and `view/sidebar/pinned_area/split.rs`. Report source inspection and observed interactions separately.

## F08 Sidebar spacing

In **Settings → Preferences**, users can set **Sidebar section spacing** (0–32 pt, default 18) and **Sidebar session spacing** (0–12 pt, default 3) independently in whole points. Both settings persist across launches and apply to Recent and Manual, including vertical pins. The session gap also separates a header from its first row. Changing either gap must keep scrolling, drag previews and drop targets aligned with the visible rows.

Under `packages/desktop/`, check `features/settings/src/{new_navigation,pages/sidebar_nav}.rs` for `settings.v3` navigation keys `sectionGap` and `rowGap`, `crates/opencode-runtime/src/sections/{model,drag}.rs` for shared geometry, and `apps/desktop/src/shell/{navigation,view/sidebar}` for rendering. Compare defaults, zero gaps and a section gap smaller than the session gap in both sorts.

## F09 Context rings show progress toward automatic compaction

The session header, its compact menu and the Context tab label use the automatic compaction threshold for the model that reported the latest usage. Show at most 100%. When automatic compaction is off or the server supplies no threshold, use the model's context window as before. Keep the token count and cost intact. The model picker still shows the full context window, and the detailed Context panel still shows usage against the input window with a separate compaction marker.

Trace `autoTrigger` in `packages/core/src/session/compaction.ts` through `packages/server/src/handlers/model.ts` and `packages/server/test/model.test.ts`. Under `packages/desktop/`, check `crates/opencode-pickers/src/parse_stream.rs`, `apps/desktop/src/shell/view/header/plugins/context.rs` and `plugins/context/indicator.js`. With 500k input, 1M context and the default buffer, 396k should show 93% of 425k. With a 20% buffer it should show 99% of 400k.
