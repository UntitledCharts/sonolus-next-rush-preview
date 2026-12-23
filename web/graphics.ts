import { backgroundSize, composeBackground } from "./background.js"
import type { BackgroundTexture } from "./background.js"
import { CanvasSurface, QUAD_VERTICES, VERTEX_COMPONENTS, context2d } from "./canvas.js"
import type { AnyCanvas, BackdropImage, BackdropLayer, BatchKind, Region, Surface, TextureLayer, VertexArray, Viewport } from "./canvas.js"
import { TouchLayer } from "./touches.js"
import { DRAW_STRIDE, FrameData, PARTICLE_DRAW_STRIDE } from "./frame.js"
import type { Atlas, AtlasData, TapIndicators, TextureImage, TouchTransform, WatchFrame } from "./types.js"

type Mapping = "projective" | "bilinear" | "affine"

/** A premultiplied picture drawn at a place on the canvas, in its pixels. */
export interface Stamp {
    image: AnyCanvas
    left: number
    top: number
}
type TextureRegion = readonly [left: number, bottom: number, right: number, top: number]

interface BackgroundLayer {
    texture: TextureLayer
    width: number
    height: number
}

interface TextureAtlas {
    sprites: (CompiledSprite | undefined)[]
    texture: TextureLayer
}

const corners = ["x1", "y1", "x2", "y2", "x3", "y3", "x4", "y4"] as const
const indices = [0, 1, 2, 0, 2, 3]
const instanceComponents: Record<BatchKind, number> = { bilinear: 13, projective: 17, particle: 16 }
const indexedComponents: Record<BatchKind, number> = { bilinear: 15, projective: 6, particle: 8 }
type BatchLayout = "instanced" | "indexed" | "canvas"

function quadStride(layout: BatchLayout, kind: BatchKind) {
    if (layout === "instanced") return instanceComponents[kind]
    return QUAD_VERTICES * (layout === "indexed" ? indexedComponents[kind] : VERTEX_COMPONENTS)
}
const MAX_INDEXED_QUADS = Math.floor(0xffff / QUAD_VERTICES)
const backgroundUv: TextureRegion = [0, 1, 1, 0]
const overlayQuad = new Float64Array(8)
// How a bilinear quad can be mapped: 0 a parallelogram, whose texture coordinates interpolate
// exactly; 1 a quad with its top and bottom edges parallel, which needs no square root; 2 any quad.
const quadMode = `float quadMode(vec4 first, vec4 last) {
    vec2 e = last.zw - first.xy;
    vec2 f = first.zw - first.xy;
    vec2 g = last.xy - last.zw - f;
    float size = max(length(e), length(f));
    float bend = length(g);
    if (bend <= size * 1e-5) return 0.0;
    float slant = abs(e.x * f.y - e.y * f.x);
    return abs(g.x * e.y - g.y * e.x) <= bend * length(e) * 1e-5 && slant > size * size * 1e-6 ? 1.0 : 2.0;
}`
const vertexInstanced = (kind: BatchKind, modern: boolean) => `#version 300 es
${modern ? "" : "in float cornerId;"}
in vec4 firstPositions;
in vec4 lastPositions;
${kind === "projective" ? "in vec4 weights;" : ""}
in vec4 atlasBounds;
in float opacity;
${kind === "particle" ? "in vec3 rgb;" : ""}
${kind === "bilinear" ? quadMode : ""}
flat out vec4 blTl;
flat out vec4 trBr;
flat out vec4 bounds;
${kind === "bilinear" ? "flat out float mode;" : ""}
out vec2 screen;
out vec2 texCoord;
out vec4 tint;
void main() {
    int corner = ${modern ? "gl_VertexID" : "int(cornerId)"};
    ${kind === "bilinear" ? "mode = quadMode(firstPositions, lastPositions);" : ""}
    vec2 xy = corner == 0 ? firstPositions.xy
        : corner == 1 ? firstPositions.zw
        : corner == 2 ? lastPositions.xy : lastPositions.zw;
    gl_Position = vec4(xy, 0.0, ${kind === "projective"
        ? "corner == 0 ? weights.x : corner == 1 ? weights.y : corner == 2 ? weights.z : weights.w" : "1.0"});
    screen = xy;
    blTl = firstPositions;
    trBr = lastPositions;
    bounds = atlasBounds;
    texCoord = vec2(corner < 2 ? atlasBounds.x : atlasBounds.z,
        corner == 1 || corner == 2 ? atlasBounds.w : atlasBounds.y);
    tint = vec4(${kind === "particle" ? "rgb" : "vec3(1.0)"}, opacity);
}`
const fragmentBilinear = `#version 300 es
precision highp float;
uniform sampler2D atlas;
in vec4 tint;
in vec2 screen;
in vec2 texCoord;
flat in vec4 blTl;
flat in vec4 trBr;
flat in vec4 bounds;
flat in float mode;
out vec4 pixel;
float cross2(vec2 a, vec2 b) { return a.x * b.y - a.y * b.x; }
vec2 coordsAt(float v, vec2 e, vec2 f, vec2 g, vec2 p) {
    vec2 d = e + v * g;
    float u = dot(p - v * f, d) / max(dot(d, d), 1e-20);
    return vec2(u, v);
}
float error(vec2 uv) { return length(uv - clamp(uv, 0.0, 1.0)); }
vec2 inverseQuad() {
    vec2 e = trBr.zw - blTl.xy;
    vec2 f = blTl.zw - blTl.xy;
    vec2 g = trBr.xy - trBr.zw - f;
    vec2 p = screen - blTl.xy;
    float a = cross2(g, f), b = cross2(e, f) + cross2(p, g), c = cross2(p, e);
    float r = sqrt(max(0.0, b * b - 4.0 * a * c));
    float q = -0.5 * (b + (b < 0.0 ? -r : r));
    vec2 uv = coordsAt(abs(q) > 1e-15 ? c / q : 0.0, e, f, g, p);
    if (abs(a) > 1e-15) {
        vec2 second = coordsAt(q / a, e, f, g, p);
        if (error(second) < error(uv)) uv = second;
    }
    return clamp(uv, 0.0, 1.0);
}
// with the top and bottom edges parallel, v follows from one cross product
vec2 inverseTrapezoid() {
    vec2 e = trBr.zw - blTl.xy;
    vec2 f = blTl.zw - blTl.xy;
    vec2 g = trBr.xy - trBr.zw - f;
    vec2 p = screen - blTl.xy;
    return clamp(coordsAt(cross2(p, e) / cross2(f, e), e, f, g, p), 0.0, 1.0);
}
void main() {
    vec2 uv = mode < 0.5 ? texCoord
        : mix(bounds.xy, bounds.zw, mode < 1.5 ? inverseTrapezoid() : inverseQuad());
    pixel = texture(atlas, uv) * tint;
}`

const fragmentProjective = `#version 300 es
precision highp float;
uniform sampler2D atlas;
in vec2 texCoord;
in vec4 tint;
out vec4 pixel;
void main() { pixel = texture(atlas, texCoord) * tint; }`
const blend = (a: number, b: number, t: number) => a + (b - a) * t

// Drawing runs for every sprite on every frame, so it works on these reused buffers instead of
// allocating arrays, which keeps garbage collection from pausing playback on phones.
const skinQuad = new Float64Array(8)
const screenQuad = new Float64Array(8)
const segmentQuad = new Float64Array(8)
const weightBuffer = new Float64Array(4)
const unitWeights: ArrayLike<number> = new Float64Array([1, 1, 1, 1])

// Affine part of a 4x4 transform: x' = xx x + xy y + tx, y' = yx x + yy y + ty
interface Affine { xx: number; xy: number; tx: number; yx: number; yy: number; ty: number }
const affine = (matrix: ArrayLike<number>, at = 0): Affine => ({
    xx: matrix[at], xy: matrix[at + 1], tx: matrix[at + 3], yx: matrix[at + 4], yy: matrix[at + 5], ty: matrix[at + 7],
})

/** A sprite's atlas rectangle in texture coordinates and its skin transform as coefficient rows. */
export interface CompiledSprite {
    x: number
    y: number
    w: number
    h: number
    // 8 rows of 8 corner coefficients and a constant, or null for the identity
    transform: Float64Array | null
}

export function compileSprites(atlas: AtlasData): (CompiledSprite | undefined)[] {
    return atlas.sprites.map(sprite => {
        if (!sprite) return undefined
        let transform: Float64Array | null = null
        const matrix = sprite.transform
        if (matrix) {
            transform = new Float64Array(72)
            corners.forEach((corner, index) => {
                const row = matrix[corner]
                const at = index * 9
                if (!row) {
                    transform![at + index] = 1
                    return
                }
                corners.forEach((term, i) => { transform![at + i] = row[term] ?? 0 })
                transform![at + 8] = row.c ?? 0
            })
        }
        return { x: sprite.x / atlas.width, y: sprite.y / atlas.height, w: sprite.w / atlas.width, h: sprite.h / atlas.height, transform }
    })
}

function applySkinTransform(source: ArrayLike<number>, at: number, transform: Float64Array | null, out: Float64Array) {
    if (!transform) {
        for (let i = 0; i < 8; i++) out[i] = source[at + i]
        return
    }
    for (let row = 0; row < 8; row++) {
        const r = row * 9
        let sum = transform[r + 8]
        for (let i = 0; i < 8; i++) sum += transform[r + i] * source[at + i]
        out[row] = sum
    }
}

function projectiveWeights(quad: ArrayLike<number>): ArrayLike<number> {
    const ax = quad[0], ay = quad[1], bx = quad[2], by = quad[3], cx = quad[4], cy = quad[5], dx = quad[6], dy = quad[7]
    const x = cx - ax, y = cy - ay, u = dx - bx, v = dy - by
    const startX = bx - ax, startY = by - ay
    const determinant = x * v - y * u
    if (Math.abs(determinant) < 1e-10) return unitWeights
    const t = (startX * v - startY * u) / determinant
    const p = (startX * y - startY * x) / determinant
    if (t <= 0 || t >= 1 || p <= 0 || p >= 1) return unitWeights
    weightBuffer[0] = 2 * (1 - t)
    weightBuffer[1] = 2 * (1 - p)
    weightBuffer[2] = 2 * t
    weightBuffer[3] = 2 * p
    return weightBuffer
}

class VertexBatch {
    private data: VertexArray
    private length = 0
    private stride: number
    private kind: BatchKind = "projective"

    constructor(private readonly layout: BatchLayout) {
        this.stride = quadStride(layout, this.kind)
        this.data = layout === "canvas" ? new Float64Array(this.stride) : new Float32Array(this.stride)
    }

    reset(kind: BatchKind = "projective") {
        this.length = 0
        this.kind = kind
        this.stride = quadStride(this.layout, kind)
    }

    vertices() {
        return this.data.subarray(0, this.length)
    }

    quad(screen: ArrayLike<number>, left: number, bottom: number, right: number, top: number,
        r: number, g: number, b: number, a: number, weights: ArrayLike<number>, bilinear: boolean) {
        const end = this.length + this.stride
        if (end > this.data.length) {
            const size = Math.max(end, this.data.length * 2)
            const next = this.layout === "canvas" ? new Float64Array(size) : new Float32Array(size)
            next.set(this.data.subarray(0, this.length))
            this.data = next
        }

        const data = this.data
        const x0 = screen[0], y0 = screen[1], x1 = screen[2], y1 = screen[3]
        const x2 = screen[4], y2 = screen[5], x3 = screen[6], y3 = screen[7]
        let offset = this.length
        if (this.layout === "instanced") {
            let attributes = offset + 8
            if (this.kind === "projective") {
                for (let i = 0; i < QUAD_VERTICES; i++) {
                    const w = weights[i]
                    data[offset + 2 * i] = screen[2 * i] * w
                    data[offset + 2 * i + 1] = screen[2 * i + 1] * w
                    data[attributes + i] = w
                }
                attributes += 4
            } else {
                for (let i = 0; i < 8; i++) data[offset + i] = screen[i]
            }
            data[attributes] = left
            data[attributes + 1] = bottom
            data[attributes + 2] = right
            data[attributes + 3] = top
            data[attributes + 4] = a
            if (this.kind === "particle") {
                data[attributes + 5] = r
                data[attributes + 6] = g
                data[attributes + 7] = b
            }
            this.length = end
            return
        }
        if (this.layout === "indexed") {
            const stride = indexedComponents[this.kind]
            for (let i = 0; i < QUAD_VERTICES; i++, offset += stride) {
                const x = screen[i * 2], y = screen[i * 2 + 1]
                if (this.kind === "bilinear") {
                    data[offset] = x
                    data[offset + 1] = y
                    data[offset + 2] = a
                    for (let j = 0; j < 8; j++) data[offset + 3 + j] = screen[j]
                    data[offset + 11] = left
                    data[offset + 12] = bottom
                    data[offset + 13] = right
                    data[offset + 14] = top
                } else if (this.kind === "projective") {
                    const w = weights[i]
                    data[offset] = x * w
                    data[offset + 1] = y * w
                    data[offset + 2] = w
                    data[offset + 3] = i < 2 ? left : right
                    data[offset + 4] = i === 1 || i === 2 ? top : bottom
                    data[offset + 5] = a
                } else {
                    data[offset] = x
                    data[offset + 1] = y
                    data[offset + 2] = i < 2 ? left : right
                    data[offset + 3] = i === 1 || i === 2 ? top : bottom
                    data[offset + 4] = a
                    data[offset + 5] = r
                    data[offset + 6] = g
                    data[offset + 7] = b
                }
            }
            this.length = end
            return
        }
        for (let i = 0; i < QUAD_VERTICES; i++) {
            const w = weights[i]
            data[offset] = screen[i * 2] * w
            data[offset + 1] = screen[i * 2 + 1] * w
            data[offset + 2] = 0
            data[offset + 3] = w
            data[offset + 4] = i < 2 ? left : right
            data[offset + 5] = i === 1 || i === 2 ? top : bottom
            data[offset + 6] = r
            data[offset + 7] = g
            data[offset + 8] = b
            data[offset + 9] = a
            data[offset + 10] = x0
            data[offset + 11] = y0
            data[offset + 12] = x1
            data[offset + 13] = y1
            data[offset + 14] = x2
            data[offset + 15] = y2
            data[offset + 16] = x3
            data[offset + 17] = y3
            data[offset + 18] = left
            data[offset + 19] = bottom
            data[offset + 20] = right
            data[offset + 21] = top
            data[offset + 22] = Number(bilinear)
            offset += VERTEX_COMPONENTS
        }
        this.length = end
    }
}

function quadVertices(out: VertexBatch, quad: ArrayLike<number>, left: number, bottom: number, right: number, top: number,
    r: number, g: number, b: number, a: number, aspect: number, mapping: Mapping) {
    const x0 = quad[0], y0 = quad[1], x1 = quad[2], y1 = quad[3], x2 = quad[4], y2 = quad[5], x3 = quad[6], y3 = quad[7]
    if (!(Number.isFinite(x0) && Number.isFinite(y0) && Number.isFinite(x1) && Number.isFinite(y1)
        && Number.isFinite(x2) && Number.isFinite(y2) && Number.isFinite(x3) && Number.isFinite(y3))) return
    if (Math.min(x0, x1, x2, x3) > aspect || Math.max(x0, x1, x2, x3) < -aspect
        || Math.min(y0, y1, y2, y3) > 1 || Math.max(y0, y1, y2, y3) < -1) return
    const weights = mapping === "projective" ? projectiveWeights(quad) : unitWeights
    const screen = screenQuad
    screen[0] = x0 / aspect
    screen[1] = y0
    screen[2] = x1 / aspect
    screen[3] = y1
    screen[4] = x2 / aspect
    screen[5] = y2
    screen[6] = x3 / aspect
    screen[7] = y3
    out.quad(screen, left, bottom, right, top, r, g, b, a, weights, mapping === "bilinear")
}

function quadAspect(quad: ArrayLike<number>) {
    const dx = quad[6] - quad[0], dy = quad[3] - quad[1]
    const width = quad[7] === quad[1] ? Math.abs(dx) : Math.hypot(dx, quad[7] - quad[1])
    const height = quad[2] === quad[0] ? Math.abs(dy) : Math.hypot(quad[2] - quad[0], dy)
    const aspect = width / height
    return aspect > 0 && Number.isFinite(aspect) ? aspect : 0
}

function cover(quad: ArrayLike<number>, image: number): TextureRegion {
    const target = quadAspect(quad) || image
    const u = image > target ? (1 - target / image) / 2 : 0
    const v = image < target ? (1 - image / target) / 2 : 0
    return [u, 1 - v, 1 - u, v]
}

function backdropSize(image: BackdropImage): [number, number] {
    if ("videoWidth" in image) return [image.videoWidth, image.videoHeight]
    if ("displayWidth" in image) return [image.displayWidth, image.displayHeight]
    return [image.width, image.height]
}

function transformQuad(quad: Float64Array, m: Affine, out: Float64Array) {
    for (let i = 0; i < 8; i += 2) {
        const x = quad[i], y = quad[i + 1]
        out[i] = x * m.xx + y * m.xy + m.tx
        out[i + 1] = x * m.yx + y * m.yy + m.ty
    }
}

// Whether a curve, bounded by its quad and control points, is entirely off screen.
function curveOutside(q: Float64Array, controls: Float64Array, controlCount: number, m: Affine, aspect: number) {
    let left = Math.min(q[0], q[2], q[4], q[6]), right = Math.max(q[0], q[2], q[4], q[6])
    let bottom = Math.min(q[1], q[3], q[5], q[7]), top = Math.max(q[1], q[3], q[5], q[7])
    for (let i = 0; i < controlCount; i++) {
        if (Number.isNaN(controls[i * 2])) continue
        left = Math.min(left, controls[i * 2])
        right = Math.max(right, controls[i * 2])
        bottom = Math.min(bottom, controls[i * 2 + 1])
        top = Math.max(top, controls[i * 2 + 1])
    }
    function outside(x: number, y: number, offset: number, limit: number) {
        const x0 = left * x, x1 = right * x, y0 = bottom * y, y1 = top * y
        const min = Math.min(x0, x1) + Math.min(y0, y1) + offset
        const max = Math.max(x0, x1) + Math.max(y0, y1) + offset
        // Use the magnitude before cancellation to cover rounding in the curve and affine transform.
        const margin = 64 * Number.EPSILON * Math.max(1, Math.abs(x0), Math.abs(x1), Math.abs(y0), Math.abs(y1), Math.abs(offset))
        return Number.isFinite(min) && Number.isFinite(max) && (min - margin > limit || max + margin < -limit)
    }
    return outside(m.xx, m.xy, m.tx, aspect) || outside(m.yx, m.yy, m.ty, 1)
}

// curve control points and their offsets from the edge midpoints, NaN where an edge is straight
const controlPoints = new Float64Array(4)
const controlOffsets = new Float64Array(4)
const VERTICAL_EDGES = new Set([3, 4, 5])
// position in the control array of the first and second edge, per edge code (B, BT, L, LR, R, T)
const EDGE_SLOTS: readonly (readonly [number, number])[] = [
    [-1, -1], [0, -1], [0, 2], [0, -1], [0, 2], [-1, 0], [-1, 0],
]

function drawSprite(
    out: VertexBatch, source: Float32Array, at: number, alpha: number, sprite: CompiledSprite | undefined,
    m: Affine, aspect: number, mapping: Mapping, r = 1, g = 1, b = 1, edgeCode = 0, segments = 0, controlAt = 0,
) {
    if (!sprite || !(alpha > 0)) return
    const q = skinQuad
    applySkinTransform(source, at, sprite.transform, q)
    const { x, y, w, h } = sprite
    if (!edgeCode) {
        transformQuad(q, m, segmentQuad)
        quadVertices(out, segmentQuad, x, y + h, x + w, y, r, g, b, alpha, aspect, mapping)
        return
    }

    const vertical = VERTICAL_EDGES.has(edgeCode)
    const sampleX = (u: number, v: number) => blend(blend(q[0], q[2], v), blend(q[6], q[4], v), u)
    const sampleY = (u: number, v: number) => blend(blend(q[1], q[3], v), blend(q[7], q[5], v), u)
    const slots = EDGE_SLOTS[edgeCode]
    for (let which = 0; which < 2; which++) {
        const slot = slots[which]
        if (slot < 0) {
            controlPoints[which * 2] = controlPoints[which * 2 + 1] = NaN
            controlOffsets[which * 2] = controlOffsets[which * 2 + 1] = NaN
            continue
        }
        const u = (source[controlAt + slot] + 1) / 2, v = (source[controlAt + slot + 1] + 1) / 2
        const cx = sampleX(u, v), cy = sampleY(u, v)
        controlPoints[which * 2] = cx
        controlPoints[which * 2 + 1] = cy
        controlOffsets[which * 2] = cx - (vertical ? sampleX(which, 0.5) : sampleX(0.5, which))
        controlOffsets[which * 2 + 1] = cy - (vertical ? sampleY(which, 0.5) : sampleY(0.5, which))
    }
    if (Number.isInteger(segments) && curveOutside(q, controlPoints, 2, m, aspect)) return
    // writes the transformed point on an edge at t into segmentQuad[index], [index + 1]
    const edge = (which: number, t: number, index: number) => {
        let px = vertical ? sampleX(which, t) : sampleX(t, which)
        let py = vertical ? sampleY(which, t) : sampleY(t, which)
        const ox = controlOffsets[which * 2]
        if (!Number.isNaN(ox)) {
            const scale = 2 * t * (1 - t)
            px += scale * ox
            py += scale * controlOffsets[which * 2 + 1]
        }
        segmentQuad[index] = px * m.xx + py * m.xy + m.tx
        segmentQuad[index + 1] = px * m.yx + py * m.yy + m.ty
    }
    // corner slots of the first and second edges at the start and end of a segment
    const [firstStart, firstEnd, secondEnd, secondStart] = vertical ? [0, 2, 4, 6] : [0, 6, 4, 2]
    let previous = vertical ? y + h : x
    for (let i = 0; i < segments; i++) {
        const t0 = i / segments, t = (i + 1) / segments
        edge(0, t0, firstStart)
        edge(1, t0, secondStart)
        edge(0, t, firstEnd)
        edge(1, t, secondEnd)
        const next = vertical ? y + h * (1 - t) : x + w * t
        if (vertical) quadVertices(out, segmentQuad, x, previous, x + w, next, r, g, b, alpha, aspect, mapping)
        else quadVertices(out, segmentQuad, previous, y + h, next, y, r, g, b, alpha, aspect, mapping)
        previous = next
    }
}

type WebGLContext =
    | { gl: WebGL2RenderingContext; modern: true }
    | { gl: WebGLRenderingContext; modern: false }

export type GraphicsContext = WebGLContext | CanvasRenderingContext2D

export function graphicsContext(canvas: AnyCanvas, renderer: "auto" | "canvas2d" = "auto", antialias = true): GraphicsContext {
    if (renderer === "auto") {
        const attributes: WebGLContextAttributes = { alpha: false, antialias }
        // the offscreen contexts draw the same way; the page's types cover both here
        const modern = canvas.getContext("webgl2", attributes) as WebGL2RenderingContext | null
        if (modern) return { gl: modern, modern: true }
        const gl = canvas.getContext("webgl", attributes) as WebGLRenderingContext | null
        if (gl) return { gl, modern: false }
    }
    const context = context2d(canvas, { alpha: false })
    if (!context) throw new Error("This browser could not create a WebGL or Canvas 2D context.")
    return context
}

const vertex1 = (source: string) => source.replace(/^#version 300 es\n/, "")
    .replace(/^in /gm, "attribute ")
    .replace(/^(?:flat )?out /gm, "varying ")
const fragment1 = (source: string) => source.replace(/^#version 300 es\n/, "")
    .replace(/^(?:flat )?in /gm, "varying ")
    .replace(/^out vec4 pixel;\n/m, "")
    .replace("pixel = texture(", "gl_FragColor = texture2D(")

const vertexIndexed = (kind: BatchKind) => `#version 300 es
in ${kind === "projective" ? "vec3" : "vec2"} position;
in float opacity;
${kind === "bilinear" ? `in vec4 firstPositions;
in vec4 lastPositions;
in vec4 atlasBounds;
out vec4 blTl;
out vec4 trBr;
out vec4 bounds;
out float mode;
out vec2 screen;` : "in vec2 uv;"}
out vec2 texCoord;
${kind === "particle" ? "in vec3 rgb;" : ""}
out vec4 tint;
void main() {
    gl_Position = vec4(position.xy, 0.0, ${kind === "projective" ? "position.z" : "1.0"});
    ${kind === "bilinear" ? `screen = position;
    blTl = firstPositions;
    trBr = lastPositions;
    bounds = atlasBounds;
    // without a corner index, every quad takes the full inverse
    mode = 2.0;
    texCoord = vec2(0.0);` : "texCoord = uv;"}
    tint = vec4(${kind === "particle" ? "rgb" : "vec3(1.0)"}, opacity);
}`

function shader(gl: WebGLContext["gl"], type: number, source: string) {
    const shader = gl.createShader(type)
    if (!shader) throw new Error("Could not create WebGL shader")
    gl.shaderSource(shader, source)
    gl.compileShader(shader)
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
        throw new Error(gl.getShaderInfoLog(shader) ?? "Could not compile WebGL shader")
    }
    return shader
}

type VertexAttribute = readonly [name: string, length: number, offset: number]

const instancePosition: VertexAttribute[] = [
    ["firstPositions", 4, 0], ["lastPositions", 4, 4],
]
const instancedAttributes: Record<BatchKind, VertexAttribute[]> = {
    bilinear: [...instancePosition, ["atlasBounds", 4, 8], ["opacity", 1, 12]],
    projective: [...instancePosition, ["weights", 4, 8], ["atlasBounds", 4, 12], ["opacity", 1, 16]],
    particle: [...instancePosition, ["atlasBounds", 4, 8], ["opacity", 1, 12], ["rgb", 3, 13]],
}
const indexedAttributes: Record<BatchKind, VertexAttribute[]> = {
    bilinear: [["position", 2, 0], ["opacity", 1, 2], ["firstPositions", 4, 3], ["lastPositions", 4, 7], ["atlasBounds", 4, 11]],
    projective: [["position", 3, 0], ["uv", 2, 3], ["opacity", 1, 5]],
    particle: [["position", 2, 0], ["uv", 2, 2], ["opacity", 1, 4], ["rgb", 3, 5]],
}

function shaderProgram(gl: WebGLContext["gl"], vertexSource: string, fragmentSource: string) {
    const program = gl.createProgram()
    if (!program) throw new Error("Could not create WebGL program")
    const shaders = [shader(gl, gl.VERTEX_SHADER, vertexSource), shader(gl, gl.FRAGMENT_SHADER, fragmentSource)]
    for (const shader of shaders) gl.attachShader(program, shader)
    gl.linkProgram(program)
    for (const shader of shaders) gl.deleteShader(shader)
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
        const message = gl.getProgramInfoLog(program)
        gl.deleteProgram(program)
        throw new Error(message ?? "Could not link WebGL program")
    }
    return program
}

interface Pipeline {
    program: WebGLProgram
    array: WebGLVertexArrayObject | null
    attributes: [location: number, length: number, offset: number][]
    corner: number
    stride: number
}

class WebGLSurface implements Surface {
    private readonly gl: WebGLContext["gl"]
    readonly maxSize: number
    readonly bilinear: boolean
    readonly layout: "indexed" | "instanced"
    private readonly pipelines: Partial<Record<BatchKind, Pipeline>> = {}
    private readonly buffer: WebGLBuffer
    private readonly indexBuffer: WebGLBuffer
    private readonly cornerBuffer: WebGLBuffer | null
    private readonly modern: WebGL2RenderingContext | null
    private readonly angle: ANGLE_instanced_arrays | null
    private readonly arrays: Pick<WebGL2RenderingContext, "createVertexArray" | "bindVertexArray" | "deleteVertexArray"> | null
    private activePipeline: Pipeline | null = null
    private indexCapacity = 0
    private overlayTexture: WebGLTexture | null = null
    private overlaySize = ""
    private readonly fixedOverlays = new Map<AnyCanvas, { texture: WebGLTexture; size: string }>()
    private readonly overlayBatch: VertexBatch

    constructor({ gl, modern }: WebGLContext) {
        this.gl = gl
        this.modern = modern ? gl : null
        this.angle = modern ? null : gl.getExtension("ANGLE_instanced_arrays")
        const vao = modern ? null : gl.getExtension("OES_vertex_array_object")
        this.arrays = this.modern ?? (vao && {
            createVertexArray: () => vao.createVertexArrayOES(),
            bindVertexArray: array => vao.bindVertexArrayOES(array),
            deleteVertexArray: array => vao.deleteVertexArrayOES(array),
        })
        this.bilinear = modern || Boolean(gl.getShaderPrecisionFormat(gl.FRAGMENT_SHADER, gl.HIGH_FLOAT)?.precision)
        this.layout = this.modern || this.angle ? "instanced" : "indexed"
        this.overlayBatch = new VertexBatch(this.layout)
        this.maxSize = gl.getParameter(gl.MAX_RENDERBUFFER_SIZE)
        const buffer = gl.createBuffer()
        const indexBuffer = gl.createBuffer()
        const cornerBuffer = this.angle ? gl.createBuffer() : null
        if (!buffer || !indexBuffer || (this.angle && !cornerBuffer)) {
            gl.deleteBuffer(buffer)
            gl.deleteBuffer(indexBuffer)
            gl.deleteBuffer(cornerBuffer)
            throw new Error("Could not create WebGL buffers")
        }
        this.buffer = buffer
        this.indexBuffer = indexBuffer
        this.cornerBuffer = cornerBuffer
        if (this.layout === "instanced") {
            gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indexBuffer)
            gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(indices), gl.STATIC_DRAW)
        }
        if (cornerBuffer) {
            gl.bindBuffer(gl.ARRAY_BUFFER, cornerBuffer)
            gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 1, 2, 3]), gl.STATIC_DRAW)
        }
        gl.enable(gl.BLEND)
        gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
        gl.clearColor(0, 0, 0, 1)
    }

    private makePipeline(kind: BatchKind): Pipeline {
        const gl = this.gl
        const instanced = this.layout === "instanced"
        let vertex = instanced ? vertexInstanced(kind, Boolean(this.modern)) : vertexIndexed(kind)
        let fragment = kind === "bilinear" ? fragmentBilinear : fragmentProjective
        if (!this.modern) {
            vertex = vertex1(vertex)
            fragment = fragment1(fragment)
            if (!this.bilinear) {
                vertex = vertex.replace(/^varying /gm, "varying mediump ")
                fragment = fragment.replace("precision highp float;", "precision mediump float;")
            }
        }
        const program = shaderProgram(gl, vertex, fragment)
        const array = this.arrays?.createVertexArray() ?? null
        const attributes: Pipeline["attributes"] = []
        for (const [name, length, offset] of (instanced ? instancedAttributes : indexedAttributes)[kind]) {
            const location = gl.getAttribLocation(program, name)
            if (location >= 0) attributes.push([location, length, offset * 4])
        }
        const pipeline = {
            program, array, attributes,
            corner: this.angle ? gl.getAttribLocation(program, "cornerId") : -1,
            stride: (instanced ? instanceComponents : indexedComponents)[kind] * 4,
        }
        if (array) {
            this.arrays?.bindVertexArray(array)
            this.bindAttributes(pipeline)
        }
        return pipeline
    }

    private bindAttributes(pipeline: Pipeline) {
        const gl = this.gl
        if (this.cornerBuffer && pipeline.corner >= 0) {
            gl.bindBuffer(gl.ARRAY_BUFFER, this.cornerBuffer)
            gl.vertexAttribPointer(pipeline.corner, 1, gl.FLOAT, false, 0, 0)
            gl.enableVertexAttribArray(pipeline.corner)
            this.angle?.vertexAttribDivisorANGLE(pipeline.corner, 0)
        }
        gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer)
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.indexBuffer)
        for (const [location, length, offset] of pipeline.attributes) {
            gl.vertexAttribPointer(location, length, gl.FLOAT, false, pipeline.stride, offset)
            gl.enableVertexAttribArray(location)
            this.modern?.vertexAttribDivisor(location, 1)
            this.angle?.vertexAttribDivisorANGLE(location, 1)
        }
    }

    texture(image: TextureImage, smooth?: boolean): TextureLayer {
        const gl = this.gl
        const texture = gl.createTexture()
        if (!texture) throw new Error("Could not create WebGL texture")
        gl.bindTexture(gl.TEXTURE_2D, texture)
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image)
        for (const direction of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T]) gl.texParameteri(gl.TEXTURE_2D, direction, gl.CLAMP_TO_EDGE)
        for (const filter of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, filter, smooth ? gl.LINEAR : gl.NEAREST)
        return {
            draw: (vertices, _, kind) => this.draw(texture, vertices, kind),
            dispose() { gl.deleteTexture(texture) },
        }
    }

    private draw(texture: WebGLTexture, vertices: VertexArray, kind: BatchKind = "projective") {
        if (!vertices.length) return
        const gl = this.gl
        const pipeline = this.pipelines[kind] ??= this.makePipeline(kind)
        if (pipeline !== this.activePipeline) {
            gl.useProgram(pipeline.program)
            if (pipeline.array) {
                this.arrays?.bindVertexArray(pipeline.array)
            } else {
                if (this.activePipeline && !this.activePipeline.array) {
                    for (const [location] of this.activePipeline.attributes) gl.disableVertexAttribArray(location)
                    if (this.activePipeline.corner >= 0) gl.disableVertexAttribArray(this.activePipeline.corner)
                }
                this.arrays?.bindVertexArray(null)
                this.bindAttributes(pipeline)
            }
            this.activePipeline = pipeline
        }
        gl.bindTexture(gl.TEXTURE_2D, texture)
        const stride = quadStride(this.layout, kind)
        const total = vertices.length / stride
        if (this.layout === "instanced") {
            gl.bufferData(gl.ARRAY_BUFFER, vertices, gl.STREAM_DRAW)
            if (this.modern) this.modern.drawElementsInstanced(gl.TRIANGLES, indices.length, gl.UNSIGNED_SHORT, 0, total)
            else this.angle?.drawElementsInstancedANGLE(gl.TRIANGLES, indices.length, gl.UNSIGNED_SHORT, 0, total)
            return
        }

        const needed = Math.min(total, MAX_INDEXED_QUADS)
        if (needed > this.indexCapacity) {
            this.indexCapacity = Math.min(MAX_INDEXED_QUADS, Math.max(needed, this.indexCapacity * 2))
            const elements = new Uint16Array(this.indexCapacity * indices.length)
            for (let i = 0; i < this.indexCapacity; i++) {
                for (let j = 0; j < indices.length; j++) {
                    elements[i * indices.length + j] = i * QUAD_VERTICES + indices[j]
                }
            }
            gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, elements, gl.STATIC_DRAW)
        }
        for (let start = 0; start < total; start += MAX_INDEXED_QUADS) {
            const count = Math.min(total - start, MAX_INDEXED_QUADS)
            gl.bufferData(gl.ARRAY_BUFFER, vertices.subarray(start * stride, (start + count) * stride), gl.STREAM_DRAW)
            gl.drawElements(gl.TRIANGLES, count * indices.length, gl.UNSIGNED_SHORT, 0)
        }
    }

    backdrop(): BackdropLayer {
        const gl = this.gl
        const texture = gl.createTexture()
        if (!texture) throw new Error("Could not create WebGL texture")
        gl.bindTexture(gl.TEXTURE_2D, texture)
        for (const direction of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T]) gl.texParameteri(gl.TEXTURE_2D, direction, gl.CLAMP_TO_EDGE)
        for (const filter of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, filter, gl.LINEAR)
        let size = ""
        return {
            draw: (image, width, height, vertices, _viewport, fresh) => {
                gl.bindTexture(gl.TEXTURE_2D, texture)
                const next = `${width}x${height}`
                // a video's picture is uploaded only when it has changed
                if (next !== size) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image)
                else if (fresh) gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, image)
                size = next
                this.draw(texture, vertices, "projective")
            },
            dispose: () => gl.deleteTexture(texture),
        }
    }

    private overlayTarget(): WebGLTexture {
        const gl = this.gl
        const texture = gl.createTexture()
        if (!texture) throw new Error("Could not create WebGL texture")
        gl.bindTexture(gl.TEXTURE_2D, texture)
        for (const direction of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T]) gl.texParameteri(gl.TEXTURE_2D, direction, gl.CLAMP_TO_EDGE)
        for (const filter of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, filter, gl.NEAREST)
        return texture
    }

    forget(image: AnyCanvas) {
        const kept = this.fixedOverlays.get(image)
        if (kept) this.gl.deleteTexture(kept.texture)
        this.fixedOverlays.delete(image)
    }

    // the layer comes premultiplied from Canvas 2D and sits on the viewport's pixels at `region`
    overlay(image: AnyCanvas, viewport: Viewport, additive: boolean, region: Region, fixed = false) {
        const gl = this.gl
        const size = `${image.width}x${image.height}`
        let texture: WebGLTexture
        let upload: "none" | "sub" | "full"
        if (fixed) {
            // a layer that never changes, such as a video export's watermark, is uploaded once
            const kept = this.fixedOverlays.get(image)
            texture = kept?.texture ?? this.overlayTarget()
            upload = kept?.size === size ? "none" : "full"
            this.fixedOverlays.set(image, { texture, size })
        } else {
            texture = this.overlayTexture ??= this.overlayTarget()
            upload = size === this.overlaySize ? "sub" : "full"
            this.overlaySize = size
        }
        gl.bindTexture(gl.TEXTURE_2D, texture)
        if (upload !== "none") {
            gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true)
            if (upload === "sub") gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, image)
            else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image)
            gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false)
        }
        const batch = this.overlayBatch
        const x0 = region.left / viewport.width * 2 - 1, x1 = (region.left + region.width) / viewport.width * 2 - 1
        const y0 = 1 - (region.top + region.height) / viewport.height * 2, y1 = 1 - region.top / viewport.height * 2
        overlayQuad[0] = overlayQuad[2] = x0
        overlayQuad[4] = overlayQuad[6] = x1
        overlayQuad[1] = overlayQuad[7] = y0
        overlayQuad[3] = overlayQuad[5] = y1
        batch.reset("projective")
        batch.quad(overlayQuad, ...backgroundUv, 1, 1, 1, 1, unitWeights, false)
        gl.blendFunc(gl.ONE, additive ? gl.ONE : gl.ONE_MINUS_SRC_ALPHA)
        try {
            this.draw(texture, batch.vertices(), "projective")
        } finally {
            gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
        }
    }

    begin(_width: number, height: number, viewport: Viewport) {
        const gl = this.gl
        gl.clear(gl.COLOR_BUFFER_BIT)
        gl.viewport(viewport.left, height - viewport.top - viewport.height, viewport.width, viewport.height)
    }

    dispose() {
        this.gl.deleteBuffer(this.buffer)
        this.gl.deleteBuffer(this.indexBuffer)
        this.gl.deleteBuffer(this.cornerBuffer)
        this.gl.deleteTexture(this.overlayTexture)
        for (const { texture } of this.fixedOverlays.values()) this.gl.deleteTexture(texture)
        this.fixedOverlays.clear()
        for (const pipeline of Object.values(this.pipelines)) {
            if (!pipeline) continue
            this.arrays?.deleteVertexArray(pipeline.array)
            this.gl.deleteProgram(pipeline.program)
        }
    }
}

export class Graphics {
    private readonly surface: Surface
    private readonly batch: VertexBatch
    private readonly bilinear: boolean
    private readonly skin: TextureAtlas | null
    private readonly particle: TextureAtlas | null
    private readonly backgroundSource: BackgroundTexture | null
    private readonly backgroundLimit: number
    private background: BackgroundLayer | null = null
    private previousBackground: BackgroundLayer | null = null
    private touchLayer: TouchLayer | null = null
    private backdropLayer: BackdropLayer | null = null
    private stamp: Stamp | null = null

    constructor(context: GraphicsContext, skin: Atlas | null, particle: Atlas | null, background: BackgroundTexture | null) {
        if ("gl" in context) {
            const webgl = new WebGLSurface(context)
            this.surface = webgl
            this.batch = new VertexBatch(webgl.layout)
            this.bilinear = webgl.bilinear
        } else {
            this.surface = new CanvasSurface(context)
            this.batch = new VertexBatch("canvas")
            this.bilinear = true
        }
        this.skin = skin && { sprites: compileSprites(skin.data), texture: this.surface.texture(skin.image, skin.data.interpolation) }
        this.particle = particle && { sprites: compileSprites(particle.data), texture: this.surface.texture(particle.image, particle.data.interpolation) }
        this.backgroundSource = background?.layout ? background : null
        this.backgroundLimit = this.backgroundSource && "gl" in context
            ? context.gl.getParameter(context.gl.MAX_TEXTURE_SIZE) : this.surface.maxSize
        if (background && !background.layout) {
            const { image } = background
            this.background = { width: image.width, height: image.height, texture: this.surface.texture(image, true) }
        }
    }

    private drawBackground(quad: Float32Array, viewport: Viewport, aspect: number) {
        const source = this.backgroundSource
        if (source) {
            const target = quadAspect(quad)
            if (!target) return
            const { width, height } = backgroundSize(source.image, target, viewport, this.backgroundLimit)
            if (this.background?.width !== width || this.background.height !== height) {
                let next = this.previousBackground
                if (next?.width !== width || next.height !== height) {
                    next?.texture.dispose()
                    this.previousBackground = null
                    const image = composeBackground(source, width, height, this.backgroundLimit)
                    next = { width, height, texture: this.surface.texture(image, true) }
                }
                this.previousBackground = this.background
                this.background = next
            }
        }
        if (!this.background) return
        const { texture, width, height } = this.background
        const [left, bottom, right, top] = source ? backgroundUv : cover(quad, width / height)
        this.batch.reset()
        quadVertices(this.batch, quad, left, bottom, right, top, 1, 1, 1, 1, aspect, "projective")
        texture.draw(this.batch.vertices(), viewport)
    }

    get maxSize() {
        return this.surface.maxSize
    }

    /** Draws a fixed premultiplied picture, such as a video export's watermark, over every frame until cleared. */
    setStamp(stamp: Stamp | null) {
        if (this.stamp && this.stamp.image !== stamp?.image) this.surface.forget?.(this.stamp.image)
        this.stamp = stamp
    }

    /**
     * Draws a frame. With `backdrop` set, a music video's picture takes the background's place, and null leaves
     * it black. With `fresh` false, the picture is the one drawn last, which is not uploaded again.
     */
    frame(source: FrameData | Partial<WatchFrame>, width: number, height: number, aspect: number, indicators?: TapIndicators,
        backdrop?: BackdropImage | null, fresh = true, transform?: TouchTransform | null) {
        const frame = source instanceof FrameData ? source : FrameData.encode(source)
        const fit = Math.min(width, height * aspect)
        const w = Math.max(1, Math.round(fit)), h = Math.max(1, Math.round(fit / aspect))
        const viewport = { left: Math.floor((width - w) / 2), top: Math.ceil((height - h) / 2), width: w, height: h }
        this.surface.begin(width, height, viewport)
        try {
            this.paint(frame, viewport, aspect, indicators, backdrop, fresh, transform)
            const stamp = this.stamp
            if (stamp) {
                const region = { left: stamp.left - viewport.left, top: stamp.top - viewport.top, width: stamp.image.width, height: stamp.image.height }
                this.surface.overlay(stamp.image, viewport, false, region, true)
            }
        } finally {
            this.surface.finish?.()
        }
    }

    private paint(frame: FrameData, viewport: Viewport, aspect: number, indicators?: TapIndicators, backdrop?: BackdropImage | null,
        fresh = true, transform?: TouchTransform | null) {
        const vertices = this.batch
        const data = frame.data
        if (backdrop !== undefined) {
            const [width, height] = backdrop ? backdropSize(backdrop) : [0, 0]
            if (width > 0 && height > 0) {
                vertices.reset()
                const quad = data.subarray(frame.backgroundAt, frame.backgroundAt + 8)
                const [left, bottom, right, top] = cover(quad, width / height)
                quadVertices(vertices, quad, left, bottom, right, top, 1, 1, 1, 1, aspect, "projective")
                this.backdropLayer ??= this.surface.backdrop()
                this.backdropLayer.draw(backdrop!, width, height, vertices.vertices(), viewport, fresh)
            }
        } else if (this.backgroundSource || this.background) {
            this.drawBackground(data.subarray(frame.backgroundAt, frame.backgroundAt + 8), viewport, aspect)
        }
        if (this.skin) {
            const { sprites, texture } = this.skin
            const mapping = frame.projective ? "projective" : "bilinear"
            const kind = this.bilinear ? mapping : "projective"
            const matrix = affine(data, frame.skinTransformAt)
            vertices.reset(kind)
            for (let i = 0, at = frame.drawsAt; i < frame.drawCount; i++, at += DRAW_STRIDE) {
                drawSprite(vertices, data, at + 2, data[at + 1], sprites[data[at]], matrix, aspect, mapping,
                    1, 1, 1, data[at + 14], data[at + 15], at + 16)
            }
            texture.draw(vertices.vertices(), viewport, kind)
        }
        if (this.particle) {
            const { sprites, texture } = this.particle
            const matrix = affine(data, frame.particleTransformAt)
            vertices.reset("particle")
            for (let i = 0, at = frame.particleDrawsAt; i < frame.particleDrawCount; i++, at += PARTICLE_DRAW_STRIDE) {
                drawSprite(vertices, data, at + 1, data[at + 12], sprites[data[at]], matrix, aspect, "affine",
                    data[at + 9], data[at + 10], data[at + 11])
            }
            texture.draw(vertices.vertices(), viewport, "particle")
        }
        if (indicators?.enabled && frame.hasTouches) {
            const layer = this.touchLayer ??= new TouchLayer()
            const region = layer.draw(frame.touches, indicators, viewport.width, viewport.height, aspect, transform)
            if (region) this.surface.overlay(layer.canvas, viewport, region.additive, region)
        }
    }
    dispose() {
        for (const texture of [this.skin?.texture, this.particle?.texture, this.backdropLayer,
            this.background?.texture, this.previousBackground?.texture]) texture?.dispose()
        this.background = this.previousBackground = null
        if (this.backgroundSource && "close" in this.backgroundSource.image) this.backgroundSource.image.close()
        this.touchLayer?.dispose()
        this.surface.dispose?.()
    }
}
