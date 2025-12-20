import { $, Computed, Context, h, Query, Schema, SessionError, union } from "koishi"
import type {} from "@koishijs/assets"
import { distance } from "fastest-levenshtein"
import zhCN from "./locales/zh-CN.yml"

export const name = "says"

export const inject = {
  database: { required: true },
  assets: { required: false },
}

export interface Config {
  allowElements: Computed<string[]>
  lengthLimit: Computed<number>
  editChances: Computed<number>
  minSimilarity: Computed<number>
  deletePermission: string[]
}

export const Config: Schema<Config> = Schema.object({
  allowElements: Schema.computed(
    Schema.array(String).role("table").default(["face", "img"])
  )
    .default(["face", "img"])
    .description("允许写入记录的消息元素。"),
  lengthLimit: Schema.computed(
    Schema.number().min(80).max(99999).step(1).default(4000)
  ).default(4000).description("最大允许的内容长度。"),
  editChances: Schema.computed(
    Schema.number().min(0).max(10).step(1).default(3)
  ).default(3).description("每条名言的内容编辑次数限制。"),
  minSimilarity: Schema.computed(
    Schema.percent().role("slider").default(0.75)
  ).description("编辑名言内容时最少需要保持的相似度。"),
  deletePermission: Schema.array(String)
    .role("perms")
    .default(["authority:3"])
    .description("删除任意名言所需的权限。"),
})

export interface SaysRecord {
  id: number
  content: string
  author: string
  ctime: Date
  editCount: number
  gid: string
  creatorUid: string
  authorUid: string
  anonymous: boolean
  scope: "global" | "local"
}

const SHOW_FIELDS = [
  "id",
  "content",
  "author",
  "anonymous",
  "scope",
] as const satisfies (keyof SaysRecord)[]
type SaysShow = Pick<SaysRecord, (typeof SHOW_FIELDS)[number]>

declare module "koishi" {
  interface Tables {
    says: SaysRecord
  }
  interface Channel {
    /** 是否禁止 says 指令随机显示名言时显示来自其他群组的全局名言。 */
    saysHideExternal: boolean
  }
}

export function apply(ctx: Context, config: Config) {
  ctx.model.extend(
    "says",
    {
      id: "unsigned",
      content: "text",
      author: "string",
      ctime: "timestamp",
      editCount: { type: "unsigned", initial: 0 },
      gid: "string",
      creatorUid: "string",
      authorUid: "string",
      anonymous: "boolean",
      scope: "char(10)",
    },
    { autoInc: true }
  )
  ctx.model.extend("channel", {
    saysHideExternal: "boolean",
  })

  ctx
    .command("says [content:el]", { strictOptions: true, captureQuote: false })
    .option("local", "-l")
    .option("global", "-g")
    .option("anonymous", "-a")
    .option("anonymous", "-A", { value: false })
    .option("show", "-s <id:natural>")
    .option("delete", "-d <id:natural>")
    .option("edit", "-e <id:natural>")
    .userFields(["authority", "permissions"])
    .channelFields(["saysHideExternal"])
    .before(({ session, options: o }) => {
      if ((o as any).help) return
      if (
        [o.local, o.global, o.show != null, o.delete != null].filter(x => x).length > 1 ||
        [o.anonymous, o.show, o.delete].filter(x => x != null).length > 1 ||
        [o.show, o.delete, o.edit].filter(x => x != null).length > 1
      )
        return session.i18n("lnnbot.general.options-conflict")
      if (!session.guildId && o.local && o.edit == null)
        return session.i18n(".not-in-guild")
    })
    .action(async ({ session, options, root }, elements) => {
      // 处理引用
      let content = elements?.join("").trim()
      let { member, user } = session.event ?? {}
      if (root === true && !content && session.quote) {
        elements = session.quote.elements.slice()

        if (!options.edit) {
          if (session.quote.user) {
            member = session.quote.member || {}
            user = session.quote.user
          } else if (elements[0]?.type === "author") {
            const authorEl = elements.shift()
            member = {}
            user = { nick: authorEl.toString(true), ...(authorEl.attrs as any) }
          }
        }
        content = elements.join("").trim()
      }
      const author =
        member?.nick || // 群昵称
        user?.nick || // 全局昵称（Discord）
        user?.name || // 用户名
        user?.id || // 用户ID
        session.userId

      const formatRecord = (data: SaysShow) =>
        session.i18n(data.anonymous ? ".show-anonymous" : ".show", {
          ...data,
          content: h.parse(data.content),
        })
      const confirm = async (prompt: h.Fragment) => {
        await session.send(session.i18n(".confirm-prompt", [prompt]))
        const content = await session.prompt()
        if (content?.toUpperCase() !== "Y") throw new SessionError(".cancelled")
      }
      const sameContentExists = async (content: string, scope: "global" | "local") => {
        const q: Query<SaysRecord> = { content, scope }
        if (scope === "local") q.gid = session.gid
        const data = await ctx.database.get("says", q, ["id"])
        return !!data.length
      }

      // == 显示名言 ==
      if (options.show != null) {
        const id = options.show
        const [data] = await ctx.database.get("says", id, SHOW_FIELDS.slice())
        if (!data) return session.i18n(".not-found", { id })
        return formatRecord(data)
      }

      // == 删除名言 ==
      if (options.delete != null) {
        const id = options.delete
        const [data] = await ctx.database.get("says", id, ["authorUid", "creatorUid"])
        if (!data) return session.i18n(".not-found", { id })

        if (
          ![data.authorUid, data.creatorUid].includes(session.uid) &&
          !(await ctx.permissions.test(config.deletePermission, session))
        )
          return session.i18n(".disallowed-delete")

        await confirm(session.i18n(".confirm-delete", { id }))
        await ctx.database.remove("says", id)
        return session.i18n(".deleted", { id })
      }

      // == 修改名言 ==
      if (options.edit != null) {
        const id = options.edit

        // 获取记录，验证名言存在且有权限修改
        const [data] = await ctx.database.get("says", id, [
          "content",
          "editCount",
          "authorUid",
          "creatorUid",
          "anonymous",
          "scope",
        ])
        if (!data) return session.i18n(".not-found", { id })
        if (![data.authorUid, data.creatorUid].includes(session.uid))
          return session.i18n(".disallowed-edit")

        const edit: Partial<SaysRecord> = {
          // 虽然投稿者和作者都能修改名言，但不管修改可见性还是内容，修改者都会成为投稿者
          // 即，假设A引用B说的话投稿名言，作者B将其修改为匿名，
          // B自己将成为这条名言的投稿者，A无权再修改
          creatorUid: session.uid,
        }

        // 修改可见性
        if (options.local) edit.scope = "local"
        else if (options.global) edit.scope = "global"
        if (options.anonymous != null && options.anonymous !== data.anonymous) {
          /*if (data.authorUid !== session.uid) {
            if (!options.anonymous) return session.i18n(".disallowed-unanonymize")
            await confirm(session.i18n(".confirm-anonymize", { id }))
          }*/
          edit.anonymous = options.anonymous
        }

        // 修改内容
        if (content) {
          // 验证编辑次数
          const editChances = session.resolve(config.editChances)
          if (data.editCount >= editChances)
            return session.i18n(".edit-chances-exhausted", {
              id,
              editCount: data.editCount,
              editChances,
            })

          // 验证相似度
          const minSimilarity = session.resolve(config.minSimilarity)
          const dist = distance(data.content, content)
          const sim = 1 - dist / Math.max(data.content.length, content.length)
          if (sim < minSimilarity) return session.i18n(".edit-change-too-significant")

          // 验证重复
          if (await sameContentExists(content, edit.scope || data.scope))
            return session.i18n(".duplicate-content")

          // 编辑者成为作者
          edit.author = author
          if (data.authorUid !== session.uid && !(options.anonymous ?? data.anonymous)) {
            await confirm(session.i18n(".confirm-transfer", { id }))
          }

          // 写入记录
          await ctx.database.set("says", id, row => ({
            ...edit,
            content,
            editCount: $.add(row.editCount, 1),
          }))
          return session.i18n(".edited", {
            id,
            editChances,
            editCount: data.editCount + 1,
          })
        }

        await ctx.database.set("says", id, edit)
        return session.i18n(".edited-visibility", { id })
      }

      // == 随机显示名言 ==
      if (!content) {
        if (session.channel?.saysHideExternal && options.global)
          return session.i18n(".disallowed-global")

        let where: Query<SaysRecord> =
          session.channel?.saysHideExternal || options.local
            ? { gid: session.gid, scope: "local" }
            : options.global
            ? { scope: "global" }
            : { $or: [{ scope: "global" }, { gid: session.gid }] }
        if (options.anonymous != null) where.anonymous = options.anonymous
        const [data] = await ctx.database
          .select("says", where)
          .project(SHOW_FIELDS)
          .orderBy(() => $.random())
          .limit(1)
          .execute()

        if (!data) {
          const filterEnabled =
            options.anonymous != null || options.local || options.global
          return session.i18n(filterEnabled ? ".no-match" : ".no-record")
        }
        return formatRecord(data)
      }

      // == 投稿名言 ==
      const scope = options.local ? "local" : "global"

      // 验证内容有效
      const allowElements = union(session.resolve(config.allowElements), ["text"])
      const check = (el: h) => {
        if (!allowElements.includes(el.type)) return false
        return el.children.every(check)
      }
      if (!elements.every(check)) return session.i18n(".disallowed-element")

      // 验证长度
      // 需要每个把XML标签视为固定的长度，以免附件data: URL过长导致超出限制
      const lengthLimit = session.resolve(config.lengthLimit)
      const cleanContent = content.replace(/<(?:"[^"]*"|[^">]*)+>/g, "\0".repeat(10))
      if (cleanContent.length > lengthLimit) return session.i18n(".too-long")

      // 转存文件
      if (ctx.assets) content = await ctx.assets.transform(content)

      // 验证重复
      if (await sameContentExists(content, scope))
        return session.i18n(".duplicate-content")

      // 写入记录
      const data = await ctx.database.create("says", {
        content,
        author,
        ctime: new Date(),
        gid: session.gid,
        creatorUid: session.uid,
        authorUid: `${session.platform}:${user?.id || session.userId}`,
        anonymous: !!options.anonymous,
        scope,
      })
      return session.i18n(options.anonymous ? ".created-anonymous" : ".created", data)
    })

  ctx
    .command("says-hideexternal [bool:string]", { authority: 3 })
    .channelFields(["saysHideExternal"])
    .action(async ({ session }, val) => {
      val = val?.toLowerCase()
      if (["t", "true", "1", "on", "y", "yes", "是"].includes(val)) {
        session.channel!.saysHideExternal = true
        return session.i18n(".enabled")
      }
      if (["f", "false", "0", "off", "n", "no", "否"].includes(val)) {
        session.channel!.saysHideExternal = false
        return session.i18n(".disabled")
      }
      return session.i18n(session.channel!.saysHideExternal ? ".true" : ".false")
    })

  ctx.i18n.define("zh-CN", zhCN)
}
