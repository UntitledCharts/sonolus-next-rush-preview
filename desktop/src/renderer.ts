import { defaultOptionModes, mountWatchPreview, nextRushTouchTransform, readCollection, type CollectionItemType, type PreviewSource, type SonolusCollection, type WatchPreview } from "../../dist/index.js"
import { basicSkin } from "./skin.js"

declare const embedded: Record<"watch" | "configuration" | "rom" | "worker" | "wasm" | "modern", string>

function bytes(base64: string): Uint8Array<ArrayBuffer> {
    if ("fromBase64" in Uint8Array && typeof Uint8Array.fromBase64 === "function") return Uint8Array.fromBase64(base64)
    const raw = atob(base64)
    const data = new Uint8Array(raw.length)
    for (let i = 0; i < raw.length; i++) data[i] = raw.charCodeAt(i)
    return data
}

const modern = bytes(embedded.modern)
const wasm = URL.createObjectURL(new Blob([WebAssembly.validate(modern) ? modern : bytes(embedded.wasm)]))
const workerUrl = URL.createObjectURL(new Blob([embedded.worker], { type: "text/javascript" }))

function bundledFile(base64: string) {
    let data: Uint8Array | undefined
    return () => data ??= bytes(base64)
}

const engine = {
    watch: bundledFile(embedded.watch),
    configuration: bundledFile(embedded.configuration),
    rom: bundledFile(embedded.rom),
}

function createWorker() {
    try {
        return new Worker(workerUrl)
    } catch {
        return false as const
    }
}

document.documentElement.lang = navigator.language
const ko = navigator.language.startsWith("ko")
const stage = document.querySelector("main")!
const dialog = document.querySelector("section")!
const form = document.querySelector("form")!
const error = document.querySelector("[role=alert]")!
const progress = document.querySelector("progress")!
const edit = document.querySelector<HTMLButtonElement>("#edit")!
const back = document.querySelector<HTMLButtonElement>("#back")!
const filename = document.querySelector("#filename")!
let player: WatchPreview | undefined

document.querySelector("h1")!.textContent = ko ? "차트 열기" : "Open a chart"
document.querySelector("#hint")!.textContent = ko
    ? "Next Rush 엔진과 기본 스킨이 포함되어 있습니다. 음악과 리플레이는 선택 사항이며, 다른 엔진, 스킨, 배경, 파티클, 효과음은 .scp로 불러올 수 있습니다."
    : "Next Rush and a basic skin are included. Music and replay files are optional. Other engines, skins, backgrounds, particles and sound effects can come from .scp packages."
document.querySelector("summary")!.textContent = ko ? "추가 리소스 및 다른 엔진" : "Additional resources and custom engine"
document.querySelector("[type=submit]")!.textContent = ko ? "프리뷰 열기" : "Open preview"
document.querySelector("[type=reset]")!.textContent = ko ? "초기화" : "Reset"
edit.textContent = ko ? "파일 변경" : "Change files"
back.textContent = ko ? "돌아가기" : "Back"

function fileInput(key: string, title: string, parent: string) {
    const label = document.createElement("label")
    const input = document.createElement("input")
    input.type = "file"
    input.name = key
    // each file can be removed on its own, without resetting the whole form
    const clear = document.createElement("button")
    clear.type = "button"
    clear.className = "clear"
    clear.textContent = "×"
    clear.title = ko ? "선택 취소" : "Remove"
    clear.setAttribute("aria-label", (ko ? "선택 취소: " : "Remove ") + title)
    clear.hidden = true
    clear.onclick = () => {
        input.value = ""
        input.dispatchEvent(new Event("change"))
    }
    input.addEventListener("change", () => { clear.hidden = !input.files?.length })
    form.addEventListener("reset", () => { clear.hidden = true })
    const control = document.createElement("span")
    control.className = "file"
    control.append(input, clear)
    // the input is named by its title alone, not by the remove button inside the same label
    const name = document.createElement("span")
    name.id = "title-" + key
    name.textContent = title
    input.setAttribute("aria-labelledby", name.id)
    label.append(name, control)
    document.querySelector(parent)!.append(label)
    return { label, input }
}

// the individual resource files, folded under the packages since most charts need none of them
const raw = document.createElement("details")
raw.className = "raw"
const rawSummary = document.createElement("summary")
rawSummary.textContent = ko ? "개별 파일" : "Individual files"
const rawFiles = document.createElement("div")
rawFiles.id = "raw"
raw.append(rawSummary, rawFiles)
const rawCount = document.createElement("span")
rawCount.className = "count"
rawSummary.append(rawCount)
function countRaw() {
    const count = Array.from(rawFiles.querySelectorAll("input")).filter(input => input.files?.length).length
    rawCount.textContent = count ? (ko ? " · " + count + "개 선택됨" : " · " + count + " selected") : ""
}
rawFiles.addEventListener("change", countRaw)
form.addEventListener("reset", () => setTimeout(countRaw))

function field(key: string, title?: string) {
    if (!title && !raw.isConnected) document.querySelector("#extras")!.append(raw)
    const { input } = fileInput(key, title ?? key, title ? "#files" : "#raw")
    input.required = key === "LevelData"
    return () => input.files?.[0]
}

// a Sonolus collection package, with a list to choose from when it holds several items of the kind
function collectionField(key: string, title: string, type: CollectionItemType) {
    const { label, input } = fileInput(key, title, "#extras")
    const select = document.createElement("select")
    select.name = key + "Item"
    select.hidden = true
    label.append(select)
    let opened: { file: File, collection: Promise<SonolusCollection> } | undefined
    let shown = ""

    function open(file: File) {
        if (opened?.file !== file) opened = { file, collection: readCollection(file) }
        return opened.collection
    }
    input.addEventListener("change", async () => {
        select.hidden = true
        select.replaceChildren()
        const file = input.files?.[0]
        if (!file) {
            opened = undefined
            if (shown && error.textContent === shown) error.textContent = ""
            return
        }
        try {
            const items = (await open(file)).items[type]
            if (input.files?.[0] !== file) return
            if (!items.length) throw new Error(ko ? file.name + "에 " + title.replace(" (.scp)", "") + " 항목이 없습니다." : file.name + " has no " + type + ".")
            select.append(...items.map(item => new Option(item.title === item.name ? item.name : item.title + " (" + item.name + ")", item.name)))
            select.hidden = items.length < 2
            error.textContent = shown = ""
        } catch (cause) {
            error.textContent = shown = cause instanceof Error ? cause.message : String(cause)
        }
    })
    form.addEventListener("reset", () => {
        opened = undefined
        select.hidden = true
        select.replaceChildren()
    })
    return async () => {
        const file = input.files?.[0]
        if (!file) return undefined
        const collection = await open(file)
        return { collection, name: select.value || undefined }
    }
}

const level = field("LevelData", ko ? "차트 (.nsld, JSON)" : "Chart (.nsld, JSON)")
const bgm = field("LevelBgm", ko ? "음악" : "Music")
const replay = field("ReplayData", ko ? "리플레이 (.scp, 데이터)" : "Replay (.scp or data)")
const engineCollection = collectionField("EngineCollection", ko ? "엔진 (.scp)" : "Engine (.scp)", "engines")
const skinCollection = collectionField("SkinCollection", ko ? "스킨 (.scp)" : "Skin (.scp)", "skins")
const backgroundCollection = collectionField("BackgroundCollection", ko ? "배경 (.scp)" : "Background (.scp)", "backgrounds")
const particleCollection = collectionField("ParticleCollection", ko ? "파티클 (.scp)" : "Particles (.scp)", "particles")
const effectCollection = collectionField("EffectCollection", ko ? "효과음 (.scp)" : "Sound effects (.scp)", "effects")
const configuration = field("ReplayConfiguration")
const image = field("BackgroundImage")
const backgroundData = field("BackgroundData")
const backgroundConfig = field("BackgroundConfiguration")
const video = field("MusicVideo")
const skinData = field("SkinData")
const skinTexture = field("SkinTexture")
const particleData = field("ParticleData")
const particleTexture = field("ParticleTexture")
const effectData = field("EffectData")
const effectAudio = field("EffectAudio")
const watch = field("EngineWatchData")
const engineConfig = field("EngineConfiguration")
const rom = field("EngineRom")

function requireFile(file: File | undefined, name: string) {
    if (!file && rawFiles.querySelector(`[name=${name}]`)) raw.open = true
    if (!file) throw new Error(ko ? name + " 파일을 선택하세요." : "Select " + name + ".")
    return file
}

async function source(): Promise<PreviewSource> {
    const custom = watch() || engineConfig() || rom()
    const engineScp = await engineCollection()
    const skinScp = await skinCollection()
    const backgroundScp = await backgroundCollection()
    const particleScp = await particleCollection()
    const effectScp = await effectCollection()
    // files picked one by one take precedence over the packages, and each resource's own package over the engine's
    const packaged = engineScp && await engineScp.collection.engine(engineScp.name)
    return {
        level: requireFile(level(), "LevelData"),
        wasm,
        bgm: bgm(),
        watch: custom ? requireFile(watch(), "EngineWatchData") : packaged ? packaged.watch : engine.watch,
        configuration: custom ? requireFile(engineConfig(), "EngineConfiguration") : packaged ? packaged.configuration : engine.configuration,
        rom: custom ? rom() : packaged ? packaged.rom : engine.rom,
        replay: replay() || configuration() ? {
            data: requireFile(replay(), "ReplayData"), configuration: configuration(),
        } : undefined,
        background: image() || backgroundData() || backgroundConfig() ? {
            image: requireFile(image(), "BackgroundImage"), data: backgroundData(), configuration: backgroundConfig(),
        } : backgroundScp ? await backgroundScp.collection.background(backgroundScp.name) : packaged?.background,
        mv: video() ? { video: video()! } : undefined,
        skin: skinData() || skinTexture() ? {
            data: requireFile(skinData(), "SkinData"), texture: requireFile(skinTexture(), "SkinTexture"),
        } : skinScp ? await skinScp.collection.skin(skinScp.name) : packaged?.skin ?? await basicSkin(),
        particle: particleData() || particleTexture() ? {
            data: requireFile(particleData(), "ParticleData"), texture: requireFile(particleTexture(), "ParticleTexture"),
        } : particleScp ? await particleScp.collection.particle(particleScp.name) : packaged?.particle,
        effect: effectData() || effectAudio() ? {
            data: requireFile(effectData(), "EffectData"), audio: requireFile(effectAudio(), "EffectAudio"),
        } : effectScp ? await effectScp.collection.effect(effectScp.name) : packaged?.effect,
    }
}

function showPlayer() {
    dialog.hidden = true
    stage.inert = false
    edit.hidden = false
}

edit.onclick = () => {
    player?.pause()
    stage.inert = true
    dialog.hidden = back.hidden = false
    edit.hidden = true
}
back.onclick = showPlayer
form.onreset = () => { error.textContent = "" }
form.onsubmit = async event => {
    event.preventDefault()
    if (form.hidden) return
    form.hidden = true
    progress.value = 0
    progress.hidden = false
    error.textContent = ""
    try {
        const resources = await source()
        player?.dispose()
        player = undefined
        filename.textContent = ""
        back.hidden = true
        player = await mountWatchPreview(stage, resources, {
            worker: createWorker(),
            ...(resources.watch === engine.watch ? { optionModes: defaultOptionModes, touchLayout: nextRushTouchTransform } : {}),
            exportVideo: true,
            onProgress: value => { progress.value = value },
        })
        filename.textContent = level()!.name
        showPlayer()
    } catch (cause) {
        error.textContent = cause instanceof Error ? cause.message : String(cause)
    } finally {
        form.hidden = false
        progress.hidden = true
    }
}
