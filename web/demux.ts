// Finds the first video track of an MP4, MOV, WebM or Matroska file, with what WebCodecs needs to decode it.

export interface VideoSample {
    offset: number
    size: number
    /** Presentation time and duration in seconds. */
    time: number
    duration: number
    key: boolean
}

export interface VideoTrack {
    config: VideoDecoderConfig
    /** In decode order. */
    samples: VideoSample[]
}

const damaged = () => new Error("The music video file is damaged or not a video")
const unsupported = (what: string) => new Error(`The music video uses ${what}, which cannot be decoded`)

/** Reads a file in windows of a megabyte, as samples are read in file order. */
export class ByteSource {
    private window = new Uint8Array()
    private start = 0

    constructor(readonly file: Blob) {}

    get size() {
        return this.file.size
    }

    async bytes(at: number, length: number): Promise<Uint8Array> {
        const end = Math.min(this.file.size, at + length)
        if (at >= this.start && end <= this.start + this.window.length) return this.window.subarray(at - this.start, end - this.start)
        this.window = new Uint8Array(await this.file.slice(at, Math.min(this.file.size, at + Math.max(end - at, 1 << 20))).arrayBuffer())
        this.start = at
        return this.window.subarray(0, end - at)
    }
}

export async function demuxVideo(file: Blob): Promise<VideoTrack> {
    const source = new ByteSource(file)
    const head = await source.bytes(0, 4)
    const track = head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3
        ? await matroska(source) : await isoMedia(source)
    if (!track.samples.length) throw new Error("The music video has no frames")
    return track
}

const hex = (value: number) => value.toString(16).padStart(2, "0")
const ascii = (data: Uint8Array, at: number, length = 4) => String.fromCharCode(...data.subarray(at, at + length))
const view = (data: Uint8Array) => new DataView(data.buffer, data.byteOffset, data.byteLength)

function avcCodec(config: Uint8Array) {
    if (config.length < 4) throw damaged()
    return `avc1.${hex(config[1])}${hex(config[2])}${hex(config[3])}`
}

function hevcCodec(config: Uint8Array, entry = "hvc1") {
    if (config.length < 13) throw damaged()
    const space = config[1] >> 6, tier = config[1] >> 5 & 1, profile = config[1] & 31
    let flags = view(config).getUint32(2)
    let reversed = 0
    for (let i = 0; i < 32; i++, flags >>>= 1) reversed = (reversed << 1 | flags & 1) >>> 0
    const constraints = Array.from(config.subarray(6, 12))
    while (constraints.length && !constraints.at(-1)) constraints.pop()
    return [entry, `${space ? String.fromCharCode(64 + space) : ""}${profile}`, reversed.toString(16),
        `${tier ? "H" : "L"}${config[12]}`, ...constraints.map(value => value.toString(16))].join(".")
}

function av1Codec(config: Uint8Array) {
    if (config.length < 4) throw damaged()
    const depth = config[2] & 0x20 ? 12 : config[2] & 0x40 ? 10 : 8
    return `av01.${config[1] >> 5}.${String(config[1] & 31).padStart(2, "0")}${config[2] & 0x80 ? "H" : "M"}.${String(depth).padStart(2, "0")}`
}

function decoderConfig(kind: string, width: number, height: number, config?: Uint8Array): VideoDecoderConfig {
    const size = width > 0 && height > 0 ? { codedWidth: width, codedHeight: height } : {}
    const need = () => {
        if (!config) throw damaged()
        return config
    }
    switch (kind) {
        case "avc1": case "avc3": return { codec: avcCodec(need()), description: need(), ...size }
        case "hvc1": case "hev1": return { codec: hevcCodec(need(), kind), description: need(), ...size }
        case "av01": return { codec: av1Codec(need()), ...size }
        case "vp08": return { codec: "vp8", ...size }
        case "vp09": {
            // vpcC is a full box: version and flags, then profile, level and bit depth
            const vpcC = need()
            return { codec: `vp09.${hex(vpcC[4])}.${hex(vpcC[5] || 10)}.${hex(vpcC[6] >> 4 || 8)}`, ...size }
        }
        default: throw unsupported(kind.trim() || "an unknown codec")
    }
}

interface Box {
    type: string
    start: number
    end: number
}

// the boxes from `start` to `end` of `data`, each with the range of its body
function boxes(data: Uint8Array, start: number, end: number): Box[] {
    const found: Box[] = []
    const bytes = view(data)
    for (let at = start; at + 8 <= end;) {
        let size = bytes.getUint32(at)
        let header = 8
        if (size === 1) {
            if (at + 16 > end) throw damaged()
            size = Number(bytes.getBigUint64(at + 8))
            header = 16
        } else if (size === 0) {
            size = end - at
        }
        if (size < header || at + size > end) throw damaged()
        found.push({ type: ascii(data, at + 4), start: at + header, end: at + size })
        at += size
    }
    return found
}

const child = (data: Uint8Array, box: Box | undefined, type: string) =>
    box && boxes(data, box.start, box.end).find(item => item.type === type)

const find = (data: Uint8Array, box: Box | undefined, ...path: string[]) =>
    path.reduce<Box | undefined>((parent, type) => child(data, parent, type), box)

interface Fragment {
    moof: number
    data: Uint8Array
}

async function isoMedia(source: ByteSource): Promise<VideoTrack> {
    let moov: Uint8Array | null = null
    const fragments: Fragment[] = []
    for (let at = 0; at + 8 <= source.size;) {
        const head = view(await source.bytes(at, 16))
        if (head.byteLength < 8) throw damaged()
        let size = head.getUint32(0)
        let header = 8
        if (size === 1) {
            size = Number(head.getBigUint64(8))
            header = 16
        } else if (size === 0) {
            size = source.size - at
        }
        if (size < header) throw damaged()
        const type = String.fromCharCode(head.getUint8(4), head.getUint8(5), head.getUint8(6), head.getUint8(7))
        if (type === "moov" || type === "moof") {
            const body = new Uint8Array(await source.file.slice(at, at + size).arrayBuffer())
            if (type === "moov") moov = body
            else fragments.push({ moof: at, data: body })
        }
        at += size
    }
    if (!moov) throw damaged()
    const root = { type: "moov", start: view(moov).getUint32(0) === 1 ? 16 : 8, end: moov.length }
    const trak = boxes(moov, root.start, root.end).filter(box => box.type === "trak")
        .find(box => {
            const handler = find(moov!, box, "mdia", "hdlr")
            return handler && ascii(moov!, handler.start + 8) === "vide"
        })
    if (!trak) throw new Error("The music video file has no video")
    const data = moov
    const bytes = view(data)
    const fullBox = (box: Box | undefined) => box && { version: data[box.start], body: box.start + 4 }
    const tkhd = fullBox(child(data, trak, "tkhd"))
    const mdhd = fullBox(find(data, trak, "mdia", "mdhd"))
    const mvhd = fullBox(child(data, root, "mvhd"))
    if (!tkhd || !mdhd || !mvhd) throw damaged()
    const trackId = bytes.getUint32(tkhd.body + (tkhd.version ? 16 : 8))
    const timescale = bytes.getUint32(mdhd.body + (mdhd.version ? 16 : 8))
    const movieTimescale = bytes.getUint32(mvhd.body + (mvhd.version ? 16 : 8))
    const stbl = find(data, trak, "mdia", "minf", "stbl")
    const stsd = child(data, stbl, "stsd")
    if (!stbl || !stsd || !timescale) throw damaged()
    const [entry] = boxes(data, stsd.start + 8, stsd.end)
    if (!entry) throw damaged()
    // a visual sample entry has 78 bytes of fields before its own boxes
    const width = bytes.getUint16(entry.start + 24), height = bytes.getUint16(entry.start + 26)
    const configBox = boxes(data, entry.start + 78, entry.end).find(box => ["avcC", "hvcC", "av1C", "vpcC"].includes(box.type))
    const config = decoderConfig(entry.type, width, height, configBox && data.slice(configBox.start, configBox.end))

    // the edit list can start the track later, or skip its first frames
    let delay = 0, skip = 0
    const elst = fullBox(find(data, trak, "edts", "elst"))
    if (elst) {
        const count = bytes.getUint32(elst.body)
        for (let i = 0, at = elst.body + 4; i < count; i++) {
            const duration = elst.version ? Number(bytes.getBigUint64(at)) : bytes.getUint32(at)
            const mediaTime = elst.version ? Number(bytes.getBigInt64(at + 8)) : bytes.getInt32(at + 4)
            at += elst.version ? 20 : 12
            if (mediaTime === -1) {
                delay += duration / (movieTimescale || 1)
            } else {
                skip = mediaTime
                break
            }
        }
    }
    const samples: VideoSample[] = []
    const add = (offset: number, size: number, decode: number, offsetTime: number, duration: number, key: boolean) => {
        samples.push({
            offset, size, key,
            time: (decode + offsetTime - skip) / timescale + delay,
            duration: duration / timescale,
        })
    }

    const stsz = child(data, stbl, "stsz"), stz2 = child(data, stbl, "stz2")
    const sizes: number[] = []
    if (stsz) {
        const fixed = bytes.getUint32(stsz.start + 4), count = bytes.getUint32(stsz.start + 8)
        for (let i = 0; i < count; i++) sizes.push(fixed || bytes.getUint32(stsz.start + 12 + i * 4))
    } else if (stz2) {
        const field = data[stz2.start + 7], count = bytes.getUint32(stz2.start + 8)
        for (let i = 0; i < count; i++) {
            const at = stz2.start + 12
            sizes.push(field === 16 ? bytes.getUint16(at + i * 2) : field === 8 ? data[at + i] : data[at + (i >> 1)] >> (i & 1 ? 0 : 4) & 15)
        }
    }
    if (sizes.length) {
        const stco = child(data, stbl, "stco"), co64 = child(data, stbl, "co64")
        const chunks: number[] = []
        if (stco) for (let i = 0, n = bytes.getUint32(stco.start + 4); i < n; i++) chunks.push(bytes.getUint32(stco.start + 8 + i * 4))
        else if (co64) for (let i = 0, n = bytes.getUint32(co64.start + 4); i < n; i++) chunks.push(Number(bytes.getBigUint64(co64.start + 8 + i * 8)))
        const stsc = child(data, stbl, "stsc")
        const runs: [first: number, perChunk: number][] = []
        if (stsc) for (let i = 0, n = bytes.getUint32(stsc.start + 4); i < n; i++) {
            runs.push([bytes.getUint32(stsc.start + 8 + i * 12), bytes.getUint32(stsc.start + 12 + i * 12)])
        }
        const deltas: number[] = []
        const stts = child(data, stbl, "stts")
        if (stts) for (let i = 0, n = bytes.getUint32(stts.start + 4); i < n; i++) {
            const count = bytes.getUint32(stts.start + 8 + i * 8), delta = bytes.getUint32(stts.start + 12 + i * 8)
            for (let j = 0; j < count; j++) deltas.push(delta)
        }
        const offsets: number[] = []
        const ctts = child(data, stbl, "ctts")
        if (ctts) for (let i = 0, n = bytes.getUint32(ctts.start + 4); i < n; i++) {
            const count = bytes.getUint32(ctts.start + 8 + i * 8), offset = bytes.getInt32(ctts.start + 12 + i * 8)
            for (let j = 0; j < count; j++) offsets.push(offset)
        }
        const stss = child(data, stbl, "stss")
        const keys = stss ? new Set(Array.from({ length: bytes.getUint32(stss.start + 4) },
            (_, i) => bytes.getUint32(stss.start + 8 + i * 4) - 1)) : null
        let sample = 0, decode = 0, run = 0
        for (let chunk = 0; chunk < chunks.length && sample < sizes.length; chunk++) {
            while (run + 1 < runs.length && runs[run + 1][0] <= chunk + 1) run++
            const perChunk = runs[run]?.[1] ?? 1
            let at = chunks[chunk]
            for (let i = 0; i < perChunk && sample < sizes.length; i++, sample++) {
                const delta = deltas[sample] ?? deltas.at(-1) ?? 0
                add(at, sizes[sample], decode, offsets[sample] ?? 0, delta, keys ? keys.has(sample) : true)
                at += sizes[sample]
                decode += delta
            }
        }
    }

    // fragmented files keep their samples in movie fragments
    const trex = boxes(data, root.start, root.end).filter(box => box.type === "mvex")
        .flatMap(mvex => boxes(data, mvex.start, mvex.end)).find(box => box.type === "trex" && bytes.getUint32(box.start + 4) === trackId)
    const defaults = trex
        ? { duration: bytes.getUint32(trex.start + 12), size: bytes.getUint32(trex.start + 16), flags: bytes.getUint32(trex.start + 20) }
        : { duration: 0, size: 0, flags: 0 }
    let decode = samples.length ? Math.round((samples.at(-1)!.time - delay + samples.at(-1)!.duration) * timescale) + skip : 0
    for (const { moof, data: fragment } of fragments) {
        const fbytes = view(fragment)
        for (const traf of boxes(fragment, 8, fragment.length).filter(box => box.type === "traf")) {
            const tfhd = child(fragment, traf, "tfhd")
            if (!tfhd || fbytes.getUint32(tfhd.start + 4) !== trackId) continue
            const flags = fbytes.getUint32(tfhd.start) & 0xffffff
            let at = tfhd.start + 8
            let base = moof
            if (flags & 0x1) { base = Number(fbytes.getBigUint64(at)); at += 8 }
            if (flags & 0x2) at += 4
            let duration = defaults.duration, size = defaults.size, sampleFlags = defaults.flags
            if (flags & 0x8) { duration = fbytes.getUint32(at); at += 4 }
            if (flags & 0x10) { size = fbytes.getUint32(at); at += 4 }
            if (flags & 0x20) sampleFlags = fbytes.getUint32(at)
            const tfdt = child(fragment, traf, "tfdt")
            if (tfdt) decode = fragment[tfdt.start] ? Number(fbytes.getBigUint64(tfdt.start + 4)) : fbytes.getUint32(tfdt.start + 4)
            for (const trun of boxes(fragment, traf.start, traf.end).filter(box => box.type === "trun")) {
                const runFlags = fbytes.getUint32(trun.start) & 0xffffff
                const count = fbytes.getUint32(trun.start + 4)
                let at = trun.start + 8
                let offset = base
                if (runFlags & 0x1) { offset = base + fbytes.getInt32(at); at += 4 }
                let firstFlags: number | null = null
                if (runFlags & 0x4) { firstFlags = fbytes.getUint32(at); at += 4 }
                for (let i = 0; i < count; i++) {
                    const sampleDuration = runFlags & 0x100 ? fbytes.getUint32((at += 4) - 4) : duration
                    const sampleSize = runFlags & 0x200 ? fbytes.getUint32((at += 4) - 4) : size
                    let flagsHere = runFlags & 0x400 ? fbytes.getUint32((at += 4) - 4) : sampleFlags
                    if (i === 0 && firstFlags !== null) flagsHere = firstFlags
                    const composition = runFlags & 0x800 ? fbytes.getInt32((at += 4) - 4) : 0
                    // a sample that is not a sync sample has bit 16 of its flags set
                    add(offset, sampleSize, decode, composition, sampleDuration, !(flagsHere & 0x10000))
                    offset += sampleSize
                    decode += sampleDuration
                }
            }
        }
    }
    return { config, samples }
}

const MATROSKA = {
    segment: 0x18538067, cluster: 0x1f43b675, tracks: 0x1654ae6b, info: 0x1549a766, trackEntry: 0xae, video: 0xe0,
    blockGroup: 0xa0, timecodeScale: 0x2ad7b1, trackNumber: 0xd7, trackType: 0x83, codecId: 0x86, codecPrivate: 0x63a2,
    pixelWidth: 0xb0, pixelHeight: 0xba, defaultDuration: 0x23e383, timecode: 0xe7, simpleBlock: 0xa3, block: 0xa1,
    referenceBlock: 0xfb, blockDuration: 0x9b,
}
// elements whose children are read in place, so known and unknown sizes read alike
const containers = new Set([MATROSKA.segment, MATROSKA.cluster, MATROSKA.tracks, MATROSKA.info, MATROSKA.trackEntry, MATROSKA.video, MATROSKA.blockGroup])

function vint(data: Uint8Array, at: number, marker: boolean) {
    const first = data[at]
    if (first === undefined || !first) throw damaged()
    const length = Math.clz32(first) - 23
    if (at + length > data.length) throw damaged()
    let value = marker ? first : first & (0xff >> length)
    let unknown = value === (0xff >> length)
    for (let i = 1; i < length; i++) {
        value = value * 256 + data[at + i]
        unknown &&= data[at + i] === 0xff
    }
    return { value, length, unknown }
}

const uint = (data: Uint8Array) => data.reduce((value, byte) => value * 256 + byte, 0)

interface MatroskaTrack {
    number: number
    type: number
    codec: string
    private?: Uint8Array
    width: number
    height: number
    defaultDuration: number
}

async function matroska(source: ByteSource): Promise<VideoTrack> {
    let scale = 1e6
    const tracks: MatroskaTrack[] = []
    let entry: MatroskaTrack | null = null
    let video: MatroskaTrack | undefined
    let cluster = 0
    const blocks: { offset: number; size: number; time: number; key: boolean; duration: number }[] = []
    let last: (typeof blocks)[number] | null = null
    for (let at = 0; at < source.size;) {
        const head = await source.bytes(at, 12)
        const id = vint(head, 0, true)
        const size = vint(head, id.length, false)
        const body = at + id.length + size.length
        if (containers.has(id.value)) {
            if (id.value === MATROSKA.trackEntry) {
                entry = { number: 0, type: 0, codec: "", width: 0, height: 0, defaultDuration: 0 }
                tracks.push(entry)
            }
            at = body
            continue
        }
        if (size.unknown) throw damaged()
        const read = () => source.bytes(body, size.value)
        switch (id.value) {
            case MATROSKA.timecodeScale: scale = uint(await read()); break
            case MATROSKA.trackNumber: if (entry) entry.number = uint(await read()); break
            case MATROSKA.trackType: if (entry) entry.type = uint(await read()); break
            case MATROSKA.codecId: if (entry) entry.codec = ascii(await read(), 0, size.value).replace(/\0+$/, ""); break
            case MATROSKA.codecPrivate: if (entry) entry.private = (await read()).slice(); break
            case MATROSKA.pixelWidth: if (entry) entry.width = uint(await read()); break
            case MATROSKA.pixelHeight: if (entry) entry.height = uint(await read()); break
            case MATROSKA.defaultDuration: if (entry) entry.defaultDuration = uint(await read()); break
            case MATROSKA.timecode: cluster = uint(await read()); break
            case MATROSKA.simpleBlock:
            case MATROSKA.block: {
                video ??= tracks.find(track => track.type === 1)
                const header = await source.bytes(body, Math.min(size.value, 12))
                const track = vint(header, 0, false)
                if (video && track.value === video.number) {
                    const flags = header[track.length + 2]
                    if (flags & 0x06) throw unsupported("laced frames")
                    const relative = view(header).getInt16(track.length)
                    const skip = track.length + 3
                    last = {
                        offset: body + skip, size: size.value - skip, time: (cluster + relative) * scale / 1e9,
                        key: id.value === MATROSKA.block || Boolean(flags & 0x80), duration: 0,
                    }
                    blocks.push(last)
                } else {
                    last = null
                }
                break
            }
            case MATROSKA.referenceBlock: if (last) last.key = false; break
            case MATROSKA.blockDuration: if (last) last.duration = uint(await read()) * scale / 1e9; break
        }
        at = body + size.value
    }
    if (!video) throw new Error("The music video file has no video")
    const codecs: Record<string, string> = {
        "V_MPEG4/ISO/AVC": "avc1", "V_MPEGH/ISO/HEVC": "hvc1", V_AV1: "av01", V_VP8: "vp08",
    }
    const config = video.codec === "V_VP9"
        ? { codec: "vp09.00.10.08", ...(video.width && video.height ? { codedWidth: video.width, codedHeight: video.height } : {}) }
        : decoderConfig(codecs[video.codec] ?? video.codec, video.width, video.height, video.private)
    // a frame lasts until the next one starts
    const order = blocks.map((_, i) => i).sort((a, b) => blocks[a].time - blocks[b].time)
    const fallback = video.defaultDuration / 1e9
    for (let i = 0; i < order.length; i++) {
        const block = blocks[order[i]]
        if (block.duration) continue
        const next = blocks[order[i + 1]]
        block.duration = next ? next.time - block.time : fallback || (i ? block.time - blocks[order[i - 1]].time : 0)
    }
    return { config, samples: blocks }
}
