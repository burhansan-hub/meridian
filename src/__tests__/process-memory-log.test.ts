import { expect, it } from "bun:test"
import { setTimeout as delay } from "node:timers/promises"
import { processMemoryLine, startProcessMemoryLog } from "../proxy/processMemory"

const MB = 1_048_576

it("splits resident memory into the V8 heap, JavaScript buffers and native memory", () => {
  const line = processMemoryLine(
    { rss: 600 * MB, heapTotal: 200 * MB, heapUsed: 150 * MB, external: 50 * MB, arrayBuffers: 40 * MB },
    { heap_size_limit: 4144 * MB, malloced_memory: 2 * MB },
  )
  expect(line).toBe("[MEMORY] rss=600MB heapUsed=150MB heapTotal=200MB external=50MB arrayBuffers=40MB "
    + "native=350MB v8Malloced=2MB heapLimit=4144MB")
})

it("logs on its interval until stopped, and not at all when the interval is 0", async () => {
  expect(startProcessMemoryLog(0)).toBeUndefined()
  const lines: string[] = []
  const stop = startProcessMemoryLog(10, line => lines.push(line))!
  await delay(35)
  stop()
  const seen = lines.length
  expect(seen).toBeGreaterThanOrEqual(2)
  expect(lines[0]).toMatch(/^\[MEMORY\] rss=\d+MB .* heapLimit=\d+MB$/)
  await delay(30)
  expect(lines.length).toBe(seen)
})
