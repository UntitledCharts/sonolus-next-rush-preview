// A small MP4 (ISO BMFF) writer for one video track and an optional audio track from WebCodecs.
// Samples are kept as Blob parts, which browsers can hold outside the JavaScript heap, and the
// index goes after the media, so memory stays close to the size of the encoded file.

export interface VideoTrackInfo {
    codec: string
    width: number
    height: number
    fps: number
    description?: AllowSharedBufferSource
}

export interface AudioTrackInfo {
    codec: string
    sampleRate: number
    channels: number
    description?: AllowSharedBufferSource
}

export interface EncodedAudioTrack {
    frames: Uint8Array[]
    /** Samples in each frame. */
    frameLength: number
    description: Uint8Array
    /** Samples of encoder priming at the start. */
    delay: number
}

interface Sample {
    size: number
    duration: number
    // presentation time in track units
    time: number
    key: boolean
    offset: number
}

const VIDEO_TIMESCALE = 90000

class Writer {
    private bytes: number[] = []
    u8(value: number) { this.bytes.push(value & 0xff); return this }
    u16(value: number) { return this.u8(value >>> 8).u8(value) }
    u24(value: number) { return this.u8(value >>> 16).u16(value) }
    u32(value: number) { return this.u16(value >>> 16).u16(value) }
    i32(value: number) { return this.u32(value >>> 0) }
    u64(value: number) { return this.u32(Math.floor(value / 2 ** 32)).u32(value % 2 ** 32) }
    ascii(text: string) { for (const char of text) this.u8(char.charCodeAt(0)); return this }
    data(data: ArrayLike<number>) { for (let i = 0; i < data.length; i++) this.u8(data[i]); return this }
    zeros(count: number) { for (let i = 0; i < count; i++) this.u8(0); return this }
    get array() { return Uint8Array.from(this.bytes) }
}

function box(type: string, ...children: (Uint8Array | Writer)[]) {
    const parts = children.map(child => child instanceof Writer ? child.array : child)
    const size = 8 + parts.reduce((sum, part) => sum + part.length, 0)
    const out = new Uint8Array(size)
    new DataView(out.buffer).setUint32(0, size)
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i)
    let at = 8
    for (const part of parts) {
        out.set(part, at)
        at += part.length
    }
    return out
}

const fullBox = (type: string, version: number, flags: number, body: Writer, ...children: Uint8Array[]) =>
    box(type, new Writer().u8(version).u24(flags), body, ...children)

const bytesOf = (source?: AllowSharedBufferSource) => {
    if (!source) return new Uint8Array()
    if (ArrayBuffer.isView(source)) return new Uint8Array(source.buffer, source.byteOffset, source.byteLength).slice()
    return new Uint8Array(source as ArrayBuffer).slice()
}

function copy(chunk: EncodedVideoChunk | EncodedAudioChunk) {
    const data = new Uint8Array(chunk.byteLength)
    chunk.copyTo(data)
    return data
}

const matrix = (w: Writer) => w.u32(0x10000).u32(0).u32(0).u32(0).u32(0x10000).u32(0).u32(0).u32(0).u32(0x40000000)

// an MPEG-4 descriptor with its tag and a four-byte length
function descriptor(tag: number, body: Uint8Array) {
    const w = new Writer().u8(tag)
    const length = body.length
    w.u8(0x80 | (length >>> 21) & 0x7f).u8(0x80 | (length >>> 14) & 0x7f).u8(0x80 | (length >>> 7) & 0x7f).u8(length & 0x7f)
    return new Uint8Array([...w.array, ...body])
}

class Track {
    readonly samples: Sample[] = []
    description?: Uint8Array
    // encoder priming at the start, which players skip
    delay = 0
    constructor(readonly kind: "video" | "audio", readonly id: number, readonly timescale: number) {}
}

export class Mp4Muxer {
    private parts: BlobPart[] = []
    private pending: Uint8Array[] = []
    private pendingSize = 0
    private written = 0
    private readonly header: Uint8Array
    private readonly video: Track
    private readonly audio?: Track

    constructor(private readonly videoInfo: VideoTrackInfo, private readonly audioInfo?: AudioTrackInfo) {
        const brand = videoInfo.codec.startsWith("avc") ? "avc1" : "iso6"
        this.header = box("ftyp", new Writer().ascii("isom").u32(0x200).ascii("isom").ascii("iso2").ascii(brand).ascii("mp41"))
        this.video = new Track("video", 1, VIDEO_TIMESCALE)
        this.video.description = videoInfo.description ? bytesOf(videoInfo.description) : undefined
        if (audioInfo) {
            this.audio = new Track("audio", 2, audioInfo.sampleRate)
            this.audio.description = audioInfo.description ? bytesOf(audioInfo.description) : undefined
        }
        // the media box header uses a 64-bit size, filled in when the file is finished
        this.written = this.header.length + 16
    }

    addVideo(chunk: EncodedVideoChunk, metadata?: EncodedVideoChunkMetadata) {
        if (metadata?.decoderConfig?.description && !this.video.description) {
            this.video.description = bytesOf(metadata.decoderConfig.description)
        }
        this.add(this.video, copy(chunk), Math.round(chunk.timestamp * VIDEO_TIMESCALE / 1e6),
            Math.round((chunk.duration ?? 1e6 / this.videoInfo.fps) * VIDEO_TIMESCALE / 1e6), chunk.type === "key")
    }

    addAudio(chunk: EncodedAudioChunk, metadata?: EncodedAudioChunkMetadata) {
        const track = this.audio
        if (!track) return
        if (metadata?.decoderConfig?.description && !track.description) track.description = bytesOf(metadata.decoderConfig.description)
        const rate = track.timescale
        this.add(track, copy(chunk), Math.round(chunk.timestamp * rate / 1e6), Math.round((chunk.duration ?? 0) * rate / 1e6), true)
    }

    /** Adds the whole sound track as frames encoded outside WebCodecs, the first `delay` samples being encoder priming. */
    addAudioFrames({ frames, frameLength, description, delay }: EncodedAudioTrack) {
        const track = this.audio
        if (!track) return
        track.description = description
        track.delay = delay
        frames.forEach((frame, i) => this.add(track, frame, i * frameLength, frameLength, true))
    }

    private add(track: Track, data: Uint8Array, time: number, duration: number, key: boolean) {
        track.samples.push({ size: data.length, duration, time, key, offset: this.written })
        this.written += data.length
        this.pending.push(data)
        this.pendingSize += data.length
        // hand data to a Blob in batches so it can leave the JavaScript heap
        if (this.pendingSize >= 4 << 20) this.flush()
    }

    private flush() {
        if (!this.pending.length) return
        this.parts.push(new Blob(this.pending as BlobPart[]))
        this.pending = []
        this.pendingSize = 0
    }

    finish(): Blob {
        this.flush()
        const mediaSize = this.written - this.header.length
        const mediaHeader = new Writer().u32(1).ascii("mdat").u64(mediaSize).array
        const tracks = [this.video, this.audio].filter((track): track is Track => Boolean(track?.samples.length))
        const durations = tracks.map(track => (this.trackDuration(track) - track.delay) / track.timescale)
        const movieDuration = Math.max(0, ...durations)
        const moov = box("moov",
            fullBox("mvhd", 0, 0, matrix(new Writer().u32(0).u32(0).u32(1000).u32(Math.round(movieDuration * 1000))
                .u32(0x10000).u16(0x100).zeros(10)).zeros(24).u32(tracks.length + 1)),
            ...tracks.map(track => this.trak(track, movieDuration)))
        return new Blob([this.header, mediaHeader, ...this.parts, moov] as BlobPart[], { type: "video/mp4" })
    }

    private trackDuration(track: Track) {
        const samples = track.samples
        if (!samples.length) return 0
        let end = 0
        for (const sample of samples) end = Math.max(end, sample.time + sample.duration)
        return end - Math.min(...samples.map(sample => sample.time))
    }

    private trak(track: Track, movieDuration: number) {
        const video = track.kind === "video"
        const duration = this.trackDuration(track)
        const tkhd = fullBox("tkhd", 0, 3, matrix(new Writer().u32(0).u32(0).u32(track.id).u32(0)
            .u32(Math.round(movieDuration * 1000)).zeros(8).u16(0).u16(video ? 0 : 1).u16(video ? 0 : 0x100).u16(0))
            .u32(video ? this.videoInfo.width << 16 : 0).u32(video ? this.videoInfo.height << 16 : 0))
        const mdhd = fullBox("mdhd", 0, 0, new Writer().u32(0).u32(0).u32(track.timescale).u32(duration).u16(0x55c4).u16(0))
        const hdlr = fullBox("hdlr", 0, 0, new Writer().u32(0).ascii(video ? "vide" : "soun").zeros(12)
            .ascii(video ? "VideoHandler" : "SoundHandler").u8(0))
        const header = video ? fullBox("vmhd", 0, 1, new Writer().zeros(8)) : fullBox("smhd", 0, 0, new Writer().zeros(4))
        const dinf = box("dinf", fullBox("dref", 0, 0, new Writer().u32(1), fullBox("url ", 0, 1, new Writer())))
        const { table, shift } = this.sampleTable(track)
        const start = shift + track.delay
        const edit = start > 0 ? [box("edts", fullBox("elst", 0, 0, new Writer().u32(1)
            .u32(Math.round(movieDuration * 1000)).u32(start).u16(1).u16(0)))] : []
        return box("trak", tkhd, ...edit, box("mdia", mdhd, hdlr, box("minf", header, dinf, table)))
    }

    private sampleEntry(track: Track) {
        if (track.kind === "video") {
            const { codec, width, height } = this.videoInfo
            const visual = new Writer().zeros(6).u16(1).zeros(16).u16(width).u16(height)
                .u32(0x480000).u32(0x480000).u32(0).u16(1).zeros(32).u16(0x18).u16(0xffff)
            const description = track.description ?? new Uint8Array()
            if (codec.startsWith("avc")) return box("avc1", visual, box("avcC", description))
            if (codec.startsWith("hvc") || codec.startsWith("hev")) return box("hvc1", visual, box("hvcC", description))
            if (codec.startsWith("av01")) return box("av01", visual, box("av1C", description))
            // vp09.PP.LL.DD
            const [, profile, level, depth] = codec.split(".").map(Number)
            const vpcC = fullBox("vpcC", 1, 0, new Writer().u8(profile || 0).u8(level || 10)
                .u8((depth || 8) << 4 | 1 << 1).u8(1).u8(1).u8(1).u16(0))
            return box("vp09", visual, vpcC)
        }
        const info = this.audioInfo!
        const audio = new Writer().zeros(6).u16(1).zeros(8).u16(info.channels).u16(16).zeros(4).u32(info.sampleRate << 16 >>> 0)
        if (info.codec === "opus") {
            const dOps = box("dOps", new Writer().u8(0).u8(info.channels).u16(312).u32(info.sampleRate).u16(0).u8(0))
            return box("Opus", audio, dOps)
        }
        const config = track.description ?? new Uint8Array()
        const decoderSpecific = descriptor(0x05, config)
        const decoderConfig = descriptor(0x04, new Uint8Array([
            ...new Writer().u8(0x40).u8(0x15).u24(0).u32(0).u32(0).array, ...decoderSpecific]))
        const es = descriptor(0x03, new Uint8Array([...new Writer().u16(track.id).u8(0).array, ...decoderConfig,
            ...descriptor(0x06, new Uint8Array([2]))]))
        return box("mp4a", audio, fullBox("esds", 0, 0, new Writer(), es))
    }

    private sampleTable(track: Track) {
        const samples = track.samples
        const count = samples.length
        // decode order is the order the encoder produced; decode times follow the sorted presentation times
        const sorted = samples.map(sample => sample.time).sort((a, b) => a - b)
        const offsets = samples.map((sample, i) => sample.time - sorted[i])
        const shift = Math.max(0, -Math.min(0, ...offsets))
        const base = sorted[0] ?? 0
        const decode = sorted.map(time => time - base)
        const stts = new Writer()
        const runs: [number, number][] = []
        for (let i = 0; i < count; i++) {
            const delta = i + 1 < count ? decode[i + 1] - decode[i] : samples[i].duration
            const last = runs.at(-1)
            if (last && last[1] === delta) last[0]++
            else runs.push([1, delta])
        }
        stts.u32(runs.length)
        for (const [n, delta] of runs) stts.u32(n).u32(delta)
        const tables = [
            fullBox("stsd", 0, 0, new Writer().u32(1), this.sampleEntry(track)),
            fullBox("stts", 0, 0, stts),
        ]
        if (offsets.some(offset => offset + shift !== 0)) {
            const ctts = new Writer().u32(count)
            for (const offset of offsets) ctts.u32(1).u32(offset + shift)
            tables.push(fullBox("ctts", 0, 0, ctts))
        }
        if (track.kind === "video") {
            const keys = samples.flatMap((sample, i) => sample.key ? [i + 1] : [])
            const stss = new Writer().u32(keys.length)
            for (const key of keys) stss.u32(key)
            tables.push(fullBox("stss", 0, 0, stss))
        }
        // every sample is its own chunk, so the chunk offsets point at each sample
        tables.push(fullBox("stsc", 0, 0, new Writer().u32(1).u32(1).u32(1).u32(1)))
        const stsz = new Writer().u32(0).u32(count)
        for (const sample of samples) stsz.u32(sample.size)
        tables.push(fullBox("stsz", 0, 0, stsz))
        const co64 = new Writer().u32(count)
        for (const sample of samples) co64.u64(sample.offset)
        tables.push(fullBox("co64", 0, 0, co64))
        return { table: box("stbl", ...tables), shift }
    }
}
