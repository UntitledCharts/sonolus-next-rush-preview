import { bitmap, compile, read } from "./assets.js"
import { decodeAudio, loadAudio } from "./audio.js"
import type { Sound } from "./audio.js"
import { inlineEngine, workerEngine } from "./engine.js"
import type { Engine } from "./engine.js"
import { Graphics } from "./graphics.js"
import { createSettings } from "./settings.js"
import type { CreateOptions, EngineConfiguration, EngineMetadata, MountOptions, PreviewSource, ResourceSource, WatchFrame } from "./types.js"

export type { Binary, CreateOptions, EngineOption, MountOptions, PreviewSource, ResourceSource, WatchDraw, WatchFrame } from "./types.js"

const defaultWasm = new URL("./sonolus_next_rush_preview.wasm", import.meta.url)

function image(source?: ResourceSource) {
    return source === undefined ? null : bitmap(source)
}

export class WatchPreview extends EventTarget {
    static async create(canvas: HTMLCanvasElement, source: PreviewSource, { worker, onProgress }: CreateOptions = {}) {
        const instance = worker === false || typeof Worker === "undefined"
            ? null : worker ?? new Worker(new URL("./worker.js", import.meta.url), { type: "module" })
        const engine = instance ? workerEngine(instance) : inlineEngine()
        const fixed = source.runtime?.duration
        const player = new WatchPreview(canvas, engine, fixed !== undefined && Number.isFinite(fixed) && fixed > 0)
        const images = [image(source.skin?.texture), image(source.particle?.texture), image(source.background)] as const
        let loading = true
        try {
            player.measure()
            player.aspect = canvas.width / canvas.height
            const engineReady = Promise.all([
                compile(source.wasm ?? defaultWasm),
                read(source.watch), read(source.level, instance !== null), read(source.configuration), read(source.rom),
                source.skin ? read(source.skin.data) : null,
                source.particle ? read(source.particle.data) : null,
                source.effect ? read(source.effect.data) : null,
                source.effect ? read(source.effect.audio) : null,
            ]).then(([wasm, watch, level, configuration, rom, skin, particle, effectData, effectAudio]) => {
                if (player.disposed) throw new Error("The preview was disposed")
                return engine.load({
                    wasm, watch, level, configuration, rom, skin, particle,
                    effect: effectData && effectAudio ? { data: effectData, audio: effectAudio } : null,
                    runtime: source.runtime,
                    aspect: player.aspect,
                }, value => { if (loading) onProgress?.(Math.min(0.99, value)) })
            })
            const [loaded, [skin, particle, background], music] = await Promise.all([
                engineReady,
                Promise.all(images),
                source.bgm ? read(source.bgm).then(decodeAudio) : null,
            ])
            player.audio = await loadAudio(music, loaded.clips)
            player.graphics = new Graphics(canvas,
                loaded.skin && skin ? { data: loaded.skin, image: skin } : null,
                loaded.particle && particle ? { data: loaded.particle, image: particle } : null,
                background,
            )
            player.engineConfiguration = loaded.configuration
            player.optionValues = Object.fromEntries(player.engineOptions.map(option => [
                option.name, source.runtime?.options?.[option.name] ?? option.def,
            ]))
            player.configure(loaded.metadata)
            await player.draw(true)
            loading = false
            onProgress?.(1)
            player.observer = new ResizeObserver(() => player.resize())
            player.observer.observe(canvas)
            return player
        } catch (error) {
            player.dispose()
            throw error
        } finally {
            loading = false
            for (const pending of images) void pending?.then(image => image.close(), () => {})
        }
    }
    private engineConfiguration: EngineConfiguration = {}
    private optionValues: Record<string, number> = {}
    private updatingOptions = false
    private graphics?: Graphics
    private audio: Sound | null = null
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
    private drawing = false
    private wanted = false
    private wantedSeek = false
    private seekWaiters: Array<() => void> = []
    private lastFrame: WatchFrame | null = null

    private constructor(
        readonly canvas: HTMLCanvasElement,
        private engine: Engine | null,
        private readonly fixedDuration: boolean,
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
    get engineOptions(): Readonly<NonNullable<EngineConfiguration["options"]>> {
        return this.engineConfiguration.options ?? []
    }
    get optionCategories(): Readonly<NonNullable<EngineConfiguration["optionCategories"]>> {
        return this.engineConfiguration.optionCategories ?? []
    }
    getOptions(): Record<string, number> {
        return { ...this.optionValues }
    }
    async setOptions(options: Record<string, number>): Promise<void> {
        if (!this.engine) throw new Error("The preview was disposed")
        if (this.updatingOptions) throw new Error("Engine settings are being applied")
        const changes = Object.entries(options).filter(([name, value]) => {
            if (!Object.hasOwn(this.optionValues, name)) throw new Error(`Unknown engine option: ${name}`)
            if (!Number.isFinite(value)) throw new Error(`Invalid value for engine option: ${name}`)
            return this.optionValues[name] !== value
        })
        if (!changes.length) return
        this.updatingOptions = true
        const wasPlaying = this.playing
        this.pause()
        const transition = this.transition
        try {
            const metadata = await this.engine.setOptions(Object.fromEntries(changes))
            if (this.disposed) return
            this.optionValues = { ...this.optionValues, ...Object.fromEntries(changes) }
            this.configure(metadata)
            await this.seek(this.position)
            this.dispatchEvent(new Event("optionschange"))
        } finally {
            this.updatingOptions = false
            if (wasPlaying && this.transition === transition) void this.play().catch(error => reportError(this, error))
        }
    }
    private configure(metadata: EngineMetadata) {
        this.bgmOffset = metadata.bgmOffset
        const music = this.audio?.end === undefined ? 0 : this.audio.end - metadata.bgmOffset
        this.durationSeconds = this.fixedDuration ? metadata.duration : Math.max(metadata.duration, music)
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
        return changed
    }
    private resize() {
        if (!this.measure() || !this.graphics || !this.lastFrame) return
        try {
            this.graphics.frame(this.lastFrame, this.canvas.width, this.canvas.height, this.aspect)
        } catch (error) {
            reportError(this, error)
        }
    }
    private render(seek: boolean) {
        this.wanted = true
        this.wantedSeek ||= seek
        if (!this.drawing) void this.draw(false).catch(error => reportError(this, error))
    }
    private async draw(seek: boolean) {
        this.wanted = true
        this.wantedSeek ||= seek
        if (this.drawing) return
        this.drawing = true
        try {
            while (this.wanted && this.engine && this.graphics && !this.disposed) {
                const seeking = this.wantedSeek
                const waiters = seeking ? this.seekWaiters.splice(0) : []
                this.wanted = false
                this.wantedSeek = false
                try {
                    const frame = await this.engine.frame(this.position, seeking)
                    if (this.disposed || !this.graphics) return
                    this.lastFrame = frame
                    this.graphics.frame(frame, this.canvas.width, this.canvas.height, this.aspect)
                    this.audio?.update(frame.audio)
                    this.dispatchEvent(new CustomEvent("frame", { detail: frame }))
                    if (seeking) this.dispatchEvent(new Event("seeked"))
                } finally {
                    for (const resolve of waiters) resolve()
                }
            }
        } finally {
            this.drawing = false
        }
    }
    private rebase() {
        this.since = performance.now() - this.position * 1000
        this.audio?.start(this.position, this.bgmOffset)
    }
    async play() {
        if (this.disposed || this.playing || this.updatingOptions) return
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
        this.audio?.release()
        if (!this.playing) return
        this.playing = false
        cancelAnimationFrame(this.request)
        this.audio?.stop()
        this.dispatchEvent(new Event("pause"))
    }
    seek(seconds: number) {
        if (this.disposed) return Promise.resolve()
        if (!Number.isFinite(seconds)) throw new TypeError("Seek time must be finite")
        this.position = Math.min(this.duration, Math.max(0, seconds))
        if (this.playing) this.rebase()
        this.dispatchEvent(new Event("timeupdate"))
        const seeked = new Promise<void>(resolve => this.seekWaiters.push(resolve))
        this.render(true)
        return seeked
    }
    dispose() {
        if (this.disposed) return
        this.pause()
        this.disposed = true
        this.observer?.disconnect()
        this.audio?.dispose()
        this.graphics?.dispose()
        this.engine?.dispose()
        this.engine = null
        this.lastFrame = null
        for (const resolve of this.seekWaiters.splice(0)) resolve()
        this.dispatchEvent(new Event("dispose"))
    }
}

function reportError(player: WatchPreview, error: unknown) {
    player.pause()
    player.dispatchEvent(new CustomEvent("error", { detail: error }))
}

export async function mountWatchPreview(container: HTMLElement, source: PreviewSource, { controls = true, settings = true, ...options }: MountOptions = {}) {
    const host = document.createElement("div")
    host.className = "sonolus-next-rush-preview"
    host.style.cssText = "width:100%;height:100%;min-width:0;min-height:0"
    const shadow = host.attachShadow({ mode: "open" })
    const style = document.createElement("style")
    style.textContent = `
        :host { display:block; color:#e8eaf0; color-scheme:dark; font:12px system-ui,sans-serif }
        .player { position:relative; height:100%; display:grid; grid-template-rows:minmax(0,1fr) auto; background:#12141b; overflow:hidden }
        canvas { width:100%; height:100%; display:block; min-width:0; min-height:0 }
        .controls { display:flex; align-items:center; gap:8px; min-width:0; padding:6px 8px }
        button { background:#252a37; color:inherit; font:inherit; border:1px solid #525c72; border-radius:4px; padding:5px 8px }
        .controls > input { flex:1; min-width:0; margin:0; accent-color:#93abff }
        output { white-space:nowrap; font-variant-numeric:tabular-nums }
        .settings summary { cursor:pointer; padding:5px 8px; border:1px solid #525c72; border-radius:4px }
        .settings-panel { position:absolute; inset:auto 6px 44px auto; width:min(340px, calc(100% - 12px)); max-height:calc(100% - 50px); box-sizing:border-box; overflow:auto; padding:10px; background:#171a22; border:1px solid #525c72; border-radius:6px }
        .settings-panel fieldset { min-width:0; margin:0 0 8px; border:1px solid #525c72; border-radius:4px }
        .settings-panel label { display:flex; align-items:center; justify-content:space-between; gap:6px; padding:3px 0 }
        .settings-panel input[type=range], .settings-panel select { width:40%; min-width:0; accent-color:#93abff }
        .settings-panel [role=alert] { color:#ffb4b4 }
        @container (max-width:230px) { .controls > output { display:none } }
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
        player = await WatchPreview.create(canvas, source, options)
    } catch (error) {
        host.remove()
        throw error
    }
    player.addEventListener("dispose", () => host.remove(), { once: true })
    playback?.connect(player)
    if (playback && settings) {
        const panel = createSettings(player)
        if (panel) playback.element.append(panel)
    }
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
