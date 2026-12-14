/**
 * Memory Formation Phase 2 — commit EXECUTOR (library primitive).
 *
 * NO production call site, no CLI command, no model-facing tool, no autonomous trigger: this is a library function that only
 * tests (and a later, separately authorised stage) may call. A static guard test fails if any other source file imports it.
 *
 * What it does for ONE candidate id, in this order (every step is fail-closed; nothing here throws):
 *   flags (formation AND commit) -> memory write switch -> ids -> canonical project path + the existing pure path guard
 *   -> read MEMORY.md / retracted.md -> read the ledger as a HINT (full re-validation) -> fresh validator verdict
 *   -> re-verify the evidence against its ORIGINAL source -> `planCommit` (pure) -> CAS re-read -> one write
 *   -> post-write verification -> decision log.
 *
 * Reused existing primitives: `assertMemoryWriteAllowed` + `isMemoryWriteEnabled` (pure), the frozen record parser / metadata
 * codec (inside `planCommit`), and `writeWithDirs` (through the injected IO port, see `commit-io.ts`).
 *
 * Honest limits (do not read more into this): `writeWithDirs` is NOT atomic and nothing coordinates concurrent writers, so
 * this is not exactly-once and not transactional. The CAS re-read narrows but does not close the window; a different writer
 * (another commit, the dream, the checkpoint writer) can still lose an update, which post-write verification cannot see for
 * records that are not ours. A failed post-write verification is reported as `commit_unverified` and is NOT rolled back.
 * Marker `cand=` and the decision log are audit hints, not authentication.
 */
import * as path from "node:path"
import type { ProjectID } from "../../project/schema"
import type { SessionID } from "../../session/schema"
import { assertMemoryWriteAllowed } from "../../tool/memory-path-guard"
import { isMemoryWriteEnabled, type MemoryWriteConfig } from "../write-gate"
import { CANDIDATE_ID_RE, PROJECT_ID_RE } from "./candidate"
import { planCommit, type BudgetMeasure } from "./commit"
import { evidenceRefs, sha256Hex, writeDecision, type DecisionStatus, type DecisionWrite } from "./decision-log"
import { parseEvidence, type EvidenceResolver } from "./evidence"
import { recordContents } from "./run"
import { readAll } from "./store"
import { validateCandidate } from "./validate"

/** Name used with the pure path guard. Deliberately not a sandboxed or checkpoint-writer agent name. */
export const COMMIT_AGENT_NAME = "formation-commit"

export interface CommitIO {
  /** "" when the file does not exist (ENOENT); undefined for ANY other failure. Must not throw. */
  readText(file: string): Promise<string | undefined>
  /** The existing write chain's `writeWithDirs` (see `commit-io.ts`). May throw/reject: the executor handles it. */
  writeText(file: string, content: string): Promise<void>
}

export interface CommitDeps {
  io: CommitIO
  /** `Global.Path.data` equivalent. Memory lives at `<dataRoot>/memory`, the ledger at `<dataRoot>/formation`. */
  dataRoot: string
  projectID: string
  /** Only used to satisfy the pure path guard's input shape. */
  sessionID: string
  resolver: EvidenceResolver
  readTaskState: () => string[] | Promise<string[]>
  config: MemoryWriteConfig | undefined
  flags: { formation: boolean; commit: boolean }
  /** Injection-budget probe; when omitted the budget guard is skipped (tests). A later wiring passes `readBudgetedSectionAwareText`. */
  measure?: (text: string, budgetTokens: number, file: string) => BudgetMeasure
  budgetTokens?: number
  now?: () => Date
}

export type CommitStatus = "committed" | "converged" | "refused" | "commit_unverified" | "failed"

export interface CommitResult {
  status: CommitStatus
  /** A reason code only. Never matched text, never a quote, never a path. */
  code: string
  recordId?: string
  /** Outcome of the audit log, reported separately: it can never turn a commit into a failure or a failure into a commit. */
  log: DecisionWrite | "skipped"
  /** Ledger entries dropped on re-validation (reason -> count), only when the candidate could not be found. */
  dropped?: Record<string, number>
}

const done = (status: CommitStatus, code: string, extra: Partial<CommitResult> = {}): CommitResult => ({ status, code, log: "skipped", ...extra })

function canonicalProjectMemory(dataRoot: string, projectID: string): string | undefined {
  if (!PROJECT_ID_RE.test(projectID) || projectID === "global") return undefined
  const projectsRoot = path.resolve(dataRoot, "memory", "projects")
  const target = path.resolve(projectsRoot, projectID, "MEMORY.md")
  const rel = path.relative(projectsRoot, target)
  if (path.isAbsolute(rel)) return undefined
  const parts = rel.split(path.sep)
  if (parts.length !== 2 || parts[1] !== "MEMORY.md" || !parts[0] || parts[0] === "." || parts[0] === "..") return undefined
  return target
}

const secondPrecision = (d: Date) => d.toISOString().replace(/\.\d{3}Z$/, "Z")

export async function commitCandidate(deps: CommitDeps, candidateId: string): Promise<CommitResult> {
  try {
    return await run(deps, candidateId)
  } catch {
    return done("failed", "internal_error")
  }
}

async function logDecision(
  deps: CommitDeps,
  base: string,
  candidate: { candidate_id: string; evidence: unknown[] },
  status: DecisionStatus,
  code: string,
  now: string,
  record?: { id: string; text: string },
): Promise<DecisionWrite> {
  const evidence = candidate.evidence.map((e) => parseEvidence(e)).filter((e): e is NonNullable<typeof e> => !!e)
  return writeDecision(base, {
    schema_version: 1,
    candidate_id: candidate.candidate_id,
    project_id: deps.projectID,
    ...(record ? { record_id: record.id, record_sha256: sha256Hex(record.text) } : {}),
    evidence: evidenceRefs(evidence),
    status,
    code,
    at: now,
  })
}

async function run(deps: CommitDeps, candidateId: string): Promise<CommitResult> {
  if (!(deps.flags.formation && deps.flags.commit)) return done("refused", "flag_off")
  if (!isMemoryWriteEnabled(deps.config)) return done("refused", "write_disabled")
  if (!CANDIDATE_ID_RE.test(candidateId)) return done("refused", "bad_input")

  const memoryFile = canonicalProjectMemory(deps.dataRoot, deps.projectID)
  if (!memoryFile) return done("refused", "layout")
  try {
    assertMemoryWriteAllowed({
      target: memoryFile,
      agentName: COMMIT_AGENT_NAME,
      memoryRoot: path.join(deps.dataRoot, "memory"),
      projectID: deps.projectID as ProjectID,
      sessionID: deps.sessionID as SessionID,
      writeEnabled: true,
    })
  } catch {
    return done("refused", "write_guard")
  }
  const retractedFile = path.join(path.dirname(memoryFile), "retracted.md")
  const base = path.join(deps.dataRoot, "formation")
  const now = secondPrecision((deps.now ?? (() => new Date()))())

  const raw = await deps.io.readText(memoryFile)
  if (raw === undefined) return done("refused", "memory_unreadable")
  const tombRaw = await deps.io.readText(retractedFile)
  if (tombRaw === undefined) return done("refused", "tombstone_unreadable")
  let tasks: string[] = []
  try {
    tasks = await deps.readTaskState()
  } catch {
    tasks = []
  }
  const vctx = {
    resolver: deps.resolver,
    memoryRecords: recordContents(raw).contents,
    retractedRecords: recordContents(tombRaw).contents,
    taskStateTexts: tasks,
  }

  // The ledger is a HINT: readAll re-reads and fully re-validates every file; nothing in it is trusted.
  const ledger = await readAll(base, deps.projectID, () => vctx)
  const entry = ledger.entries.find((e) => e.candidate.candidate_id === candidateId)
  if (!entry) return done("refused", "candidate_unavailable", { dropped: ledger.dropped })
  const candidate = entry.candidate

  const verdict = validateCandidate(candidate, { ...vctx, knownCandidateIds: new Set() })
  if (verdict.verdict !== "accept") return done("refused", verdict.reasons[0] ?? "validation")

  // Re-verify against the ORIGINAL source: a quote counts only if the message exists AND still contains it.
  const validatedQuotes: string[] = []
  for (const item of candidate.evidence) {
    const e = parseEvidence(item)
    if (!e || e.type !== "user_message" || e.quote === undefined) continue
    try {
      if (deps.resolver.exists(e) === true && deps.resolver.quoteMatches(e, e.quote) === true) validatedQuotes.push(e.quote)
    } catch {
      /* unverifiable: not counted */
    }
  }

  const plan = planCommit({
    candidate,
    validatedQuotes,
    conflicts: verdict.conflicts_with,
    raw,
    tombRaw,
    now,
    measure: deps.measure ? (text) => deps.measure!(text, deps.budgetTokens ?? 10_000, memoryFile) : undefined,
  })

  if (plan.kind === "refuse") return done("refused", plan.code)
  if (plan.kind === "converged") {
    const log = await logDecision(deps, base, candidate, "converged", plan.reason, now)
    return done("converged", plan.reason, { recordId: plan.recordId, log })
  }

  // CAS: the file must still be exactly what the plan was built from.
  const again = await deps.io.readText(memoryFile)
  if (again !== raw) return done("refused", "cas_mismatch")

  try {
    await deps.io.writeText(memoryFile, plan.text)
  } catch {
    return done("failed", "write_error")
  }

  const written = await deps.io.readText(memoryFile)
  const record = { id: plan.recordId, text: plan.recordText }
  if (written !== plan.text) {
    const log = await logDecision(deps, base, candidate, "commit_unverified", "post_write_mismatch", now, record)
    return done("commit_unverified", "post_write_mismatch", { recordId: plan.recordId, log })
  }
  const log = await logDecision(deps, base, candidate, "committed", plan.src, now, record)
  return done("committed", plan.src, { recordId: plan.recordId, log })
}
