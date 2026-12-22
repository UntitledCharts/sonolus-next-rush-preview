import { chromium, _electron as electron, expect, type Page } from "@playwright/test"
import { readFile } from "node:fs/promises"
import { crc32, deflateRawSync, deflateSync, gzipSync } from "node:zlib"
import { pathToFileURL } from "node:url"
import { resolve } from "node:path"
import { uscToLevelData } from "sonolus-next-rush-engine"

const chart = uscToLevelData({
    offset: 0,
    objects: [
        { type: "bpm", beat: 0, bpm: 120 },
        { type: "timeScaleGroup", changes: [{ beat: 0, timeScale: 1 }] },
        { type: "single", beat: 4, lane: -3, size: 1, timeScaleGroup: 0, critical: false, trace: false },
    ],
})
// a ZIP archive with deflated entries, as Sonolus writes collection packages
function zip(files: Record<string, Buffer>) {
    const entries: Buffer[] = [], directory: Buffer[] = []
    let offset = 0
    for (const [name, data] of Object.entries(files)) {
        const filename = Buffer.from(name)
        const packed = deflateRawSync(data)
        const entry = Buffer.alloc(30)
        entry.writeUInt32LE(0x04034b50)
        entry.writeUInt16LE(20, 4)
        entry.writeUInt16LE(8, 8)
        entry.writeUInt32LE(crc32(data), 14)
        entry.writeUInt32LE(packed.length, 18)
        entry.writeUInt32LE(data.length, 22)
        entry.writeUInt16LE(filename.length, 26)
        const record = Buffer.alloc(46)
        record.writeUInt32LE(0x02014b50)
        record.writeUInt16LE(20, 4)
        entry.copy(record, 6, 4, 28)
        record.writeUInt32LE(offset, 42)
        entries.push(entry, filename, packed)
        directory.push(record, filename)
        offset += entry.length + filename.length + packed.length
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

function png(color: string) {
    const chunk = (type: string, bytes: Buffer) => {
        const data = Buffer.concat([Buffer.from(type), bytes])
        const size = Buffer.alloc(4), checksum = Buffer.alloc(4)
        size.writeUInt32BE(bytes.length)
        checksum.writeUInt32BE(crc32(data))
        return Buffer.concat([size, data, checksum])
    }
    const header = Buffer.from([0, 0, 0, 4, 0, 0, 0, 4, 8, 2, 0, 0, 0])
    const row = Buffer.concat([Buffer.from([0]), ...Array(4).fill(Buffer.from(color, "hex"))])
    return Buffer.concat([
        Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header),
        chunk("IDAT", deflateSync(Buffer.concat(Array(4).fill(row)))), chunk("IEND", Buffer.alloc(0)),
    ])
}

function wav() {
    const data = Buffer.alloc(44 + 1600)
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
    data.writeUInt32LE(1600, 40)
    return data
}

async function collections() {
    const repository: Record<string, Buffer> = {}
    const srl = (hash: string, data: Buffer) => {
        repository["sonolus/repository/" + hash] = data
        return { hash, url: "/sonolus/repository/" + hash }
    }
    const skinItem = (name: string, color: string) => ({
        name, version: 4, title: name.toUpperCase(), subtitle: "", author: "", tags: [], thumbnail: {},
        data: srl(name + "-data", gzipSync(JSON.stringify({
            width: 4, height: 4, interpolation: false,
            sprites: ["#LANE", "#JUDGMENT_LINE"].map(sprite => ({ name: sprite, x: 0, y: 0, w: 4, h: 4 })),
        }))),
        texture: srl(name + "-texture", png(color)),
    })
    const engineFile = (key: string) => readFile(new URL(import.meta.resolve("sonolus-next-rush-engine/" + key)))
    const engineItem = {
        name: "packaged-rush", version: 13, title: "Packaged Rush", subtitle: "", author: "", tags: [],
        skin: skinItem("engine-skin", "40c0ff"),
        thumbnail: {}, playData: {}, previewData: {}, tutorialData: {},
        watchData: srl("watch", await engineFile("EngineWatchData")),
        configuration: srl("configuration", await engineFile("EngineConfiguration")),
        rom: srl("rom", await engineFile("EngineRom")),
    }
    const list = (items: unknown[]) => Buffer.from(JSON.stringify({ pageCount: 1, items }))
    const engine = zip({ "sonolus/info": Buffer.from("{}"), "sonolus/engines/list": list([engineItem]), ...repository })
    const skins = zip({ "sonolus/skins/list": list([skinItem("red", "ff4060"), skinItem("green", "40ff80")]), ...repository })
    const meta = (name: string) => ({ name, version: 1, title: name, subtitle: "", author: "", tags: [], thumbnail: {} })
    const effectItem = (name: string, filename: string) => ({
        ...meta(name),
        data: srl(name + "-data", Buffer.from(JSON.stringify({ clips: [{ name: "#PERFECT", filename }] }))),
        audio: srl(name + "-audio", zip({ "hit.wav": wav() })),
    })
    const resources = zip({
        "sonolus/backgrounds/list": list([{
            ...meta("blue"), image: srl("blue-image", png("2040ff")),
            data: srl("blue-data", Buffer.from(JSON.stringify({ aspectRatio: 1, fit: "cover", color: "#000000" }))),
            configuration: {},
        }]),
        "sonolus/particles/list": list([{
            ...meta("sparks"), texture: srl("sparks-texture", png("ffffff")),
            data: srl("sparks-data", Buffer.from(JSON.stringify({ width: 4, height: 4, interpolation: false, sprites: [], effects: [] }))),
        }]),
        "sonolus/effects/list": list([effectItem("broken", "missing.wav"), effectItem("hits", "hit.wav")]),
        ...repository,
    })
    return { engine, skins, resources }
}

async function playback(page: Page) {
    const errors: Error[] = []
    page.on("pageerror", error => errors.push(error))
    const external: string[] = []
    page.on("request", request => {
        if (/^https?:/.test(request.url())) external.push(request.url())
    })
    await page.locator("[name=LevelData]").setInputFiles({
        name: "chart.nsld", mimeType: "application/octet-stream", buffer: gzipSync(JSON.stringify(chart)),
    })
    await page.locator("section [type=submit]").click()
    const timeline = page.locator("[part=timeline]")
    await expect(timeline.or(page.locator("section [role=alert]:not(:empty)"))).toBeVisible({ timeout: 30000 })
    await expect(page.locator("section [role=alert]")).toBeEmpty()
    await expect(timeline).toHaveValue("-2")
    expect(await timeline.evaluate(input => input.clientWidth)).toBeGreaterThan(200)
    expect(page.workers().some(worker => worker.url().startsWith("blob:"))).toBe(true)
    await page.locator("[part=play-toggle]").click()
    await expect(timeline).not.toHaveValue("-2")
    await page.locator("#edit").click()
    await page.locator("#back").click()
    await expect(timeline).toBeVisible()
    await page.locator("#edit").click()
    await page.locator("form > details > summary").click()
    await expect(page.locator("[name=SkinData]")).toBeHidden()
    await page.locator(".raw > summary").click()
    await page.locator("[name=SkinData]").setInputFiles({ name: "SkinData", mimeType: "text/plain", buffer: Buffer.from("{}") })
    await page.locator("section [type=submit]").click()
    await expect(page.locator("section [role=alert]")).toContainText("SkinTexture")
    await expect(page.locator(".raw summary")).toContainText("1")
    await page.locator("[name=SkinData]").setInputFiles([])
    await page.locator("section [type=submit]").click()
    await expect(timeline).toHaveValue("-2")

    const scp = await collections()
    await page.locator("#edit").click()
    await page.locator("[name=EngineCollection]").setInputFiles({ name: "skins.scp", mimeType: "application/zip", buffer: scp.skins })
    await expect(page.locator("section [role=alert]")).toContainText("skins.scp")
    // removing the file on its own clears its message and keeps the other files
    const removeEngine = page.locator("label:has([name=EngineCollection]) .clear")
    await removeEngine.click()
    await expect(page.locator("section [role=alert]")).toBeEmpty()
    await expect(removeEngine).toBeHidden()
    await expect(page.locator("[name=LevelData]")).not.toHaveValue("")
    await page.locator("[name=EngineCollection]").setInputFiles({ name: "engine.scp", mimeType: "application/zip", buffer: scp.engine })
    await expect(page.locator("section [role=alert]")).toBeEmpty()
    await expect(page.locator("[name=EngineCollectionItem]")).toBeHidden()
    await page.locator("section [type=submit]").click()
    await expect(timeline).toHaveValue("-2")
    await expect(page.locator("section [role=alert]")).toBeEmpty()
    await page.locator("#edit").click()
    await page.locator("[name=SkinCollection]").setInputFiles({ name: "skins.scp", mimeType: "application/zip", buffer: scp.skins })
    const skins = page.locator("[name=SkinCollectionItem]")
    await expect(skins).toBeVisible()
    await expect(skins.locator("option")).toHaveText(["RED (red)", "GREEN (green)"])
    await skins.selectOption("green")
    await page.locator("section [type=submit]").click()
    await expect(timeline).toHaveValue("-2")
    await expect(page.locator("section [role=alert]")).toBeEmpty()

    await page.locator("#edit").click()
    for (const key of ["BackgroundCollection", "ParticleCollection", "EffectCollection"]) {
        await page.locator(`[name=${key}]`).setInputFiles({ name: "resources.scp", mimeType: "application/zip", buffer: scp.resources })
    }
    const effects = page.locator("[name=EffectCollectionItem]")
    await expect(effects).toBeVisible()
    await expect(page.locator("[name=BackgroundCollectionItem]")).toBeHidden()
    // the chosen package effect is the one loaded: its missing clip fails the preview
    await effects.selectOption("broken")
    await page.locator("section [type=submit]").click()
    await expect(page.locator("section [role=alert]")).toContainText("missing.wav")
    await effects.selectOption("hits")
    await page.locator("section [type=submit]").click()
    await expect(timeline).toHaveValue("-2")
    await expect(page.locator("section [role=alert]")).toBeEmpty()
    await page.locator("#edit").click()
    await page.locator("label:has([name=SkinCollection]) .clear").click()
    await expect(skins).toBeHidden()
    await expect(page.locator("[name=SkinCollection]")).toHaveValue("")
    await page.locator("section [type=submit]").click()
    await expect(timeline).toHaveValue("-2")
    await expect(page.locator("section [role=alert]")).toBeEmpty()
    await expect(page.locator("canvas")).toHaveCount(1)
    expect(external).toEqual([])
    expect(errors).toEqual([])
}

if (process.argv.includes("--html")) {
    const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE })
    try {
        const page = await browser.newPage({ offline: true, locale: "ko-KR", viewport: { width: 360, height: 740 } })
        await page.goto(pathToFileURL(resolve("app/index.html")).href)
        await expect(page.locator("h1")).toHaveText("차트 열기")
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360)
        await playback(page)
    } finally {
        await browser.close()
    }
} else {
    const app = await electron.launch({
        executablePath: resolve("out/sonolus-next-rush-preview-linux-x64/sonolus-next-rush-preview"),
        args: ["--disable-gpu"],
        timeout: 15000,
    })
    try {
        await playback(await app.firstWindow())
    } finally {
        await app.close()
    }
}
