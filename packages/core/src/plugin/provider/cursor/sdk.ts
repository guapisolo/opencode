export * as CursorSDK from "./sdk.js"

export type SDKJsonPrimitive = string | number | boolean | null
export type SDKJsonValue = SDKJsonPrimitive | { [key: string]: SDKJsonValue } | SDKJsonValue[]

export interface ModelParameterValue {
  id: string
  value: string
}

export interface ModelVariant {
  params: ModelParameterValue[]
  displayName: string
  description?: string
  isDefault?: boolean
  isMaxMode?: boolean
}

export interface ModelListItem {
  id: string
  displayName: string
  description?: string
  aliases?: string[]
  variants?: ModelVariant[]
}

export interface ModelSelection {
  id: string
  params?: ModelParameterValue[]
  maxMode?: boolean
}

export type SDKImage =
  | { url: string }
  | { data: string; mimeType: string }

export interface SDKUserMessage {
  text: string
  images?: SDKImage[]
}

export type SDKCustomToolContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType?: string }

export type SDKCustomToolResult =
  | string
  | SDKJsonValue
  | {
      content: SDKCustomToolContent[]
      isError?: boolean
      structuredContent?: Record<string, SDKJsonValue>
    }

export interface SDKCustomToolContext {
  toolCallId?: string
  sessionId?: string
  signal?: AbortSignal
}

export interface SDKCustomTool {
  description?: string
  inputSchema?: Record<string, SDKJsonValue>
  execute: (
    args: Record<string, SDKJsonValue>,
    context: SDKCustomToolContext,
  ) => SDKCustomToolResult | Promise<SDKCustomToolResult>
}

export interface TokenUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  totalTokens: number
  reasoningTokens?: number
}

export interface ModelCallCompletedUpdate {
  type: "model-call-completed"
  modelCallId: string
  usage: {
    inputTokens: number
    outputTokens: number
    cacheReadTokens: number
    cacheWriteTokens: number
    reasoningTokens?: number
  }
}

export type InteractionUpdate = ModelCallCompletedUpdate | { type: string; [key: string]: unknown }

export type SDKMessage =
  | { type: "thinking"; text: string; thinking_duration_ms?: number }
  | { type: "assistant"; message: { role: "assistant"; content: Array<{ type: string; text?: string }> } }
  | { type: "usage"; usage: TokenUsage }
  | { type: "status"; status: string; message?: string }
  | { type: string; [key: string]: unknown }

export interface Run {
  stream(): AsyncIterable<SDKMessage>
  cancel(): Promise<void>
}

export interface LocalAgentStore {}

export interface LocalAgentOptions {
  cwd?: string
  store?: LocalAgentStore
  customTools?: Record<string, SDKCustomTool>
}

export interface AgentOptions {
  apiKey?: string
  model?: ModelSelection
  tools?: string[]
  local?: LocalAgentOptions
}

export interface SendOptions {
  model?: ModelSelection
  onDelta?: (args: { update: InteractionUpdate }) => void | Promise<void>
  local?: {
    force?: boolean
    customTools?: Record<string, SDKCustomTool>
  }
}

export interface SDKAgent {
  readonly agentId: string
  send(message: string | SDKUserMessage, options?: SendOptions): Promise<Run>
  close(): void
}

export interface CursorSdkModule {
  readonly Agent: {
    create(options?: AgentOptions): Promise<SDKAgent>
    resume(agentId: string, options?: Partial<AgentOptions>): Promise<SDKAgent>
  }
  readonly Cursor: {
    readonly models: {
      list(options?: { apiKey?: string }): Promise<ModelListItem[]>
    }
  }
  readonly JsonlLocalAgentStore: new (dir: string) => LocalAgentStore
}

export type PackageInstaller = (pkg: string) => Promise<{ readonly directory: string }>

const importLoader = () => import("#cursor-sdk")

// Loaded on first use, so opencode starts without loading or installing @cursor/sdk.
let cached: Promise<CursorSdkModule> | undefined

export function load(install?: PackageInstaller): Promise<CursorSdkModule> {
  cached ??= importLoader()
    .then((loader) => loader.loadCursorSdk(install))
    .catch((cause) => {
      // Let the next request retry, for example after @cursor/sdk is installed.
      cached = undefined
      throw cause instanceof Error
        ? cause
        : new Error("Cursor SDK isn't installed. Install @cursor/sdk to use Cursor with an API key.", { cause })
    })
  return cached
}
