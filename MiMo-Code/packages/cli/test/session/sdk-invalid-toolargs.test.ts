import { describe, expect, test } from "bun:test"
import { createOpenAICompatible } from "@ai-sdk/openai-compatible"
import { stepCountIs, streamText, tool } from "ai"
import z from "zod"

// One complete tool-call delta carrying the full arguments string.
function toolCallResponse(args: string) {
  const body = (
    [
      { choices: [{ delta: { tool_calls: [{ index: 0, id: "call_x", function: { name: "read", arguments: args } }] } }] },
      { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
    ]
      .map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`)
      .join("") + "data: [DONE]\n\n"
  )
  return new Response(body, { headers: { "content-type": "text/event-stream" } })
}

function doneResponse() {
  return new Response(
    'data: {"choices":[{"delta":{"content":"Done."},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
    { headers: { "content-type": "text/event-stream" } },
  )
}

const cases = [
  { name: "invalid-JSON (missing brace)", args: '{"path":' },
  { name: "invalid-JSON (junk + newline)", args: 'ablr}"\r\n' },
  { name: "valid-JSON non-object (string)", args: '"abc"' },
  { name: "valid-JSON non-object (number)", args: "123" },
  { name: "valid-JSON non-object (array)", args: "[1]" },
  { name: "control valid object {}", args: "{}" },
  { name: "control valid object {path}", args: '{"path":"/tmp/example"}' },
] as const

describe("streamText tool-call arguments edge cases", () => {
  test.each(cases)("$name (args=%s)", async ({ name, args }) => {
    let executeCount = 0
    let fetchCalls = 0
    const requests: Array<{ messages: Array<{ role: string }> }> = []

    const provider = createOpenAICompatible({
      name: "test",
      baseURL: "https://example.test/v1",
      fetch: Object.assign(
        async (_url: RequestInfo | URL, init?: RequestInit) => {
          requests.push(JSON.parse(String(init?.body)))
          fetchCalls++
          if (fetchCalls === 1) return toolCallResponse(args)
          return doneResponse()
        },
        { preconnect: fetch.preconnect },
      ),
    })

    let streamError: { name?: string; message?: string } | null = null
    const partTypes: string[] = []
    const toolCalls: Array<{ toolName: string; input: unknown }> = []
    const toolErrors: Array<{ toolName: string; input: unknown; error: unknown }> = []
    let resultText: string | null = null

    try {
      const result = streamText({
        model: provider("test/model"),
        prompt: "Read the file.",
        maxRetries: 0,
        stopWhen: stepCountIs(2),
        tools: {
          read: tool({
            inputSchema: z.object({ path: z.string().optional() }),
            execute: async () => {
              executeCount++
              return "file contents"
            },
          }),
        },
      })

      for await (const part of result.fullStream) {
        partTypes.push(part.type)
        if (part.type === "tool-call") {
          toolCalls.push({ toolName: part.toolName, input: part.input })
        }
        if (part.type === "tool-error") {
          toolErrors.push({ toolName: part.toolName, input: part.input, error: part.error })
        }
      }
      resultText = await result.text
    } catch (e) {
      streamError = { name: (e as Error)?.name, message: (e as Error)?.message }
    }

    const summary = {
      case: name,
      args,
      executeCount,
      fetchCalls,
      streamError,
      resultText,
      partTypes,
      toolCalls,
      toolErrors,
      toolMessageRoles: requests.flatMap((r) => r.messages.map((m) => m.role)).filter((r) => r === "tool"),
    }
    // eslint-disable-next-line no-console
    console.log(JSON.stringify(summary, null, 2))

    if (name.startsWith("control valid object")) {
      expect(executeCount).toBe(1)
      expect(toolErrors).toHaveLength(0)
    } else {
      // invalid / non-object: zero execution, tool-error feedback, no silent drop
      expect(executeCount).toBe(0)
      expect(toolErrors.length).toBeGreaterThanOrEqual(1)
      expect(toolCalls.length).toBeGreaterThanOrEqual(1)
    }
  })
})
