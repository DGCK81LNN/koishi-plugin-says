import { Context, h, Logger } from "koishi"
import * as says from "../src"
import memory from "@minatojs/driver-memory"
import mock from "@koishijs/plugin-mock"

const app = new Context()

app.plugin(says, {
  allowElements: ["img"],
  lengthLimit: 200,
  editChances: 3,
  minSimilarity: 0.8,
  deletePermission: ["authority:3"],
})
app.plugin(mock, { selfId: "514" })
// @ts-ignore
app.plugin(memory)

new Logger("says").level = 3

const client1 = app.mock.client("123", "321")
const client2 = app.mock.client("456", "654")
const client3 = app.mock.client("789")

before(async () => {
  await app.start()
})

after(() => app.stop())

describe("koishi-plugin-says", () => {
  beforeEach(async () => {
    await app.database.dropAll()
    await app.mock.initUser("123", 1)
    await app.mock.initUser("456", 3)
  })

  it("filtering", async () => {
    await client1.shouldReply("says 114514", "成功投稿 123 的名言 #1。")
    await client2.shouldReply("says", "[#1]「114514」\n    —— 123")

    await client2.shouldReply("says -a 1919810", "成功投稿匿名名言 #2。")
    await client1.shouldReply("says -s 2", "[#2]「1919810」")

    await client1.shouldReply("says -l", "未找到符合条件的名言。")
    await client1.shouldReply("says -g -a", "[#2]「1919810」")
    await client1.shouldReply("says -g -A", "[#1]「114514」\n    —— 123")
    await client1.shouldReply("says -s 99", "名言 #99 不存在。")

    await client1.shouldReply("says 1919810", "投稿失败，因为相同的名言已存在：#2")
  })

  it("local records", async () => {
    await client1.shouldReply("says -l 114514", "成功投稿 123 的名言 #1。")
    await client1.shouldReply("says", "[#1]「114514」\n    —— 123")
    await client2.shouldReply("says", "当前没有任何名言。")

    await client2.shouldReply("says -l 114514", "成功投稿 456 的名言 #2。")
    await client2.shouldReply("says -l 114514", "投稿失败，因为相同的名言已存在：#2")
  })

  it("deletion", async () => {
    await client1.shouldReply("says -l 114514", "成功投稿 123 的名言 #1。")
    await client2.shouldReply("says -l 1919810", "成功投稿 456 的名言 #2。")

    await client2.shouldReply("says -d 1", "确定删除名言 #1 吗？发送 Y 以确认。")
    await client2.shouldReply("n", "操作已取消。")
    await client2.shouldReply("says -d 1", "确定删除名言 #1 吗？发送 Y 以确认。")
    await client2.shouldReply("Y", "成功删除名言 #1。")

    await client1.shouldReply("says -d 2", "您不是这条名言的作者或投稿者，无权删除。")
    await client2.shouldReply("says -d 99", "名言 #99 不存在。")
  })

  it("visibility editing", async () => {
    await client1.shouldReply("says 114514", "成功投稿 123 的名言 #1。")
    await client2.shouldReply("says", "[#1]「114514」\n    —— 123")

    await client2.shouldReply("says -e 1 -l", "您不是这条名言的作者或投稿者，无权修改。")
    await client1.shouldReply("says -e 1 -l", "名言 #1 的可见性已更改。")
    await client2.shouldReply("says", "当前没有任何名言。")

    await client1.shouldReply("says -e 1 -a", "名言 #1 的可见性已更改。")
    await client1.shouldReply("says", "[#1]「114514」")

    await client1.shouldReply("says -e 1 -g -A", "名言 #1 的可见性已更改。")
    await client2.shouldReply("says", "[#1]「114514」\n    —— 123")

    await client1.shouldReply("says -e 1", "您没有指定要修改的属性或内容。")

    await client2.shouldReply("says -e 99 -l", "名言 #99 不存在。")
  })

  it("content editing", async () => {
    await client1.shouldReply("says 114514", "成功投稿 123 的名言 #1。")
    await client2.shouldReply("says", "[#1]「114514」\n    —— 123")

    await client2.shouldReply("says -a 114513", "成功投稿匿名名言 #2。")

    await client2.shouldReply(
      "says -e 1 1919810",
      "您不是这条名言的作者或投稿者，无权修改。"
    )
    await client1.shouldReply(
      "says -e 1 1919810",
      "内容改动过大，编辑失败；请考虑重新投稿一条名言。"
    )
    await client1.shouldReply("says -e 1 114513", "投稿失败，因为相同的名言已存在：#2")
    await client1.shouldReply(
      "says -e 1 114515",
      "成功编辑名言 #1；该名言已被编辑过 1 次，剩余 2 次编辑机会。"
    )
    await client2.shouldReply("says -s 1", "[#1]「114515」\n    —— 123")

    await client1.shouldReply(
      "says -e 1 114516",
      "成功编辑名言 #1；该名言已被编辑过 2 次，剩余 1 次编辑机会。"
    )
    await client1.shouldReply(
      "says -e 1 114517",
      "成功编辑名言 #1；该名言已被编辑过 3 次，剩余 0 次编辑机会。"
    )
    await client1.shouldReply(
      "says -e 1 114518",
      "名言 #1 的编辑次数已用尽，无法再次编辑。"
    )
    await client2.shouldReply("says -s 1", "[#1]「114517」\n    —— 123")
  })

  it("quoting", async () => {
    await client1.shouldReply(
      '<quote><author id="456" name="456"/>114514</quote> says -a',
      "成功投稿匿名名言 #1。"
    )
    await client2.shouldReply("says", "[#1]「114514」")

    await client1.shouldReply("says -e 1 -A", "名言 #1 的可见性已更改。")
    await client2.shouldReply("says", "[#1]「114514」\n    —— 456")

    await client2.shouldReply("says -e 1 -a", "名言 #1 的可见性已更改。")
    await client2.shouldReply("says", "[#1]「114514」")
    await client1.shouldReply("says -e 1 -A", "您不是这条名言的作者或投稿者，无权修改。")

    await client2.shouldReply(
      '<quote><author id="123" name="123"/>1919810</quote> says',
      "成功投稿 123 的名言 #2。"
    )
    await client2.shouldReply("says -s 2", "[#2]「1919810」\n    —— 123")
    await client2.shouldReply(
      "says -e 2 1919811",
      "名言 #2 的署名将变为您自己，确定要这样做吗？发送 Y 以确认。"
    )
    await client2.shouldReply(
      "Y",
      "成功编辑名言 #2；该名言已被编辑过 1 次，剩余 2 次编辑机会。"
    )
    await client2.shouldReply("says -s 2", "[#2]「1919811」\n    —— 456")
  })

  it("length and elements limit", async () => {
    const longContent = "A".repeat(500)
    await client1.shouldReply(`says ${longContent}`, "内容过长。")

    await client1.shouldReply(
      'says <video src="https://example.com/foo.mp4"/>',
      "不支持的内容。"
    )
  })

  it("hideexternal", async () => {
    await client1.shouldReply("says 114514", "成功投稿 123 的名言 #1。")
    await client2.shouldReply("says", "[#1]「114514」\n    —— 123")

    await client2.shouldReply("says-hideexternal yes", "已禁止显示来自其他群组的名言。")
    await client2.shouldReply("says-hideexternal", "当前禁止显示来自其他群组的名言。")
    await client2.shouldReply("says", "当前没有任何名言。")
    await client2.shouldReply("says -g", "本群组不允许随机显示全局名言。")

    await client2.shouldReply("says-hideexternal off", "已允许显示来自其他群组的名言。")
    await client2.shouldReply("says-hideexternal", "当前允许显示来自其他群组的名言。")
    await client2.shouldReply("says", "[#1]「114514」\n    —— 123")
  })

  it("usage errors", async () => {
    await client3.shouldReply("says -l -g", "选项冲突，请检查。")
    await client3.shouldReply("says -s 1 -a", "选项冲突，请检查。")
    await client3.shouldReply("says -s 1 -d 2", "选项冲突，请检查。")
    await client3.shouldReply("says -l 114514", "当前不在群组环境中。")
  })

  it("content transformer", async () => {
    const disposeTransformer = app.on("says/content", (session, data) => {
      data.elements = h.transform(data.elements, {
        at: a => `@${a.type || a.name}`,
      })
    })
    try {
      await client1.shouldReply('says -a <at type="all"/> 愺', "成功投稿匿名名言 #1。")
      await client1.shouldReply("says -s 1", "[#1]「@all 愺」")

      await client2.shouldReply(
        'says -a <at name="Alice"/> 114514',
        "成功投稿匿名名言 #2。"
      )
      await client2.shouldReply("says -s 2", "[#2]「@Alice 114514」")
      await client2.shouldReply(
        'says -e 2 <at name="Alis"/> 114514',
        "成功编辑名言 #2；该名言已被编辑过 1 次，剩余 2 次编辑机会。"
      )
      await client2.shouldReply("says -s 2", "[#2]「@Alis 114514」")
    } finally {
      disposeTransformer()
    }
  })

  it("creation blocker", async () => {
    const disposeTransformer = app.on("says/create", (session, data) => {
      if (session.userId === "456") return "nope"
    })
    try {
      await client1.shouldReply('says 愺', "成功投稿 123 的名言 #1。")
      await client2.shouldReply('says 愺', "nope")
    } finally {
      disposeTransformer()
    }
  })
})
