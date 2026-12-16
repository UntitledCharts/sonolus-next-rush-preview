import { execFileSync } from "node:child_process"
import { copyFileSync, mkdirSync } from "node:fs"
import { fileURLToPath } from "node:url"

const nightly = "+nightly-2026-12-09"
const name = "sonolus_next_rush_preview"
const optimizer = fileURLToPath(import.meta.resolve("binaryen/bin/wasm-opt"))

function run(command: string, ...args: string[]) {
    execFileSync(command, args, { stdio: "inherit" })
}

function browser(variant: string) {
    const threads = variant.includes("threads")
    const large = variant === "memory64"
    const target = large ? "wasm64-unknown-unknown" : "wasm32-unknown-unknown"
    const directory = large ? "target/large" : variant ? `target/${variant}` : "target"
    const features = threads ? ["+atomics", "+bulk-memory", "+mutable-globals"] : []
    if (large || variant.includes("modern")) features.push("+simd128", "+tail-call")
    const flags = features.length ? ["-C", "target-feature=" + features.join(",")] : []
    if (large) flags.push("-Zcrate-attr=feature(simd_wasm64)")
    if (threads) {
        for (const arg of ["--shared-memory", "--import-memory", "--max-memory=2147483648",
            "--export=__wasm_init_tls", "--export=__tls_size", "--export=__tls_align", "--export=__stack_pointer"]) {
            flags.push("-C", "link-arg=" + arg)
        }
    }
    const rebuild = threads || large
    run("cargo", ...(rebuild ? [nightly] : []), "build", "--lib", "--locked", "--release", "--target", target,
        "--target-dir", directory, ...(rebuild ? ["-Z", "build-std=std,panic_abort"] : []),
        ...(flags.length ? ["--config", `target.${target}.rustflags=${JSON.stringify(flags)}`] : []))
    run(process.execPath, optimizer, "-O4", `${directory}/${target}/release/${name}.wasm`, "-o",
        `dist/${name}${variant ? "." + variant : ""}.wasm`)
}

mkdirSync("dist", { recursive: true })
const mode = process.argv[2] ?? "all"
if (mode === "all" || mode === "wasm") {
    browser("")
    browser("modern")
}
if (mode === "all" || mode === "threads") {
    browser("threads")
    browser("modern.threads")
}
if (mode === "all" || mode === "memory64") browser("memory64")
if (mode === "all" || mode === "wasi") {
    run("cargo", "build", "--locked", "--release", "--features", "cli", "--bin", "preview-frame", "--target", "wasm32-wasip3")
    copyFileSync("target/wasm32-wasip3/release/preview-frame.wasm", "dist/preview-frame.wasip3.wasm")
}
