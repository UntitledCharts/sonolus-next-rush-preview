import { atlases, read, vm } from "./assets.js"
import type { Bridge } from "./assets.js"
import { loadAudio } from "./audio.js"
import type { Sound } from "./audio.js"
import { Graphics } from "./graphics.js"
import type { EngineMetadata, EngineOptions, MountOptions, PreviewSource } from "./types.js"

export type { Binary, MountOptions, PreviewSource, ResourceSource, WatchDraw, WatchFrame } from "./types.js"

const defaultWasm = new URL("./sonolus_next_rush_preview.wasm", import.meta.url)

export class WatchPreview extends EventTarget {
    static async create(canvas: HTMLCanvasElement, source: PreviewSource) {
        const bridge = await vm(source.wasm ?? defaultWasm)
        const [watch, level, configuration, rom, [skin, particle, background], audio] = await Promise.all([
            read(source.watch), read(source.level), read(source.configuration), read(source.rom),
            atlases(bridge, source.skin, source.particle, source.background),
            loadAudio(bridge, source.effect, source.bgm),
        ])
        const options: EngineOptions = {
            ...source.runtime,
            skin: skin?.data.sprites.map(sprite => sprite.name) ?? [],
            particle: particle?.data.effects.map(effect => effect.name) ?? [],
            effect: audio?.clips.map(clip => clip.name) ?? [],
        }
        const player = new WatchPreview(canvas, bridge, options, audio)
        try {
            player.measure()
            const metadata = bridge.load(watch, level, configuration, rom, { ...options, aspect: player.aspect }, particle?.bytes)
            player.graphics = new Graphics(canvas, skin, particle, background)
            player.configure(metadata)
            player.render(true)
            player.observer = new ResizeObserver(() => {
                try {
                    player.resize()
                } catch (error) {
                    reportError(player, error)
                }
            })
            player.observer.observe(canvas)
            return player
        } catch (error) {
            player.dispose()
            throw error
        } finally {
            skin?.image.close()
            particle?.image.close()
            background?.close()
        }
    }
    private graphics?: Graphics
    private observer?: ResizeObserver
    private position = 0
    private since = 0
    private playing = false
    private disposed = false
    private request = 0
    private transition = 0
    private aspect = 1
    private bgmOffset = 0
    private durationSeconds = 0

    private constructor(
        readonly canvas: HTMLCanvasElement,
        private bridge: Bridge | null,
        private readonly options: EngineOptions,
        private readonly audio: Sound | null,
    ) {
        super()
    }
    get duration() {
        return this.durationSeconds
    }
    get currentTime() {
        return this.position
    }
    get paused() {
        return !this.playing
    }
    get muted() {
        return this.audio?.gain.gain.value === 0
    }
    set muted(value: boolean) {
        if (this.audio) this.audio.gain.gain.value = value ? 0 : 1
    }
    private configure(metadata: EngineMetadata) {
        this.bgmOffset = metadata.bgmOffset
        const audioEnd = this.audio?.end
        const duration = this.options.duration
        const audioDuration = audioEnd === undefined ? 0 : audioEnd - this.bgmOffset
        this.durationSeconds = duration !== undefined && Number.isFinite(duration) && duration > 0
            ? duration : (audioDuration > 0 ? audioDuration : metadata.duration)
        this.audio?.setEvents(metadata.audio)
    }
    private measure() {
        const pixel = window.devicePixelRatio || 1
        const gl = this.graphics?.gl
        const max = gl?.getParameter(gl.MAX_RENDERBUFFER_SIZE) ?? 4096
        const width = Math.max(1, Math.min(max, Math.round(this.canvas.clientWidth * pixel)))
        const height = Math.max(1, Math.min(max, Math.round(this.canvas.clientHeight * pixel)))
        const changed = this.canvas.width !== width || this.canvas.height !== height
        if (changed) {
            this.canvas.width = width
            this.canvas.height = height
        }
        this.aspect = width / height
        return changed
    }
    private resize() {
        if (!this.bridge) return
        const old = this.aspect
        if (!this.measure()) return
        if (old !== this.aspect) {
            this.configure(this.bridge.resize(this.aspect))
            if (this.playing) this.audio?.start(this.position, this.bgmOffset)
        }
        this.render(old !== this.aspect)
    }
    private render(seek: boolean) {
        if (!this.bridge || !this.graphics) return
        const frame = this.bridge.frame(this.position, seek)
        this.graphics.frame(frame, this.canvas.width, this.canvas.height)
        this.audio?.update(frame.audio)
        this.dispatchEvent(new CustomEvent("frame", { detail: frame }))
    }
    private rebase() {
        this.since = performance.now() - this.position * 1000
        this.audio?.start(this.position, this.bgmOffset)
    }
    async play() {
        if (this.disposed || this.playing) return
        const transition = ++this.transition
        await this.audio?.ready()
        if (this.disposed || transition !== this.transition) return
        if (this.position >= this.duration) this.seek(0)
        this.playing = true
        this.rebase()
        this.dispatchEvent(new Event("play"))
        this.request = requestAnimationFrame(this.tick)
    }
    private tick = (now: number) => {
        if (!this.playing || this.disposed) return
        try {
            const time = this.audio?.time ?? (now - this.since) / 1000
            this.position = Math.min(this.duration, Math.max(this.position, time))
            this.render(false)
            this.dispatchEvent(new Event("timeupdate"))
            if (this.position >= this.duration) {
                this.pause()
                this.dispatchEvent(new Event("ended"))
            } else {
                this.request = requestAnimationFrame(this.tick)
            }
        } catch (error) {
            reportError(this, error)
        }
    }
    pause() {
        this.transition++
        if (!this.playing) return
        this.playing = false
        cancelAnimationFrame(this.request)
        this.audio?.stop()
        this.dispatchEvent(new Event("pause"))
    }
    seek(seconds: number) {
        if (this.disposed) return
        if (!Number.isFinite(seconds)) throw new TypeError("Seek time must be finite")
        this.position = Math.min(this.duration, Math.max(0, seconds))
        if (this.playing) this.rebase()
        this.render(true)
        this.dispatchEvent(new Event("timeupdate"))
        this.dispatchEvent(new Event("seeked"))
    }
    dispose() {
        if (this.disposed) return
        this.pause()
        this.disposed = true
        this.observer?.disconnect()
        this.audio?.dispose()
        this.graphics?.dispose()
        this.bridge = null
        this.dispatchEvent(new Event("dispose"))
    }
}

function reportError(player: WatchPreview, error: unknown) {
    player.pause()
    player.dispatchEvent(new CustomEvent("error", { detail: error }))
}

export async function mountWatchPreview(container: HTMLElement, source: PreviewSource, { controls = true }: MountOptions = {}) {
    const host = document.createElement("div")
    host.className = "sonolus-next-rush-preview"
    host.style.cssText = "width:100%;height:100%;min-width:0;min-height:0"
    const shadow = host.attachShadow({ mode: "open" })
    const style = document.createElement("style")
    style.textContent = `
        :host { display:block; color:#e8eaf0; color-scheme:dark; font:12px system-ui,sans-serif }
        .player { height:100%; display:grid; grid-template-rows:minmax(0,1fr) auto; background:#12141b; overflow:hidden }
        canvas { width:100%; height:100%; display:block; min-width:0; min-height:0 }
        .controls { display:flex; align-items:center; gap:8px; min-width:0; padding:6px 8px }
        button { background:#252a37; color:inherit; font:inherit; border:1px solid #525c72; border-radius:4px; padding:5px 8px }
        input { flex:1; min-width:0; margin:0; accent-color:#93abff }
        output { white-space:nowrap; font-variant-numeric:tabular-nums }
        @container (max-width:230px) { output { display:none } }
    `
    host.style.containerType = "inline-size"
    const view = document.createElement("div")
    view.className = "player"
    view.setAttribute("part", "player")
    const canvas = document.createElement("canvas")
    canvas.setAttribute("aria-label", "Chart autoplay preview")
    canvas.setAttribute("part", "canvas")
    const playback = controls ? createControls() : undefined
    view.append(canvas)
    if (playback) view.append(playback.element)
    shadow.append(style, view)
    container.append(host)

    let player: WatchPreview
    try {
        player = await WatchPreview.create(canvas, source)
    } catch (error) {
        host.remove()
        throw error
    }
    player.addEventListener("dispose", () => host.remove(), { once: true })
    playback?.connect(player)
    return player
}

function createControls() {
    const controls = document.createElement("div")
    controls.className = "controls"
    controls.setAttribute("part", "controls")
    const button = document.createElement("button")
    button.type = "button"
    button.textContent = "Play"
    button.disabled = true
    button.setAttribute("part", "play-toggle")
    const timeline = document.createElement("input")
    timeline.type = "range"
    timeline.min = "0"
    timeline.value = "0"
    timeline.step = "0.01"
    timeline.disabled = true
    timeline.setAttribute("aria-label", "Playback position")
    timeline.setAttribute("part", "timeline")
    const display = document.createElement("output")
    display.setAttribute("part", "time-display")
    controls.append(button, timeline, display)
    return { element: controls, connect }

    function connect(player: WatchPreview) {
        const time = (value: number) => {
            const seconds = Math.floor(value)
            return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`
        }
        const update = () => {
            timeline.max = String(player.duration)
            timeline.value = String(player.currentTime)
            display.value = `${time(player.currentTime)} / ${time(player.duration)}`
            timeline.setAttribute("aria-valuetext", display.value)
        }
        const toggle = () => { button.textContent = player.paused ? "Play" : "Pause" }
        button.addEventListener("click", () => {
            if (player.paused) player.play().catch(error => reportError(player, error))
            else player.pause()
        })
        timeline.addEventListener("input", () => player.seek(timeline.valueAsNumber))
        player.addEventListener("play", toggle)
        player.addEventListener("pause", toggle)
        player.addEventListener("timeupdate", update)
        update()
        button.disabled = false
        timeline.disabled = false
    }
}
