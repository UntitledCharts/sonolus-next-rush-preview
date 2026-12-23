import { jitImports } from "./assets.js"
import type { Bridge } from "./assets.js"
import { startEngine } from "./engine.js"
import type { OffscreenSupport, Scene, View, WorkerRequest, WorkerResponse } from "./engine.js"
import { context2d, createCanvas } from "./canvas.js"
import { FrameData } from "./frame.js"
import { Graphics, graphicsContext } from "./graphics.js"
import { frameBytes, setAspect, setOptions, stopSharing } from "./parallel.js"
import type { ShareRequest, ShareResponse, ThreadRequest, ThreadResponse } from "./parallel.js"

interface WorkerScope {
    addEventListener(type: "message",
        listener: (event: MessageEvent<WorkerRequest | ShareRequest | ThreadRequest>) => void): void
    postMessage(message: WorkerResponse | ShareResponse | ThreadResponse, transfer?: Transferable[]): void
}

interface ThreadExports {
    __stack_pointer: WebAssembly.Global
    __wasm_init_tls(pointer: number): void
    __indirect_function_table: WebAssembly.Table
    thread_run(): void
}

// Runs this worker as a thread on the runtime's shared memory: its own instance, stack, thread-local storage
// and compiled callbacks, and then the runtime's parallel updates for as long as the worker lives.
async function startThread(request: ThreadRequest) {
    const instance = await WebAssembly.instantiate(request.module, { env: { memory: request.memory, progress() {} } })
    const exports = instance.exports as unknown as ThreadExports & Record<string, WebAssembly.ExportValue>
    exports.__stack_pointer.value = request.stack
    exports.__wasm_init_tls(request.tls)
    if (request.jit) {
        const compiled = await WebAssembly.instantiate(request.jit.module, {
            env: { memory: request.memory, ...Object.fromEntries(jitImports.map(name => [name, exports[name]])) },
        })
        const functions = Object.keys(compiled.exports).length
        const table = exports.__indirect_function_table
        const base = table.grow(functions)
        // the runtime calls its compiled callbacks by their place in the table, which must be the same here
        if (base !== request.jit.base) throw new Error("The thread's function table does not match the runtime's")
        for (let i = 0; i < functions; i++) table.set(base + i, compiled.exports[`f${i}`] as never)
    }
    scope.postMessage({ type: "thread", ok: true })
    // the answer goes out before the thread waits for its first frame, which it never comes back from
    setTimeout(() => exports.thread_run(), 0)
}

const scope = globalThis as unknown as WorkerScope
let bridge: Bridge | null = null
let wasm: WebAssembly.Module | null = null
// which module the page sent, as each message brings its own copy of the same module
let moduleId = 0
let bridgeModule = -1

// the canvas the page handed over, and the last frame drawn on it
let surface: OffscreenCanvas | null = null
let graphics: Graphics | null = null
let shown: FrameData | null = null
// the music video's picture last drawn, kept for redraws
let backdrop: ImageBitmap | null = null

function transferables(value: unknown): Transferable[] {
    if (value instanceof Uint8Array && value.buffer instanceof ArrayBuffer) return [value.buffer]
    if (value && typeof value === "object" && "bitmap" in value && value.bitmap instanceof ImageBitmap) return [value.bitmap]
    return []
}

async function answer(id: number, run: () => unknown) {
    try {
        const value = await run()
        scope.postMessage({ type: "result", id, ok: true, value }, transferables(value))
    } catch (error) {
        scope.postMessage({ type: "result", id, ok: false, error: error instanceof Error ? error.message : String(error) })
    }
}

// Requests run one after another: a frame shared with other workers waits for them, and nothing may change the
// runtime meanwhile.
let queue: Promise<void> = Promise.resolve()
function queued(id: number, run: () => unknown) {
    queue = queue.then(() => answer(id, run))
}

// In a worker that holds a share of another runtime's parallel updates: its own runtime.
let shareBridge: Bridge | null = null

function shareLoaded() {
    if (!shareBridge) throw new Error("No Watch session loaded")
    return shareBridge
}

async function share(request: ShareRequest): Promise<Uint8Array<ArrayBuffer> | null> {
    switch (request.op) {
        case "load": {
            const started = await startEngine({ ...request.files, wasm: request.wasm }, () => {}, "new")
            started.bridge.setParallel(request.index, request.count)
            shareBridge = started.bridge
            return null
        }
        case "frame":
            return shareLoaded().frameShare(request.time, request.seek)
        case "merge":
            shareLoaded().mergeShares(request.shares, false)
            return null
        case "setOptions":
            shareLoaded().setOptions(request.options)
            return null
        case "setAspect":
            shareLoaded().setAspect(request.aspect)
            return null
    }
}

function loaded() {
    if (!bridge) throw new Error("No Watch session loaded")
    return bridge
}

// whether this browser can draw from a worker, checked before the page gives its canvas away
function offscreenSupport(): OffscreenSupport | null {
    if (typeof OffscreenCanvas !== "function") return null
    const works = (type: "webgl2" | "webgl" | "2d") => {
        try {
            const context = new OffscreenCanvas(1, 1).getContext(type)
            if (context && "getExtension" in context) context.getExtension("WEBGL_lose_context")?.loseContext()
            return Boolean(context)
        } catch {
            return false
        }
    }
    return { gl: works("webgl2") || works("webgl"), canvas2d: works("2d") }
}

function detach() {
    graphics?.dispose()
    graphics = null
    surface = null
    shown = null
    backdrop?.close()
    backdrop = null
}

function attach(scene: Scene) {
    detach()
    const context = graphicsContext(scene.canvas, scene.renderer, scene.antialias)
    graphics = new Graphics(context, scene.skin, scene.particle, scene.background)
    surface = scene.canvas
    return graphics.maxSize
}

function paint(frame: FrameData, view: View) {
    if (!graphics || !surface) throw new Error("The worker has no canvas to draw on")
    if (surface.width !== view.width || surface.height !== view.height) {
        surface.width = view.width
        surface.height = view.height
    }
    if (view.backdrop !== undefined || !view.mv) {
        if (backdrop !== view.backdrop) backdrop?.close()
        backdrop = view.backdrop ?? null
    }
    // the music video's picture is uploaded only when the page sends a new one
    graphics.frame(frame, view.width, view.height, view.aspect, view.indicators, view.mv ? backdrop : undefined,
        view.backdrop !== undefined, view.touchTransform)
}

scope.addEventListener("message", event => {
    const request = event.data
    if (request.type === "thread") {
        startThread(request).catch((error: unknown) => scope.postMessage({
            type: "thread",
            ok: false,
            error: error instanceof Error ? error.message : String(error),
        }))
        return
    }
    if (request.type === "share") {
        queue = queue.then(() => share(request).then(
            value => scope.postMessage({ type: "share", ok: true, value }, value ? [value.buffer] : []),
            (error: unknown) => scope.postMessage({
                type: "share",
                ok: false,
                error: error instanceof Error ? error.message : String(error),
            }),
        ))
        return
    }
    if (request.type === "probe") {
        wasm = request.wasm
        moduleId = request.moduleId
        void answer(request.id, offscreenSupport)
    } else if (request.type === "load") {
        const module = wasm
        if (!module) {
            void answer(request.id, () => { throw new Error("The worker has no WebAssembly module") })
            return
        }
        const loading = moduleId
        queued(request.id, async () => {
            detach()
            // a worker kept from an earlier player reuses its instance and the engine read into it
            const instance = bridge && bridgeModule === loading ? bridge : "new"
            const started = await startEngine({ ...request.files, wasm: module },
                value => scope.postMessage({ type: "progress", value }), instance)
            bridge = started.bridge
            bridgeModule = loading
            return started.result
        })
    } else if (request.type === "setOptions") {
        queued(request.id, () => setOptions(loaded(), request.options))
    } else if (request.type === "setAspect") {
        queued(request.id, () => setAspect(loaded(), request.aspect))
    } else if (request.type === "setTouches") {
        queued(request.id, () => loaded().setTouches(request.settings))
    } else if (request.type === "attach") {
        queued(request.id, () => attach(request.scene))
    } else if (request.type === "render") {
        queued(request.id, async () => {
            const bytes = await frameBytes(loaded(), request.time, request.seek)
            const frame = FrameData.from(bytes)
            paint(frame, request.view)
            shown = frame
            // the page gets a copy for its sounds and frame listeners; this one stays for redraws
            return bytes.slice()
        })
    } else if (request.type === "redraw") {
        queued(request.id, () => {
            if (!shown) return
            if (request.touches) shown = shown.withTouches(request.touches)
            paint(shown, request.view)
        })
    } else if (request.type === "exportFrame") {
        queued(request.id, async () => {
            const frame = FrameData.from(await frameBytes(loaded(), request.time, request.first))
            paint(frame, request.view)
            shown = frame
            const audio = frame.audio.filter(event => event.op !== "play")
            try {
                // the picture leaves the canvas without a copy, and the next frame starts afresh
                return { bitmap: surface!.transferToImageBitmap(), audio }
            } catch {
                // browsers that cannot take the picture from a canvas shown on the page copy it
                return createImageBitmap(surface!).then(bitmap => ({ bitmap, audio }))
            }
        })
    } else if (request.type === "stamp") {
        queued(request.id, () => {
            const stamp = request.stamp
            if (!stamp) return graphics?.setStamp(null)
            // the page's premultiplied picture, unpacked and packed again the same way on this side
            const image = createCanvas(stamp.image.width, stamp.image.height)
            context2d(image)?.putImageData(stamp.image, 0, 0)
            graphics?.setStamp({ image, left: stamp.left, top: stamp.top })
        })
    } else if (request.type === "detach") {
        // a kept worker lets the workers sharing its parallel updates go until a player loads a chart again
        queue = queue.then(() => {
            detach()
            if (bridge) stopSharing(bridge)
        })
    } else {
        queued(request.id, () => frameBytes(loaded(), request.time, request.seek))
    }
})
