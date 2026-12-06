import { vm } from "./assets.js"
import { FrameData } from "./frame.js"
import type { BackgroundConfiguration, BackgroundData, BackgroundLayout } from "./background.js"
import type { Bridge } from "./assets.js"
import type { AtlasData, EngineConfiguration, EngineMetadata, EngineOptions, ParticleAtlasData, PreviewSource, TapIndicators, WatchTouch } from "./types.js"

export interface EngineFiles {
    wasm: WebAssembly.Module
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
    configuration: EngineConfiguration
    skin: AtlasData | null
    particle: ParticleAtlasData | null
    background?: BackgroundLayout
    clips: EngineClip[]
}

export interface Engine {
    load(files: EngineFiles, progress: (value: number) => void): Promise<EngineLoad>
    setOptions(options: Record<string, number>): Promise<EngineMetadata>
    setAspect(aspect: number): Promise<EngineMetadata>
    setTouches(settings: TapIndicators): Promise<WatchTouch[]>
    frame(time: number, seek: boolean): Promise<FrameData>
    dispose(): void
}

type Request =
    | { id: number; type: "probe"; wasm: WebAssembly.Module }
    | { id: number; type: "load"; files: Omit<EngineFiles, "wasm"> }
    | { id: number; type: "setOptions"; options: Record<string, number> }
    | { id: number; type: "setAspect"; aspect: number }
    | { id: number; type: "setTouches"; settings: TapIndicators }
    | { id: number; type: "frame"; time: number; seek: boolean }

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

export async function startEngine(files: EngineFiles, progress: (value: number) => void) {
    const bridge = await vm(files.wasm, progress)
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
    const result: EngineLoad = { metadata, configuration, skin, particle, background, clips }
    return { bridge, result }
}

export function inlineEngine(): Engine {
    let bridge: Bridge | null = null
    const loaded = () => {
        if (!bridge) throw new Error("No Watch session loaded")
        return bridge
    }
    return {
        async load(files, progress) {
            const started = await startEngine(files, progress)
            bridge = started.bridge
            return started.result
        },
        async setOptions(options) {
            return loaded().setOptions(options)
        },
        async setAspect(aspect) {
            return loaded().setAspect(aspect)
        },
        async setTouches(settings) {
            return loaded().setTouches(settings)
        },
        async frame(time, seek) {
            return loaded().frame(time, seek)
        },
        dispose() {
            bridge = null
        },
    }
}

export function workerEngine(worker: Worker): Engine {
    const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>()
    let next = 0
    let progress: (value: number) => void = () => {}
    let failure: Error | null = null
    let fallback: Engine | undefined
    let disposed = false
    const fail = (error: Error) => {
        failure = error
        for (const waiter of pending.values()) waiter.reject(error)
        pending.clear()
    }
    worker.addEventListener("message", (event: MessageEvent<WorkerResponse>) => {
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
    })
    worker.addEventListener("error", event => {
        event.preventDefault()
        fail(new Error(event.message || "The preview worker failed"))
    })
    worker.addEventListener("messageerror", () => fail(new Error("The preview worker sent an unreadable message")))
    const call = <T>(
        request: Request extends infer R ? R extends { id: number } ? Omit<R, "id"> : never : never,
        transfer: Transferable[] = [],
    ) =>
        new Promise<T>((resolve, reject) => {
            if (failure) {
                reject(failure)
                return
            }
            const id = ++next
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
                    await Promise.race([
                        call({ type: "probe", wasm }),
                        new Promise<never>((_, reject) => {
                            timer = setTimeout(() => reject(new Error("The preview worker did not start")), 5000)
                        }),
                    ])
                } finally {
                    clearTimeout(timer)
                }
                const transfer: Transferable[] = [files.level.buffer]
                if (files.replay) transfer.push(files.replay.data.buffer)
                return await call<EngineLoad>({ type: "load", files: resources }, transfer)
            } catch (error) {
                if (disposed || files.level.buffer.byteLength === 0) throw error
                worker.terminate()
                fail(new Error("The preview worker is unavailable"))
                fallback = inlineEngine()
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
        dispose() {
            disposed = true
            fallback?.dispose()
            worker.terminate()
            fail(new Error("The preview was disposed"))
        },
    }
}
