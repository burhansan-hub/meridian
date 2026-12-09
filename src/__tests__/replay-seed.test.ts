import { describe, expect, it } from "bun:test"
import { buildReplaySeed, claudeProjectDirName } from "../proxy/replaySeed"

let counter = 0
const options = {
  sessionId: "seed-session",
  cwd: "/app",
  model: "claude-sonnet-5-5",
  renderToolName: (name: string) => `mcp__litellm__${name}`,
  now: () => 1_000_000,
  uuid: () => `uuid-${++counter}`,
}

const parse = (lines: string[]) => lines.map((line) => JSON.parse(line))

describe("replay seed transcript", () => {
  it("keeps tool calls as tool calls, under the registered names, in one parent chain", () => {
    counter = 0
    const seed = buildReplaySeed([
      { role: "user", content: "Weather in Paris?" },
      { role: "assistant", content: [
        { type: "thinking", thinking: "private", signature: "sig" },
        { type: "text", text: "Checking." },
        { type: "tool_use", id: "toolu_1", name: "get_weather", input: { city: "Paris" } },
      ] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "18C", cache_control: { type: "ephemeral" } }] },
      { role: "assistant", content: [{ type: "text", text: "Paris: 18C." }] },
      { role: "user", content: "And Berlin?" },
    ], options)!
    expect(seed).toBeDefined()
    expect(seed.tail).toEqual([{ role: "user", content: "And Berlin?" }])
    expect(seed.awaitsToolResults).toBe(false)
    const entries = parse(seed.lines)
    expect(entries.map((entry) => entry.type)).toEqual(["user", "assistant", "user", "assistant"])
    expect(entries.map((entry) => entry.parentUuid)).toEqual([null, "uuid-1", "uuid-2", "uuid-3"])
    expect(seed.leafUuid).toBe("uuid-4")
    expect(entries.every((entry) => entry.sessionId === "seed-session" && entry.cwd === "/app")).toBe(true)
    // Thinking is dropped: its signature binds to the request that made it.
    expect(entries[1].message.content).toEqual([
      { type: "text", text: "Checking." },
      { type: "tool_use", id: "toolu_1", name: "mcp__litellm__get_weather", input: { city: "Paris" } },
    ])
    expect(entries[1].message.stop_reason).toBe("tool_use")
    expect(entries[2].message.content).toEqual([{ type: "tool_result", tool_use_id: "toolu_1", content: "18C" }])
    expect(entries[3].message.stop_reason).toBe("end_turn")
  })

  it("leaves the last call's results in the live tail", () => {
    counter = 0
    const seed = buildReplaySeed([
      { role: "user", content: "Weather in Paris?" },
      { role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "get_weather", input: { city: "Paris" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "18C" }] },
    ], options)!
    expect(seed.awaitsToolResults).toBe(true)
    expect(seed.tail).toHaveLength(1)
    expect(parse(seed.lines).map((entry) => entry.type)).toEqual(["user", "assistant"])
  })

  it("joins turns of one role and drops an assistant turn with nothing resumable", () => {
    counter = 0
    const seed = buildReplaySeed([
      { role: "user", content: "One" },
      { role: "assistant", content: [{ type: "thinking", thinking: "only", signature: "s" }] },
      { role: "user", content: "Two" },
      { role: "assistant", content: "Answer" },
      { role: "user", content: "Three" },
    ], options)!
    const entries = parse(seed.lines)
    expect(entries.map((entry) => entry.type)).toEqual(["user", "assistant"])
    expect(entries[0].message.content).toEqual([{ type: "text", text: "One" }, { type: "text", text: "Two" }])
  })

  it("refuses history it cannot resume faithfully", () => {
    // No earlier assistant turn.
    expect(buildReplaySeed([{ role: "user", content: "Hi" }], options)).toBeUndefined()
    // No live input after the last assistant turn.
    expect(buildReplaySeed([{ role: "user", content: "Hi" }, { role: "assistant", content: "Hello" }], options)).toBeUndefined()
    // A system message inside the history.
    expect(buildReplaySeed([
      { role: "user", content: "Hi" }, { role: "system", content: "note" }, { role: "assistant", content: "Hello" }, { role: "user", content: "Q" },
    ], options)).toBeUndefined()
    // A call whose result is missing.
    expect(buildReplaySeed([
      { role: "user", content: "Hi" },
      { role: "assistant", content: [{ type: "tool_use", id: "a", name: "t", input: {} }] },
      { role: "user", content: "no result" },
      { role: "assistant", content: "Done" },
      { role: "user", content: "Q" },
    ], options)).toBeUndefined()
    // A result without its call.
    expect(buildReplaySeed([
      { role: "user", content: [{ type: "tool_result", tool_use_id: "x", content: "r" }] },
      { role: "assistant", content: "Done" },
      { role: "user", content: "Q" },
    ], options)).toBeUndefined()
    // The last call's results are not in the live tail.
    expect(buildReplaySeed([
      { role: "user", content: "Hi" },
      { role: "assistant", content: [{ type: "tool_use", id: "a", name: "t", input: {} }] },
      { role: "user", content: "never mind" },
    ], options)).toBeUndefined()
  })

  it("names the project directory as Claude Code does", () => {
    expect(claudeProjectDirName("/app")).toBe("-app")
    expect(claudeProjectDirName("/tmp/seed.exp/cwd")).toBe("-tmp-seed-exp-cwd")
    const long = `/${"a".repeat(250)}`
    expect(claudeProjectDirName(long)).toMatch(new RegExp(`^-${"a".repeat(199)}-[0-9a-z]+$`))
  })
})
