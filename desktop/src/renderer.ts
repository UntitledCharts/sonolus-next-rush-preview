import { mountWatchPreview, type PreviewSource, type WatchPreview } from "../../dist/index.js"
import { basicSkin } from "./skin.js"

declare const embedded: Record<"watch" | "configuration" | "rom" | "worker" | "wasm" | "modern", string>

function bytes(base64: string) {
    const raw = atob(base64)
    const data = new Uint8Array(raw.length)
    for (let i = 0; i < raw.length; i++) data[i] = raw.charCodeAt(i)
    return data
}

const modern = bytes(embedded.modern)
const wasm = URL.createObjectURL(new Blob([WebAssembly.validate(modern) ? modern : bytes(embedded.wasm)]))
const workerUrl = URL.createObjectURL(new Blob([embedded.worker], { type: "text/javascript" }))
const engine = { watch: bytes(embedded.watch), configuration: bytes(embedded.configuration), rom: bytes(embedded.rom) }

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
    ? "Next Rush 엔진과 기본 스킨이 포함되어 있습니다. 음악과 리플레이는 선택 사항입니다."
    : "Next Rush and a basic skin are included. Music and replay files are optional."
document.querySelector("summary")!.textContent = ko ? "추가 리소스 및 다른 엔진" : "Additional resources and custom engine"
document.querySelector("[type=submit]")!.textContent = ko ? "프리뷰 열기" : "Open preview"
document.querySelector("[type=reset]")!.textContent = ko ? "초기화" : "Reset"
edit.textContent = ko ? "파일 변경" : "Change files"
back.textContent = ko ? "돌아가기" : "Back"

function field(key: string, title?: string) {
    const label = document.createElement("label")
    const input = document.createElement("input")
    input.type = "file"
    input.name = key
    input.required = key === "LevelData"
    label.append(title ?? key, input)
    document.querySelector(title ? "#files" : "#extras")!.append(label)
    return () => input.files?.[0]
}

const level = field("LevelData", ko ? "차트 (.nsld, JSON)" : "Chart (.nsld, JSON)")
const bgm = field("LevelBgm", ko ? "음악" : "Music")
const replay = field("ReplayData", ko ? "리플레이 (.scp, 데이터)" : "Replay (.scp or data)")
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
    if (!file) throw new Error(ko ? name + " 파일을 선택하세요." : "Select " + name + ".")
    return file
}

async function source(): Promise<PreviewSource> {
    const custom = watch() || engineConfig() || rom()
    return {
        level: requireFile(level(), "LevelData"),
        wasm,
        bgm: bgm(),
        watch: custom ? requireFile(watch(), "EngineWatchData") : engine.watch,
        configuration: custom ? requireFile(engineConfig(), "EngineConfiguration") : engine.configuration,
        rom: custom ? rom() : engine.rom,
        replay: replay() || configuration() ? {
            data: requireFile(replay(), "ReplayData"), configuration: configuration(),
        } : undefined,
        background: image() || backgroundData() || backgroundConfig() ? {
            image: requireFile(image(), "BackgroundImage"), data: backgroundData(), configuration: backgroundConfig(),
        } : undefined,
        mv: video() ? { video: video()! } : undefined,
        skin: skinData() || skinTexture() ? {
            data: requireFile(skinData(), "SkinData"), texture: requireFile(skinTexture(), "SkinTexture"),
        } : await basicSkin(),
        particle: particleData() || particleTexture() ? {
            data: requireFile(particleData(), "ParticleData"), texture: requireFile(particleTexture(), "ParticleTexture"),
        } : undefined,
        effect: effectData() || effectAudio() ? {
            data: requireFile(effectData(), "EffectData"), audio: requireFile(effectAudio(), "EffectAudio"),
        } : undefined,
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
