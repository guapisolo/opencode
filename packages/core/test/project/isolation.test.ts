import { describe, expect, test } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Effect, PlatformError } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Project } from "@opencode/core/project"
import { ProjectIsolation } from "@opencode/core/project/isolation"
import { Document, Info } from "@opencode/schema/config"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"

const it = testEffect(AppNodeBuilder.build(LayerNode.group([FSUtil.node, Global.node])))

describe("ProjectIsolation.parseNdaContent", () => {
  test("detects active NDA with ASCII and fullwidth colons and various heading levels", () => {
    expect(ProjectIsolation.parseNdaContent("# NDA\n- 状态: 生效中\n")).toBe("isolated")
    expect(ProjectIsolation.parseNdaContent("## NDA\n- 状态：生效中（2026-10-01 起）\n")).toBe("isolated")
    expect(ProjectIsolation.parseNdaContent("######   NDA  \r\n  -   状态 : 生效中\r\n")).toBe("isolated")
  })

  test("treats explicitly lifted NDA without active markers as not isolated", () => {
    expect(ProjectIsolation.parseNdaContent("# NDA\n- 状态: 已解除\n")).toBe("lifted")
    expect(ProjectIsolation.parseNdaContent("## NDA\n- 状态：已解除（2026-12-01）\n")).toBe("lifted")
  })

  test("fails closed when lifted status also mentions active state, or when status is missing or malformed", () => {
    expect(ProjectIsolation.parseNdaContent("# NDA\n- 状态: 已解除（子项目仍生效中）\n")).toBe("isolated")
    expect(ProjectIsolation.parseNdaContent("# NDA\nConfidential repository.\n")).toBe("isolated")
    expect(ProjectIsolation.parseNdaContent("# NDA\n- 状态:\n")).toBe("isolated")
    expect(ProjectIsolation.parseNdaContent("# NDA\n- 状态: 待确认\n")).toBe("isolated")
  })

  test("inspects every NDA section and fails closed if any section is active, missing, or malformed", () => {
    expect(ProjectIsolation.parseNdaContent("# NDA\n- 状态: 已解除\n\n# NDA\n- 状态: 生效中\n")).toBe("isolated")
    expect(ProjectIsolation.parseNdaContent("# NDA\n- 状态: 已解除\n\n## NDA\nNo status here\n")).toBe("isolated")
    expect(ProjectIsolation.parseNdaContent("# NDA\n- 状态: 已解除\n- 状态: 生效中\n")).toBe("isolated")
    expect(ProjectIsolation.parseNdaContent("# NDA\n- 状态: 已解除\n\n## NDA\n- 状态: 已解除\n")).toBe("lifted")
  })

  test("ignores NDA headings and status lines inside fenced code blocks", () => {
    const backticks = [
      "# Docs",
      "```markdown",
      "# NDA",
      "- 状态: 生效中",
      "```",
    ].join("\n")
    expect(ProjectIsolation.parseNdaContent(backticks)).toBe("none")

    const tildes = [
      "# Docs",
      "~~~md",
      "## NDA",
      "- 状态: 生效中",
      "~~~",
    ].join("\n")
    expect(ProjectIsolation.parseNdaContent(tildes)).toBe("none")

    const nestedFence = [
      "# Docs",
      "````markdown",
      "```",
      "# NDA",
      "- 状态: 生效中",
      "```",
      "````",
    ].join("\n")
    expect(ProjectIsolation.parseNdaContent(nestedFence)).toBe("none")

    // A lifted line inside a fenced block does not lift an actual NDA section.
    const fencedLift = [
      "# NDA",
      "```",
      "- 状态: 已解除",
      "```",
    ].join("\n")
    expect(ProjectIsolation.parseNdaContent(fencedLift)).toBe("isolated")
  })

  test("respects heading nesting boundaries for NDA sections", () => {
    const content = [
      "## NDA",
      "### Details",
      "- 状态: 已解除",
      "## Other Section",
      "- 状态: 生效中",
    ].join("\n")
    expect(ProjectIsolation.parseNdaContent(content)).toBe("lifted")

    const endedBeforeStatus = [
      "## NDA",
      "## Next Section",
      "- 状态: 已解除",
    ].join("\n")
    expect(ProjectIsolation.parseNdaContent(endedBeforeStatus)).toBe("isolated")
  })
})

describe("ProjectIsolation.classifyDirectory & canAccess", () => {
  it.live("walks upward to projectDirectory, checks CLAUDE.md and AGENTS.md, and stops at projectDirectory", () =>
    Effect.gen(function* () {
      const fsUtil = yield* FSUtil.Service
      const global = yield* Global.Service
      const tmp = yield* tmpdirScoped()

      const outsideParent = tmp.path
      const projectRoot = path.join(outsideParent, "repo")
      const nested = path.join(projectRoot, "packages", "app")
      const ndaSub = path.join(projectRoot, "secret-sub", "deep")
      yield* Effect.promise(async () => {
        await fs.mkdir(nested, { recursive: true })
        await fs.mkdir(ndaSub, { recursive: true })
        // Parent ABOVE projectRoot has an active NDA, which must not affect projectRoot when walking stops at projectRoot.
        await fs.writeFile(path.join(outsideParent, "CLAUDE.md"), "# NDA\n- 状态: 生效中\n")
        await fs.writeFile(path.join(projectRoot, "secret-sub", "AGENTS.md"), "# NDA\n- 状态: 生效中\n")
      })

      const publicResult = yield* ProjectIsolation.classifyDirectory(fsUtil, global, {
        directory: nested,
        projectDirectory: projectRoot,
      })
      expect(publicResult.isolated).toBe(false)

      const subResult = yield* ProjectIsolation.classifyDirectory(fsUtil, global, {
        directory: ndaSub,
        projectDirectory: projectRoot,
      })
      expect(subResult.isolated).toBe(true)
      expect(subResult.roots).toEqual([yield* fsUtil.resolve(path.join(projectRoot, "secret-sub"))])
      expect(subResult.projectLevel).toBe(false)

      // When projectDirectory is omitted or not an ancestor, only directory itself is inspected.
      const withoutProject = yield* ProjectIsolation.classifyDirectory(fsUtil, global, {
        directory: ndaSub,
      })
      expect(withoutProject.isolated).toBe(false)

      const unrelatedProject = yield* ProjectIsolation.classifyDirectory(fsUtil, global, {
        directory: ndaSub,
        projectDirectory: nested,
      })
      expect(unrelatedProject.isolated).toBe(false)
    }),
  )

  it.live("fails closed when CLAUDE.md or AGENTS.md exists but is unreadable", () =>
    Effect.gen(function* () {
      const fsUtil = yield* FSUtil.Service
      const global = yield* Global.Service
      const tmp = yield* tmpdirScoped()
      const blockedPath = path.join(tmp.path, "CLAUDE.md")
      yield* Effect.promise(() => fs.writeFile(blockedPath, "# NDA\n- 状态: 已解除\n"))

      const unreadableFs: FSUtil.Interface = {
        ...fsUtil,
        readFileString: (filepath) =>
          filepath === blockedPath
            ? Effect.fail(
                PlatformError.systemError({
                  _tag: "PermissionDenied",
                  module: "FileSystem",
                  method: "readFileString",
                  pathOrDescriptor: filepath,
                  description: "EACCES",
                }),
              )
            : fsUtil.readFileString(filepath),
      }

      const result = yield* ProjectIsolation.classifyDirectory(unreadableFs, global, {
        directory: tmp.path,
        projectDirectory: tmp.path,
      })
      expect(result.isolated).toBe(true)
      expect(result.roots).toEqual([yield* fsUtil.resolve(tmp.path)])
    }),
  )

  it.live("matches isolated_projects with tilde expansion, prefix boundary checks, symlinks, and lexical fallback", () =>
    Effect.gen(function* () {
      const fsUtil = yield* FSUtil.Service
      const tmp = yield* tmpdirScoped()
      const home = path.join(tmp.path, "home")
      const secret = path.join(home, "secret")
      const secretChild = path.join(secret, "pkg")
      const sibling = path.join(home, "secret-public")
      const linkToSecret = path.join(tmp.path, "alias")
      yield* Effect.promise(async () => {
        await fs.mkdir(secretChild, { recursive: true })
        await fs.mkdir(sibling, { recursive: true })
      })
      const customGlobal = Global.make({ home })

      const entries = [
        new Document({ type: "document", info: new Info({ isolated_projects: ["~/secret"] }) }),
        new Document({ type: "document", info: new Info({ isolated_projects: ["/explicit/locked"] }) }),
      ]
      const configured = ProjectIsolation.configuredPaths(entries)
      expect(configured).toEqual(["~/secret", "/explicit/locked"])

      const exact = yield* ProjectIsolation.classifyDirectory(fsUtil, customGlobal, {
        directory: secret,
        isolatedProjects: configured,
      })
      expect(exact.isolated).toBe(true)

      const child = yield* ProjectIsolation.classifyDirectory(fsUtil, customGlobal, {
        directory: secretChild,
        isolatedProjects: configured,
      })
      expect(child.isolated).toBe(true)
      expect(child.roots).toEqual(exact.roots)

      // Sibling directory sharing a string prefix must not match.
      const nonMatch = yield* ProjectIsolation.classifyDirectory(fsUtil, customGlobal, {
        directory: sibling,
        isolatedProjects: configured,
      })
      expect(nonMatch.isolated).toBe(false)

      // Non-local lexical fallback works without hitting local filesystem.
      const nonLocalMatch = yield* ProjectIsolation.classifyDirectory(fsUtil, customGlobal, {
        directory: "/explicit/locked/sub",
        isolatedProjects: configured,
        local: false,
      })
      expect(nonLocalMatch.isolated).toBe(true)

      const nonLocalMiss = yield* ProjectIsolation.classifyDirectory(fsUtil, customGlobal, {
        directory: "/explicit/locked-other",
        isolatedProjects: configured,
        local: false,
      })
      expect(nonLocalMiss.isolated).toBe(false)

      if (process.platform !== "win32") {
        // Symlinks require elevated privileges on Windows runners.
        yield* Effect.promise(() => fs.symlink(secretChild, linkToSecret))
        const viaSymlink = yield* ProjectIsolation.classifyDirectory(fsUtil, customGlobal, {
          directory: linkToSecret,
          isolatedProjects: configured,
        })
        expect(viaSymlink.isolated).toBe(true)
        expect(viaSymlink.roots).toEqual(exact.roots)
      }
    }),
  )

  it.live("enforces one-way access across public, separate isolated projects, shared containers, and linked worktrees", () =>
    Effect.gen(function* () {
      const fsUtil = yield* FSUtil.Service
      const global = yield* Global.Service
      const tmp = yield* tmpdirScoped()

      const pub = path.join(tmp.path, "public")
      const ndaA = path.join(tmp.path, "nda-a")
      const ndaAWorktree = path.join(tmp.path, "nda-a-wt")
      const ndaB = path.join(tmp.path, "nda-b")
      const container = path.join(tmp.path, "container")
      const containerPublic = path.join(container, "open")
      const containerNda1 = path.join(container, "secret-1")
      const containerNda2 = path.join(container, "secret-2")

      yield* Effect.promise(async () => {
        await Promise.all([
          fs.mkdir(pub, { recursive: true }),
          fs.mkdir(ndaA, { recursive: true }),
          fs.mkdir(ndaAWorktree, { recursive: true }),
          fs.mkdir(ndaB, { recursive: true }),
          fs.mkdir(containerPublic, { recursive: true }),
          fs.mkdir(containerNda1, { recursive: true }),
          fs.mkdir(containerNda2, { recursive: true }),
        ])
        await fs.writeFile(path.join(ndaA, "CLAUDE.md"), "# NDA\n- 状态: 生效中\n")
        await fs.writeFile(path.join(ndaB, "CLAUDE.md"), "# NDA\n- 状态: 生效中\n")
        await fs.writeFile(path.join(containerNda1, "AGENTS.md"), "# NDA\n- 状态: 生效中\n")
        await fs.writeFile(path.join(containerNda2, "AGENTS.md"), "# NDA\n- 状态: 生效中\n")
      })

      const prjPub = Project.ID.make("prj_pub")
      const prjA = Project.ID.make("prj_nda_a")
      const prjB = Project.ID.make("prj_nda_b")
      const prjContainer = Project.ID.make("prj_container")

      const scopePub = yield* ProjectIsolation.classifyScope(fsUtil, global, {
        projectID: prjPub,
        directory: pub,
        projectDirectory: pub,
      })
      const scopeA = yield* ProjectIsolation.classifyScope(fsUtil, global, {
        projectID: prjA,
        directory: ndaA,
        projectDirectory: ndaA,
      })
      const scopeAWorktree = yield* ProjectIsolation.classifyScope(fsUtil, global, {
        projectID: prjA,
        directory: ndaAWorktree,
        projectDirectory: ndaAWorktree,
        canonicalDirectory: ndaA,
      })
      const scopeB = yield* ProjectIsolation.classifyScope(fsUtil, global, {
        projectID: prjB,
        directory: ndaB,
        projectDirectory: ndaB,
      })
      const scopeContainerPub = yield* ProjectIsolation.classifyScope(fsUtil, global, {
        projectID: prjContainer,
        directory: containerPublic,
        projectDirectory: container,
      })
      const scopeContainer1 = yield* ProjectIsolation.classifyScope(fsUtil, global, {
        projectID: prjContainer,
        directory: containerNda1,
        projectDirectory: container,
      })
      const scopeContainer2 = yield* ProjectIsolation.classifyScope(fsUtil, global, {
        projectID: prjContainer,
        directory: containerNda2,
        projectDirectory: container,
      })

      // Public <-> Isolated
      expect(ProjectIsolation.canAccess(scopePub, scopePub)).toBe(true)
      expect(ProjectIsolation.canAccess(scopePub, scopeA)).toBe(false)
      expect(ProjectIsolation.canAccess(scopePub, scopeAWorktree)).toBe(false)
      expect(ProjectIsolation.canAccess(scopeA, scopePub)).toBe(true)

      // Isolated A <-> Isolated A (including linked worktree) vs Isolated B
      expect(ProjectIsolation.canAccess(scopeA, scopeA)).toBe(true)
      expect(ProjectIsolation.canAccess(scopeA, scopeAWorktree)).toBe(true)
      expect(ProjectIsolation.canAccess(scopeAWorktree, scopeA)).toBe(true)
      expect(ProjectIsolation.canAccess(scopeA, scopeB)).toBe(false)
      expect(ProjectIsolation.canAccess(scopeB, scopeA)).toBe(false)

      // Shared container project with mixed public + two distinct isolated subdirectories
      expect(ProjectIsolation.canAccess(scopeContainerPub, scopeContainer1)).toBe(false)
      expect(ProjectIsolation.canAccess(scopeContainer1, scopeContainerPub)).toBe(true)
      expect(ProjectIsolation.canAccess(scopeContainer1, scopeContainer1)).toBe(true)
      expect(ProjectIsolation.canAccess(scopeContainer1, scopeContainer2)).toBe(false)
      expect(ProjectIsolation.canAccess(scopeContainer2, scopeContainer1)).toBe(false)
    }),
  )
})
