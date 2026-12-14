import { spawn } from "node:child_process";
import { existsSync, promises as fs, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { toRecord } from "./record-utils.ts";

const AGY_CONVERSATION_STATE_ENTRIES = new Set([
  "pi-agy-conversation-state",
  "pi-antigravity-conversation-state",
]);

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Extracts all Antigravity conversation IDs owned by the target Pi session.
 *
 * Forked sessions copy branch entries from their parent session into the new
 * `.jsonl` file, where inherited `pi-agy-conversation-state` entries still
 * carry the parent's `data.sessionId`. This function filters entries against
 * the session's own `sessionId` so dropping/sweeping a forked session never
 * deletes the parent session's Antigravity conversation.
 */
export function extractAgyConversationIds(
  ctx?: ExtensionContext,
  sessionFile?: string,
): string[] {
  const ownedIds = new Set<string>();
  const unscopedIds = new Set<string>();
  let targetSessionId: string | undefined;
  let sawScopedEntry = false;

  if (ctx?.sessionManager) {
    try {
      const sid = ctx.sessionManager.getSessionId?.();
      if (typeof sid === "string" && sid.trim().length > 0) {
        targetSessionId = sid.trim();
      }
    } catch {
      // Ignore sessionId lookup error
    }
  }

  // 1. Extract from persisted session JSONL file first (also discovers header sessionId)
  if (sessionFile && existsSync(sessionFile)) {
    try {
      const content = readFileSync(sessionFile, "utf8");
      const lines = content.split(/\r?\n/);
      let fileHeaderSessionId: string | undefined;

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) continue;
        try {
          const parsed = toRecord(JSON.parse(line));
          if (!parsed) continue;
          if (parsed.type === "session" && typeof parsed.id === "string" && parsed.id.trim()) {
            fileHeaderSessionId = parsed.id.trim();
            if (!targetSessionId) {
              targetSessionId = fileHeaderSessionId;
            }
            continue;
          }
          if (
            parsed.type === "custom" &&
            typeof parsed.customType === "string" &&
            AGY_CONVERSATION_STATE_ENTRIES.has(parsed.customType)
          ) {
            const data = toRecord(parsed.data);
            const cid = typeof data?.conversationId === "string" ? data.conversationId.trim() : "";
            const entrySessionId =
              typeof data?.sessionId === "string" ? data.sessionId.trim() : undefined;
            if (entrySessionId) {
              sawScopedEntry = true;
            }
            if (cid && UUID_REGEX.test(cid)) {
              const effectiveSessionId = fileHeaderSessionId ?? targetSessionId;
              if (entrySessionId) {
                if (!effectiveSessionId || entrySessionId === effectiveSessionId) {
                  ownedIds.add(cid.toLowerCase());
                }
              } else {
                unscopedIds.add(cid.toLowerCase());
              }
            }
          }
        } catch {
          // Ignore malformed JSON lines
        }
      }

      // Never fall back to regex-scanning arbitrary file text: unrelated tool
      // outputs or custom entries can embed `"conversationId": "<uuid>"`.
    } catch {
      // Ignore errors reading session file
    }
  }

  // 2. Extract from in-memory sessionManager entries
  if (ctx?.sessionManager) {
    try {
      const entries = ctx.sessionManager.getEntries?.() ?? [];
      for (const entry of entries) {
        if (
          entry.type === "custom" &&
          typeof entry.customType === "string" &&
          AGY_CONVERSATION_STATE_ENTRIES.has(entry.customType)
        ) {
          const data = toRecord(entry.data);
          const cid = typeof data?.conversationId === "string" ? data.conversationId.trim() : "";
          const entrySessionId =
            typeof data?.sessionId === "string" ? data.sessionId.trim() : undefined;
          if (entrySessionId) {
            sawScopedEntry = true;
          }
          if (cid && UUID_REGEX.test(cid)) {
            if (entrySessionId) {
              if (!targetSessionId || entrySessionId === targetSessionId) {
                ownedIds.add(cid.toLowerCase());
              }
            } else {
              unscopedIds.add(cid.toLowerCase());
            }
          }
        }
      }
    } catch {
      // Ignore errors reading in-memory entries
    }
  }

  return Array.from(ownedIds.size > 0 || sawScopedEntry ? ownedIds : unscopedIds);
}

function readProtoVarint(buf: Buffer, offset: number): { value: number; next: number } | undefined {
  let result = 0;
  let shift = 0;
  let pos = offset;
  while (pos < buf.length) {
    const byte = buf[pos]!;
    pos += 1;
    result |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return { value: result >>> 0, next: pos };
    shift += 7;
    if (shift > 35) return undefined;
  }
  return undefined;
}

function parseTopLevelProtoFields(
  buf: Buffer,
): Array<{ fieldNumber: number; wireType: number; raw: Buffer; body?: Buffer }> | undefined {
  const fields: Array<{ fieldNumber: number; wireType: number; raw: Buffer; body?: Buffer }> = [];
  let offset = 0;
  while (offset < buf.length) {
    const fieldStart = offset;
    const tagInfo = readProtoVarint(buf, offset);
    if (!tagInfo) return undefined;
    const fieldNumber = tagInfo.value >>> 3;
    const wireType = tagInfo.value & 0x07;
    offset = tagInfo.next;

    if (wireType === 0) {
      const val = readProtoVarint(buf, offset);
      if (!val) return undefined;
      offset = val.next;
      fields.push({ fieldNumber, wireType, raw: buf.subarray(fieldStart, offset) });
    } else if (wireType === 1) {
      if (offset + 8 > buf.length) return undefined;
      offset += 8;
      fields.push({ fieldNumber, wireType, raw: buf.subarray(fieldStart, offset) });
    } else if (wireType === 5) {
      if (offset + 4 > buf.length) return undefined;
      offset += 4;
      fields.push({ fieldNumber, wireType, raw: buf.subarray(fieldStart, offset) });
    } else if (wireType === 2) {
      const lenInfo = readProtoVarint(buf, offset);
      if (!lenInfo || lenInfo.next + lenInfo.value > buf.length) return undefined;
      const bodyStart = lenInfo.next;
      const bodyEnd = bodyStart + lenInfo.value;
      offset = bodyEnd;
      fields.push({
        fieldNumber,
        wireType,
        raw: buf.subarray(fieldStart, bodyEnd),
        body: buf.subarray(bodyStart, bodyEnd),
      });
    } else {
      return undefined;
    }
  }
  return fields;
}

function removeIdsFromSummaryProtoSync(protoPath: string, lowerIdsToRemove: ReadonlySet<string>): void {
  if (lowerIdsToRemove.size === 0 || !existsSync(protoPath)) return;
  let buf: Buffer;
  try {
    buf = readFileSync(protoPath);
  } catch {
    return;
  }
  const fields = parseTopLevelProtoFields(buf);
  if (!fields) return;

  const kept: Buffer[] = [];
  let removed = 0;
  for (const field of fields) {
    if (field.fieldNumber === 1 && field.wireType === 2 && field.body) {
      const inner = parseTopLevelProtoFields(field.body);
      const keyField = inner?.find((f) => f.fieldNumber === 1 && f.wireType === 2 && f.body);
      const key = keyField?.body?.toString("utf8").trim().toLowerCase();
      if (key && lowerIdsToRemove.has(key)) {
        removed += 1;
        continue;
      }
    }
    kept.push(field.raw);
  }
  if (removed === 0) return;

  const tmpPath = `${protoPath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    writeFileSync(tmpPath, Buffer.concat(kept), { mode: 0o600 });
    renameSync(tmpPath, protoPath);
  } catch {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Ignore temp file cleanup failure
    }
  }
}

/**
 * Synchronously purges `conversation_summaries.db` rows (including FTS5
 * tombstones), `jetbox_summaries_proto.pb` entries, and JSON cache entries
 * (`cache/conversation_metadata.json`, `cache/last_conversations.json`) for a
 * known set of lowercased Antigravity conversation IDs.
 *
 * Safe to invoke inside `process.once("exit")` after all extensions'
 * `session_shutdown` hooks have terminated any warm `agy acp` daemon that
 * might have flushed a ghost summary row on `SIGTERM`.
 */
export function purgeAgyConversationIndexesSync(
  idsToDelete: Iterable<string>,
  homeDirectory = homedir(),
): void {
  const normalizedIds = new Set<string>();
  for (const id of idsToDelete) {
    const clean = id?.trim().toLowerCase();
    if (clean && UUID_REGEX.test(clean)) {
      normalizedIds.add(clean);
    }
  }
  if (normalizedIds.size === 0) return;

  const agyCliDir = join(homeDirectory, ".gemini", "antigravity-cli");
  const summariesDbPath = join(agyCliDir, "conversation_summaries.db");
  if (existsSync(summariesDbPath)) {
    let summaryDb: DatabaseSync | undefined;
    try {
      summaryDb = new DatabaseSync(summariesDbPath);
      summaryDb.exec("PRAGMA busy_timeout = 2000;");
      let inTx = false;
      let deletedFtsChanges = 0;
      try {
        summaryDb.exec("BEGIN IMMEDIATE;");
        inTx = true;
      } catch {
        inTx = false;
      }
      try {
        try {
          const deleteById = summaryDb.prepare(
            "DELETE FROM conversation_summaries WHERE LOWER(conversation_id) = ?",
          );
          for (const cid of normalizedIds) {
            deleteById.run(cid);
          }
        } catch {
          // Best-effort
        }
        try {
          const deleteByParent = summaryDb.prepare(
            "DELETE FROM conversation_summaries WHERE LOWER(parent_conversation_id) = ?",
          );
          for (const cid of normalizedIds) {
            deleteByParent.run(cid);
          }
        } catch {
          // Optional column
        }
        try {
          const deleteFts = summaryDb.prepare(
            "DELETE FROM conversations_fts WHERE LOWER(conversation_id) = ?",
          );
          for (const cid of normalizedIds) {
            const res = deleteFts.run(cid);
            deletedFtsChanges += Number(res.changes ?? 0);
          }
        } catch {
          // Optional FTS table on older agy versions
        }
        try {
          const deleteParentEdge = summaryDb.prepare(
            "DELETE FROM conversation_parents WHERE LOWER(conversation_id) = ? OR LOWER(parent_id) = ?",
          );
          for (const cid of normalizedIds) {
            deleteParentEdge.run(cid, cid);
          }
        } catch {
          // Optional parent-edge table on older agy versions
        }
        if (inTx) {
          summaryDb.exec("COMMIT;");
          inTx = false;
        }
      } catch {
        if (inTx) {
          try {
            summaryDb.exec("ROLLBACK;");
          } catch {
            // Ignore rollback error
          }
        }
      }
      if (deletedFtsChanges > 0) {
        try {
          summaryDb.exec("INSERT INTO conversations_fts(conversations_fts) VALUES('optimize');");
        } catch {
          // Non-FTS5 table or busy DB
        }
      }
    } catch {
      // Ignore locked/corrupt DB on exit
    } finally {
      try {
        summaryDb?.close();
      } catch {
        // Ignore close errors
      }
    }
  }

  // Strip deleted IDs from jetbox_summaries_proto.pb so deleted sessions never bloat periodic proto flushes
  removeIdsFromSummaryProtoSync(join(agyCliDir, "jetbox_summaries_proto.pb"), normalizedIds);

  // Clean cache/conversation_metadata.json
  const metadataPath = join(agyCliDir, "cache", "conversation_metadata.json");
  if (existsSync(metadataPath)) {
    try {
      const parsed = toRecord(JSON.parse(readFileSync(metadataPath, "utf8")));
      const conversations = toRecord(parsed?.conversations);
      if (parsed && conversations) {
        let changed = false;
        for (const key of Object.keys(conversations)) {
          if (normalizedIds.has(key.toLowerCase())) {
            delete conversations[key];
            changed = true;
          }
        }
        if (changed) {
          writeFileSync(metadataPath, JSON.stringify(parsed), "utf8");
        }
      }
    } catch {
      // Ignore cache update errors
    }
  }

  // Clean cache/last_conversations.json
  const lastConversationsPath = join(agyCliDir, "cache", "last_conversations.json");
  if (existsSync(lastConversationsPath)) {
    try {
      const parsed = toRecord(JSON.parse(readFileSync(lastConversationsPath, "utf8")));
      if (parsed) {
        let changed = false;
        for (const [workspaceKey, mappedId] of Object.entries(parsed)) {
          const idLower = typeof mappedId === "string" ? mappedId.toLowerCase() : "";
          if (idLower && normalizedIds.has(idLower)) {
            delete parsed[workspaceKey];
            changed = true;
          }
        }
        if (changed) {
          writeFileSync(lastConversationsPath, JSON.stringify(parsed, null, 2), "utf8");
        }
      }
    } catch {
      // Ignore last_conversations update errors
    }
  }
}

const pendingExitPurgeByHome = new Map<string, Set<string>>();
let exitPurgeListenerRegistered = false;

function flushScheduledAgyExitPurge(): void {
  exitPurgeListenerRegistered = false;
  const entries = Array.from(pendingExitPurgeByHome.entries());
  pendingExitPurgeByHome.clear();
  for (const [homeDir, ids] of entries) {
    purgeAgyConversationIndexesSync(ids, homeDir);
  }
}

/**
 * Registers a single deduplicated `process.once("exit")` handler to re-purge
 * SQLite summary/FTS indexes after any warm `agy acp` process flushes on SIGTERM.
 */
export function scheduleAgyIndexPurgeOnExit(
  idsToDelete: Iterable<string>,
  homeDirectory = homedir(),
): void {
  let bucket = pendingExitPurgeByHome.get(homeDirectory);
  let added = false;
  for (const id of idsToDelete) {
    const clean = id?.trim().toLowerCase();
    if (!clean || !UUID_REGEX.test(clean)) continue;
    if (!bucket) {
      bucket = new Set<string>();
      pendingExitPurgeByHome.set(homeDirectory, bucket);
    }
    bucket.add(clean);
    added = true;
  }

  if (added && !exitPurgeListenerRegistered) {
    exitPurgeListenerRegistered = true;
    process.once("exit", flushScheduledAgyExitPurge);
  }
}

const FLOCK_PROBE_SCRIPT = [
  "import fcntl, os, sys",
  "for p in sys.argv[1:]:",
  "    try:",
  "        fd = os.open(p, os.O_RDONLY)",
  "    except OSError:",
  "        continue",
  "    try:",
  "        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)",
  "        fcntl.flock(fd, fcntl.LOCK_UN)",
  "    except BlockingIOError:",
  "        print(p)",
  "    except OSError:",
  "        pass",
  "    finally:",
  "        os.close(fd)",
].join("\n");

/**
 * Detects which Antigravity conversation IDs currently hold an active OS flock
 * on `~/.gemini/antigravity-cli/presence/<cid>.lock` (indicating an open `agy`
 * process or another active Pi tab). Stale 0-byte `.lock` files left behind
 * after exit do not hold a flock and are NOT reported as locked.
 */
export async function findLockedAgyConversationIds(
  conversationIds: Iterable<string>,
  homeDirectory = homedir(),
): Promise<Set<string>> {
  const lockedIds = new Set<string>();
  if (process.platform === "win32") {
    return lockedIds;
  }

  const agyCliDir = join(homeDirectory, ".gemini", "antigravity-cli");
  const pathToCid = new Map<string, string>();
  for (const rawId of conversationIds) {
    const cid = rawId?.trim().toLowerCase();
    if (!cid || !UUID_REGEX.test(cid)) continue;
    const lockPath = join(agyCliDir, "presence", `${cid}.lock`);
    if (existsSync(lockPath)) {
      pathToCid.set(lockPath, cid);
    }
  }
  if (pathToCid.size === 0) {
    return lockedIds;
  }

  const lockPaths = Array.from(pathToCid.keys());
  const lockedPaths = await new Promise<string[]>((resolve) => {
    let settled = false;
    const finish = (paths: string[]): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(paths);
    };

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn("python3", ["-c", FLOCK_PROBE_SCRIPT, ...lockPaths], {
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
      });
    } catch {
      finish([]);
      return;
    }

    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // Ignore
      }
      finish([]);
    }, 2_000);
    timer.unref?.();

    const chunks: Buffer[] = [];
    child.stdout?.on("data", (chunk: unknown) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    });
    child.on("error", () => finish([]));
    child.on("close", (status) => {
      if (status !== 0) {
        finish([]);
        return;
      }
      const output = Buffer.concat(chunks).toString("utf8");
      finish(
        output
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean),
      );
    });
  });

  for (const lockPath of lockedPaths) {
    const cid = pathToCid.get(lockPath);
    if (cid) {
      lockedIds.add(cid);
    }
  }
  return lockedIds;
}

async function collectSwarmMemberConversationIds(
  conversationId: string,
  brainDir: string,
): Promise<string[]> {
  const membersPath = join(brainDir, conversationId, ".system_generated", "swarm", "members.json");
  try {
    const raw = await fs.readFile(membersPath, "utf8");
    const parsed = toRecord(JSON.parse(raw));
    const members = Array.isArray(parsed?.members) ? parsed.members : [];
    const seen = new Set<string>();
    for (const item of members) {
      const rec = toRecord(item);
      const rawCid =
        typeof rec?.conversation_id === "string"
          ? rec.conversation_id
          : typeof rec?.conversationId === "string"
            ? rec.conversationId
            : undefined;
      const cid = rawCid?.trim().toLowerCase();
      if (cid && UUID_REGEX.test(cid)) {
        seen.add(cid);
      }
    }
    return Array.from(seen);
  } catch {
    return [];
  }
}

/**
 * Deletes an Antigravity conversation and all its descendant subagent/swarm conversations:
 * - SQLite databases: ~/.gemini/antigravity-cli/conversations/<id>.db*, conversations_precompact/<id>.db*
 * - Metadata annotations: ~/.gemini/antigravity-cli/annotations/<id>.pbtxt
 * - Presence & implicit: ~/.gemini/antigravity-cli/presence/<id>.lock, implicit/<id>.pb
 * - Brain logs & tasks: ~/.gemini/antigravity-cli/brain/<id>
 * - Summary/FTS/parent DB & caches: ~/.gemini/antigravity-cli/conversation_summaries.db,
 *   cache/conversation_metadata.json, cache/last_conversations.json
 */
export async function deleteAgyConversation(
  conversationId: string,
  homeDirectory = homedir(),
): Promise<string[]> {
  if (!conversationId || !UUID_REGEX.test(conversationId)) return [];
  const agyCliDir = join(homeDirectory, ".gemini", "antigravity-cli");
  const summariesDbPath = join(agyCliDir, "conversation_summaries.db");

  const idsToDelete = new Set<string>();
  const queue: string[] = [conversationId.toLowerCase()];

  let summaryDb: DatabaseSync | undefined;
  if (existsSync(summariesDbPath)) {
    try {
      summaryDb = new DatabaseSync(summariesDbPath);
      summaryDb.exec("PRAGMA busy_timeout = 2000;");
    } catch {
      summaryDb = undefined;
    }
  }

  try {
    while (queue.length > 0 && idsToDelete.size < 256) {
      const current = queue.shift()!;
      if (idsToDelete.has(current)) continue;
      idsToDelete.add(current);

      const subagentsDir = join(agyCliDir, "brain", current, ".system_generated", "subagents");
      try {
        const files = await fs.readdir(subagentsDir);
        for (const file of files) {
          if (!file.endsWith(".json")) continue;
          const stem = file.slice(0, -5).toLowerCase();
          if (UUID_REGEX.test(stem) && !idsToDelete.has(stem)) {
            queue.push(stem);
          }
          try {
            const raw = await fs.readFile(join(subagentsDir, file), "utf8");
            const parsed = toRecord(JSON.parse(raw));
            const childId =
              typeof parsed?.conversationId === "string"
                ? parsed.conversationId.trim().toLowerCase()
                : undefined;
            if (childId && UUID_REGEX.test(childId) && !idsToDelete.has(childId)) {
              queue.push(childId);
            }
          } catch {
            // Ignore malformed subagent JSON
          }
        }
      } catch {
        // No subagents directory
      }

      const swarmChildren = await collectSwarmMemberConversationIds(
        current,
        join(agyCliDir, "brain"),
      );
      for (const childId of swarmChildren) {
        if (!idsToDelete.has(childId)) {
          queue.push(childId);
        }
      }

      if (summaryDb) {
        try {
          const rows = summaryDb
            .prepare(
              "SELECT conversation_id FROM conversation_summaries WHERE LOWER(parent_conversation_id) = ?",
            )
            .all(current) as Array<{ conversation_id?: string }>;
          for (const row of rows) {
            const childId = row.conversation_id?.trim().toLowerCase();
            if (childId && UUID_REGEX.test(childId) && !idsToDelete.has(childId)) {
              queue.push(childId);
            }
          }
        } catch {
          // Best-effort
        }
        try {
          const parentRows = summaryDb
            .prepare("SELECT conversation_id FROM conversation_parents WHERE LOWER(parent_id) = ?")
            .all(current) as Array<{ conversation_id?: string }>;
          for (const row of parentRows) {
            const childId = row.conversation_id?.trim().toLowerCase();
            if (childId && UUID_REGEX.test(childId) && !idsToDelete.has(childId)) {
              queue.push(childId);
            }
          }
        } catch {
          // Optional table on older agy versions
        }
      }
    }

  } finally {
    try {
      summaryDb?.close();
    } catch {
      // Ignore close errors
    }
  }

  const removals: string[] = [];
  for (const cid of idsToDelete) {
    removals.push(
      join(agyCliDir, "conversations", `${cid}.db`),
      join(agyCliDir, "conversations", `${cid}.db-wal`),
      join(agyCliDir, "conversations", `${cid}.db-shm`),
      join(agyCliDir, "conversations_precompact", `${cid}.db`),
      join(agyCliDir, "conversations_precompact", `${cid}.db-wal`),
      join(agyCliDir, "conversations_precompact", `${cid}.db-shm`),
      join(agyCliDir, "annotations", `${cid}.pbtxt`),
      join(agyCliDir, "presence", `${cid}.lock`),
      join(agyCliDir, "implicit", `${cid}.pb`),
      join(agyCliDir, "brain", cid),
    );
  }
  await Promise.all(
    removals.map((target) => fs.rm(target, { recursive: true, force: true }).catch(() => {})),
  );

  purgeAgyConversationIndexesSync(idsToDelete, homeDirectory);
  return Array.from(idsToDelete);
}

/**
 * Convenience helper to clean up all Antigravity conversations linked to a Pi session.
 */
export async function cleanupAgyConversationsForSession(
  ctx?: ExtensionContext,
  sessionFile?: string,
  homeDirectory = homedir(),
): Promise<string[]> {
  const ids = extractAgyConversationIds(ctx, sessionFile);
  for (const id of ids) {
    await deleteAgyConversation(id, homeDirectory);
  }
  return ids;
}
