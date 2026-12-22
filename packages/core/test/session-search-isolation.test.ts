import { describe, expect } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { DateTime, Effect, Layer, Schema } from "effect"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Location } from "@opencode/core/location"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionSearch } from "@opencode/core/session/search"
import { SessionSearchIndex } from "@opencode/core/session/search-index"
import { SessionMessageTable, SessionTable } from "@opencode/core/session/sql"
import { Tool } from "@opencode/core/tool"
import { SessionSearchTools } from "@opencode/core/tool/plugin/session-search"
import { Document, Event, Info } from "@opencode/schema/config"
import { ConfigExperimental } from "@opencode/schema/config/experimental"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"
import { executeTool, toolIdentity } from "./lib/tool"
import { makePluginTestLayer } from "./plugin/fixture"

const it = testEffect(AppNodeBuilder.build(LayerNode.group([Database.node, SessionSearch.node])))

const encode = Schema.encodeSync(SessionMessage.Info)
const msg = (value: string) => SessionMessage.ID.make(`msg_${value}`)
const ses = (value: string) => Session.ID.make(`ses_${value}`)
const NOW = Date.parse("2026-12-20T12:00:00Z")

const user = (value: string, text: string, created = NOW) =>
  SessionMessage.User.make({ id: msg(value), type: "user", text, time: { created: DateTime.makeUnsafe(created) } })

const setup = Effect.gen(function* () {
  const tmp = yield* tmpdirScoped()
  const db = (yield* Database.Service).db
  const search = yield* SessionSearch.Service

  const pubDir = path.join(tmp.path, "public")
  const ndaADir = path.join(tmp.path, "nda-a")
  const ndaASubDir = path.join(ndaADir, "sub")
  const ndaAWorktreeDir = path.join(tmp.path, "nda-a-wt")
  const ndaBDir = path.join(tmp.path, "nda-b")
  const cfgIsolatedDir = path.join(tmp.path, "cfg-isolated")
  const containerDir = path.join(tmp.path, "container")
  const containerPubDir = path.join(containerDir, "pub-sub")
  const containerNda1Dir = path.join(containerDir, "nda-sub-1")
  const containerNda2Dir = path.join(containerDir, "nda-sub-2")

  yield* Effect.promise(async () => {
    await Promise.all([
      fs.mkdir(pubDir, { recursive: true }),
      fs.mkdir(ndaASubDir, { recursive: true }),
      fs.mkdir(ndaAWorktreeDir, { recursive: true }),
      fs.mkdir(ndaBDir, { recursive: true }),
      fs.mkdir(cfgIsolatedDir, { recursive: true }),
      fs.mkdir(containerPubDir, { recursive: true }),
      fs.mkdir(containerNda1Dir, { recursive: true }),
      fs.mkdir(containerNda2Dir, { recursive: true }),
    ])
    await fs.writeFile(path.join(ndaADir, "CLAUDE.md"), "# NDA\n- 状态: 生效中\n")
    await fs.writeFile(path.join(ndaBDir, "AGENTS.md"), "# NDA\n- 状态: 生效中\n")
    await fs.writeFile(path.join(containerNda1Dir, "CLAUDE.md"), "# NDA\n- 状态: 生效中\n")
    await fs.writeFile(path.join(containerNda2Dir, "CLAUDE.md"), "# NDA\n- 状态: 生效中\n")
  })

  const prjPub = Project.ID.make("prj_pub")
  const prjA = Project.ID.make("prj_nda_a")
  const prjB = Project.ID.make("prj_nda_b")
  const prjCfg = Project.ID.make("prj_cfg")
  const prjContainer = Project.ID.make("prj_container")

  yield* db
    .insert(ProjectTable)
    .values([
      { id: prjPub, worktree: AbsolutePath.make(pubDir), sandboxes: [] },
      { id: prjA, worktree: AbsolutePath.make(ndaADir), sandboxes: [] },
      { id: prjB, worktree: AbsolutePath.make(ndaBDir), sandboxes: [] },
      { id: prjCfg, worktree: AbsolutePath.make(cfgIsolatedDir), sandboxes: [] },
      { id: prjContainer, worktree: AbsolutePath.make(containerDir), sandboxes: [] },
    ])
    .run()
    .pipe(Effect.orDie)

  const addSession = (input: {
    id: string
    projectID: Project.ID
    directory: string
    title: string
    updated: number
    body: string
  }) =>
    Effect.gen(function* () {
      yield* db
        .insert(SessionTable)
        .values({
          id: ses(input.id),
          project_id: input.projectID,
          parent_id: null,
          slug: input.id,
          directory: input.directory,
          title: input.title,
          version: "test",
          time_created: input.updated,
          time_updated: input.updated,
        })
        .run()
        .pipe(Effect.orDie)
      const message = user(input.id, input.body, input.updated)
      const { id: _, type, ...data } = encode(message)
      yield* db
        .insert(SessionMessageTable)
        .values({
          id: message.id,
          session_id: ses(input.id),
          type,
          seq: 1,
          time_created: input.updated,
          time_updated: input.updated,
          data,
        })
        .run()
        .pipe(Effect.orDie)
    })

  const buildIndex = Effect.gen(function* () {
    yield* SessionSearchIndex.ensure(db)
    while (!(yield* SessionSearchIndex.buildChunk(db)).done) {}
  })

  return {
    db,
    search,
    dirs: {
      pubDir,
      ndaADir,
      ndaASubDir,
      ndaAWorktreeDir,
      ndaBDir,
      cfgIsolatedDir,
      containerDir,
      containerPubDir,
      containerNda1Dir,
      containerNda2Dir,
    },
    projects: { prjPub, prjA, prjB, prjCfg, prjContainer },
    addSession,
    buildIndex,
  }
})

describe("SessionSearch one-way project isolation", () => {
  it.live("enforces the full one-way access matrix across FTS search, listing, directory, sessionID, and read", () =>
    Effect.gen(function* () {
      const { search, dirs, projects, addSession, buildIndex } = yield* setup

      yield* addSession({
        id: "pub",
        projectID: projects.prjPub,
        directory: dirs.pubDir,
        title: "Public cobalt notes",
        updated: NOW - 10_000,
        body: "cobalt token in public session",
      })
      yield* addSession({
        id: "nda_a",
        projectID: projects.prjA,
        directory: dirs.ndaADir,
        title: "NDA-A cobalt secret",
        updated: NOW - 9_000,
        body: "cobalt token in nda-a secret",
      })
      yield* addSession({
        id: "nda_a_sub",
        projectID: projects.prjA,
        directory: dirs.ndaASubDir,
        title: "NDA-A subdir cobalt",
        updated: NOW - 8_000,
        body: "cobalt token in nda-a subdir",
      })
      yield* addSession({
        id: "nda_a_wt",
        projectID: projects.prjA,
        directory: dirs.ndaAWorktreeDir,
        title: "NDA-A worktree cobalt",
        updated: NOW - 7_000,
        body: "cobalt token in nda-a worktree",
      })
      yield* addSession({
        id: "nda_b",
        projectID: projects.prjB,
        directory: dirs.ndaBDir,
        title: "NDA-B cobalt secret",
        updated: NOW - 6_000,
        body: "cobalt token in nda-b secret",
      })
      yield* addSession({
        id: "cfg_iso",
        projectID: projects.prjCfg,
        directory: dirs.cfgIsolatedDir,
        title: "Config isolated cobalt",
        updated: NOW - 5_000,
        body: "cobalt token in config isolated project",
      })
      yield* addSession({
        id: "cont_pub",
        projectID: projects.prjContainer,
        directory: dirs.containerPubDir,
        title: "Container public cobalt",
        updated: NOW - 4_000,
        body: "cobalt token in container public subdir",
      })
      yield* addSession({
        id: "cont_nda_1",
        projectID: projects.prjContainer,
        directory: dirs.containerNda1Dir,
        title: "Container NDA 1 cobalt",
        updated: NOW - 3_000,
        body: "cobalt token in container nda 1",
      })
      yield* addSession({
        id: "cont_nda_2",
        projectID: projects.prjContainer,
        directory: dirs.containerNda2Dir,
        title: "Container NDA 2 cobalt",
        updated: NOW - 2_000,
        body: "cobalt token in container nda 2",
      })
      yield* buildIndex

      const isolatedProjects = [dirs.cfgIsolatedDir]

      const publicCaller: SessionSearch.Caller = {
        projectID: projects.prjPub,
        directory: dirs.pubDir,
        projectDirectory: dirs.pubDir,
        canonicalDirectory: dirs.pubDir,
        isolatedProjects,
      }
      const ndaACaller: SessionSearch.Caller = {
        projectID: projects.prjA,
        directory: dirs.ndaADir,
        projectDirectory: dirs.ndaADir,
        canonicalDirectory: dirs.ndaADir,
        isolatedProjects,
      }
      const containerPubCaller: SessionSearch.Caller = {
        projectID: projects.prjContainer,
        directory: dirs.containerPubDir,
        projectDirectory: dirs.containerDir,
        canonicalDirectory: dirs.containerDir,
        isolatedProjects,
      }
      const containerNda1Caller: SessionSearch.Caller = {
        projectID: projects.prjContainer,
        directory: dirs.containerNda1Dir,
        projectDirectory: dirs.containerDir,
        canonicalDirectory: dirs.containerDir,
        isolatedProjects,
      }

      // 1. Public caller sees ONLY public sessions (across scope: all listing & FTS)
      const pubList = yield* search.search({ caller: publicCaller })
      expect(pubList.sessions?.map((s) => s.sessionID).toSorted()).toEqual([ses("cont_pub"), ses("pub")].toSorted())

      const pubFts = yield* search.search({ query: "cobalt", limit: 20, caller: publicCaller })
      expect(pubFts.results?.map((r) => r.sessionID).toSorted()).toEqual([ses("cont_pub"), ses("pub")].toSorted())

      // Public caller targeting isolated directory or sessionID gets empty results.
      expect((yield* search.search({ directory: dirs.ndaADir, caller: publicCaller })).sessions).toEqual([])
      expect((yield* search.search({ query: "cobalt", directory: dirs.ndaADir, caller: publicCaller })).results).toEqual(
        [],
      )
      expect((yield* search.search({ sessionID: ses("nda_a"), caller: publicCaller })).sessions).toEqual([])
      expect(
        (yield* search.search({ query: "cobalt", sessionID: ses("cfg_iso"), caller: publicCaller })).results,
      ).toEqual([])

      // Public caller reading isolated sessions fails with SessionNotFoundError without leaking anything.
      for (const blocked of ["nda_a", "nda_a_sub", "nda_a_wt", "nda_b", "cfg_iso", "cont_nda_1", "cont_nda_2"]) {
        const err = yield* search
          .read({ sessionID: ses(blocked), messageID: msg(blocked), caller: publicCaller })
          .pipe(Effect.flip)
        expect(err._tag).toBe("SessionSearch.SessionNotFoundError")
        expect(err.message).toBe(`Session not found: ${ses(blocked)}`)
      }

      // 2. Isolated A caller sees public sessions + Project A (main, subdir, worktree), never B / cfg / container NDAs.
      const ndaAList = yield* search.search({ caller: ndaACaller })
      expect(ndaAList.sessions?.map((s) => s.sessionID).toSorted()).toEqual(
        [ses("cont_pub"), ses("nda_a"), ses("nda_a_sub"), ses("nda_a_wt"), ses("pub")].toSorted(),
      )

      const ndaAFts = yield* search.search({ query: "cobalt", limit: 20, caller: ndaACaller })
      expect(ndaAFts.results?.map((r) => r.sessionID).toSorted()).toEqual(
        [ses("cont_pub"), ses("nda_a"), ses("nda_a_sub"), ses("nda_a_wt"), ses("pub")].toSorted(),
      )

      // Isolated A can read public + own sessions, cannot read Isolated B or config-isolated project.
      const readPubFromA = yield* search.read({ sessionID: ses("pub"), caller: ndaACaller })
      expect(readPubFromA.session.title).toBe("Public cobalt notes")
      const readOwnSub = yield* search.read({ sessionID: ses("nda_a_sub"), caller: ndaACaller })
      expect(readOwnSub.session.title).toBe("NDA-A subdir cobalt")
      const readOwnWt = yield* search.read({ sessionID: ses("nda_a_wt"), caller: ndaACaller })
      expect(readOwnWt.session.title).toBe("NDA-A worktree cobalt")

      const readBFromA = yield* search.read({ sessionID: ses("nda_b"), caller: ndaACaller }).pipe(Effect.flip)
      expect(readBFromA._tag).toBe("SessionSearch.SessionNotFoundError")
      const readCfgFromA = yield* search.read({ sessionID: ses("cfg_iso"), caller: ndaACaller }).pipe(Effect.flip)
      expect(readCfgFromA._tag).toBe("SessionSearch.SessionNotFoundError")

      // 3. Shared container project: public subdir cannot see NDA subdirs; NDA subdir 1 cannot see NDA subdir 2.
      const contPubList = yield* search.search({ projectID: projects.prjContainer, caller: containerPubCaller })
      expect(contPubList.sessions?.map((s) => s.sessionID)).toEqual([ses("cont_pub")])

      const contNda1List = yield* search.search({ projectID: projects.prjContainer, caller: containerNda1Caller })
      expect(contNda1List.sessions?.map((s) => s.sessionID).toSorted()).toEqual(
        [ses("cont_nda_1"), ses("cont_pub")].toSorted(),
      )

      const contNda1Read2 = yield* search
        .read({ sessionID: ses("cont_nda_2"), caller: containerNda1Caller })
        .pipe(Effect.flip)
      expect(contNda1Read2._tag).toBe("SessionSearch.SessionNotFoundError")
    }),
  )

  it.live("filters isolated sessions BEFORE SQL LIMIT/OFFSET so pagination and FTS top-K remain accurate", () =>
    Effect.gen(function* () {
      const { search, dirs, projects, addSession, buildIndex } = yield* setup

      // Interleave 5 newer isolated sessions with 3 public sessions, and put denser FTS terms in isolated sessions.
      yield* addSession({
        id: "nda_1",
        projectID: projects.prjA,
        directory: dirs.ndaADir,
        title: "Quasar quasar quasar 1",
        updated: NOW - 1_000,
        body: "quasar quasar quasar quasar secret one",
      })
      yield* addSession({
        id: "pub_1",
        projectID: projects.prjPub,
        directory: dirs.pubDir,
        title: "Public one",
        updated: NOW - 2_000,
        body: "quasar public one",
      })
      yield* addSession({
        id: "nda_2",
        projectID: projects.prjA,
        directory: dirs.ndaADir,
        title: "Quasar quasar quasar 2",
        updated: NOW - 3_000,
        body: "quasar quasar quasar quasar secret two",
      })
      yield* addSession({
        id: "nda_3",
        projectID: projects.prjB,
        directory: dirs.ndaBDir,
        title: "Quasar quasar quasar 3",
        updated: NOW - 4_000,
        body: "quasar quasar quasar quasar secret three",
      })
      yield* addSession({
        id: "pub_2",
        projectID: projects.prjPub,
        directory: dirs.pubDir,
        title: "Public two",
        updated: NOW - 5_000,
        body: "quasar public two",
      })
      yield* addSession({
        id: "nda_4",
        projectID: projects.prjB,
        directory: dirs.ndaBDir,
        title: "Quasar quasar quasar 4",
        updated: NOW - 6_000,
        body: "quasar quasar quasar quasar secret four",
      })
      yield* addSession({
        id: "pub_3",
        projectID: projects.prjPub,
        directory: dirs.pubDir,
        title: "Public three",
        updated: NOW - 7_000,
        body: "quasar public three",
      })
      yield* buildIndex

      const publicCaller: SessionSearch.Caller = {
        projectID: projects.prjPub,
        directory: dirs.pubDir,
        projectDirectory: dirs.pubDir,
        canonicalDirectory: dirs.pubDir,
      }

      // Listing pagination with limit=2 skips all interleaved NDA sessions before LIMIT/OFFSET.
      const page1 = yield* search.search({ limit: 2, offset: 0, caller: publicCaller })
      expect(page1.sessions?.map((s) => s.sessionID)).toEqual([ses("pub_1"), ses("pub_2")])
      expect(page1.next).toBe(2)

      const page2 = yield* search.search({ limit: 2, offset: 2, caller: publicCaller })
      expect(page2.sessions?.map((s) => s.sessionID)).toEqual([ses("pub_3")])
      expect(page2.next).toBeNull()

      // FTS top-K with limit=2 returns the 2 best public sessions even though NDA sessions had higher BM25 scores.
      const top2 = yield* search.search({ query: "quasar", limit: 2, caller: publicCaller })
      expect(top2.results?.length).toBe(2)
      expect(top2.results?.every((r) => [ses("pub_1"), ses("pub_2"), ses("pub_3")].includes(r.sessionID))).toBe(true)
    }),
  )
})

const toolIt = testEffect(SessionSearch.layer.pipe(Layer.provideMerge(makePluginTestLayer())))

describe("SessionSearchTools isolation integration", () => {
  toolIt.live("blocks isolated sessions through Code Mode opencode.session.search and opencode.session.read", () =>
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      const config = yield* Config.Test
      const plugins = yield* Plugin.Service
      const tools = yield* Tool.Service
      const location = yield* Location.Service
      const tmp = yield* tmpdirScoped()

      const ndaDir = path.join(tmp.path, "nda-secret")
      const pubDir = path.join(tmp.path, "public-other")
      yield* Effect.promise(async () => {
        await fs.mkdir(ndaDir, { recursive: true })
        await fs.mkdir(pubDir, { recursive: true })
        await fs.writeFile(path.join(ndaDir, "CLAUDE.md"), "# NDA\n- 状态: 生效中\n")
      })

      const prjNda = Project.ID.make("prj_tool_nda")
      const prjPub = Project.ID.make("prj_tool_pub")
      yield* db
        .insert(ProjectTable)
        .values([
          { id: location.project.id, worktree: AbsolutePath.make(location.directory), sandboxes: [] },
          { id: prjNda, worktree: AbsolutePath.make(ndaDir), sandboxes: [] },
          { id: prjPub, worktree: AbsolutePath.make(pubDir), sandboxes: [] },
        ])
        .onConflictDoNothing()
        .run()
        .pipe(Effect.orDie)

      const insert = (id: string, projectID: Project.ID, directory: string, title: string) =>
        db
          .insert(SessionTable)
          .values({
            id: ses(id),
            project_id: projectID,
            slug: id,
            directory,
            title,
            version: "test",
            time_created: NOW,
            time_updated: NOW,
          })
          .run()
          .pipe(Effect.orDie)

      yield* insert("tool_pub", prjPub, pubDir, "Visible lighthouse")
      yield* insert("tool_nda", prjNda, ndaDir, "Secret lighthouse")
      yield* SessionSearchIndex.ensure(db)
      while (!(yield* SessionSearchIndex.buildChunk(db)).done) {}

      yield* config.setEntries([
        new Document({
          type: "document",
          info: new Info({ experimental: new ConfigExperimental.Info({ sqlite_fts: true }) }),
        }),
      ])
      yield* SessionSearchTools.Plugin.effect(yield* PluginHost.make(plugins, "test"))
      const bus = yield* Bus.Service
      yield* bus.publish(Event.Updated, {})
      const deadline = Date.now() + 5_000
      while (!(yield* tools.list()).some((def) => def.name === "search") && Date.now() < deadline) {
        yield* Effect.sleep("5 millis")
      }

      const runCode = (code: string) =>
        executeTool(tools, {
          sessionID: ses("caller"),
          ...toolIdentity,
          call: { type: "tool-call", id: `call-${code.length}`, name: "execute", input: { code } },
        })

      const searched = yield* runCode(`return await tools.opencode.session.search({ query: "lighthouse", scope: "all" })`)
      expect(searched.status).toBe("completed")
      const payload = JSON.parse(searched.content?.[0]?.type === "text" ? searched.content[0].text : "")
      expect(payload.results.map((r: { sessionID: string }) => r.sessionID)).toEqual([ses("tool_pub")])

      const readBlocked = yield* runCode(
        `try { await tools.opencode.session.read({ sessionID: ${JSON.stringify(ses("tool_nda"))} }); return { ok: true } } catch (err) { return { ok: false, message: err instanceof Error ? err.message : String(err) } }`,
      )
      expect(readBlocked.status).toBe("completed")
      const readPayload = JSON.parse(readBlocked.content?.[0]?.type === "text" ? readBlocked.content[0].text : "")
      expect(readPayload.ok).toBe(false)
      expect(readPayload.message).toContain(`Session not found: ${ses("tool_nda")}`)
      expect(readPayload.message).not.toContain("Secret lighthouse")
      expect(readPayload.message).not.toContain(ndaDir)
    }),
  )
})
