import { read } from "./assets.js"
import type { AtlasSource, BackgroundSource, EffectSource, ResourceSource } from "./types.js"

/** The kinds of item a Sonolus collection package can supply to the player. */
export type CollectionItemType = "engines" | "skins" | "backgrounds" | "effects" | "particles"

/** An item listed in a collection package. `title` is the item's own title, which can be Sonolus text. */
export interface CollectionItem {
    name: string
    title: string
}

/** An engine read from a collection, with the skin, background, effect and particles it names. */
export interface CollectionEngine {
    watch: Uint8Array
    configuration: Uint8Array
    rom?: Uint8Array
    /** Missing when the package does not contain that resource's files. */
    skin?: AtlasSource
    particle?: AtlasSource
    effect?: EffectSource
    background?: BackgroundSource
}

export interface SonolusCollection {
    /** The items of each kind in the package, in the package's order. */
    readonly items: Readonly<Record<CollectionItemType, readonly CollectionItem[]>>
    /** Reads an engine. Leave out the name when the package has one engine. */
    engine(name?: string): Promise<CollectionEngine>
    skin(name?: string): Promise<AtlasSource>
    particle(name?: string): Promise<AtlasSource>
    effect(name?: string): Promise<EffectSource>
    background(name?: string): Promise<BackgroundSource>
}

type Srl = { hash?: string | null, url?: string | null } | null | undefined
type RawItem = Record<string, unknown> & { name: string, title?: unknown }

interface ZipEntry {
    method: number
    offset: number
    compressed: number
    size: number
}

const decoder = new TextDecoder()
const types: CollectionItemType[] = ["engines", "skins", "backgrounds", "effects", "particles"]
const kindNames: Record<CollectionItemType, string> = {
    engines: "engine", skins: "skin", backgrounds: "background", effects: "effect", particles: "particle",
}

function readZip(bytes: Uint8Array) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    let end = -1
    for (let at = bytes.length - 22; at >= Math.max(0, bytes.length - 22 - 0xffff); at--) {
        if (view.getUint32(at, true) === 0x06054b50) {
            end = at
            break
        }
    }
    if (end < 0) throw new Error("The collection package is not a ZIP archive")
    let count = view.getUint16(end + 10, true)
    let directory = view.getUint32(end + 16, true)
    // archives past 4 GiB or 65535 entries keep the real values in the ZIP64 end record
    if ((count === 0xffff || directory === 0xffffffff) && end >= 20 && view.getUint32(end - 20, true) === 0x07064b50) {
        const record = Number(view.getBigUint64(end - 12, true))
        if (view.getUint32(record, true) !== 0x06064b50) throw new Error("The collection package has a broken ZIP64 record")
        count = Number(view.getBigUint64(record + 32, true))
        directory = Number(view.getBigUint64(record + 48, true))
    }
    const entries = new Map<string, ZipEntry>()
    let at = directory
    for (let i = 0; i < count; i++) {
        if (at + 46 > bytes.length || view.getUint32(at, true) !== 0x02014b50) {
            throw new Error("The collection package has a broken ZIP directory")
        }
        const method = view.getUint16(at + 10, true)
        let compressed = view.getUint32(at + 20, true)
        let size = view.getUint32(at + 24, true)
        const nameLength = view.getUint16(at + 28, true)
        const extraLength = view.getUint16(at + 30, true)
        const commentLength = view.getUint16(at + 32, true)
        let offset = view.getUint32(at + 42, true)
        const name = decoder.decode(bytes.subarray(at + 46, at + 46 + nameLength))
        for (let extra = at + 46 + nameLength; extra + 4 <= at + 46 + nameLength + extraLength;) {
            const id = view.getUint16(extra, true)
            const length = view.getUint16(extra + 2, true)
            if (id === 1) {
                let field = extra + 4
                const next = () => {
                    const value = Number(view.getBigUint64(field, true))
                    field += 8
                    return value
                }
                if (size === 0xffffffff) size = next()
                if (compressed === 0xffffffff) compressed = next()
                if (offset === 0xffffffff) offset = next()
            }
            extra += 4 + length
        }
        entries.set(name.replace(/^\/+/, ""), { method, offset, compressed, size })
        at += 46 + nameLength + extraLength + commentLength
    }
    return entries
}

async function inflate(data: Uint8Array, size: number) {
    if (typeof DecompressionStream !== "function") {
        throw new Error("This browser cannot read compressed collection packages")
    }
    const stream = new Blob([data as BlobPart]).stream().pipeThrough(new DecompressionStream("deflate-raw"))
    const out = new Uint8Array(size)
    let length = 0
    const reader = stream.getReader()
    for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (length + value.length > size) {
            await reader.cancel()
            throw new Error("A collection file is larger than its recorded size")
        }
        out.set(value, length)
        length += value.length
    }
    if (length !== size) throw new Error("A collection file is smaller than its recorded size")
    return out
}

function text(value: unknown) {
    if (typeof value === "string") return value
    // older packages and servers can send localized titles as { en: "...", ko: "..." }
    if (value && typeof value === "object") {
        const strings = Object.values(value).filter(entry => typeof entry === "string")
        if (strings.length) return strings[0] as string
    }
    return ""
}

/**
 * Reads a Sonolus collection package (`.scp`) so its engines, skins, backgrounds, effects and
 * particles can be passed to the player. Files are extracted when an item is read.
 */
export async function readCollection(source: ResourceSource): Promise<SonolusCollection> {
    const bytes = await read(source)
    const entries = readZip(bytes)
    const cache = new Map<string, Promise<Uint8Array>>()

    function file(path: string) {
        const key = path.replace(/^\/+/, "")
        let pending = cache.get(key)
        if (!pending) {
            const entry = entries.get(key)
            if (!entry) return undefined
            pending = (async () => {
                const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
                if (view.getUint32(entry.offset, true) !== 0x04034b50) throw new Error(key + ": broken ZIP entry")
                const start = entry.offset + 30 + view.getUint16(entry.offset + 26, true) + view.getUint16(entry.offset + 28, true)
                const data = bytes.subarray(start, start + entry.compressed)
                if (entry.method === 0) return data
                if (entry.method === 8) return inflate(data, entry.size)
                throw new Error(key + ": unsupported ZIP compression method " + entry.method)
            })()
            cache.set(key, pending)
        }
        return pending
    }

    async function json<T>(path: string) {
        const data = await file(path)
        return data ? JSON.parse(decoder.decode(data)) as T : undefined
    }

    function srlPath(srl: Srl) {
        if (!srl) return undefined
        const candidates = [srl.url, srl.hash ? "sonolus/repository/" + srl.hash : undefined]
        for (const candidate of candidates) {
            if (!candidate) continue
            let path = candidate
            try {
                // packages made from a server can keep absolute URLs; their path still names the file
                path = new URL(candidate, "https://package.invalid/").pathname
            } catch {}
            path = decodeURIComponent(path).replace(/^\/+/, "")
            if (entries.has(path)) return path
        }
        return undefined
    }

    async function resource(srl: Srl) {
        const path = srlPath(srl)
        return path ? file(path) : undefined
    }

    async function required(srl: Srl, what: string) {
        const data = await resource(srl)
        if (!data) throw new Error("The collection package does not contain the " + what)
        return data
    }

    const lists = {} as Record<CollectionItemType, RawItem[]>
    for (const type of types) {
        const list = await json<{ items?: RawItem[] }>("sonolus/" + type + "/list")
        let items = list?.items ?? []
        if (!items.length) {
            // a package can carry only each item's details page
            const prefix = "sonolus/" + type + "/"
            for (const path of entries.keys()) {
                if (!path.startsWith(prefix) || path === prefix + "list" || path.slice(prefix.length).includes("/")) continue
                const details = await json<{ item?: RawItem }>(path).catch(() => undefined)
                if (details?.item?.name) items.push(details.item)
            }
        }
        items = items.filter(item => item && typeof item.name === "string")
        lists[type] = items
    }

    function pick(type: CollectionItemType, name?: string) {
        const items = lists[type]
        const kind = kindNames[type]
        if (name !== undefined) {
            const item = items.find(item => item.name === name)
            if (!item) throw new Error(`The collection package has no ${kind} named ${name}`)
            return item
        }
        if (items.length === 1) return items[0]
        if (!items.length) throw new Error(`The collection package has no ${kind}`)
        throw new Error(`The collection package contains several ${kind}s. Choose one by name`)
    }

    async function atlas(item: RawItem, kind: string): Promise<AtlasSource> {
        return {
            data: await required(item.data as Srl, kind + " data"),
            texture: await required(item.texture as Srl, kind + " texture"),
        }
    }
    async function effect(item: RawItem): Promise<EffectSource> {
        return { data: await required(item.data as Srl, "effect data"), audio: await required(item.audio as Srl, "effect audio") }
    }
    async function background(item: RawItem): Promise<BackgroundSource> {
        return {
            image: await required(item.image as Srl, "background image"),
            data: await resource(item.data as Srl),
            configuration: await resource(item.configuration as Srl),
        }
    }
    // an engine's own skin and other items are optional, since a package may leave out their files
    const optional = <T>(item: unknown, load: (item: RawItem) => Promise<T>) =>
        item && typeof item === "object" ? load(item as RawItem).catch(() => undefined) : Promise.resolve(undefined)

    return {
        items: Object.fromEntries(types.map(type => [type, lists[type].map(item => ({
            name: item.name, title: text(item.title) || item.name,
        }))])) as Record<CollectionItemType, CollectionItem[]>,
        async engine(name) {
            const item = pick("engines", name)
            const [watch, configuration, rom, skin, particle, effectSource, backgroundSource] = await Promise.all([
                required(item.watchData as Srl, "engine Watch data"),
                required(item.configuration as Srl, "engine configuration"),
                resource(item.rom as Srl),
                optional(item.skin, item => atlas(item, "skin")),
                optional(item.particle, item => atlas(item, "particle")),
                optional(item.effect, effect),
                optional(item.background, background),
            ])
            return { watch, configuration, rom, skin, particle, effect: effectSource, background: backgroundSource }
        },
        skin: async name => atlas(pick("skins", name), "skin"),
        particle: async name => atlas(pick("particles", name), "particle"),
        effect: async name => effect(pick("effects", name)),
        background: async name => background(pick("backgrounds", name)),
    }
}
