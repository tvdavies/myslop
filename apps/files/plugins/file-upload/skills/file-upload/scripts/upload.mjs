import { open, readFile } from "node:fs/promises";
import { basename } from "node:path";
import { homedir } from "node:os";

const [path, visibility, existing] = process.argv.slice(2);
if (!path || (visibility && !["public", "protected", "private"].includes(visibility))) {
  throw Error("Usage: node upload.mjs FILE [visibility] [existing URL]");
}
const url = new URL(existing || "https://files.myslop.app/" + encodeURIComponent(basename(path)));
if (url.origin !== "https://files.myslop.app" || (existing && !/^\/[0-9a-f]{10}\/[^/]+$/.test(url.pathname))) {
  throw Error("Expected an existing Files upload URL");
}
url.search = "";
if (visibility) url.searchParams.set("visibility", visibility);
const config = process.env.XDG_CONFIG_HOME || homedir() + "/.config";
const token = process.env.MYSLOP_FILES_TOKEN || process.env.MYSLOP_APPS_TOKEN ||
  (await readFile(config + "/myslop-apps/token", "utf8")
    .catch(() => readFile(config + "/myslop-files/token", "utf8"))).trim();
const headers = { Authorization: "Bearer " + token, "Content-Type": "application/octet-stream" };
async function send(action, body, number) {
  const target = new URL(url);
  if (action) target.searchParams.set("multipart", action);
  if (number) target.searchParams.set("part", number);
  const response = await fetch(target, { method: action ? "POST" : "PUT", headers, body, redirect: "error" });
  const result = await response.text();
  if (!response.ok) throw Error(response.status + " " + result);
  return result.trim();
}

const file = await open(path);
try {
  const { size } = await file.stat();
  if (size > 5 * 1024 ** 3) throw Error("Maximum file size is 5 GiB");
  const chunk = 64 * 1024 ** 2;
  if (size <= chunk) {
    console.log(await send(null, await file.readFile()));
  } else {
    headers["X-Upload-Session"] = await send("start");
    try {
      const parts = [];
      for (let offset = 0; offset < size; offset += chunk) {
        const buffer = Buffer.alloc(Math.min(chunk, size - offset));
        let filled = 0;
        while (filled < buffer.length) {
          const { bytesRead } = await file.read(buffer, filled, buffer.length - filled);
          if (!bytesRead) throw Error("File truncated during upload");
          filled += bytesRead;
        }
        parts.push(JSON.parse(await send("part", buffer, parts.length + 1)));
      }
      console.log(await send("complete", Buffer.from(JSON.stringify(parts))));
    } catch (error) {
      await send("abort").catch(() => {});
      throw error;
    }
  }
} finally {
  await file.close();
}
