import { describe, expect, test } from "bun:test"
import { createOpenAICompatible } from "@ai-sdk/openai-compatible"
import { convertReadableStreamToArray } from "@ai-sdk/provider-utils/test"
import { isParsableJson } from "@ai-sdk/provider-utils"

// 最小复现（issue #6, Claude 取证 组3 = 流式经 MiMoCode 运行时聚合器）
// 目的：判定「工具参数被污染（混入 \r / 换行 / ablr / 跨调用串扰）」是
//   ① 聚合器拼脏，还是 ② 聚合器保值传递了上游已脏的 delta。
// 聚合器逻辑（openai-compatible-chat-language-model.ts:612-613）只做
//   `toolCall.function.arguments += delta.function.arguments`，不清洗。
// 因此只要任一 delta 里带杂散字节，输出必脏 → 说明脏来自上游，
// 而非聚合器。

function response(deltas: unknown[][]) {
  return new Response(
    [
      ...deltas.map((tool_calls) => ({ choices: [{ delta: { tool_calls } }] })),
      { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
    ]
      .map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`)
      .join("") + "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } },
  )
}

async function stream(deltas: unknown[][]) {
  const result = await createOpenAICompatible({
    name: "test",
    baseURL: "https://example.test/v1",
    fetch: Object.assign(async () => response(deltas), { preconnect: fetch.preconnect }),
  })("test/model").doStream({
    prompt: [{ role: "user", content: [{ type: "text", text: "Read the file." }] }],
  })
  return convertReadableStreamToArray(result.stream)
}

describe("MiMo 最小复现：聚合器 vs 上游污染", () => {
  test("复现A: arguments delta 内混入杂散字节(\r、\\n、ablr)——聚合器是否保值传递", async () => {
    const parts = await stream([
      [{ index: 0, id: "call_a", function: { name: "read", arguments: '{"path":' } }],
      [{ index: 0, function: { arguments: '"/tmp/x"\r\n' } }],
      [{ index: 0, function: { arguments: 'ablr}' } }],
    ])
    const call = parts.find((p) => p.type === "tool-call")
    // 关键证据：聚合器对含 \r\n / "ablr" 的 delta 到底拼出了什么
    console.error("RECEIVED_JSON:", JSON.stringify(call?.input))
    console.error("RECEIVED_HEX:", [...Buffer.from(call?.input ?? "")].map((b) => b.toString(16).padStart(2, "0")).join(" "))
    // 对照组：isParsableJson 对各中间态的真实判定（解释何时提前 end / hasFinished）
    for (const s of ['{"path":', '{"path":"/tmp/x"\r\n', '{"path":"/tmp/x"\r\nablr}', '{"path":"/tmp/x"}']) {
      console.error(`PARSABLE ${JSON.stringify(s)} => ${isParsableJson(s)}`)
    }
  })

  test("复现A0(对照): 同样三帧但去掉 \\r\\n 用纯字符串——是否就不再丢前缀", async () => {
    const parts = await stream([
      [{ index: 0, id: "call_a", function: { name: "read", arguments: '{"path":' } }],
      [{ index: 0, function: { arguments: '"/tmp/x"' } }],
      [{ index: 0, function: { arguments: "}" } }],
    ])
    const call = parts.find((p) => p.type === "tool-call")
    console.error("A0_RECEIVED:", JSON.stringify(call?.input))
  })

  test("复现B: 跨调用串扰——call0 与 call1 交错，后续帧 index 越界/缺失如何归属", async () => {
    const parts = await stream([
      [
        { index: 0, id: "call_0", function: { name: "read", arguments: '{"a":' } },
        { index: 1, id: "call_1", function: { name: "write", arguments: '{"b":' } },
      ],
      // 后续帧无 id、也无 index（部分 provider 省略 index）——前沿逻辑按什么归属？
      [{ function: { arguments: "1}" } }],
    ])
    const calls = parts.filter((p) => p.type === "tool-call")
    // 若省略 index 导致错位合并，则算聚合器串扰；否则是上游协议不合规
    expect(calls.map((c) => c.input)).toEqual(['{"a":1}', '{"b":}'])
  })

  test("复现C: 合并到同一 index 的重复 id/重复 name 是否会重复追加", async () => {
    const parts = await stream([
      [{ index: 0, id: "call_x", function: { name: "read", arguments: '{"path":' } }],
      [{ index: 0, id: "call_x", function: { name: "read", arguments: '"/tmp/example"}' } }],
    ])
    const call = parts.find((p) => p.type === "tool-call")
    expect(call?.input).toBe('{"path":"/tmp/example"}')
    expect(parts.filter((p) => p.type === "tool-input-start")).toHaveLength(1)
  })
})
