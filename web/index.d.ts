export type Binary = string | URL | Uint8Array | ArrayBuffer | Blob

export interface PreviewSource {
    watch: Binary
    level: Binary
    configuration: Binary
    rom?: Binary
    skin?: { data: Binary; texture: Binary }
    particle?: { data: Binary; texture: Binary }
    effect?: { data: Binary; audio: Binary }
    bgm?: Binary
    background?: Binary
    wasm?: string | URL
    runtime?: {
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

export interface WatchFrame {
    draws: WatchDraw[]
    particles: Array<{ op: "spawn" | "move" | "destroy"; handle: number; effect: number; quad: number[]; duration: number; looped: boolean }>
    particleDraws: Array<{ sprite: number; quad: number[]; color: number[]; alpha: number }>
    audio: Array<{ op: "play" | "loop" | "stop"; clip: number; time: number; handle: number; distance: number }>
    background: number[]
    skinTransform: number[]
    particleTransform: number[]
    projective: boolean
}

export class WatchPreview extends EventTarget {
    static create(canvas: HTMLCanvasElement, source: PreviewSource): Promise<WatchPreview>
    private constructor()
    readonly canvas: HTMLCanvasElement
    readonly duration: number
    readonly currentTime: number
    readonly paused: boolean
    muted: boolean
    play(): Promise<void>
    pause(): void
    seek(time: number): void
    dispose(): void
}

export function mountWatchPreview(container: HTMLElement, source: PreviewSource): Promise<WatchPreview>
