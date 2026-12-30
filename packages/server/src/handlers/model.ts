import { Model } from "@opencode/core/model"
import { SessionCompaction } from "@opencode/core/session/compaction"
import { Effect } from "effect"
import { HttpApiBuilder } from "effect/http-api"
import { Api } from "../api"
import { response } from "../location"

export const ModelHandler = HttpApiBuilder.group(Api, "server.model", (handlers) =>
  Effect.gen(function* () {
    return handlers
      .handle(
        "model.list",
        Effect.fnUntraced(function* (ctx) {
          const models = yield* Model.Service
          const compaction = yield* SessionCompaction.Service
          return yield* response(
            models
              .available(ctx.query.types)
              .pipe(Effect.map((list) => list.map((model) => withTrigger(model, compaction)))),
          )
        }),
      )
      .handle(
        "model.default",
        Effect.fnUntraced(function* () {
          const models = yield* Model.Service
          const compaction = yield* SessionCompaction.Service
          return yield* response(models.default().pipe(Effect.map((model) => model && withTrigger(model, compaction))))
        }),
      )
  }),
)

function withTrigger(model: Model.Info, compaction: SessionCompaction.Interface) {
  if (model.type && model.type !== "chat") return model
  const compactionTrigger = compaction.autoTrigger(model.limit)
  if (compactionTrigger === undefined) return model
  return { ...model, experimental: { ...model.experimental, compactionTrigger } }
}
