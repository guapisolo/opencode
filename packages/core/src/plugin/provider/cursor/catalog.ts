import { existsSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import { Integration } from "@opencode/schema/integration"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import type { CursorSdkModule, ModelListItem, ModelParameterValue, ModelSelection, ModelVariant } from "./sdk.js"

export const PROVIDER_ID = Provider.ID.make("cursor")
export const INTEGRATION_ID = Integration.ID.make("cursor")
export const MODELS_CACHE_TTL_MS = 10 * 60 * 1000

const EFFORT_PARAM_IDS = new Set(["reasoning_effort", "effort", "reasoning"])
const EFFORT_SUFFIXES = ["extra-high", "xhigh", "minimal", "medium", "none", "low", "high", "max"] as const
const EFFORT_RANK: Record<string, number> = {
  none: 0,
  minimal: 1,
  low: 2,
  medium: 3,
  high: 4,
  xhigh: 5,
  "extra-high": 5,
  max: 6,
}

export type CachedCatalog = {
  readonly fetchedAt: number
  readonly source: "sdk" | "cli" | "fallback"
  readonly models: Model.Info[]
  readonly selections: Map<string, ModelSelection>
}

export function stripZeroWidth(text: string): string {
  return text.replace(/[\u200B-\u200D\uFEFF]/g, "").trim()
}

export function parseContextTokens(val: string | undefined): number {
  if (!val) return 200_000
  const m = /^(\d+(?:\.\d+)?)\s*([km])$/i.exec(val.trim())
  if (!m) return 200_000
  const n = Number(m[1])
  return m[2].toLowerCase() === "m" ? Math.round(n * 1_000_000) : Math.round(n * 1_000)
}

export function formatContextTag(val: string): string {
  const m = /^(\d+(?:\.\d+)?)\s*([km])$/i.exec(val.trim())
  if (!m) return val.toUpperCase()
  return `${m[1]}${m[2].toUpperCase()}`
}

export function normalizeEffort(val: string): string {
  return val === "extra-high" ? "xhigh" : val
}

function paramValue(params: readonly ModelParameterValue[] | undefined, id: string): string | undefined {
  return params?.find((p) => p.id === id)?.value
}

function effortParamValue(params: readonly ModelParameterValue[] | undefined): string | undefined {
  if (!params) return undefined
  for (const p of params) {
    if (EFFORT_PARAM_IDS.has(p.id)) return p.value
  }
  return undefined
}

export function buildSdkCatalog(rawModels: readonly ModelListItem[]): {
  models: Model.Info[]
  selections: Map<string, ModelSelection>
} {
  const models: Model.Info[] = []
  const selections = new Map<string, ModelSelection>()
  const baseReleaseMs = Date.now()
  let order = 0

  for (const raw of rawModels) {
    const rawDisplay = stripZeroWidth(raw.displayName || raw.id)
    const rawVariants: readonly ModelVariant[] =
      raw.variants && raw.variants.length > 0
        ? raw.variants
        : [{ params: [], displayName: rawDisplay, isDefault: true }]

    const contextValues = [...new Set(rawVariants.map((v) => paramValue(v.params, "context") ?? ""))]
    contextValues.sort((a, b) => parseContextTokens(a) - parseContextTokens(b))
    const hasMultiContext = contextValues.length > 1
    const minContext = contextValues[0]

    type Bucket = {
      contextVal: string
      fast: boolean
      variants: ModelVariant[]
    }
    const buckets = new Map<string, Bucket>()
    for (const v of rawVariants) {
      const contextVal = paramValue(v.params, "context") ?? ""
      const fast = paramValue(v.params, "fast") === "true"
      const bKey = `${contextVal}::${fast ? "fast" : "std"}`
      let bucket = buckets.get(bKey)
      if (!bucket) {
        bucket = { contextVal, fast, variants: [] }
        buckets.set(bKey, bucket)
      }
      bucket.variants.push(v)
    }

    const baseSlug = raw.id === "default" ? "auto" : raw.id

    const orderedBuckets = [...buckets.values()].sort((a, b) => {
      const ca = parseContextTokens(a.contextVal)
      const cb = parseContextTokens(b.contextVal)
      if (ca !== cb) return ca - cb
      return (a.fast ? 1 : 0) - (b.fast ? 1 : 0)
    })

    for (const bucket of orderedBuckets) {
      const isExtraContext = hasMultiContext && bucket.contextVal !== minContext
      const stdId = isExtraContext ? `${baseSlug}-${bucket.contextVal.toLowerCase()}` : baseSlug
      const modelIdStr = bucket.fast ? `${stdId}-fast` : stdId
      const hasStandardSibling = bucket.fast && buckets.has(`${bucket.contextVal}::std`)

      const thinkingValues = [
        ...new Set(bucket.variants.map((v) => paramValue(v.params, "thinking")).filter(Boolean)),
      ]
      const effortValues = [...new Set(bucket.variants.map((v) => effortParamValue(v.params)).filter(Boolean))]
      const hasThinkingToggle = thinkingValues.length > 1
      const hasEffortChoices = effortValues.length > 1

      const sortedVariants = [...bucket.variants].sort((a, b) => {
        const ta = paramValue(a.params, "thinking") === "true" ? 1 : 0
        const tb = paramValue(b.params, "thinking") === "true" ? 1 : 0
        if (ta !== tb) return ta - tb
        const ea = effortParamValue(a.params)
        const eb = effortParamValue(b.params)
        return (ea ? (EFFORT_RANK[ea] ?? 99) : 3) - (eb ? (EFFORT_RANK[eb] ?? 99) : 3)
      })

      const ocVariants: Model.Variant[] = []
      const variantSelections = new Map<string, ModelSelection>()

      if (sortedVariants.length > 1) {
        for (const v of sortedVariants) {
          const eff = effortParamValue(v.params)
          const think = paramValue(v.params, "thinking")
          const vid =
            hasEffortChoices && hasThinkingToggle
              ? think === "true"
                ? `${eff ? normalizeEffort(eff) : "default"}-thinking`
                : eff
                  ? normalizeEffort(eff)
                  : "default"
              : hasEffortChoices
                ? eff
                  ? normalizeEffort(eff)
                  : "medium"
                : hasThinkingToggle
                  ? think === "true"
                    ? "thinking"
                    : "standard"
                  : stripZeroWidth(v.displayName || "default")
                      .toLowerCase()
                      .replace(/\s+/g, "-")
          if (variantSelections.has(vid)) continue
          const sel: ModelSelection = { id: raw.id, params: v.params }
          variantSelections.set(vid, sel)
          ocVariants.push({ id: Model.VariantID.make(vid) })
        }
      }

      const defaultRawVariant =
        sortedVariants.find((v) => v.isDefault) ??
        sortedVariants.find(
          (v) => effortParamValue(v.params) === "high" && paramValue(v.params, "thinking") !== "false",
        ) ??
        sortedVariants.find((v) => effortParamValue(v.params) === "high") ??
        sortedVariants.find((v) => effortParamValue(v.params) === "medium") ??
        sortedVariants[0]

      let defaultVariantId: string | undefined
      if (ocVariants.length > 0 && defaultRawVariant) {
        for (const [vid, sel] of variantSelections.entries()) {
          if (sel.params === defaultRawVariant.params) {
            defaultVariantId = vid
            break
          }
        }
        defaultVariantId ??= ocVariants[0]?.id
      }

      const defaultSelection: ModelSelection = {
        id: raw.id,
        ...(defaultRawVariant?.params?.length ? { params: defaultRawVariant.params } : {}),
      }
      selections.set(`${modelIdStr}#`, defaultSelection)
      for (const [vid, sel] of variantSelections.entries()) {
        selections.set(`${modelIdStr}#${vid}`, sel)
      }

      const ctxTag = isExtraContext ? ` ${formatContextTag(bucket.contextVal)}` : ""
      const fastTag = bucket.fast && !hasStandardSibling ? " Fast" : ""
      const displayName = `${rawDisplay}${ctxTag}${fastTag}`.trim()
      const contextLimit = parseContextTokens(bucket.contextVal || undefined)

      models.push({
        ...Model.Info.default(PROVIDER_ID, Model.ID.make(modelIdStr)),
        modelID: Model.ID.make(modelIdStr),
        name: displayName,
        family: Model.Family.make(stdId),
        capabilities: {
          tools: true,
          input: ["text", "image"],
          output: ["text"],
        },
        variants: ocVariants,
        time: { released: baseReleaseMs - order++ * 1000 },
        limit: { context: contextLimit, output: 65_536 },
        ...(hasStandardSibling || defaultVariantId
          ? {
              experimental: {
                ...(hasStandardSibling
                  ? { speed: { base: Model.ID.make(stdId), id: "fast", faster: true } }
                  : {}),
                ...(defaultVariantId ? { defaultVariant: Model.VariantID.make(defaultVariantId) } : {}),
              },
            }
          : {}),
      })
    }
  }

  return { models, selections }
}

export function buildChildEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const home = homedir()
  const extraPaths = [path.join(home, ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin"]
  const current = (env.PATH ?? "").split(path.delimiter).filter(Boolean)
  return { ...env, PATH: [...new Set([...extraPaths, ...current])].join(path.delimiter) }
}

export function findCursorAgent(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env.CURSOR_AGENT_BIN && existsSync(env.CURSOR_AGENT_BIN)) return env.CURSOR_AGENT_BIN
  const home = homedir()
  const candidates = [
    path.join(home, ".local", "bin", "cursor-agent"),
    "/opt/homebrew/bin/cursor-agent",
    "/usr/local/bin/cursor-agent",
    path.join(home, ".local", "bin", "agent"),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  for (const dir of (env.PATH ?? "").split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(dir, "cursor-agent")
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

export function parseRawCliModelId(rawId: string): { base: string; effort: string | null; fast: boolean } {
  let work = rawId
  let fast = false
  if (work.endsWith("-fast")) {
    fast = true
    work = work.slice(0, -5)
  }
  if (work.endsWith("-thinking")) {
    const prefix = work.slice(0, -9)
    for (const eff of EFFORT_SUFFIXES) {
      if (prefix.endsWith(`-${eff}`)) {
        return { base: `${prefix.slice(0, -(eff.length + 1))}-thinking`, effort: eff, fast }
      }
    }
  }
  for (const eff of EFFORT_SUFFIXES) {
    if (work.endsWith(`-${eff}`)) {
      return { base: work.slice(0, -(eff.length + 1)), effort: eff, fast }
    }
  }
  return { base: work, effort: null, fast }
}

export function cleanCliDisplayName(label: string): string {
  let name = stripZeroWidth(label)
  const noZdr = /\(NO ZDR\)\s*$/i.test(name)
  name = name.replace(/\s*\(NO ZDR\)\s*$/i, "")
  name = name.replace(/\s*\((?:current,\s*)?default\)\s*$/i, "")
  name = name.replace(/\s*\(current\)\s*$/i, "")
  name = name.replace(/\s+Fast$/i, "")
  const thinking = /\s+Thinking$/i.test(name)
  name = name.replace(/\s+Thinking$/i, "")
  name = name.replace(/\s+No Thinking$/i, "")
  name = name.replace(/\s+(Extra High|Minimal|Medium|None|Low|High|Max)$/i, "")
  if (thinking) name = `${name} Thinking`
  if (noZdr) name = `${name} (NO ZDR)`
  return name.trim() || label
}

export function inferContextFromLabel(label: string): number {
  if (/\b1M\b/i.test(label)) return 1_000_000
  if (/\b500K\b/i.test(label)) return 500_000
  if (/\b300K\b/i.test(label)) return 300_000
  if (/\b256K\b/i.test(label)) return 256_000
  return 200_000
}

export function parseCliModelsOutput(stdout: string): Model.Info[] {
  const entries: Array<{ id: string; label: string; order: number }> = []
  let order = 0
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = stripZeroWidth(rawLine)
    if (!line || !line.includes(" - ") || line.startsWith("Tip:")) continue
    const sep = line.indexOf(" - ")
    const id = line.slice(0, sep).trim()
    const label = line.slice(sep + 3).trim()
    if (!id || !label || id.includes(" ")) continue
    entries.push({ id, label, order: order++ })
  }
  if (entries.length === 0) return buildFallbackModels()

  type GroupItem = { rawId: string; effort: string | null; label: string; order: number }
  const groups = new Map<string, { base: string; fast: boolean; firstOrder: number; items: GroupItem[] }>()
  for (const entry of entries) {
    const parsed = parseRawCliModelId(entry.id)
    const key = `${parsed.base}::${parsed.fast ? "fast" : "std"}`
    let group = groups.get(key)
    if (!group) {
      group = { base: parsed.base, fast: parsed.fast, firstOrder: entry.order, items: [] }
      groups.set(key, group)
    }
    group.items.push({ rawId: entry.id, effort: parsed.effort, label: entry.label, order: entry.order })
  }

  const baseReleaseMs = Date.now()
  const models: Model.Info[] = []
  for (const group of groups.values()) {
    const hasStandardSibling = group.fast && groups.has(`${group.base}::std`)
    const modelIdStr = group.fast ? `${group.base}-fast` : group.base
    const items = [...group.items].sort(
      (a, b) => (a.effort ? (EFFORT_RANK[a.effort] ?? 99) : 3) - (b.effort ? (EFFORT_RANK[b.effort] ?? 99) : 3),
    )
    const hasMultiple = items.length > 1
    const variants: Model.Variant[] = []
    let defaultItem = items[0]
    if (!defaultItem) continue
    if (hasMultiple) {
      defaultItem =
        items.find((i) => i.effort === null) ??
        items.find((i) => i.effort === "high") ??
        items.find((i) => i.effort === "medium") ??
        defaultItem
      for (const item of items) {
        const variantName = item.effort ? normalizeEffort(item.effort) : "medium"
        if (variants.some((v) => v.id === variantName)) continue
        variants.push({ id: Model.VariantID.make(variantName), body: { model: item.rawId } })
      }
    }
    const defaultVariantName = hasMultiple
      ? defaultItem.effort
        ? normalizeEffort(defaultItem.effort)
        : "medium"
      : undefined
    const baseName = cleanCliDisplayName(defaultItem.label)
    const displayName = group.fast && !hasStandardSibling ? `${baseName} Fast` : baseName
    const contextLimit = Math.max(...items.map((i) => inferContextFromLabel(i.label)))
    models.push({
      ...Model.Info.default(PROVIDER_ID, Model.ID.make(modelIdStr)),
      modelID: Model.ID.make(defaultItem.rawId),
      name: displayName,
      family: Model.Family.make(group.base),
      capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
      variants,
      time: { released: baseReleaseMs - group.firstOrder * 1000 },
      limit: { context: contextLimit, output: 65_536 },
      ...(hasStandardSibling || defaultVariantName
        ? {
            experimental: {
              ...(hasStandardSibling
                ? { speed: { base: Model.ID.make(group.base), id: "fast", faster: true } }
                : {}),
              ...(defaultVariantName ? { defaultVariant: Model.VariantID.make(defaultVariantName) } : {}),
            },
          }
        : {}),
    })
  }
  return models
}

export function buildFallbackModels(): Model.Info[] {
  const now = Date.now()
  return [
    {
      ...Model.Info.default(PROVIDER_ID, Model.ID.make("auto")),
      name: "Auto",
      time: { released: now },
      limit: { context: 200_000, output: 65_536 },
    },
    {
      ...Model.Info.default(PROVIDER_ID, Model.ID.make("composer-2.5")),
      name: "Composer 2.5",
      time: { released: now - 1000 },
      limit: { context: 200_000, output: 65_536 },
    },
  ]
}

async function runCliModels(bin: string, env: NodeJS.ProcessEnv): Promise<Model.Info[]> {
  const { spawn } = await import("node:child_process")
  return new Promise<Model.Info[]>((resolve) => {
    const proc = spawn(bin, ["models"], { env: buildChildEnv(env), stdio: ["ignore", "pipe", "pipe"] })
    let stdout = ""
    const timer = setTimeout(() => {
      proc.kill("SIGTERM")
      resolve(buildFallbackModels())
    }, 15_000)
    proc.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8")
    })
    proc.on("error", () => {
      clearTimeout(timer)
      resolve(buildFallbackModels())
    })
    proc.on("close", (code) => {
      clearTimeout(timer)
      resolve(code === 0 ? parseCliModelsOutput(stdout) : buildFallbackModels())
    })
  })
}

export async function discoverCatalog(options: {
  readonly apiKey: string | undefined
  readonly bin: string | undefined
  readonly previous?: CachedCatalog
  readonly loadSdk: () => Promise<CursorSdkModule>
  readonly env?: NodeJS.ProcessEnv
  readonly now?: () => number
}): Promise<CachedCatalog> {
  const now = options.now ?? Date.now
  const desiredSource: "sdk" | "cli" = options.apiKey ? "sdk" : "cli"
  if (
    options.previous &&
    options.previous.source === desiredSource &&
    now() - options.previous.fetchedAt < MODELS_CACHE_TTL_MS
  ) {
    return options.previous
  }

  if (options.apiKey) {
    try {
      const sdk = await options.loadSdk()
      const rawModels = await sdk.Cursor.models.list({ apiKey: options.apiKey })
      if (rawModels.length > 0) {
        const built = buildSdkCatalog(rawModels)
        return { fetchedAt: now(), source: "sdk", models: built.models, selections: built.selections }
      }
    } catch {
      // Fall through to CLI or fallback models if SDK is unavailable or listing fails.
    }
  }

  if (options.bin) {
    const models = await runCliModels(options.bin, options.env ?? process.env)
    return { fetchedAt: now(), source: "cli", models, selections: new Map() }
  }

  return { fetchedAt: now(), source: "fallback", models: buildFallbackModels(), selections: new Map() }
}
