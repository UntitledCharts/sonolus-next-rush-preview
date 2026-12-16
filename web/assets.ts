import { FrameData } from "./frame.js"
import type { EngineMetadata, EngineOptions, ResourceSource, TapIndicators, TextureImage, WatchTouch } from "./types.js"

type Operation = "load" | "load_replay" | "set_options" | "set_aspect" | "set_touches" | "frame_binary" | "decode_json" | "zip_file"
    | "jit_module" | "jit_attach" | "set_parallel" | "frame_share" | "merge_shares" | "set_threads"

// the runtime's functions compiled callbacks call
export const jitImports = ["jit_read", "jit_write", "jit_access", "jit_memory", "jit_eager", "jit_binary", "jit_spawn"] as const

type Address = number | bigint
type WasmExports = WebAssembly.Exports & Record<Operation, (...args: Address[]) => number> & {
    memory: WebAssembly.Memory
    alloc(length: Address): Address
    dealloc(pointer: Address, length: Address): void
    result_ptr(): Address
    result_len(): Address
    // in a build that runs on threads sharing its memory: what a thread needs to start on it
    __stack_pointer?: WebAssembly.Global
    __tls_size?: WebAssembly.Global
    __tls_align?: WebAssembly.Global
    __wasm_init_tls?(pointer: number): void
    thread_run?(): void
}

const modules = new Map<string, Promise<WebAssembly.Module>>()
const encoder = new TextEncoder()
const decoder = new TextDecoder()
const empty = new Uint8Array()

const resolveSource = (source?: ResourceSource) => typeof source === "function" ? source() : source

async function fetchResource(resource: string | URL | Request | Response) {
    const response = resource instanceof Response ? resource : await fetch(resource)
    if (!response.ok) throw new Error(`Could not load resource (HTTP ${response.status})`)
    return response
}

export async function read(source?: ResourceSource, ownBuffer = false): Promise<Uint8Array<ArrayBuffer>> {
    const resource = await resolveSource(source)
    if (resource == null) return ownBuffer ? new Uint8Array() : empty
    if (resource instanceof Uint8Array) {
        return !ownBuffer && resource.buffer instanceof ArrayBuffer
            ? new Uint8Array(resource.buffer, resource.byteOffset, resource.byteLength)
            : new Uint8Array(resource)
    }
    if (resource instanceof ArrayBuffer) {
        const bytes = new Uint8Array(resource)
        return ownBuffer ? bytes.slice() : bytes
    }
    if (resource instanceof Blob) return new Uint8Array(await resource.arrayBuffer())
    const response = await fetchResource(resource)
    return new Uint8Array(await response.arrayBuffer())
}

/** Reads a resource as a Blob, which a browser can keep out of memory, for large files such as videos. */
export async function readBlob(source: ResourceSource): Promise<Blob> {
    const resource = await resolveSource(source)
    if (resource instanceof Blob) return resource
    if (resource instanceof Uint8Array || resource instanceof ArrayBuffer) return new Blob([resource as BlobPart])
    if (resource == null) throw new Error("The resource is empty")
    return (await fetchResource(resource)).blob()
}

export function compile(source: ResourceSource) {
    if (typeof source !== "string" && !(source instanceof URL)) {
        return read(source).then(WebAssembly.compile)
    }
    const key = String(source)
    let pending = modules.get(key)
    if (!pending) {
        pending = read(source).then(WebAssembly.compile).catch(error => {
            modules.delete(key)
            throw error
        })
        modules.set(key, pending)
    }
    return pending
}

function parse<T>(bytes: Uint8Array<ArrayBuffer>): T {
    return JSON.parse(decoder.decode(bytes)) as T
}

/**
 * Instantiates the runtime. A build for threads takes `memory`, a shared memory its threads also run on.
 */
export async function vm(module: WebAssembly.Module, progress: (value: number) => void = () => {}, memory?: WebAssembly.Memory) {
    // a reused instance reports the progress of whichever load is running
    let report = progress
    const env: WebAssembly.ModuleImports = { progress: (value: number) => report(value) }
    if (memory) env.memory = memory
    const instance = await WebAssembly.instantiate(module, { env })
    const exports = instance.exports as WasmExports
    const heap = memory ?? exports.memory
    const wide = typeof exports.result_len() === "bigint"
    // compiled callbacks, kept for threads to put in their own function tables at the same place
    let jit: { module: WebAssembly.Module; base: number } | null = null
    // the compiling of the engine last read, which every caller waits on together
    let compiling: Promise<boolean> | null = null
    const table = exports.__indirect_function_table
    const base = table instanceof WebAssembly.Table ? table.length : 0
    let session = 0
    function call<T>(name: Operation, args: number[], buffers: Uint8Array[], decode: (bytes: Uint8Array<ArrayBuffer>) => T): T {
        const allocations: [Address, Address][] = []
        try {
            for (const bytes of buffers) {
                const length = wide ? BigInt(bytes.byteLength) : bytes.byteLength
                const ptr = exports.alloc(length)
                allocations.push([ptr, length])
                new Uint8Array(heap.buffer, Number(ptr), bytes.byteLength).set(bytes)
            }
            const ok = exports[name](...args, ...allocations.flat())
            let out = new Uint8Array(heap.buffer, Number(exports.result_ptr()), Number(exports.result_len()))
            // text cannot be read straight from shared memory
            if (memory) out = out.slice()
            if (!ok) throw new Error(decoder.decode(out))
            return decode(out as Uint8Array<ArrayBuffer>)
        } finally {
            for (const allocation of allocations) exports.dealloc(...allocation)
        }
    }
    return {
        load(watch: Uint8Array, level: Uint8Array, config: Uint8Array, rom: Uint8Array, options: EngineOptions & { aspect: number },
            particle: Uint8Array = empty, replay?: { data: Uint8Array; configuration: Uint8Array; name?: string }) {
            session++
            compiling = null
            const buffers = [watch, level, config, rom, encoder.encode(JSON.stringify(options)), particle]
            if (!replay) return call("load", [], buffers, parse<EngineMetadata>)
            if (typeof exports.load_replay !== "function") throw new Error("The preview WASM does not support replays")
            buffers.push(replay.data, replay.configuration, encoder.encode(replay.name ?? ""))
            return call("load_replay", [], buffers, parse<EngineMetadata>)
        },
        setOptions: (options: Record<string, number>) =>
            call("set_options", [], [encoder.encode(JSON.stringify(options))], parse<EngineMetadata>),
        setTouches: (settings: TapIndicators) =>
            call("set_touches", [], [encoder.encode(JSON.stringify(settings))], parse<WatchTouch[]>),
        setAspect: (aspect: number) => call("set_aspect", [aspect], [], parse<EngineMetadata>),
        frame: (time: number, seek: boolean) => call("frame_binary", [time, Number(seek)], [], bytes => FrameData.from(bytes.slice())),
        frameBytes: (time: number, seek: boolean) => call("frame_binary", [time, Number(seek)], [], bytes => bytes.slice()),
        /** Runs share `index` of `count` of the parallel updates, or all of them with a count of 1. */
        setParallel: (index: number, count: number) => call("set_parallel", [index, count], [], () => null),
        /** Works out a frame with this runtime's share of the parallel updates, and returns what the share did. */
        frameShare: (time: number, seek: boolean) => call("frame_share", [time, Number(seek)], [], bytes => bytes.slice()),
        /** Takes in the other shares of the frame; with `finish`, returns the frame as `frameBytes` does. */
        mergeShares: (shares: Uint8Array, finish: boolean) =>
            call("merge_shares", [Number(finish)], [shares], bytes => bytes.slice()),
        /** Runs parallel updates on `count` threads sharing this runtime's memory, its own included. */
        setThreads: (count: number) => call("set_threads", [count], [], () => null),
        /** In a build for threads: its shared memory and what a thread needs to start on it. */
        threads: memory && exports.__wasm_init_tls && exports.thread_run ? {
            memory,
            tlsSize: Number(exports.__tls_size?.value ?? 0),
            tlsAlign: Number(exports.__tls_align?.value ?? 8),
            alloc: (length: number) => Number(exports.alloc(length)),
            free: (pointer: number, length: number) => exports.dealloc(pointer, length),
        } : null,
        /** The compiled callbacks and where in the function table they went, once `compile` has finished. */
        get jit() {
            return jit
        },
        json: <T>(data: Uint8Array) => call("decode_json", [], [data], parse<T>),
        clip: (archive: Uint8Array, filename: string) => call("zip_file", [], [archive, encoder.encode(filename)], bytes => bytes.slice()),
        module,
        onProgress(next: (value: number) => void) {
            report = next
        },
        /**
         * Compiles the loaded engine's callbacks to WebAssembly and has the runtime call them, which is far
         * faster than interpreting them. The runtime interprets them until this finishes, and keeps doing so
         * where the browser or this build cannot. Resolves with whether compiled callbacks are in use.
         */
        compile(): Promise<boolean> {
            compiling ??= compileCallbacks()
            return compiling
        },
    }

    async function compileCallbacks(): Promise<boolean> {
        const current = session
        if (typeof exports.jit_module !== "function" || !(table instanceof WebAssembly.Table)
            || jitImports.some(name => typeof exports[name] !== "function")) return false
        const bytes = call("jit_module", [], [], out => out.slice())
        // A cached Watch program keeps its callbacks when another chart loads.
        if (!bytes.length) return false
        jit = null
        for (let i = base; i < table.length; i++) table.set(i, null)
        // compiled once, so threads given the module share its optimized code
        const module = await WebAssembly.compile(bytes)
        const compiled = await WebAssembly.instantiate(module, {
            env: { memory: heap, ...Object.fromEntries(jitImports.map(name => [name, exports[name]])) },
        })
        if (session !== current) return false
        const functions = Object.keys(compiled.exports).length
        if (base + functions > table.length) table.grow(base + functions - table.length)
        for (let i = 0; i < functions; i++) table.set(base + i, compiled.exports[`f${i}`] as never)
        call("jit_attach", [base], [], () => null)
        jit = { module, base }
        return true
    }
}

export type Bridge = Awaited<ReturnType<typeof vm>>

const straightAlpha: ImageBitmapOptions = { premultiplyAlpha: "none" }

async function decodeImage(blob: Blob): Promise<TextureImage> {
    if (typeof createImageBitmap === "function") {
        try {
            return await createImageBitmap(blob, straightAlpha)
        } catch {
            // Older browsers can reject the bitmap options even when the image is valid.
        }
    }
    const url = URL.createObjectURL(blob)
    try {
        const image = new Image()
        await new Promise<void>((resolve, reject) => {
            image.onload = () => resolve()
            image.onerror = () => reject(new Error("The browser could not decode the texture image"))
            image.src = url
        })
        return image
    } finally {
        URL.revokeObjectURL(url)
    }
}

export async function bitmap(source: ResourceSource) {
    const resource = await resolveSource(source)
    if (resource instanceof Blob) return decodeImage(resource)
    if (resource instanceof Uint8Array || resource instanceof ArrayBuffer) {
        return decodeImage(new Blob([await read(resource)]))
    }
    if (resource == null) throw new Error("Missing texture resource")
    const response = await fetchResource(resource)
    return decodeImage(await response.blob())
}
