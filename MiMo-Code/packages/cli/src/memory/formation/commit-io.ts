/**
 * Memory Formation Phase 2 — adapter from the existing `AppFileSystem` (the one behind `writeWithDirs`) to the executor's
 * IO port. Kept in its own file so `commit-exec.ts` stays free of Effect and locally testable. Like the executor it has no
 * production call site; a static guard test fails if any other source file imports it.
 */
import { Effect } from "effect"
import type { AppFileSystem } from "@mimo-ai/shared/filesystem"
import type { CommitIO } from "./commit-exec"

export function appFileSystemIO(fs: AppFileSystem.Interface): CommitIO {
  return {
    // "" for a missing file, undefined for any other failure: callers treat an unreadable tombstone file as a refusal, never as "empty".
    readText: async (file) => {
      try {
        if (!(await Effect.runPromise(fs.existsSafe(file)))) return ""
        return await Effect.runPromise(fs.readFileString(file))
      } catch {
        return undefined
      }
    },
    writeText: (file, content) => Effect.runPromise(fs.writeWithDirs(file, content)),
  }
}
