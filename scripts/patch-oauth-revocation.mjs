#!/usr/bin/env node
// Temporary fix for @better-auth/oauth-provider: check refresh-token ownership
// BEFORE invalidating a revoked token's family. Reviewed versions: 1.7.18
// (2026-11-17), 1.7.22 (2026-11-18, revokeRefreshToken byte-identical to
// 1.7.18), 1.7.28 (2026-12-03) and 1.7.29 (revokeRefreshToken byte-identical
// to 1.7.28; the module differs only in unique-violation handling and an
// authorization-code insert check). Keep the provider's authentication,
// decoding and same-client replay handling intact; do not replace the endpoint.
//
// Upstream 1.7.26 (better-auth#12724) fixed the destructive half: the revoked
// branch now invalidates the family only when the caller owns the token. It
// kept the ordering on purpose, so a non-owner presenting a revoked token
// still gets a 400 where an active one gets an empty 200. From 1.7.26 on this
// patch only closes that difference, and upstream's own ownership test inside
// the revoked branch becomes always-true. That PR says `next` (1.8) already
// checks ownership first; 1.8 restructures this code and is not reviewed here.
//
// Remove this patch only after the real-provider revocation DB tests pass on a
// reviewed upstream fix. Unexpected versions/content must fail install/build.
import { createHash } from "node:crypto"
import { readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

// Each reviewed version pins its authorize module before and after the patch.
// Add a version only after diffing revokeRefreshToken against a reviewed one
// and running the real-provider revocation DB tests on it.
const reviewed = {
  "1.7.18": {
    original: "5f53ca87139e9a65355ed9798223c44bdd2e5fd3db3585e156f6aa2e87c599fd",
    patched: "f0446c2d492ef64370278b56303febd02263461553247c1b690e306612667936",
  },
  "1.7.22": {
    original: "b624c268c0ae186a2669e6df0d858bf3813355941c907f4db1192e0008bc9dfa",
    patched: "91efc21d407bfd0e8c3874e22c39314eae2bd770525984ea44a4fdda16f704a9",
  },
  "1.7.28": {
    original: "28194b8b3e29487672211732927e30dc1721d2ad11686d3a500e69597a86354b",
    patched: "4e4984db4e7b289202926d3076ac76b00a18f33615e139c454794e23ff0281d0",
  },
  "1.7.29": {
    original: "72e91d335249544d9aa6d01b5b5fefd57dde5157188d471d69901c42be118d38",
    patched: "ec008b49cebc591b179abee9f7981da5d76a37c339a828ff701a80493ed97bfa",
  },
}
const digest = source => createHash("sha256").update(source).digest("hex")
const failure = () => new Error("OAuth revocation patch no longer matches the installed provider. Review the dependency and run the revocation DB tests before updating this patch.")

export function patchOAuthRevocation(packageDirectory) {
  const metadata = JSON.parse(readFileSync(join(packageDirectory, "package.json"), "utf8"))
  if (metadata.name !== "@better-auth/oauth-provider" || !Object.hasOwn(reviewed, metadata.version)) throw failure()
  const { original: originalDigest, patched: patchedDigest } = reviewed[metadata.version]
  const dist = join(packageDirectory, "dist")
  const candidates = readdirSync(dist).filter(name => /^authorize-.*\.mjs$/.test(name))
  if (candidates.length !== 1) throw failure()
  const target = join(dist, candidates[0])
  const source = readFileSync(target, "utf8")
  const currentDigest = digest(source)
  if (currentDigest === patchedDigest) return "already patched"
  if (currentDigest !== originalDigest) throw failure()

  const start = source.indexOf("async function revokeRefreshToken(")
  const end = source.indexOf("\n/**", start)
  const original = source.slice(start, end)
  const guard = "\tif (!refreshToken.clientId || refreshToken.clientId !== clientId) return null;\n"
  const patched = original.replace(guard, "").replace("\tif (refreshToken.revoked) {", `${guard}\tif (refreshToken.revoked) {`)
  const result = source.slice(0, start) + patched + source.slice(end)
  if (digest(result) !== patchedDigest) throw failure()
  writeFileSync(target, result)
  return "patched"
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // Resolve from MCP, not from the app root: npm may nest its provider copy.
  const require = createRequire(import.meta.url)
  const mcpRequire = createRequire(require.resolve("@better-auth/mcp"))
  const providerDirectory = dirname(dirname(mcpRequire.resolve("@better-auth/oauth-provider")))
  console.log(`[oauth-revocation] ${patchOAuthRevocation(providerDirectory)}`)
}
