import { expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import ts from "typescript"
import { setTimeout as delay } from "node:timers/promises"

// Runs the server's own request-sweep closures (as authored in server.ts) against a
// counting sweep, the way bookkeeping-gc-checkpoint.test.ts runs sweepSessionGc.
function throttleHarness(minIntervalMs: number) {
  const source = ts.createSourceFile("server.ts", readFileSync("src/proxy/server.ts", "utf8"), ts.ScriptTarget.Latest, true)
  const wanted = ["cancelDeferredSessionGc", "startSessionGcSweep", "requestSessionGcSweep"]
  const found = new Map<string, string>()
  const visit = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && wanted.includes(node.name.getText(source)) && node.initializer) {
      found.set(node.name.getText(source), node.initializer.getText(source))
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  for (const name of wanted) if (!found.has(name)) throw new Error(`server closure ${name} missing`)
  const code = ts.transpileModule(`
    let sessionGcRunning, sessionGcDeferred, sessionGcClosed = false
    let sessionGcLastStartedAt = Number.NEGATIVE_INFINITY
    const sessionGcMinIntervalMs = ${minIntervalMs}
    const sweepSessionGc = () => {
      if (sessionGcRunning) return sessionGcRunning
      state.sweeps++
      sessionGcRunning = Promise.resolve().then(() => { sessionGcRunning = undefined })
      return sessionGcRunning
    }
    ${wanted.map(name => `const ${name} = ${found.get(name)};`).join("\n")}
    return {
      request: requestSessionGcSweep,
      start: startSessionGcSweep,
      close: () => { sessionGcClosed = true; cancelDeferredSessionGc() },
      deferred: () => sessionGcDeferred !== undefined,
    }`, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText
  const state = { sweeps: 0 }
  const api = new Function("state", code)(state) as {
    request: () => void; start: () => Promise<void>; close: () => void; deferred: () => boolean
  }
  return { state, ...api }
}

it("sweeps after the first published turn, then once per interval however many turns ask", async () => {
  const gc = throttleHarness(60)
  gc.request()
  expect(gc.state.sweeps).toBe(1)
  for (let i = 0; i < 20; i++) gc.request()
  expect(gc.state.sweeps).toBe(1)
  expect(gc.deferred()).toBe(true)
  await delay(90)
  expect(gc.state.sweeps).toBe(2)
  expect(gc.deferred()).toBe(false)
})

it("a sweep started for another reason covers the deferred request", async () => {
  const gc = throttleHarness(60)
  gc.request()
  gc.request()
  expect(gc.deferred()).toBe(true)
  await delay(1)
  await gc.start()
  expect(gc.state.sweeps).toBe(2)
  expect(gc.deferred()).toBe(false)
  await delay(90)
  expect(gc.state.sweeps).toBe(2)
})

it("0 keeps sweeping after every turn", async () => {
  const gc = throttleHarness(0)
  for (let i = 0; i < 3; i++) {
    gc.request()
    await delay(1)
  }
  expect(gc.state.sweeps).toBe(3)
  expect(gc.deferred()).toBe(false)
})

it("closing the backend drops the deferred sweep and ignores later requests", async () => {
  const gc = throttleHarness(30)
  gc.request()
  gc.request()
  expect(gc.deferred()).toBe(true)
  gc.close()
  expect(gc.deferred()).toBe(false)
  gc.request()
  await delay(60)
  expect(gc.state.sweeps).toBe(1)
})
