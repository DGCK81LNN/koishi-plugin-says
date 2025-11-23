import { Context, Computed, Schema, Query, $, h, union } from "koishi"
import zhCN from "./locales/zh-CN.yml"

export const name = "says"

export const inject = { requried: ["database"], optional: ["assets"] }

export interface Config {
  allowElements: Computed<string[]>
}

export const Config: Schema<Config> = Schema.object({
  allowElements: Schema.computed(
    Schema.array(String).role("table").default(["face", "img", "audio"])
  )
    .default(["face", "img", "audio"])
    .description("允许写入记录的消息元素。"),
})

export interface SaysRecord {
  id: number
  content: string
  author: string
  ctime: Date
  gid: string
  scope: "global" | "local"
}

declare module "koishi" {
  interface Tables {
    says: SaysRecord
  }
  interface Channel {
    saysHideExternal: boolean
  }
}

export function apply(ctx: Context, config: Config) {
  ctx.logger.info(config)
  ctx.model.extend(
    "says",
    {
      id: "unsigned",
      content: "text",
      author: "string",
      ctime: "timestamp",
      gid: "string",
      scope: "char(10)",
    },
    { autoInc: true }
  )
  ctx.model.extend("channel", {
    saysHideExternal: "boolean",
  })

  ctx
    .command("says [content:el]", { strictOptions: true })
    .option("local", "-l")
    .channelFields(["saysHideExternal"])
    .action(async ({ session, options }, content) => {
      // 随机显示名言
      if (!content) {
        let where: Query<SaysRecord> =
          session.channel?.saysHideExternal || options.local
            ? { gid: session.guildId }
            : { $or: [{ scope: "global" }, { gid: session.guildId }] }
        const [data] = await ctx.database
          .select("says", where)
          .project(["id", "content", "author"])
          .orderBy(() => $.random())
          .limit(1)
          .execute()
        if (!data) return session.i18n(".empty")
        return session.i18n(".show", { ...data, content: h.parse(data.content) })
      }

      // 投稿名言
      const allowElements = union(session.resolve(config.allowElements), ["text"])
      const check = (el: h) => {
        if (!allowElements.includes(el.type)) return false
        return el.children.every(check)
      }
      if (!content.every(check)) return session.i18n(".disallowed-element")

      const { id } = await ctx.database.create("says", {
        content: content.join(""),
        author:
          session.event?.member?.nick || // 群昵称
          session.event?.user?.nick || // 全局昵称（Discord）
          session.event?.user?.name || // 用户名
          session.userId,
        ctime: new Date(),
        gid: session.guildId,
        scope: options.local ? "local" : "global",
      })
      return session.i18n(".created", { id })
    })

  ctx.i18n.define("zh-CN", zhCN)
}
