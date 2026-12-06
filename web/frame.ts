import type { AudioEvent, WatchDraw, WatchFrame, WatchTouch } from "./types.js"

// The layout `Frame::encode` in src/runtime.rs writes.
export const FRAME_HEADER = 16
export const DRAW_STRIDE = 20
export const PARTICLE_DRAW_STRIDE = 13
const AUDIO_STRIDE = 5
const PARTICLE_STRIDE = 13
const EDGES = ["", "B", "BT", "L", "LR", "R", "T"]
const AUDIO_OPS = ["play", "loop", "stop"] as const
const PARTICLE_OPS = ["spawn", "move", "destroy"] as const

const list = (data: Float32Array, start: number, length: number) => Array.from(data.subarray(start, start + length))

/**
 * A Watch frame read straight from the runtime's float32 output. The renderer reads `data` at the
 * offsets below; the `WatchFrame` fields are only built when something asks for them.
 */
export class FrameData implements WatchFrame {
    readonly projective: boolean
    readonly drawCount: number
    readonly particleDrawCount: number
    readonly backgroundAt = FRAME_HEADER
    readonly skinTransformAt: number
    readonly particleTransformAt: number
    readonly drawsAt: number
    readonly particleDrawsAt: number
    private readonly audioAt: number
    private readonly particlesAt: number
    private readonly touchesAt: number
    private readonly counts: number[]
    private cache: Partial<WatchFrame> = {}

    constructor(readonly data: Float32Array, touches?: WatchTouch[]) {
        const header = data.subarray(0, FRAME_HEADER)
        if (header[0] !== 1) throw new Error("The preview WASM sent a frame in an unknown format")
        this.projective = header[1] !== 0
        this.drawCount = header[2]
        this.particleDrawCount = header[3]
        this.counts = Array.from(header)
        this.skinTransformAt = this.backgroundAt + header[8]
        this.particleTransformAt = this.skinTransformAt + header[9]
        this.drawsAt = this.particleTransformAt + header[10]
        this.particleDrawsAt = this.drawsAt + this.drawCount * DRAW_STRIDE
        this.audioAt = this.particleDrawsAt + this.particleDrawCount * PARTICLE_DRAW_STRIDE
        this.particlesAt = this.audioAt + header[4] * AUDIO_STRIDE
        this.touchesAt = this.particlesAt + header[5] * PARTICLE_STRIDE
        if (this.touchesAt + header[7] > data.length) throw new Error("The preview WASM sent a truncated frame")
        if (touches) this.cache.touches = touches
    }

    static from(bytes: Uint8Array<ArrayBuffer>) {
        const aligned = bytes.byteOffset % 4 === 0 ? bytes : bytes.slice()
        return new FrameData(new Float32Array(aligned.buffer, aligned.byteOffset, aligned.byteLength >> 2))
    }

    /** Packs a plain frame object, as the runtime would. Missing lists are empty and transforms default to identity. */
    static encode(frame: Partial<WatchFrame>) {
        const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]
        const background = frame.background ?? [], skin = frame.skinTransform ?? identity
        const particle = frame.particleTransform ?? identity
        const draws = frame.draws ?? [], particleDraws = frame.particleDraws ?? []
        const audio = frame.audio ?? [], particles = frame.particles ?? [], touches = frame.touches ?? []
        const touchLength = touches.reduce((sum, touch) => sum + 5 + touch.trail.length * 3, 0)
        const out: number[] = [1, frame.projective ? 1 : 0, draws.length, particleDraws.length, audio.length, particles.length,
            touches.length, touchLength, background.length, skin.length, particle.length, 0, 0, 0, 0, 0]
        out.push(...background, ...skin, ...particle)
        const quad = (values: ArrayLike<number>, length: number) => {
            for (let i = 0; i < length; i++) out.push(values[i] ?? 0)
        }
        for (const draw of draws) {
            out.push(draw.sprite, draw.alpha)
            quad(draw.quad, 8)
            quad(draw.z ?? [], 4)
            const curve = draw.curve
            out.push(curve ? Math.max(0, EDGES.indexOf(curve[0])) : 0, curve ? curve[1] : 0)
            quad(curve ? curve[2] : [], 4)
        }
        for (const draw of particleDraws) {
            out.push(draw.sprite)
            quad(draw.quad, 8)
            quad(draw.color ?? [1, 1, 1], 3)
            out.push(draw.alpha)
        }
        for (const event of audio) out.push(AUDIO_OPS.indexOf(event.op), event.clip, event.time, event.distance, event.handle)
        for (const event of particles) {
            out.push(PARTICLE_OPS.indexOf(event.op), event.effect, event.handle)
            quad(event.quad, 8)
            out.push(event.duration, event.looped ? 1 : 0)
        }
        for (const touch of touches) {
            out.push(touch.x, touch.y, touch.alpha, touch.scale, touch.trail.length)
            for (const point of touch.trail) out.push(point[0], point[1], point[2])
        }
        return new FrameData(Float32Array.from(out))
    }

    // the same frame with the tap indicators drawn again
    withTouches(touches: WatchTouch[]) {
        return new FrameData(this.data, touches)
    }

    get background() {
        return this.cache.background ??= list(this.data, this.backgroundAt, this.counts[8])
    }

    get skinTransform() {
        return this.cache.skinTransform ??= list(this.data, this.skinTransformAt, this.counts[9])
    }

    get particleTransform() {
        return this.cache.particleTransform ??= list(this.data, this.particleTransformAt, this.counts[10])
    }

    get draws(): WatchDraw[] {
        return this.cache.draws ??= Array.from({ length: this.drawCount }, (_, i) => {
            const at = this.drawsAt + i * DRAW_STRIDE
            const d = this.data
            const draw: WatchDraw = { sprite: d[at], quad: list(d, at + 2, 8), z: list(d, at + 10, 4), alpha: d[at + 1] }
            const edge = EDGES[d[at + 14]]
            if (edge) draw.curve = [edge, d[at + 15], list(d, at + 16, 4)]
            return draw
        })
    }

    get particleDraws(): WatchFrame["particleDraws"] {
        return this.cache.particleDraws ??= Array.from({ length: this.particleDrawCount }, (_, i) => {
            const at = this.particleDrawsAt + i * PARTICLE_DRAW_STRIDE
            const d = this.data
            return { sprite: d[at], quad: list(d, at + 1, 8), color: list(d, at + 9, 3), alpha: d[at + 12] }
        })
    }

    get audio(): AudioEvent[] {
        return this.cache.audio ??= Array.from({ length: this.counts[4] }, (_, i) => {
            const at = this.audioAt + i * AUDIO_STRIDE
            const d = this.data
            return { op: AUDIO_OPS[d[at]], clip: d[at + 1], time: d[at + 2], distance: d[at + 3], handle: d[at + 4] }
        })
    }

    get particles(): WatchFrame["particles"] {
        return this.cache.particles ??= Array.from({ length: this.counts[5] }, (_, i) => {
            const at = this.particlesAt + i * PARTICLE_STRIDE
            const d = this.data
            return {
                op: PARTICLE_OPS[d[at]], effect: d[at + 1], handle: d[at + 2],
                quad: list(d, at + 3, 8), duration: d[at + 11], looped: d[at + 12] !== 0,
            }
        })
    }

    get touches(): WatchTouch[] {
        if (this.cache.touches) return this.cache.touches
        const touches: WatchTouch[] = []
        const d = this.data
        let at = this.touchesAt
        for (let i = 0; i < this.counts[6]; i++) {
            const count = d[at + 4]
            const trail: WatchTouch["trail"] = []
            for (let j = 0; j < count; j++) {
                const point = at + 5 + j * 3
                trail.push([d[point], d[point + 1], d[point + 2]])
            }
            touches.push({ x: d[at], y: d[at + 1], alpha: d[at + 2], scale: d[at + 3], trail })
            at += 5 + count * 3
        }
        return this.cache.touches = touches
    }

    get hasTouches() {
        return this.cache.touches ? this.cache.touches.length > 0 : this.counts[6] > 0
    }

    // a plain copy, as the frame event used to deliver
    toJSON(): WatchFrame {
        const { draws, particles, particleDraws, audio, background, skinTransform, particleTransform, projective, touches } = this
        return { draws, particles, particleDraws, audio, background, skinTransform, particleTransform, projective, touches }
    }
}
