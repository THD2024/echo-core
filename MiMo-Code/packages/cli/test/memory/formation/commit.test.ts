import { describe, expect, test } from "bun:test"
import * as fs from "node:fs"
import * as path from "node:path"
import { normalizeCandidate, type BodyContext, type Candidate } from "../../../src/memory/formation/candidate"
import {
  MIN_SUBSTRING_CHARS,
  NEGATION_COPY,
  SECTION_BY_KIND,
  candShort,
  deriveCommitId,
  exactQuote,
  mapSource,
  negationParity,
  planCommit,
  relevanceGate,
  type BudgetMeasure,
  type PlanInput,
} from "../../../src/memory/formation/commit"
import { parseMemoryDocument } from "../../../src/memory/record-parse"
import { readRecordMeta } from "../../../src/memory/record-meta"

const SES = "ses_abc123"
const PROJ = "proj1"
const NOW = "2026-12-01T07:15:18Z"
const bctx = (): BodyContext => ({
  projectID: PROJ, sessionID: SES, channel: "user_message", proposedBy: "user", now: () => 1_700_000_000_000,
})

function cand(content: string, over: { kind?: string; attribution?: string; quote?: string } = {}): Candidate {
  const n = normalizeCandidate(
    {
      content,
      kind: over.kind ?? "fact",
      attribution: over.attribution ?? "user",
      evidence: [{ type: "user_message", session_id: SES, message_id: "msg_1", quote: over.quote ?? content }],
    },
    bctx(),
  )
  if (!n.ok) throw new Error("normalize failed: " + n.reasons.join(","))
  return n.candidate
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

const TOMB = [
  "## Retracted records",
  "",
  "- the deploy key lives in the vault <!--m id=dddd4444 at=2026-11-01T00:00:00Z src=i ret=2026-11-02T00:00:00Z why=incorrect-->",
  "",
].join("\n")

function plan(c: Candidate, over: Partial<PlanInput> = {}) {
  return planCommit({ candidate: c, validatedQuotes: [c.content], conflicts: [], raw: MEM, tombRaw: "", now: NOW, ...over })
}
function insertOf(c: Candidate, over: Partial<PlanInput> = {}) {
  const p = plan(c, over)
  if (p.kind !== "insert") throw new Error("expected insert, got " + JSON.stringify(p))
  return p
}

describe("commit: identity and drift", () => {
  test("derived id is deterministic, well-formed and candidate-specific", () => {
    const a = cand("the team prefers pnpm")
    const b = cand("the team prefers yarn")
    expect(deriveCommitId(a.candidate_id)).toMatch(/^c[0-9a-f]{15}$/)
    expect(deriveCommitId(a.candidate_id)).toBe(deriveCommitId(a.candidate_id))
    expect(deriveCommitId(a.candidate_id)).not.toBe(deriveCommitId(b.candidate_id))
    expect(candShort(a.candidate_id)).toMatch(/^[0-9a-f]{8}$/)
  })
  test("NEGATION_COPY is byte-identical to the private NEGATION in the frozen validate.ts (drift guard)", () => {
    // Compare the two SOURCE literals as text: RegExp#source/toString escape non-ASCII differently across engines.
    const root = path.join(import.meta.dir, "../../../src/memory/formation")
    const frozen = /^const NEGATION = (\/.*\/[a-z]*)$/m.exec(fs.readFileSync(path.join(root, "validate.ts"), "utf8"))
    const copy = /^export const NEGATION_COPY = (\/.*\/[a-z]*)$/m.exec(fs.readFileSync(path.join(root, "commit.ts"), "utf8"))
    expect(frozen).not.toBeNull()
    expect(copy).not.toBeNull()
    expect(copy![1]).toBe(frozen![1])
    // and the live regexp still behaves like the frozen vocabulary
    for (const w of ["not", "never", "don't", "avoid", "without", "不要", "不能", "不得", "禁止", "从不", "别"]) expect(NEGATION_COPY.test(w)).toBe(true)
    for (const w of ["不", "没", "无", "非", "未"]) expect(NEGATION_COPY.test(w)).toBe(false)
  })
})

describe("commit: I11 relevance gate (mechanical relevance, not entailment)", () => {
  test("an unrelated real quote is not relevant", () => {
    expect(relevanceGate("the team prefers pnpm", ["let us talk about lunch plans tomorrow"])).toBe(false)
  })
  test("K=3 applies to the substring branch only", () => {
    expect(MIN_SUBSTRING_CHARS).toBe(3)
    expect(relevanceGate("ab", ["xx ab yy zz"])).toBe(false) // 2-char fragment: substring branch refuses
    expect(relevanceGate("abc", ["xx abc yy zz"])).toBe(true) // 3 chars: substring branch allows
    expect(relevanceGate("好用", ["好用"])).toBe(true) // 2 chars but similarity branch (identical) is not K-limited
  })
  test("negation parity: one side negated and the other not is not relevant", () => {
    expect(negationParity("use pnpm", "don't use pnpm")).toBe(false)
    expect(relevanceGate("use pnpm", ["don't use pnpm"])).toBe(false)
    expect(relevanceGate("don't use pnpm", ["we agreed: don't use pnpm here"])).toBe(true)
  })
  test("KNOWN BLIND SPOT, locked as behaviour: Chinese 不/没/无/非 reversals still pass the relevance gate", () => {
    expect(NEGATION_COPY.test("不使用 pnpm")).toBe(false)
    expect(relevanceGate("使用 pnpm", ["不使用 pnpm"])).toBe(true)
    // ...but it can never earn the trust label:
    expect(exactQuote("使用 pnpm", ["不使用 pnpm"])).toBe(false)
    expect(mapSource("user", exactQuote("使用 pnpm", ["不使用 pnpm"]))).toBe("model_inference")
  })
  test("empty / whitespace candidates and empty quote lists are never relevant", () => {
    expect(relevanceGate("   ", ["anything"])).toBe(false)
    expect(relevanceGate("abc", [])).toBe(false)
  })
})

describe("commit: I11 trust-label gate", () => {
  test("only attribution=user AND exact normalised equality yields user_statement", () => {
    expect(mapSource("user", true)).toBe("user_statement")
    expect(mapSource("user", false)).toBe("model_inference")
    expect(mapSource("inferred", true)).toBe("model_inference")
    expect(mapSource("observed", true)).toBe("model_inference")
  })
  test("exact equality is normalised (case / punctuation / spacing) but nothing looser", () => {
    expect(exactQuote("Always use TABS.", ["always  use tabs"])).toBe(true)
    expect(exactQuote("always use tabs", ["always use tabs, please"])).toBe(false)
    expect(exactQuote("always use tabs", [])).toBe(false)
  })
  test("any one validated quote may match; order does not matter", () => {
    const qs = ["something else entirely", "the team prefers pnpm"]
    expect(exactQuote("the team prefers pnpm", qs)).toBe(true)
    expect(exactQuote("the team prefers pnpm", [...qs].reverse())).toBe(true)
  })
})

describe("commit: planCommit insertion", () => {
  test("exact user quote -> inserts one record with Body-generated metadata and src=user_statement", () => {
    const c = cand("the team prefers pnpm")
    const p = insertOf(c)
    expect(p.src).toBe("user_statement")
    expect(p.exact).toBe(true)
    const doc = parseMemoryDocument(p.text)
    const recs = doc.segments.filter((s) => s.kind === "record")
    expect(recs.length).toBe(4)
    const mine = recs.find((s) => readRecordMeta(s).meta.record_id === p.recordId)!
    const read = readRecordMeta(mine)
    expect(read.status).toBe("valid")
    expect(read.meta.record_id).toBe(deriveCommitId(c.candidate_id))
    expect(read.meta.recorded_at).toBe(NOW)
    expect(read.meta.source_type).toBe("user_statement")
    expect(read.extras.cand).toBe(candShort(c.candidate_id))
    expect(mine.section).toBe("Discovered durable knowledge")
  })
  test("non-exact (relevant but reworded) user candidate is inserted as model_inference", () => {
    const c = cand("the team prefers pnpm", { quote: "we decided that the team prefers pnpm for all repos" })
    const p = insertOf(c, { validatedQuotes: ["we decided that the team prefers pnpm for all repos"] })
    expect(p.src).toBe("model_inference")
    expect(p.exact).toBe(false)
  })
  test("inferred attribution stays model_inference even when the text equals the quote", () => {
    const c = cand("the team prefers pnpm", { attribution: "inferred" })
    expect(insertOf(c).src).toBe("model_inference")
  })
  test("append-only: every existing byte is preserved; removing the new record text restores the original", () => {
    const p = insertOf(cand("the team prefers pnpm"))
    expect(p.text.replace(p.recordText, "")).toBe(MEM)
    expect(p.text.length).toBe(MEM.length + p.recordText.length)
  })
  test("section follows the candidate kind", () => {
    expect(SECTION_BY_KIND.rule).toBe("Rules")
    expect(SECTION_BY_KIND.preference).toBe("Rules")
    expect(SECTION_BY_KIND.decision).toBe("Architecture decisions")
    expect(SECTION_BY_KIND.fact).toBe("Discovered durable knowledge")
    expect(SECTION_BY_KIND.reference).toBe("Discovered durable knowledge")
    for (const [kind, section] of [["rule", "Rules"], ["decision", "Architecture decisions"], ["reference", "Discovered durable knowledge"]] as const) {
      const p = insertOf(cand("brand new " + kind + " text here", { kind }))
      expect(p.section).toBe(section)
      const mine = parseMemoryDocument(p.text).segments.find((s) => s.kind === "record" && readRecordMeta(s).meta.record_id === p.recordId)!
      expect(mine.section).toBe(section)
    }
  })
  test("a missing section is appended at the end of the file; an empty file works too", () => {
    const noRules = MEM.replace(/## Rules\n\n- always use tabs[^\n]*\n\n/, "")
    const p = insertOf(cand("never commit secrets to git", { kind: "rule" }), { raw: noRules })
    expect(p.text.startsWith(noRules)).toBe(true)
    expect(p.text.endsWith(p.recordText)).toBe(true)
    expect(parseMemoryDocument(p.text).segments.filter((s) => s.kind === "section-header").map((s) => s.section)).toContain("Rules")
    const e = insertOf(cand("the team prefers pnpm"), { raw: "" })
    expect(e.text.startsWith("## Discovered durable knowledge")).toBe(true)
  })
  test("CRLF files keep CRLF and still parse into exactly one more record", () => {
    const crlf = MEM.replace(/\n/g, "\r\n")
    const p = insertOf(cand("the team prefers pnpm"), { raw: crlf })
    expect(p.recordText.endsWith("\r\n")).toBe(true)
    expect(p.text.replace(/\r\n/g, "").includes("\n")).toBe(false)
    expect(parseMemoryDocument(p.text).segments.filter((s) => s.kind === "record").length).toBe(4)
  })
  test("budget guard: refuses when insertion would introduce truncation or hide the record or others", () => {
    const base = (text: string): BudgetMeasure => ({ text, truncated: false, totalTokens: 10 })
    const c = cand("the team prefers pnpm")
    expect(plan(c, { measure: base }).kind).toBe("insert")
    const truncating = (text: string): BudgetMeasure => ({ text, truncated: text.length > MEM.length, totalTokens: 10 })
    expect(plan(c, { measure: truncating })).toEqual({ kind: "refuse", code: "budget" })
    const hiding = (text: string): BudgetMeasure => ({ text: text.replace(/the team prefers pnpm[^\n]*/g, ""), truncated: false, totalTokens: 10 })
    expect(plan(c, { measure: hiding })).toEqual({ kind: "refuse", code: "budget" })
  })
})

describe("commit: planCommit refusals (fail closed)", () => {
  test("no validated quote -> evidence_binding_unsupported (T2 / system_event / quote-less T1 all arrive here)", () => {
    expect(plan(cand("the team prefers pnpm"), { validatedQuotes: [] })).toEqual({ kind: "refuse", code: "evidence_binding_unsupported" })
  })
  test("an unrelated validated quote -> evidence_unrelated", () => {
    const c = cand("the team prefers pnpm")
    expect(plan(c, { validatedQuotes: ["completely different topic about lunch"] })).toEqual({ kind: "refuse", code: "evidence_unrelated" })
  })
  test("validator conflicts -> possible_conflict", () => {
    expect(plan(cand("the team prefers pnpm"), { conflicts: ["mem:deadbeef"] })).toEqual({ kind: "refuse", code: "possible_conflict" })
  })
  test("retracted: same derived id, or near-identical text, is never resurrected", () => {
    const c = cand("the team prefers pnpm")
    const id = deriveCommitId(c.candidate_id)
    const withId = `${TOMB}- other text <!--m id=${id} at=2026-11-01T00:00:00Z src=i ret=2026-11-02T00:00:00Z why=withdrawn-->\n`
    expect(plan(c, { tombRaw: withId })).toEqual({ kind: "refuse", code: "retracted_resurrection" })
    const same = cand("the deploy key lives in the vault")
    expect(plan(same, { tombRaw: TOMB })).toEqual({ kind: "refuse", code: "retracted_resurrection" })
  })
  test("malformed metadata in memory or in the tombstone file -> refuse, never repaired", () => {
    const badMem = MEM + "- broken <!--m id=zzzz at=not-a-date-->\n"
    expect(plan(cand("the team prefers pnpm"), { raw: badMem })).toEqual({ kind: "refuse", code: "malformed_memory" })
    const badTomb = TOMB + "- broken <!--m id=yyyy at=not-a-date-->\n"
    expect(plan(cand("the team prefers pnpm"), { tombRaw: badTomb })).toEqual({ kind: "refuse", code: "malformed_tombstone" })
  })
  test("two sections with the target name are ambiguous -> refuse", () => {
    const dup = MEM + "\n## Rules\n\n- another <!--m id=eeee5555 at=2026-11-01T00:00:00Z src=i-->\n"
    expect(plan(cand("never commit secrets to git", { kind: "rule" }), { raw: dup })).toEqual({ kind: "refuse", code: "ambiguous_section" })
  })
  test("a bad candidate shape is refused", () => {
    const c = { ...cand("the team prefers pnpm"), candidate_id: "nope" }
    expect(plan(c)).toEqual({ kind: "refuse", code: "bad_candidate" })
  })
})

describe("commit: converged (idempotent, zero write, no evidence needed)", () => {
  test("a record with the same normalised content already present -> converged, even with no evidence and with conflicts", () => {
    const c = cand("Always use TABS", { attribution: "inferred" })
    const p = plan(c, { validatedQuotes: [], conflicts: ["mem:deadbeef"] })
    expect(p).toEqual({ kind: "converged", reason: "same_content" })
  })
  test("replaying a committed candidate converges on the derived id", () => {
    const c = cand("the team prefers pnpm")
    const first = insertOf(c)
    const again = plan(c, { raw: first.text })
    expect(again).toEqual({ kind: "converged", reason: "derived_id", recordId: first.recordId })
    // and nothing else is ever needed to converge:
    expect(plan(c, { raw: first.text, validatedQuotes: [] }).kind).toBe("converged")
  })
  test("derived id present with different text, or twice -> id_collision", () => {
    const c = cand("the team prefers pnpm")
    const id = deriveCommitId(c.candidate_id)
    const other = MEM + `\n- something unrelated <!--m id=${id} at=2026-11-01T00:00:00Z src=i-->\n`
    expect(plan(c, { raw: other })).toEqual({ kind: "refuse", code: "id_collision" })
    const twice = MEM + `\n- the team prefers pnpm <!--m id=${id} at=2026-11-01T00:00:00Z src=i-->\n- the team prefers pnpm <!--m id=${id} at=2026-11-02T00:00:00Z src=i-->\n`
    expect(plan(c, { raw: twice })).toEqual({ kind: "refuse", code: "id_collision" })
  })
  test("a retracted derived id beats converged: a double-store state is refused, not blessed", () => {
    const c = cand("the team prefers pnpm")
    const first = insertOf(c)
    const tomb = `## Retracted records\n\n- the team prefers pnpm <!--m id=${first.recordId} at=${NOW} src=u cand=x ret=${NOW} why=withdrawn-->\n`
    expect(plan(c, { raw: first.text, tombRaw: tomb })).toEqual({ kind: "refuse", code: "retracted_resurrection" })
  })
})

describe("commit: properties", () => {
  test("src is never above the evidence and Phase 2 never writes model_observation or tool_output", () => {
    const attributions = ["user", "observed", "inferred"] as const
    const quotes = [["the team prefers pnpm"], ["we decided that the team prefers pnpm today"], ["the team prefers pnpm", "noise"]]
    for (const attribution of attributions)
      for (const q of quotes) {
        const c = cand("the team prefers pnpm", { attribution })
        const p = plan(c, { validatedQuotes: q })
        if (p.kind !== "insert") continue
        expect(["user_statement", "model_inference"]).toContain(p.src)
        if (p.src === "user_statement") {
          expect(attribution).toBe("user")
          expect(q.some((x) => x === "the team prefers pnpm")).toBe(true)
        }
      }
  })
  test("planning is pure: same input, same output", () => {
    const c = cand("the team prefers pnpm")
    expect(plan(c)).toEqual(plan(c))
  })
  test("commit.ts imports no IO, clock source or write chain", () => {
    const src = fs.readFileSync(path.join(import.meta.dir, "../../../src/memory/formation/commit.ts"), "utf8")
    expect(/from\s+["'](?:node:fs|fs|node:fs\/promises|node:os|effect|[^"']*\/tool\/|[^"']*write-gate|[^"']*budgeted-read|[^"']*store)["']/.test(src)).toBe(false)
    expect(/Date\.now|new Date\(|Math\.random|randomBytes/.test(src)).toBe(false)
  })
})
