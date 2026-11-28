import type { WatchPreview } from "./index.js"
import type { EngineOption } from "./types.js"

function label(text: string): string {
    const prefix = "##LOCALIZE:"
    if (text.startsWith(prefix)) {
        try {
            const translations = JSON.parse(text.slice(prefix.length)) as Record<string, string>
            for (const locale of [...navigator.languages, "en"]) {
                const value = translations[locale] ?? translations[locale.split("-")[0]]
                if (typeof value === "string") return value
            }
            return Object.values(translations)[0] ?? text
        } catch {
            return text
        }
    }
    return text.startsWith("#")
        ? text.slice(1).toLowerCase().replaceAll("_", " ").replace(/^./, initial => initial.toUpperCase())
        : text
}

function field(option: EngineOption) {
    const row = document.createElement("label")
    const name = document.createElement("span")
    name.textContent = label(option.title ?? option.name)
    if (option.description) name.title = label(option.description)
    row.append(name)
    if (option.type === "select") {
        const input = document.createElement("select")
        input.append(...option.values.map((value, index) => new Option(label(value), String(index))))
        row.append(input)
        return { row, value: () => Number(input.value), update: (value: number) => { input.value = String(value) } }
    }
    const input = document.createElement("input")
    row.append(input)
    if (option.type === "toggle") {
        input.type = "checkbox"
        return { row, value: () => Number(input.checked), update: (value: number) => { input.checked = value !== 0 } }
    }
    input.type = "range"
    input.min = String(option.min)
    input.max = String(option.max)
    input.step = option.step > 0 ? String(option.step) : "any"
    const value = document.createElement("span")
    value.setAttribute("aria-hidden", "true")
    const readout = () => { value.textContent = input.value }
    input.addEventListener("input", readout)
    row.append(value)
    return { row, value: () => input.valueAsNumber, update: (value: number) => { input.value = String(value); readout() } }
}

export function createSettings(player: WatchPreview) {
    const categories = new Map(player.optionCategories.map(category => [category.name, category.title]))
    const groups = new Map<string, HTMLFieldSetElement>()
    const details = document.createElement("details")
    details.className = "settings"
    const summary = document.createElement("summary")
    summary.textContent = "Settings"
    summary.setAttribute("part", "settings-toggle")
    const form = document.createElement("form")
    form.className = "settings-panel"
    form.setAttribute("aria-label", "Engine settings")
    form.setAttribute("part", "settings-panel")
    details.append(summary, form)
    const fields = player.engineOptions.filter(option =>
        option.type === "select" || option.type === "toggle" || option.type === "slider").map(option => {
        const key = option.category ?? ""
        let group = groups.get(key)
        if (!group) {
            group = document.createElement("fieldset")
            if (key) {
                const legend = document.createElement("legend")
                legend.textContent = label(categories.get(key) ?? key)
                group.append(legend)
            }
            form.append(group)
            groups.set(key, group)
        }
        const input = field(option)
        group.append(input.row)
        return { name: option.name, ...input }
    })
    if (!fields.length) return null
    const error = document.createElement("div")
    error.setAttribute("role", "alert")
    const apply = document.createElement("button")
    apply.type = "submit"
    apply.textContent = "Apply"
    form.append(error, apply)

    const initial = new Map<string, number>()
    const refresh = () => {
        const values = player.getOptions()
        for (const input of fields) {
            input.update(values[input.name])
            initial.set(input.name, input.value())
        }
    }
    refresh()
    player.addEventListener("optionschange", refresh)
    form.addEventListener("submit", async event => {
        event.preventDefault()
        error.textContent = ""
        const changes = fields.map(input => [input.name, input.value()] as const)
            .filter(([name, value]) => value !== initial.get(name))
        apply.disabled = true
        apply.textContent = "Applying…"
        for (const group of groups.values()) group.disabled = true
        try {
            await player.setOptions(Object.fromEntries(changes))
            details.open = false
        } catch (reason) {
            error.textContent = reason instanceof Error ? reason.message : String(reason)
        } finally {
            for (const group of groups.values()) group.disabled = false
            apply.disabled = false
            apply.textContent = "Apply"
        }
    })
    return details
}
