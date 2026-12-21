import type { AtlasSource } from "../../dist/types.js"

export async function basicSkin(): Promise<AtlasSource> {
    const cell = 64
    const canvas = document.createElement("canvas")
    canvas.width = canvas.height = cell * 8
    const ctx = canvas.getContext("2d")!
    const sprites: { name: string, x: number, y: number, w: number, h: number }[] = []
    function sprite(name: string, color: string, shape = "flat") {
        const x = sprites.length % 8 * cell
        const y = Math.floor(sprites.length / 8) * cell
        sprites.push({ name, x, y, w: cell, h: cell })
        ctx.save()
        ctx.translate(x, y)
        ctx.fillStyle = color
        if (name === "#JUDGMENT_LINE") {
            ctx.fillRect(0, 27, cell, 10)
        } else if (shape === "head") {
            const gradient = ctx.createLinearGradient(0, 0, 0, cell)
            gradient.addColorStop(0, "#fff")
            gradient.addColorStop(0.3, color)
            gradient.addColorStop(1, color)
            ctx.fillStyle = gradient
            ctx.beginPath()
            ctx.roundRect(1, 3, 62, 58, 6)
            ctx.fill()
            ctx.fillStyle = "#ffffffc0"
            ctx.fillRect(6, 41, 52, 8)
        } else if (shape === "arrow") {
            ctx.fill(new Path2D("M2 38 L32 2 L62 38 L62 60 L32 27 L2 60 Z"))
        } else if (shape === "tick") {
            ctx.fill(new Path2D("M32 1 L63 32 L32 63 L1 32 Z"))
        } else {
            ctx.fillRect(0, 0, cell, cell)
            if (name === "#LANE") {
                ctx.fillStyle = "#889ecc66"
                ctx.fillRect(0, 0, 1, cell)
            }
        }
        ctx.restore()
    }

    sprite("#LANE", "#13223ccc")
    sprite("#STAGE_LEFT_BORDER", "#829ecf")
    sprite("#STAGE_RIGHT_BORDER", "#829ecf")
    sprite("#JUDGMENT_LINE", "#f0faff")
    sprite("#SIMULTANEOUS_CONNECTION_NEUTRAL", "#ffffff88")
    const colors = {
        CYAN: "#32c8f5", GREEN: "#48edb0", YELLOW: "#ffcb42", RED: "#ff5275",
        BLUE: "#507aff", PURPLE: "#b177ff", NEUTRAL: "#c7ddff",
    }
    for (const [key, color] of Object.entries(colors)) {
        sprite("#NOTE_HEAD_" + key, color, "head")
        sprite("#NOTE_TICK_" + key, color, "tick")
        sprite("#NOTE_CONNECTION_" + key + "_SEAMLESS", color + "aa")
        sprite("#DIRECTIONAL_MARKER_" + key, color, "arrow")
    }
    const data = new Blob([JSON.stringify({ width: canvas.width, height: canvas.height, interpolation: true, sprites })])
    const texture = await new Promise<Blob>((resolve, reject) => canvas.toBlob(blob =>
        blob ? resolve(blob) : reject(new Error("Could not create the default skin"))))
    return { data, texture }
}
