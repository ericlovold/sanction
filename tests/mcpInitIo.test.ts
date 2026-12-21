import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { replaceFile } from "@/lib/mcpInitIo"

// The one piece of init's real IO that can destroy something: the write to
// Claude Code's settings file. It runs against a real directory.
describe("replaceFile", () => {
  let dir = ""
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "sanction-init-")) })
  afterEach(async () => { await rm(dir, { recursive: true, force: true }) })
  const temp = (target: string) => `${target}.sanction-${process.pid}.tmp`

  it("replaces the text, keeps the mode and leaves nothing else behind", async () => {
    const path = join(dir, "settings.json")
    await writeFile(path, "old")
    await chmod(path, 0o600)
    await replaceFile(path, "new")
    expect(await readFile(path, "utf8")).toBe("new")
    expect((await stat(path)).mode & 0o7777).toBe(0o600)
    expect(await readdir(dir)).toEqual(["settings.json"])
  })

  it("creates the file and its folder when there is none", async () => {
    const path = join(dir, "config", "settings.json")
    await replaceFile(path, "{}")
    expect(await readFile(path, "utf8")).toBe("{}")
  })

  it("writes through a symlink and leaves the link in place", async () => {
    await mkdir(join(dir, "dotfiles"))
    const real = join(dir, "dotfiles", "claude-settings.json")
    const link = join(dir, "settings.json")
    await writeFile(real, "old")
    await symlink(real, link)
    await replaceFile(link, "new")
    expect((await lstat(link)).isSymbolicLink()).toBe(true)
    expect(await readFile(real, "utf8")).toBe("new")
    expect(await readdir(dir)).toEqual(["dotfiles", "settings.json"])

    // A link whose file does not exist yet: the file is made where the link points.
    const later = join(dir, "dotfiles", "later.json")
    const dangling = join(dir, "later.json")
    await symlink(join("dotfiles", "later.json"), dangling)
    await replaceFile(dangling, "made")
    expect((await lstat(dangling)).isSymbolicLink()).toBe(true)
    expect(await readFile(later, "utf8")).toBe("made")
  })

  it("leaves the old text whole when the new text cannot be written", async () => {
    const path = join(dir, "settings.json")
    await writeFile(path, "old")
    // The sibling it would write to already exists, so the write cannot start.
    await writeFile(temp(path), "someone else's")
    await expect(replaceFile(path, "new")).rejects.toMatchObject({ code: "EEXIST" })
    expect(await readFile(path, "utf8")).toBe("old")
    // A file it did not make is not removed.
    expect(await readFile(temp(path), "utf8")).toBe("someone else's")
  })

  it("removes its own sibling when the final swap fails", async () => {
    // A folder where the file should be: the text is written, the rename is refused.
    const path = join(dir, "settings.json")
    await mkdir(path)
    await writeFile(join(path, "inside"), "kept")
    await expect(replaceFile(path, "new")).rejects.toThrow()
    expect(await readdir(dir)).toEqual(["settings.json"])
    expect(await readFile(join(path, "inside"), "utf8")).toBe("kept")
  })
})
