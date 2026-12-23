import { context2d, createCanvas } from "./canvas.js"
import type { AnyCanvas, Region } from "./canvas.js"
import type { TapIndicators, TapIndicatorSkin, TouchLayout, TouchTransform, WatchTouch } from "./types.js"

export function resolveTouchTransform(value: TouchTransform | null): TouchTransform | null {
    if (value === null) return null
    if (!Array.isArray(value) || value.length !== 6 || !Array.from(value).every(Number.isFinite)) {
        throw new TypeError("Touch transform must contain six finite numbers")
    }
    return [value[0], value[1], value[2], value[3], value[4], value[5]]
}

export function nextRushTouchTransform({
    recordedOptions, options, recordedAspect, aspect, levelArchetypes, hasStageTransforms,
}: Omit<TouchLayout, "levelArchetypes"> & { levelArchetypes?: readonly string[]; hasStageTransforms?: boolean }): TouchTransform {
    const locked = options["#STAGE_ASPECTRATIO_LOCK"] || (hasStageTransforms ?? levelArchetypes?.includes("StageTransformChange"))
    const flip = recordedOptions && Boolean(recordedOptions["#MIRROR"]) !== Boolean(options["#MIRROR"]) ? -1 : 1
    if (!locked) return [flip * aspect / recordedAspect, 0, 0, 1, 0, 0]
    const scale = Math.min(aspect, 16 / 9) / Math.min(recordedAspect, 16 / 9)
    return [flip * scale, 0, 0, scale, 0, 0]
}

export const defaultTapIndicators: Readonly<TapIndicators> = Object.freeze({
    enabled: true,
    skin: "sonolus",
    size: 1,
    opacity: 0.5,
    color: "#ffffff",
    outline: "#000000",
    motion: "recorded",
    trail: 0,
    trailStyle: "even",
    release: "none",
})

type Choices = { readonly [K in "skin" | "motion" | "trailStyle" | "release"]: readonly TapIndicators[K][] }

export const tapIndicatorChoices: Choices = Object.freeze({
    skin: ["sonolus", "thin", "glow", "filled", "dot", "solid"],
    motion: ["recorded", "smooth"],
    trailStyle: ["even", "taper", "fade", "taperFade", "off"],
    release: ["none", "fade", "shrink", "expand"],
})

function choice<K extends keyof Choices>(key: K, value: unknown): TapIndicators[K] {
    if (!(tapIndicatorChoices[key] as readonly unknown[]).includes(value)) throw new TypeError(`Invalid tap indicator ${key}: ${String(value)}`)
    return value as TapIndicators[K]
}

function amount(key: string, value: unknown, min: number, max: number) {
    if (typeof value !== "number" || !Number.isFinite(value)) throw new TypeError(`Tap indicator ${key} must be a finite number`)
    return Math.min(max, Math.max(min, value))
}

function hex(key: string, value: unknown) {
    if (typeof value !== "string" || !/^#[0-9a-f]{6}$/i.test(value)) throw new TypeError(`Tap indicator ${key} must be a #rrggbb color`)
    return value.toLowerCase()
}

export function resolveTapIndicators(base: TapIndicators, changes: Partial<TapIndicators> = {}): TapIndicators {
    const value: Record<string, unknown> = { ...base }
    for (const [key, next] of Object.entries(changes)) if (next !== undefined) value[key] = next
    if (typeof value.enabled !== "boolean") throw new TypeError("Tap indicator enabled must be a boolean")
    return {
        enabled: value.enabled,
        skin: choice("skin", value.skin),
        size: amount("size", value.size, 0.1, 4),
        opacity: amount("opacity", value.opacity, 0, 1),
        color: hex("color", value.color),
        outline: hex("outline", value.outline),
        motion: choice("motion", value.motion),
        trail: amount("trail", value.trail, 0, 10),
        trailStyle: choice("trailStyle", value.trailStyle),
        release: choice("release", value.release),
    }
}

interface Pen {
    ctx: CanvasRenderingContext2D
    s: number
    color: string
    outline: string
    alpha: number
}

interface Skin {
    radius: number
    trail: [half: number, key: "color" | "outline"][]
    halo?: boolean
    glow?: boolean
    cover?: boolean
    ring(pen: Pen, x: number, y: number, s: number): void
}

interface TrailPoint {
    age: number
    x: number
    y: number
}

// radii and trail half widths are in sonolus ui units, 800 to the screen height
const skins: Record<TapIndicatorSkin, Skin> = {
    sonolus: { radius: 39.7, trail: [[6, "outline"], [4, "color"]], ring: (pen, x, y, s) => {
        annulus(pen, x, y, 19.7 * s, 39.7 * s, pen.outline)
        annulus(pen, x, y, 24.7 * s, 34.7 * s, pen.color)
    } },
    thin: { radius: 36, halo: true, trail: [[3, "color"]], ring: (pen, x, y, s) => {
        circle(pen, x, y, 34 * s, pen.color, 4 * s)
    } },
    glow: { radius: 38, glow: true, trail: [[4, "color"]], ring: (pen, x, y, s) => {
        circle(pen, x, y, 28 * s, pen.color, 0, 0.25)
        circle(pen, x, y, 34 * s, pen.color, 6 * s)
    } },
    filled: { radius: 39, trail: [[6, "outline"], [4, "color"]], ring: (pen, x, y, s) => {
        circle(pen, x, y, 36 * s, pen.color, 0, 0.45)
        circle(pen, x, y, 36 * s, pen.color, 4 * s)
        circle(pen, x, y, 38.5 * s, pen.outline, 2 * s)
    } },
    dot: { radius: 14, trail: [[4.5, "outline"], [3, "color"]], ring: (pen, x, y, s) => {
        circle(pen, x, y, 14 * s, pen.outline)
        circle(pen, x, y, 11 * s, pen.color)
    } },
    solid: { radius: 30, cover: true, trail: [[5, "color"]], ring: (pen, x, y, s) => {
        circle(pen, x, y, 30 * s, pen.color)
    } },
}

function withAlpha(hex: string, alpha: number) {
    const n = parseInt(hex.slice(1), 16)
    return `rgba(${n >> 16 & 255},${n >> 8 & 255},${n & 255},${alpha})`
}

function annulus(pen: Pen, x: number, y: number, inner: number, outer: number, color: string) {
    const { ctx } = pen
    ctx.globalAlpha = pen.alpha
    ctx.beginPath()
    ctx.arc(x, y, outer, 0, Math.PI * 2)
    ctx.arc(x, y, inner, 0, Math.PI * 2, true)
    ctx.fillStyle = color
    ctx.fill()
}

// a width strokes the outline, no width fills the disc
function circle(pen: Pen, x: number, y: number, r: number, color: string, width = 0, alpha = 1) {
    const { ctx } = pen
    ctx.globalAlpha = Math.min(1, pen.alpha * alpha)
    ctx.beginPath()
    ctx.arc(x, y, Math.max(0, r), 0, Math.PI * 2)
    if (width) {
        ctx.lineWidth = width
        ctx.strokeStyle = color
        ctx.stroke()
    } else {
        ctx.fillStyle = color
        ctx.fill()
    }
}

function look(pen: Pen, skin: Skin) {
    const { ctx } = pen
    if (skin.halo) {
        ctx.shadowColor = withAlpha(pen.outline, 0.85)
        ctx.shadowBlur = 8 * pen.s
    }
    if (skin.glow) {
        ctx.globalCompositeOperation = "lighter"
        ctx.shadowColor = pen.color
        ctx.shadowBlur = 22 * pen.s
    }
}

function drawTrail(pen: Pen, skin: Skin, points: TrailPoint[], style: TapIndicators["trailStyle"]) {
    if (points.length < 2) return
    const { ctx } = pen
    const head = points[points.length - 1], tail = points[0]
    const length = points.reduce((sum, p, i) => i ? sum + Math.hypot(p.x - points[i - 1].x, p.y - points[i - 1].y) : 0, 0)
    const tapered = style === "taper" || style === "taperFade"
    const faded = style === "fade" || style === "taperFade"
    for (const [half, key] of skin.trail) {
        const color = pen[key], w = half * pen.s
        ctx.globalAlpha = pen.alpha
        let paint: string | CanvasGradient = color
        if (faded && length > 1) {
            paint = ctx.createLinearGradient(tail.x, tail.y, head.x, head.y)
            paint.addColorStop(0, withAlpha(color, 1 - tail.age))
            paint.addColorStop(1, withAlpha(color, 1 - head.age))
        }
        if (length < 0.5) {
            ctx.beginPath()
            ctx.arc(head.x, head.y, w * (tapered ? 1 - head.age : 1), 0, Math.PI * 2)
            ctx.fillStyle = faded ? withAlpha(color, 1 - head.age) : color
            ctx.fill()
            continue
        }
        if (!tapered) {
            ctx.beginPath()
            points.forEach((p, i) => i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y))
            ctx.lineCap = "round"
            ctx.lineJoin = "round"
            ctx.lineWidth = w * 2
            ctx.strokeStyle = paint
            ctx.stroke()
            continue
        }
        const left: [number, number][] = [], right: [number, number][] = []
        points.forEach((p, i) => {
            const a = points[Math.max(0, i - 1)], b = points[Math.min(points.length - 1, i + 1)]
            const dx = b.x - a.x, dy = b.y - a.y, n = Math.hypot(dx, dy) || 1
            const r = w * (1 - p.age)
            left.push([p.x - dy / n * r, p.y + dx / n * r])
            right.push([p.x + dy / n * r, p.y - dx / n * r])
        })
        const outline = [...left, ...right.reverse()]
        // the head circle has to wind the same way as the ribbon or the overlap cancels out
        const area = outline.reduce((sum, [x, y], i) => {
            const [nx, ny] = outline[(i + 1) % outline.length]
            return sum + x * ny - nx * y
        }, 0)
        ctx.beginPath()
        outline.forEach(([x, y], i) => i ? ctx.lineTo(x, y) : ctx.moveTo(x, y))
        ctx.closePath()
        ctx.moveTo(head.x + w * (1 - head.age), head.y)
        ctx.arc(head.x, head.y, w * (1 - head.age), 0, Math.PI * 2, area < 0)
        ctx.fillStyle = paint
        ctx.fill()
    }
}

// the layer's canvas grows in steps, so moving fingers rarely resize it
const LAYER_STEP = 64

export class TouchLayer {
    readonly canvas: AnyCanvas = createCanvas(LAYER_STEP, LAYER_STEP)
    private readonly ctx: CanvasRenderingContext2D

    constructor() {
        const ctx = context2d(this.canvas)
        if (!ctx) throw new Error("Could not create a Canvas 2D layer for tap indicators")
        this.ctx = ctx
    }

    /**
     * Draws the indicators in the viewport's pixels into a canvas that only covers them, so a phone
     * uploads a small texture each frame instead of one the size of the screen. Returns where the
     * canvas sits in the viewport and whether it adds light instead of covering, or null when
     * nothing shows.
     */
    draw(touches: readonly WatchTouch[], settings: TapIndicators, width: number, height: number, aspect: number,
        transform?: TouchTransform | null):
        (Region & { additive: boolean }) | null {
        const skin = skins[settings.skin]
        const s = height / 800 * settings.size
        const px = (x: number, y: number) =>
            ((transform ? transform[0] * x + transform[2] * y + transform[4] : x) / aspect + 1) / 2 * width
        const py = (x: number, y: number) =>
            (1 - (transform ? transform[1] * x + transform[3] * y + transform[5] : y)) / 2 * height
        // everything a touch draws stays within its ring, trail width and shadow
        const trailWidth = Math.max(0, ...skin.trail.map(([half]) => half)) * s
        const shadow = skin.glow ? 22 * s : skin.halo ? 8 * s : 0
        let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity
        for (const touch of touches) {
            const ring = s * touch.scale
            const pad = shadow * 2 + 6 * Math.max(s, ring) + 2
            const reach = skin.radius * ring + pad
            const x = px(touch.x, touch.y), y = py(touch.x, touch.y)
            left = Math.min(left, x - reach)
            right = Math.max(right, x + reach)
            top = Math.min(top, y - reach)
            bottom = Math.max(bottom, y + reach)
            if (settings.trailStyle === "off") continue
            for (const [tx, ty] of touch.trail) {
                const ox = px(tx, ty), oy = py(tx, ty), r = trailWidth + pad
                left = Math.min(left, ox - r)
                right = Math.max(right, ox + r)
                top = Math.min(top, oy - r)
                bottom = Math.max(bottom, oy + r)
            }
        }
        let x0 = Math.max(0, Math.floor(left)), y0 = Math.max(0, Math.floor(top))
        const x1 = Math.min(width, Math.ceil(right)), y1 = Math.min(height, Math.ceil(bottom))
        if (!(x1 > x0 && y1 > y0)) return null
        const { canvas, ctx } = this
        const w = Math.min(width, Math.ceil((x1 - x0) / LAYER_STEP) * LAYER_STEP)
        const h = Math.min(height, Math.ceil((y1 - y0) / LAYER_STEP) * LAYER_STEP)
        // Canvas 2D draws a shape cut by the canvas edge differently from one it draws whole, so the
        // layer never reaches past the viewport, where a full-size layer would end.
        x0 = Math.max(0, Math.min(x0, width - w))
        y0 = Math.max(0, Math.min(y0, height - h))
        if (canvas.width !== w || canvas.height !== h) {
            canvas.width = w
            canvas.height = h
        } else {
            ctx.setTransform(1, 0, 0, 1, 0, 0)
            ctx.clearRect(0, 0, w, h)
        }
        // whole-pixel offsets keep every drawn pixel where it was on a full-size layer
        ctx.setTransform(1, 0, 0, 1, -x0, -y0)
        for (const touch of touches) {
            const pen = { ctx, s, color: settings.color, outline: settings.outline, alpha: settings.opacity * touch.alpha }
            const x = px(touch.x, touch.y), y = py(touch.x, touch.y), ring = s * touch.scale
            ctx.save()
            look(pen, skin)
            // a solid disc hides the trail under it instead of showing it through
            if (skin.cover) {
                ctx.save()
                ctx.beginPath()
                ctx.rect(0, 0, width, height)
                ctx.arc(x, y, skin.radius * ring, 0, Math.PI * 2)
                ctx.clip("evenodd")
            }
            if (settings.trailStyle !== "off") {
                drawTrail(pen, skin, touch.trail.map(([x, y, age]) => ({ age, x: px(x, y), y: py(x, y) })), settings.trailStyle)
            }
            if (skin.cover) ctx.restore()
            skin.ring({ ...pen, s: ring }, x, y, ring)
            ctx.restore()
        }
        return { left: x0, top: y0, width: w, height: h, additive: Boolean(skin.glow) }
    }

    dispose() {
        this.canvas.width = 0
        this.canvas.height = 0
    }
}
