import { app, BrowserWindow, protocol, session } from "electron"
import { readFile } from "node:fs/promises"
import { join } from "node:path"

protocol.registerSchemesAsPrivileged([{
    scheme: "preview",
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true },
}])

function openWindow() {
    const window = new BrowserWindow({
        width: 1200, height: 780, minWidth: 660, minHeight: 480,
        backgroundColor: "#0d1018", autoHideMenuBar: true,
        webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
    })
    window.webContents.setWindowOpenHandler(() => ({ action: "deny" }))
    window.webContents.on("will-navigate", event => event.preventDefault())
    void window.loadURL("preview://app/index.html")
}

app.whenReady().then(() => {
    session.defaultSession.setPermissionRequestHandler((_contents, _permission, respond) => respond(false))
    protocol.handle("preview", async request => {
        if (request.url !== "preview://app/index.html") return new Response(null, { status: 404 })
        const html = await readFile(join(app.getAppPath(), "index.html"), "utf8")
        return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8" } })
    })
    openWindow()
    app.on("activate", () => {
        if (!BrowserWindow.getAllWindows().length) openWindow()
    })
})
app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit()
})
