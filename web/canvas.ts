import type { TextureImage } from "./types.js"

export interface Viewport {
    left: number
    top: number
    width: number
    height: number
}

export function fitViewport(width: number, height: number, aspect: number): Viewport {
    const fit = Math.min(width, height * aspect)
    const w = Math.max(1, Math.round(fit)), h = Math.max(1, Math.round(fit / aspect))
    return { left: Math.floor((width - w) / 2), top: Math.ceil((height - h) / 2), width: w, height: h }
}

/** A canvas on the page, or an offscreen one where there is no page, as in a worker. */
export type AnyCanvas = HTMLCanvasElement | OffscreenCanvas

export function createCanvas(width: number, height: number): AnyCanvas {
    if (typeof document === "undefined") return new OffscreenCanvas(width, height)
    const canvas = document.createElement("canvas")
    canvas.width = width
    canvas.height = height
    return canvas
}

export function context2d(canvas: AnyCanvas, options?: CanvasRenderingContext2DSettings) {
    // the offscreen context draws the same way; the page's type covers both here
    return canvas.getContext("2d", options) as CanvasRenderingContext2D | null
}

/** Where a layer sits in the viewport, in its pixels. */
export interface Region {
    left: number
    top: number
    width: number
    height: number
}

export type VertexArray = Float32Array<ArrayBuffer> | Float64Array<ArrayBuffer>

export type BatchKind = "bilinear" | "projective" | "particle"

export interface TextureLayer {
    draw(vertices: VertexArray, viewport: Viewport, kind?: BatchKind): void
    dispose(): void
}

/** A picture that changes every frame, such as a music video's. */
export type BackdropImage = HTMLVideoElement | ImageBitmap | VideoFrame

export interface BackdropLayer {
    /** Draws the picture; with `fresh` false, a texture already holding it is drawn without uploading it again. */
    draw(image: BackdropImage, width: number, height: number, vertices: VertexArray, viewport: Viewport, fresh: boolean): void
    dispose(): void
}

export interface Surface {
    readonly maxSize: number
    begin(width: number, height: number, viewport: Viewport): void
    texture(image: TextureImage, smooth?: boolean): TextureLayer
    backdrop(): BackdropLayer
    /** Draws a premultiplied layer; a `fixed` one never changes, so it is uploaded once and kept. */
    overlay(image: AnyCanvas, viewport: Viewport, additive: boolean, region: Region, fixed?: boolean): void
    /** Lets go of what a fixed layer kept. */
    forget?(image: AnyCanvas): void
    finish?(): void
    dispose?(): void
}

export const VERTEX_COMPONENTS = 23
export const QUAD_VERTICES = 4
const tintLimit = 48

interface Vertex {
    x: number
    y: number
    w: number
    u: number
    v: number
}

interface Point {
    x: number
    y: number
    u: number
    v: number
}

interface ImageTile {
    image: CanvasImageSource
    left: number
    top: number
}

function backingCanvas(width: number, height: number) {
    const canvas = createCanvas(width, height)
    const context = context2d(canvas)
    if (!context) throw new Error("Could not create a Canvas 2D texture")
    return { canvas, context }
}

function point(vertex: Vertex, viewport: Viewport, width: number, height: number, tile: ImageTile): Point {
    return {
        x: viewport.left + (vertex.x / vertex.w + 1) * viewport.width / 2,
        y: viewport.top + (1 - vertex.y / vertex.w) * viewport.height / 2,
        u: vertex.u * width - tile.left,
        v: vertex.v * height - tile.top,
    }
}

function vertexAt(quad: Vertex[], u: number, v: number): Vertex {
    const at = (key: keyof Vertex) => {
        const left = quad[0][key] * (1 - v) + quad[1][key] * v
        const right = quad[3][key] * (1 - v) + quad[2][key] * v
        return left * (1 - u) + right * u
    }
    return { x: at("x"), y: at("y"), w: at("w"), u: at("u"), v: at("v") }
}

function drawPolygon(ctx: CanvasRenderingContext2D, image: CanvasImageSource, polygon: Point[]) {
    const [a, b, c] = polygon
    const u1 = b.u - a.u, v1 = b.v - a.v, u2 = c.u - a.u, v2 = c.v - a.v
    const determinant = u1 * v2 - u2 * v1
    if (!Number.isFinite(determinant) || Math.abs(determinant) < 1e-12) return
    const x1 = b.x - a.x, y1 = b.y - a.y, x2 = c.x - a.x, y2 = c.y - a.y
    const xx = (x1 * v2 - x2 * v1) / determinant, xy = (x2 * u1 - x1 * u2) / determinant
    const yx = (y1 * v2 - y2 * v1) / determinant, yy = (y2 * u1 - y1 * u2) / determinant
    const dx = a.x - xx * a.u - xy * a.v, dy = a.y - yx * a.u - yy * a.v
    ctx.save()
    try {
        ctx.beginPath()
        ctx.moveTo(a.x, a.y)
        for (let i = 1; i < polygon.length; i++) ctx.lineTo(polygon[i].x, polygon[i].y)
        ctx.closePath()
        ctx.clip()
        ctx.setTransform(xx, yx, xy, yy, dx, dy)
        ctx.drawImage(image, 0, 0)
    } finally {
        ctx.restore()
    }
}

function paintQuad(ctx: CanvasRenderingContext2D, tile: ImageTile, quad: Vertex[], viewport: Viewport,
    width: number, height: number, bilinear: boolean) {
    const place = (vertex: Vertex) => point(vertex, viewport, width, height, tile)
    const corners = quad.map(place)
    const [a, b, c, d] = corners
    const warp = Math.hypot(a.x + c.x - b.x - d.x, a.y + c.y - b.y - d.y)
    const perspective = quad.some(vertex => Math.abs(vertex.w - quad[0].w) > 1e-6)
    if (warp < 0.25 && !perspective) {
        drawPolygon(ctx, tile.image, corners)
        return
    }
    const divisions = bilinear || perspective ? Math.max(2, Math.min(4, Math.ceil(Math.sqrt(warp) / 2))) : 1
    if (divisions === 1) {
        drawPolygon(ctx, tile.image, [a, b, c])
        drawPolygon(ctx, tile.image, [a, c, d])
        return
    }

    const { left, top, width: viewWidth, height: viewHeight } = viewport
    const right = left + viewWidth, bottom = top + viewHeight
    const clipped = corners.some(({ x, y }) => x < left || x > right || y < top || y > bottom)
    const drawTriangle = (a: Point, b: Point, c: Point) => {
        if (clipped && (
            Math.max(a.x, b.x, c.x) < left || Math.min(a.x, b.x, c.x) > right
            || Math.max(a.y, b.y, c.y) < top || Math.min(a.y, b.y, c.y) > bottom
        )) return
        drawPolygon(ctx, tile.image, [a, b, c])
    }

    const row = (y: number) => Array.from({ length: divisions + 1 },
        (_, x) => place(vertexAt(quad, x / divisions, y / divisions)))
    let current = row(0)
    for (let y = 1; y <= divisions; y++) {
        const next = row(y)
        for (let x = 0; x < divisions; x++) {
            const a = current[x], b = next[x], c = next[x + 1], d = current[x + 1]
            drawTriangle(a, b, c)
            drawTriangle(a, c, d)
        }
        current = next
    }
}

export class CanvasSurface implements Surface {
    readonly maxSize = 4096

    constructor(private readonly ctx: CanvasRenderingContext2D) {}

    begin(width: number, height: number, viewport: Viewport) {
        this.ctx.setTransform(1, 0, 0, 1, 0, 0)
        this.ctx.globalAlpha = 1
        this.ctx.fillStyle = "#000"
        this.ctx.fillRect(0, 0, width, height)
        this.ctx.save()
        this.ctx.beginPath()
        this.ctx.rect(viewport.left, viewport.top, viewport.width, viewport.height)
        this.ctx.clip()
    }

    finish() {
        this.ctx.restore()
    }

    overlay(image: AnyCanvas, viewport: Viewport, additive: boolean, region: Region) {
        const ctx = this.ctx
        ctx.save()
        ctx.setTransform(1, 0, 0, 1, 0, 0)
        ctx.globalAlpha = 1
        ctx.globalCompositeOperation = additive ? "lighter" : "source-over"
        ctx.drawImage(image, viewport.left + region.left, viewport.top + region.top)
        ctx.restore()
    }

    backdrop(): BackdropLayer {
        const ctx = this.ctx
        return {
            draw(image, width, height, vertices, viewport) {
                const quad = Array.from({ length: QUAD_VERTICES }, (_, corner) => {
                    const i = corner * VERTEX_COMPONENTS
                    return { x: vertices[i], y: vertices[i + 1], w: vertices[i + 3], u: vertices[i + 4], v: vertices[i + 5] }
                })
                ctx.imageSmoothingEnabled = true
                ctx.globalAlpha = 1
                paintQuad(ctx, { image, left: 0, top: 0 }, quad, viewport, width, height, false)
            },
            dispose() {},
        }
    }

    texture(image: TextureImage, smooth = false): TextureLayer {
        const { width, height } = image
        let atlas: AnyCanvas
        const borrowed = "getContext" in image
        if (borrowed) {
            atlas = image
        } else {
            const { canvas, context } = backingCanvas(width, height)
            context.drawImage(image, 0, 0)
            atlas = canvas
        }
        const original = { image: atlas, left: 0, top: 0 }
        const tinted = new Map<string, ImageTile>()
        const ctx = this.ctx

        function tile(quad: Vertex[], red: number, green: number, blue: number): ImageTile {
            if (red === 1 && green === 1 && blue === 1) return original
            const left = Math.max(0, Math.floor(Math.min(...quad.map(vertex => vertex.u)) * width))
            const top = Math.max(0, Math.floor(Math.min(...quad.map(vertex => vertex.v)) * height))
            const right = Math.min(width, Math.ceil(Math.max(...quad.map(vertex => vertex.u)) * width))
            const bottom = Math.min(height, Math.ceil(Math.max(...quad.map(vertex => vertex.v)) * height))
            if (!(right > left && bottom > top)) return original
            const key = [left, top, right, bottom, red, green, blue].join(":")
            const existing = tinted.get(key)
            if (existing) return existing
            const w = right - left, h = bottom - top
            const { canvas, context } = backingCanvas(w, h)
            context.drawImage(atlas, left, top, w, h, 0, 0, w, h)
            const pixels = context.getImageData(0, 0, w, h)
            for (let i = 0; i < pixels.data.length; i += 4) {
                pixels.data[i] *= red
                pixels.data[i + 1] *= green
                pixels.data[i + 2] *= blue
            }
            context.putImageData(pixels, 0, 0)
            const result = { image: canvas, left, top }
            if (tinted.size === tintLimit) {
                const oldest = tinted.keys().next().value
                if (oldest !== undefined) tinted.delete(oldest)
            }
            tinted.set(key, result)
            return result
        }

        return {
            draw(vertices, viewport) {
                ctx.imageSmoothingEnabled = smooth
                for (let start = 0; start < vertices.length; start += QUAD_VERTICES * VERTEX_COMPONENTS) {
                    const alpha = vertices[start + 9]
                    if (!(alpha > 0)) continue
                    const quad = Array.from({ length: QUAD_VERTICES }, (_, corner) => {
                        const i = start + corner * VERTEX_COMPONENTS
                        return { x: vertices[i], y: vertices[i + 1], w: vertices[i + 3], u: vertices[i + 4], v: vertices[i + 5] }
                    })
                    const image = tile(quad, vertices[start + 6], vertices[start + 7], vertices[start + 8])
                    ctx.globalAlpha = Math.min(1, alpha)
                    paintQuad(ctx, image, quad, viewport, width, height, vertices[start + 22] !== 0)
                }
            },
            dispose() {
                if (!borrowed) atlas.width = 0
                tinted.clear()
            },
        }
    }
}
