const modules = new Map()
const encoder = new TextEncoder()
const decoder = new TextDecoder()
const empty = new Uint8Array()

const resolveSource = source => typeof source === "function" ? source() : source

async function fetchResource(resource) {
    const response = resource instanceof Response ? resource : await fetch(resource)
    if (!response.ok) throw new Error(`Could not load resource (HTTP ${response.status})`)
    return response
}

export async function read(source) {
    const resource = await resolveSource(source)
    if (resource == null) return empty
    if (resource instanceof Uint8Array) return resource
    if (resource instanceof ArrayBuffer) return new Uint8Array(resource)
    if (resource instanceof Blob) return new Uint8Array(await resource.arrayBuffer())
    const response = await fetchResource(resource)
    return new Uint8Array(await response.arrayBuffer())
}

function compile(source) {
    if (typeof source !== "string" && !(source instanceof URL)) {
        return read(source).then(WebAssembly.compile)
    }
    const key = String(source)
    if (!modules.has(key)) {
        modules.set(key, read(source).then(WebAssembly.compile).catch(error => {
            modules.delete(key)
            throw error
        }))
    }
    return modules.get(key)
}

export async function vm(source) {
    const { exports } = await WebAssembly.instantiate(await compile(source))
    function call(name, args, buffers = [], format = "json") {
        const allocations = []
        try {
            for (const bytes of buffers) {
                const ptr = exports.alloc(bytes.byteLength)
                allocations.push([ptr, bytes.byteLength])
                new Uint8Array(exports.memory.buffer, ptr, bytes.byteLength).set(bytes)
            }
            const ok = exports[name](...args, ...allocations.flat())
            const out = new Uint8Array(exports.memory.buffer, exports.result_ptr(), exports.result_len())
            if (!ok) throw new Error(decoder.decode(out))
            return format === "bytes" ? out.slice() : JSON.parse(decoder.decode(out))
        } finally {
            for (const allocation of allocations) exports.dealloc(...allocation)
        }
    }
    return {
        load: (watch, level, config, rom, options, particle) =>
            call("load", [], [watch, level, config, rom, encoder.encode(JSON.stringify(options)), particle ?? empty]),
        frame: (time, seek) => call("frame", [time, Number(seek)]),
        resize: aspect => call("resize", [aspect]),
        json: data => call("decode_json", [], [data]),
        clip: (archive, filename) => call("zip_file", [], [archive, encoder.encode(filename)], "bytes"),
    }
}

async function bitmap(source) {
    const resource = await resolveSource(source)
    if (resource instanceof Blob) return createImageBitmap(resource)
    if (resource instanceof Uint8Array || resource instanceof ArrayBuffer) {
        return createImageBitmap(new Blob([resource]))
    }
    const response = await fetchResource(resource)
    return createImageBitmap(await response.blob())
}

export async function atlases(renderer, skin, particle, background) {
    const loadAtlas = async (asset, key) => {
        if (!asset) return null
        const bytes = await read(asset.data)
        const data = renderer.json(bytes)
        if (!Array.isArray(data.sprites) || !Array.isArray(data[key])) throw new Error(`Invalid Sonolus ${key} data`)
        return { data, bytes, image: await bitmap(asset.texture) }
    }
    return Promise.all([
        loadAtlas(skin, "sprites"),
        loadAtlas(particle, "effects"),
        background ? bitmap(background) : null,
    ])
}
