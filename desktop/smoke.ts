import { chromium, _electron as electron, expect, type Page } from "@playwright/test"
import { gzipSync } from "node:zlib"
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
    await page.locator("form summary").click()
    await page.locator("[name=SkinData]").setInputFiles({ name: "SkinData", mimeType: "text/plain", buffer: Buffer.from("{}") })
    await page.locator("section [type=submit]").click()
    await expect(page.locator("section [role=alert]")).toContainText("SkinTexture")
    await page.locator("[name=SkinData]").setInputFiles([])
    await page.locator("section [type=submit]").click()
    await expect(timeline).toHaveValue("-2")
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
