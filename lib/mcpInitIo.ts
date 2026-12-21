import { spawn } from "node:child_process"
import { mkdir, open as openFile, readFile as readFileText, readlink, realpath, rename, rm, stat } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, resolve as resolvePath } from "node:path"
import { createInterface } from "node:readline"
import type { InitIo, RunResult } from "./mcpInit"

const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT"

/**
 * Replace a file's text so that a failed write leaves the old text whole.
 *
 * The new text goes to a sibling file, which is renamed over the target only
 * once it is complete and on disk. A symlink (a settings file kept in a
 * dotfiles repository) is resolved first, so the link survives and the file it
 * points at is the one replaced. The file's mode is kept.
 */
export async function replaceFile(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  let target = path
  let mode: number | undefined
  try {
    target = await realpath(path)
    mode = (await stat(target)).mode & 0o7777
  } catch (error) {
    if (!missing(error)) throw error
    // No file yet. A link that points at nothing still names where it goes.
    const link = await readlink(path).catch(() => null)
    if (link !== null) target = resolvePath(dirname(path), link)
  }
  const temp = `${target}.sanction-${process.pid}.tmp`
  // "wx": never write through, or later delete, a file this call did not make.
  const handle = await openFile(temp, "wx", mode ?? 0o666)
  try {
    try {
      await handle.writeFile(text)
      if (mode !== undefined) await handle.chmod(mode)
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(temp, target)
  } catch (error) {
    await rm(temp, { force: true }).catch(() => { /* the write's own error is the one to report */ })
    throw error
  }
}

/** The real terminal, browser and network behind `runInit`. */
export function nodeIo(): InitIo {
  const run = (command: string, args: string[], input?: string) => new Promise<RunResult>((resolve) => {
    // Arguments are fixed strings from mcpInit; on Windows `claude` is a .cmd
    // shim, which only resolves through the shell.
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"], shell: process.platform === "win32" })
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", (chunk) => { stdout += chunk })
    child.stderr.on("data", (chunk) => { stderr += chunk })
    child.on("error", (error) => resolve({ code: 127, stdout, stderr: stderr || String(error) }))
    child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }))
    child.stdin.on("error", () => { /* the child closed stdin first; its exit code tells the story */ })
    child.stdin.end(input ?? "")
  })

  const ask = (question: string) => new Promise<string>((resolve) => {
    const lines = createInterface({ input: process.stdin, output: process.stdout })
    lines.question(question, (answer) => { lines.close(); resolve(answer) })
  })

  // Raw mode so nothing typed or pasted is echoed. Ctrl-C still stops the run.
  const askSecret = (question: string) => new Promise<string>((resolve) => {
    const input = process.stdin
    process.stdout.write(question)
    input.setRawMode(true)
    input.resume()
    let value = ""
    const done = (result: string) => {
      input.setRawMode(false)
      input.pause()
      input.off("data", onData)
      process.stdout.write("\n")
      resolve(result)
    }
    const onData = (chunk: Buffer) => {
      for (const char of chunk.toString("utf8")) {
        if (char === "\u0003") { done(""); process.exit(130) }
        if (char === "\r" || char === "\n") return done(value)
        if (char === "\u007f" || char === "\b") value = value.slice(0, -1)
        else if (char >= " ") value += char
      }
    }
    input.on("data", onData)
  })

  const open = async (url: string) => {
    const [command, args] = process.platform === "darwin" ? ["open", [url]]
      : process.platform === "win32" ? ["cmd", ["/c", "start", "", url]]
      : ["xdg-open", [url]]
    return new Promise<boolean>((resolve) => {
      const child = spawn(command, args, { stdio: "ignore" })
      child.on("error", () => resolve(false))
      child.on("close", (code) => resolve(code === 0))
    })
  }

  const check = async (url: string, key: string) => {
    try {
      const response = await fetch(url, { headers: { "x-api-key": key }, redirect: "error", signal: AbortSignal.timeout(8000) })
      return response.status
    } catch {
      return 0
    }
  }

  const post = async (url: string, headers: Record<string, string>, body: string) => {
    try {
      const response = await fetch(url, { method: "POST", headers, body, redirect: "error", signal: AbortSignal.timeout(15000) })
      return { status: response.status, body: (await response.text()).slice(0, 4000) }
    } catch {
      return { status: 0, body: "" }
    }
  }

  const readFile = async (path: string) => {
    try {
      return await readFileText(path, "utf8")
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
      throw error
    }
  }

  return {
    run, ask, askSecret, open, check, post, readFile, writeFile: replaceFile,
    print: (line) => process.stdout.write(line + "\n"),
    env: process.env,
    nodeVersion: process.version,
    interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    platform: process.platform,
    home: homedir(),
  }
}
