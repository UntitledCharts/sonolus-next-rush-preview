import { context2d, createCanvas, fitViewport } from "./canvas.js"
import type { FfmpegSource } from "./ffmpeg.js"
import type { Stamp } from "./graphics.js"
import { Mp4Muxer } from "./mp4.js"
import type { AudioEvent } from "./types.js"

export interface ExportVideoOptions {
    /** Output height in pixels, from 480 to 2160. The width follows 16:9. Defaults to 1080. */
    height?: number
    /** Frames per second, 30 or 60. Defaults to 60. */
    fps?: number
    /** Video bit rate in bits per second. Defaults to a rate that suits the size and frame rate. */
    bitrate?: number
    /** Leave out the sound track. */
    audio?: boolean
    /**
     * Where ffmpeg.wasm loads from in browsers whose WebCodecs cannot encode audio, such as Safari before 26.
     * It loads only then, once an export starts. Defaults to `@ffmpeg/core` 0.12.10 on jsDelivr; false
     * exports those videos without sound.
     */
    ffmpeg?: FfmpegSource | false
    /**
     * Up to two lines of your own under the watermark, in its style. Line breaks become spaces, and text wider than
     * half the video is cut short with "...".
     */
    watermarkLines?: readonly string[]
    signal?: AbortSignal
    onProgress?: (value: number) => void
}

export interface ExportedVideo {
    blob: Blob
    width: number
    height: number
    fps: number
    codec: string
    /** False when the video has no sound track. */
    audio: boolean
}

export const exportHeights = [480, 720, 1080, 1440, 2160] as const

export function exportSupported() {
    return typeof VideoEncoder === "function" && typeof VideoFrame === "function"
}

export function exportSize(height: number) {
    if (!Number.isFinite(height) || height < 480 || height > 2160) throw new RangeError("Export height must be from 480 to 2160 pixels")
    const h = Math.round(height / 2) * 2
    return { width: Math.round(h * 16 / 9 / 2) * 2, height: h }
}

function defaultBitrate(width: number, height: number, fps: number) {
    // about 0.065 bits per pixel at 60 fps, which keeps fast notes sharp in H.264
    return Math.round(width * height * fps * (fps > 30 ? 0.065 : 0.1) / 1000) * 1000
}

// lowest H.264 level that holds the frame size and rate
function avcLevel(width: number, height: number, fps: number) {
    const blocks = Math.ceil(width / 16) * Math.ceil(height / 16)
    const levels: [number, number, number][] = [
        [0x1f, 3600, 108000], [0x20, 5120, 216000], [0x28, 8192, 245760], [0x2a, 8704, 522240],
        [0x32, 22080, 589824], [0x33, 36864, 983040], [0x34, 36864, 2073600], [0x3c, 139264, 4177920],
    ]
    const level = levels.find(([, size, rate]) => blocks <= size && blocks * fps <= rate) ?? levels.at(-1)!
    return level[0].toString(16).padStart(2, "0").toUpperCase()
}

export async function chooseVideoConfig(width: number, height: number, fps: number, bitrate?: number): Promise<VideoEncoderConfig> {
    const level = avcLevel(width, height, fps)
    const codecs = [`avc1.6400${level}`, `avc1.4D00${level}`, `avc1.4200${level}`, "hvc1.1.6.L153.B0", "vp09.00.51.08", "av01.0.12M.08"]
    const base = { width, height, framerate: fps, bitrate: bitrate ?? defaultBitrate(width, height, fps), bitrateMode: "variable" as const }
    for (const codec of codecs) {
        // phones encode far faster in hardware; fall back to any encoder the browser has
        for (const hardwareAcceleration of ["prefer-hardware", "no-preference"] as const) {
            const config: VideoEncoderConfig = { ...base, codec, hardwareAcceleration, latencyMode: "quality" }
            if (codec.startsWith("avc")) config.avc = { format: "avc" }
            try {
                const support = await VideoEncoder.isConfigSupported(config)
                if (support.supported) return support.config ?? config
            } catch {
                // an unknown codec string can throw instead of reporting no support
            }
        }
    }
    throw new Error(`This browser cannot encode ${width}×${height} video at ${fps} fps`)
}

export async function chooseAudioConfig(sampleRate: number, channels: number): Promise<AudioEncoderConfig | null> {
    if (typeof AudioEncoder !== "function" || typeof AudioData !== "function") return null
    for (const codec of ["mp4a.40.2", "opus"]) {
        const config: AudioEncoderConfig = { codec, sampleRate, numberOfChannels: channels, bitrate: 192000 }
        try {
            const support = await AudioEncoder.isConfigSupported(config)
            if (support.supported) return support.config ?? config
        } catch {
            // try the next codec
        }
    }
    return null
}

export interface AudioMix {
    music: AudioBuffer | null
    clips: (AudioBuffer | undefined)[]
    events: AudioEvent[]
    bgmOffset: number
    speed: number
    bgmVolume: number
    sfxVolume: number
}

interface PlannedSound {
    buffer: AudioBuffer
    start: number
    end: number
    loop: boolean
}

// The sounds the player would schedule, as the live player decides them in audio.ts.
function planSounds(mix: AudioMix, end: number) {
    const events = mix.events.map((event, order) => ({ event, order }))
        .sort((a, b) => a.event.time - b.event.time || a.order - b.order)
    const sounds: PlannedSound[] = []
    const last = new Map<number, number>()
    const loops = new Map<number, PlannedSound>()
    for (const { event } of events) {
        const buffer = mix.clips[event.clip]
        if (event.op === "play") {
            if (!buffer || event.time - (last.get(event.clip) ?? -Infinity) < event.distance) continue
            last.set(event.clip, event.time)
            sounds.push({ buffer, start: event.time, end: event.time + buffer.duration, loop: false })
        } else if (event.op === "loop") {
            if (!buffer) continue
            const sound = { buffer, start: event.time, end, loop: true }
            loops.set(event.handle, sound)
            sounds.push(sound)
        } else {
            const sound = loops.get(event.handle)
            if (sound) sound.end = Math.max(sound.start, event.time)
            loops.delete(event.handle)
        }
    }
    return sounds.sort((a, b) => a.start - b.start)
}

const SEGMENT = 10

/**
 * Mixes the sound track from `start` to `end` in level time in short offline renders, passing each to `write` as
 * planar samples with its first sample's place in the track.
 */
async function mixAudio(mix: AudioMix, start: number, end: number, sampleRate: number, channels: number,
    signal: AbortSignal | undefined, progress: (value: number) => void,
    write: (data: Float32Array<ArrayBuffer>, frames: number, offset: number) => Promise<void> | void) {
    const Offline = globalThis.OfflineAudioContext ?? (globalThis as typeof globalThis & {
        webkitOfflineAudioContext?: typeof OfflineAudioContext
    }).webkitOfflineAudioContext
    if (!Offline) throw new Error("This browser cannot render audio offline")
    const sounds = planSounds(mix, end)
    let first = 0
    let offset = 0
    for (let from = start; from < end; from += SEGMENT) {
        signal?.throwIfAborted()
        const to = Math.min(end, from + SEGMENT)
        const frames = Math.max(1, Math.round((to - from) * sampleRate))
        const context = new Offline(channels, frames, sampleRate)
        const bgm = context.createGain()
        bgm.gain.value = mix.bgmVolume
        bgm.connect(context.destination)
        const sfx = context.createGain()
        sfx.gain.value = mix.sfxVolume
        sfx.connect(context.destination)
        if (mix.music) {
            // the music plays at the level speed from bgmOffset
            const position = from * mix.speed + mix.bgmOffset
            if (position < mix.music.duration) {
                const source = context.createBufferSource()
                source.buffer = mix.music
                source.playbackRate.value = mix.speed
                source.connect(bgm)
                source.start(Math.max(0, -position) / mix.speed, Math.max(0, position))
            }
        }
        while (first < sounds.length && sounds[first].end <= from && !sounds[first].loop) first++
        for (let i = first; i < sounds.length && sounds[i].start < to; i++) {
            const sound = sounds[i]
            if (sound.end <= from) continue
            const source = context.createBufferSource()
            source.buffer = sound.buffer
            source.loop = sound.loop
            source.connect(sfx)
            const at = sound.start - from
            const offset = at < 0 ? (sound.loop ? -at % sound.buffer.duration : -at) : 0
            source.start(Math.max(0, at), offset)
            if (sound.loop && sound.end < to) source.stop(sound.end - from)
        }
        const rendered = await context.startRendering()
        const data = new Float32Array(frames * channels)
        for (let channel = 0; channel < channels; channel++) {
            data.set(rendered.getChannelData(Math.min(channel, rendered.numberOfChannels - 1)).subarray(0, frames), channel * frames)
        }
        await write(data, frames, offset)
        offset += frames
        progress((to - start) / (end - start))
    }
}

function interleave(data: Float32Array, frames: number, channels: number) {
    const out = new Int16Array(frames * channels)
    for (let channel = 0; channel < channels; channel++) {
        const plane = data.subarray(channel * frames, (channel + 1) * frames)
        for (let i = 0; i < frames; i++) {
            const sample = Math.max(-1, Math.min(1, plane[i]))
            out[i * channels + channel] = sample < 0 ? sample * 0x8000 : sample * 0x7fff
        }
    }
    return out
}

async function loadAacEncoder(source: FfmpegSource | undefined) {
    const { AacEncoder, defaultFfmpeg } = await import("./ffmpeg.js")
    return new AacEncoder(source ?? defaultFfmpeg)
}

export interface FrameSource<F> {
    /** Computes the frame at `time` (level time), the first call with `first` set. Calls come in time order. */
    prepare(time: number, first: boolean): Promise<F>
    /** Has the renderer draw the watermark over every frame from now on, or no longer with null. */
    watermark(stamp: Stamp | null): void | Promise<void>
    /** Draws a prepared frame, watermark included, and returns its picture, read in the same task as the draw. */
    capture(frame: F, init: VideoFrameInit): VideoFrame
    start: number
    end: number
}

const watermarkText = "Rendered by UntitledCharts"

/**
 * The watermark, and the caller's lines under it, small in the video's bottom left corner, clear of the engine's UI.
 * Its opacity is part of the picture, so the renderer draws it over each frame as it is, on the GPU, instead of every
 * frame being copied once more to put it on.
 */
export function watermarkStamp(width: number, height: number, extra: readonly string[]): Stamp {
    const size = Math.max(10, Math.round(height / 45))
    const font = `600 ${size}px system-ui, -apple-system, "Segoe UI", Roboto, sans-serif`
    const measure = new OffscreenCanvas(1, 1).getContext("2d")
    if (!measure) throw new Error("This browser cannot draw video frames")
    measure.font = font
    const lines = [watermarkText, ...extra.flatMap(line => fitLine(measure, line, width / 2))]
    const measured = lines.map(line => measure.measureText(line))
    const ascent = Math.ceil(measured[0].actualBoundingBoxAscent)
    const descent = Math.ceil(measured[measured.length - 1].actualBoundingBoxDescent)
    const leading = Math.round(size * 1.3)
    // room for the outline around the text
    const pad = Math.ceil(size / 2)
    const labelWidth = Math.ceil(Math.max(...measured.map(line => line.width))) + pad * 2
    const labelHeight = ascent + leading * (lines.length - 1) + descent + pad * 2
    const label = new OffscreenCanvas(labelWidth, labelHeight)
    const text = label.getContext("2d")
    if (!text) throw new Error("This browser cannot draw video frames")
    text.font = font
    text.lineJoin = "round"
    // the fill covers the inner half of the stroke
    text.lineWidth = Math.max(2, size / 6)
    text.strokeStyle = "#fff"
    text.fillStyle = "#000"
    lines.forEach((line, i) => {
        text.strokeText(line, pad, pad + ascent + leading * i)
        text.fillText(line, pad, pad + ascent + leading * i)
    })
    const faded = createCanvas(labelWidth, labelHeight)
    const fade = context2d(faded)
    if (!fade) throw new Error("This browser cannot draw video frames")
    fade.globalAlpha = 0.6
    fade.drawImage(label, 0, 0)
    const margin = Math.round(height / 40)
    return { image: faded, left: margin - pad, top: height - margin - labelHeight + pad }
}

// one of the caller's lines on one line, no wider than `room`
function fitLine(context: OffscreenCanvasRenderingContext2D, value: string, room: number): string[] {
    const line = value.replace(/\s+/g, " ").trim()
    if (!line) return []
    if (context.measureText(line).width <= room) return [line]
    const characters = Array.from(line)
    const cut = (count: number) => characters.slice(0, count).join("").trimEnd() + "..."
    let low = 0, high = characters.length
    while (low < high) {
        const middle = (low + high + 1) >> 1
        if (context.measureText(cut(middle)).width <= room) low = middle
        else high = middle - 1
    }
    return [cut(low)]
}

function queueDrained(encoder: VideoEncoder, limit: number) {
    if (encoder.encodeQueueSize <= limit) return Promise.resolve()
    return new Promise<void>(resolve => {
        const check = () => {
            if (encoder.encodeQueueSize <= limit) {
                encoder.removeEventListener("dequeue", check)
                clearInterval(timer)
                resolve()
            }
        }
        encoder.addEventListener("dequeue", check)
        const timer = setInterval(check, 4)
    })
}

/** Renders and encodes every frame, then the sound track, into an MP4 file. */
export async function encodeVideo<F>(source: FrameSource<F>, audioMix: (() => AudioMix) | null, options: Required<Pick<ExportVideoOptions, "fps">>
    & ExportVideoOptions & { width: number; height: number; aspect: number }): Promise<ExportedVideo> {
    const { width, height, fps, signal, onProgress } = options
    const videoConfig = await chooseVideoConfig(width, height, fps, options.bitrate)
    const sampleRate = 48000, channels = 2
    const audioConfig = audioMix ? await chooseAudioConfig(sampleRate, channels) : null
    let failure: Error | null = null
    const fail = (error: Error) => { failure ??= error }
    const ffmpeg = options.ffmpeg
    // loads while the frames are encoded, and a failure to load stops the export early
    const fallback = audioMix && !audioConfig && ffmpeg !== false ? await loadAacEncoder(ffmpeg) : null
    fallback?.ready.catch((error: unknown) => fail(error instanceof Error ? error : new Error(String(error))))
    const muxer = new Mp4Muxer(
        { codec: videoConfig.codec, width, height, fps },
        audioConfig ? { codec: audioConfig.codec === "opus" ? "opus" : "mp4a", sampleRate, channels }
            : fallback ? { codec: "mp4a", sampleRate, channels } : undefined,
    )
    const video = new VideoEncoder({ output: (chunk, metadata) => muxer.addVideo(chunk, metadata), error: fail })
    video.configure(videoConfig)
    const audio = audioConfig ? new AudioEncoder({ output: (chunk, metadata) => muxer.addAudio(chunk, metadata), error: fail }) : null
    audio?.configure(audioConfig!)
    const viewport = fitViewport(width, height, options.aspect)
    const stamp = watermarkStamp(viewport.width, viewport.height, options.watermarkLines ?? [])
    stamp.left += viewport.left
    stamp.top += viewport.top
    await source.watermark(stamp)
    const total = Math.max(1, Math.ceil((source.end - source.start) * fps))
    const videoShare = fallback ? 0.85 : audio ? 0.92 : 1
    let next: Promise<F> | null = null
    try {
        const keyInterval = fps * 2
        // the runtime works out the next frame while this one is drawn and encoded
        next = source.prepare(source.start, true)
        for (let i = 0; i < total; i++) {
            signal?.throwIfAborted()
            if (failure) throw failure
            const prepared: F = await next!
            next = i + 1 < total ? source.prepare(source.start + (i + 1) / fps, false) : null
            const init = { timestamp: Math.round(i * 1e6 / fps), duration: Math.round(1e6 / fps) }
            const frame = source.capture(prepared, init)
            try {
                video.encode(frame, { keyFrame: i % keyInterval === 0 })
            } finally {
                frame.close()
            }
            await queueDrained(video, 3)
            onProgress?.((i + 1) / total * videoShare)
        }
        await video.flush()
        next = null
        // sounds that frames started while playing are only known once every frame has run
        const end = source.start + total / fps
        if (audio && audioMix) {
            await mixAudio(audioMix(), source.start, end, sampleRate, channels, signal,
                value => onProgress?.(videoShare + value * (1 - videoShare)), async (data, frames, offset) => {
                    audio.encode(new AudioData({
                        format: "f32-planar", sampleRate, numberOfChannels: channels, numberOfFrames: frames,
                        timestamp: Math.round(offset * 1e6 / sampleRate), data,
                    }))
                    while (audio.encodeQueueSize > 2) await new Promise(resolve => setTimeout(resolve, 5))
                })
            await audio.flush()
        } else if (fallback && audioMix) {
            const parts: Int16Array[] = []
            await mixAudio(audioMix(), source.start, end, sampleRate, channels, signal,
                value => onProgress?.(videoShare + value * 0.05), (data, frames) => { parts.push(interleave(data, frames, channels)) })
            const pcm = new Int16Array(parts.reduce((sum, part) => sum + part.length, 0))
            let at = 0
            for (const part of parts.splice(0)) {
                pcm.set(part, at)
                at += part.length
            }
            const seconds = at / channels / sampleRate
            muxer.addAudioFrames(await fallback.encode(pcm, sampleRate, channels, signal,
                time => onProgress?.(videoShare + 0.05 + Math.min(1, time / seconds) * (0.95 - videoShare))))
        }
        if (failure) throw failure
        onProgress?.(1)
        return { blob: muxer.finish(), width, height, fps, codec: videoConfig.codec, audio: Boolean(audio || fallback) }
    } finally {
        // a frame asked for before a cancel is not needed any more
        next?.catch(() => undefined)
        await Promise.resolve(source.watermark(null)).catch(() => undefined)
        if (video.state !== "closed") video.close()
        if (audio && audio.state !== "closed") audio.close()
        fallback?.close()
    }
}
