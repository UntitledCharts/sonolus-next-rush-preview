import type { Bridge } from "./assets.js"
import { startEngine } from "./engine.js"
import type { WorkerRequest, WorkerResponse } from "./engine.js"

interface WorkerScope {
    addEventListener(type: "message", listener: (event: MessageEvent<WorkerRequest>) => void): void
    postMessage(message: WorkerResponse, transfer?: Transferable[]): void
}

const scope = globalThis as unknown as WorkerScope
let bridge: Bridge | null = null
let wasm: WebAssembly.Module | null = null
// which module the page sent, as each message brings its own copy of the same module
let moduleId = 0
let bridgeModule = -1

function answer(id: number, run: () => unknown) {
    try {
        const value = run()
        const message: WorkerResponse = { type: "result", id, ok: true, value }
        if (value instanceof Uint8Array && value.buffer instanceof ArrayBuffer) scope.postMessage(message, [value.buffer])
        else scope.postMessage(message)
    } catch (error) {
        scope.postMessage({ type: "result", id, ok: false, error: error instanceof Error ? error.message : String(error) })
    }
}

function loaded() {
    if (!bridge) throw new Error("No Watch session loaded")
    return bridge
}

scope.addEventListener("message", event => {
    const request = event.data
    if (request.type === "probe") {
        wasm = request.wasm
        moduleId = request.moduleId
        answer(request.id, () => null)
    } else if (request.type === "load") {
        if (!wasm) {
            answer(request.id, () => { throw new Error("The worker has no WebAssembly module") })
            return
        }
        // a worker kept from an earlier player reuses its instance and the engine read into it
        const instance = bridge && bridgeModule === moduleId ? bridge : "new"
        const loading = moduleId
        startEngine({ ...request.files, wasm }, value => scope.postMessage({ type: "progress", value }), instance).then(
            started => {
                bridge = started.bridge
                bridgeModule = loading
                scope.postMessage({ type: "result", id: request.id, ok: true, value: started.result })
            },
            error => scope.postMessage({
                type: "result",
                id: request.id,
                ok: false,
                error: error instanceof Error ? error.message : String(error),
            }),
        )
    } else if (request.type === "setOptions") {
        answer(request.id, () => loaded().setOptions(request.options))
    } else if (request.type === "setAspect") {
        answer(request.id, () => loaded().setAspect(request.aspect))
    } else if (request.type === "setTouches") {
        answer(request.id, () => loaded().setTouches(request.settings))
    } else {
        answer(request.id, () => loaded().frameBytes(request.time, request.seek))
    }
})
