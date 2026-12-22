export * as ProjectIsolation from "./isolation.js"

import path from "path"
import type { Entry } from "@opencode/schema/config"
import { Project } from "@opencode/schema/project"
import { FSUtil } from "@opencode/util/fs-util"
import type { Global } from "@opencode/util/global"
import { comparablePath, containsDirectory, sameDirectory } from "@opencode/util/path"
import { Effect } from "effect"

export type NdaStatus = "none" | "lifted" | "isolated"

export interface Classification {
  readonly isolated: boolean
  readonly roots: ReadonlyArray<string>
  /**
   * True when isolation applies at or above the project root (not exclusively from a strict subdirectory
   * inside the project worktree), so sibling worktrees or clones of the same non-global project share scope.
   */
  readonly projectLevel: boolean
}

export interface ScopeIdentity {
  readonly projectID?: Project.ID
  readonly classification: Classification
}

export interface ClassifyOptions {
  readonly directory: string
  readonly projectDirectory?: string
  readonly isolatedProjects?: ReadonlyArray<string>
  readonly resolvedIsolatedRoots?: ReadonlyArray<string>
  readonly local?: boolean
  readonly ndaCache?: Map<string, boolean>
}

export interface ScopeInput extends ClassifyOptions {
  readonly projectID?: Project.ID
  readonly canonicalDirectory?: string
}

const NDA_FILES = ["CLAUDE.md", "AGENTS.md"] as const
const FENCE_OPEN = /^[ \t]*(`{3,}|~{3,})(.*)$/
const FENCE_CLOSE = /^[ \t]*(`{3,}|~{3,})[ \t]*$/
const ATX_HEADING = /^(#{1,6})(?:[ \t]+|$)/
const NDA_HEADING = /^(#{1,6})[ \t]+NDA[ \t]*$/
const STATUS_LINE = /^[ \t]*-[ \t]*状态[ \t]*[:：][ \t]*(.*)$/

/** Parses CLAUDE.md / AGENTS.md content for unfenced `# NDA` sections; fails closed on ambiguous status. */
export function parseNdaContent(content: string): NdaStatus {
  const sections: string[][] = []
  let fence: { readonly char: string; readonly length: number } | undefined
  let active: { readonly level: number; readonly lines: string[] } | undefined

  for (const line of content.split(/\r?\n/)) {
    if (fence) {
      const close = line.match(FENCE_CLOSE)
      if (close && close[1][0] === fence.char && close[1].length >= fence.length) fence = undefined
      continue
    }

    const open = line.match(FENCE_OPEN)
    if (open) {
      const marker = open[1]
      const info = open[2] ?? ""
      if (marker[0] !== "`" || !info.includes("`")) {
        fence = { char: marker[0], length: marker.length }
        continue
      }
    }

    const nda = line.match(NDA_HEADING)
    if (nda) {
      if (active) sections.push(active.lines)
      active = { level: nda[1].length, lines: [] }
      continue
    }

    if (active) {
      const heading = line.match(ATX_HEADING)
      if (heading && heading[1].length <= active.level) {
        sections.push(active.lines)
        active = undefined
        continue
      }
      active.lines.push(line)
    }
  }

  if (active) sections.push(active.lines)
  if (sections.length === 0) return "none"

  return sections.every(isLiftedSection) ? "lifted" : "isolated"
}

/** Collects `isolated_projects` additively across all config documents so project config cannot weaken global rules. */
export function configuredPaths(entries: ReadonlyArray<Entry>): ReadonlyArray<string> {
  return entries.flatMap((entry) => (entry.type === "document" ? (entry.info.isolated_projects ?? []) : []))
}

export function expandHome(input: string, home: string): string {
  const trimmed = input.trim()
  if (!trimmed) return ""
  if (trimmed === "~") return home
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) return path.join(home, trimmed.slice(2))
  return trimmed
}

export const resolveConfiguredRoots = Effect.fn("ProjectIsolation.resolveConfiguredRoots")(function* (
  fs: FSUtil.Interface,
  home: string,
  paths: ReadonlyArray<string>,
  local = true,
): Effect.fn.Return<ReadonlyArray<string>> {
  const expanded = paths
    .map((item) => expandHome(item, home))
    .filter((item) => item.length > 0 && isAbsoluteInput(item))
  const resolved = yield* Effect.forEach(expanded, (item) => resolvePath(fs, item, local), { concurrency: 8 })
  return Array.from(new Set(resolved))
})

export const classifyDirectory = Effect.fn("ProjectIsolation.classifyDirectory")(function* (
  fs: FSUtil.Interface,
  global: Global.Interface,
  options: ClassifyOptions,
): Effect.fn.Return<Classification> {
  if (!options.directory.trim()) return { isolated: false, roots: [], projectLevel: false }
  const local = options.local !== false
  const resolvedDir = yield* resolvePath(fs, options.directory, local)
  const resolvedProjectDir = options.projectDirectory
    ? yield* resolvePath(fs, options.projectDirectory, local)
    : undefined
  const configuredRoots =
    options.resolvedIsolatedRoots ??
    (yield* resolveConfiguredRoots(fs, global.home, options.isolatedProjects ?? [], local))

  const matchedConfig = configuredRoots.filter((root) => containsDirectory(root, resolvedDir))
  const ndaRoots = local
    ? yield* findNdaRoots(fs, resolvedDir, resolvedProjectDir, options.ndaCache)
    : ([] as string[])
  const roots = Array.from(new Set([...matchedConfig, ...ndaRoots]))
  if (roots.length === 0) return { isolated: false, roots: [], projectLevel: false }

  const insideProject = resolvedProjectDir !== undefined && containsDirectory(resolvedProjectDir, resolvedDir)
  const projectLevel =
    !insideProject || roots.some((root) => containsDirectory(root, resolvedProjectDir))
  return { isolated: true, roots, projectLevel }
})

export const classifyScope = Effect.fn("ProjectIsolation.classifyScope")(function* (
  fs: FSUtil.Interface,
  global: Global.Interface,
  input: ScopeInput,
): Effect.fn.Return<ScopeIdentity> {
  const local = input.local !== false
  const configuredRoots =
    input.resolvedIsolatedRoots ??
    (yield* resolveConfiguredRoots(fs, global.home, input.isolatedProjects ?? [], local))

  const directoryClassification = input.directory
    ? yield* classifyDirectory(fs, global, {
        directory: input.directory,
        projectDirectory: input.projectDirectory,
        resolvedIsolatedRoots: configuredRoots,
        local,
        ndaCache: input.ndaCache,
      })
    : { isolated: false, roots: [], projectLevel: false }

  // Linked worktrees or clones of a non-global project inherit isolation from the project's canonical checkout.
  const canonical = input.projectID !== Project.ID.global ? (input.canonicalDirectory ?? input.projectDirectory) : undefined
  if (!canonical) return { projectID: input.projectID, classification: directoryClassification }

  const resolvedCanonical = yield* resolvePath(fs, canonical, local)
  const resolvedDir = input.directory ? yield* resolvePath(fs, input.directory, local) : undefined
  if (resolvedDir !== undefined && containsDirectory(resolvedCanonical, resolvedDir)) {
    return { projectID: input.projectID, classification: directoryClassification }
  }

  const canonicalClassification = yield* classifyDirectory(fs, global, {
    directory: canonical,
    resolvedIsolatedRoots: configuredRoots,
    local,
    ndaCache: input.ndaCache,
  })
  if (!canonicalClassification.isolated) {
    return { projectID: input.projectID, classification: directoryClassification }
  }

  const roots = Array.from(new Set([...directoryClassification.roots, ...canonicalClassification.roots]))
  return {
    projectID: input.projectID,
    classification: {
      isolated: true,
      roots,
      projectLevel: directoryClassification.projectLevel || canonicalClassification.projectLevel,
    },
  }
})

/**
 * One-way isolation wall:
 * - Public targets are accessible to every caller.
 * - Isolated targets are blocked for public callers and for other isolated projects.
 */
export function canAccess(caller: ScopeIdentity, target: ScopeIdentity): boolean {
  if (!target.classification.isolated) return true
  if (!caller.classification.isolated) return false
  if (caller.classification.roots.some((root) => target.classification.roots.includes(root))) return true
  return (
    caller.projectID !== undefined &&
    caller.projectID === target.projectID &&
    caller.projectID !== Project.ID.global &&
    caller.classification.projectLevel &&
    target.classification.projectLevel
  )
}

function isLiftedSection(lines: ReadonlyArray<string>): boolean {
  const statuses = lines.flatMap((line) => {
    const match = line.match(STATUS_LINE)
    return match ? [match[1].trim()] : []
  })
  if (statuses.length === 0) return false
  return statuses.every((status) => status.startsWith("已解除") && !status.includes("生效中"))
}

function isAbsoluteInput(input: string): boolean {
  return path.isAbsolute(FSUtil.windowsPath(input)) || path.posix.isAbsolute(input)
}

function normalizeLexical(input: string): string {
  const normalized = path.posix.normalize(input.trim().replaceAll("\\", "/"))
  return comparablePath(normalized)
}

const resolvePath = (fs: FSUtil.Interface, input: string, local: boolean): Effect.Effect<string> =>
  local ? fs.resolve(input).pipe(Effect.map(comparablePath)) : Effect.succeed(normalizeLexical(input))

const findNdaRoots = Effect.fnUntraced(function* (
  fs: FSUtil.Interface,
  directory: string,
  projectDirectory: string | undefined,
  cache?: Map<string, boolean>,
): Effect.fn.Return<string[]> {
  const stop =
    projectDirectory !== undefined && containsDirectory(projectDirectory, directory) ? projectDirectory : directory
  const roots: string[] = []
  let current = directory

  while (true) {
    const isolated = yield* hasActiveNdaInDir(fs, current, cache)
    if (isolated) roots.push(current)
    if (sameDirectory(stop, current)) break
    const parent = comparablePath(path.dirname(current))
    if (sameDirectory(parent, current)) break
    current = parent
  }

  return roots
})

const hasActiveNdaInDir = Effect.fnUntraced(function* (
  fs: FSUtil.Interface,
  directory: string,
  cache?: Map<string, boolean>,
): Effect.fn.Return<boolean> {
  const cached = cache?.get(directory)
  if (cached !== undefined) return cached

  let isolated = false
  for (const name of NDA_FILES) {
    const status = yield* readNdaFile(fs, path.join(directory, name))
    if (status === "isolated") {
      isolated = true
      break
    }
  }

  cache?.set(directory, isolated)
  return isolated
})

const readNdaFile = Effect.fnUntraced(function* (
  fs: FSUtil.Interface,
  filepath: string,
): Effect.fn.Return<NdaStatus> {
  return yield* fs.readFileString(filepath).pipe(
    Effect.map(parseNdaContent),
    Effect.catch((error) => {
      const code =
        error.reason.cause instanceof Error && "code" in error.reason.cause ? error.reason.cause.code : undefined
      if (error.reason._tag === "NotFound" || code === "ENOTDIR") return Effect.succeed("none" as const)
      // Fail closed on unreadable instruction files unless the path is a directory rather than a regular file.
      return fs.isDir(filepath).pipe(Effect.map((isDir) => (isDir ? ("none" as const) : ("isolated" as const))))
    }),
  )
})
