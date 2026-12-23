import { test, expect } from "@playwright/test"
import { decompressSync } from "@sonolus/core"
import { createServer } from "node:http"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { execFileSync } from "node:child_process"
import { resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { crc32, deflateSync, gzipSync } from "node:zlib"
import { uscToLevelData } from "sonolus-next-rush-engine"

const engine = key => fileURLToPath(import.meta.resolve(`sonolus-next-rush-engine/${key}`))
const assets = Object.fromEntries(await Promise.all(["EngineWatchData", "EngineRom", "EngineConfiguration"].map(async key =>
    [`/${key}`, await readFile(engine(key))])))
const watch = decompressSync(assets["/EngineWatchData"])
const sprites = watch.skin.sprites.filter(({ name }) =>
    /^#(?:LANE|JUDGMENT_LINE|SLOT|STAGE|NOTE_)/.test(name))
function flashEffect(name) {
    const size = { from: { c: 0.6 }, to: { c: 1 } }
    return { name, groups: [{ count: 1, particles: [{
        sprite: 0, color: "#24ff8a", start: 0, duration: 1, w: size, h: size,
        a: { from: { c: 1 }, to: { c: 0.4 } },
    }] }] }
}

function wav(seconds = 0.1, frequency = 0) {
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
    for (let i = 0; frequency && i < samples; i++) data.writeInt16LE(Math.round(Math.sin(2 * Math.PI * frequency * i / 8000) * 12000), 44 + i * 2)
    return data
}

function zip(files) {
    const entries = [], directory = []
    let offset = 0
    for (const [name, data] of Object.entries(files)) {
        const filename = Buffer.from(name)
        const entry = Buffer.alloc(30)
        entry.writeUInt32LE(0x04034b50)
        entry.writeUInt16LE(20, 4)
        entry.writeUInt32LE(crc32(data), 14)
        entry.writeUInt32LE(data.length, 18)
        entry.writeUInt32LE(data.length, 22)
        entry.writeUInt16LE(filename.length, 26)
        const record = Buffer.alloc(46)
        record.writeUInt32LE(0x02014b50)
        record.writeUInt16LE(20, 4)
        entry.copy(record, 6, 4, 28)
        record.writeUInt32LE(offset, 42)
        entries.push(entry, filename, data)
        directory.push(record, filename)
        offset += entry.length + filename.length + data.length
    }
    const records = Buffer.concat(directory)
    const end = Buffer.alloc(22)
    end.writeUInt32LE(0x06054b50)
    end.writeUInt16LE(directory.length / 2, 8)
    end.writeUInt16LE(directory.length / 2, 10)
    end.writeUInt32LE(records.length, 12)
    end.writeUInt32LE(offset, 16)
    return Buffer.concat([...entries, records, end])
}

const root = fileURLToPath(new URL("../dist/", import.meta.url))
const ffmpegRoot = fileURLToPath(new URL("../node_modules/@ffmpeg/core/dist/esm/", import.meta.url))
const colors = ["#297ada", "#ee467d", "#72e68c", "#eee85f", "#ecbdff"]
const chart = uscToLevelData({
    offset: 0.5,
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

const skin = {
    width: sprites.length * 4, height: 4, interpolation: false,
    sprites: sprites.map(({ name }, i) => ({ name, x: i * 4, y: 0, w: 4, h: 4 })),
}
const atlas = solidAtlas(skin)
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
            // every file may be used by a cross-origin isolated page, and the workers it starts
            res.setHeader("Cross-Origin-Resource-Policy", "same-origin")
            res.setHeader("Cross-Origin-Embedder-Policy", "require-corp")
            res.end(bytes)
        }
        if (Object.hasOwn(assets, path)) return send("application/octet-stream", assets[path])
        if (path === "/isolated") {
            res.setHeader("Cross-Origin-Opener-Policy", "same-origin")
            return send("text/html", '<!doctype html><canvas style="display:block;width:480px;height:270px"></canvas>')
        }
        if (path === "/") return send("text/html", '<!doctype html><canvas style="display:block;width:480px;height:270px"></canvas>')
        if (path === "/level") return send("application/octet-stream", gzipSync(JSON.stringify(chart)))
        if (path === "/skin") return send("application/json", JSON.stringify(skin))
        if (path === "/atlas") return send("image/png", atlas)
        if (path === "/BackgroundData") return send("application/octet-stream", gzipSync(JSON.stringify({
            aspectRatio: 1, fit: "contain", color: "#0000ff", scaleX: 0.5, scaleY: 0.75,
        })))
        if (path === "/BackgroundConfiguration") return send("application/json", JSON.stringify({
            scope: "background-test", blur: 0.65, mask: "#ff000080",
        }))
        if (path === "/particles") return send("application/json", JSON.stringify({
            width: skin.width, height: 4, sprites: [skin.sprites[0]],
            effects: watch.particle.effects.filter(({ name }) =>
                /^#(?:NOTE|LANE)/.test(name)).map(({ name }) => flashEffect(name)),
        }))
        if (path === "/effect") return send("application/json", JSON.stringify({
            clips: [{ name: "#PERFECT", filename: "hit.wav" }, { name: "#PERFECT_ALTERNATIVE", filename: "hit.wav" }],
        }))
        if (path === "/effect-hold") return send("application/json", JSON.stringify({
            clips: [{ name: "#PERFECT", filename: "hit.wav" }, { name: "#HOLD", filename: "hit.wav" }],
        }))
        if (path === "/audio.zip") return send("application/zip", zip({ "hit.wav": wav() }))
        if (path === "/bgm.wav") return send("audio/wav", wav(8))
        if (path === "/tone.wav") return send("audio/wav", wav(8, 440))
        if (path.startsWith("/ffmpeg/")) {
            const file = path.slice("/ffmpeg/".length)
            if (file === "ffmpeg-core.js" || file === "ffmpeg-core.wasm") {
                return send(file.endsWith(".wasm") ? "application/wasm" : "text/javascript", await readFile(resolve(ffmpegRoot, file)))
            }
        }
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
        const { mountWatchPreview } = await import("/index.js")
        const container = document.createElement("div")
        container.style.cssText = "width:480px;height:270px"
        document.body.replaceChildren(container)
        const player = await mountWatchPreview(container, {
            watch: "/EngineWatchData", configuration: "/EngineConfiguration", rom: "/EngineRom",
            level: "/level", skin: { data: "/skin", texture: "/atlas" },
        }, { controls: false, offscreen: false })
        const { canvas } = player
        window.player = player
        // the frame is a view of the runtime's output; toJSON gives a plain copy for the test to read
        player.addEventListener("frame", event => { window.frame = event.detail.toJSON() })
        await player.seek(1.8)
        const gl = canvas.getContext("webgl2")
        const pixels = new Uint8Array(canvas.width * canvas.height * 4)
        gl.readPixels(0, 0, canvas.width, canvas.height, gl.RGBA, gl.UNSIGNED_BYTE, pixels)
        return { duration: player.duration, frame: window.frame, lit: pixels.some((v, i) => i % 4 !== 3 && v !== 0) }
    })
    await expect(page.getByRole("slider")).toHaveCount(0)
    expect(initial.duration).toBeCloseTo(6)
    expect(initial.lit).toBeTruthy()
    expect(initial.frame.draws.length).toBeGreaterThan(1)
    expect(initial.frame.draws.some(d => sprites[d.sprite].name.startsWith("#NOTE_"))).toBeTruthy()
    const seek = await page.evaluate(async () => {
        const before = window.frame.draws
        await player.seek(4.6)
        const forward = window.frame.draws
        await player.seek(1.8)
        return { before, forward, backward: window.frame.draws, time: player.currentTime }
    })
    expect(seek.time).toBe(1.8)
    expect(seek.forward).not.toEqual(initial.frame.draws)
    expect(seek.backward).toEqual(seek.before)

    await page.evaluate(() => { player.canvas.style.cssText = "width:211px;height:300px;display:block" })
    await expect.poll(() => page.evaluate(() => player.canvas.width / player.canvas.height)).toBeCloseTo(211 / 300)
    const resized = await page.evaluate(async () => {
        await player.seek(player.currentTime)
        const { canvas } = player
        const gl = canvas.getContext("webgl2")
        const lit = (y, height) => {
            const pixels = new Uint8Array(canvas.width * height * 4)
            gl.readPixels(0, y, canvas.width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels)
            return pixels.some((v, i) => i % 4 !== 3 && v !== 0)
        }
        return { bars: lit(0, 1) || lit(canvas.height - 1, 1), view: lit(0, canvas.height), background: window.frame.background[0] }
    })
    expect(resized.bars).toBeFalsy()
    expect(resized.view).toBeTruthy()
    expect(resized.background).toBe(initial.frame.background[0])

    await page.evaluate(() => player.play())
    await expect.poll(() => page.evaluate(() => player.currentTime)).toBeGreaterThan(1.85)
    await page.evaluate(() => player.pause())
    expect(await page.evaluate(() => player.paused)).toBeTruthy()
    await page.evaluate(() => player.dispose())
})

test("lays the stage out again for a new canvas shape and keeps playing from the same point", async ({ page }) => {
    await page.goto(base)
    const initial = await page.evaluate(async () => {
        const { mountWatchPreview } = await import("/index.js")
        const container = document.createElement("div")
        container.style.cssText = "width:480px;height:270px"
        document.body.replaceChildren(container)
        const player = await mountWatchPreview(container, {
            watch: "/EngineWatchData", configuration: "/EngineConfiguration", rom: "/EngineRom",
            level: "/level", skin: { data: "/skin", texture: "/atlas" },
        }, { controls: false, offscreen: false, relayout: true })
        window.player = player
        player.addEventListener("frame", event => { window.frame = event.detail.toJSON() })
        await player.seek(1.8)
        return window.frame.background
    })
    expect(initial[0]).toBeCloseTo(-16 / 9, 3)

    // a turn resizes the canvas more than once; only the shape it settles at is laid out, and a paused player stays paused
    await page.evaluate(async () => {
        player.canvas.style.cssText = "width:400px;height:300px;display:block"
        await new Promise(resolve => setTimeout(resolve, 50))
        player.canvas.style.cssText = "width:211px;height:300px;display:block"
    })
    await expect.poll(() => page.evaluate(() => window.frame.background[0])).toBeCloseTo(-211 / 300, 2)
    expect(await page.evaluate(() => ({ time: player.currentTime, paused: player.paused }))).toEqual({ time: 1.8, paused: true })

    await page.evaluate(() => player.play())
    await expect.poll(() => page.evaluate(() => player.currentTime)).toBeGreaterThan(1.85)
    const before = await page.evaluate(() => {
        player.canvas.style.cssText = "width:480px;height:270px;display:block"
        return player.currentTime
    })
    await expect.poll(() => page.evaluate(() => window.frame.background[0])).toBeCloseTo(-16 / 9, 2)
    await expect.poll(() => page.evaluate(() => player.paused)).toBe(false)
    expect(await page.evaluate(() => player.currentTime)).toBeGreaterThanOrEqual(before)

    // a settings change under way finishes first, and the layout follows it
    const applied = await page.evaluate(async () => {
        player.canvas.style.cssText = "width:211px;height:300px;display:block"
        await player.setOptions({ "#NOTE_SPEED": 8 })
        return player.getOptions()["#NOTE_SPEED"]
    })
    expect(applied).toBe(8)
    await expect.poll(() => page.evaluate(() => window.frame.background[0])).toBeCloseTo(-211 / 300, 2)
    await page.evaluate(() => player.dispose())
})

test("ignores hidden layouts and honors play and pause during a resize", async ({ page }) => {
    await page.goto(base)
    const result = await page.evaluate(async () => {
        const { mountWatchPreview } = await import("/index.js")
        const host = document.createElement("div")
        host.style.cssText = "width:480px;height:270px"
        document.body.replaceChildren(host)
        const player = await mountWatchPreview(host, {
            watch: "/EngineWatchData", configuration: "/EngineConfiguration", rom: "/EngineRom", level: "/level",
        }, { relayout: true })
        const setAspect = player.engine.setAspect.bind(player.engine)
        const layouts = []
        player.engine.setAspect = aspect => {
            layouts.push(aspect)
            return setAspect(aspect)
        }
        host.style.display = "none"
        await new Promise(resolve => setTimeout(resolve, 500))
        host.style.display = "block"
        const hidden = layouts.slice()
        const resize = async (width, cancel) => {
            const entered = Promise.withResolvers()
            const gate = Promise.withResolvers()
            const done = new Promise(resolve => player.addEventListener("seeked", resolve, { once: true }))
            player.engine.setAspect = async aspect => {
                entered.resolve()
                await gate.promise
                return setAspect(aspect)
            }
            host.style.width = width
            await entered.promise
            const playing = player.play()
            if (cancel) player.pause()
            gate.resolve()
            await Promise.all([playing, done])
            return player.paused
        }
        const pausedAfterPlay = await resize("300px", false)
        const cancelled = await resize("480px", true)
        player.dispose()
        return { hidden, pausedAfterPlay, cancelled }
    })
    expect(result).toEqual({ hidden: [], pausedAfterPlay: false, cancelled: true })
})

test("applies the chart offset to BGM and plays ZIP sound effects with particles and embedded controls", async ({ page }) => {
    await page.goto(base)
    await page.evaluate(async () => {
        const starts = []
        const outputs = new WeakMap()
        const connect = AudioBufferSourceNode.prototype.connect
        AudioBufferSourceNode.prototype.connect = function (output, ...args) {
            outputs.set(this, output)
            return connect.call(this, output, ...args)
        }
        window.outputsByStart = []
        const start = AudioBufferSourceNode.prototype.start
        AudioBufferSourceNode.prototype.start = function (...args) {
            const output = outputs.get(this)
            starts.push([...args, output.context.currentTime])
            window.outputsByStart.push(output)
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
    })
    const slider = page.getByRole("slider", { name: "Playback position" })
    await expect(slider).toHaveAttribute("aria-valuetext", "-0:02 / 0:07")
    expect(await page.evaluate(() => player.currentTime)).toBe(-2)
    await page.evaluate(() => player.seek(player.duration))
    await page.getByRole("button", { name: "Play", exact: true }).click()
    const [when, offset, now] = await page.evaluate(() => window.starts[0])
    expect(when - now).toBeCloseTo(1.5, 1)
    expect(offset).toBe(0)
    await page.evaluate(async () => {
        player.pause()
        window.starts.length = 0
        window.outputsByStart.length = 0
        await player.seek(1.75)
    })
    await page.getByRole("button", { name: "Play", exact: true }).click()
    await expect.poll(() => page.evaluate(() => window.starts.length)).toBeGreaterThan(1)
    expect(await page.evaluate(() => window.starts[0][1])).toBeCloseTo(2.25)
    expect(await page.evaluate(() => player.duration)).toBeCloseTo(7.5)
    await expect.poll(() => page.evaluate(() => window.maxParticles)).toBeGreaterThan(0)
    await page.getByText("Settings", { exact: true }).click()
    const music = page.getByRole("slider", { name: "Music volume", exact: true })
    const effects = page.getByRole("slider", { name: "Sound effect volume", exact: true })
    await page.addStyleTag({ content: ".sonolus-next-rush-preview::part(bgm-volume) { accent-color: rgb(255, 96, 128) }" })
    await expect(music).toHaveCSS("accent-color", "rgb(255, 96, 128)")
    await music.fill("25")
    await effects.fill("60")
    const mix = await page.evaluate(() => ({
        bgm: window.outputsByStart[0].gain.value,
        sfx: window.outputsByStart[1].gain.value,
        paused: player.paused,
    }))
    expect(mix.bgm).toBeCloseTo(0.25)
    expect(mix.sfx).toBeCloseTo(0.6)
    expect(mix.paused).toBe(false)
    await page.getByText("Settings", { exact: true }).click()
    await page.getByRole("button", { name: "Pause", exact: true }).click()
    await page.addStyleTag({ content: ".sonolus-next-rush-preview::part(timeline) { accent-color: rgb(255, 96, 128) }" })
    await expect(slider).toHaveCSS("accent-color", "rgb(255, 96, 128)")
    await slider.focus()
    await page.keyboard.press("Home")
    await expect.poll(() => page.evaluate(() => player.currentTime)).toBe(-2)
    await expect(slider).toHaveAttribute("aria-valuetext", "-0:02 / 0:07")
    await page.evaluate(() => player.dispose())
    await expect(slider).toHaveCount(0)
})

test("schedules sound effects and stops hold loops without frames, as in a hidden tab", async ({ page }) => {
    await page.goto(base)
    await page.evaluate(async () => {
        window.sounds = []
        const start = AudioBufferSourceNode.prototype.start
        AudioBufferSourceNode.prototype.start = function (when, offset) {
            this.sound = { loop: this.loop, start: when }
            window.sounds.push(this.sound)
            return start.call(this, when, offset)
        }
        const stop = AudioBufferSourceNode.prototype.stop
        AudioBufferSourceNode.prototype.stop = function (when) {
            if (this.sound && when !== undefined) this.sound.stop = when
            return stop.call(this, when)
        }
        const { WatchPreview } = await import("/index.js")
        const player = await WatchPreview.create(document.querySelector("canvas"), {
            watch: "/EngineWatchData", configuration: "/EngineConfiguration", rom: "/EngineRom",
            level: "/level", skin: { data: "/skin", texture: "/atlas" },
            effect: { data: "/effect-hold", audio: "/audio.zip" },
        })
        window.hiddenPlayer = player
        await player.seek(1)
        window.requestAnimationFrame = () => 0
        const button = document.createElement("button")
        button.textContent = "Start preview"
        button.onclick = () => player.play()
        document.body.append(button)
    })
    await page.getByRole("button", { name: "Start preview" }).click()
    await expect.poll(() => page.evaluate(() => window.sounds.some(sound => sound.loop && sound.stop !== undefined))).toBe(true)
    const state = await page.evaluate(() => ({
        hold: window.sounds.find(sound => sound.loop),
        effects: window.sounds.filter(sound => !sound.loop).length,
        time: window.hiddenPlayer.currentTime,
    }))
    expect(state.hold.stop - state.hold.start).toBeCloseTo(1, 2)
    expect(state.effects).toBeGreaterThan(0)
    expect(state.time).toBe(1)
    await page.evaluate(() => window.hiddenPlayer.dispose())
})

test("keeps the screen awake while playing and takes the lock back when the page returns", async ({ page }) => {
    await page.addInitScript(() => {
        window.locks = []
        Object.defineProperty(navigator, "wakeLock", {
            value: {
                request: async type => {
                    const lock = new EventTarget()
                    lock.type = type
                    lock.released = false
                    lock.release = async () => {
                        if (lock.released) return
                        lock.released = true
                        lock.dispatchEvent(new Event("release"))
                    }
                    window.locks.push(lock)
                    return lock
                },
            },
        })
    })
    await page.goto(base)
    await page.evaluate(async () => {
        const { WatchPreview } = await import("/index.js")
        window.awakePlayer = await WatchPreview.create(document.querySelector("canvas"), {
            watch: "/EngineWatchData", configuration: "/EngineConfiguration", rom: "/EngineRom",
            level: "/level", skin: { data: "/skin", texture: "/atlas" },
        })
        const button = document.createElement("button")
        button.textContent = "Start preview"
        button.onclick = () => window.awakePlayer.play()
        document.body.append(button)
    })
    const locks = () => page.evaluate(() => window.locks.map(lock => ({ type: lock.type, released: lock.released })))
    await page.getByRole("button", { name: "Start preview" }).click()
    await expect.poll(locks).toEqual([{ type: "screen", released: false }])
    await page.evaluate(async () => {
        await window.locks[0].release()
        document.dispatchEvent(new Event("visibilitychange"))
    })
    await expect.poll(locks).toEqual([{ type: "screen", released: true }, { type: "screen", released: false }])
    await page.evaluate(() => window.awakePlayer.pause())
    await expect.poll(locks).toEqual([{ type: "screen", released: true }, { type: "screen", released: true }])
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")))
    await page.getByRole("button", { name: "Start preview" }).click()
    await expect.poll(() => page.evaluate(() => window.locks.length)).toBe(3)
    await page.evaluate(() => window.awakePlayer.dispose())
    await expect.poll(() => page.evaluate(() => window.locks.every(lock => lock.released))).toBe(true)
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
            wasm: () => fetch("/sonolus_next_rush_preview.wasm"),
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
        await player.seek(1.8)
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

test("matches browser frames across the portable, GC, Memory64 and WASI builds", async ({ page }, info) => {
    await page.goto(base)
    const options = { aspect: 16 / 9, skin: sprites.map(sprite => sprite.name) }
    const frames = await page.evaluate(async options => {
        const { compile, read, vm } = await import("/assets.js")
        const inputs = await Promise.all(["/EngineWatchData", "/level", "/EngineConfiguration", "/EngineRom"].map(url => read(url)))
        const result = []
        for (const suffix of ["", ".modern", ".memory64"]) {
            const bridge = await vm(await compile(`/sonolus_next_rush_preview${suffix}.wasm`))
            const load = () => bridge.load(...inputs, options)
            load()
            const compiled = await bridge.compile()
            const slots = bridge.jit && WebAssembly.Module.exports(bridge.jit.module).length
            const base = bridge.jit?.base
            const frames = [2, 2.05, 4, -2, 3].map(time => Array.from(bridge.frameBytes(time, time !== 2.05)))
            load()
            await bridge.compile()
            if (bridge.jit?.base !== base) throw new Error("Leaked callback table slots")
            result.push({ compiled, slots, frames })
        }
        return result
    }, options)
    expect(frames[0].slots).toBeGreaterThan(1)
    expect(frames[1].slots).toBe(1)
    expect(frames[2].compiled).toBe(false)
    for (const build of frames.slice(1)) expect(build.frames).toEqual(frames[0].frames)
    const cwd = info.outputPath("wasi")
    await mkdir(cwd, { recursive: true })
    for (const [name, bytes] of Object.entries(assets)) await writeFile(resolve(cwd, name.slice(1)), bytes)
    await writeFile(resolve(cwd, "level"), gzipSync(JSON.stringify(chart)))
    await writeFile(resolve(cwd, "options"), JSON.stringify(options))
    const frame = execFileSync("wasmtime", ["run", "-S", "p3", "--dir", ".", resolve(root, "preview-frame.wasip3.wasm"),
        "EngineWatchData", "level", "2", "EngineConfiguration", "EngineRom", "options"], { cwd })
    const { FrameData, DRAW_STRIDE } = await import("../dist/frame.js")
    const expected = FrameData.from(Uint8Array.from(frames[0].frames[0]))
    const actual = FrameData.from(frame)
    expect(actual.drawCount).toBeGreaterThan(0)
    // The WASI math library can round rotated corners a few float32 units differently.
    const values = Array.from(expected.data)
    for (let i = 0; i < expected.drawCount; i++) {
        const quad = expected.drawsAt + i * DRAW_STRIDE + 2
        for (let j = quad; j < quad + 8; j++) values[j] = expect.closeTo(values[j], 6)
    }
    expect(Array.from(actual.data)).toEqual(values)
})

test("falls back to the portable runtime when optional modules are unavailable", async ({ page }) => {
    await page.goto(base)
    const requests = []
    await page.route("**/*.wasm", route => {
        const path = new URL(route.request().url()).pathname
        requests.push(path)
        return path.endsWith("preview.wasm") ? route.continue() : route.abort()
    })
    await page.evaluate(async () => {
        const { WatchPreview } = await import("/index.js")
        const player = await WatchPreview.create(document.querySelector("canvas"), {
            watch: "/EngineWatchData", configuration: "/EngineConfiguration", rom: "/EngineRom",
            level: "/level", runtime: { memory64: true },
        }, { worker: false })
        await player.seek(2)
        player.dispose()
    })
    expect(requests).toEqual(["/sonolus_next_rush_preview.memory64.wasm", "/sonolus_next_rush_preview.modern.wasm",
        "/sonolus_next_rush_preview.wasm"])
})

test("shares parallel updates between workers with the frames of a single runtime", async ({ page }) => {
    await page.addInitScript(() => {
        window.workers = 0
        const Base = window.Worker
        window.Worker = class extends Base {
            constructor(...args) {
                if (window.refuseWorkers) throw new Error("Workers are off")
                super(...args)
                window.workers++
            }
        }
    })
    await page.goto(base)
    const result = await page.evaluate(async () => {
        const { WatchPreview } = await import("/index.js")
        const canvas = document.querySelector("canvas")
        const source = {
            watch: "/EngineWatchData", configuration: "/EngineConfiguration", rom: "/EngineRom",
            level: "/level", skin: { data: "/skin", texture: "/atlas" },
        }
        // frames one after another, so what each frame's parallel updates wrote carries into the next
        async function frames(parallel, worker) {
            const before = window.workers
            const player = await WatchPreview.create(canvas, { ...source, runtime: { parallel } }, worker ? {} : { worker: false })
            const created = window.workers - before
            let draws
            player.addEventListener("frame", ({ detail }) => { draws = JSON.stringify(detail.draws) })
            const seen = []
            for (let time = 0; time < 4; time += 0.25) {
                await player.seek(time)
                seen.push(draws)
            }
            const mode = player.parallel
            player.dispose()
            return { seen, created, mode }
        }
        const single = await frames(false, false)
        const shared = await frames(3, false)
        const inWorker = await frames(2, true)
        window.refuseWorkers = true
        const refused = await frames(3, false)
        window.refuseWorkers = false
        return { single, shared, inWorker, refused }
    })
    expect(result.single.created).toBe(0)
    expect(result.shared.created).toBe(2)
    expect(result.shared.mode).toEqual({ mode: "workers", workers: 3 })
    expect(result.inWorker.mode).toEqual({ mode: "workers", workers: 2 })
    expect(result.refused.mode).toEqual({ mode: "off", workers: 1 })
    expect(result.shared.seen).toEqual(result.single.seen)
    expect(result.inWorker.seen).toEqual(result.single.seen)
    // with no workers to share with, the runtime runs every parallel update itself
    expect(result.refused.created).toBe(0)
    expect(result.refused.seen).toEqual(result.single.seen)
    expect(result.single.seen.filter(draws => draws && draws !== "[]").length).toBeGreaterThan(8)
})

test("runs parallel updates on threads sharing the runtime's memory on a cross-origin isolated page", async ({ page }) => {
    await page.goto(`${base}/isolated`)
    const result = await page.evaluate(async () => {
        const { WatchPreview } = await import("/index.js")
        const canvas = document.querySelector("canvas")
        const source = {
            watch: "/EngineWatchData", configuration: "/EngineConfiguration", rom: "/EngineRom",
            level: "/level", skin: { data: "/skin", texture: "/atlas" },
        }
        async function frames(parallel) {
            const player = await WatchPreview.create(canvas, { ...source, runtime: { parallel } }, { reuseEngine: false })
            let draws
            player.addEventListener("frame", ({ detail }) => { draws = JSON.stringify(detail.draws) })
            const seen = []
            for (let time = 0; time < 4; time += 0.25) {
                await player.seek(time)
                seen.push(draws)
            }
            return { seen, player }
        }
        const single = await frames(false)
        single.player.dispose()
        const threaded = await frames(3)
        return {
            isolated: crossOriginIsolated, single: single.seen, threaded: threaded.seen,
            modes: [single.player.parallel, threaded.player.parallel],
        }
    })
    expect(result.isolated).toBe(true)
    expect(result.modes).toEqual([{ mode: "off", workers: 1 }, { mode: "threads", workers: 3 }])
    // the engine's worker and the two threads it started
    expect(page.workers().length).toBeGreaterThanOrEqual(3)
    expect(result.threaded).toEqual(result.single)
    expect(result.single.filter(draws => draws && draws !== "[]").length).toBeGreaterThan(8)
})

test("reports load progress and renders without a worker", async ({ page }) => {
    await page.goto(base)
    const result = await page.evaluate(async () => {
        const { WatchPreview } = await import("/index.js")
        const canvas = document.querySelector("canvas")
        const source = {
            watch: "/EngineWatchData", configuration: "/EngineConfiguration", rom: "/EngineRom",
            level: "/level", skin: { data: "/skin", texture: "/atlas" },
        }
        const progress = []
        const worker = await WatchPreview.create(canvas, source, { onProgress: value => progress.push(value) })
        worker.dispose()
        const inline = await WatchPreview.create(canvas, source, { worker: false })
        let draws
        inline.addEventListener("frame", ({ detail }) => { draws = detail.draws })
        let seeked = false
        inline.addEventListener("seeked", () => { seeked = true })
        await inline.seek(1.8)
        inline.dispose()
        return { progress, draws, seeked }
    })
    expect(result.progress.at(-1)).toBe(1)
    expect(result.progress.every((value, i) => i === 0 || value >= result.progress[i - 1])).toBeTruthy()
    expect(result.seeked).toBeTruthy()
    expect(result.draws.some(draw => sprites[draw.sprite].name.startsWith("#NOTE_"))).toBeTruthy()
})

test("loads chart and textures concurrently and applies settings from the Next RUSH configuration", async ({ page }) => {
    await page.addInitScript(() => { Object.defineProperty(navigator, "vibrate", { value: undefined }) })
    await page.goto(base)
    const initial = await page.evaluate(async () => {
        const { mountWatchPreview, defaultOptionModes } = await import("/index.js")
        const bytes = new Uint8Array(await (await fetch("/level")).arrayBuffer())
        let requestTexture
        const textureRequested = new Promise(resolve => { requestTexture = resolve })
        const host = document.createElement("div")
        host.style.cssText = "width:480px;height:270px"
        document.body.append(host)
        const player = await mountWatchPreview(host, {
            watch: "/EngineWatchData", configuration: "/EngineConfiguration", rom: "/EngineRom",
            level: async () => { await textureRequested; return bytes },
            skin: { data: "/skin", texture: () => { requestTexture(); return "/atlas" } },
        }, { optionModes: defaultOptionModes })
        window.settingsPlayer = player
        player.addEventListener("frame", ({ detail }) => { window.settingsDraws = detail.draws })
        await player.seek(1.75)
        return { bytes: bytes.byteLength, draws: window.settingsDraws, speed: player.getOptions()["#NOTE_SPEED"] }
    })
    expect(initial.bytes).toBeGreaterThan(0)
    expect(initial.speed).toBe(6)
    await page.getByText("Settings", { exact: true }).click()
    const settings = page.getByRole("form", { name: "Engine settings" })
    const speed = settings.getByRole("slider", { name: "Note speed", exact: true })
    await expect(speed).toHaveValue("6")
    await expect(speed).toBeEnabled()
    await expect(settings.getByRole("slider", { name: "Speed", exact: true })).toBeEnabled()
    expect(await settings.getByRole("checkbox").count()).toBeGreaterThan(0)
    expect(await settings.getByRole("combobox").count()).toBeGreaterThan(0)
    await expect(settings.getByRole("checkbox", { name: "Haptic", exact: true })).toBeDisabled()
    await expect(settings.getByRole("combobox", { name: "Vibration Mode", exact: true })).toHaveCount(0)
    await expect(settings.getByRole("combobox", { name: "Preview Display Mode", exact: true })).toBeDisabled()
    await page.evaluate(() => { document.documentElement.lang = "ko-KR" })
    const korean = page.getByRole("form", { name: "엔진 설정" })
    await expect(korean.getByRole("slider", { name: "노트 속도", exact: true })).toHaveValue("6")
    await expect(korean.getByRole("slider", { name: "롱 노트 불투명도", exact: true })).toBeVisible()
    await expect(korean.getByRole("combobox", { name: "커스텀 점수 표시", exact: true }).locator("option[value='0']")).toHaveText("사용 안 함")
    await expect(page.getByRole("button", { name: "재생", exact: true })).toBeVisible()
    await page.evaluate(() => { document.documentElement.lang = "es-MX" })
    await expect(settings.getByRole("slider", { name: "Long Note Transparency", exact: true })).toBeVisible()
    await speed.fill("10")
    await settings.getByRole("button", { name: "Apply" }).click()
    await expect(settings).not.toBeVisible()
    const applied = await page.evaluate(() => ({
        speed: window.settingsPlayer.getOptions()["#NOTE_SPEED"],
        time: window.settingsPlayer.currentTime,
        draws: window.settingsDraws,
    }))
    expect(applied.speed).toBe(10)
    expect(applied.time).toBe(1.75)
    expect(applied.draws).not.toEqual(initial.draws)
    await page.evaluate(() => window.settingsPlayer.dispose())
})

test("plays at the level speed like Sonolus and applies note haptics without reloading resources", async ({ page }) => {
    await page.addInitScript(() => {
        window.pulses = []
        Object.defineProperty(navigator, "vibrate", {
            value: duration => { window.pulses.push(duration); return true },
        })
        window.musicStarts = []
        const start = AudioBufferSourceNode.prototype.start
        AudioBufferSourceNode.prototype.start = function (...args) {
            window.musicStarts.push({ rate: this.playbackRate.value, offset: args[1] })
            return start.apply(this, args)
        }
    })
    await page.goto(base)
    await page.evaluate(async () => {
        const { WatchPreview } = await import("/index.js")
        const player = await WatchPreview.create(document.querySelector("canvas"), {
            watch: "/EngineWatchData", configuration: "/EngineConfiguration", rom: "/EngineRom",
            level: "/level", skin: { data: "/skin", texture: "/atlas" }, bgm: "/bgm.wav",
        })
        window.speedPlayer = player
        await player.seek(1.3)
        const button = document.createElement("button")
        button.textContent = "Start preview"
        button.onclick = () => player.play()
        document.body.append(button)
    })
    const requests = []
    page.on("request", request => { if (request.resourceType() === "fetch") requests.push(request.url()) })
    await page.getByRole("button", { name: "Start preview" }).click()
    await expect.poll(() => page.evaluate(() => window.speedPlayer.paused)).toBe(false)
    const state = await page.evaluate(async () => {
        const player = window.speedPlayer
        let pauses = 0
        player.addEventListener("pause", () => pauses++)
        const resumed = new Promise(resolve => player.addEventListener("play", resolve, { once: true }))
        const position = player.currentTime
        await player.setOptions({ "#SPEED": 2, "#HAPTIC": 1 })
        const at = player.currentTime
        await resumed
        return {
            available: player.isOptionAvailable("#HAPTIC"),
            pauses,
            paused: player.paused,
            position,
            at,
            duration: player.duration,
            musicStarts: window.musicStarts,
        }
    })
    expect(state.available).toBe(true)
    expect(state.pauses).toBe(1)
    expect(state.paused).toBe(false)
    expect(state.at).toBeCloseTo(state.position / 2, 1)
    expect(state.duration).toBeCloseTo(3.75)
    expect(state.musicStarts.map(start => start.rate)).toEqual([1, 2])
    expect(state.musicStarts[1].offset).toBeCloseTo(state.at * 2 + 0.5, 3)
    await expect.poll(() => page.evaluate(() => window.pulses.length)).toBeGreaterThan(0)
    const rebuild = await page.evaluate(async () => {
        const player = window.speedPlayer
        let pausedAt
        player.addEventListener("pause", () => { pausedAt = player.currentTime }, { once: true })
        const resumedAt = new Promise(resolve => {
            player.addEventListener("play", () => resolve(player.currentTime), { once: true })
        })
        await player.setOptions({ "#NOTE_SPEED": 7 })
        return { pausedAt, resumedAt: await resumedAt, speed: player.getOptions()["#NOTE_SPEED"] }
    })
    expect(rebuild.speed).toBe(7)
    expect(rebuild.resumedAt).toBe(rebuild.pausedAt)
    const seek = await page.evaluate(async () => {
        const player = window.speedPlayer
        player.pause()
        const pulses = window.pulses.length
        await player.seek(4.8)
        player.dispose()
        return { before: pulses, after: window.pulses.length }
    })
    expect(seek.after).toBe(seek.before)
    expect(requests).toEqual([])
})

test("falls back to inline WASM, regular images, and WebGL 1 on a limited browser", async ({ page }) => {
    await page.addInitScript(() => {
        const send = Worker.prototype.postMessage
        Worker.prototype.postMessage = function (message, ...args) {
            if (message.type === "probe") throw new DOMException("WebAssembly.Module cannot be cloned", "DataCloneError")
            return send.call(this, message, ...args)
        }
        window.createImageBitmap = undefined
        const getContext = HTMLCanvasElement.prototype.getContext
        HTMLCanvasElement.prototype.getContext = function (type, ...args) {
            return type === "webgl2" ? null : getContext.call(this, type, ...args)
        }
    })
    await page.goto(base)
    const requests = []
    page.on("request", request => { if (new URL(request.url()).pathname === "/level") requests.push(request.url()) })
    const result = await page.evaluate(async () => {
        const { WatchPreview } = await import("/index.js")
        const player = await WatchPreview.create(document.querySelector("canvas"), {
            watch: "/EngineWatchData", configuration: "/EngineConfiguration", rom: "/EngineRom",
            level: "/level", skin: { data: "/skin", texture: "/atlas" },
        })
        let frame
        player.addEventListener("frame", event => { frame = event.detail.toJSON() })
        await player.seek(1.8)
        const gl = player.canvas.getContext("webgl")
        const pixels = new Uint8Array(player.canvas.width * player.canvas.height * 4)
        gl.readPixels(0, 0, player.canvas.width, player.canvas.height, gl.RGBA, gl.UNSIGNED_BYTE, pixels)
        player.dispose()
        return { frame, lit: pixels.some((value, index) => index % 4 !== 3 && value !== 0) }
    })
    expect(requests).toHaveLength(1)
    expect(result.lit).toBeTruthy()
    expect(result.frame.draws.some(draw => sprites[draw.sprite].name.startsWith("#NOTE_"))).toBeTruthy()
})

test("renders with Canvas 2D and keeps settings available when an engine reads dynamic option indices", async ({ page }) => {
    await page.addInitScript(() => {
        const getContext = HTMLCanvasElement.prototype.getContext
        HTMLCanvasElement.prototype.getContext = function (type, ...args) {
            return type === "webgl2" || type === "webgl" ? null : getContext.call(this, type, ...args)
        }
    })
    await page.goto(base)
    const program = { ...watch, nodes: [...watch.nodes] }
    const levelOptionBlock = 2002
    const optionBlock = program.nodes.findIndex(node => node.value === levelOptionBlock)
    const zero = program.nodes.findIndex(node => node.value === 0)
    const stride = program.nodes.findIndex(node => node.value === 1)
    const dynamic = program.nodes.push({ func: "Add", args: [zero, zero] }) - 1
    const readOption = program.nodes.push({ func: "GetShifted", args: [optionBlock, zero, dynamic, stride] }) - 1
    program.updateSpawn = program.nodes.push({ func: "Execute", args: [readOption, program.updateSpawn] }) - 1
    const result = await page.evaluate(async watchData => {
        const { mountWatchPreview } = await import("/index.js")
        const container = document.createElement("div")
        container.style.cssText = "width:480px;height:270px"
        document.body.replaceChildren(container)
        const player = await mountWatchPreview(container, {
            watch: new Blob([watchData]), configuration: "/EngineConfiguration", rom: "/EngineRom",
            level: "/level", skin: { data: "/skin", texture: "/atlas" },
        }, { offscreen: false })
        window.canvasPlayer = player
        let draws
        player.addEventListener("frame", ({ detail }) => { draws = detail.draws })
        const ctx = player.canvas.getContext("2d")
        const read = () => ctx.getImageData(0, 0, player.canvas.width, player.canvas.height).data
        await player.seek(1.8)
        const before = read()
        await player.seek(4.6)
        const pixels = read()
        return {
            draws,
            lit: pixels.some((value, index) => index % 4 !== 3 && value !== 0),
            moved: pixels.some((value, index) => value !== before[index]),
        }
    }, JSON.stringify(program))
    expect(result.lit).toBeTruthy()
    expect(result.moved).toBeTruthy()
    expect(result.draws.some(draw => sprites[draw.sprite].name.startsWith("#NOTE_"))).toBeTruthy()
    await page.getByText("Settings", { exact: true }).click()
    const settings = page.getByRole("form", { name: "Engine settings" })
    await expect(settings.getByRole("combobox", { name: "Skill Mode", exact: true })).toBeEnabled()
    await expect(settings.getByRole("combobox", { name: "Vibration Mode", exact: true })).toBeVisible()
    await page.evaluate(() => window.canvasPlayer.dispose())
})

test("scales beat timing by the level speed and keeps a replay at its recorded speed", async ({ page }) => {
    await page.goto(base)
    const result = await page.evaluate(async () => {
        const { WatchPreview } = await import("/index.js")
        const nodes = []
        const value = value => nodes.push({ value }) - 1
        const call = (func, ...args) => nodes.push({ func, args }) - 1
        const set = (offset, result) => call("Set", value(1004), value(offset), result)
        const preprocess = call("Execute", set(0, call("BeatToTime", value(4))), set(1, call("BeatToBPM", value(4))))
        const json = data => new Blob([JSON.stringify(data)])
        const source = {
            watch: json({
                nodes, updateSpawn: value(0), archetypes: [{ name: "Note", preprocess: { index: preprocess }, imports: [] }],
                skin: { sprites: [] }, effect: { clips: [] }, particle: { effects: [] },
            }),
            configuration: json({ options: [{ name: "#SPEED", type: "slider", def: 1, min: 0.5, max: 2, step: 0.1 }] }),
            level: json({ entities: [
                { archetype: "#BPM_CHANGE", data: [{ name: "#BEAT", value: 0 }, { name: "#BPM", value: 120 }] },
                { archetype: "Note" },
            ] }),
            runtime: { options: { "#SPEED": 1 } },
        }
        async function open(replay) {
            const player = await WatchPreview.create(document.querySelector("canvas"), { ...source, replay }, { worker: false })
            let frame
            player.addEventListener("frame", ({ detail }) => { frame = detail })
            await player.seek(0)
            return { player, timing: () => frame.background.slice(0, 2) }
        }
        const preview = await open(null)
        const normal = preview.timing()
        await preview.player.setOptions({ "#SPEED": 2 })
        const fast = preview.timing()
        preview.player.dispose()
        const recorded = await open({
            data: json({
                duration: 3, inputOffset: 0, entities: [{ data: [] }, { data: [] }],
                inputs: { entityIndex: [], judgment: [], accuracy: [] },
            }),
            configuration: json({ options: [2], optionNames: ["#SPEED"] }),
        })
        const { player } = recorded
        const rejected = await player.setOptions({ "#SPEED": 1 }).then(() => "", error => error.message)
        const replay = {
            timing: recorded.timing(), speed: player.getOptions()["#SPEED"], available: player.isOptionAvailable("#SPEED"),
            duration: player.duration, rejected,
        }
        player.dispose()
        return { normal, fast, replay }
    })
    expect(result.normal).toEqual([2, 120])
    expect(result.fast).toEqual([1, 240])
    expect(result.replay).toEqual({
        timing: [1, 240], speed: 2, available: false, duration: 3, rejected: "A replay plays at its recorded speed",
    })
})

test("replays recorded inputs, custom data and streams from JSON or a collection", async ({ page }) => {
    await page.goto(base)
    const level = JSON.stringify({ entities: [{ archetype: "Note" }, { archetype: "Note" }] })
    const data = {
        duration: 6, inputOffset: 0.125,
        entities: [{ data: [{ name: "release", value: 5 }] }, { data: [] }],
        inputs: { entityIndex: [1, -1], judgment: [1, 3], accuracy: [0, 0.125] },
        streams: [{ id: 1, keys: [-1, 2, 3], values: [2, 4, -1] }],
    }
    const archive = zip({
        "sonolus/replays/list": Buffer.from(JSON.stringify({ items: [{
            name: "test", data: { url: "/replay" }, configuration: { url: "/options" },
            level: { data: { url: "/level" } },
        }] })),
        replay: gzipSync(JSON.stringify(data)),
        options: gzipSync(JSON.stringify({ options: [0.5], optionNames: ["Speed"] })),
        level: gzipSync(level),
    })
    const result = await page.evaluate(async ({ data, level, archive }) => {
        const { WatchPreview } = await import("/index.js")
        const nodes = []
        const value = value => nodes.push({ value }) - 1
        const call = (func, ...args) => nodes.push({ func, args }) - 1
        const get = (block, offset) => call("Get", value(block), value(offset))
        const set = (offset, result) => call("Set", value(1004), value(offset), result)
        const stream = (op, key) => call(op, value(1), value(key))
        const preprocess = call("If", call("Equal", get(4003, 0), value(0)), call("Execute",
            set(0, get(1000, 4)), set(1, get(4001, 0)), set(2, get(4001, 1)), set(3, get(4001, 2)),
            set(4, stream("StreamGetValue", 0)), set(5, stream("StreamGetPreviousKey", 1)),
            set(6, stream("StreamGetNextKey", 1)), set(7, stream("StreamHas", 1)),
        ), value(0))
        const watch = {
            nodes,
            updateSpawn: get(1001, 0),
            archetypes: [{ name: "Note", preprocess: { index: preprocess },
                imports: [{ name: "#JUDGMENT", index: 0 }, { name: "#ACCURACY", index: 1 }, { name: "release", index: 2 }],
            }],
            skin: { sprites: [] }, effect: { clips: [] }, particle: { effects: [] },
        }
        const configuration = JSON.stringify({ options: [{ name: "Speed", def: 1 }] })
        const source = { watch: new Blob([JSON.stringify(watch)]), configuration: new Blob([configuration]), level: new Blob([` ${level}`]) }
        async function run(replay, worker, selectedLevel = source.level) {
            const canvas = document.createElement("canvas")
            document.body.append(canvas)
            try {
                const player = await WatchPreview.create(canvas, { ...source, level: selectedLevel, replay }, { worker })
                let frame
                player.addEventListener("frame", ({ detail }) => { frame = detail })
                await player.seek(2)
                const forward = frame.background
                await player.seek(-10)
                const result = { forward, backward: frame.background, time: player.currentTime, duration: player.duration, options: player.getOptions() }
                player.dispose()
                return result
            } catch (error) {
                return error.message
            } finally {
                canvas.remove()
            }
        }
        const raw = new Blob([JSON.stringify(data)])
        const collection = new File([new Uint8Array(archive)], "replay.scp")
        return {
            normal: await run(null, false),
            raw: await run(raw, false),
            collection: await run({ data: collection, name: "test" }),
            mismatch: await run(collection, false, new Blob([level.replaceAll("Note", "Other")])),
        }
    }, { data, level, archive: [...archive] })
    expect(result.normal.forward).toEqual([0, 0, 0, 0, 0, 1, 1, 0])
    expect(result.raw.forward).toEqual([1, 3, 0.125, 5, 4, -1, 4, 1])
    expect(result.raw.backward).toEqual(result.raw.forward)
    expect(result.raw.time).toBe(-2)
    expect(result.raw.duration).toBe(6)
    expect(result.collection.forward).toEqual(result.raw.forward)
    expect(result.collection.options).toEqual({ Speed: 0.5 })
    expect(result.mismatch).toContain("belongs to a different level")
})

test("fits a replay without touches to its recorded play area across resizes", async ({ page }) => {
    await page.goto(base)
    const result = await page.evaluate(async () => {
        const { WatchPreview } = await import("/index.js")
        const json = data => new Blob([JSON.stringify(data)])
        const white = new OffscreenCanvas(2, 2)
        const ctx = white.getContext("2d")
        ctx.fillStyle = "#fff"
        ctx.fillRect(0, 0, 2, 2)
        const source = {
            watch: json({ nodes: [{ value: 0 }], updateSpawn: 0, archetypes: [], skin: { sprites: [] }, effect: { clips: [] }, particle: { effects: [] } }),
            level: json({ entities: [] }), configuration: new Uint8Array(), background: await white.convertToBlob(),
        }
        const replay = height => json({
            duration: 4, inputOffset: 0, entities: [], inputs: { entityIndex: [], judgment: [], accuracy: [] },
            playArea: { width: 1200, height },
        })
        const canvas = document.querySelector("canvas")
        const options = { relayout: true, renderer: "canvas2d", worker: false }
        const player = await WatchPreview.create(canvas, { ...source, replay: replay(900) }, options)
        const surface = canvas.getContext("2d")
        const pixel = (x, y) => surface.getImageData(x, y, 1, 1).data[0]
        const wide = [pixel(10, 135), pixel(240, 135), pixel(470, 135)]
        canvas.style.cssText = "width:270px;height:480px"
        await new Promise(resolve => setTimeout(resolve, 450))
        let background
        player.addEventListener("frame", event => { background = event.detail.background })
        await player.seek(1)
        const tall = [pixel(135, 10), pixel(135, 240), pixel(135, 470)]
        const aspects = [player.recordedAspect, player.stageAspect, background[4]]
        player.dispose()
        const fallback = await WatchPreview.create(canvas, { ...source, replay: replay(0) }, options)
        const invalid = [fallback.recordedAspect, fallback.stageAspect]
        fallback.dispose()
        return { wide, tall, aspects, invalid }
    })
    expect(result.wide).toEqual([0, 255, 0])
    expect(result.tall).toEqual([0, 255, 0])
    for (const aspect of result.aspects) expect(aspect).toBeCloseTo(4 / 3, 5)
    expect(result.invalid).toEqual([null, 270 / 480])
})

test("draws recorded replay touches as tap indicators with their settings", async ({ page }) => {
    await page.goto(base)
    const result = await page.evaluate(async () => {
        const { WatchPreview, mountWatchPreview, defaultTapIndicators } = await import("/index.js")
        const json = data => new Blob([JSON.stringify(data)])
        const watch = json({
            nodes: [{ value: 0 }], updateSpawn: 0, archetypes: [{ name: "StageTransformChange", imports: [] }],
            skin: { sprites: [] }, effect: { clips: [] }, particle: { effects: [] },
        })
        const lock = def => json({ options: [{ name: "#STAGE_ASPECTRATIO_LOCK", type: "toggle", def }] })
        function source({ playArea = { width: 1600, height: 900 }, locked = 1, entities = [] } = {}) {
            return {
                watch, configuration: lock(locked), level: json({ entities }),
                replay: json({
                    duration: 4, inputOffset: 0, entities: entities.map(() => ({ data: [] })),
                    inputs: { entityIndex: [], judgment: [], accuracy: [] }, playArea,
                    touches: { l: [3, 1], t: [1000, 500, 500, 1200], x: [0, 450, 0, 0], y: [0, 0, 0, 0] },
                }),
            }
        }
        async function open(options = {}, from = source()) {
            const canvas = document.createElement("canvas")
            canvas.style.cssText = "display:block;width:320px;height:180px"
            document.body.append(canvas)
            const player = await WatchPreview.create(canvas, from, options)
            let frame
            player.addEventListener("frame", ({ detail }) => { frame = detail })
            const context = canvas.getContext(options.renderer === "canvas2d" ? "2d" : "webgl2")
            return {
                player,
                async at(time) {
                    await player.seek(time)
                    return frame.touches
                },
                pixel(x, y) {
                    const px = Math.round((x / (16 / 9) + 1) / 2 * canvas.width), py = Math.round((1 - y) / 2 * canvas.height)
                    if (!context.readPixels) return [...context.getImageData(px, py, 1, 1).data].slice(0, 3)
                    const out = new Uint8Array(4)
                    context.readPixels(px, canvas.height - 1 - py, 1, 1, context.RGBA, context.UNSIGNED_BYTE, out)
                    return [...out].slice(0, 3)
                },
                dispose() {
                    player.dispose()
                    canvas.remove()
                },
            }
        }
        const ring = 29.7 * 0.225 / 90
        const webgl = await open()
        const { player } = webgl
        let changes = 0
        player.addEventListener("tapindicatorschange", () => changes++)
        const sonolus = {
            hasTouches: player.hasTouches,
            settings: player.tapIndicators,
            before: await webgl.at(0.9),
            held: await webgl.at(1.2),
            ring: webgl.pixel(1, ring),
            empty: webgl.pixel(-1, 0.5),
        }
        await player.setTapIndicators({ motion: "smooth" })
        const smooth = await webgl.at(1.25)
        await player.setTapIndicators({ enabled: false })
        const disabled = { touches: await webgl.at(1.2), ring: webgl.pixel(1, ring) }
        await player.setTapIndicators({ enabled: true, skin: "solid", color: "#FF0000", opacity: 1, motion: "recorded" })
        const solid = { settings: player.tapIndicators, center: webgl.pixel(1, 0) }
        await player.setTapIndicators({ trail: 0.3, release: "fade" })
        const fade = await webgl.at(2.1)
        await player.setTapIndicators({ release: "shrink" })
        const shrink = (await webgl.at(2.1))[0].scale
        await player.setTapIndicators({ release: "expand" })
        const expand = (await webgl.at(2.1))[0].scale
        const gone = await webgl.at(2.25)
        const invalid = await player.setTapIndicators({ skin: "target" }).catch(error => error.message)
        await player.setTapIndicators({ ...defaultTapIndicators })
        webgl.dispose()

        const from = source({ playArea: { width: 1200, height: 900 }, entities: [{ archetype: "StageTransformChange" }] })
        from.configuration = json({ options: [
            { name: "#STAGE_ASPECTRATIO_LOCK", type: "toggle", def: 1 },
            { name: "#MIRROR", type: "select", values: ["Off", "Vertical", "Diagonal"], def: 0 },
        ] })
        from.replay = { data: from.replay, configuration: json({ options: [1, 0] }) }
        from.runtime = { options: { "#MIRROR": 2 } }
        const options = {
            overrideReplayOptions: true, rememberReplayOverride: false,
            tapIndicators: { skin: "solid", color: "#ff0000", opacity: 1 },
        }
        const raw = await open(options, from)
        const recorded = await raw.at(1.2)
        const unchanged = raw.pixel(1, 0)
        await raw.player.setOptions({ "#MIRROR": 0, "#STAGE_ASPECTRATIO_LOCK": 0 })
        await raw.at(1.2)
        const afterOptions = [raw.player.touchTransform, raw.pixel(1, 0)]
        const matrix = [0, 0.5, -1, 0, -0.5, -0.25]
        await raw.player.setTouchTransform(matrix)
        const rotated = [raw.pixel(-0.5, 0.25), raw.pixel(-0.5, 0), raw.pixel(1, 0)]
        const after = await raw.at(1.2)
        const invalidMatrices = []
        for (const value of [[], [1, 0, 0, 1, 0, Infinity], [1, 0, 0, NaN, 0, 0], Array(6), "123456"]) {
            try { await raw.player.setTouchTransform(value) } catch (error) { invalidMatrices.push(error.name) }
        }
        const current = raw.player.touchTransform
        await raw.player.setTouchTransform(null)
        const reset = raw.pixel(1, 0)
        raw.dispose()

        const custom = await open({
            ...options,
            touchLayout: ({ recordedAspect }) => [1, 0, 0, 1, -recordedAspect / 2, 0],
        }, from)
        await custom.at(1.2)
        const translated = custom.pixel(1 / 3, 0)
        await custom.player.setTouchTransform(null)
        await custom.player.setOptions({ "#MIRROR": 1 })
        const restored = custom.pixel(1, 0)
        custom.dispose()

        const canvas2d = await open({ renderer: "canvas2d", worker: false, touchTransform: [-1, 0, 0, 1, 0, 0] })
        await canvas2d.at(1.2)
        const flat = canvas2d.pixel(-1, ring)
        canvas2d.dispose()

        const dot = await open({ tapIndicators: { skin: "dot", color: "#00ff00", opacity: 1 } })
        await dot.at(1.2)
        const initial = { skin: dot.player.tapIndicators.skin, center: dot.pixel(1, 0) }
        dot.dispose()

        const container = document.createElement("div")
        container.style.cssText = "width:320px;height:240px"
        document.body.append(container)
        const mounted = await mountWatchPreview(container, source(), {
            touchTransform: [-1, 0, 0, 1, 0, 0], tapIndicators: options.tapIndicators,
        })
        await mounted.seek(1.2)
        await mounted.setTouchTransform([0, 1, -1, 0, 0, -0.5])
        const snapshot = new OffscreenCanvas(320, 240).getContext("2d")
        let workerPixel
        for (let i = 0; i < 30; i++) {
            await new Promise(requestAnimationFrame)
            snapshot.drawImage(mounted.canvas, 0, 0, 320, 240)
            workerPixel = [...snapshot.getImageData(160, 75, 1, 1).data].slice(0, 3)
            if (workerPixel[0]) break
        }
        const group = container.firstElementChild.shadowRoot.querySelector('[part~="tap-indicators"]')
        const select = [...group.querySelectorAll("select")].find(input => [...input.options].some(option => option.value === "glow"))
        select.value = "glow"
        select.dispatchEvent(new Event("change"))
        const panel = { rows: group.querySelectorAll('[part~="settings-row"]').length, skin: mounted.tapIndicators.skin, heading: group.querySelector("legend").textContent }
        mounted.dispose()
        container.remove()
        return { sonolus, smooth, disabled, solid, fade, shrink, expand, gone, invalid, changes, flat, initial, panel,
            recorded, unchanged, rotated, after, invalidMatrices, current, reset, afterOptions, translated, restored, workerPixel }
    })
    const { sonolus } = result
    expect(sonolus.hasTouches).toBe(true)
    expect(sonolus.settings).toEqual({
        enabled: true, skin: "sonolus", size: 1, opacity: 0.5, color: "#ffffff", outline: "#000000",
        motion: "recorded", trail: 0, trailStyle: "even", release: "none",
    })
    expect(sonolus.before).toEqual([])
    expect(sonolus.held).toEqual([{ x: 1, y: 0, alpha: 1, scale: 1, trail: [[0, 0, 1], [1, 0, 0]] }])
    for (const channel of sonolus.ring) expect(channel).toBeCloseTo(128, -1)
    expect(sonolus.empty).toEqual([0, 0, 0])
    expect(result.smooth[0].x).toBeCloseTo(0.5, 5)
    expect(result.disabled).toEqual({ touches: [], ring: [0, 0, 0] })
    expect(result.solid.settings.color).toBe("#ff0000")
    expect(result.solid.center).toEqual([255, 0, 0])
    expect(result.fade).toHaveLength(1)
    expect(result.fade[0].alpha).toBeCloseTo(0.5, 5)
    expect(result.fade[0].trail.map(([x, y]) => [x, y])).toEqual([[1, 0], [1, 0]])
    expect(result.fade[0].trail[0][2]).toBeCloseTo(1, 5)
    expect(result.fade[0].trail[1][2]).toBeCloseTo(1 / 3, 5)
    expect(result.shrink).toBeCloseTo(0.7, 5)
    expect(result.expand).toBeCloseTo(1.25, 5)
    expect(result.gone).toEqual([])
    expect(result.invalid).toBe("Invalid tap indicator skin: target")
    expect(result.changes).toBe(7)
    expect(result.workerPixel).toEqual([255, 0, 0])
    expect(result.recorded).toEqual(sonolus.held)
    expect(result.after).toEqual(result.recorded)
    expect(result.unchanged).toEqual([255, 0, 0])
    expect(result.rotated).toEqual([[255, 0, 0], [255, 0, 0], [0, 0, 0]])
    expect(result.invalidMatrices).toEqual(Array(5).fill("TypeError"))
    expect(result.current).toEqual([0, 0.5, -1, 0, -0.5, -0.25])
    expect(result.reset).toEqual([255, 0, 0])
    expect(result.afterOptions).toEqual([null, [255, 0, 0]])
    expect(result.translated).toEqual([255, 0, 0])
    expect(result.restored).toEqual([255, 0, 0])
    for (const channel of result.flat) expect(channel).toBeCloseTo(128, -1)
    expect(result.initial).toEqual({ skin: "dot", center: [0, 255, 0] })
    expect(result.panel).toEqual({ rows: 10, skin: "glow", heading: "Tap indicators" })
})

test("preserves Watch expression evaluation, nested breaks, and callback failures", async ({ page }) => {
    await page.goto(base)
    const result = await page.evaluate(async () => {
        const { WatchPreview } = await import("/index.js")
        async function run(nodes, updateSpawn) {
            const canvas = document.createElement("canvas")
            document.body.append(canvas)
            const watch = {
                nodes, updateSpawn, archetypes: [],
                skin: { sprites: [] }, effect: { clips: [] }, particle: { effects: [] },
            }
            try {
                const player = await WatchPreview.create(canvas, {
                    watch: new Blob([JSON.stringify(watch)]),
                    level: new Blob([JSON.stringify({ entities: [] })]),
                    configuration: new Uint8Array(),
                })
                player.dispose()
                return null
            } catch (error) {
                return error.message
            } finally {
                canvas.remove()
            }
        }
        const nestedBreak = count => [
            { value: count }, { value: 9 }, { func: "Break", args: [0, 1] },
            { func: "Execute", args: [2, 1] }, { func: "Block", args: [3] },
            { func: "Block", args: [4] },
        ]
        const compareTemporary = value => [
            { value: 10000 }, { value: 0 }, { value: 7 }, { value: 1 }, { value },
            { func: "Add", args: [4, 1] },
            { func: "Set", args: [0, 1, 5] },
            { func: "Execute", args: [6, 3] },
            { func: "Get", args: [0, 1] },
            { func: "Equal", args: [8, 2] },
            { func: "And", args: [7, 9] },
            { func: "Spawn", args: [3] },
            { func: "If", args: [10, 1, 11] },
        ]
        return {
            equal: await run(compareTemporary(7), 12),
            different: await run(compareTemporary(8), 12),
            nested: await run(nestedBreak(2), 5),
            escaping: await run(nestedBreak(3), 5),
            depth: await run([{ func: "Block", args: [0] }], 0),
            limit: await run([{ value: 1 }, { func: "While", args: [0, 0] }], 1),
            spawn: await run([{ value: 1 }, { func: "Spawn", args: [0] }], 1),
        }
    })
    expect(result.equal).toBeNull()
    expect(result.different).toContain("Spawn references unknown archetype 1")
    expect(result.nested).toBeNull()
    expect(result.escaping).toContain("Break escaped the Watch callback")
    expect(result.depth).toContain("Watch call depth limit exceeded")
    expect(result.limit).toContain("Watch execution limit exceeded")
    expect(result.spawn).toContain("Spawn references unknown archetype 1")
})

test("compiles Watch callbacks to WebAssembly with the interpreter's results, steps, and failures", async ({ page }) => {
    await page.goto(base)
    const results = await page.evaluate(async () => {
        const { compile, vm } = await import("/assets.js")
        const module = await compile("/sonolus_next_rush_preview.wasm")
        // each case builds an update callback, whose value is drawn as the z of a draw
        const cases = {
            limit: (v, c) => c("Add", v(1), c("While", v(1), v(0))),
            fault: (v, c) => c("Add", v(1), c("Spawn", v(7))),
            // blocks read in place, inside and outside their bounds
            blocks: (v, c) => c("Execute",
                c("Set", v(4000), v(0), v(5)),
                c("Set", v(2000), v(4095), v(3)),
                c("Add", c("Get", v(4000), v(0)), c("Get", v(2000), v(4095)), c("Get", v(2000), v(4096)),
                    c("Get", v(2000), v(-1)), c("Get", v(4000), v(100000)), c("Get", v(10000), v(5000)),
                    c("Multiply", c("Get", v(1001), v(0)), v(100)))),
            jumpLoop: (v, c) => {
                // counter in temporary memory 0: count to 5 through a JumpLoop
                const t = 10000
                const get = () => c("Get", v(t), v(0))
                const set = x => c("Set", v(t), v(0), x)
                return c("JumpLoop",
                    c("Execute", set(v(0)), v(1)),
                    c("Execute", set(c("Add", get(), v(1))), c("If", c("Less", get(), v(5)), v(1), v(2))),
                    c("Multiply", get(), v(10)))
            },
            whileLoop: (v, c) => {
                const t = 10000
                const get = () => c("Get", v(t), v(0))
                return c("Execute", c("Set", v(t), v(0), v(0)), c("While", c("Less", get(), v(7)), c("Set", v(t), v(0), c("Add", get(), v(1)))), get())
            },
            doWhile: (v, c) => {
                const t = 10000
                const get = () => c("Get", v(t), v(0))
                return c("Execute", c("Set", v(t), v(0), v(3)), c("DoWhile", c("Set", v(t), v(0), c("Add", get(), v(2))), c("Less", get(), v(4))), get())
            },
            blockBreak: (v, c) => c("Add", v(1), c("Block", c("Execute", v(5), c("If", v(1), c("Break", v(1), v(42)), v(0)), v(7)))),
            nestedBreak: (v, c) => c("Block", c("Add", v(100), c("Block", c("Execute", c("Break", v(2), v(9)), v(3))))),
            switches: (v, c) => c("Add",
                c("Switch", v(3), v(1), v(10), v(3), v(30)),
                c("SwitchWithDefault", v(8), v(1), v(10), v(77)),
                c("SwitchInteger", v(2), v(100), v(200), v(300)),
                c("SwitchIntegerWithDefault", v(1.5), v(100), v(200), v(999))),
            andOr: (v, c) => c("Add", c("And", v(1), v(2), v(0), v(4)), c("Or", v(0), v(0), v(6), v(7)), c("And"), c("Or")),
            sharedPlain: (v, c) => {
                // a 30-node expression used twice
                let e = v(1)
                for (let i = 0; i < 15; i++) e = c("Add", e, v(i))
                return c("Add", c("Multiply", e, v(2)), e)
            },
            sharedLoop: (v, c) => {
                const t = 10000
                const get = () => c("Get", v(t), v(0))
                let e = c("Execute", c("Set", v(t), v(0), v(0)),
                    c("While", c("Less", get(), v(5)), c("Set", v(t), v(0), c("Add", get(), v(1)))), get())
                for (let i = 0; i < 12; i++) e = c("Add", e, v(i))
                return c("Add", e, c("Multiply", e, v(3)))
            },
            sharedBlock: (v, c) => {
                let inner = v(2)
                for (let i = 0; i < 14; i++) inner = c("Add", inner, v(1))
                const e = c("Block", c("Execute", c("If", c("Greater", inner, v(5)), c("Break", v(1), inner), v(0)), v(-1)))
                return c("Add", e, c("Block", c("Execute", e, c("Break", v(1), c("Multiply", e, v(10))), v(5))))
            },
            bigJump: (v, c) => {
                const t = 10000
                const get = () => c("Get", v(t), v(0))
                const set = x => c("Set", v(t), v(0), x)
                const branches = [c("Execute", set(v(0)), v(157))]
                for (let k = 1; k < 299; k++) branches.push(c("Execute", set(c("Add", get(), v(k))),
                    c("If", c("Greater", get(), v(5000)), v(299), v((k * 37 + 11) % 299))))
                branches.push(c("Multiply", get(), v(2)))
                return c("JumpLoop", ...branches)
            },
            bigJumpBreak: (v, c) => {
                const t = 10000
                const get = () => c("Get", v(t), v(0))
                const set = x => c("Set", v(t), v(0), x)
                const branches = [c("Execute", set(v(0)), v(200))]
                for (let k = 1; k < 299; k++) branches.push(c("Execute", set(c("Add", get(), v(k))),
                    c("If", c("Greater", get(), v(3000)), c("Break", v(1), c("Add", get(), v(0.5))), v((k * 53 + 7) % 299))))
                branches.push(v(-1))
                return c("Add", v(1000000), c("Block", c("JumpLoop", ...branches)))
            },
            bigJumpOut: (v, c) => {
                const branches = []
                for (let k = 0; k < 299; k++) branches.push(v(k === 150 ? 1.5 : k === 0 ? 150 : 1))
                const out = []
                for (let k = 0; k < 299; k++) out.push(v(k === 0 ? 290 : k === 290 ? 5000 : 1))
                return c("Add", c("JumpLoop", ...branches), c("JumpLoop", ...out), v(7))
            },
            sharedJump: (v, c) => {
                const t = 10000
                const get = () => c("Get", v(t), v(0))
                const set = x => c("Set", v(t), v(0), x)
                let j = c("JumpLoop",
                    c("Execute", set(v(0)), v(1)),
                    c("Execute", set(c("Add", get(), v(1))), c("If", c("Less", get(), v(5)), v(1), v(2))),
                    c("Multiply", get(), v(10)))
                for (let i = 0; i < 12; i++) j = c("Add", j, v(1))
                return c("Add", j, j)
            },
            memoryOps: (v, c) => {
                const T = 10000, L = 2000
                return c("Execute",
                    c("Set", v(T), v(3), v(4)),
                    c("SetShifted", v(T), v(10), v(2), v(3), v(7)),           // temp[16] = 7
                    c("SetAdd", v(T), v(16), v(5)),                         // temp[16] = 12
                    c("IncrementPost", v(T), v(16)),                       // 13
                    c("Set", v(L), v(1), v(2.5)),
                    c("SetMultiply", v(L), v(1), v(4)),                    // level[1] = 10
                    c("Set", v(T), c("Add", v(20), v(1)), v(9)),            // temp[21] = 9, dynamic offset
                    c("Add",
                        c("GetShifted", v(T), v(10), v(2), v(3)),            // 13
                        c("Get", v(T), c("Add", v(20), v(1))),              // 9
                        c("Get", v(L), v(1)),                               // 10
                        c("GetShifted", v(T), v(0), c("Get", v(T), v(3)), v(4)), // temp[16] = 13
                        c("DecrementPre", v(T), v(21)),                     // returns old 9
                        c("Get", v(T), v(21))))                              // 8
            },
            discardedStores: (v, c) => {
                const temp = v(10000), get = i => c("Get", temp, v(i))
                return c("Execute",
                    c("Execute0", v(12), c("Set", temp, v(0), v(4)), c("Set", temp, v(1), c("Add", get(0), v(3)))),
                    c("Execute", c("Set", temp, v(2), c("Max", get(1), c("Add", get(0), v(5)))), v(0)),
                    c("Add", get(2), c("If", c("Greater", get(1), get(0)), v(10), v(20))))
            },
            overlappingCopy: (v, c) => {
                const temp = v(10000), get = i => c("Get", temp, v(i))
                return c("Execute", c("Set", temp, v(0), v(3)), c("Set", temp, v(1), v(5)),
                    c("Copy", temp, v(-1), temp, v(0), v(3)),
                    c("Copy", temp, v(0), temp, v(-1), v(66)),
                    c("Add", c("Multiply", get(0), v(10)), get(1)))
            },
            temporaryReturn: (v, c) => {
                const T = 10000
                return c("Add", c("Execute", c("Set", v(T), v(5), c("Add", v(1), v(2))), v(4)), c("Get", v(T), v(5)))
            },
            math: (v, c) => c("Add", c("Mod", v(-7), v(3)), c("Rem", v(-7), v(3)), c("Power", v(2), v(10)), c("Min", v(3), v(-2)), c("Max", v(3), v(-2)),
                c("Sign", v(-4)), c("Frac", v(2.75)), c("Round", v(2.5)), c("Floor", v(-1.5)), c("Not", v(0)), c("Sin", v(1)), c("Lerp", v(1), v(3), v(0.25))),
        }
        const results = {}
        for (const [name, build] of Object.entries(cases)) {
            results[name] = {}
            for (const jit of [false, true]) {
                const nodes = []
                const v = value => nodes.push({ value }) - 1
                const c = (func, ...args) => nodes.push({ func, args }) - 1
                const zero = v(0), one = v(1)
                const draw = c("Draw", zero, zero, zero, zero, one, one, one, one, zero, build(v, c), one)
                const watch = {
                    nodes, updateSpawn: one,
                    archetypes: [{ name: "Note", spawnTime: { index: zero }, despawnTime: { index: v(10) }, updateParallel: { index: draw } }],
                    skin: { sprites: [{ id: 0, name: "marker" }] }, effect: { clips: [] }, particle: { effects: [] },
                }
                const encode = data => new TextEncoder().encode(JSON.stringify(data))
                const bridge = await vm(module)
                bridge.load(encode(watch), encode({ entities: [{ archetype: "Note" }] }), new Uint8Array(), new Uint8Array(),
                    { aspect: 1, skin: ["marker"] })
                const compiled = jit ? await bridge.compile() : false
                let value
                try {
                    value = bridge.frame(1, true).draws.map(draw => draw.z[0])
                } catch (error) {
                    value = error.message
                }
                results[name][jit ? "compiled" : "interpreted"] = { value, compiled }
            }
        }
        return results
    })
    for (const [name, { interpreted, compiled }] of Object.entries(results)) {
        expect(compiled.compiled, name).toBe(true)
        expect(compiled.value, name).toEqual(interpreted.value)
    }
    expect(results.limit.compiled.value).toContain("Watch execution limit exceeded")
    expect(results.fault.compiled.value).toContain("Spawn references unknown archetype 7")
    expect(results.bigJump.compiled.value).toEqual([10042])
    expect(results.discardedStores.interpreted.value).toEqual([19])
    expect(results.overlappingCopy.interpreted.value).toEqual([35])
})

test("preserves spawn callbacks when moving across time ranges in either direction", async ({ page }) => {
    await page.goto(base)
    const draws = await page.evaluate(async () => {
        const { compile, vm } = await import("/assets.js")
        const bridge = await vm(await compile("/sonolus_next_rush_preview.wasm"))
        const nodes = []
        const value = value => nodes.push({ value }) - 1
        const call = (func, ...args) => nodes.push({ func, args }) - 1
        const zero = value(0)
        const one = value(1)
        const two = value(2)
        const three = value(3)
        const time = call("Get", value(1001), zero)
        const updateSpawn = call("Execute",
            call("If", call("Equal", time, two), call("Spawn", two), zero), time)
        const draw = z => ({ index: call("Draw",
            zero, zero, zero, zero, one, one, one, one, zero, value(z), one) })
        const watch = {
            nodes,
            updateSpawn,
            archetypes: [
                { name: "Inactive" },
                {
                    name: "Note", spawnTime: { index: one }, despawnTime: { index: three },
                    initialize: draw(10), updateParallel: draw(11), terminate: draw(12),
                },
                {
                    name: "Spawned", spawnTime: { index: three }, despawnTime: { index: value(5) },
                    initialize: draw(20), updateParallel: draw(21), terminate: draw(22),
                },
            ],
            skin: { sprites: [{ id: 0, name: "marker" }] },
            effect: { clips: [] }, particle: { effects: [] },
        }
        const entities = Array.from({ length: 129 }, () => ({ archetype: "Inactive" }))
        entities.push({ archetype: "Note" })
        const encode = data => new TextEncoder().encode(JSON.stringify(data))
        const empty = new Uint8Array()
        bridge.load(encode(watch), encode({ entities }), empty, empty, { aspect: 1, skin: ["marker"] })
        return [0, 1, 2, 3, 4, 5, 1].map(time => bridge.frame(time, true).draws.map(draw => draw.z[0]))
    })
    expect(draws).toEqual([[], [10, 11], [11], [12, 20, 21], [21], [22], [10, 11]])
})

test("renders Studio background data and configuration on WebGL and Canvas 2D", async ({ page }) => {
    await page.goto(base)
    const results = await page.evaluate(async () => {
        const { WatchPreview } = await import("/index.js")
        const image = document.createElement("canvas")
        image.width = 160
        image.height = 80
        const imageContext = image.getContext("2d")
        imageContext.fillStyle = "#f00"
        imageContext.fillRect(0, 0, 80, 80)
        imageContext.fillStyle = "#0f0"
        imageContext.fillRect(80, 0, 80, 80)
        const png = await new Promise(resolve => image.toBlob(resolve))
        const json = data => new Blob([JSON.stringify(data)])
        const watch = json({
            nodes: [{ value: 0 }], updateSpawn: 0, archetypes: [],
            skin: { sprites: [] }, effect: { clips: [] }, particle: { effects: [] },
        })
        const level = json({ entities: [] })
        const configuration = new Uint8Array()
        async function render(background, renderer) {
            const canvas = document.createElement("canvas")
            canvas.style.cssText = "display:block;width:160px;height:80px"
            document.body.append(canvas)
            const player = await WatchPreview.create(canvas, {
                watch, level, configuration, background,
            }, { renderer, worker: renderer === "canvas2d" ? false : undefined })
            try {
                const gl = renderer === "auto" ? canvas.getContext("webgl2") : null
                const pixels = new Uint8Array(4)
                function sample(u, v) {
                    const x = Math.floor(canvas.width * u)
                    const y = Math.floor(canvas.height * v)
                    if (!gl) return [...canvas.getContext("2d").getImageData(x, y, 1, 1).data].slice(0, 3)
                    gl.readPixels(x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixels)
                    return [...pixels].slice(0, 3)
                }
                return [sample(.1, .1), sample(.31, .5), sample(.57, .08), sample(.57, .5), sample(.5, .5)]
            } finally {
                player.dispose()
                canvas.remove()
            }
        }
        const resources = {
            image: png, data: "/BackgroundData", configuration: "/BackgroundConfiguration",
        }
        const legacy = await render(png, "auto")
        const webgl = await render(resources, "auto")
        Object.defineProperty(CanvasRenderingContext2D.prototype, "filter", { get: () => undefined, configurable: true })
        const canvas = await render(resources, "canvas2d")
        return { legacy, webgl, canvas }
    })
    expect(results.legacy[0]).toEqual([255, 0, 0])
    expect(results.legacy[3]).toEqual([0, 255, 0])
    for (const pixels of [results.webgl, results.canvas]) {
        expect(pixels.slice(0, 3)).toEqual(Array(3).fill([128, 0, 127]))
        expect(pixels[3][0]).toBeCloseTo(128, -1)
        expect(pixels[3][1]).toBeGreaterThan(120)
        expect(pixels[4][1]).toBeGreaterThan(25)
        expect(pixels[4][1]).toBeLessThan(110)
    }
})

test("fits a background to the engine's square and wide quads across seeks", async ({ page }) => {
    await page.goto(base)
    const { samples, counts } = await page.evaluate(async () => {
        const { WatchPreview } = await import("/index.js")
        const json = data => new Blob([JSON.stringify(data)])
        const nodes = []
        const value = value => nodes.push({ value }) - 1
        const call = (func, ...args) => nodes.push({ func, args }) - 1
        const time = call("Get", value(1001), value(0))
        const right = call("If", call("Less", time, value(0)), value(1), value(2))
        const left = call("Subtract", value(0), right)
        const setX = (index, x) => call("Set", value(1004), value(index), x)
        const update = call("Execute", setX(0, left), setX(2, left), setX(4, right), setX(6, right))
        const watch = json({
            nodes, updateSpawn: time, skin: { sprites: [] }, effect: { clips: [] }, particle: { effects: [] },
            archetypes: [{ name: "Stage", spawnTime: { index: value(-3) }, despawnTime: { index: value(3) },
                updateSequential: { index: update } }],
        })
        const image = document.createElement("canvas")
        image.width = image.height = 80
        const ctx = image.getContext("2d")
        ctx.fillStyle = "white"
        ctx.fillRect(0, 0, 80, 80)
        const png = await new Promise(resolve => image.toBlob(resolve))
        const samples = [], counts = []
        for (const mode of ["webgl2", "webgl", "2d"]) {
            const canvas = document.createElement("canvas")
            canvas.style.cssText = "display:block;width:160px;height:80px"
            document.body.append(canvas)
            const context = canvas.getContext(mode, { alpha: false })
            const textures = new Set()
            const method = mode === "2d" ? "drawImage" : "texImage2D"
            const draw = context[method].bind(context)
            context[method] = (...args) => {
                textures.add(mode === "2d" ? args[0] : args.at(-1))
                return draw(...args)
            }
            const player = await WatchPreview.create(canvas, {
                watch, level: json({ entities: [{ archetype: "Stage" }] }), configuration: new Uint8Array(),
                background: { image: png, data: json({ fit: "contain", color: "blue" }) },
                runtime: { duration: 3 },
            }, { worker: false })
            function sample(x) {
                if (mode === "2d") return [...context.getImageData(x, 40, 1, 1).data].slice(0, 3)
                const pixel = new Uint8Array(4)
                context.readPixels(x, 40, 1, 1, context.RGBA, context.UNSIGNED_BYTE, pixel)
                return [...pixel].slice(0, 3)
            }
            try {
                for (const t of [-1, 1, -1]) {
                    await player.seek(t)
                    samples.push([sample(110), sample(140)])
                }
                counts.push(textures.size)
            } finally {
                player.dispose()
                canvas.remove()
            }
        }
        return { samples, counts }
    })
    expect(counts).toEqual([2, 2, 2])
    const square = [[255, 255, 255], [0, 0, 0]]
    const wide = [[255, 255, 255], [0, 0, 255]]
    expect(samples).toEqual(Array(3).fill([square, wide, square]).flat())
})

test("clips offscreen draws and preserves WebGL 1 batches at the index limit", async ({ page }) => {
    await page.goto(base)
    const results = await page.evaluate(async () => {
        const { Graphics, graphicsContext } = await import("/graphics.js")
        const texture = document.createElement("canvas")
        texture.width = texture.height = 2
        const ctx = texture.getContext("2d")
        ctx.fillStyle = "white"
        ctx.fillRect(0, 0, 2, 2)
        const skin = { image: texture, data: { width: 2, height: 2, sprites: [{ x: 0, y: 0, w: 2, h: 2 }] } }
        const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]
        const translated = identity.slice()
        translated[3] = -2
        const draw = x => ({ sprite: 0, quad: [x, -.5, x, .5, x + 1, .5, x + 1, -.5], alpha: 1 })
        const frame = (draws, skinTransform, projective = true) => ({ draws, skinTransform, projective })
        return ["auto", "webgl1", "canvas2d"].map(renderer => {
            const canvas = document.createElement("canvas")
            canvas.width = canvas.height = 32
            const context = renderer === "webgl1"
                ? { gl: canvas.getContext("webgl", { alpha: false }), modern: false }
                : graphicsContext(canvas, renderer)
            if (renderer === "webgl1") {
                const gl = context.gl
                const getExtension = gl.getExtension.bind(gl)
                gl.getExtension = name => name === "ANGLE_instanced_arrays" ? null : getExtension(name)
            }
            const graphics = new Graphics(context, skin, null, null)
            const center = () => {
                if (!("gl" in context)) return context.getImageData(16, 16, 1, 1).data[0]
                const bytes = new Uint8Array(4)
                context.gl.readPixels(16, 16, 1, 1, context.gl.RGBA, context.gl.UNSIGNED_BYTE, bytes)
                return bytes[0]
            }
            graphics.frame(frame([draw(4), draw(1.5)], translated), 32, 32, 1)
            const visible = center()
            graphics.frame(frame([draw(4)], translated), 32, 32, 1)
            const offscreen = center()
            const warped = { ...draw(0), quad: [-.8, -.6, -.6, .6, .4, .8, .85, -.1] }
            graphics.frame(frame([warped], identity, false), 32, 32, 1)
            const bilinear = center()
            const curve = { ...draw(0), quad: [-3, -.4, -3, .4, -2.5, .4, -2.5, -.4], curve: ["BT", 16, [19, -1, 19, 1]] }
            graphics.frame(frame([curve], identity), 32, 32, 1)
            const pixel = new Uint8Array(4)
            if ("gl" in context) context.gl.readPixels(6, 16, 1, 1, context.gl.RGBA, context.gl.UNSIGNED_BYTE, pixel)
            else pixel.set(context.getImageData(6, 16, 1, 1).data)
            const curveVisible = pixel[0] > 0
            const batches = []
            let final = null
            if (renderer === "webgl1") {
                const gl = context.gl
                const drawElements = gl.drawElements.bind(gl)
                gl.drawElements = (mode, count, type, offset) => {
                    batches.push(count)
                    drawElements(mode, count, type, offset)
                }
                const empty = { ...draw(0), quad: Array(8).fill(0) }
                const draws = Array(16383).fill(empty)
                draws.push(draw(-.5))
                graphics.frame(frame(draws, identity), 32, 32, 1)
                final = center()
            }
            graphics.dispose()
            return { visible, offscreen, bilinear, curveVisible, batches, final }
        })
    })
    expect(results).toEqual([
        { visible: 255, offscreen: 0, bilinear: 255, curveVisible: true, batches: [], final: null },
        { visible: 255, offscreen: 0, bilinear: 255, curveVisible: true, batches: [98298, 6], final: 255 },
        { visible: 255, offscreen: 0, bilinear: 255, curveVisible: true, batches: [], final: null },
    ])
})

test("preserves WebGL texture mapping and particle tint across compact batches", async ({ page }) => {
    await page.goto(base)
    const results = await page.evaluate(async () => {
        const { Graphics, graphicsContext } = await import("/graphics.js")
        const image = document.createElement("canvas")
        image.width = image.height = 1
        const paint = image.getContext("2d")
        paint.fillStyle = "white"
        paint.fillRect(0, 0, 1, 1)
        const skin = { image, data: { width: 1, height: 1, sprites: [{ x: 0, y: 0, w: 1, h: 1 }] } }
        const identity = [1, 0, 0, 0, 0, 1, 0, 0]
        const frame = {
            draws: [{ sprite: 0, quad: [-.9, -.8, -.75, .7, -.15, .85, -.2, -.65], alpha: 1 }],
            particleDraws: [{ sprite: 0, quad: [.1, -.9, .1, .9, .9, .9, .9, -.9], color: [1, 0, 0], alpha: 1 }],
            skinTransform: identity, particleTransform: identity,
        }
        return ["modern", "angle", "angle-no-vao", "indexed", "indexed-low-precision"].map(mode => {
            const canvas = document.createElement("canvas")
            canvas.width = canvas.height = 32
            const context = mode === "modern" ? graphicsContext(canvas)
                : { gl: canvas.getContext("webgl", { alpha: false }), modern: false }
            const { gl } = context
            if (mode !== "modern" && mode !== "angle") {
                const getExtension = gl.getExtension.bind(gl)
                gl.getExtension = name => {
                    if (name === "OES_vertex_array_object") return null
                    if (name === "ANGLE_instanced_arrays" && mode.startsWith("indexed")) return null
                    return getExtension(name)
                }
            }
            if (mode === "indexed-low-precision") gl.getShaderPrecisionFormat = () => null
            const graphics = new Graphics(context, skin, skin, null)
            const uploads = []
            const bufferData = gl.bufferData.bind(gl)
            gl.bufferData = (target, data, usage) => {
                if (target === gl.ARRAY_BUFFER) uploads.push(data.byteLength)
                bufferData(target, data, usage)
            }
            const pixel = x => {
                const bytes = new Uint8Array(4)
                gl.readPixels(x, 16, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, bytes)
                return [...bytes]
            }
            const pixels = [false, true, false].map(projective => {
                graphics.frame({ ...frame, projective }, 32, 32, 1)
                return [pixel(8), pixel(24)]
            })
            const error = gl.getError()
            graphics.dispose()
            return { pixels, uploads, error }
        })
    })
    for (const result of results) {
        expect(result.pixels).toEqual(Array(3).fill([[255, 255, 255, 255], [255, 0, 0, 255]]))
        expect(result.error).toBe(0)
    }
    const instanced = [52, 64, 68, 64, 52, 64]
    expect(results.map(({ uploads }) => uploads)).toEqual([
        instanced, instanced, instanced,
        [240, 128, 96, 128, 240, 128],
        [96, 128, 96, 128, 96, 128],
    ])
})

test("skips Canvas 2D triangles outside the viewport in a warped sprite", async ({ page }) => {
    await page.goto(base)
    const result = await page.evaluate(async () => {
        const { Graphics, graphicsContext } = await import("/graphics.js")
        const canvas = document.createElement("canvas")
        canvas.width = canvas.height = 64
        const context = graphicsContext(canvas, "canvas2d")
        const image = document.createElement("canvas")
        image.width = image.height = 1
        const source = image.getContext("2d")
        source.fillStyle = "white"
        source.fillRect(0, 0, 1, 1)
        const graphics = new Graphics(context, {
            image, data: { width: 1, height: 1, sprites: [{ x: 0, y: 0, w: 1, h: 1 }] },
        }, null, null)
        const drawImage = context.drawImage.bind(context)
        let calls = 0
        context.drawImage = (...args) => { calls++; drawImage(...args) }
        graphics.frame({
            draws: [{ sprite: 0, quad: [-6, -.9, -10, .8, .8, .85, .9, -.85], alpha: 1 }],
            skinTransform: [1, 0, 0, 0, 0, 1, 0, 0],
            projective: false,
        }, 64, 64, 1)
        const center = [...context.getImageData(32, 32, 1, 1).data]
        const top = [...context.getImageData(32, 0, 1, 1).data]
        graphics.dispose()
        return { calls, center, top }
    })
    expect(result.calls).toBe(9)
    expect(result.center[0]).toBeGreaterThan(200)
    expect(result.top).toEqual([0, 0, 0, 255])
})

test("locks a replay to its recorded options until the viewer's Watch options override them", async ({ page }) => {
    await page.goto(base)
    const result = await page.evaluate(async () => {
        const { WatchPreview, mountWatchPreview } = await import("/index.js")
        const nodes = []
        const value = value => nodes.push({ value }) - 1
        const call = (func, ...args) => nodes.push({ func, args }) - 1
        const set = (offset, result) => call("Set", value(1004), value(offset), result)
        const read = index => call("Get", value(2002), value(index))
        const preprocess = call("Execute", set(0, call("BeatToTime", value(4))), set(2, read(1)), set(4, read(4)), set(6, read(5)))
        const json = data => new Blob([JSON.stringify(data)])
        const configuration = {
            options: [
                { name: "#SPEED", type: "slider", def: 1, min: 0.5, max: 2, step: 0.1 },
                { name: "Lane Count", type: "slider", def: 3, min: 1, max: 12, step: 1 },
                { name: "Watch Only", type: "toggle", def: 0 },
                { name: "Replay Only", type: "toggle", def: 0 },
                { name: "Strict", type: "toggle", standard: true, def: 0 },
                { name: "Rules", type: "select", standard: true, def: 0, values: ["A", "B", "C"] },
            ],
            replayFallbackOptionNames: ["Rules", "Strict", "Lane Count", "#SPEED"],
        }
        const source = replay => ({
            watch: json({
                nodes, updateSpawn: value(0), archetypes: [{ name: "Note", preprocess: { index: preprocess }, imports: [] }],
                skin: { sprites: [] }, effect: { clips: [] }, particle: { effects: [] },
            }),
            configuration: json(configuration),
            level: json({ entities: [
                { archetype: "#BPM_CHANGE", data: [{ name: "#BEAT", value: 0 }, { name: "#BPM", value: 120 }] },
                { archetype: "Note" },
            ] }),
            runtime: { options: { "#SPEED": 1, "Lane Count": 4 } },
            replay: !replay ? null : {
                data: json({
                    duration: 3, inputOffset: 0, entities: [{ data: [] }, { data: [] }],
                    inputs: { entityIndex: [], judgment: [], accuracy: [] },
                }),
                configuration: json({ options: [2, 9, 1, 2], optionNames: ["#SPEED", "Lane Count", "Strict", "Rules"] }),
            },
        })
        const optionModes = { "Watch Only": "watch", "Replay Only": "replay" }
        let frame
        const watch = frame => [0, 2, 4, 6].map(i => frame.background[i])
        const player = await WatchPreview.create(document.querySelector("canvas"), source(true), { worker: false, optionModes })
        player.addEventListener("frame", ({ detail }) => { frame = detail })
        await player.seek(0)
        const states = []
        const state = () => states.push({
            locked: player.optionsLocked, override: player.overrideReplayOptions, frame: watch(frame),
            active: player.getOptions()["Lane Count"], viewer: player.getWatchOptions()["Lane Count"],
        })
        state()
        await player.setOptions({ "Lane Count": 6 })
        await player.seek(0)
        state()
        let changes = 0
        player.addEventListener("optionschange", () => changes++)
        await player.setOverrideReplayOptions(true)
        await player.seek(0)
        state()
        const rejected = await player.setOptions({ "Lane Count": 8, Strict: 0 }).then(() => "", error => error.message)
        const viewer = player.getWatchOptions()
        await player.setOptions({ "Lane Count": 7, Rules: 2 })
        await player.seek(0)
        state()
        await player.setOverrideReplayOptions(false)
        await player.seek(0)
        state()
        const recorded = player.getRecordedOptions()
        const shown = ["Watch Only", "Replay Only", "Lane Count"].map(name => player.isOptionShown(name))
        player.dispose()

        const legacy = source(true)
        legacy.replay.configuration = json({ options: [2, 1, 9, 2] })
        const overridden = await WatchPreview.create(document.querySelector("canvas"), legacy, { worker: false, overrideReplayOptions: true })
        overridden.addEventListener("frame", ({ detail }) => { frame = detail })
        await overridden.seek(0)
        const initial = { override: overridden.overrideReplayOptions, frame: watch(frame) }
        overridden.dispose()

        const autoplay = await WatchPreview.create(document.querySelector("canvas"), source(false), { worker: false, optionModes })
        const autoplayShown = ["Watch Only", "Replay Only"].map(name => autoplay.isOptionShown(name))
        const editable = ["Strict", "Rules"].map(name => autoplay.isOptionAvailable(name))
        autoplay.dispose()

        const container = document.createElement("div")
        container.style.cssText = "width:480px;height:270px"
        document.body.append(container)
        window.mounted = await mountWatchPreview(container, source(true), { optionModes })
        return { states, changes, recorded, shown, initial, autoplayShown, rejected, viewer, editable }
    })
    expect(result.states).toEqual([
        { locked: true, override: false, frame: [1, 9, 1, 2], active: 9, viewer: 4 },
        { locked: true, override: false, frame: [1, 9, 1, 2], active: 9, viewer: 6 },
        { locked: false, override: true, frame: [1, 6, 1, 2], active: 6, viewer: 6 },
        { locked: false, override: true, frame: [1, 7, 1, 2], active: 7, viewer: 7 },
        { locked: true, override: false, frame: [1, 9, 1, 2], active: 9, viewer: 7 },
    ])
    expect(result.changes).toBe(3)
    expect(result.recorded).toEqual({ "#SPEED": 2, "Lane Count": 9, "Watch Only": 0, "Replay Only": 0, Strict: 1, Rules: 2 })
    expect(result.rejected).toBe("Option is locked during replay: Strict")
    expect(result.viewer).toMatchObject({ "Lane Count": 6, Strict: 0, Rules: 0 })
    expect(result.editable).toEqual([true, true])
    expect(result.shown).toEqual([false, true, true])
    expect(result.initial).toEqual({ override: true, frame: [1, 4, 1, 2] })
    expect(result.autoplayShown).toEqual([true, false])

    await page.getByText("Settings", { exact: true }).click()
    const settings = page.getByRole("form", { name: "Engine settings" })
    const lanes = settings.getByRole("slider", { name: "Lane Count", exact: true })
    const override = settings.getByRole("checkbox", { name: "Use my settings", exact: true })
    await expect(lanes).toHaveValue("9")
    await expect(lanes).toBeDisabled()
    await expect(settings.getByText("The replay's recorded settings are in use.")).toBeVisible()
    await expect(settings.getByRole("checkbox", { name: "Watch Only", exact: true })).toHaveCount(0)
    await expect(settings.getByRole("checkbox", { name: "Replay Only", exact: true })).toBeVisible()
    await override.check()
    await expect(lanes).toBeEnabled()
    await expect(lanes).toHaveValue("4")
    await expect(settings.getByRole("slider", { name: "Speed", exact: true })).toBeDisabled()
    const strict = settings.getByRole("checkbox", { name: "Strict", exact: true })
    const rules = settings.getByRole("combobox", { name: "Rules", exact: true })
    await expect(strict).toBeDisabled()
    await expect(strict).toBeChecked()
    await expect(rules).toBeDisabled()
    await expect(rules).toHaveValue("2")
    await override.uncheck()
    await expect(lanes).toHaveValue("9")
    expect(await page.evaluate(() => window.mounted.getWatchOptions()["Lane Count"])).toBe(4)
    await page.evaluate(() => window.mounted.dispose())
})

test("takes typed values on sliders and follows site theme variables without changing the default look", async ({ page }) => {
    await page.goto(base)
    await page.evaluate(async () => {
        const { mountWatchPreview } = await import("/index.js")
        const container = document.createElement("div")
        container.style.cssText = "width:480px;height:270px"
        document.body.replaceChildren(container)
        window.player = await mountWatchPreview(container, {
            watch: "/EngineWatchData", configuration: "/EngineConfiguration", rom: "/EngineRom",
            level: "/level", skin: { data: "/skin", texture: "/atlas" },
        })
        window.container = container
    })
    const timeline = page.getByRole("slider", { name: "Playback position", exact: true })
    await expect(timeline).toHaveCSS("accent-color", "rgb(147, 171, 255)")
    await page.evaluate(() => window.container.style.setProperty("--sonolus-preview-accent", "rgb(10, 200, 30)"))
    await expect(timeline).toHaveCSS("accent-color", "rgb(10, 200, 30)")
    // ::part rules a site already has still win over the theme variables
    await page.addStyleTag({ content: ".sonolus-next-rush-preview::part(timeline) { accent-color: rgb(1, 2, 3) }" })
    await expect(timeline).toHaveCSS("accent-color", "rgb(1, 2, 3)")

    await page.getByText("Settings", { exact: true }).click()
    const settings = page.getByRole("form", { name: "Engine settings" })
    const speed = settings.getByRole("slider", { name: "Note speed", exact: true })
    const readout = speed.locator("xpath=following-sibling::*[1]")
    await readout.click()
    const field = settings.getByRole("spinbutton", { name: "Enter a value", exact: true })
    await expect(field).toBeFocused()
    await field.fill("8.5")
    await field.press("Enter")
    await expect(field).toHaveCount(0)
    await expect(speed).toHaveValue("8.5")
    await settings.getByRole("button", { name: "Apply", exact: true }).click()
    await expect.poll(() => page.evaluate(() => window.player.getOptions()["#NOTE_SPEED"])).toBe(8.5)
    await expect(settings).toBeHidden()
    await page.getByText("Settings", { exact: true }).click()
    await readout.click()
    await field.fill("3")
    await field.press("Escape")
    await expect(speed).toHaveValue("8.5")
    const volume = page.getByRole("slider", { name: "Music volume", exact: true })
    await volume.locator("xpath=following-sibling::*[1]").click()
    await page.getByRole("spinbutton", { name: "Enter a value", exact: true }).fill("40")
    await page.getByRole("spinbutton", { name: "Enter a value", exact: true }).blur()
    await expect.poll(() => page.evaluate(() => window.player.bgmVolume)).toBeCloseTo(0.4)

    await page.locator('[part~="time-display"]').click()
    const time = page.getByRole("textbox", { name: "Go to time", exact: true })
    await time.fill("0:03")
    await time.press("Enter")
    await expect.poll(() => page.evaluate(() => window.player.currentTime)).toBeCloseTo(3, 1)
    await page.evaluate(() => window.player.dispose())
})

test("exports the chart as an MP4 video with its sound track and restores the player", async ({ page }) => {
    await page.goto(base)
    const result = await page.evaluate(async () => {
        const { mountWatchPreview, exportSize } = await import("/index.js")
        const container = document.createElement("div")
        container.style.cssText = "width:480px;height:270px"
        document.body.replaceChildren(container)
        const player = await mountWatchPreview(container, {
            watch: "/EngineWatchData", configuration: "/EngineConfiguration", rom: "/EngineRom",
            level: "/level", skin: { data: "/skin", texture: "/atlas" }, bgm: "/bgm.wav",
            effect: { data: "/effect", audio: "/audio.zip" },
        }, { exportVideo: true })
        window.player = player
        await player.seek(1.5)
        const before = { time: player.currentTime, width: player.canvas.width, height: player.canvas.height }
        const progress = []
        const events = []
        player.addEventListener("exportstart", () => events.push("start"))
        player.addEventListener("exportend", () => events.push("end"))
        const started = performance.now()
        const video = await player.exportVideo({ height: 480, fps: 30, onProgress: value => progress.push(value) })
        const elapsed = performance.now() - started
        const head = new Uint8Array(await video.blob.slice(0, 12).arrayBuffer())
        const bytes = new Uint8Array(await video.blob.arrayBuffer())
        const text = new TextDecoder("latin1").decode(bytes)
        const element = document.createElement("video")
        element.muted = true
        element.src = URL.createObjectURL(video.blob)
        const playable = await new Promise(resolve => {
            element.onloadedmetadata = () => resolve({ width: element.videoWidth, height: element.videoHeight, duration: element.duration })
            element.onerror = () => resolve({ error: element.error?.message ?? "error" })
        })
        const controller = new AbortController()
        const cancelled = player.exportVideo({ height: 720, fps: 30, signal: controller.signal })
        controller.abort()
        const aborted = await cancelled.then(() => "", error => error.name)
        const after = { time: player.currentTime, width: player.canvas.width, height: player.canvas.height }
        let sizes
        try { exportSize(4000) } catch (error) { sizes = error.message }
        return {
            before, after, events, elapsed, aborted, playable, sizes,
            info: { width: video.width, height: video.height, fps: video.fps, audio: video.audio, codec: video.codec },
            ftyp: new TextDecoder().decode(head.subarray(4, 8)), moov: text.includes("moov"), size: video.blob.size,
            progress: { first: progress[0], last: progress.at(-1), ordered: progress.every((v, i) => i === 0 || v >= progress[i - 1]) },
            exportSizes: [480, 720, 1080, 1440, 2160].map(height => exportSize(height)),
        }
    })
    expect(result.info).toMatchObject({ width: 854, height: 480, fps: 30, audio: true })
    expect(result.ftyp).toBe("ftyp")
    expect(result.moov).toBe(true)
    expect(result.progress).toMatchObject({ last: 1, ordered: true })
    expect(result.events).toEqual(["start", "end", "start", "end"])
    expect(result.aborted).toBe("AbortError")
    expect(result.after).toEqual(result.before)
    expect(result.sizes).toContain("480 to 2160")
    expect(result.exportSizes).toEqual([
        { width: 854, height: 480 }, { width: 1280, height: 720 }, { width: 1920, height: 1080 },
        { width: 2560, height: 1440 }, { width: 3840, height: 2160 },
    ])
    if (!result.playable.error) {
        expect(result.playable.width).toBe(854)
        expect(result.playable.height).toBe(480)
        expect(result.playable.duration).toBeGreaterThan(5)
    }
    await page.evaluate(() => window.player.dispose())
})

test("stamps the watermark, and the caller's lines under it, on every exported video, drawn on the page or in the worker", async ({ page }) => {
    await page.goto(base)
    const result = await page.evaluate(async () => {
        const { WatchPreview, mountWatchPreview } = await import("/index.js")
        // an empty chart on plain grey, where only the watermark's white outline is lighter than 190
        const grey = document.createElement("canvas")
        grey.width = grey.height = 8
        const paint = grey.getContext("2d")
        paint.fillStyle = "#808080"
        paint.fillRect(0, 0, 8, 8)
        const json = data => new Blob([JSON.stringify(data)])
        const source = {
            watch: json({ nodes: [{ value: 0 }], updateSpawn: 0, archetypes: [], skin: { sprites: [] }, effect: { clips: [] }, particle: { effects: [] } }),
            level: json({ entities: [] }),
            configuration: new Uint8Array(),
            background: await new Promise(resolve => grey.toBlob(resolve)),
            runtime: { duration: 2 },
        }
        // white pixels along the bottom-left corner, in the lowest line's rows and in the two lines' rows above them, and far to the right
        const lit = async blob => {
            const element = document.createElement("video")
            element.muted = true
            element.src = URL.createObjectURL(blob)
            await new Promise(resolve => { element.onloadeddata = resolve; element.onerror = resolve })
            element.currentTime = 1
            await new Promise(resolve => { element.onseeked = resolve; setTimeout(resolve, 2000) })
            const context = new OffscreenCanvas(854, 480).getContext("2d")
            context.drawImage(element, 0, 0)
            const white = (x, y, height) => {
                const data = context.getImageData(x, y, 254, height).data
                let count = 0
                for (let i = 0; i < data.length; i += 4) {
                    if (Math.min(data[i], data[i + 1], data[i + 2]) > 190) count++
                }
                return count
            }
            const side = context.getImageData(32, 240, 1, 1).data[0]
            return { side, bottom: white(0, 457, 15), above: white(0, 438, 17), top: white(0, 421, 16), right: white(600, 421, 51) }
        }
        const container = document.createElement("div")
        container.style.cssText = "width:480px;height:270px"
        document.body.replaceChildren(container)
        const mounted = await mountWatchPreview(container, source, { controls: false })
        const worker = await lit((await mounted.exportVideo({ height: 480, fps: 30, audio: false })).blob)
        const lines = await lit((await mounted.exportVideo({ height: 480, fps: 30, audio: false, watermarkLines: ["Chart by\nsomeone", "Played by someone"] })).blob)
        const tooMany = await mounted.exportVideo({ height: 480, fps: 30, audio: false, watermarkLines: ["a", "b", "c"] }).then(() => null, error => error.name)
        mounted.dispose()
        const canvas = document.createElement("canvas")
        canvas.style.cssText = "width:480px;height:270px"
        document.body.append(canvas)
        const replay = json({
            duration: 2, inputOffset: 0, entities: [], inputs: { entityIndex: [], judgment: [], accuracy: [] },
            playArea: { width: 1200, height: 900 },
        })
        const inline = await WatchPreview.create(canvas, { ...source, replay }, { worker: false })
        const onPage = await lit((await inline.exportVideo({ height: 480, fps: 30, audio: false })).blob)
        const pageLine = await lit((await inline.exportVideo({ height: 480, fps: 30, audio: false, watermarkLines: ["Chart by someone"] })).blob)
        inline.dispose()
        return { corners: { worker, onPage, lines, pageLine }, tooMany }
    })
    const { worker, onPage, lines, pageLine } = result.corners
    expect(worker.side).toBeGreaterThan(100)
    expect(onPage.side).toBeLessThan(10)
    for (const corner of Object.values(result.corners)) {
        expect(corner.bottom).toBeGreaterThan(40)
        expect(corner.right).toBe(0)
    }
    // the caller's lines take the bottom, and move the watermark up
    for (const corner of [worker, onPage]) expect(corner.above).toBe(0)
    for (const corner of [lines, pageLine]) expect(corner.above).toBeGreaterThan(40)
    expect(pageLine.top).toBe(0)
    expect(lines.top).toBeGreaterThan(40)
    expect(result.tooMany).toBe("RangeError")
})

test("jumps 5 seconds with the arrow keys and with double taps on either half of the picture", async ({ browser }) => {
    const context = await browser.newContext({ hasTouch: true })
    const page = await context.newPage()
    await page.goto(base)
    await page.evaluate(async () => {
        const { mountWatchPreview } = await import("/index.js")
        const container = document.createElement("div")
        container.style.cssText = "width:480px;height:270px"
        document.body.replaceChildren(container)
        window.player = await mountWatchPreview(container, {
            watch: "/EngineWatchData", configuration: "/EngineConfiguration", rom: "/EngineRom",
            level: "/level", skin: { data: "/skin", texture: "/atlas" }, bgm: "/bgm.wav",
        })
    })
    const time = () => page.evaluate(() => window.player.currentTime)
    const indicator = page.locator('[part~="seek-indicator"]')
    const canvas = page.locator('[part~="canvas"]')
    await page.evaluate(() => window.player.seek(0))

    await canvas.click()
    await page.keyboard.press("ArrowRight")
    expect(await time()).toBeCloseTo(5)
    await expect(indicator).toHaveText("+5 s")
    await page.keyboard.press("ArrowLeft")
    await page.keyboard.press("ArrowLeft")
    expect(await time()).toBeCloseTo(-2)
    await expect(indicator).toHaveText("-10 s")
    await expect(indicator).toBeHidden()

    // the timeline jumps too, other sliders keep their arrow keys
    await page.getByRole("slider", { name: "Playback position", exact: true }).focus()
    await page.keyboard.press("ArrowRight")
    expect(await time()).toBeCloseTo(3)
    await page.getByText("Settings", { exact: true }).click()
    const volume = page.getByRole("slider", { name: "Music volume", exact: true })
    await volume.focus()
    await page.keyboard.press("ArrowLeft")
    expect(await time()).toBeCloseTo(3)
    await expect.poll(() => page.evaluate(() => window.player.bgmVolume)).toBeLessThan(1)
    await page.getByText("Settings", { exact: true }).click()

    await page.evaluate(() => window.player.seek(-2))
    const box = await canvas.boundingBox()
    const right = [box.x + box.width * 0.8, box.y + box.height / 2]
    const left = [box.x + box.width * 0.2, box.y + box.height / 2]
    await page.touchscreen.tap(...right)
    await page.waitForTimeout(800)
    expect(await time()).toBeCloseTo(-2)
    await page.touchscreen.tap(...right)
    await page.touchscreen.tap(...right)
    expect(await time()).toBeCloseTo(3)
    // taps right after a double tap keep jumping
    await page.touchscreen.tap(...right)
    await expect(indicator).toHaveText("+10 s")
    await page.waitForTimeout(800)
    const end = await time()
    await page.touchscreen.tap(...left)
    await page.touchscreen.tap(...left)
    expect(await time()).toBeCloseTo(end - 5)
    await expect(indicator).toHaveText("-5 s")
    // a double click is not a double tap
    await page.waitForTimeout(800)
    await canvas.dblclick({ position: { x: box.width * 0.8, y: box.height / 2 } })
    expect(await time()).toBeCloseTo(end - 5)
    await page.evaluate(() => window.player.dispose())
    await context.close()
})

test("encodes the sound track with ffmpeg where WebCodecs cannot encode audio", async ({ page }) => {
    test.setTimeout(120000)
    await page.addInitScript(() => { delete globalThis.AudioEncoder })
    await page.goto(base)
    const result = await page.evaluate(async () => {
        const { WatchPreview } = await import("/index.js")
        const canvas = document.createElement("canvas")
        canvas.style.cssText = "width:480px;height:270px"
        document.body.replaceChildren(canvas)
        const player = await WatchPreview.create(canvas, {
            watch: "/EngineWatchData", configuration: "/EngineConfiguration", rom: "/EngineRom",
            level: "/level", skin: { data: "/skin", texture: "/atlas" }, bgm: "/tone.wav",
        }, { worker: false })
        const progress = []
        const video = await player.exportVideo({
            height: 480, fps: 30, ffmpeg: { core: "/ffmpeg/ffmpeg-core.js", wasm: "/ffmpeg/ffmpeg-core.wasm" },
            onProgress: value => progress.push(value),
        })
        player.dispose()
        const bytes = new Uint8Array(await video.blob.arrayBuffer())
        // where each edit list starts its track, in the track's units
        const starts = []
        for (let i = 4; i + 20 <= bytes.length; i++) {
            if (bytes[i] === 0x65 && bytes[i + 1] === 0x6c && bytes[i + 2] === 0x73 && bytes[i + 3] === 0x74) {
                starts.push(new DataView(bytes.buffer, i + 16, 4).getInt32(0))
            }
        }
        const element = document.createElement("video")
        element.muted = true
        element.src = URL.createObjectURL(video.blob)
        await new Promise(resolve => { element.onloadedmetadata = resolve; element.onerror = resolve })
        const audio = await new OfflineAudioContext(2, 1, 48000).decodeAudioData(bytes.buffer.slice(0))
        const channel = audio.getChannelData(0)
        let peak = 0
        for (const sample of channel) peak = Math.max(peak, Math.abs(sample))
        return {
            audio: video.audio, starts, peak, decoded: audio.duration, duration: element.duration,
            onset: channel.findIndex(sample => Math.abs(sample) > 0.05) / audio.sampleRate,
            ordered: progress.every((value, i) => i === 0 || value >= progress[i - 1]), last: progress.at(-1),
        }
    })
    expect(result.audio).toBe(true)
    // ffmpeg's priming frame is cut by the edit list, so the music starts 1.5 seconds in, as it plays
    expect(result.starts).toContain(1024)
    expect(result.onset).toBeCloseTo(1.5, 2)
    expect(result.peak).toBeGreaterThan(0.1)
    expect(Math.abs(result.decoded - result.duration)).toBeLessThan(0.1)
    expect(result.ordered).toBe(true)
    expect(result.last).toBe(1)
})

test("shows the FPS counter while the chart plays once the viewer turns it on", async ({ page }) => {
    await page.goto(base)
    const mount = () => page.evaluate(async () => {
        const { mountWatchPreview } = await import("/index.js")
        window.player?.dispose()
        const container = document.createElement("div")
        container.style.cssText = "width:480px;height:270px"
        document.body.replaceChildren(container)
        window.player = await mountWatchPreview(container, {
            watch: "/EngineWatchData", configuration: "/EngineConfiguration", rom: "/EngineRom",
            level: "/level", skin: { data: "/skin", texture: "/atlas" }, bgm: "/bgm.wav",
        }, { locale: "en" })
    })
    await mount()
    const counter = page.locator('[part~="fps-counter"]')
    const toggle = page.locator('[part~="fps-counter-toggle"]')
    const play = page.locator('[part~="play-toggle"]')
    await page.locator('[part~="settings-toggle"]').click()
    await expect(page.locator('[part~="fps-counter-row"]')).toHaveText("FPS counter")
    await expect(toggle).not.toBeChecked()
    await play.click()
    await page.waitForTimeout(700)
    await expect(counter).toBeHidden()
    await toggle.check()
    await expect(counter).toHaveText(/^\d+ FPS$/)
    expect(Number((await counter.textContent()).split(" ")[0])).toBeGreaterThan(0)
    expect(await page.evaluate(() => window.player.frameRate)).toBeGreaterThan(0)
    await play.click()
    await expect(counter).toBeHidden()
    expect(await page.evaluate(() => window.player.frameRate)).toBe(0)
    // the choice is remembered for players mounted later
    await mount()
    await page.locator('[part~="settings-toggle"]').click()
    await expect(toggle).toBeChecked()
    await toggle.uncheck()
    await play.click()
    await page.waitForTimeout(700)
    await expect(counter).toBeHidden()
    await page.evaluate(() => window.player.dispose())
})

// A four second music video: a second each of red, green, blue and white, made with the export's own encoder and muxer.
// The page keeps it as window.mvFile, and window.color names the color of a pixel.
async function makeMv() {
    const { Mp4Muxer } = await import("/mp4.js")
    const { chooseVideoConfig } = await import("/export.js")
    const width = 320, height = 180, fps = 30
    const config = await chooseVideoConfig(width, height, fps)
    const muxer = new Mp4Muxer({ codec: config.codec, width, height, fps })
    let failure = null
    const encoder = new VideoEncoder({ output: (chunk, metadata) => muxer.addVideo(chunk, metadata), error: error => { failure = error } })
    encoder.configure(config)
    const canvas = new OffscreenCanvas(width, height)
    const context = canvas.getContext("2d")
    const colors = ["#ff0000", "#00ff00", "#0000ff", "#ffffff"]
    for (let i = 0; i < 4 * fps; i++) {
        context.fillStyle = colors[Math.floor(i / fps)]
        context.fillRect(0, 0, width, height)
        const frame = new VideoFrame(canvas, { timestamp: Math.round(i * 1e6 / fps), duration: Math.round(1e6 / fps) })
        encoder.encode(frame, { keyFrame: i % fps === 0 })
        frame.close()
    }
    await encoder.flush()
    encoder.close()
    if (failure) throw failure
    window.mvFile = muxer.finish()
    window.color = ([r, g, b]) => Math.max(r, g, b) < 40 ? "black" : Math.min(r, g, b) > 200 ? "white"
        : r > 150 && g < 100 && b < 100 ? "red" : g > 150 && r < 100 && b < 100 ? "green" : b > 150 && r < 100 && g < 100 ? "blue" : `${r},${g},${b}`
    // a chart with nothing in it and ten seconds long, so the picture is all background
    const json = data => new Blob([JSON.stringify(data)])
    window.emptyChart = {
        watch: json({ nodes: [{ value: 0 }], updateSpawn: 0, archetypes: [], skin: { sprites: [] }, effect: { clips: [] }, particle: { effects: [] } }),
        level: json({ entities: [] }),
        configuration: new Uint8Array(),
        runtime: { duration: 10 },
    }
}

test("shows a music video in place of the background, black where it has no picture", async ({ page }) => {
    test.setTimeout(60000)
    await page.goto(base)
    await page.evaluate(makeMv)
    const result = await page.evaluate(async () => {
        const { WatchPreview } = await import("/index.js")
        const backdrop = document.createElement("canvas")
        backdrop.width = backdrop.height = 8
        const fill = backdrop.getContext("2d")
        fill.fillStyle = "#808000"
        fill.fillRect(0, 0, 8, 8)
        const background = await new Promise(resolve => backdrop.toBlob(resolve))
        const canvas = document.createElement("canvas")
        canvas.style.cssText = "display:block;width:160px;height:90px"
        document.body.replaceChildren(canvas)
        const player = await WatchPreview.create(canvas, { ...window.emptyChart, background, mv: { video: window.mvFile } },
            { renderer: "canvas2d", worker: false })
        const context = canvas.getContext("2d")
        const sample = () => window.color([...context.getImageData(canvas.width >> 1, canvas.height >> 1, 1, 1).data])
        // a paused player shows the video's frame once the video has seeked there
        const at = async (time, expected) => {
            await player.seek(time)
            const until = performance.now() + 3000
            while (sample() !== expected && performance.now() < until) await new Promise(resolve => setTimeout(resolve, 20))
            return sample()
        }
        const seen = {}
        for (const [time, expected] of [[-1, "black"], [0.5, "red"], [1.5, "green"], [2.5, "blue"], [3.5, "white"], [4.5, "black"]]) {
            seen[time] = await at(time, expected)
        }
        // the offset is where in the music the video starts
        await player.setMv({ video: window.mvFile, offset: 1 })
        seen.offset = await at(1.5, "red")
        const videos = document.querySelectorAll("video").length
        await player.setMv(null)
        seen.removed = await at(1.5, "128,128,0")
        player.dispose()
        return { seen, videos, hasMv: player.hasMv }
    })
    expect(result.seen).toEqual({ "-1": "black", 0.5: "red", 1.5: "green", 2.5: "blue", 3.5: "white", 4.5: "black", offset: "red", removed: "128,128,0" })
    expect(result.videos).toBe(0)
})

test("shows a music video while the chart plays, and black once it ends", async ({ page }) => {
    test.setTimeout(60000)
    await page.goto(base)
    await page.evaluate(makeMv)
    await page.evaluate(async () => {
        const { mountWatchPreview } = await import("/index.js")
        const container = document.createElement("div")
        container.style.cssText = "width:320px;height:180px"
        document.body.replaceChildren(container)
        window.player = await mountWatchPreview(container, { ...window.emptyChart, mv: { video: window.mvFile } }, { controls: false })
    })
    const canvas = page.locator("canvas")
    const shot = async () => page.evaluate(async png => {
        const image = await createImageBitmap(new Blob([Uint8Array.from(atob(png), c => c.charCodeAt(0))]))
        const context = new OffscreenCanvas(image.width, image.height).getContext("2d")
        context.drawImage(image, 0, 0)
        return window.color([...context.getImageData(image.width >> 1, image.height >> 1, 1, 1).data])
    }, (await canvas.screenshot()).toString("base64"))
    expect(await shot()).toBe("black")
    await page.evaluate(() => window.player.seek(0.3))
    await page.evaluate(() => window.player.play())
    await page.waitForTimeout(700)
    expect(await shot()).toBe("green")
    await page.waitForTimeout(1000)
    expect(await shot()).toBe("blue")
    await page.evaluate(() => window.player.seek(5))
    await page.waitForTimeout(500)
    expect(await shot()).toBe("black")
    // playing past its end leaves it black, and does not start it over
    await page.evaluate(() => window.player.seek(3.6))
    await page.waitForTimeout(800)
    expect(await shot()).toBe("black")
    await page.waitForTimeout(500)
    expect(await shot()).toBe("black")
    await page.evaluate(() => window.player.dispose())
})

test("exports the music video frame by frame, drawn on the page or in the worker", async ({ page }) => {
    test.setTimeout(60000)
    await page.goto(base)
    await page.evaluate(makeMv)
    const result = await page.evaluate(async () => {
        const { WatchPreview, mountWatchPreview } = await import("/index.js")
        const source = { ...window.emptyChart, mv: { video: window.mvFile } }
        // the export starts 2 seconds before the music, where the video starts
        const colors = async blob => {
            const element = document.createElement("video")
            element.muted = true
            element.src = URL.createObjectURL(blob)
            await new Promise(resolve => { element.onloadeddata = resolve; element.onerror = resolve })
            const seen = []
            for (const time of [1, 2.5, 3.5, 4.5, 5.5, 6.5]) {
                element.currentTime = time
                await new Promise(resolve => { element.onseeked = resolve; setTimeout(resolve, 2000) })
                const context = new OffscreenCanvas(854, 480).getContext("2d")
                context.drawImage(element, 0, 0)
                seen.push(window.color([...context.getImageData(427, 200, 1, 1).data]))
            }
            return seen
        }
        const container = document.createElement("div")
        container.style.cssText = "width:480px;height:270px"
        document.body.replaceChildren(container)
        const mounted = await mountWatchPreview(container, source, { controls: false })
        const worker = await colors((await mounted.exportVideo({ height: 480, fps: 30, audio: false })).blob)
        mounted.dispose()
        const canvas = document.createElement("canvas")
        canvas.style.cssText = "width:480px;height:270px"
        document.body.append(canvas)
        const inline = await WatchPreview.create(canvas, source)
        const onPage = await colors((await inline.exportVideo({ height: 480, fps: 30, audio: false })).blob)
        inline.dispose()
        return { worker, onPage }
    })
    const expected = ["black", "red", "green", "blue", "white", "black"]
    expect(result.worker).toEqual(expected)
    expect(result.onPage).toEqual(expected)
})

test("reads music videos from MP4, fragmented MP4, MOV, Matroska and WebM files", async ({ page }) => {
    test.setTimeout(120000)
    await page.goto(base)
    await page.evaluate(makeMv)
    const result = await page.evaluate(async () => {
        const { demuxVideo } = await import("/demux.js")
        const { MvFrames } = await import("/mv.js")
        // ffmpeg rewrites the test video into other containers
        const worker = new Worker(URL.createObjectURL(new Blob([`
            self.onmessage = async ({ data }) => {
                try {
                    const { default: create } = await import(data.core)
                    const out = {}
                    for (const [name, args] of data.outputs) {
                        // a fresh instance for each file, as one instance does not always survive several runs
                        const core = await create({ mainScriptUrlOrBlob: data.core + "#" + btoa(JSON.stringify({ wasmURL: data.wasm, workerURL: "" })) })
                        core.FS.writeFile("in.mp4", new Uint8Array(data.input))
                        const code = core.exec("-i", "in.mp4", ...args, name)
                        if (code !== 0) throw new Error(name + ": ffmpeg exited with " + code)
                        out[name] = core.FS.readFile(name)
                    }
                    self.postMessage(out)
                } catch (error) {
                    self.postMessage({ error: String(error) })
                }
            }
        `], { type: "text/javascript" })), { type: "module" })
        const files = await new Promise(resolve => {
            worker.onmessage = ({ data }) => resolve(data)
            window.mvFile.arrayBuffer().then(input => worker.postMessage({
                core: new URL("/ffmpeg/ffmpeg-core.js", location.href).href, wasm: new URL("/ffmpeg/ffmpeg-core.wasm", location.href).href, input,
                outputs: [
                    ["fragmented.mp4", ["-c", "copy", "-movflags", "frag_keyframe+empty_moov+default_base_moof"]],
                    ["video.mov", ["-c", "copy"]],
                    ["video.mkv", ["-c", "copy"]],
                    ["live.webm", ["-c:v", "libvpx", "-deadline", "realtime", "-cpu-used", "8", "-g", "30", "-live", "1"]],
                ],
            }))
        })
        worker.terminate()
        if (files.error) throw new Error(files.error)
        // the browser's own recorder writes VP9 WebM with sizes left open, as it records live
        files["recorded.webm"] = await new Promise(resolve => {
            const canvas = document.createElement("canvas")
            canvas.width = 320
            canvas.height = 180
            const context = canvas.getContext("2d")
            const colors = ["#ff0000", "#00ff00", "#0000ff", "#ffffff"]
            const paint = time => {
                context.fillStyle = colors[Math.min(3, Math.floor(time))]
                context.fillRect(0, 0, 320, 180)
            }
            paint(0)
            const recorder = new MediaRecorder(canvas.captureStream(30), { mimeType: "video/webm;codecs=vp9" })
            const parts = []
            recorder.ondataavailable = event => parts.push(event.data)
            recorder.onstop = () => resolve(new Blob(parts))
            recorder.start()
            const began = performance.now()
            const timer = setInterval(() => {
                const time = (performance.now() - began) / 1000
                if (time < 4) return paint(time)
                clearInterval(timer)
                recorder.stop()
            }, 5)
        })
        const original = await demuxVideo(window.mvFile)
        const summary = track => ({ count: track.samples.length, keys: track.samples.filter(sample => sample.key).length })
        const results = { original: { ...summary(original), codec: original.config.codec } }
        for (const [name, bytes] of Object.entries(files)) {
            const blob = new Blob([bytes])
            const track = await demuxVideo(blob)
            const frames = await MvFrames.open(blob)
            const seen = []
            for (const time of [-0.5, 0.5, 1.5, 2.5, 3.5, 4.5]) {
                const frame = await frames.at(time)
                if (!frame) {
                    seen.push(null)
                    continue
                }
                const context = new OffscreenCanvas(frame.displayWidth, frame.displayHeight).getContext("2d")
                context.drawImage(frame, 0, 0)
                frame.close()
                seen.push(window.color([...context.getImageData(160, 90, 1, 1).data]))
            }
            frames.close()
            const times = track.samples.map(sample => sample.time).sort((a, b) => a - b)
            results[name] = { ...summary(track), codec: track.config.codec, seen, first: times[0], last: times.at(-1) }
        }
        return results
    })
    expect(result.original).toEqual({ count: 120, keys: 4, codec: expect.stringMatching(/^avc1\./) })
    for (const name of ["fragmented.mp4", "video.mov", "video.mkv", "live.webm", "recorded.webm"]) {
        const file = result[name]
        expect(file.seen, name).toEqual([null, "red", "green", "blue", "white", null])
        expect(file.first, name).toBeCloseTo(0, 1)
        // a live recording has as many frames as the page could draw
        if (name === "recorded.webm") continue
        expect(file.count, name).toBe(120)
        expect(file.last, name).toBeCloseTo(119 / 30, 2)
    }
    expect(result["live.webm"].codec).toBe("vp8")
    expect(result["recorded.webm"].codec).toMatch(/^vp09\./)
})

test("remembers the viewer's replay override for replays opened later", async ({ page }) => {
    await page.goto(base)
    const result = await page.evaluate(async () => {
        const { WatchPreview, getReplayOverridePreference, setReplayOverridePreference } = await import("/index.js")
        const nodes = []
        const value = value => nodes.push({ value }) - 1
        const call = (func, ...args) => nodes.push({ func, args }) - 1
        const preprocess = call("Set", value(1004), value(2), call("Get", value(2002), value(1)))
        const json = data => new Blob([JSON.stringify(data)])
        const source = () => ({
            watch: json({
                nodes, updateSpawn: value(0), archetypes: [{ name: "Note", preprocess: { index: preprocess }, imports: [] }],
                skin: { sprites: [] }, effect: { clips: [] }, particle: { effects: [] },
            }),
            configuration: json({ options: [
                { name: "#SPEED", type: "slider", def: 1, min: 0.5, max: 2, step: 0.1 },
                { name: "Lane Count", type: "slider", def: 3, min: 1, max: 12, step: 1 },
            ] }),
            level: json({ entities: [{ archetype: "Note" }] }),
            runtime: { options: { "Lane Count": 4 } },
            replay: {
                data: json({ duration: 3, inputOffset: 0, entities: [{ data: [] }], inputs: { entityIndex: [], judgment: [], accuracy: [] } }),
                configuration: json({ options: [9], optionNames: ["Lane Count"] }),
            },
        })
        async function open(options) {
            const player = await WatchPreview.create(document.querySelector("canvas"), source(), { worker: false, ...options })
            let lanes
            player.addEventListener("frame", ({ detail }) => { lanes = detail.background[2] })
            await player.seek(0)
            const state = { override: player.overrideReplayOptions, lanes }
            return { player, state }
        }
        const first = await open()
        const initial = { ...first.state, stored: getReplayOverridePreference() }
        await first.player.setOverrideReplayOptions(true)
        first.player.dispose()
        const second = await open()
        const remembered = { ...second.state, stored: localStorage.getItem("sonolus-next-rush-preview:override-replay") }
        second.player.dispose()
        const explicit = await open({ overrideReplayOptions: false })
        const site = explicit.state
        explicit.player.dispose()
        const local = await open({ rememberReplayOverride: false })
        await local.player.setOverrideReplayOptions(false)
        local.player.dispose()
        const kept = getReplayOverridePreference()
        setReplayOverridePreference(false)
        const third = await open()
        const off = third.state
        third.player.dispose()
        return { initial, remembered, site, kept, off }
    })
    expect(result.initial).toEqual({ override: false, lanes: 9, stored: false })
    expect(result.remembered).toEqual({ override: true, lanes: 4, stored: "1" })
    expect(result.site).toEqual({ override: false, lanes: 9 })
    expect(result.kept).toBe(true)
    expect(result.off).toEqual({ override: false, lanes: 9 })
})

test("reuses a disposed player's worker and engine, and keeps preprocessed states for options it returns to", async ({ page }) => {
    await page.addInitScript(() => {
        window.workers = []
        window.frameRequests = []
        const Base = window.Worker
        window.Worker = class extends Base {
            constructor(...args) {
                super(...args)
                this.terminated = false
                window.workers.push(this)
            }
            postMessage(message, transfer) {
                if (message?.type === "frame") window.frameRequests.push([message.time, message.seek])
                return super.postMessage(message, transfer)
            }
            terminate() {
                this.terminated = true
                return super.terminate()
            }
        }
    })
    await page.goto(base)
    const result = await page.evaluate(async () => {
        const { WatchPreview } = await import("/index.js")
        const source = {
            watch: "/EngineWatchData", configuration: "/EngineConfiguration", rom: "/EngineRom",
            level: "/level", skin: { data: "/skin", texture: "/atlas" },
        }
        const canvas = document.querySelector("canvas")
        async function open(options) {
            const start = performance.now()
            const player = await WatchPreview.create(canvas, source, options)
            const loaded = performance.now() - start
            let draws
            player.addEventListener("frame", ({ detail }) => { draws = JSON.stringify(detail.draws) })
            await player.seek(2)
            return { player, loaded, draws: () => draws }
        }
        const first = await open()
        const drawn = first.draws()
        first.player.dispose()
        const kept = window.workers.length === 1 && !window.workers[0].terminated
        const provided = new Worker(new URL("/worker.js", location.href), { type: "module" })
        const second = await open({ worker: provided })
        const reused = { workers: window.workers.length, providedTerminated: provided.terminated, same: second.draws() === drawn }

        await second.player.setOptions({ "#NOTE_SPEED": 9 })
        await second.player.seek(2)
        const changed = second.draws()
        const start = performance.now()
        await second.player.setOptions({ "#NOTE_SPEED": 6 })
        const back = performance.now() - start
        await second.player.seek(2)
        const restored = second.draws() === drawn && changed !== drawn

        window.frameRequests.length = 0
        await second.player.play()
        await new Promise(resolve => setTimeout(resolve, 600))
        second.player.pause()
        const playing = window.frameRequests.filter(([, seek]) => !seek).map(([time]) => time)
        const forward = playing.every((time, i) => i === 0 || time >= playing[i - 1])
        second.player.dispose()

        const before = window.workers.length
        const fresh = await open({ reuseEngine: false })
        const notReused = window.workers.length === before + 1
        fresh.player.dispose()
        const inline = await open({ worker: false })
        inline.player.dispose()
        const inlineAgain = await open({ worker: false })
        const inlineSame = inlineAgain.draws() === drawn
        inlineAgain.player.dispose()
        return { kept, reused, restored, back, forward, frames: playing.length, notReused, inlineSame }
    })
    expect(result.kept).toBe(true)
    expect(result.reused).toEqual({ workers: 2, providedTerminated: true, same: true })
    expect(result.restored).toBe(true)
    expect(result.forward).toBe(true)
    expect(result.frames).toBeGreaterThan(5)
    expect(result.notReused).toBe(true)
    expect(result.inlineSame).toBe(true)
})

test("draws at no more than the maximum pixel ratio", async ({ browser }) => {
    const context = await browser.newContext({ deviceScaleFactor: 3 })
    const page = await context.newPage()
    await page.goto(base)
    const sizes = await page.evaluate(async () => {
        const { WatchPreview } = await import("/index.js")
        const source = {
            watch: "/EngineWatchData", configuration: "/EngineConfiguration", rom: "/EngineRom",
            level: "/level", skin: { data: "/skin", texture: "/atlas" },
        }
        const canvas = document.querySelector("canvas")
        const capped = await WatchPreview.create(canvas, source, { maxPixelRatio: 2, worker: false })
        const limited = [canvas.width, canvas.height]
        capped.dispose()
        const full = await WatchPreview.create(canvas, source, { worker: false })
        const native = [canvas.width, canvas.height]
        full.dispose()
        return { limited, native }
    })
    expect(sizes).toEqual({ limited: [960, 540], native: [1440, 810] })
    await context.close()
})

test("draws in the worker on an offscreen canvas, and falls back to the page where it cannot", async ({ page }) => {
    await page.goto(base)
    const result = await page.evaluate(async () => {
        const { mountWatchPreview } = await import("/index.js")
        const container = document.createElement("div")
        container.style.cssText = "width:480px;height:270px"
        document.body.replaceChildren(container)
        const source = {
            watch: "/EngineWatchData", configuration: "/EngineConfiguration", rom: "/EngineRom",
            level: "/level", skin: { data: "/skin", texture: "/atlas" },
        }
        const player = await mountWatchPreview(container, source, { controls: false, exportVideo: true })
        window.player = player
        let frames = 0, draws = 0
        player.addEventListener("frame", ({ detail }) => { frames++; draws = Math.max(draws, detail.draws.length) })
        await player.seek(1.8)
        let pageContext
        try {
            pageContext = player.canvas.getContext("2d") ? "available" : "none"
        } catch (error) {
            pageContext = error.name
        }
        const video = await player.exportVideo({ height: 480, fps: 30 })
        const element = document.createElement("video")
        element.muted = true
        element.src = URL.createObjectURL(video.blob)
        await new Promise(resolve => { element.onloadeddata = resolve; element.onerror = resolve })
        element.currentTime = 4
        await new Promise(resolve => { element.onseeked = resolve; setTimeout(resolve, 2000) })
        const still = document.createElement("canvas")
        still.width = 854; still.height = 480
        const context = still.getContext("2d")
        context.drawImage(element, 0, 0)
        const exported = context.getImageData(0, 0, 854, 480).data.some((value, i) => i % 4 !== 3 && value > 0)
        await player.seek(2.5)
        container.style.width = "320px"
        await new Promise(resolve => setTimeout(resolve, 300))
        await player.setTapIndicators({ size: 2 })

        const fallback = document.createElement("div")
        fallback.style.cssText = "width:320px;height:180px"
        document.body.append(fallback)
        const inline = await mountWatchPreview(fallback, source, { controls: false, worker: false })
        await inline.seek(1.8)
        const gl = inline.canvas.getContext("webgl2")
        const pixels = new Uint8Array(4 * inline.canvas.width * inline.canvas.height)
        gl.readPixels(0, 0, inline.canvas.width, inline.canvas.height, gl.RGBA, gl.UNSIGNED_BYTE, pixels)
        const pageDrawn = pixels.some((value, i) => i % 4 !== 3 && value > 0)
        inline.dispose()
        fallback.remove()
        return { frames, draws, pageContext, exported, size: [video.width, video.height], pageDrawn }
    })
    expect(result.pageContext).toBe("InvalidStateError")
    expect(result.frames).toBeGreaterThan(0)
    expect(result.draws).toBeGreaterThan(1)
    expect(result.size).toEqual([854, 480])
    expect(result.exported).toBe(true)
    expect(result.pageDrawn).toBe(true)
    // the worker's drawing reaches the page
    const shot = await page.locator(".sonolus-next-rush-preview").first().screenshot()
    const lit = await page.evaluate(async base64 => {
        const bitmap = await createImageBitmap(await (await fetch(`data:image/png;base64,${base64}`)).blob())
        const canvas = new OffscreenCanvas(bitmap.width, bitmap.height)
        const context = canvas.getContext("2d")
        context.drawImage(bitmap, 0, 0)
        const data = context.getImageData(0, 0, bitmap.width, bitmap.height).data
        // the stage, lanes and notes are drawn in the skin's colors, far brighter than the empty page
        return data.filter((value, i) => i % 4 !== 3 && value > 100).length
    }, shot.toString("base64"))
    expect(lit).toBeGreaterThan(1000)
    await page.evaluate(() => window.player.dispose())
})
