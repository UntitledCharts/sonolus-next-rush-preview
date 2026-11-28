# Sonolus Watch Preview

A web chart player that runs compiled Sonolus Watch engines and LevelData in Rust and WebAssembly. The supplied engine defines how notes, slides, stages, and timing behave. The player supports Watch mode for chart autoplay and requires a browser with WebAssembly and WebGL 2.

## Embed the player

Install the built package and mount the player in the browser. In Next.js, call `mountWatchPreview()` in a Client Component effect and call `dispose()` when it unmounts.

```html
<div id="chart-preview" style="width:100%;height:300px"></div>
```

```js
import { mountWatchPreview } from "@untitledcharts/sonolus-watch-preview"

const source = {
    watch: "/sonolus/EngineWatchData",
    configuration: "/sonolus/EngineConfiguration",
    rom: "/sonolus/EngineRom",
    level: "/sonolus/LevelData",
    skin: { data: "/sonolus/SkinData", texture: "/sonolus/SkinTexture" },
    particle: { data: "/sonolus/ParticleData", texture: "/sonolus/ParticleTexture" },
    effect: { data: "/sonolus/EffectData", audio: "/sonolus/EffectAudio" },
    bgm: "/sonolus/LevelBgm",
}

const preview = await mountWatchPreview(document.querySelector("#chart-preview"), source)
```

The `sonolus-next-rush-engine` npm package exports the engine files by the names shown above. The player accepts plain JSON and Sonolus gzip-compressed JSON. `EngineRom` contains little-endian 32-bit floats, and `EffectAudio` is a Sonolus ZIP archive.

The player applies LevelData’s `bgmOffset` in seconds during playback and seeking. At chart time `t`, the BGM plays from `t + bgmOffset`. A negative BGM position delays playback until it reaches zero. When converting an USC chart, `uscToLevelData()` carries the chart’s `offset` into `bgmOffset`.

Use `WatchPreview.create(canvas, source)` to connect your own controls. The player provides `play()`, `pause()`, and `seek(seconds)` and emits `timeupdate`, `seeked`, and `ended` events. Set engine options by name in `source.runtime.options`.

### Resource sources

Each engine file, chart, texture, particle file, and audio resource can come from a different source. Pass a relative path, public HTTPS URL, presigned GET URL, `URL`, `Request`, `Response`, `Blob`, `ArrayBuffer`, or `Uint8Array`. A function can supply any of these when the player loads the resource. Use a fresh `Response` for each load, since the player consumes its body.

The following configuration mixes a public R2 URL with a private S3 texture. The endpoint should authenticate the viewer and return a fresh GET URL signed on the server.

```js
await mountWatchPreview(document.querySelector("#chart-preview"), {
    ...source,
    watch: "https://assets.example.com/next-rush/EngineWatchData",
    skin: {
        data: source.skin.data,
        texture: async () => {
            const response = await fetch("/api/preview/skin-texture-url")
            if (!response.ok) throw new Error("Could not get the skin texture URL")
            const { url } = await response.json()
            return url
        },
    },
})
```

For an authenticated resource endpoint, pass a `Request` with the headers or credentials it expects. If the resource is served from another origin, such as an R2 or S3 bucket, enable CORS for the page origin and any request headers you send. Use the HTTPS URL returned by the signer for private objects. [Cloudflare R2 CORS](https://developers.cloudflare.com/r2/buckets/cors/) · [Amazon S3 CORS](https://docs.aws.amazon.com/AmazonS3/latest/userguide/cors.html)

## UntitledCharts SvelteKit frontend

In [unch-frontend](https://github.com/UntitledCharts/unch-frontend), install the built package with `bun add ./untitledcharts-sonolus-watch-preview-0.1.0.tgz`. Add a component such as `src/lib/WatchPreview.svelte` and pass it the chart’s `source` object.

```svelte
<script lang="ts">
    import { onMount } from "svelte"
    import { mountWatchPreview, type PreviewSource, type WatchPreview } from "@untitledcharts/sonolus-watch-preview"
    import wasm from "@untitledcharts/sonolus-watch-preview/wasm?url"

    let { source }: { source: PreviewSource } = $props()
    let host: HTMLDivElement
    let error = $state("")

    onMount(() => {
        let disposed = false
        let preview: WatchPreview | undefined

        mountWatchPreview(host, { ...source, wasm: source.wasm ?? wasm }).then(player => {
            if (disposed) player.dispose()
            else preview = player
        }).catch(reason => {
            if (!disposed) error = reason instanceof Error ? reason.message : String(reason)
        })

        return () => {
            disposed = true
            preview?.dispose()
        }
    })
</script>

<div bind:this={host} style="width:100%;height:300px"></div>
{#if error}<p role="alert">{error}</p>{/if}
```

## Python hosting with FastAPI

UntitledCharts’ [FastAPI web server](https://github.com/UntitledCharts/sonolus-server-web-fastapi) serves its `dist/` directory at `<prefix>/dist/`. After building the player, copy `web/*.js` and `web/sonolus_watch_preview.wasm` into the FastAPI project’s `dist/watch-preview/` directory. In that directory, save the resource URLs in `assets.json` using the same keys as `source` above, and add this `index.html`.

```html
<!doctype html>
<meta charset="utf-8">
<div id="chart-preview" style="width:100%;height:300px"></div>
<script type="module">
    import { mountWatchPreview } from "./index.js"

    const response = await fetch("./assets.json")
    if (!response.ok) throw new Error("Could not load chart resources")
    const source = await response.json()
    await mountWatchPreview(document.querySelector("#chart-preview"), source)
</script>
```

Run `python main.py` from the FastAPI project and open `<prefix>/dist/watch-preview/index.html`. For private buckets, serve the resource URL object from an authenticated Python route that generates fresh presigned URLs and fetch that route in place of `./assets.json`.

## Build and checks

```sh
rustup target add wasm32-unknown-unknown
npm ci
npx playwright install chromium
npm run check
npm pack
```

Run `npm run hooks` to install the local pre-push hook. It runs the same checks as GitHub Actions, which runs on pushes and pull requests.
