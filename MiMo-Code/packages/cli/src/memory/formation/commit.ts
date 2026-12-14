/**
 * Memory Formation Phase 2 — commit PLANNING (pure).
 *
 * Decides what committing ONE validated candidate into the canonical project MEMORY.md would do, and builds the exact
 * resulting text. No IO, no clock (`now` is injected), no randomness, no Effect. The executor in `commit-exec.ts` owns every
 * read and write.
 *
 * Frozen decisions this file implements (Phase 2 contract):
 *  - candidate != committed MemoryRecord. A record is only produced by the Body, from an input that was re-validated against
 *    ORIGINAL evidence by the caller; the ledger is only a hint.
 *  - `id`, `at`, `src` and the `cand` correlation extra are Body-generated. `src` never exceeds the evidence: it is
 *    `user_statement` only when attribution is `user` AND the candidate equals a validated user quote (normalised, exact);
 *    everything else is `model_inference`. Phase 2 never writes `model_observation` or `tool_output`.
 *  - I11 is two gates, and NEITHER is semantic entailment:
 *      relevance gate   — (normalised candidate >= 3 chars AND the normalised quote contains it) OR similarity >= 0.7,
 *                         plus negation parity. K=3 applies to the substring branch ONLY.
 *      trust-label gate — exact normalised equality with a validated quote, attribution `user`.
 *    Known blind spot (recorded, not hidden): Chinese reversals such as 不/没/无/非/未 are not in the frozen NEGATION list,
 *    so a reversed candidate can pass the relevance gate; it can only ever be written as `model_inference`.
 *  - Only T1 evidence (a user message with a re-verified quote) can support an insertion. T2 and system_event cannot, and
 *    there is no "lower the label instead" path around that.
 *  - `converged` (the intended record is already present) writes nothing and needs no evidence: it is how a Phase 1 candidate
 *    (a shadow of a record the dream already wrote) resolves.
 *  - Commit appends only: no existing record is modified or removed, retracted.md is never written.
 */
import { createHash } from "node:crypto"
import { parseMemoryDocument, serializeMemoryDocument, type MemorySegment } from "../record-parse"
import { readRecordMeta, withRecordMeta, type RecordSourceType } from "../record-meta"
import { deductRetracted } from "../retract-view"
import type { Candidate, CandidateKind } from "./candidate"
import { recordContents } from "./run"
import { normText, similarity } from "./validate"

/**
 * Verbatim copy of the private `NEGATION` in `validate.ts` (that file is frozen and does not export it). The vocabulary is
 * deliberately NOT expanded in Phase 2; `commit.test.ts` reads validate.ts and fails if the two source literals ever differ.
 */
export const NEGATION_COPY = /\b(?:not|never|no|don't|do not|avoid|without)\b|(?:不要|不能|不得|禁止|从不|别)/i

/** Substring-branch minimum length (normalised characters). Never applied to the similarity branch or the exact gate. */
export const MIN_SUBSTRING_CHARS = 3
export const SIMILARITY_THRESHOLD = 0.7
export const RETRACTED_SIMILARITY = 0.85

export type CommitSource = Extract<RecordSourceType, "user_statement" | "model_inference">

export const SECTION_BY_KIND: Record<CandidateKind, string> = {
  rule: "Rules",
  preference: "Rules",
  decision: "Architecture decisions",
  fact: "Discovered durable knowledge",
  reference: "Discovered durable knowledge",
}

export type RefuseCode =
  | "evidence_binding_unsupported"
  | "evidence_unrelated"
  | "possible_conflict"
  | "retracted_resurrection"
  | "id_collision"
  | "malformed_memory"
  | "malformed_tombstone"
  | "ambiguous_section"
  | "marker_error"
  | "structure_error"
  | "budget"
  | "bad_candidate"

export interface BudgetMeasure {
  text: string
  truncated: boolean
  totalTokens: number
}

export interface PlanInput {
  candidate: Candidate
  /**
   * Quotes of the candidate's `user_message` evidence whose message EXISTS and whose quote was re-verified as a substring of the
   * original message, by the caller, against the original source. Anything else must not be in this list.
   */
  validatedQuotes: readonly string[]
  /** `conflicts_with` of the fresh validator verdict. */
  conflicts: readonly string[]
  /** Current canonical project MEMORY.md and retracted.md text. */
  raw: string
  tombRaw: string
  /** Body clock, already in second precision, e.g. 2026-12-01T07:15:18Z. */
  now: string
  /** Injection-budget probe (budgeted-read is not importable here). When absent, the budget guard is skipped. */
  measure?: (text: string) => BudgetMeasure
}

export type Plan =
  | { kind: "converged"; reason: "derived_id" | "same_content"; recordId?: string }
  | { kind: "refuse"; code: RefuseCode }
  | { kind: "insert"; text: string; recordId: string; src: CommitSource; section: string; recordText: string; exact: boolean }

export function deriveCommitId(candidateId: string): string {
  return "c" + createHash("sha256").update("commit\0" + candidateId).digest("hex").slice(0, 15)
}

/** First 8 hex of the candidate id (`cand_` + 32 hex). Opaque correlation only. */
export function candShort(candidateId: string): string {
  return candidateId.slice(5, 13)
}

export function negationParity(a: string, b: string): boolean {
  return NEGATION_COPY.test(a) === NEGATION_COPY.test(b)
}

/** Relevance gate. Mechanical relevance only — NOT a statement that the quote supports the candidate's meaning. */
export function relevanceGate(content: string, quotes: readonly string[]): boolean {
  const nc = normText(content)
  if (!nc) return false
  for (const q of quotes) {
    const nq = normText(q)
    if (!nq) continue
    if (!negationParity(content, q)) continue
    if ((nc.length >= MIN_SUBSTRING_CHARS && nq.includes(nc)) || similarity(content, q) >= SIMILARITY_THRESHOLD) return true
  }
  return false
}

/** Trust-label gate input: the normalised candidate equals a validated quote exactly. */
export function exactQuote(content: string, quotes: readonly string[]): boolean {
  const nc = normText(content)
  if (!nc) return false
  return quotes.some((q) => normText(q) === nc)
}

export function mapSource(attribution: Candidate["attribution"], exact: boolean): CommitSource {
  return attribution === "user" && exact ? "user_statement" : "model_inference"
}

function markerlessContent(seg: MemorySegment): string {
  // Wrapped in a throwaway header: the frozen parser files everything before the first `## ` as preamble, not as a record.
  return recordContents("## S\n" + seg.text).contents[0] ?? ""
}

function eolOf(raw: string): string {
  return raw.includes("\r\n") ? "\r\n" : "\n"
}

function completeVisible(texts: readonly string[], budgetText: string): number {
  return texts.filter((t) => t.length > 0 && budgetText.includes(t)).length
}

const refuse = (code: RefuseCode): Plan => ({ kind: "refuse", code })

export function planCommit(input: PlanInput): Plan {
  const { candidate: c } = input
  if (!c || typeof c.content !== "string" || !normText(c.content) || !SECTION_BY_KIND[c.kind]) return refuse("bad_candidate")
  if (!/^cand_[0-9a-f]{32}$/.test(c.candidate_id)) return refuse("bad_candidate")

  const doc = parseMemoryDocument(input.raw)
  const records = doc.segments.filter((s) => s.kind === "record")
  for (const s of records) if (readRecordMeta(s).status === "malformed") return refuse("malformed_memory")

  const tombDoc = parseMemoryDocument(input.tombRaw)
  const tombIds = new Set<string>()
  const tombContents: string[] = []
  for (const s of tombDoc.segments) {
    if (s.kind !== "record") continue
    const read = readRecordMeta(s)
    if (read.status === "malformed") return refuse("malformed_tombstone")
    if (read.status === "valid" && read.meta.record_id) tombIds.add(read.meta.record_id)
    tombContents.push(markerlessContent(s))
  }

  const recordId = deriveCommitId(c.candidate_id)
  if (tombIds.has(recordId)) return refuse("retracted_resurrection")

  // converged: the intended record is already present. Writes nothing, needs no evidence.
  const sameId = records.filter((s) => {
    const r = readRecordMeta(s)
    return r.status === "valid" && r.meta.record_id === recordId
  })
  if (sameId.length > 1) return refuse("id_collision")
  if (sameId.length === 1) {
    const r = readRecordMeta(sameId[0]!)
    const consistent =
      r.diagnostics.length === 0 &&
      r.meta.retracted_at === undefined &&
      r.meta.retract_reason === undefined &&
      normText(markerlessContent(sameId[0]!)) === normText(c.content)
    return consistent ? { kind: "converged", reason: "derived_id", recordId } : refuse("id_collision")
  }
  const nc = normText(c.content)
  if (records.some((s) => normText(markerlessContent(s)) === nc)) return { kind: "converged", reason: "same_content" }

  // From here on a real insertion is being planned.
  for (const t of tombContents) if (similarity(c.content, t) >= RETRACTED_SIMILARITY) return refuse("retracted_resurrection")

  if (input.validatedQuotes.length === 0) return refuse("evidence_binding_unsupported")
  if (!relevanceGate(c.content, input.validatedQuotes)) return refuse("evidence_unrelated")
  const exact = exactQuote(c.content, input.validatedQuotes)
  const src = mapSource(c.attribution, exact)
  if (input.conflicts.length > 0) return refuse("possible_conflict")

  const section = SECTION_BY_KIND[c.kind]
  const eol = eolOf(input.raw)
  const headers = doc.segments.filter((s) => s.kind === "section-header" && s.section === section)
  if (headers.length > 1) return refuse("ambiguous_section")

  const seed = parseMemoryDocument("## S" + eol + "- " + c.content + eol).segments.find((s) => s.kind === "record")
  if (!seed) return refuse("marker_error")
  const stamped = withRecordMeta(seed, {
    record_id: recordId,
    recorded_at: input.now,
    source_type: src,
    extras: { cand: candShort(c.candidate_id) },
  })
  if (!stamped.ok) return refuse("marker_error")
  const recordText = stamped.text.endsWith("\n") ? stamped.text : stamped.text + eol

  let text: string
  if (headers.length === 1) {
    const inSection = doc.segments.filter((s) => s.section === section && s.kind !== "section-header")
    const last = [...inSection].reverse().find((s) => s.kind !== "blank")
    const at = (last ?? headers[0]!).end
    let prefix = input.raw.slice(0, at)
    if (!prefix.endsWith("\n")) prefix += eol
    // Inserting right after a header would glue the record to it; keep a blank line there.
    if (!last) prefix += eol
    text = prefix + recordText + input.raw.slice(at)
  } else {
    let prefix = input.raw
    if (prefix.length > 0 && !prefix.endsWith("\n")) prefix += eol
    if (prefix.length > 0 && !prefix.endsWith(eol + eol)) prefix += eol
    text = prefix + "## " + section + eol + eol + recordText
  }

  // Post-conditions: nothing existing changed, exactly one new record, in the intended section, identical content.
  const after = parseMemoryDocument(text)
  if (serializeMemoryDocument(after) !== text) return refuse("structure_error")
  const afterRecords = after.segments.filter((s) => s.kind === "record")
  const mine = afterRecords.filter((s) => {
    const r = readRecordMeta(s)
    return r.status === "valid" && r.meta.record_id === recordId
  })
  const others = afterRecords.filter((s) => !mine.includes(s)).map((s) => s.text)
  const originals = records.map((s) => s.text)
  if (
    mine.length !== 1 ||
    mine[0]!.section !== section ||
    normText(markerlessContent(mine[0]!)) !== nc ||
    others.length !== originals.length ||
    others.some((t, i) => t !== originals[i])
  ) {
    return refuse("structure_error")
  }
  if (deductRetracted(text, input.tombRaw).deducted.includes(recordId)) return refuse("retracted_resurrection")

  if (input.measure) {
    const base = input.measure(deductRetracted(input.raw, input.tombRaw).text)
    const next = input.measure(deductRetracted(text, input.tombRaw).text)
    if (!base.truncated && next.truncated) return refuse("budget")
    if (!next.text.includes(recordText)) return refuse("budget")
    if (completeVisible(originals, next.text) < completeVisible(originals, base.text)) return refuse("budget")
  }

  return { kind: "insert", text, recordId, src, section, recordText, exact }
}
