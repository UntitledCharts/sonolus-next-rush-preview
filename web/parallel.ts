import type { Bridge } from "./assets.js"
import type { EngineFiles } from "./engine.js"

/** What the engine's runtime asks a worker that holds a share of the parallel updates to do. */
export type ShareRequest =
    | { type: "share"; op: "load"; wasm: WebAssembly.Module; files: Omit<EngineFiles, "wasm">; index: number; count: number }
    | { type: "share"; op: "frame"; time: number; seek: boolean }
    | { type: "share"; op: "merge"; shares: Uint8Array<ArrayBuffer> }
    | { type: "share"; op: "setOptions"; options: Record<string, number> }
    | { type: "share"; op: "setAspect"; aspect: number }

/** What a worker needs to run parallel updates as a thread on the runtime's shared memory. */
export interface ThreadRequest {
    type: "thread"
    module: WebAssembly.Module
    memory: WebAssembly.Memory
    // the top of its stack and its thread-local storage, both in the shared memory
    stack: number
    tls: number
    // the compiled callbacks, which go at the same place of its function table as of the runtime's
    jit: { module: WebAssembly.Module; base: number } | null
}

export type ThreadResponse = { type: "thread"; ok: true } | { type: "thread"; ok: false; error: string }

export type ShareResponse =
    | { type: "share"; ok: true; value: Uint8Array<ArrayBuffer> | null }
    | { type: "share"; ok: false; error: string }

/**
 * How a chart's parallel updates run: on the engine's worker alone, shared with workers that hold copies of
 * the chart, or on threads sharing the runtime's memory. `workers` counts the engine's own.
 */
export interface ParallelInfo {
    mode: "off" | "workers" | "threads"
    workers: number
}

const MAX_SHARES = 8
// a worker that has not read the chart by then is left out
const LOAD_TIMEOUT_MS = 120_000

/**
 * How many runtimes share the parallel updates, the engine's own included, for the `parallel` setting: a number
 * as given up to 8, or with `true`, a count that leaves the device's other work cores to run on and each
 * runtime room for the chart.
 */
export function shareCount(setting: boolean | number | undefined): number {
    if (typeof setting === "number") {
        return Number.isFinite(setting) ? Math.max(1, Math.min(MAX_SHARES, Math.floor(setting))) : 1
    }
    if (setting !== true || typeof navigator !== "object") return 1
    const device = navigator as Navigator & { deviceMemory?: number }
    // the page, its drawing and the browser keep cores busy too, so at most half go to the engine
    let count = Math.min(4, Math.floor((device.hardwareConcurrency || 1) / 2))
    // every runtime holds the whole chart, which a phone with little memory cannot spare
    const memory = device.deviceMemory
    if (typeof memory === "number") count = Math.min(count, memory < 4 ? 1 : memory < 8 ? 2 : 4)
    return Math.max(1, count)
}

/** The worker of the engine's script, for runtimes of their own. */
export function shareWorker() {
    return new Worker(new URL("./worker.js", import.meta.url), { type: "module" })
}

class Helper {
    private waiting: { resolve(value: Uint8Array<ArrayBuffer> | null): void; reject(error: Error): void }[] = []
    private failure: Error | null = null

    constructor(readonly worker: Worker, private onFail: () => void) {
        worker.addEventListener("message", (event: MessageEvent<ShareResponse>) => {
            const waiter = this.waiting.shift()
            if (!waiter) return
            if (event.data.ok) waiter.resolve(event.data.value)
            else waiter.reject(new Error(event.data.error))
        })
        worker.addEventListener("error", event => {
            event.preventDefault()
            this.fail(new Error(event.message || "A parallel worker failed"))
        })
        worker.addEventListener("messageerror", () => this.fail(new Error("A parallel worker sent an unreadable message")))
    }

    private fail(error: Error) {
        this.failure ??= error
        for (const waiter of this.waiting) waiter.reject(error)
        this.waiting = []
        this.onFail()
    }

    // workers answer in the order they were asked
    request(message: ShareRequest, transfer: Transferable[] = []) {
        return new Promise<Uint8Array<ArrayBuffer> | null>((resolve, reject) => {
            if (this.failure) {
                reject(this.failure)
                return
            }
            this.waiting.push({ resolve, reject })
            try {
                this.worker.postMessage(message, transfer)
            } catch (error) {
                this.waiting.pop()
                reject(error instanceof Error ? error : new Error(String(error)))
            }
        })
    }

    close() {
        this.worker.terminate()
        this.fail(new Error("The parallel worker was closed"))
    }
}

const concat = (parts: Uint8Array[]) => {
    const out = new Uint8Array(parts.reduce((length, part) => length + part.byteLength, 0))
    let at = 0
    for (const part of parts) {
        out.set(part, at)
        at += part.byteLength
    }
    return out
}

// the part of a share that changed the runtime's state, without the draws and sounds it sent: a runtime that
// does not put the frame together needs only that
function changes(share: Uint8Array) {
    const length = new DataView(share.buffer, share.byteOffset, share.byteLength).getUint32(0, true)
    const out = new Uint8Array(length + 8)
    out.set(share.subarray(0, length + 4))
    return out
}

/** Workers that each hold the chart and run a share of every frame's parallel updates. */
class ShareGroup {
    private broken = false

    private constructor(private helpers: Helper[]) {}

    static async start(files: EngineFiles, count: number, spawn: () => Worker): Promise<ShareGroup | null> {
        if (count < 2 || typeof Worker !== "function") return null
        const helpers: Helper[] = []
        let group: ShareGroup | null = null
        const onFail = () => {
            if (group) group.broken = true
        }
        try {
            for (let index = 1; index < count; index++) helpers.push(new Helper(spawn(), onFail))
            const { wasm, ...resources } = files
            // the workers read the chart as the engine's own runtime does, without parallel workers of their own
            const shared = { ...resources, runtime: { ...resources.runtime, parallel: false } }
            let timer: ReturnType<typeof setTimeout> | undefined
            try {
                await Promise.race([
                    Promise.all(helpers.map((helper, i) =>
                        helper.request({ type: "share", op: "load", wasm, files: shared, index: i + 1, count }))),
                    new Promise<never>((_, reject) => {
                        timer = setTimeout(() => reject(new Error("The parallel workers did not load")), LOAD_TIMEOUT_MS)
                    }),
                ])
            } finally {
                clearTimeout(timer)
            }
        } catch {
            for (const helper of helpers) helper.close()
            return null
        }
        group = new ShareGroup(helpers)
        return group
    }

    get active() {
        return !this.broken
    }

    /** Has every worker do what the engine's own runtime just did, so they stay in step. */
    mirror(message: ShareRequest) {
        for (const helper of this.helpers) helper.request(message).catch(() => {
            this.broken = true
        })
    }

    async frame(bridge: Bridge, time: number, seek: boolean) {
        const asked = this.helpers.map(helper => helper.request({ type: "share", op: "frame", time, seek }))
        let own: Uint8Array<ArrayBuffer>
        try {
            own = bridge.frameShare(time, seek)
        } catch (error) {
            await Promise.allSettled(asked)
            this.broken = true
            throw error
        }
        const answers = await Promise.allSettled(asked)
        const shares = answers.flatMap(answer => answer.status === "fulfilled" && answer.value ? [answer.value] : [])
        // a worker that failed leaves its share of this frame out, and the engine's runtime goes on alone
        if (shares.length < answers.length) this.broken = true
        let frame: Uint8Array<ArrayBuffer>
        try {
            frame = bridge.mergeShares(concat(shares), true)
        } catch (error) {
            this.broken = true
            throw error
        }
        if (!this.broken) {
            const parts = [own, ...shares].map(changes)
            this.helpers.forEach((helper, i) => {
                const others = concat(parts.filter((_, j) => j !== i + 1))
                helper.request({ type: "share", op: "merge", shares: others }, [others.buffer]).catch(() => {
                    this.broken = true
                })
            })
        }
        return frame
    }

    close() {
        this.broken = true
        for (const helper of this.helpers) helper.close()
        this.helpers = []
    }
}

// each thread's stack, as large as the runtime's own
const THREAD_STACK = 1 << 20
// a thread that has not started by then is left out
const THREAD_TIMEOUT_MS = 30_000

/** Whether parallel updates can run on threads here: in a worker, which may wait, of a cross-origin isolated page. */
export function threadsAvailable() {
    return typeof globalThis.crossOriginIsolated === "boolean" && globalThis.crossOriginIsolated
        && typeof SharedArrayBuffer === "function" && typeof Worker === "function"
        && typeof (globalThis as { WorkerGlobalScope?: unknown }).WorkerGlobalScope === "function"
}

/** Workers that run parallel updates as threads on the runtime's own memory. */
class ThreadGroup {
    readonly active = true

    private constructor(private workers: Worker[], private release: () => void) {}

    /** Starts up to `count - 1` threads for `bridge`, resolving with them once started, or null with none. */
    static async start(bridge: Bridge, module: WebAssembly.Module, count: number, spawn: () => Worker) {
        const threads = bridge.threads
        if (!threads || count < 2) return null
        const workers: Worker[] = []
        // the threads' stacks and storage, freed once the threads are stopped
        const taken: [number, number][] = []
        const release = () => {
            for (const [pointer, length] of taken.splice(0)) threads.free(pointer, length)
        }
        const started = await Promise.all(Array.from({ length: count - 1 }, async () => {
            let worker: Worker
            try {
                worker = spawn()
            } catch {
                return null
            }
            workers.push(worker)
            const stack = threads.alloc(THREAD_STACK)
            const tls = threads.alloc(threads.tlsSize + threads.tlsAlign)
            const own: [number, number][] = [[stack, THREAD_STACK], [tls, threads.tlsSize + threads.tlsAlign]]
            const aligned = Math.ceil(tls / threads.tlsAlign) * threads.tlsAlign
            const jit = bridge.jit
            const request: ThreadRequest = {
                type: "thread", module, memory: threads.memory, stack: (stack + THREAD_STACK) & ~15, tls: aligned,
                jit: jit && { module: jit.module, base: jit.base },
            }
            return new Promise<Worker | null>(resolve => {
                const timer = setTimeout(() => done(null), THREAD_TIMEOUT_MS)
                let settled = false
                const done = (value: Worker | null) => {
                    if (settled) return
                    settled = true
                    clearTimeout(timer)
                    // a thread that may still be starting could yet write to its stack, which then stays taken
                    if (value) taken.push(...own)
                    resolve(value)
                }
                worker.addEventListener("message", (event: MessageEvent<ThreadResponse>) =>
                    done(event.data.ok ? worker : null), { once: true })
                worker.addEventListener("error", event => {
                    event.preventDefault()
                    done(null)
                }, { once: true })
                worker.postMessage(request)
            })
        }))
        const running = started.filter((worker): worker is Worker => worker !== null)
        // a thread that did not start is stopped before the runtime counts on it
        for (const worker of workers) if (!running.includes(worker)) worker.terminate()
        if (!running.length) {
            release()
            return null
        }
        return new ThreadGroup(running, release)
    }

    get count() {
        return this.workers.length + 1
    }

    mirror() {
        // the threads share the runtime itself, so there is nothing to keep in step
    }

    close() {
        // the runtime's thread is not in a frame, so the threads are waiting for the next one
        for (const worker of this.workers) worker.terminate()
        this.workers = []
        this.release()
    }
}

const groups = new WeakMap<Bridge, ShareGroup | ThreadGroup>()

/**
 * Starts the workers for the `parallel` setting of `files` and has `bridge`, which has just read the chart and
 * worked out no frame yet, share its parallel updates with them. A runtime on shared memory runs them on
 * threads, and otherwise with workers that hold copies of the chart. Where neither can start, it runs them all.
 */
export async function shareParallel(bridge: Bridge, files: EngineFiles,
    spawn: () => Worker = shareWorker): Promise<ParallelInfo> {
    stopSharing(bridge)
    const off: ParallelInfo = { mode: "off", workers: 1 }
    const count = shareCount(files.runtime?.parallel)
    if (count < 2) return off
    if (bridge.threads && files.threads) {
        // the threads need the compiled callbacks before they start, at the same place as the runtime's
        if (files.runtime?.jit !== false) await bridge.compile().catch(() => false)
        const threads = await ThreadGroup.start(bridge, files.threads, count, spawn)
        if (threads) {
            bridge.setThreads(threads.count)
            groups.set(bridge, threads)
            return { mode: "threads", workers: threads.count }
        }
    }
    const group = await ShareGroup.start(files, count, spawn)
    if (!group) return off
    bridge.setParallel(0, count)
    groups.set(bridge, group)
    return { mode: "workers", workers: count }
}

/** Closes the workers `bridge` shares its parallel updates with, and has it run them all again. */
export function stopSharing(bridge: Bridge) {
    const group = groups.get(bridge)
    if (!group) return
    groups.delete(bridge)
    group.close()
    try {
        if (group instanceof ThreadGroup) bridge.setThreads(1)
        else bridge.setParallel(0, 1)
    } catch {
        // a runtime with no chart has nothing to share
    }
}

/** The frame at `time`, with the parallel updates shared out where `bridge` shares them. */
export async function frameBytes(bridge: Bridge, time: number, seek: boolean): Promise<Uint8Array<ArrayBuffer>> {
    const group = groups.get(bridge)
    // threads take part in the runtime's own frame
    if (!group || group instanceof ThreadGroup) return bridge.frameBytes(time, seek)
    if (!group.active) {
        stopSharing(bridge)
        return bridge.frameBytes(time, seek)
    }
    try {
        return await group.frame(bridge, time, seek)
    } finally {
        if (!group.active) stopSharing(bridge)
    }
}

export function setOptions(bridge: Bridge, options: Record<string, number>) {
    const metadata = bridge.setOptions(options)
    groups.get(bridge)?.mirror({ type: "share", op: "setOptions", options })
    return metadata
}

export function setAspect(bridge: Bridge, aspect: number) {
    const metadata = bridge.setAspect(aspect)
    groups.get(bridge)?.mirror({ type: "share", op: "setAspect", aspect })
    return metadata
}
