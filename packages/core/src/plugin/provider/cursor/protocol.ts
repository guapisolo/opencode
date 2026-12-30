import { createHash, randomUUID } from "node:crypto"
import type {
  ModelCallCompletedUpdate,
  SDKCustomToolContent,
  SDKCustomToolResult,
  SDKImage,
  SDKJsonValue,
  TokenUsage,
} from "./sdk.js"

export type OpenAITool = {
  type?: string
  function?: {
    name: string
    description?: string
    parameters?: Record<string, unknown>
  }
}

export type OpenAIMessagePart = {
  type?: string
  text?: string
  image_url?: { url?: string }
  video_url?: { url?: string }
  input_audio?: { data?: string; format?: string }
  file?: { filename?: string; file_data?: string }
}

export type OpenAIMessage = {
  role: string
  content?: string | OpenAIMessagePart[] | null
  tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }>
  tool_call_id?: string
}

export type OpenAIChatBody = {
  model?: string
  messages?: OpenAIMessage[]
  tools?: OpenAITool[]
  stream?: boolean
}

export type CliUsagePayload = {
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  reasoningTokens?: number
}

export type RunUsageTracker = {
  lastModelCall?: TokenUsage
  latestTurn?: TokenUsage
}

export type QueuedToolCall = {
  id: string
  name: string
  args: Record<string, unknown>
}

export type PendingToolCall = QueuedToolCall & {
  resolve: (result: SDKCustomToolResult) => void
  reject: (err: Error) => void
}

export type ActiveTurnSink = {
  emitThinking: (text: string) => void
  emitText: (text: string) => void
  emitToolCallsAndFinish: (calls: QueuedToolCall[]) => void
  emitStopAndFinish: (usage?: TokenUsage) => void
  emitErrorAndFinish: (message: string) => void
  isClosed: () => boolean
}

export type ExtractedToolAttachment =
  | { readonly kind: "image"; readonly label?: string; readonly data: string; readonly mimeType: string }
  | { readonly kind: "note"; readonly label?: string; readonly text: string }

export type TrailingToolTurn = {
  readonly matching: OpenAIMessage[]
  readonly attachments: ExtractedToolAttachment[]
  readonly systemUpdates: string[]
}

// Cursor shows the model only the path of a file it wrote when the text of a tool result is longer than this.
const MAX_TOOL_RESULT_BYTES = 40_000
// Leaves room for OpenCode's note about the cut.
const CUT_TOOL_RESULT_BYTES = 39_000

const DATA_IMAGE_URL = /^data:(image\/[a-zA-Z0-9+.-]+);base64,([\s\S]+)$/i
const FILE_EXTENSION = /\.[a-z0-9]{1,8}$/i
const SSE_ENCODER = new TextEncoder()
const SSE_DONE_BYTES = SSE_ENCODER.encode("data: [DONE]\n\n")

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function decodeChatBody(raw: unknown): OpenAIChatBody | undefined {
  if (!isRecord(raw)) return undefined
  const model = typeof raw.model === "string" ? raw.model : undefined
  const stream = typeof raw.stream === "boolean" ? raw.stream : undefined
  const messages = Array.isArray(raw.messages) ? raw.messages.filter(isOpenAIMessage) : undefined
  const tools = Array.isArray(raw.tools) ? raw.tools.filter(isOpenAITool) : undefined
  return { model, stream, messages, tools }
}

function isOpenAIMessage(value: unknown): value is OpenAIMessage {
  return isRecord(value) && typeof value.role === "string"
}

function isOpenAITool(value: unknown): value is OpenAITool {
  return isRecord(value)
}

function sanitizeJsonObject(raw: Record<string, unknown>): Record<string, SDKJsonValue> {
  const out: Record<string, SDKJsonValue> = {}
  for (const [k, v] of Object.entries(raw)) {
    if (v === undefined || k === "$schema") continue
    out[k] = sanitizeJsonValue(v)
  }
  return out
}

export function sanitizeJsonValue(val: unknown): SDKJsonValue {
  if (val === null || typeof val === "string" || typeof val === "boolean") return val
  if (typeof val === "number") return Number.isFinite(val) ? val : 0
  if (Array.isArray(val)) return val.map(sanitizeJsonValue)
  if (isRecord(val)) return sanitizeJsonObject(val)
  return String(val)
}

export function toSdkInputSchema(raw: Record<string, unknown> | undefined): Record<string, SDKJsonValue> {
  if (!raw || !isRecord(raw)) return { type: "object", properties: {} }
  const normalized = sanitizeJsonObject(raw)
  if (normalized.type !== "object") normalized.type = "object"
  if (!isRecord(normalized.properties)) normalized.properties = {}
  return normalized
}

export function parseDataImageUrl(url: string): { readonly mimeType: string; readonly data: string } | undefined {
  const match = DATA_IMAGE_URL.exec(url)
  if (!match) return undefined
  const data = match[2].replace(/\s+/g, "")
  if (!data) return undefined
  return { mimeType: match[1].toLowerCase(), data }
}

/** Returns a message's text and adds its images to `images`, leaving a numbered note where each one was. */
export function extractTextAndSdkImages(content: OpenAIMessage["content"], images: SDKImage[]): string {
  if (!content) return ""
  if (typeof content === "string") return content
  return content
    .flatMap((part) => {
      if (part.type === "text" && typeof part.text === "string") return [part.text]
      const url = part.type === "image_url" ? part.image_url?.url : undefined
      if (!url) return []
      const inline = parseDataImageUrl(url)
      if (!inline && !/^https?:\/\//i.test(url)) return []
      images.push(inline ? { mimeType: inline.mimeType, data: inline.data } : { url })
      return [`[Attached image ${images.length}]`]
    })
    .join("\n")
}

export function extractPlainText(content: OpenAIMessage["content"]): string {
  if (!content) return ""
  if (typeof content === "string") return content
  return content
    .filter((p): p is OpenAIMessagePart & { text: string } => p.type === "text" && typeof p.text === "string")
    .map((p) => p.text)
    .join("\n")
}

export function toTokenUsageFromModelCall(u: ModelCallCompletedUpdate["usage"]): TokenUsage {
  return {
    inputTokens: u.inputTokens,
    outputTokens: u.outputTokens,
    cacheReadTokens: u.cacheReadTokens,
    cacheWriteTokens: u.cacheWriteTokens,
    totalTokens: u.inputTokens + u.outputTokens,
    ...(u.reasoningTokens !== undefined ? { reasoningTokens: u.reasoningTokens } : {}),
  }
}

export function toSdkUsageFromCli(u: CliUsagePayload | undefined): TokenUsage | undefined {
  if (!u) return undefined
  const promptTokens = (u.inputTokens ?? 0) + (u.cacheReadTokens ?? 0) + (u.cacheWriteTokens ?? 0)
  const outputTokens = u.outputTokens ?? 0
  return {
    inputTokens: promptTokens,
    outputTokens,
    cacheReadTokens: u.cacheReadTokens ?? 0,
    cacheWriteTokens: u.cacheWriteTokens ?? 0,
    totalTokens: promptTokens + outputTokens,
    ...(u.reasoningTokens !== undefined ? { reasoningTokens: u.reasoningTokens } : {}),
  }
}

export function resolveFinalStepUsage(usage: RunUsageTracker, hadToolCalls: boolean): TokenUsage | undefined {
  // Report the final single model call's usage so OpenCode tracks true context
  // occupancy instead of the cumulative multi-step turn total from turn-ended.
  if (usage.lastModelCall) return usage.lastModelCall
  if (!hadToolCalls) return usage.latestTurn
  return undefined
}

export function formatOpenAIUsageFromSdk(u: TokenUsage | undefined): Record<string, unknown> | undefined {
  if (!u) return undefined
  const promptTokens = u.inputTokens ?? 0
  const completionTokens = u.outputTokens ?? 0
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: u.totalTokens ?? promptTokens + completionTokens,
    prompt_tokens_details: {
      cached_tokens: u.cacheReadTokens ?? 0,
      cache_write_tokens: u.cacheWriteTokens ?? 0,
    },
    completion_tokens_details: {
      reasoning_tokens: u.reasoningTokens ?? 0,
    },
  }
}

export function isWrappedSystemUpdate(text: string): boolean {
  const trimmed = text.trim()
  return trimmed.startsWith("<system-update>") && trimmed.endsWith("</system-update>")
}

function isNonFileMediaPart(part: OpenAIMessagePart | undefined): boolean {
  if (!part) return false
  if (part.type === "image_url") return typeof part.image_url?.url === "string" && part.image_url.url.length > 0
  if (part.type === "video_url") return typeof part.video_url?.url === "string" && part.video_url.url.length > 0
  if (part.type === "input_audio") return typeof part.input_audio?.data === "string" && part.input_audio.data.length > 0
  return false
}

function argsMentionLabel(args: Record<string, unknown>, label: string): boolean {
  for (const value of Object.values(args)) {
    if (typeof value === "string" && (value === label || value.includes(label))) return true
  }
  return false
}

function looksLikeAttachmentLabel(
  label: string,
  toolMessages: readonly OpenAIMessage[],
  pendingTools: ReadonlyMap<string, Pick<PendingToolCall, "args">>,
): boolean {
  if (!label || label.includes("\n") || label.includes("\r")) return false
  if (toolMessages.some((msg) => extractPlainText(msg.content).includes(label))) return true
  for (const msg of toolMessages) {
    if (!msg.tool_call_id) continue
    const pending = pendingTools.get(msg.tool_call_id)
    if (pending && argsMentionLabel(pending.args, label)) return true
  }
  if (!/\s/.test(label)) return true
  return FILE_EXTENSION.test(label.trim())
}

/**
 * Matches the synthetic `role: "user"` attachment message OpenAI Chat lowering
 * (`packages/ai/src/protocols/openai-chat.ts`) appends right after `role: "tool"`
 * messages whenever a tool returns media (images, video, audio, or PDFs).
 * Returns `undefined` for genuine user prompts or steers so interruptions still cancel.
 */
function parseSyntheticToolAttachments(
  msg: OpenAIMessage,
  toolMessages: readonly OpenAIMessage[],
  pendingTools: ReadonlyMap<string, Pick<PendingToolCall, "args">>,
): { readonly attachments: ExtractedToolAttachment[]; readonly systemUpdates: string[] } | undefined {
  if (msg.role !== "user" || !Array.isArray(msg.content) || msg.content.length === 0) return undefined

  const attachments: ExtractedToolAttachment[] = []
  const systemUpdates: string[] = []
  let mediaCount = 0
  let pendingLabel: string | undefined

  for (let i = 0; i < msg.content.length; i++) {
    const part = msg.content[i]
    if (!part) return undefined

    if (part.type === "text" && typeof part.text === "string") {
      if (pendingLabel !== undefined) return undefined
      if (isWrappedSystemUpdate(part.text)) {
        systemUpdates.push(part.text.trim())
        continue
      }
      if (
        isNonFileMediaPart(msg.content[i + 1]) &&
        looksLikeAttachmentLabel(part.text, toolMessages, pendingTools)
      ) {
        pendingLabel = part.text
        continue
      }
      return undefined
    }

    if (part.type === "image_url" && typeof part.image_url?.url === "string" && part.image_url.url.length > 0) {
      mediaCount++
      const label = pendingLabel
      pendingLabel = undefined
      const inline = parseDataImageUrl(part.image_url.url)
      if (inline) {
        attachments.push({ kind: "image", label, data: inline.data, mimeType: inline.mimeType })
      } else {
        attachments.push({ kind: "note", label, text: `[Attached image URL: ${part.image_url.url}]` })
      }
      continue
    }

    if (part.type === "video_url" && typeof part.video_url?.url === "string" && part.video_url.url.length > 0) {
      mediaCount++
      const label = pendingLabel
      pendingLabel = undefined
      attachments.push({ kind: "note", label, text: `[Attached video${label ? `: ${label}` : ""}]` })
      continue
    }

    if (part.type === "input_audio" && typeof part.input_audio?.data === "string" && part.input_audio.data.length > 0) {
      mediaCount++
      const label = pendingLabel
      pendingLabel = undefined
      attachments.push({ kind: "note", label, text: `[Attached audio${label ? `: ${label}` : ""}]` })
      continue
    }

    if (part.type === "file" && typeof part.file?.file_data === "string" && part.file.file_data.length > 0) {
      if (pendingLabel !== undefined) return undefined
      mediaCount++
      const filename = part.file.filename
      attachments.push({ kind: "note", label: filename, text: `[Attached file${filename ? `: ${filename}` : ""}]` })
      continue
    }

    return undefined
  }

  if (pendingLabel !== undefined || mediaCount === 0) return undefined
  return { attachments, systemUpdates }
}

function collectTrailingToolMessages(nonSystem: readonly OpenAIMessage[], endIndex: number): OpenAIMessage[] {
  const trailing: OpenAIMessage[] = []
  for (let i = endIndex; i >= 0; i--) {
    const msg = nonSystem[i]
    if (msg?.role === "tool") trailing.unshift(msg)
    else break
  }
  return trailing
}

export function matchTrailingToolTurn(
  nonSystem: readonly OpenAIMessage[],
  pendingTools: ReadonlyMap<string, Pick<PendingToolCall, "args">>,
): TrailingToolTurn | undefined {
  if (nonSystem.length === 0 || pendingTools.size === 0) return undefined
  const lastIndex = nonSystem.length - 1
  const last = nonSystem[lastIndex]

  if (last?.role === "tool") {
    const trailing = collectTrailingToolMessages(nonSystem, lastIndex)
    const matching = trailing.filter((m) => m.tool_call_id !== undefined && pendingTools.has(m.tool_call_id))
    if (matching.length === 0) return undefined
    return { matching, attachments: [], systemUpdates: [] }
  }

  if (last?.role === "user" && lastIndex >= 1 && nonSystem[lastIndex - 1]?.role === "tool") {
    const trailing = collectTrailingToolMessages(nonSystem, lastIndex - 1)
    const matching = trailing.filter((m) => m.tool_call_id !== undefined && pendingTools.has(m.tool_call_id))
    if (matching.length === 0) return undefined
    const parsed = parseSyntheticToolAttachments(last, matching, pendingTools)
    if (!parsed) return undefined
    return { matching, attachments: parsed.attachments, systemUpdates: parsed.systemUpdates }
  }

  return undefined
}

export function buildToolResultContents(
  turn: TrailingToolTurn,
  pendingTools: ReadonlyMap<string, Pick<PendingToolCall, "args">>,
): Map<string, SDKCustomToolContent[]> {
  const result = new Map<string, SDKCustomToolContent[]>()
  const plainTexts = new Map<string, string>()

  for (const toolMsg of turn.matching) {
    const id = toolMsg.tool_call_id
    if (!id) continue
    const text = extractPlainText(toolMsg.content)
    plainTexts.set(id, text)
    result.set(id, [{ type: "text", text: text || "(empty tool output)" }])
  }

  const fallbackId = turn.matching.at(-1)?.tool_call_id

  for (const attachment of turn.attachments) {
    const targetId = resolveAttachmentTargetId(attachment.label, turn.matching, plainTexts, pendingTools) ?? fallbackId
    if (!targetId) continue
    const blocks = result.get(targetId)
    if (!blocks) continue
    if (attachment.kind === "image") {
      blocks.push({ type: "image", data: attachment.data, mimeType: attachment.mimeType })
    } else {
      blocks.push({ type: "text", text: attachment.text })
    }
  }

  if (fallbackId && turn.systemUpdates.length > 0) {
    const blocks = result.get(fallbackId)
    if (blocks) {
      for (const update of turn.systemUpdates) {
        blocks.push({ type: "text", text: update })
      }
    }
  }

  return result
}

/** Cuts a tool result Cursor would hide from the model. `truncate` keeps the start and end and saves the full text. */
export async function fitToolResult(
  content: SDKCustomToolContent[],
  truncate: (text: string, maxBytes: number) => Promise<string>,
): Promise<SDKCustomToolContent[]> {
  const text = content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n\n")
  if (Buffer.byteLength(text) <= MAX_TOOL_RESULT_BYTES) return content
  return [
    { type: "text", text: await truncate(text, CUT_TOOL_RESULT_BYTES) },
    ...content.filter((part) => part.type !== "text"),
  ]
}

function resolveAttachmentTargetId(
  label: string | undefined,
  matching: readonly OpenAIMessage[],
  plainTexts: ReadonlyMap<string, string>,
  pendingTools: ReadonlyMap<string, Pick<PendingToolCall, "args">>,
): string | undefined {
  if (matching.length === 1) return matching[0]?.tool_call_id
  if (!label) return undefined
  for (const msg of matching) {
    const id = msg.tool_call_id
    if (id && (plainTexts.get(id) ?? "").includes(label)) return id
  }
  for (const msg of matching) {
    const id = msg.tool_call_id
    const pending = id ? pendingTools.get(id) : undefined
    if (id && pending && argsMentionLabel(pending.args, label)) return id
  }
  return undefined
}

/**
 * Identifies the text of a history. Compaction, undo and turns on another model all change it, sometimes without
 * changing how many messages it has.
 */
export function hashHistory(messages: readonly OpenAIMessage[]): string {
  const text = messages.map((msg) => [msg.role, extractPlainText(msg.content), msg.tool_call_id, msg.tool_calls])
  return createHash("sha256").update(JSON.stringify(text)).digest("hex")
}

function isToolAttachments(messages: readonly OpenAIMessage[], index: number): boolean {
  const msg = messages[index]
  if (!msg || messages[index - 1]?.role !== "tool") return false
  return parseSyntheticToolAttachments(msg, collectTrailingToolMessages(messages, index - 1), new Map()) !== undefined
}

/**
 * Renders messages as labeled text with each tool call's name and arguments. OpenCode's compaction already bounds the
 * history it sends, so nothing is shortened here.
 */
export function renderMessages(
  messages: readonly OpenAIMessage[],
  textOf: (content: OpenAIMessage["content"]) => string = extractPlainText,
): string {
  return messages
    .flatMap((msg, index) => {
      const text = textOf(msg.content).trim()
      if (msg.role === "tool") return [`[tool result ${msg.tool_call_id ?? ""}]\n${text || "(empty tool output)"}`]
      return [
        ...(text ? [`[${isToolAttachments(messages, index) ? "tool attachments" : msg.role}]\n${text}`] : []),
        // Past tense, so the model reads these as history rather than as a syntax for calling tools.
        ...(msg.tool_calls ?? []).map(
          (call) =>
            `[${msg.role} called ${call.function?.name ?? ""}, ${call.id ?? ""}]\n${call.function?.arguments ?? ""}`,
        ),
      ]
    })
    .join("\n\n")
}

/**
 * Renders messages a Cursor agent has not seen as one prompt, because Cursor accepts a single user message. A trailing
 * user message stays the prompt and the rest becomes labeled history.
 */
export function renderConversation(
  messages: readonly OpenAIMessage[],
  textOf: (content: OpenAIMessage["content"]) => string = extractPlainText,
): string {
  const last = messages.at(-1)
  const prompt = last?.role === "user" && !isToolAttachments(messages, messages.length - 1) ? last : undefined
  const history = renderMessages(prompt ? messages.slice(0, -1) : messages, textOf)
  const request = prompt ? textOf(prompt.content).trim() : "Continue from where the conversation above stopped."
  if (!history) return prompt ? request : ""
  return `<prior_conversation>\n${history}\n</prior_conversation>\n\n${request}`.trim()
}

/** Renders what was added since a resumed agent last replied. Prompts alone need no labels. */
export function renderDelta(
  messages: readonly OpenAIMessage[],
  textOf: (content: OpenAIMessage["content"]) => string = extractPlainText,
): string {
  if (messages.some((msg) => msg.role !== "user")) return renderConversation(messages, textOf)
  return messages
    .map((msg) => textOf(msg.content).trim())
    .filter(Boolean)
    .join("\n\n")
}

export function buildFreshSdkPayload(
  messages: readonly OpenAIMessage[],
  hasCustomTools: boolean,
): { text: string; images: SDKImage[] } {
  const systemTexts = messages
    .filter((m) => m.role === "system")
    .map((m) => extractPlainText(m.content).trim())
    .filter(Boolean)
  const nonSystem = messages.filter((m) => m.role !== "system")
  const sections: string[] = []

  if (systemTexts.length > 0) {
    const toolNote = hasCustomTools
      ? "\n\nIMPORTANT: All workspace operations (reading, editing, shell commands, skills, subagents, Code Mode, etc.) MUST use the custom MCP tools provided in this session. Follow the host instructions below."
      : ""
    sections.push(`<opencode_host_instructions>${toolNote}\n${systemTexts.join("\n\n")}\n</opencode_host_instructions>`)
  }

  const images: SDKImage[] = []
  const conversation = renderConversation(nonSystem, (content) => extractTextAndSdkImages(content, images))
  if (conversation) sections.push(conversation)

  return { text: sections.join("\n\n").trim() || "Continue.", images }
}

function sseBytes(payload: unknown): Uint8Array {
  return SSE_ENCODER.encode(`data: ${JSON.stringify(payload)}\n\n`)
}

export function jsonErrorResponse(status: number, message: string): Response {
  return new Response(JSON.stringify({ error: { message, type: "cursor_error" } }), {
    status,
    headers: { "content-type": "application/json" },
  })
}

export function createTurnSseResponse(
  modelLabel: string,
  signal: AbortSignal | undefined,
  onAbortOrCancel: () => void,
  onSinkReady: (sink: ActiveTurnSink) => void,
): Response {
  const completionId = `chatcmpl-cursor-${randomUUID()}`
  const created = Math.floor(Date.now() / 1000)
  let cleanFinish = false

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false
      let emittedRole = false

      const emitChunk = (
        delta: Record<string, unknown>,
        finishReason: string | null = null,
        usage?: Record<string, unknown>,
      ) => {
        if (closed) return
        const outDelta = emittedRole ? delta : { role: "assistant", ...delta }
        emittedRole = true
        controller.enqueue(
          sseBytes({
            id: completionId,
            object: "chat.completion.chunk",
            created,
            model: modelLabel,
            choices: [{ index: 0, delta: outDelta, finish_reason: finishReason }],
            ...(usage ? { usage } : {}),
          }),
        )
      }

      const closeStream = () => {
        if (closed) return
        closed = true
        cleanFinish = true
        signal?.removeEventListener("abort", onAbort)
        try {
          controller.enqueue(SSE_DONE_BYTES)
          controller.close()
        } catch {
          // already closed
        }
      }

      const onAbort = () => {
        if (closed) return
        closed = true
        onAbortOrCancel()
        try {
          controller.close()
        } catch {
          // ignore
        }
      }

      signal?.addEventListener("abort", onAbort, { once: true })

      const sink: ActiveTurnSink = {
        emitThinking(text) {
          if (text) emitChunk({ reasoning_content: text })
        },
        emitText(text) {
          if (text) emitChunk({ content: text })
        },
        emitToolCallsAndFinish(calls) {
          if (closed) return
          const toolCallsDelta = calls.map((c, idx) => ({
            index: idx,
            id: c.id,
            type: "function",
            function: {
              name: c.name,
              arguments: JSON.stringify(c.args ?? {}),
            },
          }))
          emitChunk({ tool_calls: toolCallsDelta }, "tool_calls")
          closeStream()
        },
        emitStopAndFinish(usage) {
          if (closed) return
          emitChunk({}, "stop", formatOpenAIUsageFromSdk(usage))
          closeStream()
        },
        emitErrorAndFinish(message) {
          if (closed) return
          emitChunk({ content: `\n\n[Cursor error] ${message}` }, "stop")
          closeStream()
        },
        isClosed() {
          return closed
        },
      }

      onSinkReady(sink)
    },
    cancel() {
      if (!cleanFinish) onAbortOrCancel()
    },
  })

  return new Response(stream, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
    },
  })
}
