const modules = new Map()
const encoder = new TextEncoder()
const decoder = new TextDecoder()
const empty = new Uint8Array()

export async function read(source) {
    if (source == null) return empty
    if (source instanceof Uint8Array) return source
    if (source instanceof ArrayBuffer) return new Uint8Array(source)
    if (source instanceof Blob) return new Uint8Array(await source.arrayBuffer())
    const response = await fetch(source)
    if (!response.ok) throw new Error(`Could not load ${source} (HTTP ${response.status})`)
    return new Uint8Array(await response.arrayBuffer())
}

export async function vm(url) {
    const key = String(url)
    if (!modules.has(key)) {
        modules.set(key, read(url).then(WebAssembly.compile).catch(error => {
            modules.delete(key)
            throw error
        }))
    }
    const { exports } = await WebAssembly.instantiate(await modules.get(key))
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
    if (source instanceof Blob) return createImageBitmap(source)
    if (source instanceof Uint8Array || source instanceof ArrayBuffer) return createImageBitmap(new Blob([source]))
    const response = await fetch(source)
    if (!response.ok) throw new Error(`Could not load texture ${source} (HTTP ${response.status})`)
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
