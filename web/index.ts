import { bitmap, compile, read } from "./assets.js"
import { decodeAudio, loadAudio } from "./audio.js"
import type { Sound } from "./audio.js"
import { inlineEngine, takeWorker, workerEngine } from "./engine.js"
import { shareCount } from "./parallel.js"
import type { ParallelInfo } from "./parallel.js"
import type { Engine, ExportedFrame, View } from "./engine.js"
import { Graphics, graphicsContext } from "./graphics.js"
import { languageOf, observeLanguage, translator } from "./localization.js"
import type { Translate } from "./localization.js"
import { encodeVideo, exportHeights, exportSize, exportSupported } from "./export.js"
import type { FrameSource } from "./export.js"
import type { ExportedVideo, ExportVideoOptions } from "./export.js"
import type { FrameData } from "./frame.js"
import type { BackdropImage } from "./canvas.js"
import { Mv, MvFrames } from "./mv.js"
import { getFpsCounterPreference, getReplayOverridePreference, setFpsCounterPreference, setReplayOverridePreference } from "./preferences.js"
import { createSettings } from "./settings.js"
import type { FpsCounterToggle } from "./settings.js"
import { defaultTapIndicators, resolveTapIndicators, resolveTouchTransform } from "./touches.js"
import type { AudioEvent, BackgroundSource, CreateOptions, EngineConfiguration, EngineMetadata, MountOptions, MvSource, OptionMode, PreviewSource, ReplaySource, ResourceSource, TapIndicators, TextureImage, TouchTransform, WatchTouch } from "./types.js"

export type { BackgroundSource, Binary, CreateOptions, EngineOption, MountOptions, MvSource, OptionMode, PreviewSource, ReplaySource, ResourceSource, TapIndicators, TapIndicatorSkin, TouchLayout, TouchTransform, WatchDraw, WatchFrame, WatchTouch } from "./types.js"
export type { ExportedVideo, ExportVideoOptions } from "./export.js"
export type { FfmpegSource } from "./ffmpeg.js"
export type { ParallelInfo } from "./parallel.js"
export { exportHeights, exportSize, exportSupported } from "./export.js"
export { defaultTapIndicators, tapIndicatorChoices } from "./touches.js"
export { translateEngineText } from "./localization.js"
export { readCollection } from "./collection.js"
export type { CollectionEngine, CollectionItem, CollectionItemType, SonolusCollection } from "./collection.js"
export { getReplayOverridePreference, setReplayOverridePreference } from "./preferences.js"

const startTime = -2
const seekStep = 5
// how long the canvas's size must hold before the stage is laid out again, as a phone turning resizes it several times
const layoutDelay = 250

/**
 * Next RUSH options that only matter in one mode. Automatic sound effects and vibration follow a
 * replay's judgments, and the automatic judgment display only shows in autoplay.
 */
export const defaultOptionModes: Readonly<Record<string, OptionMode>> = {
    "#EFFECT_AUTO": "replay",
    "Vibration Mode": "replay",
    "Auto Judgment Display": "watch",
}
const defaultWasm = new URL("./sonolus_next_rush_preview.wasm", import.meta.url)
const defaultThreadsWasm = new URL("./sonolus_next_rush_preview.threads.wasm", import.meta.url)
const modernWasm = new URL("./sonolus_next_rush_preview.modern.wasm", import.meta.url)
const modernThreadsWasm = new URL("./sonolus_next_rush_preview.modern.threads.wasm", import.meta.url)
const memory64Wasm = new URL("./sonolus_next_rush_preview.memory64.wasm", import.meta.url)

// Validate v128.const, array.new_fixed and return_call_ref together before fetching a modern build.
let modern: boolean | undefined
function browserModule(threads: boolean) {
    modern ??= WebAssembly.validate(new Uint8Array([
        0, 97, 115, 109, 1, 0, 0, 0, 1, 7, 2, 94, 127, 0, 96, 0, 0, 3, 2, 1, 1, 9, 5, 1, 3, 0, 1, 0,
        10, 32, 1, 30, 0, 253, 12, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 26, 251, 8, 0, 0, 26, 210, 0, 21, 1, 11,
    ]))
    const fallback = () => compile(threads ? defaultThreadsWasm : defaultWasm)
    return modern ? compile(threads ? modernThreadsWasm : modernWasm).catch(fallback) : fallback()
}

function runtimeModule(source: PreviewSource) {
    if (source.wasm != null) return compile(source.wasm)
    return source.runtime?.memory64 ? compile(memory64Wasm).catch(() => browserModule(false)) : browserModule(false)
}

// Whether the engine's worker can draw on this canvas: it must have a context the worker can create
// offscreen, and every texture must be a bitmap it can be handed.
function drawsOffscreen(canvas: HTMLCanvasElement, engine: Engine, renderer: "auto" | "canvas2d",
    images: readonly (TextureImage | null)[]) {
    const support = engine.offscreen
    if (!support || !engine.attach || !engine.render || typeof canvas.transferControlToOffscreen !== "function") return false
    if (!(renderer === "canvas2d" ? support.canvas2d : support.gl)) return false
    return images.every(image => image === null || (typeof ImageBitmap === "function" && image instanceof ImageBitmap))
}

function previewWorker(worker: Worker | false | undefined, reuse: boolean) {
    if (worker === false || typeof Worker === "undefined") return null
    // a worker kept from an earlier player already holds the engine, so it starts faster than a new one
    const kept = reuse ? takeWorker() : null
    if (kept) {
        worker?.terminate()
        return kept
    }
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
    static async create(canvas: HTMLCanvasElement, source: PreviewSource, {
        worker, onProgress, renderer, bgmVolume = 1, sfxVolume = 1, tapIndicators, overrideReplayOptions, optionModes,
        touchTransform, touchLayout, rememberReplayOverride = true, reuseEngine = true, maxPixelRatio,
        antialias = true, offscreen = false, relayout = false,
    }: CreateOptions = {}) {
        const bgmGain = volume(bgmVolume)
        const sfxGain = volume(sfxVolume)
        const indicators = resolveTapIndicators(defaultTapIndicators, tapIndicators)
        const transform = resolveTouchTransform(touchTransform ?? null)
        const instance = previewWorker(worker, reuseEngine)
        const engine = instance ? workerEngine(instance, reuseEngine) : inlineEngine(reuseEngine)
        const fixed = source.runtime?.duration
        const player = new WatchPreview(canvas, engine, fixed !== undefined && Number.isFinite(fixed) && fixed > 0)
        player.indicators = indicators
        player.transform = transform
        if (touchTransform === undefined) player.touchLayout = touchLayout
        player.rememberOverride = rememberReplayOverride
        if (maxPixelRatio !== undefined) {
            if (!(maxPixelRatio > 0)) throw new RangeError("maxPixelRatio must be positive")
            player.maxPixelRatio = maxPixelRatio
        }
        // a replay starts the way the viewer last chose, unless the site decides
        player.overrideReplay = overrideReplayOptions ?? (rememberReplayOverride && getReplayOverridePreference())
        player.modes = { ...optionModes }
        const background = backgroundResources(source.background)
        const images = [image(source.skin?.texture), image(source.particle?.texture), image(background?.image)] as const
        const mvLoad = source.mv ? Mv.load(source.mv) : null
        let loading = true
        let retainedBackground: TextureImage | undefined
        try {
            player.measure()
            player.aspect = player.pixelWidth / player.pixelHeight
            const engineReady = Promise.all([
                runtimeModule(source),
                // threads share the runtime's memory only in the engine's worker of a cross-origin isolated page
                instance && !source.runtime?.memory64 && globalThis.crossOriginIsolated === true && shareCount(source.runtime?.parallel) > 1
                    ? (source.wasmThreads != null ? compile(source.wasmThreads) : browserModule(true)).catch(() => null) : null,
                read(source.watch), read(source.level, instance !== null), read(source.configuration), read(source.rom),
                source.skin ? read(source.skin.data) : null,
                source.particle ? read(source.particle.data) : null,
                source.effect ? read(source.effect.data) : null,
                source.effect ? read(source.effect.audio) : null,
                background?.data === undefined ? null : read(background.data),
                background?.configuration === undefined ? null : read(background.configuration),
                replayResources(source.replay, instance !== null),
            ]).then(([wasm, threads, watch, level, configuration, rom, skin, particle, effectData, effectAudio,
                backgroundData, backgroundConfiguration, replay]) => {
                if (player.disposed) throw new Error("The preview was disposed")
                return engine.load({
                    wasm, threads, watch, level, configuration, rom, skin, particle, replay,
                    effect: effectData && effectAudio ? { data: effectData, audio: effectAudio } : null,
                    background: backgroundData || backgroundConfiguration
                        ? { data: backgroundData, configuration: backgroundConfiguration } : undefined,
                    runtime: { ...source.runtime, overrideReplay: player.overrideReplay },
                    aspect: player.aspect,
                }, value => { if (loading) onProgress?.(Math.min(0.99, value)) })
            })
            const [loaded, [skin, particle, backgroundImage], music, mv] = await Promise.all([
                engineReady,
                Promise.all(images),
                source.bgm ? read(source.bgm).then(decodeAudio) : null,
                mvLoad,
            ])
            player.attachMv(mv)
            player.audio = await loadAudio(music, loaded.clips)
            player.bgmVolume = bgmGain
            player.sfxVolume = sfxGain
            const atlases = {
                skin: loaded.skin && skin ? { data: loaded.skin, image: skin } : null,
                particle: loaded.particle && particle ? { data: loaded.particle, image: particle } : null,
                background: backgroundImage && {
                    image: backgroundImage,
                    layout: loaded.background,
                },
            }
            const kind = renderer ?? "auto"
            if (offscreen && drawsOffscreen(canvas, engine, kind, [skin, particle, backgroundImage])) {
                // the worker draws from here on; the page keeps the element and only measures it
                const target = canvas.transferControlToOffscreen()
                player.remote = true
                player.remoteMaxSize = await engine.attach!({ canvas: target, renderer: kind, antialias, ...atlases })
            } else {
                player.graphics = new Graphics(graphicsContext(canvas, kind, antialias), atlases.skin, atlases.particle, atlases.background)
                if (atlases.background?.layout) retainedBackground = atlases.background.image
            }
            player.engineConfiguration = loaded.configuration
            const own = source.runtime?.options
            player.userOptions = Object.fromEntries(player.engineOptions.map(option => [
                option.name, own && Object.hasOwn(own, option.name) ? own[option.name] : option.def,
            ]))
            const recorded = loaded.metadata.recordedOptions
            player.recorded = recorded
                ? Object.fromEntries(player.engineOptions.map((option, i) => [option.name, recorded[i] ?? option.def]))
                : null
            player.optionValues = Object.fromEntries(player.engineOptions.map((option, i) => [
                option.name, loaded.metadata.replayOptions?.[i] ?? player.userOptions[option.name],
            ]))
            player.recordingAspect = loaded.metadata.recordedAspect ?? null
            player.aspect = player.recordingAspect ?? player.aspect
            player.relayout = relayout && player.recordingAspect === null
            player.touchesRecorded = loaded.metadata.touches === true
            player.transform = player.layoutTransform()
            player.configure(loaded.metadata)
            player.parallelInfo = loaded.parallel
            player.replayed = loaded.metadata.replayOptions !== undefined
            if (player.replayed) {
                player.replayLocks = Object.fromEntries(player.engineOptions
                    .filter(option => option.standard || option.name === "#SPEED")
                    .map(({ name }) => [name, player.optionValues[name]]))
            }
            if (player.touchesRecorded) await engine.setTouches(indicators)
            await player.draw(true)
            loading = false
            onProgress?.(1)
            player.observer = new ResizeObserver(() => player.resize())
            player.observer.observe(canvas)
            return player
        } catch (error) {
            player.dispose()
            void mvLoad?.then(mv => mv.dispose(), () => undefined)
            throw error
        } finally {
            loading = false
            for (const pending of images) void pending?.then(image => {
                if (image !== retainedBackground && "close" in image) image.close()
            }, () => {})
        }
    }
    private engineConfiguration: EngineConfiguration = {}
    // the options the runtime plays with
    private optionValues: Record<string, number> = {}
    // the viewer's own Watch options, which a replay's recorded options never replace
    private userOptions: Record<string, number> = {}
    private recorded: Record<string, number> | null = null
    private replayLocks: Record<string, number> = {}
    private overrideReplay = false
    private parallelInfo: ParallelInfo = { mode: "off", workers: 1 }
    private rememberOverride = true
    // whether the engine's worker draws on the canvas, and the largest size it can draw
    private remote = false
    private remoteMaxSize = 4096
    // the canvas size in device pixels, which the page cannot set once a worker draws on it
    private pixelWidth = 1
    private pixelHeight = 1
    private prefetch: { time: number; frame: Promise<FrameData> } | null = null
    // the latest time asked of the engine during playback
    private requested = -Infinity
    private frameInterval = 1 / 60
    private lastTick = 0
    private maxPixelRatio = Infinity
    private modes: Record<string, OptionMode> = {}
    private prepAudio: AudioEvent[] = []
    private exporting: AbortController | null = null
    private engineOptionReads = new Set<string>()
    private hapticTimes: number[] = []
    private nextHaptic = 0
    private stageUpdate?: Promise<void>
    private graphics?: Graphics
    private audio: Sound | null = null
    private bgmLevel = 1
    private sfxLevel = 1
    private observer?: ResizeObserver
    // whether a new canvas aspect ratio lays the stage out again, and the wait for its size to settle
    private relayout = false
    private layoutTimer?: ReturnType<typeof setTimeout>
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
    private lastFrame: FrameData | null = null
    private indicators: TapIndicators = { ...defaultTapIndicators }
    private touchesRecorded = false
    private recordingAspect: number | null = null
    private transform: TouchTransform | null = null
    private touchLayout?: CreateOptions["touchLayout"]
    private replayed = false
    private mv: Mv | null = null
    // which picture of the music video was last uploaded or sent to the worker
    private mvSent = ""
    // a copy of the music video's picture at the canvas's size, drawn on the page in its place
    private mvCopy: ImageBitmap | null = null
    // the music video's picture last drawn, null where it has none
    private mvShown: HTMLVideoElement | null = null
    private mvLoads = 0
    // the picture changed while a frame was being drawn
    private mvStale = false
    // when each frame of the last second of playback was drawn
    private drawTimes: number[] = []
    private playedSince = 0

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
    /** How the chart's parallel updates run, as `source.runtime.parallel` and the browser allowed. */
    get parallel(): Readonly<ParallelInfo> {
        return this.parallelInfo
    }
    get engineOptions(): Readonly<NonNullable<EngineConfiguration["options"]>> {
        return this.engineConfiguration.options ?? []
    }
    get optionCategories(): Readonly<NonNullable<EngineConfiguration["optionCategories"]>> {
        return this.engineConfiguration.optionCategories ?? []
    }
    /** The options the chart plays with: in a replay, its recorded ones unless they are overridden. */
    getOptions(): Record<string, number> {
        return { ...this.optionValues }
    }
    /**
     * The viewer's own Watch options, which `setOptions` changes. A replay never writes its recorded
     * options here, so a site can save these as the viewer's settings at any time.
     */
    getWatchOptions(): Record<string, number> {
        return { ...this.userOptions }
    }
    /** A replay's recorded options, or null outside replays and for replays that recorded none. */
    getRecordedOptions(): Record<string, number> | null {
        return this.recorded && { ...this.recorded }
    }
    /** Whether a replay is playing. */
    get isReplay() {
        return this.replayed
    }
    /** Whether a replay plays with the viewer's options instead of its recorded ones. */
    get overrideReplayOptions() {
        return this.overrideReplay
    }
    /** True while a replay's recorded options are in use, when its engine settings cannot be changed. */
    get optionsLocked() {
        return this.recorded !== null && !this.overrideReplay
    }
    /**
     * Switches between recorded and viewer settings. Standard options and speed stay fixed.
     * This never changes `getWatchOptions()`. The choice is remembered for
     * replays opened later unless the player was created with `rememberReplayOverride: false`.
     */
    async setOverrideReplayOptions(enabled: boolean): Promise<void> {
        if (!this.engine) throw new Error("The preview was disposed")
        if (enabled === this.overrideReplay) return
        if (this.stageUpdate) throw new Error("Engine settings are being applied")
        this.overrideReplay = enabled
        if (this.recorded) {
            try {
                await this.apply(this.effectiveOptions())
            } catch (error) {
                this.overrideReplay = !enabled
                throw error
            }
        }
        if (this.rememberOverride) setReplayOverridePreference(enabled)
        this.dispatchEvent(new Event("optionschange"))
    }
    /** Where an option has an effect: in Watch autoplay, in replays, or both. */
    optionMode(name: string): OptionMode {
        return Object.hasOwn(this.modes, name) ? this.modes[name] : "both"
    }
    /** Whether an option applies to what is playing, so a settings panel should list it. */
    isOptionShown(name: string): boolean {
        const mode = this.optionMode(name)
        return mode === "both" || mode === (this.replayed ? "replay" : "watch")
    }
    private effectiveOptions(): Record<string, number> {
        if (this.recorded && !this.overrideReplay) return { ...this.recorded }
        return { ...this.userOptions, ...this.replayLocks }
    }
    get hasTouches() {
        return this.touchesRecorded
    }
    get recordedAspect() {
        return this.recordingAspect
    }
    get stageAspect() {
        return this.aspect
    }
    private layoutTransform(aspect = this.aspect, options = this.optionValues): TouchTransform | null {
        if (!this.touchLayout || !this.touchesRecorded || !this.recordingAspect) return this.transform
        return resolveTouchTransform(this.touchLayout({
            aspect, recordedAspect: this.recordingAspect, options: { ...options },
            recordedOptions: this.getRecordedOptions(),
        }))
    }
    get touchTransform(): TouchTransform | null {
        return this.transform && [...this.transform]
    }
    async setTouchTransform(transform: TouchTransform | null): Promise<void> {
        this.transform = resolveTouchTransform(transform)
        this.touchLayout = undefined
        if (this.touchesRecorded) await this.redraw()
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
        if (this.indicators === next) await this.redraw(touches)
    }
    private async redraw(touches?: WatchTouch[]) {
        if (!this.engine || !this.drawable || !this.lastFrame || this.exporting) return
        if (touches) this.lastFrame = this.lastFrame.withTouches(touches)
        try {
            if (this.remote) await this.engine.redraw!(this.view(), touches)
            else this.graphics!.frame(this.lastFrame, this.pixelWidth, this.pixelHeight, this.aspect, this.indicators, this.shownBackdrop, false, this.transform)
        } catch (error) {
            reportError(this, error)
        }
    }
    isOptionAvailable(name: string): boolean {
        if (Object.hasOwn(this.replayLocks, name)) return false
        if (this.engineOptionReads.has(name)) return true
        if (name === "#HAPTIC") return this.hapticTimes.length > 0 && typeof navigator.vibrate === "function"
        return false
    }
    // level time is real time, only the music plays faster
    private get levelSpeed(): number {
        const speed = this.optionValues["#SPEED"]
        return Number.isFinite(speed) && speed > 0 ? speed : 1
    }
    /**
     * Changes the viewer's engine options. Replays reject changes to standard options and speed.
     * Other changes are stored until the viewer enables the override.
     */
    async setOptions(options: Record<string, number>): Promise<void> {
        if (!this.engine) throw new Error("The preview was disposed")
        if (this.stageUpdate) throw new Error("Engine settings are being applied")
        if (this.exporting) throw new Error("A video is being exported")
        const changes = Object.entries(options).filter(([name, value]) => {
            if (!Object.hasOwn(this.userOptions, name)) throw new Error(`Unknown engine option: ${name}`)
            if (!Number.isFinite(value) || (name === "#SPEED" && value <= 0)) {
                throw new Error(`Invalid value for engine option: ${name}`)
            }
            if (Object.hasOwn(this.replayLocks, name)) {
                if (value === this.replayLocks[name]) return false
                if (name === "#SPEED") throw new Error("A replay plays at its recorded speed")
                throw new Error(`Option is locked during replay: ${name}`)
            }
            return this.userOptions[name] !== value
        })
        if (!changes.length) return
        const previous = this.userOptions
        this.userOptions = { ...previous, ...Object.fromEntries(changes) }
        try {
            if (!this.optionsLocked) await this.apply(this.effectiveOptions())
        } catch (error) {
            this.userOptions = previous
            throw error
        }
        this.dispatchEvent(new Event("optionschange"))
    }
    // runs the chart with these options, recalculating it when the runtime reads a changed one
    private async apply(values: Record<string, number>) {
        if (!this.engine) throw new Error("The preview was disposed")
        const changes = Object.keys(values).filter(name => this.optionValues[name] !== values[name])
        if (!changes.length) return
        const transform = this.layoutTransform(this.aspect, values)
        if (!changes.some(name => this.engineOptionReads.has(name))) {
            const haptic = this.optionValues["#HAPTIC"]
            this.optionValues = values
            if (haptic !== values["#HAPTIC"]) this.resetHaptics()
            if (this.touchLayout) {
                this.transform = transform
                if (this.touchesRecorded) await this.redraw()
            }
            return
        }
        await this.updateStage(async engine => {
            const metadata = await engine.setOptions(values)
            if (this.disposed) return
            const speed = this.levelSpeed
            this.optionValues = values
            if (this.touchLayout) this.transform = transform
            this.configure(metadata)
            await this.seek(this.position * speed / this.levelSpeed)
        })
    }
    private async updateStage(update: (engine: Engine) => Promise<void>) {
        const wasPlaying = this.playing
        const transition = this.transition + 1
        this.stageUpdate = Promise.resolve().then(() => this.engine ? update(this.engine) : undefined)
        this.pause()
        try {
            await this.stageUpdate
        } finally {
            this.stageUpdate = undefined
            if (wasPlaying && this.transition === transition) void this.play().catch(error => reportError(this, error))
        }
    }
    private configure(metadata: EngineMetadata) {
        this.engineOptionReads = new Set(this.engineOptions
            .filter((_, index) => metadata.optionUsage?.[index] ?? true)
            .map(option => option.name))
        this.hapticTimes = metadata.hapticTimes ?? []
        this.prepAudio = metadata.audio
        this.resetHaptics()
        this.bgmOffset = metadata.bgmOffset
        const music = this.audio?.end === undefined ? 0 : (this.audio.end - metadata.bgmOffset) / this.levelSpeed
        this.durationSeconds = this.fixedDuration ? metadata.duration : Math.max(metadata.duration, music)
        this.audio?.setEvents(metadata.audio)
    }
    private measure() {
        const pixel = Math.min(window.devicePixelRatio || 1, this.maxPixelRatio)
        const max = this.maxDrawSize
        const width = Math.max(1, Math.min(max, Math.round(this.canvas.clientWidth * pixel)))
        const height = Math.max(1, Math.min(max, Math.round(this.canvas.clientHeight * pixel)))
        const changed = this.pixelWidth !== width || this.pixelHeight !== height
            || (!this.remote && (this.canvas.width !== width || this.canvas.height !== height))
        this.pixelWidth = width
        this.pixelHeight = height
        if (changed && !this.remote) {
            this.canvas.width = width
            this.canvas.height = height
        }
        return changed
    }
    private get drawable() {
        return Boolean(this.graphics) || this.remote
    }
    private get maxDrawSize() {
        return this.graphics?.maxSize ?? (this.remote ? this.remoteMaxSize : 4096)
    }
    private view(width = this.pixelWidth, height = this.pixelHeight, aspect = this.aspect): View {
        const touchTransform = aspect === this.aspect ? this.transform : this.layoutTransform(aspect)
        return { width, height, aspect, indicators: this.indicators, touchTransform, mv: this.mv !== null }
    }
    // the music video's picture for drawing on the page: undefined without one, so the background shows
    private get backdrop() {
        return this.mv ? this.mvShown : undefined
    }
    /** Whether a music video takes the background's place. */
    get hasMv() {
        return this.mv !== null
    }
    /**
     * Shows a music video in place of the background, or the background again with null. The video follows the
     * music from `offset` seconds into it, at the level speed, and the picture is black wherever it has none. Its
     * sound is never played.
     */
    async setMv(source: MvSource | null): Promise<void> {
        if (this.disposed) throw new Error("The preview was disposed")
        if (this.exporting) throw new Error("A video is being exported")
        const load = ++this.mvLoads
        const next = source ? await Mv.load(source) : null
        if (this.disposed || this.exporting || load !== this.mvLoads) {
            next?.dispose()
            if (this.exporting) throw new Error("A video is being exported")
            return
        }
        this.attachMv(next)
        await this.repaintMv()
    }
    private attachMv(next: Mv | null) {
        this.mv?.video.removeEventListener("seeked", this.mvSeeked)
        this.mv?.dispose()
        this.mv = next
        this.mvShown = null
        this.mvSent = ""
        this.keepMvCopy(null)
        next?.video.addEventListener("seeked", this.mvSeeked)
    }
    // the music video's time at a level time: it follows the music
    private mvTime(time: number) {
        return time * this.levelSpeed + this.bgmOffset - (this.mv?.offset ?? 0)
    }
    private syncMv() {
        if (!this.mv) return undefined
        this.mvShown = this.mv.sync(this.mvTime(this.position), this.playing, this.levelSpeed)
        return this.mvShown
    }
    // Whether the music video's picture differs from the one last uploaded or sent, at `size`. Drawing a 30 fps
    // video at 60 fps, or a paused one, then uploads each picture once instead of every frame.
    private mvFresh(picture: HTMLVideoElement | null | undefined, size = "") {
        if (!picture || !this.mv) {
            this.mvSent = ""
            return true
        }
        const key = `${this.mv.picture}:${size}`
        const fresh = key !== this.mvSent || Number.isNaN(this.mv.picture)
        this.mvSent = key
        return fresh
    }
    // the size to copy a video picture at, where it is clearly larger than the canvas needs
    private mvResize(picture: HTMLVideoElement, below: number): ImageBitmapOptions | undefined {
        const { videoWidth: width, videoHeight: height } = picture
        const scale = Math.min(1, Math.max(this.pixelWidth / width, this.pixelHeight / height))
        return scale < below
            ? { resizeWidth: Math.max(1, Math.round(width * scale)), resizeHeight: Math.max(1, Math.round(height * scale)), resizeQuality: "medium" }
            : undefined
    }
    // The picture to draw on the page, and whether it is new. A video far larger than the canvas is copied at the
    // canvas's size, as uploading a copy that small costs a phone less than the full picture; the copy is kept for
    // redraws until the video shows another picture.
    private async pageBackdrop(picture: HTMLVideoElement | null | undefined): Promise<[BackdropImage | null | undefined, boolean]> {
        if (!picture) {
            this.keepMvCopy(null)
            return [picture, this.mvFresh(picture)]
        }
        const resize = this.mvResize(picture, 0.75)
        const fresh = this.mvFresh(picture, resize ? `${resize.resizeWidth}x${resize.resizeHeight}` : "")
        if (!resize) {
            this.keepMvCopy(null)
            return [picture, fresh]
        }
        if (!fresh && this.mvCopy) return [this.mvCopy, false]
        try {
            this.keepMvCopy(await createImageBitmap(picture, resize))
            return [this.mvCopy, true]
        } catch {
            // older browsers may refuse the resize options; the full picture still draws
            this.keepMvCopy(null)
            return [picture, true]
        }
    }
    private keepMvCopy(copy: ImageBitmap | null) {
        if (this.mvCopy !== copy) this.mvCopy?.close()
        this.mvCopy = copy
    }
    // what a redraw at the same moment shows: the kept copy, or the video itself
    private get shownBackdrop() {
        return this.mv && this.mvShown ? this.mvCopy ?? this.mvShown : this.backdrop
    }
    // A worker gets its own copy of a new picture, no larger than the canvas needs, or undefined to keep the last.
    private async workerBackdrop(picture: HTMLVideoElement | null | undefined) {
        if (!picture) {
            this.mvFresh(picture)
            return picture
        }
        const resize = this.mvResize(picture, 0.9)
        if (!this.mvFresh(picture, resize ? `${resize.resizeWidth}x${resize.resizeHeight}` : "")) return undefined
        try {
            return await createImageBitmap(picture, resize)
        } catch {
            // older browsers may refuse the resize options, or the picture
            this.mvSent = ""
            return resize ? createImageBitmap(picture).catch(() => null) : null
        }
    }
    private mvSeeked = () => {
        void this.repaintMv()
    }
    // while paused, the picture changes once the video has seeked
    private async repaintMv() {
        if (this.drawing) {
            this.mvStale = true
            return
        }
        if (this.playing || this.exporting || !this.lastFrame || !this.drawable) return
        const picture = this.syncMv()
        try {
            if (this.remote) {
                const backdrop = await this.workerBackdrop(picture)
                await this.engine?.redraw!(backdrop === undefined ? this.view() : { ...this.view(), backdrop })
            } else {
                const [backdrop, fresh] = await this.pageBackdrop(picture)
                if (!this.lastFrame || !this.graphics) return
                this.graphics.frame(this.lastFrame, this.pixelWidth, this.pixelHeight, this.aspect, this.indicators, backdrop, fresh, this.transform)
            }
        } catch (error) {
            reportError(this, error)
        }
    }
    private resize() {
        if (this.exporting || !this.drawable || !this.lastFrame) return
        if (!this.canvas.clientWidth || !this.canvas.clientHeight) {
            clearTimeout(this.layoutTimer)
            return
        }
        const changed = this.measure()
        if (this.relayout) this.scheduleLayout()
        if (changed) void this.redraw()
    }
    private scheduleLayout() {
        clearTimeout(this.layoutTimer)
        if (Math.abs(this.pixelWidth / this.pixelHeight - this.aspect) <= 1e-6) return
        this.layoutTimer = setTimeout(() => {
            this.layoutTimer = undefined
            this.layOut().catch(error => reportError(this, error))
        }, layoutDelay)
    }
    // lays the stage out for the canvas's aspect ratio, keeping the position and whether it plays
    private async layOut() {
        if (this.disposed || !this.engine || !this.canvas.clientWidth || !this.canvas.clientHeight) return
        const aspect = this.pixelWidth / this.pixelHeight
        if (Math.abs(aspect - this.aspect) <= 1e-6) return
        // an export or a settings change finishes first; an export lays the stage out for its own frames meanwhile
        if (this.exporting || this.stageUpdate) return this.scheduleLayout()
        const transform = this.layoutTransform(aspect)
        await this.updateStage(async engine => {
            const metadata = await engine.setAspect(aspect)
            if (this.disposed) return
            this.aspect = aspect
            if (this.touchLayout) this.transform = transform
            this.configure(metadata)
            await this.seek(this.position)
        })
        // the canvas may have changed again while the chart was recalculated
        if (!this.disposed) this.scheduleLayout()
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
            while (this.wanted && this.engine && this.drawable && !this.disposed && !this.exporting) {
                const seeking = this.wantedSeek
                const waiters = seeking ? this.seekWaiters.splice(0) : []
                this.wanted = false
                this.wantedSeek = false
                try {
                    const picture = this.syncMv()
                    // a smaller copy of the music video's picture is made while the frame is worked out
                    const [frame, [backdrop, fresh]] = await Promise.all([
                        this.nextFrame(seeking, picture),
                        this.graphics ? this.pageBackdrop(picture) : [undefined, true] as const,
                    ])
                    if (this.disposed || !this.drawable) return
                    this.lastFrame = frame
                    this.graphics?.frame(frame, this.pixelWidth, this.pixelHeight, this.aspect, this.indicators, backdrop, fresh, this.transform)
                    if (this.playing) this.drawTimes.push(performance.now())
                    this.audio?.update(frame.audio)
                    // the frame reads its fields from the runtime's output only when a listener asks for them
                    this.dispatchEvent(new CustomEvent("frame", { detail: frame }))
                    if (seeking) this.dispatchEvent(new Event("seeked"))
                } finally {
                    for (const resolve of waiters) resolve()
                }
            }
        } finally {
            this.drawing = false
            if (this.mvStale) {
                this.mvStale = false
                void this.repaintMv()
            }
        }
    }
    // Asks the engine for the frame at the playback position. While playing in a worker, the next
    // frame is asked for at once, so the worker works it out while this one is drawn.
    private async nextFrame(seeking: boolean, picture: HTMLVideoElement | null | undefined): Promise<FrameData> {
        const engine = this.engine!
        // a worker that draws shows each frame as soon as it is worked out, so it is not asked ahead
        if (this.remote) {
            const backdrop = await this.workerBackdrop(picture)
            return engine.render!(this.position, seeking, backdrop === undefined ? this.view() : { ...this.view(), backdrop })
        }
        const prefetched = this.prefetch
        this.prefetch = null
        let time = this.position
        let pending: Promise<FrameData>
        if (seeking) {
            pending = engine.frame(time, true)
        } else if (prefetched && time <= prefetched.time + this.frameInterval / 2) {
            // close enough, and never a step back, which the runtime would treat as a seek
            pending = prefetched.frame
            time = prefetched.time
        } else {
            if (prefetched) {
                // playback ran past it, but the sounds it reported still play
                this.audio?.update((await prefetched.frame).audio)
            }
            time = Math.max(time, this.requested)
            pending = engine.frame(time, false)
        }
        this.requested = time
        if (this.playing && engine.concurrent) {
            const next = time + this.frameInterval
            const frame = engine.frame(next, false)
            frame.catch(() => undefined)
            this.prefetch = { time: next, frame }
            this.requested = next
        }
        return pending
    }
    private rebase() {
        this.since = performance.now() - this.position * 1000
        this.audio?.start(this.position, this.bgmOffset, this.levelSpeed)
        this.resetHaptics()
    }
    async play() {
        if (this.disposed || this.playing || this.exporting) return
        const transition = ++this.transition
        await this.audio?.ready()
        if (this.stageUpdate) await this.stageUpdate
        if (this.disposed || transition !== this.transition || this.exporting) return
        if (this.position >= this.duration) this.seek(startTime)
        this.playing = true
        this.lastTick = 0
        this.drawTimes = []
        this.playedSince = performance.now()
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
        // the display's frame interval, which prefetched frames are spaced by
        const interval = (now - this.lastTick) / 1000
        if (this.lastTick && interval > 0.004 && interval < 0.1) this.frameInterval += (interval - this.frameInterval) * 0.1
        this.lastTick = now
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
    /** Frames drawn per second over the last second of playback, or 0 while paused. */
    get frameRate() {
        if (!this.playing) return 0
        const now = performance.now()
        const times = this.drawTimes
        while (times.length && times[0] <= now - 1000) times.shift()
        // right after playback starts, a short span would make a few frames look like a high rate
        return times.length * 1000 / Math.max(250, Math.min(1000, now - this.playedSince))
    }
    pause() {
        this.transition++
        this.audio?.release()
        if (!this.playing) return
        this.playing = false
        this.drawTimes = []
        this.mv?.pause()
        cancelAnimationFrame(this.request)
        document.removeEventListener("visibilitychange", this.holdScreen)
        this.releaseScreen()
        this.audio?.stop()
        this.dispatchEvent(new Event("pause"))
    }
    seek(seconds: number) {
        if (this.disposed || this.exporting) return Promise.resolve()
        if (!Number.isFinite(seconds)) throw new TypeError("Seek time must be finite")
        this.position = Math.min(this.duration, Math.max(startTime, seconds))
        if (this.playing) this.rebase()
        this.dispatchEvent(new Event("timeupdate"))
        const seeked = new Promise<void>(resolve => this.seekWaiters.push(resolve))
        this.render(true)
        return seeked
    }
    /** Whether a video export is running. */
    get isExporting() {
        return this.exporting !== null
    }
    /**
     * Renders the whole chart, as configured now, into an MP4 file at 16:9. Playback pauses, and
     * the player returns to where it was when the export finishes or is cancelled with `signal`.
     */
    async exportVideo(options: ExportVideoOptions = {}): Promise<ExportedVideo> {
        if (!this.engine || !this.drawable) throw new Error("The preview was disposed")
        if (!exportSupported()) throw new Error("This browser cannot export video")
        if (this.exporting) throw new Error("A video is already being exported")
        if (this.stageUpdate) throw new Error("Engine settings are being applied")
        const { width, height } = exportSize(options.height ?? 1080)
        const fps = options.fps ?? 60
        if (fps !== 30 && fps !== 60) throw new RangeError("Export frame rate must be 30 or 60")
        if ((options.watermarkLines?.length ?? 0) > 2) throw new RangeError("The watermark takes at most 2 lines of your own")
        if (width > this.maxDrawSize || height > this.maxDrawSize) {
            throw new Error(`This device cannot draw ${width}×${height} frames`)
        }
        const controller = new AbortController()
        const outer = options.signal
        outer?.throwIfAborted()
        const stop = () => controller.abort(outer?.reason)
        outer?.addEventListener("abort", stop, { once: true })
        const signal = controller.signal
        const engine = this.engine
        const graphics = this.graphics
        const remote = this.remote
        const position = this.position
        this.pause()
        // wait for any frame in flight, then keep the player from drawing until the export ends
        while (this.drawing) await new Promise(resolve => setTimeout(resolve, 4))
        this.exporting = controller
        this.dispatchEvent(new Event("exportstart"))
        const aspect = this.recordingAspect ?? width / height
        const layout = Math.abs(aspect - this.aspect) > 1e-6
        const events: AudioEvent[] = [...this.prepAudio]
        let frames: MvFrames | null = null
        try {
            // the music video is decoded frame by frame, as playing it would skip frames
            if (this.mv) frames = await MvFrames.open(this.mv.file)
            const mv = frames
            const picture = (time: number) => mv ? mv.at(this.mvTime(time)) : Promise.resolve(undefined)
            if (layout) this.configure(await engine.setAspect(aspect))
            const view = this.view(width, height, aspect)
            if (!remote) {
                this.canvas.width = width
                this.canvas.height = height
            }
            // in a worker, each frame is drawn there and comes back as a picture
            const source: FrameSource<PageFrame | ExportedFrame> = remote ? {
                start: startTime,
                end: this.duration,
                prepare: async (time, first) => {
                    const frame = await picture(time)
                    if (frame === undefined) return engine.exportFrame!(time, first, view)
                    let backdrop: ImageBitmap | null = null
                    try {
                        backdrop = frame && await createImageBitmap(frame)
                    } finally {
                        frame?.close()
                    }
                    return engine.exportFrame!(time, first, { ...view, backdrop })
                },
                watermark: stamp => engine.stamp!(stamp),
                capture: (prepared, init) => {
                    const { bitmap, audio } = prepared as ExportedFrame
                    events.push(...audio)
                    try {
                        return new VideoFrame(bitmap, init)
                    } finally {
                        bitmap.close()
                    }
                },
            } : {
                start: startTime,
                end: this.duration,
                prepare: async (time, first) => {
                    const [frame, backdrop] = await Promise.all([engine.frame(time, first), picture(time)])
                    return { frame, backdrop }
                },
                watermark: stamp => graphics!.setStamp(stamp),
                capture: (prepared, init) => {
                    const { frame, backdrop } = prepared as PageFrame
                    try {
                        if (this.disposed) throw new Error("The preview was disposed")
                        graphics!.frame(frame, width, height, aspect, view.indicators, backdrop, true, view.touchTransform)
                        for (const event of frame.audio) if (event.op !== "play") events.push(event)
                        // read in the same task as the draw, before the browser can clear the canvas
                        return new VideoFrame(this.canvas, init)
                    } finally {
                        backdrop?.close()
                    }
                },
            }
            return await encodeVideo(source, this.audio && options.audio !== false ? () => ({
                music: this.audio!.musicBuffer,
                clips: this.audio!.clips.map(clip => clip.buffer),
                events,
                bgmOffset: this.bgmOffset,
                speed: this.levelSpeed,
                bgmVolume: this.bgmLevel,
                sfxVolume: this.sfxLevel,
            }) : null, { ...options, width, height, aspect, fps, signal })
        } finally {
            frames?.close()
            outer?.removeEventListener("abort", stop)
            this.exporting = null
            if (!this.disposed) {
                try {
                    if (layout) this.configure(await engine.setAspect(this.aspect))
                } catch (error) {
                    reportError(this, error)
                }
                this.measure()
                this.position = Math.min(this.duration, Math.max(startTime, position))
                this.dispatchEvent(new Event("exportend"))
                void this.seek(this.position)
                // the canvas may have been resized during the export
                if (this.relayout) this.scheduleLayout()
            }
        }
    }
    /** Stops a running video export; its promise rejects with an AbortError. */
    cancelExport() {
        this.exporting?.abort()
    }
    dispose() {
        if (this.disposed) return
        this.cancelExport()
        this.pause()
        this.disposed = true
        clearTimeout(this.layoutTimer)
        this.mvLoads++
        this.attachMv(null)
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

// a frame worked out for an export on the page, with the music video's picture behind it
interface PageFrame {
    frame: FrameData
    backdrop: VideoFrame | null | undefined
}

function reportError(player: WatchPreview, error: unknown) {
    player.pause()
    player.dispatchEvent(new CustomEvent("error", { detail: error }))
}

export async function mountWatchPreview(container: HTMLElement, source: PreviewSource, {
    controls = true, settings = true, locale, exportVideo = false, ...options
}: MountOptions = {}) {
    const host = document.createElement("div")
    host.className = "sonolus-next-rush-preview"
    host.style.cssText = "width:100%;height:100%;min-width:0;min-height:0"
    const shadow = host.attachShadow({ mode: "open" })
    const style = document.createElement("style")
    // Every color, font and corner comes from a --sonolus-preview-* custom property, which a site can
    // set on the player or any ancestor. Unset, each falls back to the value the player has always used.
    style.textContent = `
        :host { display:block; color:var(--sonolus-preview-color, #e8eaf0); color-scheme:var(--sonolus-preview-color-scheme, dark); font:var(--sonolus-preview-font, 12px system-ui,sans-serif) }
        .player { position:relative; height:100%; display:grid; grid-template-rows:minmax(0,1fr) auto; background:var(--sonolus-preview-background, #12141b); overflow:hidden }
        canvas { width:100%; height:100%; display:block; min-width:0; min-height:0 }
        .controls { display:flex; align-items:center; gap:var(--sonolus-preview-gap, 8px); min-width:0; padding:var(--sonolus-preview-controls-padding, 6px 8px); background:var(--sonolus-preview-controls-background, transparent) }
        button { background:var(--sonolus-preview-button-background, #252a37); color:var(--sonolus-preview-button-color, inherit); font:inherit; border:1px solid var(--sonolus-preview-border, #525c72); border-radius:var(--sonolus-preview-radius, 4px); padding:5px 8px }
        .controls > input { flex:1; min-width:0; margin:0; accent-color:var(--sonolus-preview-accent, #93abff) }
        output { white-space:nowrap; font-variant-numeric:tabular-nums }
        .settings summary, .export summary { cursor:pointer; padding:5px 8px; border:1px solid var(--sonolus-preview-border, #525c72); border-radius:var(--sonolus-preview-radius, 4px); background:var(--sonolus-preview-summary-background, transparent) }
        .settings-panel { position:absolute; inset:auto 6px 44px auto; width:min(340px, calc(100% - 12px)); max-height:calc(100% - 50px); box-sizing:border-box; overflow:auto; padding:10px; background:var(--sonolus-preview-panel-background, #171a22); border:1px solid var(--sonolus-preview-border, #525c72); border-radius:var(--sonolus-preview-panel-radius, 6px) }
        .settings-panel fieldset { min-width:0; margin:0 0 8px; border:1px solid var(--sonolus-preview-border, #525c72); border-radius:var(--sonolus-preview-radius, 4px) }
        .settings-panel label { display:flex; align-items:center; justify-content:space-between; gap:6px; padding:3px 0 }
        .settings-panel input[type=range], .settings-panel select { width:40%; min-width:0; accent-color:var(--sonolus-preview-accent, #93abff) }
        .settings-panel [part~="settings-unavailable"] { opacity:.65 }
        .settings-panel [role=alert] { color:var(--sonolus-preview-error, #ffb4b4) }
        .settings-panel [part~="settings-note"] { opacity:.75; padding:2px 0 }
        .settings-panel progress { width:100%; accent-color:var(--sonolus-preview-accent, #93abff) }
        .settings-panel a { color:var(--sonolus-preview-accent, #93abff) }
        .settings-actions { position:sticky; bottom:-10px; z-index:1; display:flex; flex-wrap:wrap; align-items:center; justify-content:flex-end; gap:6px; margin:0 -10px -10px; padding:8px 10px 10px; background:var(--sonolus-preview-panel-background, #171a22); border-top:1px solid var(--sonolus-preview-border, #525c72) }
        .settings-actions[hidden], .settings-actions [hidden] { display:none }
        .settings-actions [role=alert] { flex:1 1 100%; overflow-wrap:anywhere }
        .settings-actions [role=alert]:empty { display:none }
        .value-input { box-sizing:content-box; min-width:0; margin:0; padding:0 2px; font:inherit; color:inherit; text-align:right; background:var(--sonolus-preview-input-background, transparent); border:1px solid var(--sonolus-preview-border, #525c72); border-radius:3px }
        .player:focus-visible { outline:2px solid var(--sonolus-preview-accent, #93abff); outline-offset:-2px }
        .seek-indicator { position:absolute; top:40%; transform:translateY(-50%); padding:6px 12px; border-radius:999px; background:rgba(0,0,0,.55); color:#fff; font-weight:600; font-variant-numeric:tabular-nums; pointer-events:none }
        .seek-indicator[data-side=back] { left:10% }
        .seek-indicator[data-side=forward] { right:10% }
        .fps-counter { grid-area:1/1; align-self:end; justify-self:start; position:relative; margin:0 0 8px 8px; padding:2px 6px; border-radius:4px; background:rgba(0,0,0,.55); color:#fff; font-weight:600; font-variant-numeric:tabular-nums; pointer-events:none }
        [hidden] { display:none !important }
        @container (max-width:230px) { .controls > output, .controls > .value-input { display:none } }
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
        // the mounted canvas is the player's own, so the worker can draw on it where the browser allows
        player = await WatchPreview.create(canvas, source, { ...options, offscreen: options.offscreen ?? true })
    } catch (error) {
        host.remove()
        throw error
    }
    player.addEventListener("dispose", () => host.remove(), { once: true })
    const localizeControls = playback?.connect(player)
    const localizeShortcuts = playback ? seekShortcuts(view, canvas, player, translate) : undefined
    const counter = playback && settings ? fpsCounter(canvas, player) : null
    const panel = counter ? createSettings(player, translate, counter) : null
    if (panel) playback?.element.append(panel.element)
    const exporter = playback && exportVideo && exportSupported() ? createExport(player, translate) : null
    if (exporter) playback?.element.append(exporter.element)
    // the panels open in the same place, so opening one closes the other
    const panels = [panel?.element, exporter?.element].filter((element): element is HTMLDetailsElement => Boolean(element))
    for (const details of panels) details.addEventListener("toggle", () => {
        if (details.open) for (const other of panels) if (other !== details) other.open = false
    })
    if (locale === undefined) {
        const updateLanguage = (language: string) => {
            const next = translator(language)
            canvas.setAttribute("aria-label", next("chartPreview"))
            localizeControls?.(next)
            localizeShortcuts?.(next)
            panel?.localize(next)
            exporter?.localize(next)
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
        editTime(display, player, () => translate)
        player.addEventListener("exportstart", () => { button.disabled = timeline.disabled = true })
        player.addEventListener("exportend", () => { button.disabled = timeline.disabled = false })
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

// While the player has focus, ← and → jump back and forward. On a touch screen, a double tap on either half
// of the picture does the same, and taps right after it keep jumping. The jump so far shows on that side.
function seekShortcuts(view: HTMLElement, canvas: HTMLCanvasElement, player: WatchPreview, translate: Translate) {
    const indicator = document.createElement("div")
    indicator.className = "seek-indicator"
    indicator.setAttribute("part", "seek-indicator")
    indicator.setAttribute("aria-hidden", "true")
    indicator.hidden = true
    view.append(indicator)
    view.tabIndex = 0
    view.setAttribute("aria-keyshortcuts", "ArrowLeft ArrowRight")
    // a double tap jumps instead of zooming the page
    canvas.style.touchAction = "manipulation"
    let side = 0
    let total = 0
    let hide: ReturnType<typeof setTimeout> | undefined
    let lastTap = { time: -Infinity, side: 0 }
    let tapsJumpUntil = -Infinity
    const jump = (direction: number) => {
        if (player.isExporting) return
        total = direction === side ? total + seekStep : seekStep
        side = direction
        void player.seek(player.currentTime + direction * seekStep)
        indicator.dataset.side = direction < 0 ? "back" : "forward"
        indicator.textContent = `${direction < 0 ? "-" : "+"}${translate("seconds").replace("{0}", String(total))}`
        indicator.hidden = false
        clearTimeout(hide)
        hide = setTimeout(() => {
            indicator.hidden = true
            side = 0
        }, 700)
    }
    view.addEventListener("keydown", event => {
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return
        if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
        // sliders and fields keep their arrow keys, the timeline jumps like the picture
        if (event.target instanceof Element && event.target.closest("input:not([part~=timeline]), select, textarea")) return
        event.preventDefault()
        jump(event.key === "ArrowLeft" ? -1 : 1)
    })
    canvas.addEventListener("pointerup", event => {
        if (event.pointerType === "mouse" || !event.isPrimary) return
        const bounds = canvas.getBoundingClientRect()
        const direction = event.clientX - bounds.left < bounds.width / 2 ? -1 : 1
        const time = event.timeStamp
        const double = time - lastTap.time < 300 && direction === lastTap.side
        if (double || (time < tapsJumpUntil && direction === side)) {
            lastTap = { time: -Infinity, side: 0 }
            tapsJumpUntil = time + 700
            jump(direction)
        } else {
            lastTap = { time, side: direction }
        }
    })
    player.addEventListener("dispose", () => clearTimeout(hide), { once: true })
    return (next: Translate) => {
        translate = next
    }
}

// The playback frame rate in the bottom left corner of the picture, where exported videos carry the watermark.
// It shows only while the chart plays, never in an export.
function fpsCounter(canvas: HTMLCanvasElement, player: WatchPreview): FpsCounterToggle {
    const counter = document.createElement("div")
    counter.className = "fps-counter"
    counter.setAttribute("part", "fps-counter")
    counter.setAttribute("aria-hidden", "true")
    counter.hidden = true
    // before the controls, so their panels open over it
    canvas.after(counter)
    let enabled = getFpsCounterPreference()
    let timer: ReturnType<typeof setInterval> | undefined
    const refresh = () => {
        clearInterval(timer)
        counter.hidden = true
        if (!enabled || player.paused) return
        // it appears once there is a second of frames to count
        timer = setInterval(() => {
            counter.textContent = `${Math.round(player.frameRate)} FPS`
            counter.hidden = false
        }, 500)
    }
    player.addEventListener("play", refresh)
    player.addEventListener("pause", refresh)
    player.addEventListener("dispose", () => clearInterval(timer), { once: true })
    refresh()
    return {
        get enabled() {
            return enabled
        },
        set(value: boolean) {
            enabled = value
            setFpsCounterPreference(value)
            refresh()
        },
    }
}

function parseTime(text: string) {
    const match = /^\s*(-)?(?:(\d+):)?(\d+(?:[.,]\d*)?)\s*$/.exec(text)
    if (!match) return NaN
    const seconds = Number(match[2] ?? 0) * 60 + Number(match[3].replace(",", "."))
    return match[1] ? -seconds : seconds
}

// tapping the time readout lets the viewer type a time to go to, as m:ss or seconds
function editTime(display: HTMLOutputElement, player: WatchPreview, translate: () => Translate) {
    display.tabIndex = 0
    display.setAttribute("role", "button")
    display.style.cursor = "text"
    const open = (event: Event) => {
        event.preventDefault()
        if (player.isExporting) return
        const field = document.createElement("input")
        field.type = "text"
        field.inputMode = "decimal"
        field.className = "value-input"
        field.setAttribute("part", "time-input")
        field.setAttribute("aria-label", translate()("seekTo"))
        const time = player.currentTime
        const seconds = Math.abs(time)
        field.value = `${time < 0 ? "-" : ""}${Math.floor(seconds / 60)}:${(seconds % 60).toFixed(2).padStart(5, "0")}`
        field.style.width = `${Math.max(6, field.value.length)}ch`
        let done = false
        const close = (commit: boolean) => {
            if (done) return
            done = true
            const value = parseTime(field.value)
            if (commit && Number.isFinite(value)) void player.seek(value)
            field.replaceWith(display)
            display.focus()
        }
        field.addEventListener("keydown", key => {
            if (key.key === "Enter") close(true)
            else if (key.key === "Escape") close(false)
        })
        field.addEventListener("blur", () => close(true))
        display.replaceWith(field)
        field.focus()
        field.select()
    }
    display.addEventListener("click", open)
    display.addEventListener("keydown", key => {
        if (key.key === "Enter" || key.key === " ") open(key)
    })
}

function createExport(player: WatchPreview, translate: Translate) {
    const details = document.createElement("details")
    details.className = "export settings"
    const summary = document.createElement("summary")
    summary.setAttribute("part", "export-toggle")
    const form = document.createElement("form")
    form.className = "settings-panel"
    form.setAttribute("part", "settings-panel export-panel")
    const row = (input: HTMLElement, part: string) => {
        const label = document.createElement("label")
        label.setAttribute("part", "settings-row")
        const name = document.createElement("span")
        name.setAttribute("part", "settings-label")
        input.setAttribute("part", `settings-input settings-select ${part}`)
        label.append(name, input)
        return { label, name }
    }
    const resolution = document.createElement("select")
    resolution.append(...exportHeights.map(height => new Option(height === 2160 ? "2160p (4K)" : `${height}p`, String(height))))
    resolution.value = "1080"
    const rate = document.createElement("select")
    rate.append(new Option("60 fps", "60"), new Option("30 fps", "30"))
    const resolutionRow = row(resolution, "export-resolution")
    const rateRow = row(rate, "export-fps")
    const group = document.createElement("fieldset")
    group.setAttribute("part", "settings-group")
    group.append(resolutionRow.label, rateRow.label)
    const progress = document.createElement("progress")
    progress.setAttribute("part", "export-progress")
    progress.max = 1
    progress.hidden = true
    const status = document.createElement("div")
    status.setAttribute("role", "status")
    status.setAttribute("part", "settings-note export-status")
    const error = document.createElement("div")
    error.setAttribute("role", "alert")
    error.setAttribute("part", "settings-error")
    const start = document.createElement("button")
    start.type = "submit"
    start.setAttribute("part", "settings-apply export-start")
    const cancel = document.createElement("button")
    cancel.type = "button"
    cancel.hidden = true
    cancel.setAttribute("part", "export-cancel")
    const link = document.createElement("a")
    link.setAttribute("part", "export-download")
    link.hidden = true
    form.append(group, progress, status, error, start, cancel, link)
    details.append(summary, form)
    let url = ""
    let running = false
    const release = () => {
        if (url) URL.revokeObjectURL(url)
        url = ""
        link.hidden = true
    }
    cancel.addEventListener("click", () => player.cancelExport())
    form.addEventListener("submit", async event => {
        event.preventDefault()
        if (running) return
        running = true
        release()
        error.textContent = status.textContent = ""
        start.hidden = true
        cancel.hidden = false
        group.disabled = true
        progress.hidden = false
        progress.value = 0
        const height = Number(resolution.value), fps = Number(rate.value)
        try {
            const result = await player.exportVideo({ height, fps, onProgress: value => { progress.value = value } })
            url = URL.createObjectURL(result.blob)
            link.href = url
            link.download = `chart-${height}p${fps}.mp4`
            link.hidden = false
            status.textContent = translate(result.audio ? "exportDone" : "exportNoAudio")
            player.dispatchEvent(new CustomEvent("videoexport", { detail: result }))
            link.click()
        } catch (reason) {
            if (!(reason instanceof DOMException && reason.name === "AbortError")) {
                error.textContent = `${translate("exportFailed")}: ${reason instanceof Error ? reason.message : String(reason)}`
            }
        } finally {
            running = false
            start.hidden = false
            cancel.hidden = true
            group.disabled = false
            progress.hidden = true
        }
    })
    player.addEventListener("dispose", release, { once: true })
    const localize = (next: Translate) => {
        translate = next
        summary.textContent = translate("exportVideo")
        form.setAttribute("aria-label", translate("exportVideo"))
        resolutionRow.name.textContent = translate("exportResolution")
        rateRow.name.textContent = translate("exportFrameRate")
        start.textContent = translate("exportStart")
        cancel.textContent = translate("exportCancel")
        link.textContent = translate("exportSave")
    }
    localize(translate)
    return { element: details, localize }
}
