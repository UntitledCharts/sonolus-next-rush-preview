import type { EncodedAudioTrack } from "./mp4.js"

export interface FfmpegSource {
    /** URL of `@ffmpeg/core`'s ES module build, `dist/esm/ffmpeg-core.js`. */
    core: string | URL
    /** URL of its `ffmpeg-core.wasm`. */
    wasm: string | URL
}

export const defaultFfmpeg: FfmpegSource = {
    core: "https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.10/dist/esm/ffmpeg-core.js",
    wasm: "https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.10/dist/esm/ffmpeg-core.wasm",
}

// The worker is made from this text, so no bundler has to find a worker file. It loads ffmpeg once, then
// encodes 16-bit PCM into AAC in ADTS frames. ffmpeg's last log lines explain a failure.
const workerSource = `
let core
const log = []
self.onmessage = async ({ data }) => {
    try {
        if (data.type === "load") {
            const { default: create } = await import(data.core)
            core = await create({ mainScriptUrlOrBlob: data.core + "#" + btoa(JSON.stringify({ wasmURL: data.wasm, workerURL: "" })) })
            core.setLogger(({ message }) => { log.push(message); if (log.length > 8) log.shift() })
            self.postMessage({ type: "ready" })
            return
        }
        core.setProgress(({ time }) => self.postMessage({ type: "progress", time }))
        core.FS.writeFile("in.pcm", new Uint8Array(data.pcm))
        const code = core.exec("-f", "s16le", "-ar", String(data.sampleRate), "-ac", String(data.channels), "-i", "in.pcm",
            "-c:a", "aac", "-b:a", "192k", "-f", "adts", "out.aac")
        core.reset()
        core.FS.unlink("in.pcm")
        if (code !== 0) throw new Error("ffmpeg exited with code " + code + ": " + log.join(" / "))
        const out = core.FS.readFile("out.aac")
        core.FS.unlink("out.aac")
        self.postMessage({ type: "done", data: out }, [out.buffer])
    } catch (error) {
        self.postMessage({ type: "error", message: error instanceof Error ? error.message : String(error) })
    }
}
`

type Reply = { type: "ready" } | { type: "done"; data: Uint8Array } | { type: "error"; message: string } | { type: "progress"; time: number }

// ffmpeg's AAC encoder primes with one frame of 1024 samples
const frameLength = 1024

/** ffmpeg's AAC encoder in a worker, for browsers whose WebCodecs cannot encode audio. It starts loading at once. */
export class AacEncoder {
    readonly ready: Promise<void>
    private readonly worker: Worker
    private readonly url: string
    private pending: { resolve: (data: Uint8Array | null) => void; reject: (error: unknown) => void; progress?: (seconds: number) => void } | null = null

    constructor(source: FfmpegSource) {
        this.url = URL.createObjectURL(new Blob([workerSource], { type: "text/javascript" }))
        this.worker = new Worker(this.url, { type: "module" })
        this.worker.onmessage = ({ data }: MessageEvent<Reply>) => {
            if (data.type === "progress") {
                // ffmpeg reports the time encoded in microseconds
                this.pending?.progress?.(data.time / 1e6)
                return
            }
            const pending = this.pending
            this.pending = null
            if (data.type === "error") pending?.reject(new Error(`ffmpeg could not encode the audio: ${data.message}`))
            else pending?.resolve(data.type === "done" ? data.data : null)
        }
        this.worker.onerror = event => {
            event.preventDefault()
            this.close(new Error(`ffmpeg could not start: ${event.message || "its worker failed"}`))
        }
        const base = typeof document === "undefined" ? location.href : document.baseURI
        this.ready = this.request({ type: "load", core: new URL(source.core, base).href, wasm: new URL(source.wasm, base).href })
            .then(() => undefined)
    }

    private request(message: object, transfer: Transferable[] = [], progress?: (seconds: number) => void) {
        return new Promise<Uint8Array | null>((resolve, reject) => {
            this.pending = { resolve, reject, progress }
            this.worker.postMessage(message, transfer)
        })
    }

    /** Encodes interleaved 16-bit samples, which are handed over to the worker, reporting the seconds encoded so far. */
    async encode(pcm: Int16Array, sampleRate: number, channels: number, signal?: AbortSignal,
        progress?: (seconds: number) => void): Promise<EncodedAudioTrack> {
        await this.ready
        signal?.throwIfAborted()
        const stop = () => this.close(signal!.reason)
        signal?.addEventListener("abort", stop, { once: true })
        try {
            const data = await this.request({ type: "encode", pcm: pcm.buffer, sampleRate, channels }, [pcm.buffer], progress)
            if (!data) throw new Error("ffmpeg returned no audio")
            return { ...adtsFrames(data), frameLength, delay: frameLength }
        } finally {
            signal?.removeEventListener("abort", stop)
        }
    }

    close(reason: unknown = new DOMException("The audio encoder was closed", "AbortError")) {
        this.worker.terminate()
        URL.revokeObjectURL(this.url)
        const pending = this.pending
        this.pending = null
        pending?.reject(reason)
    }
}

// Splits ADTS output into raw AAC frames and builds the AudioSpecificConfig an MP4 file describes them with.
function adtsFrames(data: Uint8Array) {
    const frames: Uint8Array[] = []
    let description: Uint8Array | null = null
    for (let at = 0; at + 7 <= data.length;) {
        if (data[at] !== 0xff || (data[at + 1] & 0xf6) !== 0xf0) throw new Error("ffmpeg returned damaged AAC data")
        const header = data[at + 1] & 1 ? 7 : 9
        const length = (data[at + 3] & 3) << 11 | data[at + 4] << 3 | data[at + 5] >> 5
        if (length <= header || at + length > data.length) throw new Error("ffmpeg returned damaged AAC data")
        if (!description) {
            const type = (data[at + 2] >> 6) + 1
            const rate = data[at + 2] >> 2 & 0xf
            const channels = (data[at + 2] & 1) << 2 | data[at + 3] >> 6
            description = new Uint8Array([type << 3 | rate >> 1, (rate & 1) << 7 | channels << 3])
        }
        frames.push(data.subarray(at + header, at + length))
        at += length
    }
    if (!description) throw new Error("ffmpeg returned no audio")
    return { frames, description }
}
