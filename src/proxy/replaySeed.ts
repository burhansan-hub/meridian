/** Pure construction of a Claude Code transcript from client history, so a
 * fresh replay can resume it instead of reading the history as user text. */
import { normalizeStructuredUserContent } from "./replay"

interface ClientMessage {
  role: string
  content: unknown
}

export interface ReplaySeedOptions {
  /** Session ID of the seed transcript; the turn forks it into its own target. */
  sessionId: string
  /** Working directory the SDK child runs in; Claude Code records it per entry. */
  cwd: string
  /** Model the seeded assistant turns are attributed to. */
  model: string
  /** Client tool name -> tool name the SDK registered (`mcp__<server>__<name>`). */
  renderToolName?: (name: string) => string
  /** Keep `tool_reference` blocks (client-owned tool search); text notes otherwise. */
  keepToolReferences?: boolean
  now?: () => number
  uuid: () => string
}

export interface ReplaySeed {
  /** JSONL lines of the seed transcript, in order. */
  lines: string[]
  /** UUID of the last seeded entry: the assistant turn the live tail answers. */
  leafUuid: string
  /** Client messages after the last assistant turn: the live input of this turn. */
  tail: ClientMessage[]
  /** The last seeded assistant turn called tools, so the tail carries their results. */
  awaitsToolResults: boolean
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function blocks(content: unknown): unknown[] {
  if (Array.isArray(content)) return content
  if (typeof content === "string") return content.length > 0 ? [{ type: "text", text: content }] : []
  return []
}

function withoutCacheControl(block: Record<string, unknown>): Record<string, unknown> {
  const { cache_control: _cacheControl, ...rest } = block
  return rest
}

/** Text and tool calls only: thinking signatures bind to the request that
 * produced them, and server-tool blocks cannot be resumed without their
 * provider-side state. */
function assistantBlocks(content: unknown, renderToolName?: (name: string) => string): Record<string, unknown>[] {
  return blocks(content).flatMap((block) => {
    if (!record(block)) return []
    if (block.type === "text" && typeof block.text === "string") {
      return block.text.length > 0 ? [withoutCacheControl(block)] : []
    }
    if (block.type === "tool_use" && typeof block.id === "string" && typeof block.name === "string") {
      return [{
        type: "tool_use",
        id: block.id,
        name: renderToolName ? renderToolName(block.name) : block.name,
        input: record(block.input) ? block.input : {},
      }]
    }
    return []
  })
}

function userBlocks(content: unknown, options: ReplaySeedOptions): unknown[] {
  const normalized = normalizeStructuredUserContent(
    blocks(content).map((block) => record(block) ? withoutCacheControl(block) : block),
    true,
    undefined,
    options.renderToolName,
    options.keepToolReferences ?? true,
  )
  return Array.isArray(normalized) ? normalized : []
}

function toolUseIds(content: Record<string, unknown>[]): string[] {
  return content.flatMap((block) => block.type === "tool_use" ? [block.id as string] : [])
}

function toolResultIds(content: unknown[]): Set<string> {
  return new Set(content.flatMap((block) =>
    record(block) && block.type === "tool_result" && typeof block.tool_use_id === "string" ? [block.tool_use_id] : []))
}

/**
 * Seed transcript for `messages`, or `undefined` when the history cannot be
 * resumed faithfully and must be replayed as text: no earlier assistant turn,
 * a role other than user/assistant before the live tail, a tool call without
 * its result, a result without its call, or no live input after the last
 * assistant turn.
 */
export function buildReplaySeed(messages: readonly ClientMessage[], options: ReplaySeedOptions): ReplaySeed | undefined {
  const lastAssistant = messages.findLastIndex((message) => message.role === "assistant")
  if (lastAssistant < 0) return undefined
  const tail = messages.slice(lastAssistant + 1)
  if (tail.length === 0 || !tail.some((message) => message.role === "user")) return undefined
  const history = messages.slice(0, lastAssistant + 1)
  if (history.some((message) => message.role !== "user" && message.role !== "assistant")) return undefined

  // Consecutive turns of one role become one; an assistant turn with nothing
  // resumable left (thinking only) disappears and its neighbours join.
  const turns: Array<{ role: "user" | "assistant"; content: unknown[] }> = []
  for (const message of history) {
    const role = message.role as "user" | "assistant"
    const content = role === "assistant"
      ? assistantBlocks(message.content, options.renderToolName)
      : userBlocks(message.content, options)
    if (content.length === 0) continue
    const previous = turns.at(-1)
    if (previous?.role === role) previous.content.push(...content)
    else turns.push({ role, content: [...content] })
  }
  if (turns[0]?.role !== "user" || turns.at(-1)?.role !== "assistant") return undefined

  // Every call has its result in the next turn, and every result its call in
  // the turn before; the last turn's results arrive in the tail.
  for (let index = 0; index < turns.length; index++) {
    const turn = turns[index]!
    if (turn.role === "assistant") {
      const next = turns[index + 1]
      if (!next) continue
      const answered = toolResultIds(next.content)
      if (toolUseIds(turn.content as Record<string, unknown>[]).some((id) => !answered.has(id))) return undefined
    } else {
      const called = new Set(index > 0 ? toolUseIds(turns[index - 1]!.content as Record<string, unknown>[]) : [])
      for (const id of toolResultIds(turn.content)) if (!called.has(id)) return undefined
    }
  }
  const pending = toolUseIds(turns.at(-1)!.content as Record<string, unknown>[])
  if (pending.length > 0) {
    const firstLive = tail.find((message) => message.role === "user")
    const answered = toolResultIds(blocks(firstLive?.content))
    if (pending.some((id) => !answered.has(id))) return undefined
  }

  const now = options.now ?? Date.now
  const start = now() - turns.length
  let parentUuid: string | null = null
  const lines = turns.map((turn, index) => {
    const uuid = options.uuid()
    const message = turn.role === "user"
      ? { role: "user", content: turn.content }
      : {
        id: `msg_meridian_seed_${index}`,
        type: "message",
        role: "assistant",
        model: options.model,
        content: turn.content,
        stop_reason: toolUseIds(turn.content as Record<string, unknown>[]).length > 0 ? "tool_use" : "end_turn",
        stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      }
    const entry = {
      parentUuid,
      isSidechain: false,
      userType: "external",
      cwd: options.cwd,
      sessionId: options.sessionId,
      type: turn.role,
      message,
      uuid,
      timestamp: new Date(start + index).toISOString(),
    }
    parentUuid = uuid
    return JSON.stringify(entry)
  })
  return { lines, leafUuid: parentUuid!, tail, awaitsToolResults: pending.length > 0 }
}

/** Claude Code's project directory name for a working directory (its own rule:
 * every non-alphanumeric becomes `-`; past 200 characters, a djb2 suffix). */
export function claudeProjectDirName(cwd: string): string {
  const name = cwd.replace(/[^a-zA-Z0-9]/g, "-")
  if (name.length <= 200) return name
  let hash = 0
  for (let index = 0; index < cwd.length; index++) hash = ((hash << 5) - hash + cwd.charCodeAt(index)) | 0
  return `${name.slice(0, 200)}-${Math.abs(hash).toString(36)}`
}
