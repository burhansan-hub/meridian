/**
 * A passthrough fresh replay resumes a seed transcript instead of reading the
 * history as user text. Replayed as `[Assistant: Previously called tool: …]`,
 * a long tool-heavy history led Claude to write its calls into the answer
 * (`</parameter></invoke>`) rather than make them.
 */

import { afterAll, beforeEach, describe, expect, it, mock } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { installSdkMock } from "./sdkMock"
import { installLoggerMock } from "./loggerMock"
import { installMcpToolsMock } from "./mcpToolsMock"
import { assistantMessage, resolveMockSdkSessionId } from "./helpers"

const configDir = mkdtempSync(join(tmpdir(), "replay-seed-config-"))
const sessionDir = mkdtempSync(join(tmpdir(), "replay-seed-sessions-"))
process.env.CLAUDE_CONFIG_DIR = configDir
process.env.CLAUDE_PROXY_SESSION_DIR = sessionDir

interface Captured {
  prompt: unknown
  options: { resume?: string; forkSession?: boolean; sessionId?: string; resumeSessionAt?: string; cwd?: string }
  seedAtSpawn?: string
}
let captured: Captured[] = []
let mockMessages: unknown[] = []
let failSeededAttempt = false

function seedPath(options: Captured["options"]): string | undefined {
  if (!options.resume) return undefined
  const projects = join(configDir, "projects")
  if (!existsSync(projects)) return undefined
  for (const dir of require("node:fs").readdirSync(projects)) {
    const file = join(projects, dir, `${options.resume}.jsonl`)
    if (existsSync(file)) return file
  }
  return undefined
}

installSdkMock(() => ({
  query: (params: any) => {
    const options = params.options || {}
    const file = seedPath(options)
    const entry: Captured = { prompt: params.prompt, options, seedAtSpawn: file ? readFileSync(file, "utf8") : undefined }
    captured.push(entry)
    const sessionId = resolveMockSdkSessionId(options, "sdk-default")
    const failing = failSeededAttempt && Boolean(options.resume)
    return (async function* () {
      // A structured prompt is an SDK input stream: read it as the CLI would.
      if (typeof params.prompt !== "string") {
        const inputs: unknown[] = []
        for await (const input of params.prompt) inputs.push(input)
        entry.prompt = inputs
      }
      if (failing) throw new Error("No conversation found with session ID")
      for (const msg of mockMessages) yield { ...(msg as object), session_id: sessionId }
    })()
  },
  createSdkMcpServer: () => ({ type: "sdk", name: "litellm", instance: {} }),
  tool: () => ({}),
}), "proxy-replay-seed.test.ts")

installLoggerMock(() => ({
  claudeLog: () => {},
  withClaudeLogContext: (_ctx: unknown, fn: () => unknown) => fn(),
}))

installMcpToolsMock(() => ({
  createOpencodeMcpServer: () => ({ type: "sdk", name: "opencode", instance: {} }),
}))

const { createProxyServer, clearSessionCache } = await import("../proxy/server")
const { clearSharedSessions } = await import("../proxy/sessionStore")

afterAll(() => {
  rmSync(configDir, { recursive: true, force: true })
  rmSync(sessionDir, { recursive: true, force: true })
  delete process.env.CLAUDE_CONFIG_DIR
  delete process.env.CLAUDE_PROXY_SESSION_DIR
  mock.restore()
})

const tools = [{ name: "get_weather", description: "Weather", input_schema: { type: "object", properties: { city: { type: "string" } } } }]
const history = [
  { role: "user", content: "Weather in Paris?" },
  { role: "assistant", content: [
    { type: "text", text: "Checking." },
    { type: "tool_use", id: "toolu_1", name: "get_weather", input: { city: "Paris" } },
  ] },
  { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "18C" }] },
  { role: "assistant", content: [{ type: "text", text: "Paris: 18C." }] },
]

async function post(messages: unknown[], session: string) {
  const { app } = createProxyServer({ port: 0, host: "127.0.0.1" })
  const response = await app.fetch(new Request("http://localhost/v1/messages", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-meridian-agent": "passthrough", "x-litellm-session-id": session },
    body: JSON.stringify({ model: "claude-sonnet-4-5", max_tokens: 128, stream: false, tools, messages }),
  }))
  expect(response.status).toBe(200)
  return response.json()
}

function promptText(prompt: unknown): string {
  return typeof prompt === "string" ? prompt : JSON.stringify(prompt ?? "")
}

beforeEach(async () => {
  captured = []
  failSeededAttempt = false
  mockMessages = [assistantMessage([{ type: "text", text: "ok" }])]
  await clearSessionCache()
  clearSharedSessions()
})

describe("passthrough fresh replay resumes a seed transcript", () => {
  it("forks a seed holding the real tool calls and sends only the live question", async () => {
    await post([...history, { role: "user", content: "And Berlin?" }], "seed-question")
    expect(captured).toHaveLength(1)
    const { options, prompt, seedAtSpawn } = captured[0]!
    expect(options.resume).toMatch(/^[0-9a-f-]{36}$/)
    expect(options.forkSession).toBe(true)
    expect(options.sessionId).toMatch(/^[0-9a-f-]{36}$/)
    expect(options.sessionId).not.toBe(options.resume)
    expect(options.resumeSessionAt).toBeUndefined()
    const entries = seedAtSpawn!.trim().split("\n").map((line) => JSON.parse(line))
    expect(entries.map((entry) => entry.type)).toEqual(["user", "assistant", "user", "assistant"])
    expect(entries[1].message.content[1]).toEqual({
      type: "tool_use", id: "toolu_1", name: "mcp__litellm__get_weather", input: { city: "Paris" },
    })
    expect(entries[2].message.content[0]).toMatchObject({ type: "tool_result", tool_use_id: "toolu_1" })
    const text = promptText(prompt)
    expect(text).toContain("And Berlin?")
    expect(text).not.toContain("Previously called tool")
    expect(text).not.toContain("Paris: 18C.")
    // The seed is gone once the turn's transcript work ends.
    expect(seedPath(options)).toBeUndefined()
  })

  it("answers the last seeded call with real tool_result blocks at that call", async () => {
    const pending = [
      { role: "user", content: "Weather in Paris?" },
      { role: "assistant", content: [{ type: "tool_use", id: "toolu_9", name: "get_weather", input: { city: "Paris" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_9", content: "18C" }] },
    ]
    await post(pending, "seed-results")
    const { options, prompt, seedAtSpawn } = captured[0]!
    const entries = seedAtSpawn!.trim().split("\n").map((line) => JSON.parse(line))
    expect(options.resumeSessionAt).toBe(entries.at(-1).uuid)
    expect(options.forkSession).toBe(true)
    expect(promptText(prompt)).toContain("\"tool_result\"")
    expect(promptText(prompt)).not.toContain("Recorded tool result")
  })

  it("replays as text once when the seeded attempt fails before any output", async () => {
    failSeededAttempt = true
    await post([...history, { role: "user", content: "And Berlin?" }], "seed-fallback")
    expect(captured).toHaveLength(2)
    expect(captured[0]!.options.resume).toBeDefined()
    expect(captured[1]!.options.resume).toBeUndefined()
    expect(promptText(captured[1]!.prompt)).toContain("Previously called tool")
    expect(seedPath(captured[0]!.options)).toBeUndefined()
  })

  it("keeps the text replay for history without an earlier assistant turn", async () => {
    await post([{ role: "user", content: "Hello" }], "seed-none")
    expect(captured[0]!.options.resume).toBeUndefined()
  })
})
