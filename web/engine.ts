import { vm } from "./assets.js"
import { context2d } from "./canvas.js"
import { FrameData } from "./frame.js"
import { frameBytes, setAspect, setOptions, shareCount, shareParallel, stopSharing, threadsAvailable } from "./parallel.js"
import type { ParallelInfo } from "./parallel.js"
import type { Stamp } from "./graphics.js"
import type { BackgroundConfiguration, BackgroundData, BackgroundLayout } from "./background.js"
import type { Bridge } from "./assets.js"
import type { BackgroundTexture } from "./background.js"
import type { Atlas, AtlasData, AudioEvent, EngineConfiguration, EngineMetadata, EngineOptions, ParticleAtlasData, PreviewSource, TapIndicators, TouchTransform, WatchTouch } from "./types.js"

export interface EngineFiles {
    wasm: WebAssembly.Module
    /** The runtime built for threads, for a cross-origin isolated page that shares out parallel updates. */
    threads?: WebAssembly.Module | null
    watch: Uint8Array
    level: Uint8Array<ArrayBuffer>
    replay?: { data: Uint8Array<ArrayBuffer>; configuration: Uint8Array; name?: string }
    configuration: Uint8Array
    rom: Uint8Array
    skin: Uint8Array | null
    particle: Uint8Array | null
    effect: { data: Uint8Array; audio: Uint8Array } | null
    background?: { data: Uint8Array | null; configuration: Uint8Array | null }
    runtime: PreviewSource["runtime"]
    aspect: number
}

export interface EngineClip {
    name: string
    bytes: Uint8Array
}

export interface EngineLoad {
    metadata: EngineMetadata
    parallel: ParallelInfo
    configuration: EngineConfiguration
    skin: AtlasData | null
    particle: ParticleAtlasData | null
    background?: BackgroundLayout
    clips: EngineClip[]
}

/** What a frame is drawn at: the canvas size in pixels, the stage aspect ratio and tap indicators. */
export interface View {
    width: number
    height: number
    aspect: number
    indicators: TapIndicators
    touchTransform: TouchTransform | null
    /** Whether a music video takes the background's place. */
    mv: boolean
    /** The music video's new picture, null for black, or left out to keep the last one. */
    backdrop?: ImageBitmap | null
}

/** What a worker needs to draw on a canvas the page handed it. */
export interface Scene {
    canvas: OffscreenCanvas
    renderer: "auto" | "canvas2d"
    antialias: boolean
    skin: Atlas | null
    particle: Atlas | null
    background: BackgroundTexture | null
}

/** Which kinds of canvas context a worker can create offscreen. */
export interface OffscreenSupport {
    gl: boolean
    canvas2d: boolean
}

/** A premultiplied picture's pixels and place, to draw over every frame in a worker. */
export interface StampPixels {
    left: number
    top: number
    image: ImageData
}

export interface ExportedFrame {
    bitmap: ImageBitmap
    // the sounds the frame started or stopped, which the exported sound track needs
    audio: AudioEvent[]
}

export interface Engine {
    load(files: EngineFiles, progress: (value: number) => void): Promise<EngineLoad>
    setOptions(options: Record<string, number>): Promise<EngineMetadata>
    setAspect(aspect: number): Promise<EngineMetadata>
    setTouches(settings: TapIndicators): Promise<WatchTouch[]>
    frame(time: number, seek: boolean): Promise<FrameData>
    /** Whether frames are worked out off the page's thread, so asking for one ahead pays off. */
    readonly concurrent: boolean
    /** In a worker that can draw offscreen, which contexts it can draw with. */
    readonly offscreen?: OffscreenSupport | null
    /** Hands the worker a canvas to draw on. Resolves with the largest size it can draw. */
    attach?(scene: Scene): Promise<number>
    /** Works out the frame at `time` and draws it in the worker. */
    render?(time: number, seek: boolean, view: View): Promise<FrameData>
    /** Draws the last frame again, at another size or with tap indicators worked out again. */
    redraw?(view: View, touches?: WatchTouch[]): Promise<void>
    /** Has the worker draw a fixed picture, a video export's watermark, over every frame, or no longer with null. */
    stamp?(stamp: Stamp | null): Promise<void>
    /** Works out and draws a frame of a video export, returning its picture. */
    exportFrame?(time: number, first: boolean, view: View): Promise<ExportedFrame>
    dispose(): void
}

type Request =
    | { id: number; type: "probe"; wasm: WebAssembly.Module; moduleId: number }
    | { id: number; type: "load"; files: Omit<EngineFiles, "wasm"> }
    | { id: number; type: "setOptions"; options: Record<string, number> }
    | { id: number; type: "setAspect"; aspect: number }
    | { id: number; type: "setTouches"; settings: TapIndicators }
    | { id: number; type: "frame"; time: number; seek: boolean }
    | { id: number; type: "attach"; scene: Scene }
    | { id: number; type: "render"; time: number; seek: boolean; view: View }
    | { id: number; type: "redraw"; view: View; touches?: WatchTouch[] }
    | { id: number; type: "exportFrame"; time: number; first: boolean; view: View }
    | { id: number; type: "detach" }
    | { id: number; type: "stamp"; stamp: StampPixels | null }

export type WorkerRequest = Request

export type WorkerResponse =
    | { type: "progress"; value: number }
    | { type: "result"; id: number; ok: true; value: unknown }
    | { type: "result"; id: number; ok: false; error: string }

function atlas<T extends AtlasData>(bridge: Bridge, bytes: Uint8Array | null, key: "sprites" | "effects") {
    if (!bytes) return null
    const data = bridge.json<T>(bytes)
    if (!Array.isArray(data?.sprites) || (key === "effects" && !("effects" in data && Array.isArray(data.effects)))) {
        throw new Error(`Invalid Sonolus ${key} data`)
    }
    return data
}

const backdrop = (view: View): Transferable[] => view.backdrop ? [view.backdrop] : []

// Instances kept after a player is disposed. The runtime inside keeps the last engine it read,
// so the next chart with the same engine skips reading and compiling it.
const idleBridges: Bridge[] = []

export function keepBridge(bridge: Bridge) {
    stopSharing(bridge)
    idleBridges.unshift(bridge)
    idleBridges.length = Math.min(idleBridges.length, 1)
}

/** Loads a chart into `instance`, a kept instance when "pool" finds one, or a new instance. */
export async function startEngine(files: EngineFiles, progress: (value: number) => void,
    instance: Bridge | "pool" | "new" = "pool") {
    // a cross-origin isolated page runs the build for threads, on memory its threads share
    let memory: WebAssembly.Memory | undefined
    if (files.threads && shareCount(files.runtime?.parallel) > 1 && threadsAvailable()) {
        try {
            memory = new WebAssembly.Memory({ initial: 64, maximum: 32768, shared: true })
        } catch {
            // a device that cannot set aside room for shared memory runs the usual build
        }
    }
    const module = memory && files.threads ? files.threads : files.wasm
    const pooled = instance === "pool" ? takeBridge(module) : instance === "new" ? null : instance
    if (pooled) stopSharing(pooled)
    const kept = pooled?.module === module ? pooled : null
    const bridge = kept ?? await vm(module, progress, kept ? undefined : memory)
    bridge.onProgress(progress)
    const skin = atlas<AtlasData>(bridge, files.skin, "sprites")
    const particle = atlas<ParticleAtlasData>(bridge, files.particle, "effects")
    const background = files.background && {
        data: files.background.data ? bridge.json<BackgroundData>(files.background.data) : undefined,
        configuration: files.background.configuration
            ? bridge.json<BackgroundConfiguration>(files.background.configuration) : undefined,
    }
    const effect = files.effect
    const definition = effect ? bridge.json<{ clips?: { name: string; filename: string }[] } | null>(effect.data) : null
    const clips = effect
        ? (definition?.clips ?? []).map(({ name, filename }) => ({ name, bytes: bridge.clip(effect.audio, filename) }))
        : []
    const options: EngineOptions & { aspect: number } = {
        ...files.runtime,
        skin: skin?.sprites.map(sprite => sprite.name) ?? [],
        particle: particle?.effects.map(effect => effect.name) ?? [],
        effect: clips.map(clip => clip.name),
        aspect: files.aspect,
    }
    const metadata = bridge.load(files.watch, files.level, files.configuration, files.rom, options, files.particle ?? undefined, files.replay)
    const configuration = files.configuration.length ? bridge.json<EngineConfiguration>(files.configuration) : {}
    // the engine's callbacks are compiled while the first frames are interpreted
    if (files.runtime?.jit !== false) void bridge.compile().catch(() => false)
    // workers that share the parallel updates read the chart before the first frame, or none share them
    const parallel = await shareParallel(bridge, files)
    const result: EngineLoad = { metadata, parallel, configuration, skin, particle, background, clips }
    return { bridge, result }
}

function takeBridge(module: WebAssembly.Module) {
    const index = idleBridges.findIndex(bridge => bridge.module === module)
    return index < 0 ? null : idleBridges.splice(index, 1)[0]
}

export function inlineEngine(reuse = true): Engine {
    let bridge: Bridge | null = null
    const loaded = () => {
        if (!bridge) throw new Error("No Watch session loaded")
        return bridge
    }
    // a frame shared with workers waits for them, and nothing else may change the runtime meanwhile
    let queue: Promise<unknown> = Promise.resolve()
    const queued = <T>(run: () => T | Promise<T>) => {
        const next = queue.then(run)
        queue = next.catch(() => {})
        return next
    }
    return {
        load(files, progress) {
            return queued(async () => {
                const started = await startEngine(files, progress, reuse ? "pool" : "new")
                bridge = started.bridge
                return started.result
            })
        },
        setOptions(options) {
            return queued(() => setOptions(loaded(), options))
        },
        setAspect(aspect) {
            return queued(() => setAspect(loaded(), aspect))
        },
        setTouches(settings) {
            return queued(() => loaded().setTouches(settings))
        },
        frame(time, seek) {
            return queued(async () => FrameData.from(await frameBytes(loaded(), time, seek)))
        },
        concurrent: false,
        dispose() {
            if (bridge && reuse) {
                bridge.onProgress(() => {})
                keepBridge(bridge)
            } else if (bridge) {
                stopSharing(bridge)
            }
            bridge = null
        },
    }
}

// ids stay unique across players, so a reused worker's late answers to a disposed player are ignored
let requestIds = 0
let moduleCount = 0
const moduleIds = new WeakMap<WebAssembly.Module, number>()
function moduleId(module: WebAssembly.Module) {
    let id = moduleIds.get(module)
    if (id === undefined) moduleIds.set(module, id = ++moduleCount)
    return id
}

// A worker kept after its player is disposed, with the engine it last read, for the next player.
// Phones get its memory back if no player takes it soon.
const IDLE_WORKER_MS = 60_000
let idleWorker: { worker: Worker; timer: ReturnType<typeof setTimeout> } | null = null

export function takeWorker() {
    const kept = idleWorker
    if (!kept) return null
    clearTimeout(kept.timer)
    idleWorker = null
    return kept.worker
}

function keepWorker(worker: Worker) {
    if (idleWorker) {
        clearTimeout(idleWorker.timer)
        idleWorker.worker.terminate()
    }
    const timer = setTimeout(() => {
        if (idleWorker?.worker !== worker) return
        idleWorker = null
        worker.terminate()
    }, IDLE_WORKER_MS)
    idleWorker = { worker, timer }
}

/** Runs the engine in `worker`. With `keep`, a healthy worker is kept for the next player on dispose. */
export function workerEngine(worker: Worker, keep = false): Engine {
    const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>()
    let progress: (value: number) => void = () => {}
    let failure: Error | null = null
    let fallback: Engine | undefined
    let disposed = false
    let loaded = false
    let offscreen: OffscreenSupport | null = null
    const fail = (error: Error) => {
        failure = error
        for (const waiter of pending.values()) waiter.reject(error)
        pending.clear()
    }
    const onMessage = (event: MessageEvent<WorkerResponse>) => {
        const message = event.data
        if (message.type === "progress") {
            progress(message.value)
            return
        }
        const waiter = pending.get(message.id)
        if (!waiter) return
        pending.delete(message.id)
        if (message.ok) waiter.resolve(message.value)
        else waiter.reject(new Error(message.error))
    }
    const onError = (event: ErrorEvent) => {
        event.preventDefault()
        fail(new Error(event.message || "The preview worker failed"))
    }
    const onMessageError = () => fail(new Error("The preview worker sent an unreadable message"))
    worker.addEventListener("message", onMessage)
    worker.addEventListener("error", onError)
    worker.addEventListener("messageerror", onMessageError)
    const call = <T>(
        request: Request extends infer R ? R extends { id: number } ? Omit<R, "id"> : never : never,
        transfer: Transferable[] = [],
    ) =>
        new Promise<T>((resolve, reject) => {
            if (failure) {
                reject(failure)
                return
            }
            const id = ++requestIds
            pending.set(id, { resolve: value => resolve(value as T), reject })
            try {
                worker.postMessage({ ...request, id }, transfer)
            } catch (error) {
                pending.delete(id)
                reject(error)
            }
        })
    return {
        async load(files, report) {
            progress = report
            try {
                const { wasm, ...resources } = files
                let timer: ReturnType<typeof setTimeout> | undefined
                try {
                    offscreen = await Promise.race([
                        call<OffscreenSupport | null>({ type: "probe", wasm, moduleId: moduleId(wasm) }),
                        new Promise<never>((_, reject) => {
                            timer = setTimeout(() => reject(new Error("The preview worker did not start")), 5000)
                        }),
                    ])
                } finally {
                    clearTimeout(timer)
                }
                const transfer: Transferable[] = [files.level.buffer]
                if (files.replay) transfer.push(files.replay.data.buffer)
                const result = await call<EngineLoad>({ type: "load", files: resources }, transfer)
                loaded = true
                return result
            } catch (error) {
                if (disposed || files.level.buffer.byteLength === 0) throw error
                worker.terminate()
                fail(new Error("The preview worker is unavailable"))
                fallback = inlineEngine(keep)
                return fallback.load(files, report)
            }
        },
        setOptions(options) {
            return fallback?.setOptions(options) ?? call<EngineMetadata>({ type: "setOptions", options })
        },
        setAspect(aspect) {
            return fallback?.setAspect(aspect) ?? call<EngineMetadata>({ type: "setAspect", aspect })
        },
        setTouches(settings) {
            return fallback?.setTouches(settings) ?? call<WatchTouch[]>({ type: "setTouches", settings })
        },
        frame(time, seek) {
            return fallback?.frame(time, seek) ?? call<Uint8Array<ArrayBuffer>>({ type: "frame", time, seek })
                .then(FrameData.from)
        },
        get concurrent() {
            return !fallback
        },
        get offscreen() {
            return fallback ? null : offscreen
        },
        attach(scene) {
            const images = [scene.skin?.image, scene.particle?.image, scene.background?.image]
                .filter((image): image is ImageBitmap => typeof ImageBitmap === "function" && image instanceof ImageBitmap)
            return call<number>({ type: "attach", scene }, [scene.canvas, ...images])
        },
        render(time, seek, view) {
            return call<Uint8Array<ArrayBuffer>>({ type: "render", time, seek, view }, backdrop(view)).then(FrameData.from)
        },
        redraw(view, touches) {
            return call<void>({ type: "redraw", view, touches }, backdrop(view))
        },
        stamp(stamp) {
            if (!stamp) return call<void>({ type: "stamp", stamp: null })
            const context = context2d(stamp.image)
            if (!context) return Promise.reject(new Error("This browser cannot draw the watermark"))
            // the pixels cross over once, and the worker keeps them on its canvas for the whole export
            const image = context.getImageData(0, 0, stamp.image.width, stamp.image.height)
            return call<void>({ type: "stamp", stamp: { left: stamp.left, top: stamp.top, image } }, [image.data.buffer])
        },
        exportFrame(time, first, view) {
            return call<ExportedFrame>({ type: "exportFrame", time, first, view }, backdrop(view))
        },
        dispose() {
            disposed = true
            fallback?.dispose()
            const healthy = keep && loaded && !failure && !fallback
            fail(new Error("The preview was disposed"))
            worker.removeEventListener("message", onMessage)
            worker.removeEventListener("error", onError)
            worker.removeEventListener("messageerror", onMessageError)
            // a kept worker lets go of the disposed player's canvas and textures
            if (healthy) worker.postMessage({ type: "detach", id: ++requestIds } satisfies Request)
            if (healthy) keepWorker(worker)
            else worker.terminate()
        },
    }
}
