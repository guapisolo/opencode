import type { CursorSdkModule } from "./sdk.js"

// workerd cannot spawn local Cursor agents, and the Cursor plugin skips itself there.
export function loadCursorSdk(): Promise<CursorSdkModule> {
  return Promise.reject(new Error("The Cursor SDK is unavailable on the workerd runtime"))
}
