import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"

vi.mock("@/components/docs-header", () => ({ DocsHeader: () => null }))

import CompatibilityPage from "../app/compatibility/page"

describe("public /compatibility host copy", () => {
  it("keeps unverified MCP hosts listed and marks them in testing", () => {
    const html = renderToStaticMarkup(createElement(CompatibilityPage))
    expect(html).toContain("Cursor")
    expect(html).toContain("Codex")
    expect(html).toContain("Claude Desktop")
    expect(html).toContain("Claude Code")
    expect(html).toContain("Windsurf")
    expect(html).toMatch(/Claude(&#x27;|')s full approval loop is verified/)
    expect(html).toContain("are in testing")
    expect(html).not.toMatch(/Windsurf[\s\S]{0,80}paste/)
  })
})
