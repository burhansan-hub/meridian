import { getHeapStatistics } from "node:v8"

/** Default for MERIDIAN_PROCESS_MEMORY_LOG_MS; 0 turns the log off. */
export const DEFAULT_PROCESS_MEMORY_LOG_MS = 5 * 60_000

const mb = (bytes: number) => Math.round(bytes / 1_048_576)

/**
 * One line that splits resident memory into V8's heap, JavaScript buffers held
 * outside it, and the rest (native: SQLite, the SDK's native parts, the C
 * allocator). A long-running proxy whose RSS climbs with requests needs to
 * know which of the three grows before anything can be done about it.
 */
export function processMemoryLine(
  usage: NodeJS.MemoryUsage = process.memoryUsage(),
  heap: { heap_size_limit: number; malloced_memory: number } = getHeapStatistics(),
): string {
  const native = Math.max(0, usage.rss - usage.heapTotal - usage.external)
  return `[MEMORY] rss=${mb(usage.rss)}MB heapUsed=${mb(usage.heapUsed)}MB heapTotal=${mb(usage.heapTotal)}MB `
    + `external=${mb(usage.external)}MB arrayBuffers=${mb(usage.arrayBuffers)}MB native=${mb(native)}MB `
    + `v8Malloced=${mb(heap.malloced_memory)}MB heapLimit=${mb(heap.heap_size_limit)}MB`
}

/** Logs processMemoryLine every intervalMs (none when 0); the timer never keeps the process alive. */
export function startProcessMemoryLog(
  intervalMs: number,
  log: (line: string) => void = console.log,
): (() => void) | undefined {
  if (!(intervalMs > 0)) return undefined
  const timer = setInterval(() => log(processMemoryLine()), intervalMs)
  timer.unref?.()
  return () => clearInterval(timer)
}
