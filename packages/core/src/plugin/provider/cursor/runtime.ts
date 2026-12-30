import { randomUUID } from "node:crypto"
import { mkdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import path from "node:path"
import {
  buildFreshSdkPayload,
  buildToolResultContents,
  createTurnSseResponse,
  extractPlainText,
  extractTextAndSdkImages,
  fitToolResult,
  hashHistory,
  jsonErrorResponse,
  matchTrailingToolTurn,
  parseDataImageUrl,
  renderConversation,
  renderDelta,
  renderMessages,
  resolveFinalStepUsage,
  toSdkInputSchema,
  toSdkUsageFromCli,
  toTokenUsageFromModelCall,
  type ActiveTurnSink,
  type CliUsagePayload,
  type OpenAIChatBody,
  type OpenAIMessage,
  type OpenAITool,
  type PendingToolCall,
  type QueuedToolCall,
  type RunUsageTracker,
} from "./protocol.js"
import type {
  CursorSdkModule,
  LocalAgentStore,
  ModelCallCompletedUpdate,
  ModelSelection,
  Run,
  SDKAgent,
  SDKCustomTool,
  SDKCustomToolResult,
  SDKImage,
  TokenUsage,
} from "./sdk.js"

const DEFAULT_TOOL_BATCH_WINDOW_MS = 35
const DEFAULT_PARKED_RUN_TIMEOUT_MS = 10 * 60 * 1000

export type CursorStorage = {
  get(key: string): Promise<unknown>
  set(key: string, value: PersistedSessionState): Promise<void>
  remove?(key: string): Promise<void>
}

export type PersistedSessionState = {
  backend: "sdk" | "cli"
  agentId: string
  syncedCount: number
  /** `hashHistory` of the messages before the agent's last reply. */
  historyHash: string
  workspace: string
}

/** `runs` counts the runs started on the agent since its last reply. It is not persisted. */
type SessionState = PersistedSessionState & { runs?: number }

type ActiveRun = {
  sessionID: string
  run: Run
  agent: SDKAgent
  workspace: string
  history: readonly OpenAIMessage[]
  sink?: ActiveTurnSink
  pendingTools: Map<string, PendingToolCall>
  queuedToolCalls: QueuedToolCall[]
  batchTimer?: ReturnType<typeof setTimeout>
  parkedTimer?: ReturnType<typeof setTimeout>
  bufferedEvents: Array<{ kind: "thinking" | "text"; text: string }>
  usage: RunUsageTracker
  hadToolCalls: boolean
  summarized: boolean
  finished: boolean
  finishError?: string
  cancelled: boolean
}

export type CursorRuntimeDeps = {
  readonly loadSdk: () => Promise<CursorSdkModule>
  readonly truncateToolOutput: (text: string, maxBytes: number) => Promise<string>
  readonly cacheRoot?: () => string
  readonly env?: () => NodeJS.ProcessEnv
  readonly toolBatchWindowMs?: number
  readonly parkedRunTimeoutMs?: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isPersistedSessionState(raw: unknown): raw is PersistedSessionState {
  if (!isRecord(raw)) return false
  return (
    (raw.backend === "sdk" || raw.backend === "cli") &&
    typeof raw.agentId === "string" &&
    typeof raw.syncedCount === "number" &&
    typeof raw.historyHash === "string" &&
    typeof raw.workspace === "string"
  )
}

function parseJsonObject(raw: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!isRecord(parsed)) return undefined
    return Object.fromEntries(Object.entries(parsed))
  } catch {
    return undefined
  }
}

function parseCliUsage(raw: unknown): CliUsagePayload | undefined {
  if (!isRecord(raw)) return undefined
  return {
    inputTokens: typeof raw.inputTokens === "number" ? raw.inputTokens : undefined,
    outputTokens: typeof raw.outputTokens === "number" ? raw.outputTokens : undefined,
    cacheReadTokens: typeof raw.cacheReadTokens === "number" ? raw.cacheReadTokens : undefined,
    cacheWriteTokens: typeof raw.cacheWriteTokens === "number" ? raw.cacheWriteTokens : undefined,
    reasoningTokens: typeof raw.reasoningTokens === "number" ? raw.reasoningTokens : undefined,
  }
}

function parseModelCallUsage(raw: unknown): ModelCallCompletedUpdate["usage"] | undefined {
  if (!isRecord(raw)) return undefined
  if (
    typeof raw.inputTokens !== "number" ||
    typeof raw.outputTokens !== "number" ||
    typeof raw.cacheReadTokens !== "number" ||
    typeof raw.cacheWriteTokens !== "number"
  ) {
    return undefined
  }
  return {
    inputTokens: raw.inputTokens,
    outputTokens: raw.outputTokens,
    cacheReadTokens: raw.cacheReadTokens,
    cacheWriteTokens: raw.cacheWriteTokens,
    ...(typeof raw.reasoningTokens === "number" ? { reasoningTokens: raw.reasoningTokens } : {}),
  }
}

function parseTokenUsage(raw: unknown): TokenUsage | undefined {
  const base = parseModelCallUsage(raw)
  if (!base || !isRecord(raw)) return undefined
  const totalTokens = typeof raw.totalTokens === "number" ? raw.totalTokens : base.inputTokens + base.outputTokens
  return { ...base, totalTokens }
}

/** Whether the agent in `state` holds the start of `nonSystem`, so that only the messages after it must be sent. */
function canContinue(
  state: SessionState | undefined,
  backend: PersistedSessionState["backend"],
  workspace: string,
  nonSystem: readonly OpenAIMessage[],
): state is SessionState {
  if (state?.backend !== backend || state.workspace !== workspace) return false
  // An interrupted run leaves its messages with the agent, and the next run sends them again. Repeating that fills the
  // agent's context with copies until Cursor or OpenCode has to summarize it, so the second time starts a new agent.
  if ((state.runs ?? 0) > 1) return false
  if (nonSystem.length <= state.syncedCount || nonSystem[state.syncedCount - 1]?.role !== "assistant") return false
  return hashHistory(nonSystem.slice(0, state.syncedCount - 1)) === state.historyHash
}

function safeKey(input: string): string {
  return input.replace(/[^a-zA-Z0-9._-]/g, "_")
}

function buildCliEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const home = homedir()
  const extraPaths = [path.join(home, ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin"]
  const current = (env.PATH ?? "").split(path.delimiter).filter(Boolean)
  return { ...env, PATH: [...new Set([...extraPaths, ...current])].join(path.delimiter) }
}

function extractCliContent(content: OpenAIMessage["content"], tempFiles: string[]): string {
  if (!content) return ""
  if (typeof content === "string") return content
  const parts: string[] = []
  for (const part of content) {
    if (part.type === "text" && typeof part.text === "string") {
      parts.push(part.text)
      continue
    }
    if (part.type === "image_url" && part.image_url?.url) {
      const url = part.image_url.url
      const inline = parseDataImageUrl(url)
      if (inline) {
        const subtype = inline.mimeType.slice("image/".length)
        const ext = subtype.replace("jpeg", "jpg").replace(/[^a-zA-Z0-9]/g, "") || "png"
        const dir = path.join(tmpdir(), "opencode-cursor-images")
        mkdirSync(dir, { recursive: true })
        const filePath = path.join(dir, `${randomUUID()}.${ext}`)
        writeFileSync(filePath, Buffer.from(inline.data, "base64"))
        tempFiles.push(filePath)
        parts.push(`[Attached image file: ${filePath}]`)
      } else {
        parts.push(`[Attached image URL: ${url}]`)
      }
    }
  }
  return parts.join("\n")
}

export function createRuntime(deps: CursorRuntimeDeps) {
  const sessionStates = new Map<string, SessionState>()
  const liveAgents = new Map<string, { agent: SDKAgent; workspace: string; apiKey: string }>()
  const activeRuns = new Map<string, ActiveRun>()
  const toolBatchWindowMs = deps.toolBatchWindowMs ?? DEFAULT_TOOL_BATCH_WINDOW_MS
  const parkedRunTimeoutMs = deps.parkedRunTimeoutMs ?? DEFAULT_PARKED_RUN_TIMEOUT_MS
  const cacheRoot = deps.cacheRoot ?? (() => path.join(homedir(), ".cache", "opencode-cursor-sdk"))
  const getEnv = deps.env ?? (() => process.env)

  function storeForSession(sdk: CursorSdkModule, sessionID: string): LocalAgentStore {
    const dir = path.join(cacheRoot(), "sessions", safeKey(sessionID))
    mkdirSync(dir, { recursive: true })
    return new sdk.JsonlLocalAgentStore(dir)
  }

  async function loadSessionState(storage: CursorStorage, sessionID: string): Promise<SessionState | undefined> {
    const cached = sessionStates.get(sessionID)
    if (cached) return cached
    try {
      const raw = await storage.get(`session:${sessionID}`)
      if (isPersistedSessionState(raw)) {
        sessionStates.set(sessionID, raw)
        return raw
      }
    } catch {
      // ignore corrupt or unreadable storage entries
    }
    return undefined
  }

  function forgetSessionState(sessionID: string, storage: CursorStorage): void {
    sessionStates.delete(sessionID)
    if (storage.remove) void storage.remove(`session:${sessionID}`).catch(() => {})
  }

  function cancelActiveRun(sessionID: string, reason = "Cancelled by user"): void {
    const active = activeRuns.get(sessionID)
    if (!active) return
    activeRuns.delete(sessionID)
    active.cancelled = true
    if (active.batchTimer) clearTimeout(active.batchTimer)
    if (active.parkedTimer) clearTimeout(active.parkedTimer)
    for (const pending of active.pendingTools.values()) {
      pending.reject(new Error(reason))
    }
    active.pendingTools.clear()
    active.queuedToolCalls.length = 0
    void active.run.cancel().catch(() => {})
  }

  function flushQueuedToolCalls(active: ActiveRun): void {
    if (active.batchTimer) {
      clearTimeout(active.batchTimer)
      active.batchTimer = undefined
    }
    if (active.cancelled || active.finished || active.queuedToolCalls.length === 0) return
    if (!active.sink || active.sink.isClosed()) return

    const batch = active.queuedToolCalls.splice(0, active.queuedToolCalls.length)
    active.hadToolCalls = true
    const sink = active.sink
    active.sink = undefined
    sink.emitToolCallsAndFinish(batch)

    if (active.parkedTimer) clearTimeout(active.parkedTimer)
    active.parkedTimer = setTimeout(() => {
      if (activeRuns.get(active.sessionID) === active && active.pendingTools.size > 0) {
        cancelActiveRun(active.sessionID, "Timed out waiting for OpenCode tool result")
      }
    }, parkedRunTimeoutMs)
  }

  function buildCustomToolsBridge(
    rawTools: readonly OpenAITool[] | undefined,
    getActive: () => ActiveRun | undefined,
  ): Record<string, SDKCustomTool> {
    const result: Record<string, SDKCustomTool> = {}
    if (!rawTools) return result
    for (const t of rawTools) {
      if (t.type !== "function" || !t.function?.name) continue
      const toolName = t.function.name
      result[toolName] = {
        description: t.function.description ?? "",
        inputSchema: toSdkInputSchema(t.function.parameters),
        execute(args, toolCtx) {
          const active = getActive()
          if (!active || active.cancelled || active.finished) {
            return { content: [{ type: "text", text: "Run is no longer active." }], isError: true }
          }
          const callId = `call_${randomUUID().replace(/-/g, "").slice(0, 24)}`
          const normalizedArgs: Record<string, unknown> = { ...args }
          return new Promise<SDKCustomToolResult>((resolve, reject) => {
            const onToolAbort = () => {
              active.pendingTools.delete(callId)
              reject(new Error("Tool call cancelled"))
            }
            toolCtx.signal?.addEventListener("abort", onToolAbort, { once: true })

            active.pendingTools.set(callId, {
              id: callId,
              name: toolName,
              args: normalizedArgs,
              resolve: (res) => {
                toolCtx.signal?.removeEventListener("abort", onToolAbort)
                resolve(res)
              },
              reject: (err) => {
                toolCtx.signal?.removeEventListener("abort", onToolAbort)
                reject(err)
              },
            })

            active.queuedToolCalls.push({
              id: callId,
              name: toolName,
              args: normalizedArgs,
            })

            if (!active.batchTimer) {
              active.batchTimer = setTimeout(() => flushQueuedToolCalls(active), toolBatchWindowMs)
            }
          })
        },
      }
    }
    return result
  }

  function attachSinkToActiveRun(active: ActiveRun, sink: ActiveTurnSink): void {
    active.sink = sink
    for (const item of active.bufferedEvents.splice(0, active.bufferedEvents.length)) {
      if (item.kind === "thinking") sink.emitThinking(item.text)
      else sink.emitText(item.text)
    }
    if (active.queuedToolCalls.length > 0 && !active.batchTimer) {
      active.batchTimer = setTimeout(() => flushQueuedToolCalls(active), toolBatchWindowMs)
    }
    if (active.finished) {
      active.sink = undefined
      if (active.finishError) sink.emitErrorAndFinish(active.finishError)
      else sink.emitStopAndFinish(resolveFinalStepUsage(active.usage, active.hadToolCalls))
    }
  }

  async function pumpSdkRun(active: ActiveRun, storage: CursorStorage): Promise<void> {
    let thinkingOpen = false
    try {
      for await (const ev of active.run.stream()) {
        if (active.cancelled) break

        if (ev.type === "thinking") {
          const text = typeof ev.text === "string" ? ev.text : ""
          if (text) {
            thinkingOpen = true
            if (active.sink && !active.sink.isClosed()) active.sink.emitThinking(text)
            else active.bufferedEvents.push({ kind: "thinking", text })
          } else if (ev.thinking_duration_ms !== undefined && thinkingOpen) {
            thinkingOpen = false
            if (active.sink && !active.sink.isClosed()) active.sink.emitThinking("\n")
            else active.bufferedEvents.push({ kind: "thinking", text: "\n" })
          }
          continue
        }

        if (ev.type === "assistant" && isRecord(ev.message) && Array.isArray(ev.message.content)) {
          const text = ev.message.content
            .filter((b): b is { type: "text"; text: string } => isRecord(b) && b.type === "text" && typeof b.text === "string")
            .map((b) => b.text)
            .join("")
          if (text) {
            if (active.sink && !active.sink.isClosed()) active.sink.emitText(text)
            else active.bufferedEvents.push({ kind: "text", text })
          }
          continue
        }

        if (ev.type === "usage") {
          const parsed = parseTokenUsage(ev.usage)
          if (parsed) active.usage.latestTurn = parsed
          continue
        }

        // Cursor replaced the agent's history with its own summary. OpenCode still has all of it, so the next turn
        // starts a new agent.
        if (ev.type === "summary" && ev.status === "completed") {
          active.summarized = true
          forgetSessionState(active.sessionID, storage)
          continue
        }

        if (ev.type === "status" && ev.status === "ERROR") {
          active.finishError = typeof ev.message === "string" && ev.message ? ev.message : "Cursor SDK run failed"
        }
      }
    } catch (err) {
      if (!active.cancelled) {
        active.finishError = err instanceof Error ? err.message : String(err)
      }
    } finally {
      active.finished = true
      if (active.batchTimer) clearTimeout(active.batchTimer)
      if (active.parkedTimer) clearTimeout(active.parkedTimer)
      for (const pending of active.pendingTools.values()) {
        pending.reject(new Error("Run finished"))
      }
      active.pendingTools.clear()

      if (activeRuns.get(active.sessionID) === active) {
        activeRuns.delete(active.sessionID)
      }

      if (!active.cancelled && !active.finishError && !active.summarized) {
        const nextState: PersistedSessionState = {
          backend: "sdk",
          agentId: active.agent.agentId,
          syncedCount: active.history.length + 1,
          historyHash: hashHistory(active.history),
          workspace: active.workspace,
        }
        sessionStates.set(active.sessionID, nextState)
        void storage.set(`session:${active.sessionID}`, nextState).catch(() => {})
      }

      if (active.sink && !active.sink.isClosed()) {
        const sink = active.sink
        active.sink = undefined
        if (active.finishError) sink.emitErrorAndFinish(active.finishError)
        else sink.emitStopAndFinish(resolveFinalStepUsage(active.usage, active.hadToolCalls))
      }
    }
  }

  async function getOrCreateSdkAgent(
    sdk: CursorSdkModule,
    sessionID: string,
    workspace: string,
    apiKey: string,
    modelSelection: ModelSelection,
    state: SessionState | undefined,
    customTools: Record<string, SDKCustomTool>,
  ): Promise<{ agent: SDKAgent; isFresh: boolean }> {
    const hasTools = Object.keys(customTools).length > 0
    const enabledTools = hasTools ? ["mcp"] : []
    const cached = liveAgents.get(sessionID)

    if (
      cached &&
      cached.agent.agentId === state?.agentId &&
      cached.workspace === workspace &&
      cached.apiKey === apiKey
    ) {
      return { agent: cached.agent, isFresh: false }
    }

    if (cached) {
      liveAgents.delete(sessionID)
      cached.agent.close()
    }

    const store = storeForSession(sdk, sessionID)

    if (state) {
      try {
        const resumed = await sdk.Agent.resume(state.agentId, {
          apiKey,
          model: modelSelection,
          tools: enabledTools,
          local: { cwd: workspace, store, customTools },
        })
        liveAgents.set(sessionID, { agent: resumed, workspace, apiKey })
        return { agent: resumed, isFresh: false }
      } catch {
        // Fall through to create a fresh agent if the persisted checkpoint is missing.
      }
    }

    const created = await sdk.Agent.create({
      apiKey,
      model: modelSelection,
      tools: enabledTools,
      local: { cwd: workspace, store, customTools },
    })
    liveAgents.set(sessionID, { agent: created, workspace, apiKey })
    return { agent: created, isFresh: true }
  }

  async function handleSdkAuxiliaryRequest(
    sdk: CursorSdkModule,
    apiKey: string,
    workspace: string,
    modelSelection: ModelSelection,
    modelLabel: string,
    messages: readonly OpenAIMessage[],
    signal: AbortSignal | undefined,
  ): Promise<Response> {
    const ephDir = path.join(tmpdir(), `opencode-cursor-aux-${randomUUID()}`)
    mkdirSync(ephDir, { recursive: true })
    const store = new sdk.JsonlLocalAgentStore(ephDir)
    const cleanup = () => {
      try {
        rmSync(ephDir, { recursive: true, force: true })
      } catch {
        // ignore
      }
    }

    const systemTexts = messages
      .filter((m) => m.role === "system")
      .map((m) => extractPlainText(m.content).trim())
      .filter(Boolean)
    const nonSystem = messages.filter((m) => m.role !== "system")
    const images: SDKImage[] = []
    const promptBody = renderMessages(nonSystem, (content) => extractTextAndSdkImages(content, images))
    const prompt = (systemTexts.length > 0 ? `${systemTexts.join("\n\n")}\n\n${promptBody}` : promptBody).trim() || "Continue."

    let agent: SDKAgent
    let run: Run
    let lastModelCallUsage: TokenUsage | undefined
    try {
      agent = await sdk.Agent.create({
        apiKey,
        model: modelSelection,
        tools: [],
        local: { cwd: workspace, store },
      })
      run = await agent.send(images.length > 0 ? { text: prompt, images } : prompt, {
        onDelta: ({ update }) => {
          if (update.type === "model-call-completed" && "usage" in update) {
            const parsed = parseModelCallUsage(update.usage)
            if (parsed) lastModelCallUsage = toTokenUsageFromModelCall(parsed)
          }
        },
      })
    } catch (err) {
      cleanup()
      return jsonErrorResponse(500, err instanceof Error ? err.message : String(err))
    }

    let aborted = false
    return createTurnSseResponse(
      modelLabel,
      signal,
      () => {
        aborted = true
        void run.cancel().catch(() => {})
        agent.close()
        cleanup()
      },
      (sink) => {
        void (async () => {
          let usage: TokenUsage | undefined
          let errMsg: string | undefined
          try {
            for await (const ev of run.stream()) {
              if (aborted) break
              if (ev.type === "thinking" && typeof ev.text === "string" && ev.text) {
                sink.emitThinking(ev.text)
                continue
              }
              if (ev.type === "assistant" && isRecord(ev.message) && Array.isArray(ev.message.content)) {
                const txt = ev.message.content
                  .filter(
                    (b): b is { type: "text"; text: string } =>
                      isRecord(b) && b.type === "text" && typeof b.text === "string",
                  )
                  .map((b) => b.text)
                  .join("")
                if (txt) sink.emitText(txt)
                continue
              }
              if (ev.type === "usage") {
                const parsed = parseTokenUsage(ev.usage)
                if (parsed) usage = parsed
                continue
              }
              if (ev.type === "status" && ev.status === "ERROR") {
                errMsg = typeof ev.message === "string" && ev.message ? ev.message : "Cursor SDK request failed"
              }
            }
          } catch (err) {
            if (!aborted) errMsg = err instanceof Error ? err.message : String(err)
          } finally {
            agent.close()
            cleanup()
            if (!sink.isClosed()) {
              if (errMsg) sink.emitErrorAndFinish(errMsg)
              else sink.emitStopAndFinish(lastModelCallUsage ?? usage)
            }
          }
        })()
      },
    )
  }

  async function handleSdkRequest(input: {
    readonly sessionID: string
    readonly kind: string
    readonly workspace: string
    readonly apiKey: string
    readonly modelSelection: ModelSelection
    readonly modelLabel: string
    readonly body: OpenAIChatBody
    readonly signal: AbortSignal | undefined
    readonly storage: CursorStorage
  }): Promise<Response> {
    let sdk: CursorSdkModule
    try {
      sdk = await deps.loadSdk()
    } catch (err) {
      return jsonErrorResponse(500, err instanceof Error ? err.message : String(err))
    }

    const messages = Array.isArray(input.body.messages) ? input.body.messages : []

    if (input.kind !== "primary") {
      return handleSdkAuxiliaryRequest(
        sdk,
        input.apiKey,
        input.workspace,
        input.modelSelection,
        input.modelLabel,
        messages,
        input.signal,
      )
    }

    const nonSystem = messages.filter((m) => m.role !== "system")

    // 1. Resume a parked SDK run when OpenCode returns tool results (including hoisted media attachments).
    const existingRun = activeRuns.get(input.sessionID)
    if (existingRun && existingRun.pendingTools.size > 0) {
      const trailingTurn = matchTrailingToolTurn(nonSystem, existingRun.pendingTools)
      if (trailingTurn) {
        if (existingRun.parkedTimer) {
          clearTimeout(existingRun.parkedTimer)
          existingRun.parkedTimer = undefined
        }
        existingRun.history = nonSystem
        const toolContents = buildToolResultContents(trailingTurn, existingRun.pendingTools)

        return createTurnSseResponse(
          input.modelLabel,
          input.signal,
          () => cancelActiveRun(input.sessionID, "Cancelled by user"),
          (sink) => {
            attachSinkToActiveRun(existingRun, sink)
            const resolvedIds = new Set<string>()
            for (const toolMsg of trailingTurn.matching) {
              const id = toolMsg.tool_call_id
              if (!id) continue
              const pending = existingRun.pendingTools.get(id)
              if (!pending) continue
              existingRun.pendingTools.delete(id)
              resolvedIds.add(id)
              const content = toolContents.get(id) ?? [
                { type: "text", text: extractPlainText(toolMsg.content) || "(empty tool output)" },
              ]
              void fitToolResult(content, deps.truncateToolOutput).then(
                (fitted) => pending.resolve({ content: fitted }),
                pending.reject,
              )
            }
            // Unblock any remaining tool calls from the same batch if host skipped them. Calls still queued missed that
            // batch, so the host has not seen them yet; they go out through the sink attached above.
            const queued = new Set(existingRun.queuedToolCalls.map((call) => call.id))
            for (const [id, pending] of existingRun.pendingTools.entries()) {
              if (resolvedIds.has(id) || queued.has(id)) continue
              existingRun.pendingTools.delete(id)
              pending.resolve({
                content: [{ type: "text", text: "Tool call was skipped or cancelled by host." }],
                isError: true,
              })
            }
          },
        )
      }

      // New user prompt arrived instead of tool results — cancel the old parked run.
      cancelActiveRun(input.sessionID, "Superseded by a new user prompt")
    } else if (existingRun) {
      cancelActiveRun(input.sessionID, "Superseded by a new user prompt")
    }

    // 2. Start a new SDK turn, reusing the durable SDKAgent when conversation continues linearly.
    const prevState = await loadSessionState(input.storage, input.sessionID)
    const state = canContinue(prevState, "sdk", input.workspace, nonSystem) ? prevState : undefined

    let activeRef: ActiveRun | undefined
    const customTools = buildCustomToolsBridge(input.body.tools, () => activeRef)
    const hasCustomTools = Object.keys(customTools).length > 0

    let agent: SDKAgent
    let isFresh: boolean
    try {
      const res = await getOrCreateSdkAgent(
        sdk,
        input.sessionID,
        input.workspace,
        input.apiKey,
        input.modelSelection,
        state,
        customTools,
      )
      agent = res.agent
      isFresh = res.isFresh
    } catch (err) {
      return jsonErrorResponse(500, err instanceof Error ? err.message : String(err))
    }

    let sendPayload: { text: string; images: SDKImage[] }
    if (!isFresh && state) {
      const images: SDKImage[] = []
      const delta = renderDelta(nonSystem.slice(state.syncedCount), (content) =>
        extractTextAndSdkImages(content, images),
      )
      sendPayload = { text: delta || "Continue.", images }
      sessionStates.set(input.sessionID, { ...state, runs: (state.runs ?? 0) + 1 })
    } else {
      sendPayload = buildFreshSdkPayload(messages, hasCustomTools)
    }

    const runUsage: RunUsageTracker = {}
    let run: Run
    try {
      run = await agent.send(
        sendPayload.images.length > 0 ? { text: sendPayload.text, images: sendPayload.images } : sendPayload.text,
        {
          model: input.modelSelection,
          onDelta: ({ update }) => {
            if (update.type === "model-call-completed" && "usage" in update) {
              const parsed = parseModelCallUsage(update.usage)
              if (parsed) runUsage.lastModelCall = toTokenUsageFromModelCall(parsed)
            }
          },
          local: {
            force: true,
            customTools,
          },
        },
      )
    } catch (err) {
      return jsonErrorResponse(500, err instanceof Error ? err.message : String(err))
    }

    const active: ActiveRun = {
      sessionID: input.sessionID,
      run,
      agent,
      workspace: input.workspace,
      history: nonSystem,
      pendingTools: new Map(),
      queuedToolCalls: [],
      bufferedEvents: [],
      usage: runUsage,
      hadToolCalls: false,
      summarized: false,
      finished: false,
      cancelled: false,
    }
    activeRef = active
    activeRuns.set(input.sessionID, active)

    return createTurnSseResponse(
      input.modelLabel,
      input.signal,
      () => cancelActiveRun(input.sessionID, "Cancelled by user"),
      (sink) => {
        attachSinkToActiveRun(active, sink)
        void pumpSdkRun(active, input.storage)
      },
    )
  }

  async function handleCliFallbackRequest(input: {
    readonly bin: string
    readonly sessionID: string
    readonly agentName: string
    readonly kind: string
    readonly workspace: string
    readonly requestedModel: string
    readonly messages: readonly OpenAIMessage[]
    readonly signal: AbortSignal | undefined
    readonly storage: CursorStorage
  }): Promise<Response> {
    const tempFiles: string[] = []
    const cleanupTemp = () => {
      for (const f of tempFiles) {
        try {
          unlinkSync(f)
        } catch {
          // ignore
        }
      }
    }

    const prev = input.kind === "primary" ? await loadSessionState(input.storage, input.sessionID) : undefined
    const nonSystem = input.messages.filter((m) => m.role !== "system")

    const textOf = (content: OpenAIMessage["content"]) => extractCliContent(content, tempFiles)
    let prompt: string
    let resumeId: string | undefined
    if (input.kind !== "primary") {
      const sys = input.messages
        .filter((m) => m.role === "system")
        .map((m) => extractCliContent(m.content, tempFiles))
        .filter(Boolean)
      const bodyText = renderMessages(nonSystem, textOf)
      prompt = (sys.length > 0 ? `${sys.join("\n\n")}\n\n${bodyText}` : bodyText).trim() || "Continue."
    } else if (canContinue(prev, "cli", input.workspace, nonSystem)) {
      resumeId = prev.agentId
      prompt = renderDelta(nonSystem.slice(prev.syncedCount), textOf) || "Continue."
    } else {
      prompt = renderConversation(nonSystem, textOf) || "Hello."
    }

    const env = getEnv()
    const args = [
      "--print",
      "--trust",
      "--output-format",
      "stream-json",
      "--stream-partial-output",
      "--workspace",
      input.workspace,
      "--model",
      input.requestedModel,
    ]
    if (input.kind !== "primary" || input.agentName === "explore") args.push("--mode", "ask")
    else if (input.agentName === "plan") args.push("--mode", "plan")
    else if (env.CURSOR_AUTO_APPROVE !== "false") args.push("--force")
    if (resumeId) args.push("--resume", resumeId)

    const { spawn } = await import("node:child_process")
    const proc = spawn(input.bin, args, {
      cwd: input.workspace,
      env: buildCliEnv(env),
      stdio: ["pipe", "pipe", "pipe"],
    })
    const killProc = () => {
      if (proc.exitCode !== null || proc.killed) return
      proc.kill("SIGTERM")
      setTimeout(() => {
        if (proc.exitCode === null) proc.kill("SIGKILL")
      }, 2000)
    }
    proc.stdin?.on("error", () => {})
    proc.stdin?.end(prompt, "utf8")

    return createTurnSseResponse(
      input.requestedModel,
      input.signal,
      () => {
        killProc()
        cleanupTemp()
      },
      (sink) => {
        let lineBuf = ""
        let stderrBuf = ""
        let sawPartial = false
        let emittedContent = false
        let needsBreak = false
        let thinkingOpen = false
        let capturedId: string | undefined = resumeId
        let finished = false
        let sawToolCall = false
        let lastModelCallUsage: TokenUsage | undefined

        const handleLine = (raw: string) => {
          const trimmed = raw.trim()
          if (!trimmed) return
          const ev = parseJsonObject(trimmed)
          if (!ev) return
          if (typeof ev.session_id === "string" && ev.session_id) capturedId = ev.session_id

          if (ev.type === "thinking") {
            if (ev.subtype === "delta" && typeof ev.text === "string") {
              thinkingOpen = true
              sink.emitThinking(ev.text)
            } else if (ev.subtype === "completed" && thinkingOpen) {
              thinkingOpen = false
              sink.emitThinking("\n")
            }
            return
          }

          if (ev.type === "tool_call") {
            sawToolCall = true
            sawPartial = false
            if (ev.subtype === "completed") needsBreak = true
            return
          }

          if (ev.type === "usage" && ev.subtype === "model_call") {
            lastModelCallUsage = toSdkUsageFromCli(parseCliUsage(ev.usage))
            return
          }

          if (ev.type === "assistant") {
            const msg = isRecord(ev.message) ? ev.message : undefined
            const content = Array.isArray(msg?.content) ? msg.content : []
            const txt = content
              .filter(
                (c): c is { type: "text"; text: string } =>
                  isRecord(c) && c.type === "text" && typeof c.text === "string",
              )
              .map((c) => c.text)
              .join("")
            if (!txt) return
            const isPartial = ev.timestamp_ms !== undefined && ev.model_call_id === undefined
            if (isPartial || !sawPartial) {
              sink.emitText(needsBreak && emittedContent ? `\n\n${txt}` : txt)
              needsBreak = false
              emittedContent = true
              if (isPartial) sawPartial = true
            }
            if (!isPartial) sawPartial = false
            return
          }

          if (ev.type === "result") {
            finished = true
            cleanupTemp()
            if (ev.is_error === true) {
              sink.emitErrorAndFinish(typeof ev.result === "string" ? ev.result : "Cursor CLI error")
              return
            }
            if (input.kind === "primary" && capturedId) {
              const nextState: PersistedSessionState = {
                backend: "cli",
                agentId: capturedId,
                syncedCount: nonSystem.length + 1,
                historyHash: hashHistory(nonSystem),
                workspace: input.workspace,
              }
              sessionStates.set(input.sessionID, nextState)
              void input.storage.set(`session:${input.sessionID}`, nextState).catch(() => {})
            }
            const turnUsage = toSdkUsageFromCli(parseCliUsage(ev.usage))
            sink.emitStopAndFinish(lastModelCallUsage ?? (sawToolCall ? undefined : turnUsage))
          }
        }

        proc.stdout?.on("data", (chunk: Buffer) => {
          lineBuf += chunk.toString("utf8")
          let idx = lineBuf.indexOf("\n")
          while (idx !== -1) {
            handleLine(lineBuf.slice(0, idx))
            lineBuf = lineBuf.slice(idx + 1)
            idx = lineBuf.indexOf("\n")
          }
        })
        proc.stderr?.on("data", (chunk: Buffer) => {
          stderrBuf += chunk.toString("utf8")
        })
        proc.on("error", (err) => {
          cleanupTemp()
          if (!sink.isClosed()) sink.emitErrorAndFinish(err.message)
        })
        proc.on("close", (code) => {
          if (lineBuf.trim()) handleLine(lineBuf)
          cleanupTemp()
          if (!sink.isClosed()) {
            if (!finished) sink.emitErrorAndFinish(stderrBuf.trim() || `cursor-agent exited with code ${code}`)
            else sink.emitStopAndFinish()
          }
        })
      },
    )
  }

  function handleSessionDeleted(sessionID: string, storage: CursorStorage): void {
    cancelActiveRun(sessionID, "Session deleted")
    const cached = liveAgents.get(sessionID)
    if (cached) {
      liveAgents.delete(sessionID)
      cached.agent.close()
    }
    forgetSessionState(sessionID, storage)
  }

  function dispose(): void {
    for (const sid of [...activeRuns.keys()]) {
      cancelActiveRun(sid, "Cursor plugin unloaded")
    }
    for (const entry of liveAgents.values()) {
      entry.agent.close()
    }
    liveAgents.clear()
    sessionStates.clear()
  }

  return {
    handleSdkRequest,
    handleCliFallbackRequest,
    cancelActiveRun,
    handleSessionDeleted,
    dispose,
    hasActiveRun: (sessionID: string) => activeRuns.has(sessionID),
  }
}
