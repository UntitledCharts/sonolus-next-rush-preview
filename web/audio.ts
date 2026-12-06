import type { EngineClip } from "./engine.js"
import type { AudioEvent } from "./types.js"

interface SoundClip {
    name: string
    buffer: AudioBuffer
}

// hidden tabs get no frames and timers as slow as once a second, so sounds are scheduled ahead from a timer
const scheduleAhead = 2
const schedulePeriod = 250

let context: AudioContext | undefined
function audioContext() {
    const Audio = globalThis.AudioContext ?? (globalThis as typeof globalThis & {
        webkitAudioContext?: typeof AudioContext
    }).webkitAudioContext
    if (!Audio) throw new Error("This browser does not support Web Audio")
    context ??= new Audio()
    return context
}

let sessionHolders = 0
// ios mutes web audio in silent mode unless the session is playback (safari 17+)
function setAudioSession(type: "auto" | "playback") {
    const session = (navigator as Navigator & { audioSession?: { type: string } }).audioSession
    if (session) session.type = type
}

export function decodeAudio(bytes: Uint8Array) {
    return audioContext().decodeAudioData(bytes.slice().buffer)
}

export async function loadAudio(music: AudioBuffer | null, clips: EngineClip[]) {
    if (!music && !clips.length) return null
    const sounds = await Promise.all(clips.map(async ({ name, bytes }) => ({ name, buffer: await decodeAudio(bytes) })))
    return new Sound(audioContext(), music, sounds)
}

export class Sound {
    readonly gain: GainNode
    readonly bgmGain: GainNode
    readonly sfxGain: GainNode
    private readonly playing = new Set<AudioBufferSourceNode>()
    private readonly loops = new Map<number, AudioBufferSourceNode>()
    private readonly counter = new Map<number, number>()
    private events: AudioEvent[] = []
    private index = 0
    private active = false
    private startTime = 0
    private anchor = 0
    private holdsSession = false
    private timer?: ReturnType<typeof setInterval>

    constructor(
        private readonly context: AudioContext,
        private readonly music: AudioBuffer | null,
        readonly clips: SoundClip[],
    ) {
        this.gain = context.createGain()
        this.bgmGain = context.createGain()
        this.sfxGain = context.createGain()
        this.bgmGain.connect(this.gain)
        this.sfxGain.connect(this.gain)
        this.gain.connect(context.destination)
    }
    get end() {
        return this.music?.duration
    }
    get musicBuffer() {
        return this.music
    }
    get time() {
        return this.startTime + this.context.currentTime - this.anchor
    }
    async ready() {
        if (!this.holdsSession) {
            this.holdsSession = true
            if (sessionHolders++ === 0) setAudioSession("playback")
        }
        await this.context.resume()
    }
    release() {
        if (!this.holdsSession) return
        this.holdsSession = false
        if (--sessionHolders === 0) setAudioSession("auto")
    }
    private source(buffer: AudioBuffer | undefined, when: number, at: number, loop = false, rate = 1, output = this.sfxGain) {
        if (!buffer || at >= buffer.duration) return null
        const source = this.context.createBufferSource()
        source.buffer = buffer
        source.loop = loop
        source.playbackRate.value = rate
        source.connect(output)
        this.playing.add(source)
        source.onended = () => {
            this.playing.delete(source)
            source.disconnect()
        }
        source.start(when, at)
        return source
    }
    // the music runs at the level speed from bgmOffset, everything else in real time
    start(time: number, bgmOffset: number, speed: number) {
        this.stop()
        this.startTime = time
        this.anchor = this.context.currentTime
        this.active = true
        this.counter.clear()
        const offset = time * speed + bgmOffset
        if (this.music) {
            this.source(this.music, this.anchor + Math.max(0, -offset) / speed, Math.max(0, offset), false, speed, this.bgmGain)
        }
        const currentLoops = new Map<number, AudioEvent>()
        this.index = 0
        while (this.index < this.events.length && this.events[this.index].time < time) {
            const event = this.events[this.index++]
            if (event.op === "loop") currentLoops.set(event.handle, event)
            if (event.op === "stop") currentLoops.delete(event.handle)
        }
        for (const event of currentLoops.values()) this.schedule(event)
        this.update()
        this.timer = setInterval(() => this.update(), schedulePeriod)
    }
    setEvents(events: AudioEvent[]) {
        this.events = [...events].sort((a, b) => a.time - b.time)
    }
    private schedule(event: AudioEvent) {
        const { handle, time, clip, op, distance } = event
        const when = this.anchor + time - this.startTime
        const now = this.context.currentTime
        switch (op) {
            case "stop": {
                this.loops.get(handle)?.stop(Math.max(now, when))
                this.loops.delete(handle)
                break
            }
            case "loop": {
                const buffer = this.clips[clip]?.buffer
                if (buffer) {
                    const offset = Math.max(0, now - when) % buffer.duration
                    const source = this.source(buffer, Math.max(now, when), offset, true)
                    if (source) this.loops.set(handle, source)
                }
                break
            }
            case "play": {
                const last = this.counter.get(clip) ?? -Infinity
                if (time - last >= distance) {
                    this.counter.set(clip, time)
                    this.source(this.clips[clip]?.buffer, Math.max(now, when), Math.max(0, now - when))
                }
                break
            }
        }
    }
    update(events: AudioEvent[] = []) {
        if (!this.active) return
        const until = this.time + scheduleAhead
        while (this.index < this.events.length && this.events[this.index].time <= until) {
            this.schedule(this.events[this.index++])
        }
        for (const event of events) this.schedule(event)
    }
    stop() {
        clearInterval(this.timer)
        this.active = false
        for (const source of this.playing) source.stop()
        this.playing.clear()
        this.loops.clear()
    }
    dispose() {
        this.stop()
        this.release()
        this.bgmGain.disconnect()
        this.sfxGain.disconnect()
        this.gain.disconnect()
    }
}
