import { describe, expect, test } from "bun:test"
import { chmod } from "node:fs/promises"
import path from "node:path"
import { Effect } from "effect"
import { Credential } from "@opencode/core/credential"
import { Environment } from "@opencode/core/environment/index"
import { Integration } from "@opencode/core/integration"
import { Model } from "@opencode/core/model"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { ProviderPlugins } from "@opencode/core/plugin/provider"
import { buildSdkCatalog, INTEGRATION_ID, parseCliModelsOutput, PROVIDER_ID } from "@opencode/core/plugin/provider/cursor/catalog"
import { CursorPlugin, ID, make, type CursorPluginDeps } from "@opencode/core/plugin/provider/cursor/index"
import {
  buildFreshSdkPayload,
  buildToolResultContents,
  matchTrailingToolTurn,
  renderDelta,
  resolveFinalStepUsage,
  toSdkUsageFromCli,
  toTokenUsageFromModelCall,
  type OpenAIMessage,
} from "@opencode/core/plugin/provider/cursor/protocol"
import { createRuntime, type CursorStorage } from "@opencode/core/plugin/provider/cursor/runtime"
import type {
  CursorSdkModule,
  InteractionUpdate,
  Run,
  SDKAgent,
  SDKCustomTool,
  SDKCustomToolResult,
  SDKMessage,
} from "@opencode/core/plugin/provider/cursor/sdk"
import { Provider } from "@opencode/core/provider"
import { tmpdir } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"
import { eventually } from "../lib/eventually"
import { PluginTestLayer } from "./fixture"

const it = testEffect(PluginTestLayer)

const PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
const PNG_DATA_URL = `data:image/png;base64,${PNG_BASE64}`

function memoryStorage(): CursorStorage {
  const map = new Map<string, unknown>()
  return {
    async get(key) {
      return map.get(key)
    },
    async set(key, value) {
      map.set(key, value)
    },
    async remove(key) {
      map.delete(key)
    },
  }
}

async function readSseChunks(response: Response): Promise<Array<Record<string, unknown>>> {
  const text = await response.text()
  const chunks: Array<Record<string, unknown>> = []
  for (const line of text.split("\n")) {
    if (!line.startsWith("data: ")) continue
    const payload = line.slice(6).trim()
    if (!payload || payload === "[DONE]") continue
    const parsed: unknown = JSON.parse(payload)
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      chunks.push(Object.fromEntries(Object.entries(parsed)))
    }
  }
  return chunks
}

function firstToolCall(chunks: ReadonlyArray<Record<string, unknown>>) {
  for (const chunk of chunks) {
    const choices = Array.isArray(chunk.choices) ? chunk.choices : []
    for (const choice of choices) {
      if (!choice || typeof choice !== "object") continue
      const delta = (choice as { delta?: { tool_calls?: Array<{ id?: string; function?: { name?: string } }> } }).delta
      const call = delta?.tool_calls?.[0]
      if (call?.id) return call
    }
  }
  return undefined
}

function finalUsageChunk(chunks: ReadonlyArray<Record<string, unknown>>) {
  return chunks.find((chunk) => chunk.usage !== undefined)?.usage as Record<string, unknown> | undefined
}

describe("Cursor protocol usage tracking", () => {
  test("toTokenUsageFromModelCall computes totalTokens and keeps optional reasoningTokens", () => {
    expect(
      toTokenUsageFromModelCall({
        inputTokens: 12_000,
        outputTokens: 400,
        cacheReadTokens: 8_000,
        cacheWriteTokens: 1_000,
        reasoningTokens: 150,
      }),
    ).toEqual({
      inputTokens: 12_000,
      outputTokens: 400,
      cacheReadTokens: 8_000,
      cacheWriteTokens: 1_000,
      totalTokens: 12_400,
      reasoningTokens: 150,
    })

    const withoutReasoning = toTokenUsageFromModelCall({
      inputTokens: 5_000,
      outputTokens: 200,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    })
    expect(withoutReasoning.totalTokens).toBe(5_200)
    expect("reasoningTokens" in withoutReasoning).toBe(false)
  })

  test("toSdkUsageFromCli combines non-cached and cache tokens into inclusive inputTokens", () => {
    expect(toSdkUsageFromCli(undefined)).toBeUndefined()
    expect(
      toSdkUsageFromCli({
        inputTokens: 1_000,
        cacheReadTokens: 9_000,
        cacheWriteTokens: 500,
        outputTokens: 300,
        reasoningTokens: 80,
      }),
    ).toEqual({
      inputTokens: 10_500,
      outputTokens: 300,
      cacheReadTokens: 9_000,
      cacheWriteTokens: 500,
      totalTokens: 10_800,
      reasoningTokens: 80,
    })
  })

  test("resolveFinalStepUsage prefers model-call-completed and never falls back to cumulative turn usage on multi-step runs", () => {
    const stepUsage = {
      inputTokens: 18_000,
      outputTokens: 250,
      cacheReadTokens: 15_000,
      cacheWriteTokens: 0,
      totalTokens: 18_250,
    }
    const cumulativeTurn = {
      inputTokens: 95_000,
      outputTokens: 1_400,
      cacheReadTokens: 80_000,
      cacheWriteTokens: 2_000,
      totalTokens: 96_400,
    }

    // Multi-step with model-call-completed prefers the last single model call.
    expect(resolveFinalStepUsage({ lastModelCall: stepUsage, latestTurn: cumulativeTurn }, true)).toEqual(stepUsage)
    // Multi-step without model-call-completed refuses cumulative turn-ended usage.
    expect(resolveFinalStepUsage({ latestTurn: cumulativeTurn }, true)).toBeUndefined()
    // Single-step without model-call-completed safely falls back to turn-ended usage.
    expect(resolveFinalStepUsage({ latestTurn: cumulativeTurn }, false)).toEqual(cumulativeTurn)
    // Single-step with model-call-completed still prefers model-call-completed.
    expect(resolveFinalStepUsage({ lastModelCall: stepUsage, latestTurn: cumulativeTurn }, false)).toEqual(stepUsage)
  })
})

describe("Cursor trailing tool-turn matching (image attachments)", () => {
  const pending = new Map([
    ["call_img", { args: { path: "/tmp/chart.png" } }],
  ])

  test("matches plain trailing role:tool messages", () => {
    const messages: OpenAIMessage[] = [
      { role: "user", content: "Read chart.png" },
      { role: "assistant", content: null, tool_calls: [{ id: "call_img", function: { name: "read", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "call_img", content: "ok" },
    ]
    const turn = matchTrailingToolTurn(messages, pending)
    expect(turn?.matching).toHaveLength(1)
    expect(turn?.attachments).toEqual([])
  })

  test("matches trailing role:tool followed by synthetic image-attachment user message and extracts SDKCustomToolContent image", () => {
    const messages: OpenAIMessage[] = [
      { role: "user", content: "Describe /tmp/chart.png" },
      { role: "assistant", content: null, tool_calls: [{ id: "call_img", function: { name: "read", arguments: "{\"path\":\"/tmp/chart.png\"}" } }] },
      { role: "tool", tool_call_id: "call_img", content: "Image read successfully: /tmp/chart.png [image/png]" },
      {
        role: "user",
        content: [
          { type: "text", text: "/tmp/chart.png" },
          { type: "image_url", image_url: { url: PNG_DATA_URL } },
        ],
      },
    ]

    const turn = matchTrailingToolTurn(messages, pending)
    expect(turn).toBeDefined()
    expect(turn?.matching.map((m) => m.tool_call_id)).toEqual(["call_img"])
    const contents = buildToolResultContents(turn!, pending)
    expect(contents.get("call_img")).toEqual([
      { type: "text", text: "Image read successfully: /tmp/chart.png [image/png]" },
      { type: "image", data: PNG_BASE64, mimeType: "image/png" },
    ])
  })

  test("matches unlabeled MCP image attachments and attributes parallel tool images to their matching tool call", () => {
    const multiPending = new Map([
      ["call_code", { args: { path: "src/app.ts" } }],
      ["call_a", { args: { path: "a.png" } }],
      ["call_b", { args: { path: "b.jpg" } }],
    ])
    const messages: OpenAIMessage[] = [
      { role: "tool", tool_call_id: "call_code", content: "1: export const x = 1" },
      { role: "tool", tool_call_id: "call_a", content: "Image read successfully: a.png [image/png]" },
      { role: "tool", tool_call_id: "call_b", content: "Image read successfully: b.jpg [image/jpeg]" },
      {
        role: "user",
        content: [
          { type: "text", text: "a.png" },
          { type: "image_url", image_url: { url: PNG_DATA_URL } },
          { type: "text", text: "b.jpg" },
          { type: "image_url", image_url: { url: "data:image/jpeg;base64,AAAA" } },
        ],
      },
    ]

    const turn = matchTrailingToolTurn(messages, multiPending)
    expect(turn).toBeDefined()
    const contents = buildToolResultContents(turn!, multiPending)
    expect(contents.get("call_code")).toEqual([{ type: "text", text: "1: export const x = 1" }])
    expect(contents.get("call_a")).toEqual([
      { type: "text", text: "Image read successfully: a.png [image/png]" },
      { type: "image", data: PNG_BASE64, mimeType: "image/png" },
    ])
    expect(contents.get("call_b")).toEqual([
      { type: "text", text: "Image read successfully: b.jpg [image/jpeg]" },
      { type: "image", data: "AAAA", mimeType: "image/jpeg" },
    ])

    const unlabeledTurn = matchTrailingToolTurn(
      [
        { role: "tool", tool_call_id: "call_img", content: "Screenshot captured" },
        { role: "user", content: [{ type: "image_url", image_url: { url: PNG_DATA_URL } }] },
      ],
      pending,
    )
    expect(unlabeledTurn).toBeDefined()
    expect(buildToolResultContents(unlabeledTurn!, pending).get("call_img")).toEqual([
      { type: "text", text: "Screenshot captured" },
      { type: "image", data: PNG_BASE64, mimeType: "image/png" },
    ])
  })

  test("preserves synthetic attachments combined with mid-turn system updates and PDF file attachments", () => {
    const messages: OpenAIMessage[] = [
      { role: "tool", tool_call_id: "call_img", content: "PDF read successfully: /tmp/doc.pdf [application/pdf]" },
      {
        role: "user",
        content: [
          { type: "file", file: { filename: "/tmp/doc.pdf", file_data: "data:application/pdf;base64,JVBERg==" } },
          { type: "text", text: "<system-update>\nFollow the updated instructions.\n</system-update>" },
        ],
      },
    ]

    const turn = matchTrailingToolTurn(messages, pending)
    expect(turn).toBeDefined()
    expect(buildToolResultContents(turn!, pending).get("call_img")).toEqual([
      { type: "text", text: "PDF read successfully: /tmp/doc.pdf [application/pdf]" },
      { type: "text", text: "[Attached file: /tmp/doc.pdf]" },
      { type: "text", text: "<system-update>\nFollow the updated instructions.\n</system-update>" },
    ])
  })

  test("returns undefined for genuine user prompts, steers, or non-matching tool IDs so parked runs still cancel", () => {
    // Plain user interruption after a tool call
    expect(
      matchTrailingToolTurn(
        [
          { role: "tool", tool_call_id: "call_img", content: "ok" },
          { role: "user", content: "Stop and do something else" },
        ],
        pending,
      ),
    ).toBeUndefined()

    // User follow-up after a tool attachment (two trailing user messages)
    expect(
      matchTrailingToolTurn(
        [
          { role: "tool", tool_call_id: "call_img", content: "Image read successfully: /tmp/chart.png [image/png]" },
          {
            role: "user",
            content: [
              { type: "text", text: "/tmp/chart.png" },
              { type: "image_url", image_url: { url: PNG_DATA_URL } },
            ],
          },
          { role: "user", content: "Actually ignore that image" },
        ],
        pending,
      ),
    ).toBeUndefined()

    // User steer with natural-language text + an image after an unrelated text tool
    const shellPending = new Map([["call_sh", { args: { command: "ls" } }]])
    expect(
      matchTrailingToolTurn(
        [
          { role: "tool", tool_call_id: "call_sh", content: "README.md" },
          {
            role: "user",
            content: [
              { type: "text", text: "Ignore that and look at this screenshot instead" },
              { type: "image_url", image_url: { url: PNG_DATA_URL } },
            ],
          },
        ],
        shellPending,
      ),
    ).toBeUndefined()

    // Trailing attachment after a tool whose ID does not match pendingTools
    expect(
      matchTrailingToolTurn(
        [
          { role: "tool", tool_call_id: "call_other", content: "Image read successfully: /tmp/chart.png [image/png]" },
          {
            role: "user",
            content: [
              { type: "text", text: "/tmp/chart.png" },
              { type: "image_url", image_url: { url: PNG_DATA_URL } },
            ],
          },
        ],
        pending,
      ),
    ).toBeUndefined()
  })
})

describe("Cursor history rendering", () => {
  const checkpoint = `<conversation-checkpoint>\n${"s".repeat(9_000)}\nEND_OF_CHECKPOINT\n</conversation-checkpoint>`
  const toolTurn: OpenAIMessage[] = [
    {
      role: "assistant",
      content: null,
      tool_calls: [
        { id: "call_a", function: { name: "read", arguments: '{"path":"a.ts"}' } },
        { id: "call_b", function: { name: "shell", arguments: '{"command":"ls"}' } },
      ],
    },
    { role: "tool", tool_call_id: "call_a", content: `${"x".repeat(6_000)}END_OF_A` },
    { role: "tool", tool_call_id: "call_b", content: "" },
  ]

  test("a rebuilt agent gets long messages whole and each tool call with its result", () => {
    const payload = buildFreshSdkPayload(
      [
        { role: "system", content: "Be brief." },
        { role: "user", content: checkpoint },
        ...toolTurn,
        { role: "assistant", content: "Both done." },
        {
          role: "user",
          content: [
            { type: "text", text: "Next" },
            { type: "image_url", image_url: { url: PNG_DATA_URL } },
          ],
        },
      ],
      false,
    )
    expect(payload.text).toBe(
      [
        "<opencode_host_instructions>\nBe brief.\n</opencode_host_instructions>",
        `<prior_conversation>\n[user]\n${checkpoint}`,
        '[assistant called read, call_a]\n{"path":"a.ts"}',
        '[assistant called shell, call_b]\n{"command":"ls"}',
        `[tool result call_a]\n${"x".repeat(6_000)}END_OF_A`,
        "[tool result call_b]\n(empty tool output)",
        "[assistant]\nBoth done.\n</prior_conversation>",
        "Next",
      ].join("\n\n"),
    )
    expect(payload.images).toEqual([{ data: PNG_BASE64, mimeType: "image/png" }])
  })

  test("a trailing tool result stays in the history instead of becoming the prompt", () => {
    const text = buildFreshSdkPayload([{ role: "user", content: "Read both" }, ...toolTurn], true).text
    expect(text).toEndWith(
      "[tool result call_b]\n(empty tool output)\n</prior_conversation>\n\nContinue from where the conversation above stopped.",
    )
  })

  test("a delta of prompts stays plain", () => {
    expect(
      renderDelta([
        { role: "user", content: "First" },
        { role: "user", content: "Second" },
      ]),
    ).toBe("First\n\nSecond")
  })
})

describe("Cursor runtime SDK bridge", () => {
  test("resumes parked run on image tool result without cancelling and reports final model-call-completed usage", async () => {
    await using dir = await tmpdir("cursor-runtime-")
    let cancelled = 0
    let sendCalls = 0
    let capturedToolResult: SDKCustomToolResult | undefined

    const fakeSdk: CursorSdkModule = {
      JsonlLocalAgentStore: class {},
      Cursor: { models: { list: async () => [] } },
      Agent: {
        resume: async () => {
          throw new Error("unexpected resume")
        },
        create: async () => {
          const agent: SDKAgent = {
            agentId: "agent-1",
            close() {},
            async send(_message, options) {
              sendCalls++
              const customTools = options?.local?.customTools ?? {}
              const onDelta = options?.onDelta
              const run: Run = {
                async cancel() {
                  cancelled++
                },
                async *stream(): AsyncIterable<SDKMessage> {
                  const readTool: SDKCustomTool | undefined = customTools.read
                  await onDelta?.({
                    update: {
                      type: "model-call-completed",
                      modelCallId: "mc-1",
                      usage: { inputTokens: 10_000, outputTokens: 100, cacheReadTokens: 2_000, cacheWriteTokens: 0 },
                    } satisfies InteractionUpdate,
                  })
                  capturedToolResult = await readTool?.execute({ path: "/tmp/chart.png" }, { toolCallId: "sdk-1" })
                  await onDelta?.({
                    update: {
                      type: "model-call-completed",
                      modelCallId: "mc-2",
                      usage: {
                        inputTokens: 14_000,
                        outputTokens: 320,
                        cacheReadTokens: 9_500,
                        cacheWriteTokens: 500,
                        reasoningTokens: 40,
                      },
                    } satisfies InteractionUpdate,
                  })
                  yield {
                    type: "assistant",
                    message: { role: "assistant", content: [{ type: "text", text: "It is a 1x1 PNG." }] },
                  }
                  yield {
                    type: "usage",
                    usage: {
                      inputTokens: 24_000,
                      outputTokens: 420,
                      cacheReadTokens: 11_500,
                      cacheWriteTokens: 500,
                      totalTokens: 24_420,
                    },
                  }
                },
              }
              return run
            },
          }
          return agent
        },
      },
    }

    const runtime = createRuntime({
      loadSdk: async () => fakeSdk,
      cacheRoot: () => dir.path,
      toolBatchWindowMs: 0,
    })
    const storage = memoryStorage()
    const tools = [
      {
        type: "function",
        function: {
          name: "read",
          description: "Read a file",
          parameters: { type: "object", properties: { path: { type: "string" } } },
        },
      },
    ]

    // Step 1: Model invokes `read` and parks the SDK run.
    const step1 = await runtime.handleSdkRequest({
      sessionID: "ses_img",
      kind: "primary",
      workspace: dir.path,
      apiKey: "test-key",
      modelSelection: { id: "composer-2.5" },
      modelLabel: "composer-2.5",
      body: {
        model: "composer-2.5",
        messages: [{ role: "user", content: "Describe /tmp/chart.png" }],
        tools,
      },
      signal: undefined,
      storage,
    })
    const step1Chunks = await readSseChunks(step1)
    const call = firstToolCall(step1Chunks)
    expect(call?.id).toBeDefined()
    expect(call?.function?.name).toBe("read")
    expect(runtime.hasActiveRun("ses_img")).toBe(true)

    // Step 2: OpenCode returns role:tool + synthetic role:user image attachment.
    const step2 = await runtime.handleSdkRequest({
      sessionID: "ses_img",
      kind: "primary",
      workspace: dir.path,
      apiKey: "test-key",
      modelSelection: { id: "composer-2.5" },
      modelLabel: "composer-2.5",
      body: {
        model: "composer-2.5",
        messages: [
          { role: "user", content: "Describe /tmp/chart.png" },
          {
            role: "assistant",
            content: null,
            tool_calls: [{ id: call!.id, function: { name: "read", arguments: "{\"path\":\"/tmp/chart.png\"}" } }],
          },
          { role: "tool", tool_call_id: call!.id, content: "Image read successfully: /tmp/chart.png [image/png]" },
          {
            role: "user",
            content: [
              { type: "text", text: "/tmp/chart.png" },
              { type: "image_url", image_url: { url: PNG_DATA_URL } },
            ],
          },
        ],
        tools,
      },
      signal: undefined,
      storage,
    })
    const step2Chunks = await readSseChunks(step2)

    expect(cancelled).toBe(0)
    expect(sendCalls).toBe(1)
    expect(capturedToolResult).toEqual({
      content: [
        { type: "text", text: "Image read successfully: /tmp/chart.png [image/png]" },
        { type: "image", data: PNG_BASE64, mimeType: "image/png" },
      ],
    })
    expect(finalUsageChunk(step2Chunks)).toEqual({
      prompt_tokens: 14_000,
      completion_tokens: 320,
      total_tokens: 14_320,
      prompt_tokens_details: { cached_tokens: 9_500, cache_write_tokens: 500 },
      completion_tokens_details: { reasoning_tokens: 40 },
    })
    runtime.dispose()
  })

  test("cancels parked run when a genuine new user prompt arrives instead of tool results", async () => {
    await using dir = await tmpdir("cursor-cancel-")
    let cancelled = 0
    let sendCalls = 0

    const fakeSdk: CursorSdkModule = {
      JsonlLocalAgentStore: class {},
      Cursor: { models: { list: async () => [] } },
      Agent: {
        resume: async () => {
          throw new Error("unexpected resume")
        },
        create: async () => ({
          agentId: "agent-cancel",
          close() {},
          async send(_message, options) {
            const callNumber = ++sendCalls
            const customTools = options?.local?.customTools ?? {}
            return {
              async cancel() {
                cancelled++
              },
              async *stream(): AsyncIterable<SDKMessage> {
                if (callNumber === 1) {
                  await customTools.read?.execute({ path: "/tmp/a.txt" }, { toolCallId: "sdk-1" })
                  return
                }
                yield {
                  type: "assistant",
                  message: { role: "assistant", content: [{ type: "text", text: "Fresh reply" }] },
                }
              },
            }
          },
        }),
      },
    }

    const runtime = createRuntime({
      loadSdk: async () => fakeSdk,
      cacheRoot: () => dir.path,
      toolBatchWindowMs: 0,
    })
    const storage = memoryStorage()
    const tools = [{ type: "function", function: { name: "read", parameters: { type: "object", properties: {} } } }]

    const step1 = await runtime.handleSdkRequest({
      sessionID: "ses_cancel",
      kind: "primary",
      workspace: dir.path,
      apiKey: "test-key",
      modelSelection: { id: "composer-2.5" },
      modelLabel: "composer-2.5",
      body: { model: "composer-2.5", messages: [{ role: "user", content: "Read a.txt" }], tools },
      signal: undefined,
      storage,
    })
    await readSseChunks(step1)
    expect(runtime.hasActiveRun("ses_cancel")).toBe(true)

    const step2 = await runtime.handleSdkRequest({
      sessionID: "ses_cancel",
      kind: "primary",
      workspace: dir.path,
      apiKey: "test-key",
      modelSelection: { id: "composer-2.5" },
      modelLabel: "composer-2.5",
      body: {
        model: "composer-2.5",
        messages: [
          { role: "user", content: "Read a.txt" },
          { role: "user", content: "Never mind, answer directly" },
        ],
        tools,
      },
      signal: undefined,
      storage,
    })
    await readSseChunks(step2)

    expect(cancelled).toBe(1)
    expect(sendCalls).toBe(2)
    runtime.dispose()
  })
})

describe("Cursor runtime tool batches", () => {
  test("runs a parallel call that missed the first batch once and keeps the same run", async () => {
    await using dir = await tmpdir("cursor-batches-")
    const late = Promise.withResolvers<void>()
    const queued = Promise.withResolvers<void>()
    const results: SDKCustomToolResult[] = []
    let cancelled = 0
    let sends = 0
    const fakeSdk: CursorSdkModule = {
      JsonlLocalAgentStore: class {},
      Cursor: { models: { list: async () => [] } },
      Agent: {
        resume: async () => {
          throw new Error("unexpected resume")
        },
        create: async () => ({
          agentId: "agent-batches",
          close() {},
          async send(_message, options) {
            sends++
            const read = options!.local!.customTools!.read!
            return {
              async cancel() {
                cancelled++
              },
              async *stream(): AsyncIterable<SDKMessage> {
                const first = read.execute({ path: "a.ts" }, { toolCallId: "sdk-a" })
                await late.promise
                const second = read.execute({ path: "b.ts" }, { toolCallId: "sdk-b" })
                queued.resolve()
                results.push(await first, await second)
                yield { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Done" }] } }
              },
            }
          },
        }),
      },
    }
    const runtime = createRuntime({ loadSdk: async () => fakeSdk, cacheRoot: () => dir.path, toolBatchWindowMs: 0 })
    const storage = memoryStorage()
    const messages: OpenAIMessage[] = [{ role: "user", content: "Read both" }]
    const step = async () =>
      readSseChunks(
        await runtime.handleSdkRequest({
          sessionID: "ses_batches",
          kind: "primary",
          workspace: dir.path,
          apiKey: "test-key",
          modelSelection: { id: "composer-2.5" },
          modelLabel: "composer-2.5",
          body: { messages, tools: [{ type: "function", function: { name: "read" } }] },
          signal: undefined,
          storage,
        }),
      )
    const answer = (chunks: Array<Record<string, unknown>>, content: string) => {
      const id = firstToolCall(chunks)!.id
      messages.push(
        { role: "assistant", content: null, tool_calls: [{ id, function: { name: "read", arguments: "{}" } }] },
        { role: "tool", tool_call_id: id, content },
      )
    }

    answer(await step(), "contents of a")
    late.resolve()
    await queued.promise
    answer(await step(), "contents of b")
    expect(firstToolCall(await step())).toBeUndefined()

    expect(results).toEqual([
      { content: [{ type: "text", text: "contents of a" }] },
      { content: [{ type: "text", text: "contents of b" }] },
    ])
    expect(cancelled).toBe(0)
    expect(sends).toBe(1)
    runtime.dispose()
  })
})

describe("Cursor runtime history", () => {
  test("gives the compaction summary each tool call's name and arguments", async () => {
    let sent: unknown
    const fakeSdk: CursorSdkModule = {
      JsonlLocalAgentStore: class {},
      Cursor: { models: { list: async () => [] } },
      Agent: {
        resume: async () => {
          throw new Error("unexpected resume")
        },
        create: async () => ({
          agentId: "agent-summary",
          close() {},
          async send(message) {
            sent = message
            return { async cancel() {}, async *stream(): AsyncIterable<SDKMessage> {} }
          },
        }),
      },
    }
    await readSseChunks(
      await createRuntime({ loadSdk: async () => fakeSdk }).handleSdkRequest({
        sessionID: "ses_summary",
        kind: "compaction",
        workspace: ".",
        apiKey: "test-key",
        modelSelection: { id: "composer-2.5" },
        modelLabel: "composer-2.5",
        body: {
          messages: [
            { role: "system", content: "Be brief." },
            { role: "user", content: "List files" },
            {
              role: "assistant",
              content: null,
              tool_calls: [{ id: "call_ls", function: { name: "shell", arguments: '{"command":"ls"}' } }],
            },
            { role: "tool", tool_call_id: "call_ls", content: "README.md" },
            { role: "user", content: "Summarize the conversation" },
          ],
        },
        signal: undefined,
        storage: memoryStorage(),
      }),
    )
    expect(sent).toBe(
      [
        "Be brief.",
        "[user]\nList files",
        '[assistant called shell, call_ls]\n{"command":"ls"}',
        "[tool result call_ls]\nREADME.md",
        "[user]\nSummarize the conversation",
      ].join("\n\n"),
    )
  })

  test("labels the interrupted tool turn when the same agent continues after its run was cancelled", async () => {
    await using dir = await tmpdir("cursor-catch-up-")
    const sent: string[] = []
    let created = 0
    const fakeSdk: CursorSdkModule = {
      JsonlLocalAgentStore: class {},
      Cursor: { models: { list: async () => [] } },
      Agent: {
        resume: async () => {
          throw new Error("unexpected resume")
        },
        create: async () => {
          created++
          return {
            agentId: "agent-catch-up",
            close() {},
            async send(message, options) {
              const turn = sent.push(typeof message === "string" ? message : message.text)
              return {
                async cancel() {},
                async *stream(): AsyncIterable<SDKMessage> {
                  if (turn === 2)
                    await options?.local?.customTools?.read?.execute({ path: "a.ts" }, { toolCallId: "sdk-1" })
                  yield {
                    type: "assistant",
                    message: { role: "assistant", content: [{ type: "text", text: "Ready" }] },
                  }
                },
              }
            },
          }
        },
      },
    }
    const runtime = createRuntime({ loadSdk: async () => fakeSdk, cacheRoot: () => dir.path, toolBatchWindowMs: 0 })
    const storage = memoryStorage()
    const request = async (messages: OpenAIMessage[]) =>
      readSseChunks(
        await runtime.handleSdkRequest({
          sessionID: "ses_catch_up",
          kind: "primary",
          workspace: dir.path,
          apiKey: "test-key",
          modelSelection: { id: "composer-2.5" },
          modelLabel: "composer-2.5",
          body: { messages, tools: [{ type: "function", function: { name: "read" } }] },
          signal: undefined,
          storage,
        }),
      )

    const messages: OpenAIMessage[] = [{ role: "user", content: "Hi" }]
    await request(messages)
    messages.push({ role: "assistant", content: "Ready" }, { role: "user", content: "go" })
    const call = firstToolCall(await request(messages))
    runtime.cancelActiveRun("ses_catch_up")
    messages.push(
      {
        role: "assistant",
        content: "Reading",
        tool_calls: [{ id: call!.id, function: { name: "read", arguments: '{"path":"a.ts"}' } }],
      },
      { role: "tool", tool_call_id: call!.id, content: "export const x = 1" },
    )
    await request(messages)

    expect(created).toBe(1)
    expect(sent).toEqual([
      "Hi",
      "go",
      [
        "<prior_conversation>\n[user]\ngo",
        "[assistant]\nReading",
        `[assistant called read, ${call!.id}]\n{"path":"a.ts"}`,
        `[tool result ${call!.id}]\nexport const x = 1\n</prior_conversation>`,
        "Continue from where the conversation above stopped.",
      ].join("\n\n"),
    ])
    runtime.dispose()
  })

  // Windows cannot spawn a shebang script.
  test.skipIf(process.platform === "win32")("passes long history whole to cursor-agent", async () => {
    await using dir = await tmpdir("cursor-cli-")
    const bin = path.join(dir.path, "cursor-agent")
    await Bun.write(bin, `#!/bin/sh\ncat > "$0.prompt"\necho '{"type":"result","session_id":"cli-1"}'\n`)
    await chmod(bin, 0o755)
    const runtime = createRuntime({
      loadSdk: async () => {
        throw new Error("unexpected SDK load")
      },
    })
    const long = `${"y".repeat(6_000)}END_OF_HISTORY`
    await readSseChunks(
      await runtime.handleCliFallbackRequest({
        bin,
        sessionID: "ses_cli",
        agentName: "build",
        kind: "primary",
        workspace: dir.path,
        requestedModel: "composer-2.5",
        messages: [
          { role: "user", content: long },
          { role: "assistant", content: "Noted" },
          { role: "user", content: "Next" },
        ],
        signal: undefined,
        storage: memoryStorage(),
      }),
    )
    expect(await Bun.file(`${bin}.prompt`).text()).toBe(
      `<prior_conversation>\n[user]\n${long}\n\n[assistant]\nNoted\n</prior_conversation>\n\nNext`,
    )
    runtime.dispose()
  })
})

describe("Cursor catalog builders", () => {
  test("buildSdkCatalog maps default to auto, splits extra contexts and fast speeds, and selects variants", () => {
    const { models, selections } = buildSdkCatalog([
      { id: "default", displayName: "Auto" },
      {
        id: "claude-sonnet",
        displayName: "Claude Sonnet",
        variants: [
          { params: [{ id: "context", value: "200k" }, { id: "effort", value: "low" }], displayName: "Low" },
          {
            params: [{ id: "context", value: "200k" }, { id: "effort", value: "high" }],
            displayName: "High",
            isDefault: true,
          },
          {
            params: [{ id: "context", value: "200k" }, { id: "fast", value: "true" }, { id: "effort", value: "high" }],
            displayName: "Fast High",
          },
          { params: [{ id: "context", value: "1m" }, { id: "effort", value: "extra-high" }], displayName: "1M XHigh" },
        ],
      },
    ])

    expect(models.map((m) => String(m.id))).toEqual([
      "auto",
      "claude-sonnet",
      "claude-sonnet-fast",
      "claude-sonnet-1m",
    ])
    const std = models.find((m) => m.id === Model.ID.make("claude-sonnet"))
    expect(std?.variants.map((v) => String(v.id))).toEqual(["low", "high"])
    expect(std?.experimental?.defaultVariant).toBe(Model.VariantID.make("high"))
    const fast = models.find((m) => m.id === Model.ID.make("claude-sonnet-fast"))
    expect(fast?.experimental?.speed).toEqual({ base: Model.ID.make("claude-sonnet"), id: "fast", faster: true })
    const big = models.find((m) => m.id === Model.ID.make("claude-sonnet-1m"))
    expect(big?.limit.context).toBe(1_000_000)
    expect(selections.get("claude-sonnet#low")).toEqual({
      id: "claude-sonnet",
      params: [{ id: "context", value: "200k" }, { id: "effort", value: "low" }],
    })
  })

  test("parseCliModelsOutput groups effort variants and fast siblings", () => {
    const models = parseCliModelsOutput(
      [
        "composer-2.5-low - Composer 2.5 Low",
        "composer-2.5-high - Composer 2.5 High (default)",
        "composer-2.5-high-fast - Composer 2.5 High Fast",
      ].join("\n"),
    )
    expect(models.map((m) => String(m.id))).toEqual(["composer-2.5", "composer-2.5-fast"])
    expect(models[0]?.variants.map((v) => String(v.id))).toEqual(["low", "high"])
    expect(models[1]?.experimental?.speed).toEqual({ base: Model.ID.make("composer-2.5"), id: "fast", faster: true })
  })
})

describe("CursorPlugin", () => {
  const addPlugin = Effect.fn(function* (deps: CursorPluginDeps = {}) {
    const plugin = yield* Plugin.Service
    const host = yield* PluginHost.make(plugin, ID)
    yield* make({ findCursorAgent: () => undefined, env: () => ({}), ...deps }).effect(host)
  })

  it.effect("is registered in ProviderPlugins", () =>
    Effect.sync(() => {
      expect(CursorPlugin.id).toBe("opencode.provider.cursor")
      expect(ProviderPlugins.map((item) => item.id)).toContain("opencode.provider.cursor")
    }),
  )

  it.effect("skips itself on non-local environments", () =>
    Effect.gen(function* () {
      yield* addPlugin().pipe(Effect.provideService(Environment.Service, Environment.bare()))
      const providers = yield* Provider.Service
      const integrations = yield* Integration.Service
      expect(yield* providers.get(PROVIDER_ID)).toBeUndefined()
      expect(yield* integrations.get(INTEGRATION_ID)).toBeUndefined()
    }),
  )

  it.effect("registers Cursor integration methods and stays inactive until connected", () =>
    Effect.gen(function* () {
      yield* addPlugin()
      const integrations = yield* Integration.Service
      const providers = yield* Provider.Service
      const integration = yield* integrations.get(INTEGRATION_ID)
      expect(integration?.name).toBe("Cursor")
      expect(integration?.methods).toEqual([
        { type: "key", label: "Cursor API key" },
        { type: "env", names: ["CURSOR_API_KEY", "GROK_BUILD_API_KEY"] },
      ])
      expect((yield* providers.available()).map((p) => p.id)).not.toContain(PROVIDER_ID)
    }),
  )

  it.live("discovers SDK models when a Cursor API key credential is added", () =>
    Effect.gen(function* () {
      const fakeSdk: CursorSdkModule = {
        JsonlLocalAgentStore: class {},
        Agent: {
          create: async () => {
            throw new Error("unused")
          },
          resume: async () => {
            throw new Error("unused")
          },
        },
        Cursor: {
          models: {
            list: async () => [{ id: "composer-2.5", displayName: "Composer 2.5 Live" }],
          },
        },
      }
      yield* addPlugin({ loadSdk: async () => fakeSdk })
      const credentials = yield* Credential.Service
      yield* credentials.create({
        integrationID: INTEGRATION_ID,
        label: "cursor",
        value: Credential.Key.make({ type: "key", key: "crs_test_key" }),
      })
      const models = yield* Model.Service
      const available = yield* eventually(models.available(), (list) =>
        list.some((m) => m.providerID === PROVIDER_ID && m.name === "Composer 2.5 Live"),
      )
      expect(available.find((m) => m.providerID === PROVIDER_ID && m.id === Model.ID.make("composer-2.5"))?.name).toBe(
        "Composer 2.5 Live",
      )
    }),
  )
})
