import { define } from "@opencode/plugin/effect/plugin"
import { Provider } from "@opencode/schema/provider"
import { Npm } from "@opencode/util/npm"
import { Effect, FiberHandle, Option, Semaphore, Stream } from "effect"
import { Environment } from "../../../environment/index.js"
import { ToolOutput } from "../../../tool-output.js"
import type { PluginInternal } from "../../internal.js"
import { activeCredential } from "../credential-settings.js"
import {
  buildFallbackModels,
  discoverCatalog,
  findCursorAgent,
  INTEGRATION_ID,
  PROVIDER_ID,
  type CachedCatalog,
} from "./catalog.js"
import { decodeChatBody, jsonErrorResponse } from "./protocol.js"
import { createRuntime, type CursorStorage } from "./runtime.js"
import { CursorSDK, type CursorSdkModule, type ModelSelection } from "./sdk.js"

export const ID = "opencode.provider.cursor"

export interface CursorPluginDeps {
  readonly loadSdk?: () => Promise<CursorSdkModule>
  readonly findCursorAgent?: () => string | undefined
  readonly env?: () => NodeJS.ProcessEnv
  readonly cacheRoot?: () => string
  readonly toolBatchWindowMs?: number
  readonly parkedRunTimeoutMs?: number
}

export const make = (deps: CursorPluginDeps = {}) =>
  define({
    id: ID,
    effect: Effect.fn("Cursor.Plugin")(function* (ctx) {
      // Cursor local agents and `cursor-agent` require local process/filesystem access.
      const environment = yield* Effect.serviceOption(Environment.Service)
      const remote = Option.isSome(environment) && !environment.value.local
      if (remote) return

      const npm = Option.getOrUndefined(yield* Effect.serviceOption(Npm.Service))
      const context = yield* Effect.context<never>()
      const run = Effect.runPromiseWith(context)
      const env = deps.env ?? (() => process.env)
      const resolveBin = deps.findCursorAgent ?? (() => findCursorAgent(env()))
      const loadSdk = deps.loadSdk ?? (() => CursorSDK.load(npm ? (pkg) => run(npm.add(pkg)) : undefined))

      const storage: CursorStorage = {
        get: (key) => run(ctx.storage.get(key)),
        set: (key, value) => run(ctx.storage.set(key, value)),
        remove: (key) => run(ctx.storage.remove(key)),
      }

      const toolOutput = yield* ToolOutput.Service
      const runtime = createRuntime({
        loadSdk,
        truncateToolOutput: (text, maxBytes) =>
          run(ToolOutput.truncateText(toolOutput, text, { maxLines: Infinity, maxBytes })),
        cacheRoot: deps.cacheRoot,
        env,
        toolBatchWindowMs: deps.toolBatchWindowMs,
        parkedRunTimeoutMs: deps.parkedRunTimeoutMs,
      })
      yield* Effect.addFinalizer(() => Effect.sync(() => runtime.dispose()))

      yield* ctx.integration.transform((editor) => {
        editor.update(INTEGRATION_ID, (integration) => {
          integration.name = "Cursor"
        })
        editor.method.update({
          integrationID: INTEGRATION_ID,
          method: { type: "key", label: "Cursor API key" },
        })
        editor.method.update({
          integrationID: INTEGRATION_ID,
          method: { type: "env", names: ["CURSOR_API_KEY", "GROK_BUILD_API_KEY"] },
        })
      })

      const resolveApiKey = Effect.fnUntraced(function* () {
        const active = yield* activeCredential(ctx, INTEGRATION_ID)
        if (active.credential?.type === "key" && active.credential.key) return active.credential.key
        const currentEnv = env()
        return currentEnv.CURSOR_API_KEY || currentEnv.GROK_BUILD_API_KEY || undefined
      })

      const initialApiKey = yield* resolveApiKey()
      const initialBin = initialApiKey ? undefined : resolveBin()
      const state: { catalog: CachedCatalog; cliAvailable: boolean } = {
        catalog: {
          fetchedAt: 0,
          source: "fallback",
          models: buildFallbackModels(),
          selections: new Map(),
        },
        cliAvailable: initialBin !== undefined,
      }

      const refreshLock = Semaphore.makeUnsafe(1)
      const refreshHandle = yield* FiberHandle.make<void, never>()

      const refreshCatalog = (force = false) =>
        refreshLock.withPermit(
          Effect.gen(function* () {
            const apiKey = yield* resolveApiKey()
            const bin = apiKey ? undefined : resolveBin()
            const nextCliAvailable = !apiKey && bin !== undefined
            if (!apiKey && !bin) {
              const changed = state.cliAvailable || state.catalog.source !== "fallback"
              state.cliAvailable = false
              state.catalog = {
                fetchedAt: 0,
                source: "fallback",
                models: buildFallbackModels(),
                selections: new Map(),
              }
              if (changed) yield* ctx.provider.reload()
              return
            }
            const next = yield* Effect.promise(() =>
              discoverCatalog({
                apiKey,
                bin,
                previous: force ? undefined : state.catalog,
                loadSdk,
                env: env(),
              }),
            )
            const changed = state.cliAvailable !== nextCliAvailable || next !== state.catalog
            state.cliAvailable = nextCliAvailable
            state.catalog = next
            if (changed) yield* ctx.provider.reload()
          }),
        )

      yield* ctx.provider.transform((editor) => {
        editor.add({
          info: {
            ...Provider.Info.empty(PROVIDER_ID),
            name: "Cursor",
            integrationID: INTEGRATION_ID,
            activation: state.cliAvailable ? "enabled" : "auto",
            package: "@opencode/ai/providers/openai-compatible",
            compatibility: {
              reasoningField: "reasoning_content",
              streamUsage: true,
            },
            settings: {
              baseURL: "http://cursor.local/v1",
              apiKey: "cursor-local",
              headerTimeout: false,
              chunkTimeout: false,
            },
          },
          models: state.catalog.models,
        })
      })

      // Only probe Cursor models in the background when credentials or the local CLI exist.
      if (initialApiKey || initialBin) {
        yield* FiberHandle.run(refreshHandle, refreshCatalog(true))
      }

      yield* ctx.event
        .subscribe({ types: ["credential.updated", "credential.switched", "session.deleted"] })
        .pipe(
          Stream.runForEach((event) => {
            if (event.type === "session.deleted") {
              return Effect.sync(() => runtime.handleSessionDeleted(event.data.sessionID, storage))
            }
            if (event.data.integrationID !== INTEGRATION_ID) return Effect.void
            return FiberHandle.run(refreshHandle, refreshCatalog(true)).pipe(Effect.asVoid)
          }),
          Effect.forkScoped({ startImmediately: true }),
        )

      yield* ctx.session.hook(
        "http.request",
        (event) =>
          Effect.gen(function* () {
            const rawBody = yield* Effect.tryPromise({
              try: () => event.request.clone().json(),
              catch: () => undefined,
            }).pipe(Effect.orElseSucceed(() => undefined))
            const body = decodeChatBody(rawBody)
            if (!body) {
              event.response = jsonErrorResponse(400, "Invalid JSON request body for Cursor provider.")
              return
            }

            const session = yield* ctx.session.get({ sessionID: event.sessionID }).pipe(Effect.option)
            const workspace = Option.isSome(session) ? session.value.location.directory : ctx.location.directory

            const apiKey = yield* resolveApiKey()
            if (apiKey) {
              if (state.catalog.source !== "sdk") {
                yield* refreshCatalog(false)
              }
              const modelId = String(event.model.id)
              const variantId = event.model.variant ? String(event.model.variant) : ""
              const selection: ModelSelection = state.catalog.selections.get(`${modelId}#${variantId}`) ??
                state.catalog.selections.get(`${modelId}#`) ?? {
                  id: modelId === "auto" ? "default" : modelId,
                }

              event.response = yield* Effect.promise(() =>
                runtime.handleSdkRequest({
                  sessionID: event.sessionID,
                  kind: event.kind,
                  workspace,
                  apiKey,
                  modelSelection: selection,
                  modelLabel: body.model || modelId,
                  body,
                  signal: event.request.signal,
                  storage,
                }),
              )
              return
            }

            const bin = resolveBin()
            if (!bin) {
              event.response = jsonErrorResponse(
                401,
                "Cursor is not connected. Run `/connect` and select Cursor to add your API key, or install and sign in to `cursor-agent`.",
              )
              return
            }

            event.response = yield* Effect.promise(() =>
              runtime.handleCliFallbackRequest({
                bin,
                sessionID: event.sessionID,
                agentName: String(event.agent),
                kind: event.kind,
                workspace,
                requestedModel: body.model || String(event.model.id),
                messages: Array.isArray(body.messages) ? body.messages : [],
                signal: event.request.signal,
                storage,
              }),
            )
          }),
        { providerID: PROVIDER_ID },
      )
    }),
  } satisfies PluginInternal.InternalPlugin)

export const CursorPlugin = make()
