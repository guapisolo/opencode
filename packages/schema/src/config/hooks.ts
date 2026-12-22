export * as ConfigHooks from "./hooks.js"

import { Schema } from "effect"
import { optional, PositiveInt } from "../schema.js"

export class Command extends Schema.Class<Command>("Config.HookCommand")({
  command: Schema.Trim.pipe(Schema.check(Schema.isNonEmpty())).annotate({
    description: "Shell command executed when the hook runs",
  }),
  timeout: PositiveInt.pipe(optional).annotate({
    description: "Maximum execution time in milliseconds before the hook process is killed (default: 5000)",
  }),
}) {}

export class Info extends Schema.Class<Info>("Config.Hooks")({
  user_prompt_submit: Command.pipe(Schema.Array, optional).annotate({
    description: "Commands run on user prompt submission using the Claude Code UserPromptSubmit JSON protocol",
  }),
}) {}
