import type { Atlas, AtlasData, AtlasSource, EngineMetadata, EngineOptions, ParticleAtlasData, ResourceSource, WatchFrame } from "./types.js"

type Operation = "load" | "frame" | "resize" | "decode_json" | "zip_file"

type WasmExports = WebAssembly.Exports & Record<Operation, (...args: number[]) => number> & {
    memory: WebAssembly.Memory
    alloc(length: number): number
    dealloc(pointer: number, length: number): void
    result_ptr(): number
    result_len(): number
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

export async function read(source?: ResourceSource): Promise<Uint8Array<ArrayBuffer>> {
    const resource = await resolveSource(source)
    if (resource == null) return empty
    if (resource instanceof Uint8Array) {
        return resource.buffer instanceof ArrayBuffer
            ? new Uint8Array(resource.buffer, resource.byteOffset, resource.byteLength)
            : resource.slice()
    }
    if (resource instanceof ArrayBuffer) return new Uint8Array(resource)
    if (resource instanceof Blob) return new Uint8Array(await resource.arrayBuffer())
    const response = await fetchResource(resource)
    return new Uint8Array(await response.arrayBuffer())
}

function compile(source: ResourceSource) {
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

export async function vm(source: ResourceSource) {
    const instance = await WebAssembly.instantiate(await compile(source))
    const exports = instance.exports as WasmExports
    function call<T>(name: Operation, args: number[], buffers: Uint8Array[], decode: (bytes: Uint8Array<ArrayBuffer>) => T): T {
        const allocations: [number, number][] = []
        try {
            for (const bytes of buffers) {
                const ptr = exports.alloc(bytes.byteLength)
                allocations.push([ptr, bytes.byteLength])
                new Uint8Array(exports.memory.buffer, ptr, bytes.byteLength).set(bytes)
            }
            const ok = exports[name](...args, ...allocations.flat())
            const out = new Uint8Array(exports.memory.buffer, exports.result_ptr(), exports.result_len())
            if (!ok) throw new Error(decoder.decode(out))
            return decode(out)
        } finally {
            for (const allocation of allocations) exports.dealloc(...allocation)
        }
    }
    return {
        load: (watch: Uint8Array, level: Uint8Array, config: Uint8Array, rom: Uint8Array, options: EngineOptions & { aspect: number }, particle: Uint8Array = empty) =>
            call("load", [], [watch, level, config, rom, encoder.encode(JSON.stringify(options)), particle], parse<EngineMetadata>),
        frame: (time: number, seek: boolean) => call("frame", [time, Number(seek)], [], parse<WatchFrame>),
        resize: (aspect: number) => call("resize", [aspect], [], parse<EngineMetadata>),
        json: <T>(data: Uint8Array) => call("decode_json", [], [data], parse<T>),
        clip: (archive: Uint8Array, filename: string) => call("zip_file", [], [archive, encoder.encode(filename)], bytes => bytes.slice()),
    }
}

export type Bridge = Awaited<ReturnType<typeof vm>>

async function bitmap(source: ResourceSource) {
    const resource = await resolveSource(source)
    if (resource instanceof Blob) return createImageBitmap(resource)
    if (resource instanceof Uint8Array || resource instanceof ArrayBuffer) {
        return createImageBitmap(new Blob([await read(resource)]))
    }
    if (resource == null) throw new Error("Missing texture resource")
    const response = await fetchResource(resource)
    return createImageBitmap(await response.blob())
}

export function atlases(renderer: Bridge, skin?: AtlasSource, particle?: AtlasSource, background?: ResourceSource) {
    const loadAtlas = async <T extends AtlasData>(asset: AtlasSource | undefined, key: "sprites" | "effects"): Promise<Atlas<T> | null> => {
        if (!asset) return null
        const bytes = await read(asset.data)
        const data = renderer.json<T>(bytes)
        if (!Array.isArray(data?.sprites) || (key === "effects" && !("effects" in data && Array.isArray(data.effects)))) {
            throw new Error(`Invalid Sonolus ${key} data`)
        }
        return { data, bytes, image: await bitmap(asset.texture) }
    }
    return Promise.all([
        loadAtlas<AtlasData>(skin, "sprites"),
        loadAtlas<ParticleAtlasData>(particle, "effects"),
        background ? bitmap(background) : null,
    ])
}
