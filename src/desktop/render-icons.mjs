// Renders the desktop PNG icons from the SVG icons with Electron's own renderer, so no image tooling is needed.
// Run with `npm run desktop:icons`.
import { app, BrowserWindow } from "electron";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../..", import.meta.url));
const svg = (name) => `data:image/svg+xml;base64,${readFileSync(join(root, "assets/icons", name)).toString("base64")}`;
const icons = [
  // The app icon sits on the workspace's dark background so it reads on light and dark launchers.
  { file: "orchestra.png", source: svg("orchestra-icon.svg"), size: 512, background: "#101112" },
  { file: "tray.png", source: svg("orchestra-icon.svg"), size: 32 },
  { file: "tray@2x.png", source: svg("orchestra-icon.svg"), size: 64 },
  { file: "tray-alert.png", source: svg("orchestra-icon-alert.svg"), size: 32 },
  { file: "tray-alert@2x.png", source: svg("orchestra-icon-alert.svg"), size: 64 },
];

function render({ source, size, background }) {
  return `(async () => {
    const image = new Image();
    image.src = ${JSON.stringify(source)};
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = ${size};
    const context = canvas.getContext("2d");
    const background = ${JSON.stringify(background ?? null)};
    const inset = background ? ${size} * 0.12 : 0;
    if (background) {
      context.fillStyle = background;
      context.beginPath();
      context.roundRect(${size} * 0.04, ${size} * 0.04, ${size} * 0.92, ${size} * 0.92, ${size} * 0.2);
      context.fill();
    }
    context.drawImage(image, inset, inset, ${size} - 2 * inset, ${size} - 2 * inset);
    return canvas.toDataURL("image/png");
  })()`;
}

// Electron emits "ready" only after the entry module loads, so it must not be awaited at the top level.
void app.whenReady().then(async () => {
  const window = new BrowserWindow({ show: false });
  await window.loadURL("about:blank");
  for (const icon of icons) {
    const png = await window.webContents.executeJavaScript(render(icon));
    writeFileSync(join(root, "assets/icons/desktop", icon.file), Buffer.from(png.split(",")[1], "base64"));
    console.log(`assets/icons/desktop/${icon.file}`);
  }
  app.quit();
});
