import type { Bridge } from "./assets.js"
import { startEngine } from "./engine.js"
import type { OffscreenSupport, Scene, View, WorkerRequest, WorkerResponse } from "./engine.js"
import { context2d, createCanvas } from "./canvas.js"
import { FrameData } from "./frame.js"
import { Graphics, graphicsContext } from "./graphics.js"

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

function answer(id: number, run: () => unknown) {
    const fail = (error: unknown) =>
        scope.postMessage({ type: "result", id, ok: false, error: error instanceof Error ? error.message : String(error) })
    try {
        const value = run()
        if (value instanceof Promise) {
            value.then(result => scope.postMessage({ type: "result", id, ok: true, value: result }, transferables(result)), fail)
            return
        }
        scope.postMessage({ type: "result", id, ok: true, value }, transferables(value))
    } catch (error) {
        fail(error)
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
        view.backdrop !== undefined)
}

scope.addEventListener("message", event => {
    const request = event.data
    if (request.type === "probe") {
        wasm = request.wasm
        moduleId = request.moduleId
        answer(request.id, offscreenSupport)
    } else if (request.type === "load") {
        if (!wasm) {
            answer(request.id, () => { throw new Error("The worker has no WebAssembly module") })
            return
        }
        detach()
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
    } else if (request.type === "attach") {
        answer(request.id, () => attach(request.scene))
    } else if (request.type === "render") {
        answer(request.id, () => {
            const bytes = loaded().frameBytes(request.time, request.seek)
            const frame = FrameData.from(bytes)
            paint(frame, request.view)
            shown = frame
            // the page gets a copy for its sounds and frame listeners; this one stays for redraws
            return bytes.slice()
        })
    } else if (request.type === "redraw") {
        answer(request.id, () => {
            if (!shown) return
            if (request.touches) shown = shown.withTouches(request.touches)
            paint(shown, request.view)
        })
    } else if (request.type === "exportFrame") {
        answer(request.id, () => {
            const frame = FrameData.from(loaded().frameBytes(request.time, request.first))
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
        answer(request.id, () => {
            const stamp = request.stamp
            if (!stamp) return graphics?.setStamp(null)
            // the page's premultiplied picture, unpacked and packed again the same way on this side
            const image = createCanvas(stamp.image.width, stamp.image.height)
            context2d(image)?.putImageData(stamp.image, 0, 0)
            graphics?.setStamp({ image, left: stamp.left, top: stamp.top })
        })
    } else if (request.type === "detach") {
        detach()
    } else {
        answer(request.id, () => loaded().frameBytes(request.time, request.seek))
    }
})
