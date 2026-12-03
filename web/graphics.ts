import { composeBackground } from "./background.js"
import type { BackgroundTexture } from "./background.js"
import { CanvasSurface, QUAD_VERTICES, VERTEX_COMPONENTS } from "./canvas.js"
import type { BatchKind, Surface, TextureLayer, VertexArray, Viewport } from "./canvas.js"
import { TouchLayer } from "./touches.js"
import type { Atlas, AtlasData, AtlasSprite, SpriteTransform, TapIndicators, TextureImage, WatchDraw, WatchFrame } from "./types.js"

type Mapping = "projective" | "bilinear" | "affine"
type TextureRegion = readonly [left: number, bottom: number, right: number, top: number]

interface TextureAtlas {
    data: AtlasData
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
const viewportQuad = [-1, -1, -1, 1, 1, 1, 1, -1]
const vertexInstanced = (kind: BatchKind, modern: boolean) => `#version 300 es
${modern ? "" : "in float cornerId;"}
in vec4 firstPositions;
in vec4 lastPositions;
${kind === "projective" ? "in vec4 weights;" : ""}
in vec4 atlasBounds;
in float opacity;
${kind === "particle" ? "in vec3 rgb;" : ""}
flat out vec4 blTl;
flat out vec4 trBr;
flat out vec4 bounds;
out vec2 screen;
out vec2 texCoord;
out vec4 tint;
void main() {
    int corner = ${modern ? "gl_VertexID" : "int(cornerId)"};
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
flat in vec4 blTl;
flat in vec4 trBr;
flat in vec4 bounds;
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
void main() {
    vec2 uv = mix(bounds.xy, bounds.zw, inverseQuad());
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
function sample(quad: number[], u: number, v: number) {
    return [0, 1].map(i => blend(blend(quad[i], quad[2 + i], v), blend(quad[6 + i], quad[4 + i], v), u))
}

function transformPoint(x: number, y: number, matrix: number[]) {
    return [x * matrix[0] + y * matrix[1] + matrix[3], x * matrix[4] + y * matrix[5] + matrix[7]]
}

function transform(quad: number[], matrix: number[]) {
    const [x1, y1, x2, y2, x3, y3, x4, y4] = quad
    const [xx, xy, , tx, yx, yy, , ty] = matrix
    return [
        x1 * xx + y1 * xy + tx, x1 * yx + y1 * yy + ty,
        x2 * xx + y2 * xy + tx, x2 * yx + y2 * yy + ty,
        x3 * xx + y3 * xy + tx, x3 * yx + y3 * yy + ty,
        x4 * xx + y4 * xy + tx, x4 * yx + y4 * yy + ty,
    ]
}

function skinTransform(quad: number[], matrix?: SpriteTransform) {
    if (!matrix) return quad
    return corners.map((corner, index) => {
        const row = matrix[corner]
        if (!row) return quad[index]
        return corners.reduce((sum, term, i) => sum + (row[term] ?? 0) * quad[i], row.c ?? 0)
    })
}

function projectiveWeights([ax, ay, bx, by, cx, cy, dx, dy]: number[]) {
    const x = cx - ax, y = cy - ay, u = dx - bx, v = dy - by
    const startX = bx - ax, startY = by - ay
    const determinant = x * v - y * u
    if (Math.abs(determinant) < 1e-10) return unitWeights
    const t = (startX * v - startY * u) / determinant
    const p = (startX * y - startY * x) / determinant
    if (t <= 0 || t >= 1 || p <= 0 || p >= 1) return unitWeights
    return [2 * (1 - t), 2 * (1 - p), 2 * t, 2 * p]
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

    quad(screen: number[], [left, bottom, right, top]: TextureRegion, color: number[], weights: number[], bilinear: boolean) {
        const end = this.length + this.stride
        if (end > this.data.length) {
            const size = Math.max(end, this.data.length * 2)
            const next = this.layout === "canvas" ? new Float64Array(size) : new Float32Array(size)
            next.set(this.data.subarray(0, this.length))
            this.data = next
        }

        const data = this.data
        const [x0, y0, x1, y1, x2, y2, x3, y3] = screen
        const [r, g, b, a] = color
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
                data.set(screen, offset)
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
                    data.set(screen, offset + 3)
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

const unitWeights = [1, 1, 1, 1]
const whiteTint = [1, 1, 1]

function quadVertices(out: VertexBatch, quad: number[], uv: TextureRegion, color: number[], aspect: number, mapping: Mapping) {
    if (!quad.every(Number.isFinite)) return
    const [x0, y0, x1, y1, x2, y2, x3, y3] = quad
    if (Math.min(x0, x1, x2, x3) > aspect || Math.max(x0, x1, x2, x3) < -aspect
        || Math.min(y0, y1, y2, y3) > 1 || Math.max(y0, y1, y2, y3) < -1) return
    const weights = mapping === "projective" ? projectiveWeights(quad) : unitWeights
    const screen = [x0 / aspect, y0, x1 / aspect, y1, x2 / aspect, y2, x3 / aspect, y3]
    out.quad(screen, uv, color, weights, mapping === "bilinear")
}

function cover(quad: number[], image: number): TextureRegion {
    const width = Math.hypot(quad[6] - quad[0], quad[7] - quad[1])
    const height = Math.hypot(quad[2] - quad[0], quad[3] - quad[1])
    const target = height > 0 ? width / height : image
    const u = image > target ? (1 - target / image) / 2 : 0
    const v = image < target ? (1 - image / target) / 2 : 0
    return [u, 1 - v, 1 - u, v]
}

function curveOutside(quad: number[], controls: (number[] | undefined)[], matrix: number[], aspect: number) {
    const [x1, y1, x2, y2, x3, y3, x4, y4] = quad
    let left = Math.min(x1, x2, x3, x4), right = Math.max(x1, x2, x3, x4)
    let bottom = Math.min(y1, y2, y3, y4), top = Math.max(y1, y2, y3, y4)
    for (const control of controls) {
        if (!control) continue
        left = Math.min(left, control[0])
        right = Math.max(right, control[0])
        bottom = Math.min(bottom, control[1])
        top = Math.max(top, control[1])
    }
    function outside(x: number, y: number, offset: number, limit: number) {
        const x0 = left * x, x1 = right * x, y0 = bottom * y, y1 = top * y
        const min = Math.min(x0, x1) + Math.min(y0, y1) + offset
        const max = Math.max(x0, x1) + Math.max(y0, y1) + offset
        // Use the magnitude before cancellation to cover rounding in the curve and affine transform.
        const margin = 64 * Number.EPSILON * Math.max(1, Math.abs(x0), Math.abs(x1), Math.abs(y0), Math.abs(y1), Math.abs(offset))
        return Number.isFinite(min) && Number.isFinite(max) && (min - margin > limit || max + margin < -limit)
    }
    return outside(matrix[0], matrix[1], matrix[3], aspect) || outside(matrix[4], matrix[5], matrix[7], 1)
}

function drawSprite(
    out: VertexBatch, command: Pick<WatchDraw, "quad" | "alpha" | "curve">, sprite: AtlasSprite | undefined,
    atlas: AtlasData, matrix: number[], aspect: number, mapping: Mapping, tint = whiteTint,
) {
    if (!sprite || !(command.alpha > 0)) return
    const quad = skinTransform(command.quad, sprite.transform)
    const x = sprite.x / atlas.width, y = sprite.y / atlas.height
    const w = sprite.w / atlas.width, h = sprite.h / atlas.height
    const color = [...tint, command.alpha]
    if (!command.curve) {
        quadVertices(out, transform(quad, matrix), [x, y + h, x + w, y], color, aspect, mapping)
        return
    }

    const [edges, segments, cp] = command.curve
    const vertical = edges.includes("L") || edges.includes("R")
    const controls = [0, 1].map(which => {
        const name = (vertical ? "LR" : "BT")[which]
        const at = edges.indexOf(name) * 2
        if (at >= 0) return sample(quad, (cp[at] + 1) / 2, (cp[at + 1] + 1) / 2)
    })
    if (Number.isInteger(segments) && curveOutside(quad, controls, matrix, aspect)) return
    const offsets = controls.map((control, which) => {
        if (!control) return
        const middle = vertical ? sample(quad, which, 0.5) : sample(quad, 0.5, which)
        return [control[0] - middle[0], control[1] - middle[1]]
    })
    function edge(which: 0 | 1, t: number) {
        const [x, y] = vertical ? sample(quad, which, t) : sample(quad, t, which)
        const offset = offsets[which]
        if (!offset) return transformPoint(x, y, matrix)
        const scale = 2 * t * (1 - t)
        return transformPoint(x + scale * offset[0], y + scale * offset[1], matrix)
    }

    let first = edge(0, 0)
    let second = edge(1, 0)
    let previous = vertical ? y + h : x
    for (let i = 0; i < segments; i++) {
        const t = (i + 1) / segments
        const nextFirst = edge(0, t), nextSecond = edge(1, t)
        const next = vertical ? y + h * (1 - t) : x + w * t
        const quad = vertical ? [...first, ...nextFirst, ...nextSecond, ...second] : [...first, ...second, ...nextSecond, ...nextFirst]
        const uv: TextureRegion = vertical ? [x, previous, x + w, next] : [previous, y + h, next, y]
        quadVertices(out, quad, uv, color, aspect, mapping)
        first = nextFirst
        second = nextSecond
        previous = next
    }
}

type WebGLContext =
    | { gl: WebGL2RenderingContext; modern: true }
    | { gl: WebGLRenderingContext; modern: false }

type GraphicsContext = WebGLContext | CanvasRenderingContext2D

export function graphicsContext(canvas: HTMLCanvasElement, renderer: "auto" | "canvas2d" = "auto"): GraphicsContext {
    if (renderer === "auto") {
        const attributes: WebGLContextAttributes = { alpha: false, antialias: true }
        const modern = canvas.getContext("webgl2", attributes)
        if (modern) return { gl: modern, modern: true }
        const gl = canvas.getContext("webgl", attributes)
        if (gl) return { gl, modern: false }
    }
    const context = canvas.getContext("2d", { alpha: false })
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
out vec2 screen;` : `in vec2 uv;
out vec2 texCoord;`}
${kind === "particle" ? "in vec3 rgb;" : ""}
out vec4 tint;
void main() {
    gl_Position = vec4(position.xy, 0.0, ${kind === "projective" ? "position.z" : "1.0"});
    ${kind === "bilinear" ? `screen = position;
    blTl = firstPositions;
    trBr = lastPositions;
    bounds = atlasBounds;` : "texCoord = uv;"}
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

    // the layer comes premultiplied from Canvas 2D and covers the viewport pixel for pixel
    overlay(image: HTMLCanvasElement, _viewport: Viewport, additive: boolean) {
        const gl = this.gl
        if (!this.overlayTexture) {
            const texture = gl.createTexture()
            if (!texture) throw new Error("Could not create WebGL texture")
            gl.bindTexture(gl.TEXTURE_2D, texture)
            for (const direction of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T]) gl.texParameteri(gl.TEXTURE_2D, direction, gl.CLAMP_TO_EDGE)
            for (const filter of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, filter, gl.NEAREST)
            this.overlayTexture = texture
        }
        const texture = this.overlayTexture
        const size = `${image.width}x${image.height}`
        gl.bindTexture(gl.TEXTURE_2D, texture)
        gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true)
        if (size === this.overlaySize) gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, image)
        else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image)
        gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false)
        this.overlaySize = size
        const batch = this.overlayBatch
        batch.reset("projective")
        batch.quad(viewportQuad, backgroundUv, [1, 1, 1, 1], unitWeights, false)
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
    private readonly background: TextureLayer | null
    private readonly backgroundAspect: number
    private readonly composedBackground: boolean
    private touchLayer: TouchLayer | null = null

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
        this.skin = skin && { data: skin.data, texture: this.surface.texture(skin.image, skin.data.interpolation) }
        this.particle = particle && { data: particle.data, texture: this.surface.texture(particle.image, particle.data.interpolation) }
        this.composedBackground = Boolean(background?.layout)
        const backgroundImage = background?.layout
            ? composeBackground(background, "gl" in context ? context.gl.getParameter(context.gl.MAX_TEXTURE_SIZE) : this.surface.maxSize)
            : background?.image
        this.background = backgroundImage ? this.surface.texture(backgroundImage, true) : null
        this.backgroundAspect = backgroundImage ? backgroundImage.width / backgroundImage.height : 1
    }

    get maxSize() {
        return this.surface.maxSize
    }

    frame(frame: WatchFrame, width: number, height: number, aspect: number, indicators?: TapIndicators) {
        const fit = Math.min(width, height * aspect)
        const w = Math.max(1, Math.round(fit)), h = Math.max(1, Math.round(fit / aspect))
        const viewport = { left: Math.floor((width - w) / 2), top: Math.ceil((height - h) / 2), width: w, height: h }
        this.surface.begin(width, height, viewport)
        try {
            this.paint(frame, viewport, aspect, indicators)
        } finally {
            this.surface.finish?.()
        }
    }

    private paint(frame: WatchFrame, viewport: Viewport, aspect: number, indicators?: TapIndicators) {
        const vertices = this.batch
        if (this.background) {
            vertices.reset()
            const uv = this.composedBackground ? backgroundUv : cover(frame.background, this.backgroundAspect)
            quadVertices(vertices, frame.background, uv, [1, 1, 1, 1], aspect, "projective")
            this.background.draw(vertices.vertices(), viewport)
        }
        if (this.skin) {
            const { data, texture } = this.skin
            const mapping = frame.projective ? "projective" : "bilinear"
            const kind = this.bilinear ? mapping : "projective"
            vertices.reset(kind)
            for (const draw of frame.draws) drawSprite(vertices, draw, data.sprites[draw.sprite], data, frame.skinTransform, aspect, mapping)
            texture.draw(vertices.vertices(), viewport, kind)
        }
        if (this.particle) {
            const { data, texture } = this.particle
            vertices.reset("particle")
            for (const draw of frame.particleDraws) drawSprite(vertices, draw, data.sprites[draw.sprite], data, frame.particleTransform, aspect, "affine", draw.color)
            texture.draw(vertices.vertices(), viewport, "particle")
        }
        if (indicators?.enabled && frame.touches.length) {
            const layer = this.touchLayer ??= new TouchLayer()
            const additive = layer.draw(frame.touches, indicators, viewport.width, viewport.height, aspect)
            this.surface.overlay(layer.canvas, viewport, additive)
        }
    }
    dispose() {
        for (const texture of [this.skin?.texture, this.particle?.texture, this.background]) texture?.dispose()
        this.touchLayer?.dispose()
        this.surface.dispose?.()
    }
}
