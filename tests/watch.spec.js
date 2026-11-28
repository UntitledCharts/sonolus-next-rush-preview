import { test, expect } from "@playwright/test"
import { decompressSync, EngineArchetypeName, SkinSpriteName } from "@sonolus/core"
import { createServer } from "node:http"
import { readFile } from "node:fs/promises"
import { resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { crc32, deflateSync, gzipSync } from "node:zlib"
import { bestdoriToLevelData } from "sonolus-bandori-engine"
import { uscToLevelData } from "sonolus-next-rush-engine"

const engine = (pkg, key) => fileURLToPath(import.meta.resolve(`${pkg}/${key}`))
const assets = Object.fromEntries(await Promise.all(["EngineWatchData", "EngineRom", "EngineConfiguration"].map(async key =>
    [`/${key}`, await readFile(engine("sonolus-next-rush-engine", key))])))
const watch = decompressSync(assets["/EngineWatchData"])
for (const key of ["EngineWatchData", "EngineConfiguration"]) {
    assets[`/bandori/${key}`] = await readFile(engine("sonolus-bandori-engine", key))
}
const sprites = watch.skin.sprites.filter(({ name }) =>
    /^#(?:LANE|JUDGMENT_LINE|SLOT|STAGE|NOTE_)/.test(name))
function flashEffect(name) {
    const size = { from: { c: 0.6 }, to: { c: 1 } }
    return { name, groups: [{ count: 1, particles: [{
        sprite: 0, color: "#24ff8a", start: 0, duration: 1, w: size, h: size,
        a: { from: { c: 1 }, to: { c: 0.4 } },
    }] }] }
}

function wav(seconds = 0.1) {
    const samples = Math.round(seconds * 8000)
    const data = Buffer.alloc(44 + samples * 2)
    data.write("RIFF", 0)
    data.writeUInt32LE(data.length - 8, 4)
    data.write("WAVEfmt ", 8)
    data.writeUInt32LE(16, 16)
    data.writeUInt16LE(1, 20)
    data.writeUInt16LE(1, 22)
    data.writeUInt32LE(8000, 24)
    data.writeUInt32LE(16000, 28)
    data.writeUInt16LE(2, 32)
    data.writeUInt16LE(16, 34)
    data.write("data", 36)
    data.writeUInt32LE(samples * 2, 40)
    return data
}

function zip(name, data) {
    const filename = Buffer.from(name)
    const entry = Buffer.alloc(30)
    entry.writeUInt32LE(0x04034b50)
    entry.writeUInt16LE(20, 4)
    entry.writeUInt32LE(crc32(data), 14)
    entry.writeUInt32LE(data.length, 18)
    entry.writeUInt32LE(data.length, 22)
    entry.writeUInt16LE(filename.length, 26)
    const directory = Buffer.alloc(46)
    directory.writeUInt32LE(0x02014b50)
    directory.writeUInt16LE(20, 4)
    entry.copy(directory, 6, 4, 28)
    const end = Buffer.alloc(22)
    end.writeUInt32LE(0x06054b50)
    end.writeUInt16LE(1, 8)
    end.writeUInt16LE(1, 10)
    end.writeUInt32LE(directory.length + filename.length, 12)
    end.writeUInt32LE(entry.length + filename.length + data.length, 16)
    return Buffer.concat([entry, filename, data, directory, filename, end])
}

const root = fileURLToPath(new URL("../web/", import.meta.url))
const colors = ["#297ada", "#ee467d", "#72e68c", "#eee85f", "#ecbdff"]
const chart = uscToLevelData({
    offset: 0,
    objects: [
        { type: "bpm", beat: 0, bpm: 120 },
        { type: "bpm", beat: 8, bpm: 180 },
        { type: "timeScaleGroup", changes: [{ beat: 0, timeScale: 1 }, { beat: 7, timeScale: 0.75 }] },
        { type: "single", beat: 4, lane: -3, size: 1, timeScaleGroup: 0, critical: false, trace: false },
        { type: "single", beat: 6, lane: 3, size: 1, timeScaleGroup: 0, critical: true, trace: false, direction: "up" },
        { type: "slide", critical: false, connections: [
            { type: "start", beat: 8, lane: -2, size: 1, timeScaleGroup: 0, critical: false, ease: "inout", judgeType: "normal" },
            { type: "tick", beat: 9, lane: 0, size: 1, timeScaleGroup: 0, ease: "out" },
            { type: "end", beat: 11, lane: 4, size: 1, timeScaleGroup: 0, critical: false, judgeType: "normal" },
        ] },
    ],
})

function testSkin(sprites) {
    return {
        width: sprites.length * 4, height: 4, interpolation: false,
        sprites: sprites.map(({ name }, i) => ({ name, x: i * 4, y: 0, w: 4, h: 4 })),
    }
}
const skin = testSkin(sprites)
const atlas = solidAtlas(skin)
const bandoriWatch = decompressSync(assets["/bandori/EngineWatchData"])
const bandoriSkin = testSkin(bandoriWatch.skin.sprites)
const bandoriAtlas = solidAtlas(bandoriSkin)
const bandoriChart = bestdoriToLevelData([
    { type: "BPM", beat: 0, bpm: 120 },
    { type: "Single", beat: 4, lane: -2 },
    { type: "Single", beat: 4, lane: 2, flick: true },
    { type: "BPM", beat: 6, bpm: 240 },
    { type: "Slide", connections: [
        { beat: 8, lane: 1 },
        { beat: 10, lane: -1 },
        { beat: 14, lane: 0 },
    ] },
])
function solidAtlas(skin) {
    const header = Buffer.alloc(13)
    header.writeUInt32BE(skin.width)
    header.writeUInt32BE(skin.height, 4)
    header.set([8, 2], 8)
    const row = Buffer.alloc(1 + skin.width * 3)
    for (let x = 0; x < skin.width; x++) {
        const color = colors[Math.floor(x / 4) % colors.length].slice(1)
        Buffer.from(color, "hex").copy(row, 1 + x * 3)
    }
    const chunk = (type, bytes) => {
        const data = Buffer.concat([Buffer.from(type), bytes])
        const size = Buffer.alloc(4), checksum = Buffer.alloc(4)
        size.writeUInt32BE(bytes.length)
        checksum.writeUInt32BE(crc32(data))
        return Buffer.concat([size, data, checksum])
    }
    return Buffer.concat([
        Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header),
        chunk("IDAT", deflateSync(Buffer.concat(Array(skin.height).fill(row)))),
        chunk("IEND", Buffer.alloc(0)),
    ])
}

let server, base, objectStore, objectOrigin
test.use({
    launchOptions: {
        executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined,
        args: ["--enable-unsafe-swiftshader"],
    },
})

test.beforeAll(async () => {
    server = createServer(async (req, res) => {
        const path = new URL(req.url, "http://localhost").pathname
        function send(type, bytes) {
            res.setHeader("Content-Type", type)
            res.end(bytes)
        }
        if (Object.hasOwn(assets, path)) return send("application/octet-stream", assets[path])
        if (path === "/") return send("text/html", '<!doctype html><canvas style="display:block;width:480px;height:270px"></canvas>')
        if (path === "/level") return send("application/octet-stream", gzipSync(JSON.stringify(chart)))
        if (path === "/skin") return send("application/json", JSON.stringify(skin))
        if (path === "/atlas") return send("image/png", atlas)
        if (path === "/bandori/level") return send("application/json", JSON.stringify(bandoriChart))
        if (path === "/bandori/skin") return send("application/json", JSON.stringify(bandoriSkin))
        if (path === "/bandori/atlas") return send("image/png", bandoriAtlas)
        if (path === "/particles") return send("application/json", JSON.stringify({
            width: skin.width, height: 4, sprites: [skin.sprites[0]],
            effects: watch.particle.effects.filter(({ name }) =>
                /^#(?:NOTE|LANE)/.test(name)).map(({ name }) => flashEffect(name)),
        }))
        if (path === "/effect") return send("application/json", JSON.stringify({
            clips: [{ name: "#PERFECT", filename: "hit.wav" }, { name: "#PERFECT_ALTERNATIVE", filename: "hit.wav" }],
        }))
        if (path === "/audio.zip") return send("application/zip", zip("hit.wav", wav()))
        if (path === "/bgm.wav") return send("audio/wav", wav(8))
        try {
            const file = resolve(root, `.${path}`)
            if (!file.startsWith(root.endsWith(sep) ? root : root + sep)) throw new Error()
            send(path.endsWith(".wasm") ? "application/wasm" : "text/javascript", await readFile(file))
        } catch {
            res.writeHead(404).end()
        }
    })
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
    base = `http://127.0.0.1:${server.address().port}`

    objectStore = createServer((req, res) => {
        res.setHeader("Access-Control-Allow-Origin", base)
        res.setHeader("Access-Control-Allow-Headers", "X-Preview-Access")
        if (req.method === "OPTIONS") return res.writeHead(204).end()

        const url = new URL(req.url, "http://localhost")
        if (url.pathname === "/EngineWatchData" && url.searchParams.get("X-Amz-Signature") === "test+signature/") {
            return res.writeHead(200, { "Content-Type": "application/octet-stream" }).end(assets["/EngineWatchData"])
        }
        if (url.pathname === "/SkinTexture" && req.headers["x-preview-access"] === "valid") {
            return res.writeHead(200, { "Content-Type": "image/png" }).end(atlas)
        }
        res.writeHead(403).end()
    })
    await new Promise(resolve => objectStore.listen(0, "127.0.0.1", resolve))
    objectOrigin = `http://127.0.0.1:${objectStore.address().port}`
})

test.afterAll(async () => {
    await Promise.all([server, objectStore].filter(Boolean).map(instance =>
        new Promise(resolve => instance.close(resolve))))
})

test("renders an npm Next RUSH chart, seeks both ways, and adapts to its container", async ({ page }) => {
    await page.goto(base)
    const initial = await page.evaluate(async () => {
        const { WatchPreview } = await import("/index.js")
        const canvas = document.querySelector("canvas")
        const player = await WatchPreview.create(canvas, {
            watch: "/EngineWatchData", configuration: "/EngineConfiguration", rom: "/EngineRom",
            level: "/level", skin: { data: "/skin", texture: "/atlas" },
        })
        window.player = player
        player.addEventListener("frame", event => { window.frame = event.detail })
        player.seek(1.8)
        const gl = canvas.getContext("webgl2")
        const pixels = new Uint8Array(canvas.width * canvas.height * 4)
        gl.readPixels(0, 0, canvas.width, canvas.height, gl.RGBA, gl.UNSIGNED_BYTE, pixels)
        return { duration: player.duration, frame: window.frame, lit: pixels.some((v, i) => i % 4 !== 3 && v !== 0) }
    })
    expect(initial.duration).toBeCloseTo(6)
    expect(initial.lit).toBeTruthy()
    expect(initial.frame.draws.length).toBeGreaterThan(1)
    expect(initial.frame.draws.some(d => sprites[d.sprite].name.startsWith("#NOTE_"))).toBeTruthy()
    const seek = await page.evaluate(() => {
        const before = window.frame.draws
        player.seek(4.6)
        const forward = window.frame.draws
        player.seek(1.8)
        return { before, forward, backward: window.frame.draws, time: player.currentTime }
    })
    expect(seek.time).toBe(1.8)
    expect(seek.forward).not.toEqual(initial.frame.draws)
    expect(seek.backward).toEqual(seek.before)

    await page.evaluate(() => { player.canvas.style.cssText = "width:211px;height:300px;display:block" })
    await expect.poll(() => page.evaluate(() => player.canvas.width / player.canvas.height)).toBeCloseTo(211 / 300)
    expect(await page.evaluate(() => window.frame.background[0])).not.toBe(initial.frame.background[0])
    expect(await page.evaluate(() => window.frame.draws.length)).toBeGreaterThan(0)

    await page.evaluate(() => player.play())
    await expect.poll(() => page.evaluate(() => player.currentTime)).toBeGreaterThan(1.85)
    await page.evaluate(() => player.pause())
    expect(await page.evaluate(() => player.paused)).toBeTruthy()
    await page.evaluate(() => player.dispose())
})


test("plays BGM and ZIP sound effects with Sonolus particles and embedded controls", async ({ page }) => {
    await page.goto(base)
    await page.evaluate(async () => {
        const starts = []
        const start = AudioBufferSourceNode.prototype.start
        AudioBufferSourceNode.prototype.start = function (...args) {
            starts.push(args)
            return start.apply(this, args)
        }
        const { mountWatchPreview } = await import("/index.js")
        const container = document.createElement("div")
        container.style.cssText = "width:420px;height:270px"
        document.body.replaceChildren(container)
        const player = await mountWatchPreview(container, {
            watch: "/EngineWatchData", configuration: "/EngineConfiguration", rom: "/EngineRom",
            level: "/level", skin: { data: "/skin", texture: "/atlas" },
            particle: { data: "/particles", texture: "/atlas" },
            effect: { data: "/effect", audio: "/audio.zip" }, bgm: "/bgm.wav",
        })
        window.player = player
        window.starts = starts
        window.maxParticles = 0
        player.addEventListener("frame", ({ detail }) => window.maxParticles = Math.max(window.maxParticles, detail.particleDraws.length))
        player.seek(1.75)
    })
    await page.getByRole("button", { name: "Play", exact: true }).click()
    await expect.poll(() => page.evaluate(() => window.starts.length)).toBeGreaterThan(1)
    expect(await page.evaluate(() => window.starts[0][1])).toBeCloseTo(1.75)
    expect(await page.evaluate(() => player.duration)).toBeCloseTo(8)
    await expect.poll(() => page.evaluate(() => window.maxParticles)).toBeGreaterThan(0)
    await page.getByRole("button", { name: "Pause", exact: true }).click()
    const slider = page.getByRole("slider", { name: "Playback position" })
    await slider.focus()
    await page.keyboard.press("Home")
    await expect.poll(() => page.evaluate(() => player.currentTime)).toBe(0)
    await page.evaluate(() => player.dispose())
    await expect(slider).toHaveCount(0)
})

test("renders Bandori without Watch archetypes for its BPM changes", async ({ page }) => {
    expect(bandoriWatch.archetypes.some(({ name }) => name === EngineArchetypeName.BpmChange)).toBe(false)
    await page.goto(base)
    const result = await page.evaluate(async () => {
        const { WatchPreview } = await import("/index.js")
        const player = await WatchPreview.create(document.querySelector("canvas"), {
            watch: "/bandori/EngineWatchData",
            configuration: "/bandori/EngineConfiguration",
            level: "/bandori/level",
            skin: { data: "/bandori/skin", texture: "/bandori/atlas" },
        })
        let draws
        player.addEventListener("frame", ({ detail }) => { draws = detail.draws })
        player.seek(1.8)
        const before = draws
        player.seek(3.65)
        const after = draws
        player.seek(1.8)
        const backward = draws
        const duration = player.duration
        player.dispose()
        return { before, after, backward, duration }
    })
    const names = draws => draws.map(draw => bandoriSkin.sprites[draw.sprite].name)
    expect(result.duration).toBeCloseTo(6)
    expect(names(result.before)).toContain(SkinSpriteName.NoteHeadCyan)
    expect(names(result.after)).toContain(SkinSpriteName.NoteConnectionGreen)
    expect(result.backward).toEqual(result.before)
})

test("loads cross-origin signed URLs and authenticated requests alongside supplied resources", async ({ page }) => {
    await page.goto(base)
    const result = await page.evaluate(async origin => {
        const { WatchPreview, mountWatchPreview } = await import("/index.js")
        const canvas = document.querySelector("canvas")
        const source = {
            watch: async () => new URL(`${origin}/EngineWatchData?X-Amz-Signature=test%2Bsignature%2F`),
            configuration: new Request("/EngineConfiguration"),
            rom: () => fetch("/EngineRom"),
            level: await fetch("/level"),
            skin: {
                data: () => fetch("/skin"),
                texture: new Request(`${origin}/SkinTexture`, { headers: { "X-Preview-Access": "valid" } }),
            },
            wasm: () => fetch("/sonolus_watch_preview.wasm"),
        }
        const host = document.createElement("div")
        host.style.cssText = "width:480px;height:270px"
        document.body.append(host)
        const pending = mountWatchPreview(host, source)
        const controls = host.firstElementChild.shadowRoot
        const button = controls.querySelector("button")
        const timeline = controls.querySelector("input")
        const disabledWhileLoading = button.disabled && timeline.disabled
        const player = await pending
        const enabledWhenReady = !button.disabled && !timeline.disabled
        let draws
        player.addEventListener("frame", ({ detail }) => { draws = detail.draws })
        player.seek(1.8)
        player.dispose()

        try {
            await WatchPreview.create(canvas, {
                ...source,
                watch: `${origin}/EngineWatchData?X-Amz-Signature=expired`,
                level: "/level",
            })
            return { draws, disabledWhileLoading, enabledWhenReady }
        } catch (error) {
            return { draws, disabledWhileLoading, enabledWhenReady, error: error.message }
        }
    }, objectOrigin)
    expect(result.draws.some(draw => sprites[draw.sprite].name.startsWith("#NOTE_"))).toBeTruthy()
    expect(result.disabledWhileLoading).toBeTruthy()
    expect(result.enabledWhenReady).toBeTruthy()
    expect(result.error).toBe("Could not load resource (HTTP 403)")
})
