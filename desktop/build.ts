import { build } from "esbuild"
import { createHash } from "node:crypto"
import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import pkg from "../package.json" with { type: "json" }

await rm("app", { recursive: true, force: true })
await mkdir("app")
const name = pkg.name.split("/").pop()
await writeFile("app/package.json", JSON.stringify({ name, version: pkg.version, main: "main.js", type: "module" }))
await build({ entryPoints: ["src/main.ts"], platform: "node", format: "esm", outfile: "app/main.js" })

async function bundle(entry: string, define: Record<string, string> = {}) {
    const result = await build({
        entryPoints: [entry], format: "esm", target: "es2022", bundle: true, minify: true, write: false, define,
    })
    return result.outputFiles[0].text
}

const engine = (key: string) => readFile(new URL(import.meta.resolve("sonolus-next-rush-engine/" + key)), "base64")
const script = await bundle("src/renderer.ts", {
    embedded: JSON.stringify({
        watch: await engine("EngineWatchData"),
        configuration: await engine("EngineConfiguration"),
        rom: await engine("EngineRom"),
        wasm: await readFile("../dist/sonolus_next_rush_preview.wasm", "base64"),
        modern: await readFile("../dist/sonolus_next_rush_preview.modern.wasm", "base64"),
        worker: await bundle("../dist/worker.js", { "import.meta.url": "location.href" }),
    }),
})
const hash = createHash("sha256").update(script).digest("base64")
const license = await readFile("../node_modules/sonolus-next-rush-engine/LICENSE.txt", "utf8")
const css = await readFile("src/style.css", "utf8")
const html = (await readFile("src/index.html", "utf8"))
    .replace("SCRIPT_HASH", hash)
    .replace("/* STYLE */", () => css)
    .replace("/* SCRIPT */", () => script)
    .replace("ENGINE_LICENSE", () => license)
await writeFile("app/index.html", html)
