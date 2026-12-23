export type Binary = string | URL | Uint8Array | ArrayBuffer | Blob

type ResourceValue = Binary | Request | Response

export type ResourceSource = ResourceValue | (() => ResourceValue | Promise<ResourceValue>)

export interface CreateOptions {
    worker?: Worker | false
    onProgress?: (value: number) => void
    renderer?: "auto" | "canvas2d"
    bgmVolume?: number
    sfxVolume?: number
    tapIndicators?: Partial<TapIndicators>
    /** Positions replay indicators in stage units. Omit or pass null to keep the recording unchanged. */
    touchTransform?: TouchTransform | null
    /** Recompute the transform on layout and option changes until a fixed transform is set. */
    touchLayout?: (context: TouchLayout) => TouchTransform | null
    /**
     * In a replay with recorded options, play it with the viewer's Watch options instead,
     * apart from the recorded speed. Defaults to the viewer's last choice, which is false until
     * they turn it on: the replay plays as recorded.
     */
    overrideReplayOptions?: boolean
    /**
     * Remember the viewer's override choice in this browser, so later replays start the same way.
     * Defaults to true. Pass false when the site stores it itself.
     */
    rememberReplayOverride?: boolean
    /**
     * Keep the engine's worker for the next player when this one is disposed, so a chart with the
     * same engine loads without reading the engine again. A kept worker that no player takes is
     * stopped after a minute. Defaults to true.
     */
    reuseEngine?: boolean
    /**
     * The most device pixels to draw per CSS pixel. Phones with 3× screens draw far fewer pixels at
     * 2 with little visible difference. Defaults to no limit, the screen's own ratio.
     */
    maxPixelRatio?: number
    /**
     * Smooth the edges of sprites with WebGL multisampling. Phones with dense screens draw faster
     * without it and show little difference. Defaults to true.
     */
    antialias?: boolean
    /**
     * Draw in the engine's worker with OffscreenCanvas where the browser supports it, so a busy page
     * does not hold up frames. The page cannot read the canvas's pixels then. Defaults to true; the
     * player draws on the page where the browser cannot draw in a worker.
     */
    offscreen?: boolean
    /**
     * Lay the stage out again when the canvas's aspect ratio changes, such as when a phone turns, once its
     * size has held for a moment. Playback pauses while the chart is recalculated, then continues from the
     * same point. Defaults to false: the first layout is scaled to fit, with black bars.
     */
    relayout?: boolean
    /** Marks engine options that only apply in Watch or only in replays. Defaults to both modes. */
    optionModes?: Record<string, OptionMode>
}

/** Where an engine option has an effect: `watch` for autoplay only, `replay` for replays only. */
export type OptionMode = "watch" | "replay" | "both"

/** DOMMatrix order, in units of half the stage height with positive y pointing up. */
export type TouchTransform = readonly [a: number, b: number, c: number, d: number, e: number, f: number]

export interface TouchLayout {
    recordedAspect: number
    aspect: number
    recordedOptions: Readonly<Record<string, number>> | null
    options: Readonly<Record<string, number>>
    levelArchetypes: readonly string[]
}

export type TapIndicatorSkin = "sonolus" | "thin" | "glow" | "filled" | "dot" | "solid"

export interface TapIndicators {
    enabled: boolean
    skin: TapIndicatorSkin
    size: number
    opacity: number
    color: string
    outline: string
    motion: "recorded" | "smooth"
    trail: number
    trailStyle: "even" | "taper" | "fade" | "taperFade" | "off"
    release: "none" | "fade" | "shrink" | "expand"
}

export interface MountOptions extends CreateOptions {
    controls?: boolean
    settings?: boolean
    locale?: string
    /** Shows a video export button where the browser can encode video. Off by default, so the controls keep their layout. */
    exportVideo?: boolean
}

export interface AtlasSource {
    data: ResourceSource
    texture: ResourceSource
}

export interface EffectSource {
    data: ResourceSource
    audio: ResourceSource
}

export interface BackgroundSource {
    image: ResourceSource
    data?: ResourceSource
    configuration?: ResourceSource
}

export interface MvSource {
    /** The video file. Its sound is never played. */
    video: ResourceSource
    /** Seconds into the music at which the video starts. Defaults to 0. */
    offset?: number
}

export interface ReplaySource {
    data: ResourceSource
    configuration?: ResourceSource
    name?: string
}

export interface PreviewSource {
    watch: ResourceSource
    level: ResourceSource
    replay?: ResourceSource | ReplaySource | null
    configuration: ResourceSource
    rom?: ResourceSource
    skin?: AtlasSource
    particle?: AtlasSource
    effect?: EffectSource
    bgm?: ResourceSource
    background?: ResourceSource | BackgroundSource
    /** A music video shown in place of the background. */
    mv?: MvSource | null
    wasm?: ResourceSource
    /**
     * The runtime built for threads, which a cross-origin isolated page uses with `runtime.parallel`. Defaults
     * to the one next to this module.
     */
    wasmThreads?: ResourceSource
    runtime?: {
        /** Use the 64-bit interpreter for large charts. Disables shared threads. */
        memory64?: boolean
        /**
         * Compile the engine's callbacks to WebAssembly once it loads, which plays dense charts far faster.
         * Defaults to true.
         */
        jit?: boolean
        /**
         * Share each frame's parallel updates out between workers that each hold the chart, which plays dense
         * charts faster on devices with cores to spare. `true` picks how many from the device's cores and memory;
         * a number is how many to use, the engine's own worker included, up to 8. Needs no cross-origin isolation
         * headers. Defaults to false.
         */
        parallel?: boolean | number
        overrideReplay?: boolean
        duration?: number
        audioOffset?: number
        inputOffset?: number
        options?: Record<string, number>
    }
}

export interface WatchDraw {
    sprite: number
    quad: number[]
    z: number[]
    alpha: number
    curve?: [string, number, number[]]
}

export interface AudioEvent {
    op: "play" | "loop" | "stop"
    clip: number
    time: number
    handle: number
    distance: number
}

export interface WatchTouch {
    x: number
    y: number
    alpha: number
    scale: number
    trail: [x: number, y: number, age: number][]
}

export interface WatchFrame {
    draws: WatchDraw[]
    particles: Array<{ op: "spawn" | "move" | "destroy"; handle: number; effect: number; quad: number[]; duration: number; looped: boolean }>
    particleDraws: Array<{ sprite: number; quad: number[]; color: number[]; alpha: number }>
    audio: AudioEvent[]
    background: number[]
    skinTransform: number[]
    particleTransform: number[]
    projective: boolean
    touches: WatchTouch[]
}

export interface EngineOptions extends NonNullable<PreviewSource["runtime"]> {
    skin: string[]
    particle: string[]
    effect: string[]
}

interface EngineOptionBase {
    name: string
    title?: string
    description?: string
    category?: string
    def: number
}

export type EngineOption = EngineOptionBase & (
    | { type: "slider"; min: number; max: number; step: number }
    | { type: "toggle" }
    | { type: "select"; values: string[] }
)

export interface EngineConfiguration {
    options?: EngineOption[]
    optionCategories?: { name: string; title: string }[]
}

export interface EngineMetadata {
    duration: number
    bgmOffset: number
    audio: AudioEvent[]
    hapticTimes?: number[]
    optionUsage?: boolean[]
    replayOptions?: number[]
    recordedOptions?: number[]
    touches?: boolean
    recordedAspect?: number
    levelArchetypes?: string[]
}

type Corner = `${"x" | "y"}${1 | 2 | 3 | 4}`

export type SpriteTransform = Partial<Record<Corner, Partial<Record<Corner | "c", number>>>>

export interface AtlasSprite {
    name: string
    x: number
    y: number
    w: number
    h: number
    transform?: SpriteTransform
}

export interface AtlasData {
    width: number
    height: number
    interpolation?: boolean
    sprites: AtlasSprite[]
}

export interface ParticleAtlasData extends AtlasData {
    effects: { name: string }[]
}

export type TextureImage = ImageBitmap | HTMLImageElement | HTMLCanvasElement | OffscreenCanvas

export interface Atlas<T extends AtlasData = AtlasData> {
    data: T
    image: TextureImage
}
