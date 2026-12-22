export * as Project from "./project.js"

import { Cache, Context, Duration, Effect, Layer, Option, Schedule, Schema, Scope } from "effect"
import { ChildProcess } from "effect/process"
import { and, asc, desc, eq, gte, isNotNull, isNull, lt, lte, ne, sql } from "drizzle-orm"
import { type ParseError, parse } from "jsonc-parser"
import path, { type PlatformPath } from "path"
import { AbsolutePath } from "./schema.js"
import { Bus } from "./bus.js"
import { ConfigVariable } from "./config/variable.js"
import { Database } from "./database/database.js"
import { EnvironmentHost } from "./environment/host.js"
import { Worktree } from "@opencode/schema/worktree"
import { FSUtil } from "@opencode/util/fs-util"
import { sameDirectory } from "@opencode/util/path"
import { isRecord } from "@opencode/util/record"
import { Git } from "./git.js"
import { AppProcess } from "@opencode/util/process"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Global } from "@opencode/util/global"
import { Hash } from "@opencode/util/hash"
import { ProjectSchema } from "./project/schema.js"
import { ProjectTable, upsertProject, visibleProject } from "./project/sql.js"
import { KV } from "./kv.js"
import { ProjectIcon } from "./project/icon.js"
import { WorktreeTable } from "./worktree/sql.js"

export const ID = ProjectSchema.ID
export type ID = ProjectSchema.ID

export const Vcs = ProjectSchema.Vcs
export type Vcs = ProjectSchema.Vcs

export const Current = ProjectSchema.Current
export type Current = ProjectSchema.Current

export const Info = ProjectSchema.Info
export interface Info extends Schema.Schema.Type<typeof Info> {}

export const UpdateInput = ProjectSchema.UpdateInput
export type UpdateInput = ProjectSchema.UpdateInput

export class NotFoundError extends Schema.TaggedError<NotFoundError>()("Project.NotFoundError", {
  projectID: ID,
}) {}

export interface Resolved {
  readonly previous?: ID
  readonly id: ID
  readonly directory: AbsolutePath
  // This checkout's main directory; the stored project canonical may be another clone.
  readonly canonical: AbsolutePath
  readonly vcs?: Vcs
}

/**
 * Returns the direct child directory of the deepest configured container strictly
 * enclosing `directory`, or `undefined` when `directory` is a container root or outside all containers.
 */
export function containerBoundary(
  directory: AbsolutePath,
  containers: readonly AbsolutePath[],
  rules: Pick<PlatformPath, "isAbsolute" | "join" | "relative" | "resolve" | "sep"> = path,
): AbsolutePath | undefined {
  const target = rules.resolve(directory)
  const matches = containers.flatMap((container) => {
    const root = rules.resolve(container)
    const relative = rules.relative(root, target)
    if (!relative || rules.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${rules.sep}`))
      return []
    const sep = relative.indexOf(rules.sep)
    const first = sep === -1 ? relative : relative.slice(0, sep)
    return [{ root, boundary: AbsolutePath.make(rules.join(root, first)) }]
  })
  return matches.reduce<(typeof matches)[number] | undefined>(
    (best, match) => (!best || match.root.length > best.root.length ? match : best),
    undefined,
  )?.boundary
}

function expandContainerPath(entry: string, home: string) {
  const trimmed = entry.trim()
  if (!trimmed) return undefined
  const normalized = FSUtil.windowsPath(trimmed)
  const expanded =
    normalized === "~"
      ? home
      : normalized.startsWith("~/") || (process.platform === "win32" && normalized.startsWith("~\\"))
        ? path.join(home, normalized.slice(2))
        : normalized
  if (!path.isAbsolute(expanded)) return undefined
  return path.resolve(expanded)
}

function parseContainers(text: string): readonly string[] | undefined {
  const errors: ParseError[] = []
  const parsed: unknown = parse(ConfigVariable.substituteEnv(text), errors, { allowTrailingComma: true })
  if (errors.length || !isRecord(parsed) || !Array.isArray(parsed.project_containers)) return undefined
  return parsed.project_containers.filter((item): item is string => typeof item === "string")
}

// Keep this filesystem-only; permission checks use it and should not execute VCS commands.
export const root = Effect.fn("Project.root")(
  function* (
    fs: { readonly exists: (path: string) => Effect.Effect<boolean, unknown> },
    input: AbsolutePath,
    markers: readonly string[] = [".git", ".hg"],
    rules: Pick<PlatformPath, "dirname" | "join"> = path,
    stop?: AbsolutePath,
  ) {
    for (let current: string = input; ; current = rules.dirname(current)) {
      for (const marker of markers) {
        if (yield* fs.exists(rules.join(current, marker))) return AbsolutePath.make(current)
      }
      if (stop && sameDirectory(stop, current)) return undefined
      if (rules.dirname(current) === current) return undefined
    }
  },
  Effect.orElseSucceed(() => undefined),
)

// An independent Project key keeps each scratch folder's permissions and working root separate.
const uuid = Schema.is(Schema.String.check(Schema.isUUID(4)))
export const scratch = Effect.fn("Project.scratch")(function* (fs: FSUtil.Interface, global: Global.Interface) {
  const directory = path.join(global.data, "scratch", crypto.randomUUID())
  yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 })
  return { directory: AbsolutePath.make(yield* fs.resolve(directory)) }
})

export const ACTIVATE_INTERVAL = 60_000
const SWEEP_INTERVAL = Duration.hours(1)

export interface Options {
  readonly now?: () => number
  readonly containers?: readonly string[]
}

const Now = Context.Reference<() => number>("@opencode/Project/Now", { defaultValue: () => Date.now })
const Containers = Context.Reference<readonly string[] | undefined>("@opencode/Project/Containers", {
  defaultValue: () => undefined,
})

export interface ListInput {
  /** Includes archived Projects when true. */
  readonly archived?: boolean
}

export interface ResolveOptions {
  /** Discover ownership without persisting or announcing it. */
  readonly persist?: boolean
  /** Whether the path lives on this host's filesystem. Defaults to true. */
  readonly local?: boolean
}

export interface ActivateOptions {
  /** Forks unthrottled persistence writes into `forkIn` instead of blocking the caller. */
  readonly forkIn?: Scope.Scope
}

export interface Interface {
  readonly list: (input?: ListInput) => Effect.Effect<ReadonlyArray<Info>>
  readonly update: (input: UpdateInput) => Effect.Effect<Info, NotFoundError>
  /** Records Project activity for recency ordering, at most once per minute per Project. */
  readonly activate: (projectID: ID, options?: ActivateOptions) => Effect.Effect<void>
  /** Resolves the owning Project, persisting it unless `persist` is false. */
  readonly resolve: (input: AbsolutePath, options?: ResolveOptions) => Effect.Effect<Resolved>
  /** Returns the container stop boundary enclosing `directory`, if any. */
  readonly boundary: (directory: AbsolutePath) => Effect.Effect<AbsolutePath | undefined>
  /** Archives Projects whose known directories are all gone; resolving a Project unarchives it. */
  readonly sweep: () => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Project") {}

function fromRow(row: typeof ProjectTable.$inferSelect): Info {
  const icon =
    row.icon_url || row.icon_url_override || row.icon_color
      ? {
          url: row.icon_url ?? undefined,
          override: row.icon_url_override ?? undefined,
          color: row.icon_color ?? undefined,
        }
      : undefined
  return {
    id: row.id,
    canonical: row.worktree,
    vcs: row.vcs ?? undefined,
    name: row.name ?? undefined,
    icon,
    commands: row.commands ?? undefined,
    time: {
      created: row.time_created,
      updated: row.time_updated,
      active: row.time_active,
      archived: row.time_archived ?? undefined,
    },
    sandboxes: row.sandboxes,
  }
}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const now = yield* Now
    const configuredContainers = yield* Containers
    const fs = yield* FSUtil.Service
    const git = yield* Git.Service
    const proc = yield* AppProcess.Service
    const bus = yield* Bus.Service
    const db = (yield* Database.Service).db
    const scope = yield* Scope.Scope
    const host = yield* EnvironmentHost.Service
    const hostLocal = host.available
    const global = yield* Global.Service
    const scratchRoot = path.join(yield* fs.resolve(global.data), "scratch")
    const globalConfigFiles = ["opencode.json", "opencode.jsonc"].map((name) => path.join(global.config, name))
    let cachedConfig: { readonly stamp: string; readonly raw: readonly string[] } | undefined

    const statStamp = (filepath: string) =>
      fs.stat(filepath).pipe(
        Effect.map((info) =>
          [info.type, Option.getOrUndefined(info.ino), info.size, Option.getOrUndefined(info.mtime)?.getTime()].join(
            ":",
          ),
        ),
        Effect.orElseSucceed(() => "missing"),
      )

    const readGlobalContainers = Effect.fnUntraced(function* () {
      const stamps = yield* Effect.forEach(globalConfigFiles, statStamp, { concurrency: "unbounded" })
      const stamp = stamps.join("\u0000")
      if (cachedConfig?.stamp === stamp) return cachedConfig.raw
      const lists = yield* Effect.forEach(
        globalConfigFiles.filter((_, index) => stamps[index] !== "missing"),
        (filepath) =>
          fs.readFileStringSafe(filepath).pipe(
            Effect.map((text) => (text === undefined ? undefined : parseContainers(text))),
            Effect.orElseSucceed(() => undefined),
          ),
        { concurrency: "unbounded" },
      )
      const raw = lists.findLast((list) => list !== undefined) ?? []
      cachedConfig = { stamp, raw }
      return raw
    })

    const loadContainers = Effect.fnUntraced(function* () {
      const raw = configuredContainers ?? (yield* readGlobalContainers())
      const resolved = yield* Effect.forEach(
        raw,
        (entry) =>
          Effect.gen(function* () {
            const expanded = expandContainerPath(entry, global.home)
            if (!expanded) return undefined
            if (!(yield* fs.isDir(expanded))) return undefined
            return AbsolutePath.make(yield* fs.resolve(expanded))
          }),
        { concurrency: "unbounded" },
      )
      return resolved.filter((entry): entry is AbsolutePath => entry !== undefined)
    })

    const resolveNearest = Effect.fnUntraced(function* (input: string) {
      const suffix: string[] = []
      for (let current = path.resolve(input); ; ) {
        const real = yield* fs.realPath(current).pipe(Effect.orElseSucceed(() => undefined))
        if (real !== undefined) return suffix.length ? path.join(real, ...suffix.toReversed()) : real
        const parent = path.dirname(current)
        if (parent === current) return path.resolve(input)
        suffix.push(path.basename(current))
        current = parent
      }
    })

    const boundary = Effect.fn("Project.boundary")(function* (input: AbsolutePath) {
      if (!hostLocal) return undefined
      const containers = yield* loadContainers()
      if (containers.length === 0) return undefined
      const direct = containerBoundary(input, containers)
      if (direct) return direct
      const real = AbsolutePath.make(yield* resolveNearest(input))
      if (sameDirectory(real, input)) return undefined
      const target = containerBoundary(real, containers)
      if (!target) return undefined
      for (let current: string = path.resolve(input); ; ) {
        const currentReal = yield* resolveNearest(current)
        if (sameDirectory(currentReal, target)) return AbsolutePath.make(current)
        const parent = path.dirname(current)
        if (parent === current) return AbsolutePath.make(current)
        if (!FSUtil.contains(target, yield* resolveNearest(parent))) return AbsolutePath.make(current)
        current = parent
      }
    })

    const directoryID = (directory: AbsolutePath) => ID.make(Hash.fast(`directory:${directory}`))
    const announcing = new Set<string>()
    const refreshingIcons = new Set<ID>()
    const persist = Effect.fnUntraced(function* (project: Resolved, local = true) {
      const previous = local
        ? yield* db
            .select({ canonical: ProjectTable.worktree })
            .from(ProjectTable)
            .where(eq(ProjectTable.id, project.id))
            .get()
            .pipe(Effect.orDie)
        : undefined
      yield* upsertProject(db, project).pipe(Effect.orDie)
      const unarchived = yield* db
        .update(ProjectTable)
        .set({ time_archived: null, time_updated: sql`${ProjectTable.time_updated}` })
        .where(and(eq(ProjectTable.id, project.id), isNotNull(ProjectTable.time_archived)))
        .returning()
        .get()
        .pipe(Effect.orDie)
      // Clones share a project ID; only replace a canonical directory that is gone.
      const replaced =
        local &&
        previous &&
        previous.canonical !== project.canonical &&
        !(yield* fs.exists(previous.canonical).pipe(Effect.orElseSucceed(() => true)))
          ? yield* db
              .update(ProjectTable)
              .set({ worktree: project.canonical })
              .where(eq(ProjectTable.id, project.id))
              .returning()
              .get()
              .pipe(Effect.orDie)
          : undefined
      const changed = replaced ?? unarchived
      if (changed) yield* bus.publish(ProjectSchema.Event.Updated, fromRow(changed))
      if (local && !refreshingIcons.has(project.id)) {
        refreshingIcons.add(project.id)
        yield* ProjectIcon.refresh(fs, db, project.id, project.directory).pipe(
          Effect.ensuring(Effect.sync(() => refreshingIcons.delete(project.id))),
          Effect.flatMap((row) => (row ? bus.publish(ProjectSchema.Event.Updated, fromRow(row)) : Effect.void)),
          Effect.ignoreCause,
          Effect.forkIn(scope),
        )
      }
      if (!project.vcs) return project
      const directories: Array<{ projectID: ID; directory: AbsolutePath; strategy?: Worktree.StrategyID }> = [
        { projectID: project.id, directory: project.canonical },
      ]
      if (project.directory !== project.canonical)
        directories.push({
          projectID: project.id,
          directory: project.directory,
          strategy: project.vcs.type === "git" ? Worktree.StrategyID.make("git") : undefined,
        })
      // A missing directory row means this directory's resolution is a new durable
      // fact. The row insert commits atomically with the event, so a crash between
      // checks retries on the next resolve instead of stranding the announcement.
      // The in-flight set keeps concurrent resolves from publishing the same fact
      // twice.
      for (const item of directories) {
        const key = item.projectID + "\u0000" + item.directory
        if (announcing.has(key)) continue
        announcing.add(key)
        yield* Effect.gen(function* () {
          const stored = yield* db
            .select({ directory: WorktreeTable.directory })
            .from(WorktreeTable)
            .where(and(eq(WorktreeTable.project_id, item.projectID), eq(WorktreeTable.directory, item.directory)))
            .get()
            .pipe(Effect.orDie)
          if (stored) return
          const directory = AbsolutePath.make(yield* fs.resolve(item.directory))
          const dirID = directoryID(directory)
          const markerless = yield* db
            .select({ id: ProjectTable.id, directory: ProjectTable.worktree })
            .from(ProjectTable)
            .where(
              and(
                isNull(ProjectTable.vcs),
                gte(ProjectTable.worktree, directory),
                lte(ProjectTable.worktree, AbsolutePath.make(directory + "\uffff")),
              ),
            )
            .all()
            .pipe(Effect.orDie)
          const resolvedContainers = markerless.length ? yield* loadContainers() : []
          const adopted = yield* Effect.filter(markerless, (candidate) =>
            Effect.gen(function* () {
              if (candidate.id === item.projectID) return false
              if (!FSUtil.contains(directory, candidate.directory)) return false
              const candidateDirectory = AbsolutePath.make(yield* fs.resolve(candidate.directory))
              const candidateStop = containerBoundary(candidateDirectory, resolvedContainers)
              if (candidateStop && !FSUtil.contains(candidateStop, directory)) return false
              const found = yield* fs
                .up({ targets: [".git", ".hg"], start: candidate.directory, stop: directory, mode: "first" })
                .pipe(Effect.orElseSucceed(() => []))
              if (!found[0]) return false
              return (yield* fs.resolve(path.dirname(found[0]))) === directory
            }),
          )
          yield* bus.publish(
            Worktree.Event.Resolved,
            {
              projectID: item.projectID,
              directory: item.directory,
              previous: project.previous ?? (item.projectID === dirID ? ID.global : dirID),
              ...(adopted.length ? { adopted: adopted.map((candidate) => candidate.id) } : {}),
            },
            {
              commit: () =>
                db
                  .insert(WorktreeTable)
                  .values({ project_id: item.projectID, directory: item.directory, strategy: item.strategy })
                  .onConflictDoNothing()
                  .run()
                  .pipe(Effect.orDie, Effect.asVoid),
            },
          )
        }).pipe(Effect.ensuring(Effect.sync(() => announcing.delete(key))))
      }
      return project
    })

    const list = Effect.fn("Project.list")(function* (input?: ListInput) {
      const rows = yield* db
        .select()
        .from(ProjectTable)
        .where(and(visibleProject, input?.archived ? undefined : isNull(ProjectTable.time_archived)))
        .orderBy(desc(ProjectTable.time_active), asc(ProjectTable.id))
        .all()
        .pipe(Effect.orDie)
      return rows.map(fromRow)
    })

    const update = Effect.fn("Project.update")(function* (input: UpdateInput) {
      const row = yield* db
        .update(ProjectTable)
        .set({
          worktree: input.canonical,
          name: input.name === undefined ? undefined : input.name || null,
          icon_url_override: input.icon?.override === undefined ? undefined : input.icon.override || null,
          icon_color: input.icon?.color === undefined ? undefined : input.icon.color || null,
          commands:
            input.commands?.start === undefined
              ? undefined
              : input.commands.start
                ? { start: input.commands.start }
                : null,
          time_updated: Date.now(),
        })
        .where(and(visibleProject, eq(ProjectTable.id, input.projectID)))
        .returning()
        .get()
        .pipe(Effect.orDie)
      if (!row) return yield* new NotFoundError({ projectID: input.projectID })
      const project = fromRow(row)
      yield* bus.publish(ProjectSchema.Event.Updated, project)
      return project
    })

    const activated = new Map<ID, number>()
    const persistActivate = Effect.fn("Project.activate")(function* (projectID: ID, timestamp: number) {
      const row = yield* db
        .update(ProjectTable)
        // Activity is not a metadata edit, so keep time_updated out of the implicit bump.
        .set({ time_active: timestamp, time_updated: sql`${ProjectTable.time_updated}` })
        .where(eq(ProjectTable.id, projectID))
        .returning()
        .get()
        .pipe(Effect.orDie)
      if (row) yield* bus.publish(ProjectSchema.Event.Updated, fromRow(row))
    })
    const activate = (projectID: ID, options?: ActivateOptions): Effect.Effect<void> =>
      Effect.suspend(() => {
        if (projectID.startsWith("scratch-")) return Effect.void
        const timestamp = now()
        const last = activated.get(projectID)
        if (last !== undefined && timestamp - last < ACTIVATE_INTERVAL) return Effect.void
        activated.set(projectID, timestamp)
        const write = persistActivate(projectID, timestamp)
        return options?.forkIn ? write.pipe(Effect.forkIn(options.forkIn), Effect.asVoid) : write
      })

    const cached = Effect.fnUntraced(function* (dir: string) {
      return yield* fs.readFileString(path.join(dir, "opencode")).pipe(
        Effect.map((value) => value.trim()),
        Effect.map((value) => (value && !/[\u0000-\u001f\u007f]/.test(value) ? ID.make(value) : undefined)),
        Effect.orElseSucceed(() => undefined),
      )
    })

    const remote = Effect.fnUntraced(function* (repo: Git.Repository) {
      const origin = yield* git.remote.get(repo)
      if (!origin) return undefined
      const normalized = url(origin)
      if (!normalized) return undefined
      return ID.make(Hash.fast(`git-remote:${normalized}`))
    })

    function url(input: string) {
      const value = input.trim()
      if (!value) return undefined

      const parsed = URL.parse(value)
      if (parsed) {
        if (parsed.protocol === "file:") return undefined
        return parts(parsed.hostname, parsed.pathname)
      }
      const scp = value.match(/^([^@/:]+@)?([^/:]+):(.+)$/)
      if (scp) return parts(scp[2], scp[3])
      return undefined
    }

    function parts(host: string, name: string) {
      const pathname = name
        .replace(/^\/+/, "")
        .replace(/\.git\/?$/, "")
        .replace(/\/+$/, "")
      if (!host || !pathname) return undefined
      return `${host.toLowerCase()}/${pathname}`
    }

    const rootCommit = Effect.fnUntraced(function* (repo: Git.Repository) {
      const root = (yield* git.history.rootCommits(repo))[0]
      return root ? ID.make(root) : undefined
    })

    // Failures resolve like dev (no remote / no root / own worktree) but aren't cached.
    const gitDiscover = Effect.fnUntraced(function* (dotGit: AbsolutePath) {
      const repo = yield* git.repo.discover(AbsolutePath.make(path.dirname(dotGit)))
      if (!repo) return { resolved: undefined, cacheable: false }
      let cacheable = true
      const fallback = <A>(value: A) =>
        Effect.orElseSucceed(() => {
          cacheable = false
          return value
        })
      const previous = yield* cached(repo.commonDirectory)
      const id =
        (yield* remote(repo).pipe(fallback(undefined))) ??
        previous ??
        (yield* rootCommit(repo).pipe(fallback(undefined)))
      const canonical =
        repo.gitDirectory === repo.commonDirectory
          ? repo.worktree
          : yield* git.worktree.list(repo).pipe(
              Effect.map((items) => items.find((item) => item.kind === "main")?.directory ?? repo.worktree),
              fallback(repo.worktree),
            )
      const resolved: Resolved = {
        previous,
        id: id ?? directoryID(AbsolutePath.make(yield* fs.resolve(canonical))),
        directory: repo.worktree,
        canonical,
        vcs: { type: "git" as const, store: repo.commonDirectory },
      }
      return { resolved, cacheable }
    })

    // Keyed by `.git` path plus its metadata fingerprint, so repeat resolves spawn no git.
    const gitCache = yield* Cache.make({
      capacity: 512,
      lookup: (key: string) => gitDiscover(AbsolutePath.make(key.slice(0, key.indexOf("\u0000")))),
    })

    // Mercurial identity uses the cached ID or the first root changeset; remote-derived
    // identity (the git `remote()` path) is a follow-up.
    const hgRoot = Effect.fnUntraced(function* (worktree: AbsolutePath) {
      const result = yield* proc
        .run(
          ChildProcess.make("hg", ["log", "-r", "roots(all())", "-T", "{node}\n"], {
            cwd: worktree,
            env: { HGPLAIN: "1" },
            extendEnv: true,
            stdin: "ignore",
          }),
        )
        .pipe(Effect.orElseSucceed(() => undefined))
      if (!result || result.exitCode !== 0) return undefined
      const node = result.stdout
        .toString("utf8")
        .split("\n")
        .map((item) => item.trim())
        .filter(Boolean)
        .toSorted()[0]
      return node ? ID.make(node) : undefined
    })

    const hgDiscover = Effect.fnUntraced(function* (dotHg: AbsolutePath) {
      const worktree = AbsolutePath.make(path.dirname(dotHg))
      const previous = yield* cached(dotHg)
      const id = previous ?? (yield* hgRoot(worktree))
      return {
        previous,
        id: id ?? directoryID(worktree),
        directory: worktree,
        vcs: { type: "hg" as const, store: dotHg },
      }
    })

    const resolve = Effect.fn("Project.resolve")(function* (input: AbsolutePath, options?: ResolveOptions) {
      const local = hostLocal && options?.local !== false
      const save = (project: Resolved) =>
        options?.persist === false ? Effect.succeed(project) : persist(project, local)
      if (!local) {
        return yield* save({
          id: directoryID(input),
          directory: input,
          canonical: input,
          vcs: undefined,
        })
      }
      const directory = AbsolutePath.make(yield* fs.resolve(input))
      // Previously created sessions must still resolve when no_project is off.
      if (path.dirname(directory) === scratchRoot && uuid(path.basename(directory))) {
        const project = { id: ID.make(`scratch-${path.basename(directory)}`), directory, canonical: directory }
        if (options?.persist !== false) yield* upsertProject(db, project).pipe(Effect.orDie)
        return project
      }
      const stop = containerBoundary(directory, yield* loadContainers())
      const native = yield* fs.up({ targets: [".git", ".hg"], start: directory, stop, mode: "first" }).pipe(
        Effect.map((matches) => matches[0]),
        Effect.orElseSucceed(() => undefined),
      )
      if (native && path.basename(native) === ".git") {
        const dotGit = AbsolutePath.make(native)
        const fingerprint = yield* git.repo.fingerprint(dotGit)
        const key = `${dotGit}\u0000${fingerprint}`
        const discovered = fingerprint
          ? yield* Cache.get(gitCache, key).pipe(
              Effect.tap((entry) => (entry.cacheable ? Effect.void : Cache.invalidate(gitCache, key))),
            )
          : yield* gitDiscover(dotGit)
        if (discovered.resolved) return yield* save(discovered.resolved)
      }

      const hg = native && path.basename(native) === ".hg" ? yield* hgDiscover(AbsolutePath.make(native)) : undefined
      if (hg) {
        return yield* save({
          ...hg,
          canonical: hg.directory,
        })
      }

      const fallback = stop ?? directory
      return yield* save({
        id: directoryID(fallback),
        directory: fallback,
        canonical: fallback,
        vcs: undefined,
      })
    })

    const sweep = Effect.fn("Project.sweep")(function* () {
      if (!hostLocal) return
      const cutoff = Date.now() - Duration.toMillis(SWEEP_INTERVAL)
      // Projects touched since the cutoff are left alone. Checking again in the update means a
      // resolve that moves the canonical directory mid-sweep bumps time_updated and wins.
      const idle = and(
        isNull(ProjectTable.time_archived),
        lt(ProjectTable.time_updated, cutoff),
        lt(ProjectTable.time_active, cutoff),
      )
      const projects = yield* db
        .select({ id: ProjectTable.id, canonical: ProjectTable.worktree })
        .from(ProjectTable)
        .where(and(visibleProject, idle, ne(ProjectTable.id, ID.global)))
        .all()
        .pipe(Effect.orDie)
      const worktrees = yield* db.select().from(WorktreeTable).all().pipe(Effect.orDie)
      // Treat unreadable paths as present so transient filesystem errors never archive a Project.
      const exists = (directory: AbsolutePath) => fs.exists(directory).pipe(Effect.orElseSucceed(() => true))
      yield* Effect.forEach(
        projects,
        Effect.fnUntraced(function* (project) {
          if (yield* exists(project.canonical)) return
          const known = worktrees.filter(
            (item) => item.project_id === project.id && item.directory !== project.canonical,
          )
          const surviving = yield* Effect.filter(known, (item) => exists(item.directory))
          // Linked worktrees carry a strategy; only another main checkout can become the canonical directory.
          const main = surviving.find((item) => !item.strategy)
          if (!main && surviving.length) return
          const row = yield* db
            .update(ProjectTable)
            .set(
              main
                ? { worktree: main.directory }
                : { time_archived: Date.now(), time_updated: sql`${ProjectTable.time_updated}` },
            )
            .where(and(eq(ProjectTable.id, project.id), idle))
            .returning()
            .get()
            .pipe(Effect.orDie)
          if (row) yield* bus.publish(ProjectSchema.Event.Updated, fromRow(row))
        }),
        { concurrency: 8, discard: true },
      )
    })

    return Service.of({ list, update, activate, resolve, boundary, sweep })
  }),
)

export function configured(options?: Options) {
  const withNow = options?.now ? layer.pipe(Layer.provide(Layer.succeed(Now, options.now))) : layer
  const provided =
    options?.containers !== undefined
      ? withNow.pipe(Layer.provide(Layer.succeed(Containers, options.containers)))
      : withNow
  return makeGlobalNode({
    service: Service,
    layer: provided,
    deps: [Bus.node, EnvironmentHost.node, Database.node, FSUtil.node, Global.node, Git.node, AppProcess.node],
  })
}

export const node = configured()

export const sweepNode = makeGlobalNode({
  name: "project-archive-sweep",
  layer: Layer.effectDiscard(
    Effect.gen(function* () {
      const host = yield* EnvironmentHost.Service
      if (!host.available) return
      const project = yield* Service
      const fs = yield* FSUtil.Service
      const database = yield* Database.Service
      const kv = yield* KV.Service
      const bus = yield* Bus.Service
      yield* project
        .sweep()
        .pipe(
          Effect.ignoreCause({ log: "Error", message: "Project archive sweep failed" }),
          Effect.repeat(Schedule.spaced(SWEEP_INTERVAL)),
          Effect.forkScoped,
        )
      yield* ProjectIcon.refreshStale(fs, database.db, kv, (row) =>
        bus.publish(ProjectSchema.Event.Updated, fromRow(row)),
      ).pipe(Effect.ignoreCause({ log: "Error", message: "Project icon refresh failed" }), Effect.forkScoped)
    }),
  ),
  deps: [EnvironmentHost.node, FSUtil.node, Database.node, KV.node, Bus.node, node],
})
