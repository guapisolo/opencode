import { importModule, resolveModule } from "@opencode/util/runtime-import"
import type { CursorSdkModule, PackageInstaller } from "./sdk.js"

const PACKAGE = "@cursor/sdk"

export async function loadCursorSdk(install?: PackageInstaller): Promise<CursorSdkModule> {
  const direct = tryResolve(PACKAGE)
  if (direct) return assertCursorSdk(await importModule(direct))
  if (!install) {
    throw new Error("Cursor SDK isn't installed. Install @cursor/sdk to use Cursor with an API key.")
  }
  const installed = await install(PACKAGE)
  const entrypoint = resolveModule(PACKAGE, installed.directory)
  return assertCursorSdk(await importModule(entrypoint))
}

function tryResolve(specifier: string): string | undefined {
  try {
    return import.meta.resolve(specifier)
  } catch {
    return undefined
  }
}

function assertCursorSdk(mod: unknown): CursorSdkModule {
  if (!isCursorSdkModule(mod)) {
    throw new Error("Loaded @cursor/sdk module is missing expected Agent, Cursor.models.list, or JsonlLocalAgentStore exports.")
  }
  return mod
}

function isObjectLike(value: unknown): value is Record<string, unknown> {
  return (typeof value === "object" || typeof value === "function") && value !== null
}

function isCursorSdkModule(mod: unknown): mod is CursorSdkModule {
  if (!isObjectLike(mod)) return false
  const agent = mod.Agent
  const cursor = mod.Cursor
  if (!isObjectLike(agent) || typeof agent.create !== "function" || typeof agent.resume !== "function") return false
  if (!isObjectLike(cursor) || !isObjectLike(cursor.models) || typeof cursor.models.list !== "function") return false
  return typeof mod.JsonlLocalAgentStore === "function"
}
