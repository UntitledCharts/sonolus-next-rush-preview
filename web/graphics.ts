import { composeBackground } from "./background.js"
import type { BackgroundTexture } from "./background.js"
import { CanvasSurface, VERTEX_COMPONENTS } from "./canvas.js"
import type { Surface, TextureLayer, Viewport } from "./canvas.js"
import type { Atlas, AtlasData, AtlasSprite, SpriteTransform, TextureImage, WatchDraw, WatchFrame } from "./types.js"

type Mapping = "projective" | "bilinear" | "affine"

interface TextureAtlas {
    data: AtlasData
    texture: TextureLayer
}

const corners = ["x1", "y1", "x2", "y2", "x3", "y3", "x4", "y4"] as const
const indices = [0, 1, 2, 0, 2, 3]
const backgroundUv = [[0, 1], [0, 0], [1, 0], [1, 1]]
const vertex = `#version 300 es
in vec4 position;
in vec2 uv;
in vec4 color;
in vec4 firstCorners;
in vec4 lastCorners;
in vec4 atlasBounds;
in float useBilinear;
flat out vec4 blTl;
flat out vec4 trBr;
flat out vec4 bounds;
flat out float bilinear;
out vec2 screen;
out vec2 texCoord;
out vec4 tint;
void main() {
    gl_Position = position;
    screen = position.xy;
    blTl = firstCorners;
    trBr = lastCorners;
    bounds = atlasBounds;
    bilinear = useBilinear;
    texCoord = uv;
    tint = color;
}`
const fragment = `#version 300 es
precision highp float;
uniform sampler2D atlas;
in vec2 texCoord;
in vec4 tint;
in vec2 screen;
flat in vec4 blTl;
flat in vec4 trBr;
flat in vec4 bounds;
flat in float bilinear;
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
    vec2 uv = bilinear > 0.5 ? mix(bounds.xy, bounds.zw, inverseQuad()) : texCoord;
    pixel = texture(atlas, uv) * tint;
}`

const blend = (a: number, b: number, t: number) => a + (b - a) * t
const point = (quad: number[], i: number) => [quad[i * 2], quad[i * 2 + 1]]
function sample(quad: number[], u: number, v: number) {
    return [0, 1].map(i => blend(blend(quad[i], quad[2 + i], v), blend(quad[6 + i], quad[4 + i], v), u))
}

function transform(quad: number[], matrix: number[]) {
    return corners.map((_, index) => {
        const x = quad[index & ~1]
        const y = quad[(index & ~1) + 1]
        const row = (index % 2) * 4
        return x * matrix[row] + y * matrix[row + 1] + matrix[row + 3]
    })
}

function skinTransform(quad: number[], matrix?: SpriteTransform) {
    if (!matrix) return quad
    return corners.map((corner, index) => {
        const row = matrix[corner]
        if (!row) return quad[index]
        return corners.reduce((sum, term, i) => sum + (row[term] ?? 0) * quad[i], row.c ?? 0)
    })
}

function projectiveWeights(q: number[]) {
    const [a, b, c, d] = [0, 1, 2, 3].map(i => point(q, i))
    const x = c[0] - a[0], y = c[1] - a[1], u = d[0] - b[0], v = d[1] - b[1]
    const dx = b[0] - a[0], dy = b[1] - a[1]
    const determinant = x * v - y * u
    if (Math.abs(determinant) < 1e-10) return [1, 1, 1, 1]
    const t = (dx * v - dy * u) / determinant
    const p = (dx * y - dy * x) / determinant
    if (t <= 0 || t >= 1 || p <= 0 || p >= 1) return [1, 1, 1, 1]
    return [2 * (1 - t), 2 * (1 - p), 2 * t, 2 * p]
}

function quadVertices(out: number[], quad: number[], uv: number[][], color: number[], aspect: number, mapping: Mapping) {
    if (!quad.every(Number.isFinite)) return
    const weights = mapping === "projective" ? projectiveWeights(quad) : [1, 1, 1, 1]
    const screen = quad.map((coordinate, i) => i % 2 ? coordinate : coordinate / aspect)
    const bounds = [...uv[0], ...uv[2]]
    for (const i of indices) {
        const w = weights[i]
        out.push(screen[i * 2] * w, screen[i * 2 + 1] * w, 0, w, ...uv[i], ...color, ...screen, ...bounds, Number(mapping === "bilinear"))
    }
}

function cover(quad: number[], image: number) {
    const width = Math.hypot(quad[6] - quad[0], quad[7] - quad[1])
    const height = Math.hypot(quad[2] - quad[0], quad[3] - quad[1])
    const target = height > 0 ? width / height : image
    const u = image > target ? (1 - target / image) / 2 : 0
    const v = image < target ? (1 - image / target) / 2 : 0
    return [[u, 1 - v], [u, v], [1 - u, v], [1 - u, 1 - v]]
}

function drawSprite(
    out: number[], command: Pick<WatchDraw, "quad" | "alpha" | "curve">, sprite: AtlasSprite | undefined,
    atlas: AtlasData, matrix: number[], aspect: number, mapping: Mapping, tint = [1, 1, 1],
) {
    if (!sprite) return
    const quad = skinTransform(command.quad, sprite.transform)
    const x = sprite.x / atlas.width, y = sprite.y / atlas.height
    const w = sprite.w / atlas.width, h = sprite.h / atlas.height
    const uv = (u: number, v: number) => [x + w * u, y + h * (1 - v)]
    const color = [...tint, command.alpha]
    const emit = (q: number[], coords: number[][]) => quadVertices(out, transform(q, matrix), coords.map(([u, v]) => uv(u, v)), color, aspect, mapping)
    const full = [[0, 0], [0, 1], [1, 1], [1, 0]]
    if (!command.curve) {
        emit(quad, full)
        return
    }
    const [edges, segments, cp] = command.curve
    const vertical = edges.includes("L") || edges.includes("R")
    function edge(which: 0 | 1, t: number) {
        const [u, v] = vertical ? [which, t] : [t, which]
        const straight = sample(quad, u, v)
        const name = (vertical ? "LR" : "BT")[which]
        const at = edges.indexOf(name) * 2
        if (at < 0) return straight
        const control = sample(quad, (cp[at] + 1) / 2, (cp[at + 1] + 1) / 2)
        const middle = vertical ? sample(quad, which, 0.5) : sample(quad, 0.5, which)
        return straight.map((coordinate, i) => coordinate + 2 * t * (1 - t) * (control[i] - middle[i]))
    }
    for (let i = 0; i < segments; i++) {
        const a = i / segments, b = (i + 1) / segments
        if (vertical) {
            emit([...edge(0, a), ...edge(0, b), ...edge(1, b), ...edge(1, a)], [[0, a], [0, b], [1, b], [1, a]])
        } else {
            emit([...edge(0, a), ...edge(1, a), ...edge(1, b), ...edge(0, b)], [[a, 0], [a, 1], [b, 1], [b, 0]])
        }
    }
}

interface WebGLContext {
    gl: WebGLRenderingContext | WebGL2RenderingContext
    modern: boolean
}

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

const vertex1 = vertex.replace(/^#version 300 es\n/, "")
    .replace(/^in /gm, "attribute ")
    .replace(/^(?:flat )?out /gm, "varying ")
const fragment1 = fragment.replace(/^#version 300 es\n/, "")
    .replace(/^(?:flat )?in /gm, "varying ")
    .replace(/^out vec4 pixel;\n/m, "")
    .replace("pixel = texture(", "gl_FragColor = texture2D(")
const vertex1LowPrecision = vertex1.replace(/^varying /gm, "varying mediump ")
const fragment1LowPrecision = `precision mediump float;
uniform sampler2D atlas;
varying vec2 texCoord;
varying vec4 tint;
void main() { gl_FragColor = texture2D(atlas, texCoord) * tint; }`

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

class WebGLSurface implements Surface {
    private readonly gl: WebGLContext["gl"]
    readonly maxSize: number
    private readonly program: WebGLProgram
    private readonly buffer: WebGLBuffer

    constructor({ gl, modern }: WebGLContext) {
        this.gl = gl
        this.maxSize = gl.getParameter(gl.MAX_RENDERBUFFER_SIZE)
        const program = gl.createProgram()
        if (!program) throw new Error("Could not create WebGL program")
        this.program = program
        const precise = modern || Boolean(gl.getShaderPrecisionFormat(gl.FRAGMENT_SHADER, gl.HIGH_FLOAT)?.precision)
        const shaders = [
            shader(gl, gl.VERTEX_SHADER, modern ? vertex : precise ? vertex1 : vertex1LowPrecision),
            shader(gl, gl.FRAGMENT_SHADER, modern ? fragment : precise ? fragment1 : fragment1LowPrecision),
        ]
        for (const shader of shaders) gl.attachShader(this.program, shader)
        gl.linkProgram(this.program)
        for (const shader of shaders) gl.deleteShader(shader)
        if (!gl.getProgramParameter(this.program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(this.program) ?? "Could not link WebGL program")
        gl.useProgram(this.program)
        const buffer = gl.createBuffer()
        if (!buffer) throw new Error("Could not create WebGL vertex buffer")
        this.buffer = buffer
        gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer)
        const attributes = [
            ["position", 4, 0], ["uv", 2, 4], ["color", 4, 6], ["firstCorners", 4, 10],
            ["lastCorners", 4, 14], ["atlasBounds", 4, 18], ["useBilinear", 1, 22],
        ] as const
        for (const [name, length, offset] of attributes) {
            const location = gl.getAttribLocation(this.program, name)
            if (location < 0) continue
            gl.vertexAttribPointer(location, length, gl.FLOAT, false, VERTEX_COMPONENTS * 4, offset * 4)
            gl.enableVertexAttribArray(location)
        }
        gl.enable(gl.BLEND)
        gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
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
            draw(vertices) {
                if (!vertices.length) return
                gl.bindTexture(gl.TEXTURE_2D, texture)
                gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(vertices), gl.STREAM_DRAW)
                gl.drawArrays(gl.TRIANGLES, 0, vertices.length / VERTEX_COMPONENTS)
            },
            dispose() { gl.deleteTexture(texture) },
        }
    }

    begin(width: number, height: number, viewport: Viewport) {
        const gl = this.gl
        gl.viewport(0, 0, width, height)
        gl.clearColor(0, 0, 0, 1)
        gl.clear(gl.COLOR_BUFFER_BIT)
        gl.viewport(viewport.left, height - viewport.top - viewport.height, viewport.width, viewport.height)
    }

    dispose() {
        this.gl.deleteBuffer(this.buffer)
        this.gl.deleteProgram(this.program)
    }
}

export class Graphics {
    private readonly surface: Surface
    private readonly skin: TextureAtlas | null
    private readonly particle: TextureAtlas | null
    private readonly background: TextureLayer | null
    private readonly backgroundAspect: number
    private readonly composedBackground: boolean

    constructor(context: GraphicsContext, skin: Atlas | null, particle: Atlas | null, background: BackgroundTexture | null) {
        this.surface = "gl" in context ? new WebGLSurface(context) : new CanvasSurface(context)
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

    frame(frame: WatchFrame, width: number, height: number, aspect: number) {
        const fit = Math.min(width, height * aspect)
        const w = Math.max(1, Math.round(fit)), h = Math.max(1, Math.round(fit / aspect))
        const viewport = { left: Math.floor((width - w) / 2), top: Math.ceil((height - h) / 2), width: w, height: h }
        this.surface.begin(width, height, viewport)
        try {
            this.paint(frame, viewport, aspect)
        } finally {
            this.surface.finish?.()
        }
    }

    private paint(frame: WatchFrame, viewport: Viewport, aspect: number) {
        if (this.background) {
            const vertices: number[] = []
            const uv = this.composedBackground ? backgroundUv : cover(frame.background, this.backgroundAspect)
            quadVertices(vertices, frame.background, uv, [1, 1, 1, 1], aspect, "projective")
            this.background.draw(vertices, viewport)
        }
        if (this.skin) {
            const { data, texture } = this.skin
            const vertices: number[] = []
            for (const draw of frame.draws) drawSprite(vertices, draw, data.sprites[draw.sprite], data, frame.skinTransform, aspect, frame.projective ? "projective" : "bilinear")
            texture.draw(vertices, viewport)
        }
        if (this.particle) {
            const { data, texture } = this.particle
            const vertices: number[] = []
            for (const draw of frame.particleDraws) drawSprite(vertices, draw, data.sprites[draw.sprite], data, frame.particleTransform, aspect, "affine", draw.color)
            texture.draw(vertices, viewport)
        }
    }
    dispose() {
        for (const texture of [this.skin?.texture, this.particle?.texture, this.background]) texture?.dispose()
        this.surface.dispose?.()
    }
}
