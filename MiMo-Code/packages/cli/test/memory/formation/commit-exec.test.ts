import { describe, expect, test } from "bun:test"
import * as fs from "node:fs"
import * as fsp from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"
import { normalizeCandidate, type BodyContext, type Candidate } from "../../../src/memory/formation/candidate"
import { commitCandidate, type CommitDeps, type CommitIO } from "../../../src/memory/formation/commit-exec"
import { deriveCommitId } from "../../../src/memory/formation/commit"
import { decisionDir, writeDecision, type DecisionEntry } from "../../../src/memory/formation/decision-log"
import type { EvidenceResolver } from "../../../src/memory/formation/evidence"
import { ledgerDir, buildEntry, writeEntry } from "../../../src/memory/formation/store"
import { validateCandidate } from "../../../src/memory/formation/validate"
import { parseMemoryDocument } from "../../../src/memory/record-parse"

const SES = "ses_abc123"
const PROJ = "proj1"
const QUOTE = "the team prefers pnpm"
const MESSAGES: Record<string, string> = {
  msg_1: "FYI the team prefers pnpm for every repo",
  msg_2: "let us talk about lunch plans tomorrow",
}

const MEM = [
  "## Rules",
  "",
  "- always use tabs <!--m id=aaaa1111 at=2026-11-01T00:00:00Z src=i-->",
  "",
  "## Architecture decisions",
  "",
  "- the build uses bun <!--m id=bbbb2222 at=2026-11-01T00:00:00Z src=i-->",
  "",
  "## Discovered durable knowledge",
  "",
  "- the repo is a monorepo <!--m id=cccc3333 at=2026-11-01T00:00:00Z src=i-->",
  "",
].join("\n")

const resolver = (over: Partial<EvidenceResolver> = {}): EvidenceResolver => ({
  exists: (e) => (e.type === "user_message" ? e.message_id in MESSAGES : e.type === "system_event"),
  quoteMatches: (e, q) => (MESSAGES[e.message_id] ?? "").includes(q),
  ...over,
})

function userCand(content: string, msg = "msg_1", quote = content, attribution = "user"): Candidate {
  const ctx: BodyContext = { projectID: PROJ, sessionID: SES, channel: "user_message", proposedBy: "user", now: () => 1_700_000_000_000 }
  const n = normalizeCandidate(
    { content, kind: "fact", attribution, evidence: [{ type: "user_message", session_id: SES, message_id: msg, quote }] },
    ctx,
  )
  if (!n.ok) throw new Error("normalize failed: " + n.reasons.join(","))
  return n.candidate
}

function dreamCand(content: string): Candidate {
  const ctx: BodyContext = {
    projectID: PROJ, sessionID: SES, channel: "dream_snapshot", proposedBy: "dream", now: () => 1_700_000_000_000,
    bodyEvidence: [{ type: "system_event", name: "dream_run", ref: SES }],
  }
  const n = normalizeCandidate({ content }, ctx)
  if (!n.ok) throw new Error("normalize failed: " + n.reasons.join(","))
  return n.candidate
}

const nodeIO = (): CommitIO => ({
  readText: async (file) => {
    try {
      return await fsp.readFile(file, "utf8")
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "ENOENT" ? "" : undefined
    }
  },
  writeText: async (file, content) => {
    await fsp.mkdir(path.dirname(file), { recursive: true })
    await fsp.writeFile(file, content, "utf8")
  },
})

async function setup(over: { mem?: string; tomb?: string; resolver?: EvidenceResolver; io?: CommitIO; flags?: CommitDeps["flags"]; config?: CommitDeps["config"]; projectID?: string } = {}) {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "commit-"))
  const projDir = path.join(data, "memory", "projects", PROJ)
  fs.mkdirSync(projDir, { recursive: true })
  const memFile = path.join(projDir, "MEMORY.md")
  fs.writeFileSync(memFile, over.mem ?? MEM)
  if (over.tomb !== undefined) fs.writeFileSync(path.join(projDir, "retracted.md"), over.tomb)
  const res = over.resolver ?? resolver()
  const deps: CommitDeps = {
    io: over.io ?? nodeIO(),
    dataRoot: data,
    projectID: over.projectID ?? PROJ,
    sessionID: SES,
    resolver: res,
    readTaskState: () => [],
    config: over.config,
    flags: over.flags ?? { formation: true, commit: true },
    now: () => new Date("2026-12-01T07:15:18.456Z"),
  }
  const base = path.join(data, "formation")
  const put = async (c: Candidate) => {
    const v = validateCandidate(c, { resolver: res, memoryRecords: [], retractedRecords: [], taskStateTexts: [], knownCandidateIds: new Set() })
    if (v.verdict !== "accept") throw new Error("fixture candidate rejected: " + v.reasons.join(","))
    expect(await writeEntry(base, buildEntry(c, v))).toBe("written")
  }
  const mem = () => fs.readFileSync(memFile, "utf8")
  const decisions = () => {
    const d = decisionDir(base, PROJ)!
    return fs.existsSync(d) ? fs.readdirSync(d).filter((n) => n.endsWith(".json")) : []
  }
  return { data, base, memFile, deps, put, mem, decisions }
}

describe("commit-exec: gates before any IO", () => {
  test("flag off (either flag) -> refused, nothing read or written", async () => {
    for (const flags of [{ formation: true, commit: false }, { formation: false, commit: true }, { formation: false, commit: false }]) {
      const s = await setup({ flags })
      const c = userCand(QUOTE)
      await s.put(c)
      const r = await commitCandidate(s.deps, c.candidate_id)
      expect(r).toMatchObject({ status: "refused", code: "flag_off", log: "skipped" })
      expect(s.mem()).toBe(MEM)
      expect(s.decisions()).toEqual([])
    }
  })
  test("memory.disable_write=true -> refused before reading anything", async () => {
    let reads = 0
    const io = { ...nodeIO(), readText: async () => { reads++; return "" } }
    const s = await setup({ config: { memory: { disable_write: true } }, io })
    const r = await commitCandidate(s.deps, "cand_" + "0".repeat(32))
    expect(r).toMatchObject({ status: "refused", code: "write_disabled" })
    expect(reads).toBe(0)
  })
  test("bad candidate id, global / malformed / traversal project ids -> refused", async () => {
    const s = await setup()
    expect((await commitCandidate(s.deps, "nope")).code).toBe("bad_input")
    for (const projectID of ["global", "../x", "a/b", "", "p q"]) {
      const r = await commitCandidate({ ...s.deps, projectID }, "cand_" + "0".repeat(32))
      expect(r.status).toBe("refused")
      expect(r.code).toBe("layout")
    }
  })
})

describe("commit-exec: real insertion path (synthetic T1 candidate)", () => {
  test("exact user quote -> committed once, append-only, Body metadata, audit log without any text", async () => {
    const s = await setup()
    const c = userCand(QUOTE)
    await s.put(c)
    const r = await commitCandidate(s.deps, c.candidate_id)
    expect(r).toMatchObject({ status: "committed", code: "user_statement", recordId: deriveCommitId(c.candidate_id), log: "written" })
    const after = s.mem()
    expect(after.startsWith("## Rules")).toBe(true)
    expect(after.replace(/- the team prefers pnpm [^\n]*\n/, "")).toBe(MEM)
    expect(parseMemoryDocument(after).segments.filter((x) => x.kind === "record").length).toBe(4)
    expect(after).toContain("at=2026-12-01T07:15:18Z")
    expect(after).toContain("src=u")
    expect(after).toContain(`cand=${c.candidate_id.slice(5, 13)}`)
    const files = s.decisions()
    expect(files).toEqual([`dec_${c.candidate_id.slice(5)}.json`])
    const log = fs.readFileSync(path.join(decisionDir(s.base, PROJ)!, files[0]!), "utf8")
    expect(JSON.parse(log)).toMatchObject({ candidate_id: c.candidate_id, status: "committed", record_id: r.recordId })
    expect(log).not.toContain(QUOTE)
    expect(log).not.toContain("pnpm")
  })
  test("replay is idempotent: converged, MEMORY.md byte-identical, log not rewritten", async () => {
    const s = await setup()
    const c = userCand(QUOTE)
    await s.put(c)
    expect((await commitCandidate(s.deps, c.candidate_id)).status).toBe("committed")
    const once = s.mem()
    for (let i = 0; i < 3; i++) {
      const r = await commitCandidate(s.deps, c.candidate_id)
      expect(r).toMatchObject({ status: "converged", code: "derived_id", log: "exists" })
      expect(s.mem()).toBe(once)
    }
    expect(s.decisions().length).toBe(1)
  })
  test("reworded relevant candidate is committed as model_inference (never user_statement)", async () => {
    const s = await setup()
    const c = userCand("the team prefers pnpm", "msg_1", "FYI the team prefers pnpm for every repo")
    await s.put(c)
    const r = await commitCandidate(s.deps, c.candidate_id)
    expect(r).toMatchObject({ status: "committed", code: "model_inference" })
    expect(s.mem()).toContain("src=i")
  })
  test("the committed src is only ever user_statement or model_inference", async () => {
    for (const attribution of ["user", "inferred"]) {
      const s = await setup()
      const c = userCand(QUOTE, "msg_1", QUOTE, attribution)
      await s.put(c)
      const r = await commitCandidate(s.deps, c.candidate_id)
      expect(["user_statement", "model_inference"]).toContain(r.code)
    }
  })
})

describe("commit-exec: Phase 1 candidates converge, they are not inserted twice", () => {
  test("a dream candidate whose record is already in MEMORY.md -> converged, byte-identical, no evidence needed", async () => {
    const s = await setup()
    const c = dreamCand("the build uses bun")
    await s.put(c)
    const r = await commitCandidate(s.deps, c.candidate_id)
    expect(r).toMatchObject({ status: "converged", code: "same_content" })
    expect(s.mem()).toBe(MEM)
  })
  test("the same dream candidate with NO matching record is not insertable (system_event is not insertion evidence)", async () => {
    const s = await setup()
    const c = dreamCand("a brand new fact nobody wrote")
    await s.put(c)
    const r = await commitCandidate(s.deps, c.candidate_id)
    expect(r).toMatchObject({ status: "refused", code: "evidence_binding_unsupported" })
    expect(s.mem()).toBe(MEM)
    expect(s.decisions()).toEqual([])
  })
})

describe("commit-exec: the ledger is a hint, never an authority", () => {
  test("a tampered ledger file is dropped on re-validation -> candidate_unavailable, nothing written", async () => {
    const s = await setup()
    const c = userCand(QUOTE)
    await s.put(c)
    const file = path.join(ledgerDir(s.base, PROJ)!, `${c.candidate_id}.json`)
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(QUOTE, "the team prefers yarn"))
    const r = await commitCandidate(s.deps, c.candidate_id)
    expect(r).toMatchObject({ status: "refused", code: "candidate_unavailable" })
    expect(Object.keys(r.dropped ?? {}).length).toBeGreaterThan(0)
    expect(s.mem()).toBe(MEM)
  })
  test("a forged, self-consistent entry whose real quote is unrelated is refused (evidence_unrelated)", async () => {
    const s = await setup()
    const c = userCand("the deploy runs nightly at three", "msg_2", "lunch plans tomorrow")
    await s.put(c)
    const r = await commitCandidate(s.deps, c.candidate_id)
    expect(r).toMatchObject({ status: "refused", code: "evidence_unrelated" })
    expect(s.mem()).toBe(MEM)
  })
  test("evidence deleted (or quote no longer matching) after the ledger write -> not committed", async () => {
    const s = await setup()
    const c = userCand(QUOTE)
    await s.put(c)
    for (const res of [resolver({ exists: () => false }), resolver({ quoteMatches: () => false }), resolver({ exists: () => { throw new Error("boom") } })]) {
      const r = await commitCandidate({ ...s.deps, resolver: res }, c.candidate_id)
      expect(r.status).toBe("refused")
      expect(s.mem()).toBe(MEM)
    }
  })
  test("a missing candidate id -> candidate_unavailable", async () => {
    const s = await setup()
    expect(await commitCandidate(s.deps, "cand_" + "1".repeat(32))).toMatchObject({ status: "refused", code: "candidate_unavailable" })
  })
})

describe("commit-exec: retracted history", () => {
  test("near-identical retracted text is never resurrected", async () => {
    const tomb = "## Retracted records\n\n- the team prefers pnpm <!--m id=dddd4444 at=2026-11-01T00:00:00Z src=i ret=2026-11-02T00:00:00Z why=incorrect-->\n"
    const s = await setup({ tomb })
    const c = userCand(QUOTE)
    // ledger fixture is written without the tombstone in view, exactly as a candidate captured before the retraction would be
    const v = validateCandidate(c, { resolver: resolver(), memoryRecords: [], retractedRecords: [], taskStateTexts: [], knownCandidateIds: new Set() })
    await writeEntry(s.base, buildEntry(c, v))
    const r = await commitCandidate(s.deps, c.candidate_id)
    expect(r.status).toBe("refused")
    expect(s.mem()).toBe(MEM)
    expect(s.decisions()).toEqual([])
  })
  test("an unreadable retracted.md is a refusal, never treated as empty", async () => {
    const base = nodeIO()
    const s = await setup({ io: { ...base, readText: async (f) => (f.endsWith("retracted.md") ? undefined : base.readText(f)) } })
    const c = userCand(QUOTE)
    await s.put(c)
    expect(await commitCandidate(s.deps, c.candidate_id)).toMatchObject({ status: "refused", code: "tombstone_unreadable" })
    expect(s.mem()).toBe(MEM)
  })
})

describe("commit-exec: concurrency and partial-failure semantics (controlled, single-process injection)", () => {
  test("CAS mismatch (MEMORY.md changed after planning) -> zero intended write", async () => {
    let memReads = 0
    const base = nodeIO()
    let written = 0
    const io: CommitIO = {
      readText: async (f) => {
        const t = await base.readText(f)
        if (f.endsWith("MEMORY.md") && ++memReads === 2) return (t ?? "") + "\n- sneaked in by another writer\n"
        return t
      },
      writeText: async (f, c) => { written++; return base.writeText(f, c) },
    }
    const s = await setup({ io })
    const c = userCand(QUOTE)
    await s.put(c)
    expect(await commitCandidate(s.deps, c.candidate_id)).toMatchObject({ status: "refused", code: "cas_mismatch" })
    expect(written).toBe(0)
    expect(s.mem()).toBe(MEM)
    expect(s.decisions()).toEqual([])
  })
  test("write failure -> failed, never reported as success, file untouched, no decision log", async () => {
    const io: CommitIO = { ...nodeIO(), writeText: async () => { throw new Error("EBUSY") } }
    const s = await setup({ io })
    const c = userCand(QUOTE)
    await s.put(c)
    expect(await commitCandidate(s.deps, c.candidate_id)).toMatchObject({ status: "failed", code: "write_error", log: "skipped" })
    expect(s.mem()).toBe(MEM)
    expect(s.decisions()).toEqual([])
  })
  test("post-write verification mismatch -> commit_unverified, NOT rolled back, recorded in the log", async () => {
    const base = nodeIO()
    const io: CommitIO = { ...base, writeText: async (f, c) => base.writeText(f, c + "\n- another writer appended\n") }
    const s = await setup({ io })
    const c = userCand(QUOTE)
    await s.put(c)
    const r = await commitCandidate(s.deps, c.candidate_id)
    expect(r).toMatchObject({ status: "commit_unverified", code: "post_write_mismatch", log: "written" })
    expect(s.mem()).toContain("another writer appended")
    const log = JSON.parse(fs.readFileSync(path.join(decisionDir(s.base, PROJ)!, s.decisions()[0]!), "utf8"))
    expect(log.status).toBe("commit_unverified")
    // replay after the unverified write converges on the derived id instead of inserting a second record
    const again = await commitCandidate({ ...s.deps, io: base }, c.candidate_id)
    expect(again.status).toBe("converged")
    expect(s.mem().match(/cand=/g)?.length).toBe(1)
  })
  test("crash between the write and the decision log: replay converges on the existing record and tops up the log", async () => {
    const s = await setup()
    const c = userCand(QUOTE)
    await s.put(c)
    expect((await commitCandidate(s.deps, c.candidate_id)).status).toBe("committed")
    fs.rmSync(path.join(decisionDir(s.base, PROJ)!, s.decisions()[0]!))
    const once = s.mem()
    expect(await commitCandidate(s.deps, c.candidate_id)).toMatchObject({ status: "converged", code: "derived_id", log: "written" })
    expect(s.mem()).toBe(once)
  })
  test("repeated sequential initiation never produces a second record", async () => {
    const s = await setup()
    const c = userCand(QUOTE)
    await s.put(c)
    const results = [await commitCandidate(s.deps, c.candidate_id), await commitCandidate(s.deps, c.candidate_id), await commitCandidate(s.deps, c.candidate_id)]
    expect(results.map((r) => r.status)).toEqual(["committed", "converged", "converged"])
    expect(s.mem().match(/cand=/g)?.length).toBe(1)
  })
})

describe("decision log: its own guards (the tool-layer deny does not cover this library)", () => {
  const entry = (over: Partial<DecisionEntry> = {}): DecisionEntry => ({
    schema_version: 1, candidate_id: "cand_" + "a".repeat(32), project_id: PROJ, evidence: [], status: "committed", code: "user_statement", at: "2026-12-01T07:15:18Z", ...over,
  })
  test("never overwrites; second write reports exists", async () => {
    const base = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "declog-")), "formation")
    expect(await writeDecision(base, entry())).toBe("written")
    expect(await writeDecision(base, entry({ status: "converged" }))).toBe("exists")
    const file = path.join(decisionDir(base, PROJ)!, `dec_${"a".repeat(32)}.json`)
    expect(JSON.parse(fs.readFileSync(file, "utf8")).status).toBe("committed")
    expect(fs.readdirSync(decisionDir(base, PROJ)!).filter((n) => n.endsWith(".tmp"))).toEqual([])
  })
  test("rejects global / malformed project ids, malformed candidate ids, bad hashes and oversize entries", async () => {
    const base = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "declog-")), "formation")
    expect(decisionDir(base, "global")).toBeUndefined()
    expect(decisionDir(base, "../x")).toBeUndefined()
    expect(await writeDecision(base, entry({ project_id: "global" }))).toBe("failed")
    expect(await writeDecision(base, entry({ project_id: "../escape" }))).toBe("failed")
    expect(await writeDecision(base, entry({ candidate_id: "cand_../../x" }))).toBe("failed")
    expect(await writeDecision(base, entry({ record_sha256: "zz" }))).toBe("failed")
    expect(await writeDecision(base, entry({ evidence: Array.from({ length: 8 }, () => ({ type: "t".repeat(32), ref: "r".repeat(256) })), code: "x".repeat(64) }))).toBe("written")
    expect(fs.existsSync(path.join(base, "..", "escape"))).toBe(false)
  })
  test("a directory link that points outside the formation base is refused, and nothing is created on the other side", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "declog-"))
    const base = path.join(root, "formation")
    const outside = path.join(root, "outside")
    fs.mkdirSync(base, { recursive: true })
    fs.mkdirSync(outside)
    fs.symlinkSync(outside, path.join(base, "decisions"), "junction")
    expect(await writeDecision(base, entry())).toBe("failed")
    expect(fs.readdirSync(outside)).toEqual([])
  })
})

describe("boundary: no production path to commit", () => {
  const root = path.join(import.meta.dir, "../../../src")
  const walk = (d: string, out: string[] = []) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name)
      if (e.isDirectory()) walk(p, out)
      else if (p.endsWith(".ts")) out.push(p)
    }
    return out
  }
  const files = walk(root)
  // Comments may legitimately name these modules; only real code references count.
  const code = (f: string) => fs.readFileSync(f, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "")
  const own = new Set(["commit.ts", "commit-exec.ts", "commit-io.ts", "decision-log.ts"].map((f) => path.join(root, "memory", "formation", f)))

  test("no other source file imports the executor, the IO adapter or the decision log; only commit-io imports the executor's port type", () => {
    const hits = files.filter((f) => !own.has(f) && /["'][^"']*\/(commit-exec|commit-io|decision-log)["']/.test(code(f)))
    expect(hits.map((f) => path.relative(root, f))).toEqual([])
    const execImporters = files.filter((f) => /["']\.\/commit-exec["']/.test(code(f))).map((f) => path.basename(f))
    expect(execImporters).toEqual(["commit-io.ts"]) // type-only, for the port
  })
  test("the executor imports no filesystem or Effect (only the injected port and decision-log do IO)", () => {
    const exec = fs.readFileSync(path.join(root, "memory/formation/commit-exec.ts"), "utf8")
    expect(/from\s+["'](?:node:fs|fs|node:fs\/promises|effect)["']/.test(exec)).toBe(false)
    const io = fs.readFileSync(path.join(root, "memory/formation/commit-io.ts"), "utf8")
    expect(/from\s+["']node:fs/.test(io)).toBe(false)
  })
  test("the commit flag is read only in flag.ts (default off, outside the experimental umbrella)", () => {
    const readers = files.filter((f) => code(f).includes("MIMOCODE_EXPERIMENTAL_MEMORY_COMMIT")).map((f) => path.relative(root, f).split(path.sep).join("/"))
    expect(readers).toEqual(["flag/flag.ts"])
    const flagSrc = fs.readFileSync(path.join(root, "flag/flag.ts"), "utf8")
    expect(/get MIMOCODE_EXPERIMENTAL_MEMORY_COMMIT\(\) \{\s*return truthy\("MIMOCODE_EXPERIMENTAL_MEMORY_COMMIT"\)/.test(flagSrc)).toBe(true)
  })
  test("no model-facing tool, agent or prompt references the commit primitive", () => {
    const hits = files.filter((f) => /formation\/commit|planCommit|commitCandidate/.test(code(f)) && !own.has(f))
    expect(hits.map((f) => path.relative(root, f))).toEqual([])
  })
})
