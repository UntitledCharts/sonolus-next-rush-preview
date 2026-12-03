import { bitmap, compile, read } from "./assets.js"
import { decodeAudio, loadAudio } from "./audio.js"
import type { Sound } from "./audio.js"
import { inlineEngine, workerEngine } from "./engine.js"
import type { Engine } from "./engine.js"
import { Graphics, graphicsContext } from "./graphics.js"
import { languageOf, observeLanguage, translator } from "./localization.js"
import type { Translate } from "./localization.js"
import { createSettings } from "./settings.js"
import { defaultTapIndicators, resolveTapIndicators } from "./touches.js"
import type { BackgroundSource, CreateOptions, EngineConfiguration, EngineMetadata, MountOptions, PreviewSource, ReplaySource, ResourceSource, TapIndicators, WatchFrame } from "./types.js"

export type { BackgroundSource, Binary, CreateOptions, EngineOption, MountOptions, PreviewSource, ReplaySource, ResourceSource, TapIndicators, TapIndicatorSkin, WatchDraw, WatchFrame, WatchTouch } from "./types.js"
export { defaultTapIndicators, tapIndicatorChoices } from "./touches.js"
export { translateEngineText } from "./localization.js"

const startTime = -2
const defaultWasm = new URL("./sonolus_next_rush_preview.wasm", import.meta.url)

function previewWorker(worker?: Worker | false) {
    if (worker === false || typeof Worker === "undefined") return null
    try {
        return worker ?? new Worker(new URL("./worker.js", import.meta.url), { type: "module" })
    } catch {
        return null
    }
}

function backgroundResources(source: PreviewSource["background"]): BackgroundSource | undefined {
    if (source && typeof source === "object" && "image" in source) return source
    return source === undefined ? undefined : { image: source }
}

async function replayResources(source: PreviewSource["replay"], transfer: boolean) {
    if (source == null) return undefined
    const replay: ReplaySource = typeof source === "object" && "data" in source ? source : { data: source }
    const [data, configuration] = await Promise.all([read(replay.data, transfer), read(replay.configuration)])
    return { data, configuration, name: replay.name }
}

function image(source?: ResourceSource) {
    return source === undefined ? null : bitmap(source)
}

function volume(value: number): number {
    if (!Number.isFinite(value)) throw new TypeError("Volume must be a finite number")
    return Math.max(0, Math.min(1, value))
}

export class WatchPreview extends EventTarget {
    static async create(canvas: HTMLCanvasElement, source: PreviewSource, { worker, onProgress, renderer, bgmVolume = 1, sfxVolume = 1, tapIndicators }: CreateOptions = {}) {
        const bgmGain = volume(bgmVolume)
        const sfxGain = volume(sfxVolume)
        const indicators = resolveTapIndicators(defaultTapIndicators, tapIndicators)
        const context = graphicsContext(canvas, renderer)
        const instance = previewWorker(worker)
        const engine = instance ? workerEngine(instance) : inlineEngine()
        const fixed = source.runtime?.duration
        const player = new WatchPreview(canvas, engine, fixed !== undefined && Number.isFinite(fixed) && fixed > 0)
        player.indicators = indicators
        const background = backgroundResources(source.background)
        const images = [image(source.skin?.texture), image(source.particle?.texture), image(background?.image)] as const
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
                background?.data === undefined ? null : read(background.data),
                background?.configuration === undefined ? null : read(background.configuration),
                replayResources(source.replay, instance !== null),
            ]).then(([wasm, watch, level, configuration, rom, skin, particle, effectData, effectAudio,
                backgroundData, backgroundConfiguration, replay]) => {
                if (player.disposed) throw new Error("The preview was disposed")
                return engine.load({
                    wasm, watch, level, configuration, rom, skin, particle, replay,
                    effect: effectData && effectAudio ? { data: effectData, audio: effectAudio } : null,
                    background: backgroundData || backgroundConfiguration
                        ? { data: backgroundData, configuration: backgroundConfiguration } : undefined,
                    runtime: source.runtime,
                    aspect: player.aspect,
                }, value => { if (loading) onProgress?.(Math.min(0.99, value)) })
            })
            const [loaded, [skin, particle, backgroundImage], music] = await Promise.all([
                engineReady,
                Promise.all(images),
                source.bgm ? read(source.bgm).then(decodeAudio) : null,
            ])
            player.audio = await loadAudio(music, loaded.clips)
            player.bgmVolume = bgmGain
            player.sfxVolume = sfxGain
            player.graphics = new Graphics(context,
                loaded.skin && skin ? { data: loaded.skin, image: skin } : null,
                loaded.particle && particle ? { data: loaded.particle, image: particle } : null,
                backgroundImage && {
                    image: backgroundImage,
                    layout: loaded.background,
                    width: canvas.width,
                    height: canvas.height,
                },
            )
            player.engineConfiguration = loaded.configuration
            player.optionValues = Object.fromEntries(player.engineOptions.map((option, i) => [
                option.name, loaded.metadata.replayOptions?.[i] ?? source.runtime?.options?.[option.name] ?? option.def,
            ]))
            player.configure(loaded.metadata)
            player.replayed = loaded.metadata.replayOptions !== undefined
            player.touchesRecorded = loaded.metadata.touches === true
            if (player.touchesRecorded) await engine.setTouches(indicators)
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
            for (const pending of images) void pending?.then(image => {
                if ("close" in image) image.close()
            }, () => {})
        }
    }
    private engineConfiguration: EngineConfiguration = {}
    private optionValues: Record<string, number> = {}
    private engineOptionReads = new Set<string>()
    private hapticTimes: number[] = []
    private nextHaptic = 0
    private updatingOptions = false
    private graphics?: Graphics
    private audio: Sound | null = null
    private bgmLevel = 1
    private sfxLevel = 1
    private observer?: ResizeObserver
    private position = startTime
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
    private screenLock?: Promise<WakeLockSentinel | null>
    private lastFrame: WatchFrame | null = null
    private indicators: TapIndicators = { ...defaultTapIndicators }
    private touchesRecorded = false
    private replayed = false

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
    get bgmVolume() {
        return this.bgmLevel
    }
    set bgmVolume(value: number) {
        this.bgmLevel = volume(value)
        if (this.audio) this.audio.bgmGain.gain.value = this.bgmLevel
        this.dispatchEvent(new Event("volumechange"))
    }
    get sfxVolume() {
        return this.sfxLevel
    }
    set sfxVolume(value: number) {
        this.sfxLevel = volume(value)
        if (this.audio) this.audio.sfxGain.gain.value = this.sfxLevel
        this.dispatchEvent(new Event("volumechange"))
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
    get hasTouches() {
        return this.touchesRecorded
    }
    get tapIndicators(): TapIndicators {
        return { ...this.indicators }
    }
    async setTapIndicators(changes: Partial<TapIndicators>): Promise<void> {
        const next = resolveTapIndicators(this.indicators, changes)
        const current = this.indicators
        if ((Object.keys(next) as (keyof TapIndicators)[]).every(key => next[key] === current[key])) return
        this.indicators = next
        this.dispatchEvent(new Event("tapindicatorschange"))
        if (!this.engine || !this.touchesRecorded) return
        const touches = await this.engine.setTouches(next)
        if (this.disposed || this.indicators !== next || !this.graphics || !this.lastFrame) return
        this.lastFrame = { ...this.lastFrame, touches }
        try {
            this.graphics.frame(this.lastFrame, this.canvas.width, this.canvas.height, this.aspect, next)
        } catch (error) {
            reportError(this, error)
        }
    }
    isOptionAvailable(name: string): boolean {
        if (name === "#SPEED" && this.replayed) return false
        if (this.engineOptionReads.has(name)) return true
        if (name === "#HAPTIC") return this.hapticTimes.length > 0 && typeof navigator.vibrate === "function"
        return false
    }
    // level time is real time, only the music plays faster
    private get levelSpeed(): number {
        const speed = this.optionValues["#SPEED"]
        return Number.isFinite(speed) && speed > 0 ? speed : 1
    }
    async setOptions(options: Record<string, number>): Promise<void> {
        if (!this.engine) throw new Error("The preview was disposed")
        if (this.updatingOptions) throw new Error("Engine settings are being applied")
        const changes = Object.entries(options).filter(([name, value]) => {
            if (!Object.hasOwn(this.optionValues, name)) throw new Error(`Unknown engine option: ${name}`)
            if (!Number.isFinite(value) || (name === "#SPEED" && value <= 0)) {
                throw new Error(`Invalid value for engine option: ${name}`)
            }
            const changed = this.optionValues[name] !== value
            if (changed && name === "#SPEED" && this.replayed) throw new Error("A replay plays at its recorded speed")
            return changed
        })
        if (!changes.length) return
        const values = { ...this.optionValues, ...Object.fromEntries(changes) }
        if (!changes.some(([name]) => this.engineOptionReads.has(name))) {
            const haptic = this.optionValues["#HAPTIC"]
            this.optionValues = values
            if (haptic !== values["#HAPTIC"]) this.resetHaptics()
            this.dispatchEvent(new Event("optionschange"))
            return
        }
        this.updatingOptions = true
        const wasPlaying = this.playing
        this.pause()
        const transition = this.transition
        try {
            const metadata = await this.engine.setOptions(values)
            if (this.disposed) return
            const speed = this.levelSpeed
            this.optionValues = values
            this.configure(metadata)
            await this.seek(this.position * speed / this.levelSpeed)
            this.dispatchEvent(new Event("optionschange"))
        } finally {
            this.updatingOptions = false
            if (wasPlaying && this.transition === transition) void this.play().catch(error => reportError(this, error))
        }
    }
    private configure(metadata: EngineMetadata) {
        this.engineOptionReads = new Set(this.engineOptions
            .filter((_, index) => metadata.optionUsage?.[index] ?? true)
            .map(option => option.name))
        this.hapticTimes = metadata.hapticTimes ?? []
        this.resetHaptics()
        this.bgmOffset = metadata.bgmOffset
        const music = this.audio?.end === undefined ? 0 : (this.audio.end - metadata.bgmOffset) / this.levelSpeed
        this.durationSeconds = this.fixedDuration ? metadata.duration : Math.max(metadata.duration, music)
        this.audio?.setEvents(metadata.audio)
    }
    private measure() {
        const pixel = window.devicePixelRatio || 1
        const max = this.graphics?.maxSize ?? 4096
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
            this.graphics.frame(this.lastFrame, this.canvas.width, this.canvas.height, this.aspect, this.indicators)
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
                    this.graphics.frame(frame, this.canvas.width, this.canvas.height, this.aspect, this.indicators)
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
        this.audio?.start(this.position, this.bgmOffset, this.levelSpeed)
        this.resetHaptics()
    }
    async play() {
        if (this.disposed || this.playing || this.updatingOptions) return
        const transition = ++this.transition
        await this.audio?.ready()
        if (this.disposed || transition !== this.transition) return
        if (this.position >= this.duration) this.seek(startTime)
        this.playing = true
        this.rebase()
        this.holdScreen()
        document.addEventListener("visibilitychange", this.holdScreen)
        this.dispatchEvent(new Event("play"))
        this.request = requestAnimationFrame(this.tick)
    }
    // keeps a phone's screen on while playing, the browser drops the lock whenever the page is hidden
    private holdScreen = () => {
        if (!this.playing || this.screenLock || document.visibilityState !== "visible" || !("wakeLock" in navigator)) return
        const lock = navigator.wakeLock.request("screen").catch(() => null)
        this.screenLock = lock
        void lock.then(sentinel => {
            if (this.screenLock !== lock) return
            if (!sentinel) this.screenLock = undefined
            else sentinel.addEventListener("release", () => {
                if (this.screenLock === lock) this.screenLock = undefined
            }, { once: true })
        })
    }
    private releaseScreen() {
        const lock = this.screenLock
        this.screenLock = undefined
        void lock?.then(sentinel => sentinel?.release())
    }
    private tick = (now: number) => {
        if (!this.playing || this.disposed) return
        try {
            const time = this.audio?.time ?? (now - this.since) / 1000
            this.position = Math.min(this.duration, Math.max(this.position, time))
            this.tickHaptics()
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
    private resetHaptics() {
        let low = 0
        let high = this.hapticTimes.length
        while (low < high) {
            const middle = Math.floor((low + high) / 2)
            if (this.hapticTimes[middle] <= this.position) low = middle + 1
            else high = middle
        }
        this.nextHaptic = low
    }
    private tickHaptics() {
        if (this.optionValues["#HAPTIC"] !== 1 || typeof navigator.vibrate !== "function") return
        let last = -Infinity
        while (this.nextHaptic < this.hapticTimes.length && this.hapticTimes[this.nextHaptic] <= this.position) {
            last = this.hapticTimes[this.nextHaptic++]
        }
        if (document.visibilityState === "visible" && this.position - last <= 0.1) {
            navigator.vibrate(15)
        }
    }
    pause() {
        this.transition++
        this.audio?.release()
        if (!this.playing) return
        this.playing = false
        cancelAnimationFrame(this.request)
        document.removeEventListener("visibilitychange", this.holdScreen)
        this.releaseScreen()
        this.audio?.stop()
        this.dispatchEvent(new Event("pause"))
    }
    seek(seconds: number) {
        if (this.disposed) return Promise.resolve()
        if (!Number.isFinite(seconds)) throw new TypeError("Seek time must be finite")
        this.position = Math.min(this.duration, Math.max(startTime, seconds))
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

export async function mountWatchPreview(container: HTMLElement, source: PreviewSource, { controls = true, settings = true, locale, ...options }: MountOptions = {}) {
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
        .settings-panel [part~="settings-unavailable"] { opacity:.65 }
        .settings-panel [role=alert] { color:#ffb4b4 }
        @container (max-width:230px) { .controls > output { display:none } }
    `
    host.style.containerType = "inline-size"
    const view = document.createElement("div")
    view.className = "player"
    view.setAttribute("part", "player")
    const canvas = document.createElement("canvas")
    const translate = translator(locale ?? languageOf(container))
    canvas.setAttribute("aria-label", translate("chartPreview"))
    canvas.setAttribute("part", "canvas")
    const playback = controls ? createControls(translate) : undefined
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
    const localizeControls = playback?.connect(player)
    const panel = playback && settings ? createSettings(player, translate) : null
    if (panel) playback?.element.append(panel.element)
    if (locale === undefined) {
        const updateLanguage = (language: string) => {
            const next = translator(language)
            canvas.setAttribute("aria-label", next("chartPreview"))
            localizeControls?.(next)
            panel?.localize(next)
        }
        const observer = observeLanguage(container, updateLanguage)
        updateLanguage(languageOf(container))
        player.addEventListener("dispose", () => observer.disconnect(), { once: true })
    }
    return player
}

function createControls(translate: Translate) {
    const controls = document.createElement("div")
    controls.className = "controls"
    controls.setAttribute("part", "controls")
    const button = document.createElement("button")
    button.type = "button"
    button.textContent = translate("play")
    button.disabled = true
    button.setAttribute("part", "play-toggle")
    const timeline = document.createElement("input")
    timeline.type = "range"
    timeline.min = String(startTime)
    timeline.value = String(startTime)
    timeline.step = "0.01"
    timeline.disabled = true
    timeline.setAttribute("aria-label", translate("playbackPosition"))
    timeline.setAttribute("part", "timeline")
    const display = document.createElement("output")
    display.setAttribute("part", "time-display")
    controls.append(button, timeline, display)
    return { element: controls, connect }

    function connect(player: WatchPreview) {
        const time = (value: number) => {
            const seconds = value < 0 ? Math.ceil(-value) : Math.floor(value)
            return `${value < 0 ? "-" : ""}${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`
        }
        const update = () => {
            timeline.max = String(player.duration)
            timeline.value = String(player.currentTime)
            display.value = `${time(player.currentTime)} / ${time(player.duration)}`
            timeline.setAttribute("aria-valuetext", display.value)
        }
        const toggle = () => { button.textContent = translate(player.paused ? "play" : "pause") }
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
        return (next: Translate) => {
            translate = next
            toggle()
            timeline.setAttribute("aria-label", translate("playbackPosition"))
        }
    }
}
