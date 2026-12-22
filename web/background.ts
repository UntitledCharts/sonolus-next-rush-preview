import { context2d, createCanvas } from "./canvas.js"
import type { TextureImage } from "./types.js"

export interface BackgroundData {
    aspectRatio?: number
    fit: "width" | "height" | "contain" | "cover"
    color: string
    scaleX?: number
    scaleY?: number
}

export interface BackgroundConfiguration {
    blur: number
    mask: string
}

export interface BackgroundLayout {
    data?: BackgroundData
    configuration?: BackgroundConfiguration
}

export interface BackgroundTexture {
    image: TextureImage
    layout?: BackgroundLayout
}

function canvasLayer(width: number, height: number) {
    const canvas = createCanvas(width, height)
    const context = context2d(canvas)
    if (!context) throw new Error("Could not compose the Sonolus background")
    return { canvas, context }
}

function finite(value: number | undefined, fallback: number) {
    return typeof value === "number" && Number.isFinite(value) ? value : fallback
}

function fitWidth(fit: BackgroundData["fit"] | undefined, width: number, atFullHeight: number) {
    switch (fit) {
        case "width": return width
        case "height": return atFullHeight
        case "contain": return Math.min(width, atFullHeight)
        default: return Math.max(width, atFullHeight)
    }
}

function boxBlur(
    source: Uint8ClampedArray, target: Uint8ClampedArray,
    lineLength: number, lines: number, pixelStride: number, lineStride: number, radius: number,
) {
    const count = 2 * radius + 1
    for (let line = 0; line < lines; line++) {
        const start = line * lineStride
        for (let channel = 0; channel < 4; channel++) {
            const base = start + channel
            let sum = 0
            for (let i = 0; i <= Math.min(radius, lineLength - 1); i++) sum += source[base + i * pixelStride]
            for (let i = 0; i < lineLength; i++) {
                target[base + i * pixelStride] = sum / count
                const leaving = i - radius
                const entering = i + radius + 1
                if (leaving >= 0) sum -= source[base + leaving * pixelStride]
                if (entering < lineLength) sum += source[base + entering * pixelStride]
            }
        }
    }
}

function softwareBlur(context: CanvasRenderingContext2D, width: number, height: number, sigma: number) {
    // Three box passes approximate a Gaussian with the same variance.
    const radius = Math.round(Math.hypot(sigma, 0.5) - 0.5)
    if (radius < 1) return
    const image = context.getImageData(0, 0, width, height)
    const pixels = image.data
    const scratch = new Uint8ClampedArray(pixels.length)
    for (let i = 0; i < pixels.length; i += 4) {
        const alpha = pixels[i + 3] / 255
        for (let c = 0; c < 3; c++) pixels[i + c] *= alpha
    }
    for (let pass = 0; pass < 3; pass++) {
        boxBlur(pixels, scratch, width, height, 4, width * 4, radius)
        boxBlur(scratch, pixels, height, width, width * 4, 4, radius)
    }
    for (let i = 0; i < pixels.length; i += 4) {
        const alpha = pixels[i + 3]
        if (alpha) for (let c = 0; c < 3; c++) pixels[i + c] *= 255 / alpha
    }
    context.putImageData(image, 0, 0)
}

function blurImage(image: TextureImage, width: number, height: number, radius: number, maxSize: number) {
    const ratio = Math.min(1, maxSize / Math.max(width, height))
    const w = Math.max(1, Math.round(width * ratio))
    const h = Math.max(1, Math.round(height * ratio))
    const { canvas, context } = canvasLayer(w, h)
    const sigma = radius * ratio
    if (typeof context.filter === "string") {
        context.filter = `blur(${sigma}px)`
        context.drawImage(image, 0, 0, w, h)
    } else {
        context.drawImage(image, 0, 0, w, h)
        softwareBlur(context, w, h, sigma)
    }
    return canvas
}

export function backgroundSize(image: TextureImage, aspect: number, viewport: { width: number, height: number }, maxSize: number) {
    // The viewport sets the resolution budget. The engine's quad sets the shape.
    const height = Math.min(
        maxSize / Math.max(1, aspect),
        Math.max(Math.min(viewport.height, viewport.width / aspect), image.height, image.width / aspect),
    )
    return { width: Math.max(1, Math.round(height * aspect)), height: Math.max(1, Math.round(height)) }
}

export function composeBackground(source: BackgroundTexture, width: number, height: number, maxSize: number) {
    const { image, layout } = source
    const data = layout?.data
    const configuration = layout?.configuration
    const { canvas, context } = canvasLayer(width, height)
    context.fillStyle = data?.color ?? "#000"
    context.fillRect(0, 0, width, height)

    const imageAspect = finite(data?.aspectRatio, 0)
    const aspect = imageAspect > 0 ? imageAspect : image.width / image.height
    const fittedWidth = fitWidth(data?.fit, width, height * aspect)
    const fittedHeight = fittedWidth / aspect
    const scaleX = finite(data?.scaleX, 1), scaleY = finite(data?.scaleY, 1)
    const drawnWidth = fittedWidth * Math.abs(scaleX)
    const drawnHeight = fittedHeight * Math.abs(scaleY)
    if (drawnWidth > 0 && drawnHeight > 0 && Number.isFinite(drawnWidth) && Number.isFinite(drawnHeight)) {
        const blur = Math.min(1, Math.max(0, finite(configuration?.blur, 0)))
        const texture = blur
            ? blurImage(image, fittedWidth, fittedHeight, height * blur * 0.1, maxSize)
            : image
        context.save()
        context.translate(width / 2, height / 2)
        context.scale(Math.sign(scaleX), Math.sign(scaleY))
        context.drawImage(texture, -drawnWidth / 2, -drawnHeight / 2, drawnWidth, drawnHeight)
        context.restore()
    }

    context.fillStyle = "#0000"
    context.fillStyle = configuration?.mask ?? "#0000"
    context.fillRect(0, 0, width, height)
    return canvas
}
