import {
  $,
  Awaitable,
  Computed,
  Context,
  Dict,
  h,
  Query,
  Schema,
  Session,
  SessionError,
  union,
} from "koishi"
import type {} from "@koishijs/assets"
import { parse } from "@dgck81lnn/satori-element-input"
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
  lengthLimit: Schema.computed(Schema.number().min(80).max(99999).step(1).default(4000))
    .default(4000)
    .description("最大允许的内容长度。"),
  editChances: Schema.computed(Schema.number().min(0).max(10).step(1).default(3))
    .default(3)
    .description("每条名言的内容编辑次数限制。"),
  minSimilarity: Schema.computed(Schema.percent().role("slider").default(0.75))
    .default(0.75)
    .description("编辑名言内容时最少需要保持的相似度。"),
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

declare module "koishi" {
  interface Tables {
    says: SaysRecord
  }
  interface Channel {
    /** 是否禁止 says 指令随机显示名言时显示来自其他群组的全局名言。 */
    saysHideExternal: boolean
  }
  interface Events {
    /** 对投稿或修改名言的内容进行变换。 */
    "says/content"(
      session: Session,
      data: { elements: h[] },
      options: Dict<any>
    ): Awaitable<void>

    /** 返回内容以拦截名言的创建。 */
    "says/create"(
      session: Session,
      data: Partial<SaysRecord>
    ): Awaitable<undefined | boolean | h.Fragment>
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

      // 工具函数
      const parseContent = (data: Partial<SaysRecord> & { content: string }) => ({
        ...data,
        content: parse(data.content),
      })
      const formatRecord = (data: SaysRecord) =>
        session.i18n(data.anonymous ? ".show-anonymous" : ".show", parseContent(data))
      const confirm = async (prompt: h.Fragment) => {
        await session.send(session.i18n(".confirm-prompt", [prompt]))
        const content = await session.prompt()
        if (content?.toUpperCase() !== "Y") throw new SessionError(".cancelled")
      }
      const findSameContent = async (content: string, scope: "global" | "local") => {
        const q: Query<SaysRecord> = { content, scope }
        if (scope === "local") q.gid = session.gid
        const [data] = await ctx.database.get("says", q)
        return data && parseContent(data)
      }
      const transformContent = async () => {
        // 允许通过自定义事件转换内容
        const elementsRef = { elements }
        await ctx.serial(session, "says/content", session, elementsRef, options)
        ;({ elements } = elementsRef)
        content = elements.join("")

        // 检查不允许的元素
        const allowElements = union(session.resolve(config.allowElements), ["text"])
        const check = (el: h) => {
          if (!allowElements.includes(el.type)) return false
          return el.children.every(check)
        }
        if (!elements.every(check)) throw new SessionError(".disallowed-element")

        // 转存附件
        if (ctx.assets) {
          // 由于历史遗留，assets.transform 的签名只允许 string 参数，实际上传入 Element[] 可得 Element[]
          // 这里使用 Element[] 而非字符串参数，以规避标签前后换行符剔除的问题
          elements = await ctx.assets.transform(elements as any) as any
          content = elements.join("")
        }
      }

      // == 显示名言 ==
      if (options.show != null) {
        const id = options.show
        const [data] = await ctx.database.get("says", id)
        if (!data) return session.i18n(".not-found", { id })
        return formatRecord(data)
      }

      // == 删除名言 ==
      if (options.delete != null) {
        const id = options.delete
        const [data] = await ctx.database.get("says", id)
        if (!data) return session.i18n(".not-found", { id })
        const parsedData = parseContent(data)

        if (
          ![data.authorUid, data.creatorUid].includes(session.uid) &&
          !(await ctx.permissions.test(config.deletePermission, session))
        )
          return session.i18n(".disallowed-delete", parsedData)

        await confirm(session.i18n(".confirm-delete", parsedData))
        await ctx.database.remove("says", id)
        return session.i18n(".deleted", parsedData)
      }

      // == 修改名言 ==
      if (options.edit != null) {
        const id = options.edit

        // 检查是否指定了要修改的属性或内容
        if (!content && !options.local && !options.global && options.anonymous == null)
          return session.i18n(".nothing-to-edit")

        // 获取记录，验证名言存在且有权限修改
        const [data] = await ctx.database.get("says", id)
        if (!data) return session.i18n(".not-found", { id })
        const parsedData = parseContent(data)
        if (![data.authorUid, data.creatorUid].includes(session.uid))
          return session.i18n(".disallowed-edit", parsedData)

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
            return session.i18n(".edit-chances-exhausted", { ...parsedData, editChances })

          // 编辑者成为作者
          edit.author = author
          if (data.authorUid !== session.uid && !(options.anonymous ?? data.anonymous)) {
            await confirm(session.i18n(".confirm-transfer", parsedData))
          }

          // 变换内容
          await transformContent()

          // 验证相似度
          const minSimilarity = session.resolve(config.minSimilarity)
          const dist = distance(data.content, content)
          const sim = 1 - dist / Math.max(data.content.length, content.length)
          if (sim < minSimilarity)
            return session.i18n(".edit-change-too-significant", {
              ...parsedData,
              minSimilarity,
              sim,
            })

          // 验证重复
          const match = await findSameContent(content, edit.scope || data.scope)
          if (match) return session.i18n(".duplicate-content", { ...parsedData, match })

          // 写入记录
          await ctx.database.set("says", id, row => ({
            ...edit,
            content,
            editCount: $.add(row.editCount, 1),
          }))
          return session.i18n(".edited", {
            old: parsedData,
            edit: { ...edit, content: elements },
            ...parsedData,
            ...edit,
            content: elements,
            editChances,
            editCount: data.editCount + 1,
          })
        }

        await ctx.database.set("says", id, edit)
        return session.i18n(".edited-visibility", {
          old: parsedData,
          edit,
          ...parsedData,
          ...edit,
        })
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

      // 验证长度
      // 需要每个把XML标签视为固定的长度，以免附件data: URL过长导致超出限制
      const lengthLimit = session.resolve(config.lengthLimit)
      const cleanContent = content.replace(/<(?:"[^"]*"|[^">]*)+>/g, "\0".repeat(10))
      if (cleanContent.length > lengthLimit) return session.i18n(".too-long")

      // 触发事件以允许拦截创建
      let data: Partial<SaysRecord> = {
        content,
        author,
        ctime: new Date(),
        gid: session.gid,
        creatorUid: session.uid,
        authorUid: `${session.platform}:${user?.id || session.userId}`,
        anonymous: !!options.anonymous,
        scope,
      }
      const message = await ctx.serial(session, "says/create", session, data)
      if (typeof message === "string" || Array.isArray(message) || h.isElement(message))
        return message

      // 变换内容
      await transformContent()
      data.content = content

      // 验证重复
      const match = await findSameContent(content, data.scope)
      if (match)
        return session.i18n(".duplicate-content", { ...data, content: elements, match })

      // 写入记录
      data = await ctx.database.create("says", data)
      return session.i18n(options.anonymous ? ".created-anonymous" : ".created", {
        ...data,
        content: elements,
      })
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
