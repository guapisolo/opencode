export * as PromptHooksPlugin from "./prompt-hooks.js"

import { Message } from "@opencode/ai/effect"
import { define } from "@opencode/plugin/effect/plugin"
import type { SessionRequest, SessionRequestMessage } from "@opencode/plugin/effect/session"
import type { Entry } from "@opencode/schema/config"
import type { ConfigHooks } from "@opencode/schema/config/hooks"
import { AppProcess } from "@opencode/util/process"
import { Duration, Effect, Option, Schema } from "effect"
import { ChildProcess } from "effect/process"
import { Config } from "../config.js"
import { Environment } from "../environment/index.js"
import { ShellSelect } from "../shell/select.js"
import type { PluginInternal } from "./internal.js"

/** Message metadata key holding context blocks returned by `user_prompt_submit` hooks for a user prompt. */
export const contextKey = "promptHookContext"

export const DEFAULT_TIMEOUT_MS = 5_000
const MAX_OUTPUT_BYTES = 1024 * 1024
const MAX_ERROR_BYTES = 64 * 1024

const HookOutput = Schema.Struct({
  hookSpecificOutput: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        additionalContext: Schema.optional(Schema.NullOr(Schema.String)),
      }),
    ),
  ),
  additionalContext: Schema.optional(Schema.NullOr(Schema.String)),
})

const StoredMetadata = Schema.Struct({
  [contextKey]: Schema.Array(Schema.String),
})

const decodeHookOutput = Schema.decodeUnknownOption(Schema.fromJsonString(HookOutput), {
  onExcessProperty: "ignore",
})

/** Parses Claude Code `UserPromptSubmit` JSON stdout and extracts non-empty `additionalContext`, if present. */
export function extractAdditionalContext(stdout: string): string | undefined {
  const trimmed = stdout.trim()
  if (!trimmed) return undefined
  const decoded = decodeHookOutput(trimmed)
  if (Option.isNone(decoded)) return undefined
  const nested = decoded.value.hookSpecificOutput?.additionalContext?.trim()
  if (nested) return nested
  const direct = decoded.value.additionalContext?.trim()
  if (direct) return direct
  return undefined
}

export const Plugin = define({
  id: "opencode.prompt-hooks",
  effect: Effect.fn("PromptHooksPlugin")(function* (ctx) {
    const config = yield* Config.Service
    const environment = yield* Environment.Service
    const processes = yield* AppProcess.Service
    const shellSelect = Option.getOrUndefined(yield* Effect.serviceOption(ShellSelect.Service))

    yield* ctx.session.hook("prompt", (event) =>
      Effect.gen(function* () {
        if (!environment.local) return
        const hooks = configuredPromptHooks(yield* config.entries())
        if (hooks.length === 0) return
        const shell = shellSelect
          ? yield* shellSelect.resolve({ priority: "compat" })
          : ShellSelect.resolve({ priority: "compat" })
        const payload = JSON.stringify({
          cwd: ctx.location.directory,
          session_id: event.sessionID,
          prompt: event.prompt.text,
          hook_event_name: "UserPromptSubmit",
        })
        const contexts: string[] = []
        for (const hook of hooks) {
          const context = yield* runHook(processes, shell, ctx.location.directory, hook, payload)
          if (context) contexts.push(context)
        }
        if (contexts.length === 0) return
        event.metadata = {
          ...event.metadata,
          [contextKey]: contexts,
        }
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("user_prompt_submit hook execution failed", { sessionID: event.sessionID, cause }),
        ),
      ),
    )

    const inject = (event: SessionRequest) =>
      Effect.sync(() => {
        event.messages = event.messages.flatMap<SessionRequestMessage>((message) => {
          if (message.role !== "user") return [message]
          const decoded = Schema.decodeUnknownOption(StoredMetadata, { onExcessProperty: "ignore" })(message.metadata)
          if (Option.isNone(decoded) || decoded.value[contextKey].length === 0) return [message]
          return [
            ...decoded.value[contextKey].map((text) => Message.user(`<system-update>\n${text}\n</system-update>`)),
            message,
          ]
        })
      })

    yield* ctx.session.hook("context", inject)
    yield* ctx.session.hook("compaction", inject)
    yield* ctx.session.hook("generate", inject)
  }),
} satisfies PluginInternal.InternalPlugin)

function configuredPromptHooks(entries: ReadonlyArray<Entry>): ReadonlyArray<ConfigHooks.Command> {
  return entries.flatMap((entry) => (entry.type === "document" ? (entry.info.hooks?.user_prompt_submit ?? []) : []))
}

const runHook = Effect.fnUntraced(function* (
  processes: AppProcess.Interface,
  shell: string,
  cwd: string,
  hook: ConfigHooks.Command,
  payload: string,
): Effect.fn.Return<string | undefined> {
  const timeoutMs = hook.timeout ?? DEFAULT_TIMEOUT_MS
  const result = yield* processes
    .run(
      ChildProcess.make(shell, ShellSelect.args(shell, hook.command), {
        cwd,
        extendEnv: true,
      }),
      {
        stdin: payload,
        timeout: Duration.millis(timeoutMs),
        maxOutputBytes: MAX_OUTPUT_BYTES,
        maxErrorBytes: MAX_ERROR_BYTES,
      },
    )
    .pipe(
      Effect.catch((error) =>
        Effect.logWarning("user_prompt_submit hook failed", {
          command: hook.command,
          timeoutMs,
          error: error.message,
        }).pipe(Effect.as(undefined)),
      ),
    )
  if (!result) return undefined
  if (result.exitCode !== 0) {
    yield* Effect.logWarning("user_prompt_submit hook exited with non-zero status", {
      command: hook.command,
      exitCode: result.exitCode,
      stderr: result.stderr.toString("utf8").trim(),
    })
    return undefined
  }
  const stdout = result.stdout.toString("utf8")
  if (!stdout.trim()) return undefined
  const context = extractAdditionalContext(stdout)
  if (context === undefined) {
    yield* Effect.logDebug("user_prompt_submit hook returned no additionalContext", {
      command: hook.command,
    })
  }
  return context
})
