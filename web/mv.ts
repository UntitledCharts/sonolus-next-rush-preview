import { readBlob } from "./assets.js"
import { ByteSource, demuxVideo } from "./demux.js"
import type { VideoSample } from "./demux.js"
import type { MvSource } from "./types.js"

/** A music video shown in place of the background. Its sound is never played. */
export class Mv {
    // where a paused video was last sent, so a seek that lands a little off is not asked for again
    private target = NaN
    // pictures the video has shown, where the browser says when it shows one
    private shown = 0
    private readonly counted: boolean

    private constructor(
        readonly file: Blob,
        readonly video: HTMLVideoElement,
        private readonly url: string,
        readonly offset: number,
    ) {
        this.counted = typeof video.requestVideoFrameCallback === "function"
        if (this.counted) {
            const count = () => {
                this.shown++
                video.requestVideoFrameCallback(count)
            }
            video.requestVideoFrameCallback(count)
        }
        video.addEventListener("seeked", () => this.shown++)
    }

    /**
     * Changes whenever the video's picture may have changed, so a picture already uploaded is not uploaded again.
     * NaN where the browser cannot say, which never equals itself, so every picture is uploaded.
     */
    get picture(): number {
        return this.counted ? this.shown : NaN
    }

    static async load(source: MvSource): Promise<Mv> {
        const offset = source.offset ?? 0
        if (!Number.isFinite(offset)) throw new RangeError("The music video offset must be finite")
        const file = await readBlob(source.video)
        const url = URL.createObjectURL(file)
        const video = document.createElement("video")
        video.muted = video.defaultMuted = true
        video.setAttribute("muted", "")
        video.playsInline = true
        video.preload = "auto"
        video.src = url
        try {
            await new Promise<void>((resolve, reject) => {
                video.addEventListener("loadeddata", () => resolve(), { once: true })
                video.addEventListener("error", () => reject(new Error("The music video cannot be played in this browser")), { once: true })
            })
        } catch (error) {
            video.removeAttribute("src")
            URL.revokeObjectURL(url)
            throw error
        }
        return new Mv(file, video, url, offset)
    }

    /**
     * Keeps the video at `time`, in seconds into it, playing at `rate` while `playing`. Returns the video to
     * draw, or null where it has no picture, before it starts and after it ends.
     */
    sync(time: number, playing: boolean, rate: number): HTMLVideoElement | null {
        const video = this.video
        // a live recording may not say how long it is, so where it ended is the end
        const ended = video.ended && time >= video.currentTime - 0.05
        if (!(time >= 0 && time < video.duration) || (ended && time >= video.currentTime)) {
            if (!video.paused) video.pause()
            this.target = NaN
            return null
        }
        // its last picture stays until the music passes it, as playing it again would start it over
        if (ended) return video
        const drift = time - video.currentTime
        if (playing) {
            this.target = NaN
            if (Math.abs(drift) > 0.3 || (video.paused && Math.abs(drift) > 0.05)) video.currentTime = time
            // a small drift is taken up by playing a little faster or slower
            const speed = Math.abs(drift) > 0.04 ? rate * (drift > 0 ? 1.05 : 0.95) : rate
            if (video.playbackRate !== speed) video.playbackRate = speed
            if (video.paused) void video.play().catch(() => undefined)
        } else {
            if (!video.paused) video.pause()
            if (time !== this.target) {
                this.target = time
                if (Math.abs(drift) > 1 / 120) video.currentTime = time
            }
        }
        return video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA ? video : null
    }

    pause() {
        this.video.pause()
    }

    dispose() {
        this.video.pause()
        this.video.removeAttribute("src")
        this.video.load()
        URL.revokeObjectURL(this.url)
    }
}

// a task boundary without the delay browsers add to nested timers, so the decoder can hand over its frames
let channel: MessageChannel | null = null
const waiting: (() => void)[] = []
function nextTask() {
    if (!channel) {
        channel = new MessageChannel()
        channel.port1.onmessage = () => waiting.shift()?.()
    }
    const port = channel.port2
    return new Promise<void>(resolve => {
        waiting.push(resolve)
        port.postMessage(null)
    })
}

/** Decodes a music video in order for an export, giving the frame shown at each time asked for. */
export class MvFrames {
    private readonly decoder: VideoDecoder
    private readonly source: ByteSource
    private readonly samples: VideoSample[]
    private readonly start: number
    private readonly end: number
    private next: number
    private ready: VideoFrame[] = []
    // the copies handed out that may still be open; at most the one being drawn and the one after it
    private handed: VideoFrame[] = []
    private flushed = false
    private failure: Error | null = null

    private constructor(file: Blob, samples: VideoSample[], config: VideoDecoderConfig) {
        this.source = new ByteSource(file)
        this.samples = samples
        this.start = samples.reduce((start, sample) => Math.min(start, sample.time), Infinity)
        this.end = samples.reduce((end, sample) => Math.max(end, sample.time + sample.duration), -Infinity)
        this.next = Math.max(0, samples.findIndex(sample => sample.key))
        this.decoder = new VideoDecoder({
            // frames come in presentation order
            output: frame => { this.ready.push(frame) },
            error: error => { this.failure ??= error },
        })
        this.decoder.configure(config)
    }

    static async open(file: Blob): Promise<MvFrames> {
        if (typeof VideoDecoder !== "function") throw new Error("This browser cannot decode the music video")
        const { config, samples } = await demuxVideo(file)
        const support = await VideoDecoder.isConfigSupported(config).catch(() => ({ supported: false }))
        if (!support.supported) throw new Error(`This browser cannot decode the music video (${config.codec})`)
        return new MvFrames(file, samples, config)
    }

    /** The frame shown at `time`, in seconds into the video, or null outside it. Times must not go back. The caller closes it. */
    async at(time: number): Promise<VideoFrame | null> {
        if (!(time >= this.start && time < this.end)) return null
        const target = time * 1e6
        for (;;) {
            if (this.failure) throw this.failure
            // only the last frame that starts by then is kept
            while (this.ready.length > 1 && this.ready[1].timestamp <= target) this.ready.shift()!.close()
            if (this.flushed || this.ready.some(frame => frame.timestamp > target)) break
            if (this.next < this.samples.length) {
                await this.feed()
            } else {
                await this.decoder.flush()
                this.flushed = true
            }
        }
        const frame = this.ready[0]
        if (!frame || frame.timestamp > target) return null
        const copy = frame.clone()
        this.handed.push(copy)
        if (this.handed.length > 2) this.handed.shift()!.close()
        return copy
    }

    private async feed() {
        const sample = this.samples[this.next++]
        const data = await this.source.bytes(sample.offset, sample.size)
        if (data.length < sample.size) throw new Error("The music video file is damaged or not a video")
        this.decoder.decode(new EncodedVideoChunk({
            type: sample.key ? "key" : "delta",
            timestamp: Math.round(sample.time * 1e6),
            duration: Math.round(sample.duration * 1e6),
            data,
        }))
        if (this.decoder.decodeQueueSize > 2) {
            await new Promise<void>(resolve => {
                const check = () => {
                    if (this.decoder.decodeQueueSize > 2 && this.decoder.state === "configured" && !this.failure) return
                    this.decoder.removeEventListener("dequeue", check)
                    clearInterval(timer)
                    resolve()
                }
                this.decoder.addEventListener("dequeue", check)
                const timer = setInterval(check, 4)
            })
        } else {
            await nextTask()
        }
    }

    close() {
        for (const frame of [...this.ready, ...this.handed]) frame.close()
        this.ready = []
        this.handed = []
        if (this.decoder.state !== "closed") this.decoder.close()
    }
}
