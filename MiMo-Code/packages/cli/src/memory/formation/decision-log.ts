/**
 * Memory Formation Phase 2 — commit decision log (audit trail, NOT proof).
 *
 * One small JSON file per candidate under `<base>/decisions/<projectID>/dec_<cand32>.json`, where `<base>` is
 * `<data>/formation`. This module writes with plain node fs, DIRECTLY: the tool-layer `external_directory` hardPermission
 * only constrains agent tools and does NOT constrain this library, so every guard below is this module's own:
 *   - the path is built only from a validated project id (`PROJECT_ID_RE`, never "global"), a validated candidate id and a
 *     fixed file-name pattern; no other string ever reaches a path;
 *   - `isInside` (canonical deepest-existing-ancestor realpath) must confirm the directory AND the file are under `<base>`,
 *     and the directory check happens BEFORE `mkdir`, so a planted directory link cannot make this module create anything
 *     on the other side of it;
 *   - writes are no-overwrite (tmp file + hard link, rename fallback only while the target is absent) and bounded in size
 *     and count;
 *   - the content carries ids, a record hash, evidence TYPE + reference ids, status and time — never a quote or any text.
 * The file is an untrusted, unauthenticated hint like the ledger: nothing reads it back to admit, replay or authenticate
 * anything (replay converges from the derived record id in MEMORY.md, not from this log).
 */
import { createHash, randomBytes } from "node:crypto"
import * as fs from "node:fs/promises"
import * as path from "node:path"
import { CANDIDATE_ID_RE, PROJECT_ID_RE } from "./candidate"
import type { Evidence } from "./evidence"
import { isInside } from "./store"

export const DECISION_LIMITS = { maxFiles: 500, maxFileBytes: 4 * 1024 } as const

export const DECISION_STATUSES = ["committed", "converged", "commit_unverified"] as const
export type DecisionStatus = (typeof DECISION_STATUSES)[number]

export interface DecisionEntry {
  schema_version: 1
  candidate_id: string
  project_id: string
  record_id?: string
  /** sha256 of the exact record text written (or found). Integrity of the log line only; not authentication. */
  record_sha256?: string
  evidence: { type: string; ref: string }[]
  status: DecisionStatus
  code: string
  at: string
}

export type DecisionWrite = "written" | "exists" | "failed"

export function decisionDir(base: string, projectID: string): string | undefined {
  if (!PROJECT_ID_RE.test(projectID) || projectID === "global") return undefined
  return path.join(base, "decisions", projectID)
}

/** Reference ids only: never a quote, a path or any content. */
export function evidenceRefs(list: readonly Evidence[]): { type: string; ref: string }[] {
  return list.slice(0, 8).map((e) => {
    switch (e.type) {
      case "user_message":
        return { type: e.type, ref: `${e.session_id}/${e.message_id}` }
      case "tool_result":
      case "command_result":
        return { type: e.type, ref: `${e.session_id}/${e.message_id}/${e.part_id}` }
      case "system_event":
        return { type: e.type, ref: `${e.name}/${e.ref}` }
      case "file_range":
        return { type: e.type, ref: `file_range:${e.start_line}-${e.end_line}` }
    }
  })
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex")
}

function shapeOk(e: DecisionEntry): boolean {
  if (e.schema_version !== 1) return false
  if (!CANDIDATE_ID_RE.test(e.candidate_id)) return false
  if (!PROJECT_ID_RE.test(e.project_id) || e.project_id === "global") return false
  if (!DECISION_STATUSES.includes(e.status)) return false
  if (typeof e.code !== "string" || e.code.length === 0 || e.code.length > 64) return false
  if (typeof e.at !== "string" || e.at.length > 40) return false
  if (e.record_id !== undefined && !/^\S{1,64}$/.test(e.record_id)) return false
  if (e.record_sha256 !== undefined && !/^[0-9a-f]{64}$/.test(e.record_sha256)) return false
  if (!Array.isArray(e.evidence) || e.evidence.length > 8) return false
  return e.evidence.every((x) => typeof x.type === "string" && typeof x.ref === "string" && x.type.length <= 32 && x.ref.length <= 256)
}

/** Never throws. Never overwrites. A failure here must not change what the commit itself reports. */
export async function writeDecision(base: string, entry: DecisionEntry): Promise<DecisionWrite> {
  try {
    if (!shapeOk(entry)) return "failed"
    const dir = decisionDir(base, entry.project_id)
    if (!dir) return "failed"
    const line = JSON.stringify(entry) + "\n"
    if (Buffer.byteLength(line) > DECISION_LIMITS.maxFileBytes) return "failed"
    const name = `dec_${entry.candidate_id.slice(5)}.json`
    const file = path.join(dir, name)
    if (!(await isInside(base, dir))) return "failed"
    await fs.mkdir(dir, { recursive: true })
    if (!(await isInside(base, file))) return "failed"
    const existing = await fs.readdir(dir).catch(() => [] as string[])
    if (existing.length >= DECISION_LIMITS.maxFiles) return "failed"
    if (await fs.lstat(file).then(() => true, () => false)) return "exists"
    const tmp = path.join(dir, `${name}.${randomBytes(6).toString("hex")}.tmp`)
    await fs.writeFile(tmp, line, { flag: "wx" })
    try {
      await fs.link(tmp, file)
      return "written"
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") return "exists"
      if (await fs.lstat(file).then(() => true, () => false)) return "exists"
      await fs.rename(tmp, file)
      return "written"
    } finally {
      await fs.unlink(tmp).catch(() => {})
    }
  } catch {
    return "failed"
  }
}
