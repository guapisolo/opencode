import { describe, expect, test } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Message } from "@opencode/ai/effect"
import { Config } from "@opencode/core/config"
import { Environment } from "@opencode/core/environment/index"
import { Location } from "@opencode/core/location"
import { Model } from "@opencode/core/model"
import { Plugin } from "@opencode/core/plugin"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { PluginHost } from "@opencode/core/plugin/host"
import { PromptHooksPlugin } from "@opencode/core/plugin/prompt-hooks"
import { Provider } from "@opencode/core/provider"
import { Session } from "@opencode/core/session"
import { SessionMessage } from "@opencode/core/session/message"
import { Document, Info } from "@opencode/schema/config"
import { ConfigHooks } from "@opencode/schema/config/hooks"
import { Agent } from "@opencode/core/agent"
import { Effect, Layer } from "effect"
import { testEffect } from "../lib/effect"
import { makePluginTestLayer } from "./fixture"

const NODE = JSON.stringify(process.execPath)
const sessionID = Session.ID.make("ses_prompt_hooks")
const messageID = SessionMessage.ID.make("msg_prompt_hooks")
const model = { providerID: Provider.ID.make("test"), id: Model.ID.make("test") }

const it = testEffect(makePluginTestLayer())
const nonLocalIt = testEffect(
  makePluginTestLayer(undefined, undefined, [
    Environment.node.replace(Layer.succeed(Environment.Service, Environment.bare())),
  ]),
)

const hookConfig = (commands: ReadonlyArray<{ readonly command: string; readonly timeout?: number }>) => [
  new Document({
    type: "document",
    info: new Info({
      hooks: new ConfigHooks.Info({
        user_prompt_submit: commands.map((item) => new ConfigHooks.Command(item)),
      }),
    }),
  }),
]

const triggerPrompt = (hooks: PluginHooks.Interface, text: string, metadata?: Record<string, unknown>) =>
  hooks.trigger("session", "prompt", {
    sessionID,
    messageID,
    prompt: { text },
    metadata,
    delivery: "steer",
  })

describe("PromptHooksPlugin.extractAdditionalContext", () => {
  test("extracts hookSpecificOutput.additionalContext and plain additionalContext", () => {
    expect(
      PromptHooksPlugin.extractAdditionalContext(
        JSON.stringify({
          continue: true,
          hookSpecificOutput: {
            hookEventName: "UserPromptSubmit",
            additionalContext: "NDA active: stay private",
          },
        }),
      ),
    ).toBe("NDA active: stay private")

    expect(
      PromptHooksPlugin.extractAdditionalContext(JSON.stringify({ additionalContext: "Plain context" })),
    ).toBe("Plain context")
  })

  test("returns undefined on empty stdout, non-JSON, or empty additionalContext", () => {
    expect(PromptHooksPlugin.extractAdditionalContext("")).toBeUndefined()
    expect(PromptHooksPlugin.extractAdditionalContext("   \n\t ")).toBeUndefined()
    expect(PromptHooksPlugin.extractAdditionalContext("not json at all")).toBeUndefined()
    expect(PromptHooksPlugin.extractAdditionalContext("{}")).toBeUndefined()
    expect(
      PromptHooksPlugin.extractAdditionalContext(
        JSON.stringify({ hookSpecificOutput: { additionalContext: "   " } }),
      ),
    ).toBeUndefined()
  })
})

describe("PromptHooksPlugin", () => {
  it.live("passes UserPromptSubmit JSON on stdin and injects additionalContext into context/compaction/generate", () =>
    Effect.gen(function* () {
      const config = yield* Config.Test
      const plugins = yield* Plugin.Service
      const hooks = yield* PluginHooks.Service
      const location = yield* Location.Service

      const captureFile = path.join(location.directory, "stdin-capture.json")
      const script = [
        `const fs = require("fs");`,
        `const raw = fs.readFileSync(0, "utf8");`,
        `fs.writeFileSync(${JSON.stringify(captureFile)}, raw);`,
        `const data = JSON.parse(raw);`,
        `process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "Hook saw: " + data.prompt } }));`,
      ].join("")

      yield* config.setEntries(
        hookConfig([
          { command: `${NODE} -e ${JSON.stringify(script)}`, timeout: 5000 },
          {
            command: `${NODE} -e ${JSON.stringify('process.stdout.write(JSON.stringify({ additionalContext: "Second hook context" }))')}`,
          },
        ]),
      )
      yield* PromptHooksPlugin.Plugin.effect(yield* PluginHost.make(plugins, "test"))

      const promptEvent = yield* triggerPrompt(hooks, "deploy this branch", { existing: true })
      // User-visible prompt text remains clean; hook contexts ride on metadata.
      expect(promptEvent.prompt.text).toBe("deploy this branch")
      expect(promptEvent.metadata).toEqual({
        existing: true,
        [PromptHooksPlugin.contextKey]: ["Hook saw: deploy this branch", "Second hook context"],
      })

      const received = JSON.parse(yield* Effect.promise(() => fs.readFile(captureFile, "utf8")))
      expect(received).toEqual({
        cwd: location.directory,
        session_id: sessionID,
        prompt: "deploy this branch",
        hook_event_name: "UserPromptSubmit",
      })

      for (const hookName of ["context", "compaction", "generate"] as const) {
        const userMessage = { ...Message.user("deploy this branch"), metadata: promptEvent.metadata }
        const shaped = yield* hooks.trigger("session", hookName, {
          sessionID,
          agent: Agent.defaultID,
          model,
          system: [],
          messages: [userMessage],
          options: {},
          tools: {},
        })
        expect(shaped.messages).toHaveLength(3)
        expect(shaped.messages[0]).toMatchObject({
          role: "user",
          content: [{ type: "text", text: "<system-update>\nHook saw: deploy this branch\n</system-update>" }],
        })
        expect(shaped.messages[1]).toMatchObject({
          role: "user",
          content: [{ type: "text", text: "<system-update>\nSecond hook context\n</system-update>" }],
        })
        expect(shaped.messages[2]).toBe(userMessage)
      }
    }),
  )

  it.live("treats empty stdout and non-JSON stdout as no-ops without modifying metadata", () =>
    Effect.gen(function* () {
      const config = yield* Config.Test
      const plugins = yield* Plugin.Service
      const hooks = yield* PluginHooks.Service

      yield* config.setEntries(
        hookConfig([
          { command: `${NODE} -e ""` },
          { command: `${NODE} -e ${JSON.stringify('process.stdout.write("plain non-json text\\n")')}` },
        ]),
      )
      yield* PromptHooksPlugin.Plugin.effect(yield* PluginHost.make(plugins, "test"))

      const promptEvent = yield* triggerPrompt(hooks, "hello")
      expect(promptEvent.prompt.text).toBe("hello")
      expect(promptEvent.metadata).toBeUndefined()
    }),
  )

  it.live("fails open on non-zero exit codes and timeouts, killing timed-out hooks and continuing", () =>
    Effect.gen(function* () {
      const config = yield* Config.Test
      const plugins = yield* Plugin.Service
      const hooks = yield* PluginHooks.Service

      yield* config.setEntries(
        hookConfig([
          { command: `${NODE} -e ${JSON.stringify('process.stderr.write("boom"); process.exit(2)')}` },
          {
            command: `${NODE} -e ${JSON.stringify('setTimeout(() => process.stdout.write(JSON.stringify({ additionalContext: "late" })), 10000)')}`,
            timeout: 150,
          },
          {
            command: `${NODE} -e ${JSON.stringify('process.stdout.write(JSON.stringify({ additionalContext: "survived" }))')}`,
          },
        ]),
      )
      yield* PromptHooksPlugin.Plugin.effect(yield* PluginHost.make(plugins, "test"))

      const promptEvent = yield* triggerPrompt(hooks, "resilience check")
      expect(promptEvent.prompt.text).toBe("resilience check")
      expect(promptEvent.metadata).toEqual({
        [PromptHooksPlugin.contextKey]: ["survived"],
      })
    }),
  )

  nonLocalIt.live("skips executing user_prompt_submit hooks on non-local environments", () =>
    Effect.gen(function* () {
      const config = yield* Config.Test
      const plugins = yield* Plugin.Service
      const hooks = yield* PluginHooks.Service

      yield* config.setEntries(
        hookConfig([
          {
            command: `${NODE} -e ${JSON.stringify('process.stdout.write(JSON.stringify({ additionalContext: "should not run" }))')}`,
          },
        ]),
      )
      yield* PromptHooksPlugin.Plugin.effect(yield* PluginHost.make(plugins, "test"))

      const promptEvent = yield* triggerPrompt(hooks, "remote prompt")
      expect(promptEvent.metadata).toBeUndefined()
    }),
  )
})
