import { read } from "./assets.js"

let context
function audioContext() {
    context ??= new AudioContext()
    return context
}

export async function loadAudio(vm, effect, bgm) {
    if (!effect && !bgm) return null
    const ctx = audioContext()
    const decode = bytes => ctx.decodeAudioData(bytes.slice().buffer)
    const [music, definition, archive] = await Promise.all([
        bgm ? read(bgm).then(decode) : null,
        effect ? read(effect.data).then(vm.json) : null,
        effect ? read(effect.audio) : null,
    ])
    const clips = await Promise.all((definition?.clips ?? []).map(async ({ name, filename }) => ({
        name, buffer: await decode(vm.clip(archive, filename)),
    })))
    return new Sound(ctx, music, clips)
}

class Sound {
    constructor(context, music, clips) {
        this.context = context
        this.music = music
        this.clips = clips
        this.gain = context.createGain()
        this.gain.connect(context.destination)
        this.playing = new Set()
        this.loops = new Map()
        this.events = []
        this.index = 0
        this.active = false
        this.counter = new Map()
    }
    get end() {
        return this.music?.duration
    }
    get time() {
        return this.startTime + this.context.currentTime - this.anchor
    }
    async ready() {
        await this.context.resume()
    }
    source(buffer, when, at, loop = false) {
        if (!buffer || at >= buffer.duration) return null
        const source = this.context.createBufferSource()
        source.buffer = buffer
        source.loop = loop
        source.connect(this.gain)
        this.playing.add(source)
        source.onended = () => {
            this.playing.delete(source)
            source.disconnect()
        }
        source.start(when, at)
        return source
    }
    start(time, bgmOffset) {
        this.stop()
        this.startTime = time
        this.anchor = this.context.currentTime
        this.active = true
        this.counter.clear()
        const offset = time + bgmOffset
        if (this.music) this.source(this.music, this.anchor + Math.max(0, -offset), Math.max(0, offset))
        const currentLoops = new Map()
        this.index = 0
        while (this.index < this.events.length && this.events[this.index].time < time) {
            const event = this.events[this.index++]
            if (event.op === "loop") currentLoops.set(event.handle, event)
            if (event.op === "stop") currentLoops.delete(event.handle)
        }
        for (const event of currentLoops.values()) this.schedule(event)
        this.update()
    }
    setEvents(events) {
        this.events = [...events].sort((a, b) => a.time - b.time)
    }
    schedule(event) {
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
    update(events = []) {
        if (!this.active) return
        const until = this.time + 0.15
        while (this.index < this.events.length && this.events[this.index].time <= until) {
            this.schedule(this.events[this.index++])
        }
        for (const event of events) this.schedule(event)
    }
    stop() {
        this.active = false
        for (const source of this.playing) source.stop()
        this.playing.clear()
        this.loops.clear()
    }
    dispose() {
        this.stop()
        this.gain.disconnect()
    }
}
