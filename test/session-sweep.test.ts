import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (specifier === "@earendil-works/pi-coding-agent") {
        return {
          url:
            "data:text/javascript," +
            encodeURIComponent(
              "export const SessionManager = { list: async () => [], listAll: async () => [] };",
            ),
          shortCircuit: true,
        };
      }
      if (specifier === "@earendil-works/pi-tui") {
        return {
          url:
            "data:text/javascript," +
            encodeURIComponent(
              "export const matchesKey = (d, k) => d === k;" +
                "export const truncateToWidth = (t, w) => String(t).slice(0, w);" +
                "export const visibleWidth = (t) => String(t).length;",
            ),
          shortCircuit: true,
        };
      }
      throw error;
    }
  },
});

const {
  deleteAgyConversation,
  extractAgyConversationIds,
  purgeAgyConversationIndexesSync,
} = await import("../src/session-antigravity.ts");
const {
  flushScheduledSessionDeletionForQuit,
  scheduleSessionDeletionForQuit,
} = await import("../src/session-quit-shutdown.ts");
const {
  DROP_ARGUMENT_COMPLETIONS,
  SWEEP_ARGUMENT_COMPLETIONS,
  getMatchedCompletions,
} = await import("../src/argument-completions.ts");
const { sortSessionsNewestFirst } = await import("../src/session-sort.ts");
const { shortenPath } = await import("../src/session-format.ts");
const { ListPicker } = await import("../src/tui/list-picker-base.ts");
import type { KeybindingsLike } from "../src/tui/frame-helpers.ts";

test("extractAgyConversationIds respects sessionId ownership on forked sessions", async (t) => {
  const tmp = await mkdtemp(path.join(tmpdir(), "pi-session-sweep-fork-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));

  const parentSessionFile = path.join(tmp, "parent.jsonl");
  const forkedSessionFile = path.join(tmp, "forked.jsonl");
  const parentCid = "11111111-1111-4111-8111-111111111111";
  const forkedCid = "22222222-2222-4222-8222-222222222222";

  await writeFile(
    parentSessionFile,
    [
      JSON.stringify({ type: "session", version: 3, id: "parent-session-id" }),
      JSON.stringify({
        type: "custom",
        customType: "pi-agy-conversation-state",
        data: { sessionId: "parent-session-id", conversationId: parentCid },
      }),
    ].join("\n"),
    "utf8",
  );

  // Forked session right after /fork: contains copied parent entry with parent-session-id
  await writeFile(
    forkedSessionFile,
    [
      JSON.stringify({
        type: "session",
        version: 3,
        id: "forked-session-id",
        parentSession: parentSessionFile,
      }),
      JSON.stringify({
        type: "custom",
        customType: "pi-agy-conversation-state",
        data: { sessionId: "parent-session-id", conversationId: parentCid },
      }),
    ].join("\n"),
    "utf8",
  );

  assert.deepEqual(extractAgyConversationIds(undefined, parentSessionFile), [parentCid]);
  assert.deepEqual(extractAgyConversationIds(undefined, forkedSessionFile), []);

  // Also test with in-memory ctx.sessionManager for forked session before any new agy turn
  const fakeForkedCtx = {
    sessionManager: {
      getSessionId: () => "forked-session-id",
      getEntries: () => [
        {
          type: "custom",
          customType: "pi-agy-conversation-state",
          data: { sessionId: "parent-session-id", conversationId: parentCid },
        },
      ],
    },
  } as unknown as Parameters<typeof extractAgyConversationIds>[0];

  assert.deepEqual(extractAgyConversationIds(fakeForkedCtx, forkedSessionFile), []);

  // Once forked session runs its own turn, only forkedCid is returned
  await writeFile(
    forkedSessionFile,
    [
      JSON.stringify({
        type: "session",
        version: 3,
        id: "forked-session-id",
        parentSession: parentSessionFile,
      }),
      JSON.stringify({
        type: "custom",
        customType: "pi-agy-conversation-state",
        data: { sessionId: "parent-session-id", conversationId: parentCid },
      }),
      JSON.stringify({
        type: "custom",
        customType: "pi-agy-conversation-state",
        data: { sessionId: "forked-session-id", conversationId: forkedCid },
      }),
    ].join("\n"),
    "utf8",
  );

  assert.deepEqual(extractAgyConversationIds(undefined, forkedSessionFile), [forkedCid]);
});

test("deleteAgyConversation removes conversation files, subagent trees, SQLite summary rows, and caches", async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), "pi-session-sweep-agy-"));
  t.after(() => rm(home, { recursive: true, force: true }));

  const agyBase = path.join(home, ".gemini", "antigravity-cli");
  await mkdir(path.join(agyBase, "conversations"), { recursive: true });
  await mkdir(path.join(agyBase, "annotations"), { recursive: true });
  await mkdir(path.join(agyBase, "cache"), { recursive: true });

  const rootCid = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const subCid = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const keepCid = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

  for (const cid of [rootCid, subCid, keepCid]) {
    await writeFile(path.join(agyBase, "conversations", `${cid}.db`), "db", "utf8");
    await writeFile(path.join(agyBase, "annotations", `${cid}.pbtxt`), `title:"${cid}"`, "utf8");
    await mkdir(path.join(agyBase, "brain", cid), { recursive: true });
  }

  const subDir = path.join(agyBase, "brain", rootCid, ".system_generated", "subagents");
  await mkdir(subDir, { recursive: true });
  await writeFile(
    path.join(subDir, `${subCid}.json`),
    JSON.stringify({ conversationId: subCid }),
    "utf8",
  );

  const dbPath = path.join(agyBase, "conversation_summaries.db");
  const db = new DatabaseSync(dbPath);
  db.exec(
    "CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, parent_conversation_id TEXT, title TEXT)",
  );
  db.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?)").run(rootCid, null, "Root");
  db.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?)").run(subCid, rootCid, "Sub");
  db.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?)").run(keepCid, null, "Keep");
  db.close();

  await writeFile(
    path.join(agyBase, "cache", "conversation_metadata.json"),
    JSON.stringify({
      conversations: {
        [rootCid]: { summary: { Title: "Root" } },
        [subCid]: { summary: { Title: "Sub" } },
        [keepCid]: { summary: { Title: "Keep" } },
      },
    }),
    "utf8",
  );

  await deleteAgyConversation(rootCid, home);

  await assert.rejects(stat(path.join(agyBase, "conversations", `${rootCid}.db`)));
  await assert.rejects(stat(path.join(agyBase, "conversations", `${subCid}.db`)));
  assert.ok(await stat(path.join(agyBase, "conversations", `${keepCid}.db`)));

  const checkDb = new DatabaseSync(dbPath, { readOnly: true });
  const rows = checkDb
    .prepare("SELECT conversation_id FROM conversation_summaries")
    .all() as Array<{ conversation_id: string }>;
  checkDb.close();
  assert.deepEqual(rows.map((r) => r.conversation_id), [keepCid]);

  const meta = JSON.parse(
    await readFile(path.join(agyBase, "cache", "conversation_metadata.json"), "utf8"),
  ) as { conversations: Record<string, unknown> };
  assert.deepEqual(Object.keys(meta.conversations), [keepCid]);
});

test("argument completions and session sorting work as expected", () => {
  assert.equal(getMatchedCompletions("qu", DROP_ARGUMENT_COMPLETIONS)?.[0]?.value, "quit");
  assert.equal(getMatchedCompletions("al", SWEEP_ARGUMENT_COMPLETIONS)?.[0]?.value, "all");
  assert.equal(getMatchedCompletions("nonexistent", DROP_ARGUMENT_COMPLETIONS), null);

  const older = {
    id: "1",
    path: "/tmp/a.jsonl",
    cwd: "/tmp",
    created: new Date(1000),
    modified: new Date(1000),
    messageCount: 1,
    firstMessage: "older",
    allMessagesText: "older",
  };
  const newer = {
    id: "2",
    path: "/tmp/b.jsonl",
    cwd: "/tmp",
    created: new Date(2000),
    modified: new Date(2000),
    messageCount: 2,
    firstMessage: "newer",
    allMessagesText: "newer",
  };
  const sorted = sortSessionsNewestFirst([older, newer]);
  assert.equal(sorted[0]?.id, "2");
  assert.equal(sorted[1]?.id, "1");
});

test("shortenPath respects home directory boundaries and ListPicker honors Pi 1.5.0 viewport & keybindings", () => {
  assert.equal(shortenPath("/Users/alice", "/Users/alice"), "~");
  assert.equal(shortenPath("/Users/alice/work/repo", "/Users/alice"), "~/work/repo");
  assert.equal(shortenPath("/Users/alice2/work/repo", "/Users/alice"), "/Users/alice2/work/repo");

  class DummyPicker extends ListPicker {
    cancelled = false;
    confirmed = false;
    constructor(kb?: KeybindingsLike) {
      super({}, 20, () => {}, kb);
      this.prepareViewport(5);
    }
    get cursor(): number {
      return this.cursorIndex;
    }
    protected get itemCount(): number {
      return 12;
    }
    protected get minRenderHeight(): number {
      return 6;
    }
    protected onCancel(): void {
      this.cancelled = true;
    }
    protected handlePickerAction(data: string): void {
      if (this.keybindings?.matches(data, "tui.select.confirm")) {
        this.confirmed = true;
      }
    }
    render(): string[] {
      return [];
    }
  }

  const kb: KeybindingsLike = {
    matches: (data, action) =>
      (data === "CUSTOM_PGDN" && action === "tui.select.pageDown") ||
      (data === "CUSTOM_OK" && action === "tui.select.confirm") ||
      (data === "CUSTOM_ESC" && action === "tui.select.cancel"),
  };
  const picker = new DummyPicker(kb);
  assert.equal(picker.capturesViewportInput, true);
  picker.handleInput("CUSTOM_PGDN");
  assert.equal(picker.cursor, 4);
  picker.handleInput("CUSTOM_OK");
  assert.equal(picker.confirmed, true);
  picker.handleInput("CUSTOM_ESC");
  assert.equal(picker.cancelled, true);
});

test("flushScheduledSessionDeletionForQuit + purgeAgyConversationIndexesSync sweep ACP ghost summary rows independently", async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), "pi-session-sweep-quit-"));
  t.after(() => rm(home, { recursive: true, force: true }));

  const agyBase = path.join(home, ".gemini", "antigravity-cli");
  await mkdir(path.join(agyBase, "conversations"), { recursive: true });
  await mkdir(path.join(agyBase, "cache"), { recursive: true });

  const cid = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  const keepCid = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
  await writeFile(path.join(agyBase, "conversations", `${cid}.db`), "db", "utf8");

  const dbPath = path.join(agyBase, "conversation_summaries.db");
  const db = new DatabaseSync(dbPath);
  db.exec(
    "CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, parent_conversation_id TEXT, title TEXT)",
  );
  db.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?)").run(cid, null, "DropMe");
  db.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?)").run(keepCid, null, "KeepMe");
  db.close();

  const beforeListeners = new Set(process.listeners("exit"));
  scheduleSessionDeletionForQuit(undefined, [cid]);
  await flushScheduledSessionDeletionForQuit(
    { ui: { notify: () => {} } } as unknown as Parameters<typeof flushScheduledSessionDeletionForQuit>[0],
    { homeDirectory: home, registerProcessExitSweep: true },
  );

  const addedListeners = process
    .listeners("exit")
    .filter((fn) => !beforeListeners.has(fn));
  assert.equal(addedListeners.length, 1);

  // Simulate a later extension killing warm `agy acp`, which re-inserts a ghost summary row on SIGTERM
  const ghostDb = new DatabaseSync(dbPath);
  ghostDb.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?)").run(cid, null, "Ghost");
  ghostDb.close();

  // Trigger the registered exit listener (and remove it so test runner exit stays clean)
  process.removeListener("exit", addedListeners[0]!);
  addedListeners[0]!(0);

  const checkDb = new DatabaseSync(dbPath, { readOnly: true });
  const rows = checkDb
    .prepare("SELECT conversation_id FROM conversation_summaries")
    .all() as Array<{ conversation_id: string }>;
  checkDb.close();
  assert.deepEqual(rows.map((r) => r.conversation_id), [keepCid]);

  // Direct sync helper is also idempotent on empty/already-deleted sets
  purgeAgyConversationIndexesSync([cid], home);
});

test("extractAgyConversationIds ignores UUIDs mentioned inside message text when session header is missing", async (t) => {
  const tmp = await mkdtemp(path.join(tmpdir(), "pi-session-sweep-regex-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));

  const sessionFile = path.join(tmp, "headerless.jsonl");
  const mentionedCid = "99999999-9999-4999-8999-999999999999";

  // Headerless JSONL containing a tool result / unrelated custom entry that embeds a conversationId field
  await writeFile(
    sessionFile,
    [
      JSON.stringify({
        type: "message",
        message: {
          role: "toolResult",
          details: { conversationId: mentionedCid },
        },
      }),
      JSON.stringify({
        type: "custom",
        customType: "unrelated-extension",
        data: { conversationId: mentionedCid },
      }),
    ].join("\n"),
    "utf8",
  );

  assert.deepEqual(extractAgyConversationIds(undefined, sessionFile), []);
});

test("deleteAgyConversation cleans agy 1.5.26 swarm workers, precompact DBs, conversation_parents, and conversations_fts", async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), "pi-session-sweep-agy1526-"));
  t.after(() => rm(home, { recursive: true, force: true }));

  const agyBase = path.join(home, ".gemini", "antigravity-cli");
  await mkdir(path.join(agyBase, "conversations"), { recursive: true });
  await mkdir(path.join(agyBase, "conversations_precompact"), { recursive: true });
  await mkdir(path.join(agyBase, "annotations"), { recursive: true });
  await mkdir(path.join(agyBase, "cache"), { recursive: true });

  const rootCid = "11111111-1111-4111-8111-aaaaaaaaaaa1";
  const swarmWorkerCid = "22222222-2222-4222-8222-aaaaaaaaaaa2";
  const parentTableChildCid = "33333333-3333-4333-8333-aaaaaaaaaaa3";
  const keepCid = "44444444-4444-4444-8444-aaaaaaaaaaa4";

  for (const cid of [rootCid, swarmWorkerCid, parentTableChildCid, keepCid]) {
    await writeFile(path.join(agyBase, "conversations", `${cid}.db`), "db", "utf8");
    await writeFile(path.join(agyBase, "conversations_precompact", `${cid}.db`), "pre", "utf8");
    await writeFile(path.join(agyBase, "conversations_precompact", `${cid}.db-wal`), "wal", "utf8");
    await mkdir(path.join(agyBase, "brain", cid), { recursive: true });
  }

  // Swarm members roster pointing to swarmWorkerCid
  const swarmDir = path.join(agyBase, "brain", rootCid, ".system_generated", "swarm");
  await mkdir(swarmDir, { recursive: true });
  await writeFile(
    path.join(swarmDir, "members.json"),
    JSON.stringify({
      members: [{ name: "worker-1", conversation_id: swarmWorkerCid }],
    }),
    "utf8",
  );

  // SQLite DB with agy 1.5.26 tables: conversation_summaries, conversation_parents, conversations_fts
  const dbPath = path.join(agyBase, "conversation_summaries.db");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, parent_conversation_id TEXT, title TEXT);
    CREATE TABLE conversation_parents (conversation_id TEXT PRIMARY KEY, parent_id TEXT NOT NULL);
    CREATE VIRTUAL TABLE conversations_fts USING fts5(conversation_id UNINDEXED, title, searchable_text);
  `);
  for (const [cid, title] of [
    [rootCid, "Root"],
    [swarmWorkerCid, "SwarmWorker"],
    [parentTableChildCid, "ParentTableChild"],
    [keepCid, "Keep"],
  ] as const) {
    db.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?)").run(cid, null, title);
    db.prepare("INSERT INTO conversations_fts VALUES (?, ?, ?)").run(cid, title, `${title} body`);
  }
  db.prepare("INSERT INTO conversation_parents VALUES (?, ?)").run(parentTableChildCid, rootCid);
  db.close();

  const deletedIds = await deleteAgyConversation(rootCid, home);
  assert.deepEqual(
    new Set(deletedIds),
    new Set([rootCid, swarmWorkerCid, parentTableChildCid]),
  );

  await assert.rejects(stat(path.join(agyBase, "conversations", `${swarmWorkerCid}.db`)));
  await assert.rejects(stat(path.join(agyBase, "conversations", `${parentTableChildCid}.db`)));
  await assert.rejects(stat(path.join(agyBase, "conversations_precompact", `${rootCid}.db`)));
  await assert.rejects(stat(path.join(agyBase, "conversations_precompact", `${rootCid}.db-wal`)));
  assert.ok(await stat(path.join(agyBase, "conversations_precompact", `${keepCid}.db`)));

  const checkDb = new DatabaseSync(dbPath, { readOnly: true });
  const summaries = (
    checkDb.prepare("SELECT conversation_id FROM conversation_summaries").all() as Array<{
      conversation_id: string;
    }>
  ).map((r) => r.conversation_id);
  const ftsRows = (
    checkDb.prepare("SELECT conversation_id FROM conversations_fts").all() as Array<{
      conversation_id: string;
    }>
  ).map((r) => r.conversation_id);
  const parentRows = checkDb.prepare("SELECT conversation_id FROM conversation_parents").all();
  checkDb.close();

  assert.deepEqual(summaries, [keepCid]);
  assert.deepEqual(ftsRows, [keepCid]);
  assert.deepEqual(parentRows, []);
});

test("flushScheduledSessionDeletionForQuit skips deletion on non-quit shutdown reasons and preserves agy when .jsonl delete fails", async (t) => {
  const tmp = await mkdtemp(path.join(tmpdir(), "pi-session-sweep-shutdown-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));

  const sessionFile = path.join(tmp, "session.jsonl");
  const agyBase = path.join(tmp, ".gemini", "antigravity-cli");
  const cid = "55555555-5555-4555-8555-555555555555";
  await mkdir(path.join(agyBase, "conversations"), { recursive: true });
  await writeFile(path.join(agyBase, "conversations", `${cid}.db`), "db", "utf8");
  await writeFile(
    sessionFile,
    [
      JSON.stringify({ type: "session", version: 3, id: "sess-quit-guard" }),
      JSON.stringify({
        type: "custom",
        customType: "pi-agy-conversation-state",
        data: { sessionId: "sess-quit-guard", conversationId: cid },
      }),
    ].join("\n"),
    "utf8",
  );

  // 1. Non-quit shutdown (e.g. /reload) must cancel scheduled deletion without touching files
  scheduleSessionDeletionForQuit(sessionFile, [cid]);
  await flushScheduledSessionDeletionForQuit(
    { ui: { notify: () => {} } } as unknown as Parameters<typeof flushScheduledSessionDeletionForQuit>[0],
    {
      homeDirectory: tmp,
      registerProcessExitSweep: false,
      reason: "reload",
    } as Record<string, unknown>,
  );

  assert.ok(await stat(sessionFile));
  assert.ok(await stat(path.join(agyBase, "conversations", `${cid}.db`)));

  // 2. Subsequent quit shutdown after cancellation must also do nothing
  await flushScheduledSessionDeletionForQuit(
    { ui: { notify: () => {} } } as unknown as Parameters<typeof flushScheduledSessionDeletionForQuit>[0],
    {
      homeDirectory: tmp,
      registerProcessExitSweep: false,
      reason: "quit",
    } as Record<string, unknown>,
  );
  assert.ok(await stat(sessionFile));
  assert.ok(await stat(path.join(agyBase, "conversations", `${cid}.db`)));

  // 3. When .jsonl deletion fails during quit, agy conversation must NOT be deleted
  scheduleSessionDeletionForQuit(sessionFile, [cid]);
  await flushScheduledSessionDeletionForQuit(
    { ui: { notify: () => {} } } as unknown as Parameters<typeof flushScheduledSessionDeletionForQuit>[0],
    {
      homeDirectory: tmp,
      registerProcessExitSweep: false,
      reason: "quit",
      deleteSessionFile: async () => ({ ok: false, method: "unlink", error: "EACCES" }),
    } as Record<string, unknown>,
  );
  assert.ok(await stat(sessionFile));
  assert.ok(await stat(path.join(agyBase, "conversations", `${cid}.db`)));
});

test("deleteSelectedSessions deletes .jsonl before agy, aborts agy cleanup on .jsonl failure, and skips actively locked agy sessions", async (t) => {
  const { deleteSelectedSessions } = (await import("../src/session-sweep-command.ts")) as Record<
    string,
    unknown
  >;
  assert.equal(typeof deleteSelectedSessions, "function");

  const tmp = await mkdtemp(path.join(tmpdir(), "pi-session-sweep-batch-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));

  const makeSession = async (name: string, sid: string, cid: string) => {
    const filePath = path.join(tmp, `${name}.jsonl`);
    await writeFile(
      filePath,
      [
        JSON.stringify({ type: "session", version: 3, id: sid }),
        JSON.stringify({
          type: "custom",
          customType: "pi-agy-conversation-state",
          data: { sessionId: sid, conversationId: cid },
        }),
      ].join("\n"),
      "utf8",
    );
    return {
      id: sid,
      path: filePath,
      cwd: tmp,
      created: new Date(1000),
      modified: new Date(1000),
      messageCount: 1,
      firstMessage: name,
      allMessagesText: name,
    };
  };

  const cidOk = "66666666-6666-4666-8666-666666666661";
  const cidFail = "66666666-6666-4666-8666-666666666662";
  const cidLocked = "66666666-6666-4666-8666-666666666663";
  const sessOk = await makeSession("ok", "sess-ok", cidOk);
  const sessFail = await makeSession("fail", "sess-fail", cidFail);
  const sessLocked = await makeSession("locked", "sess-locked", cidLocked);

  const events: string[] = [];
  const fn = deleteSelectedSessions as (
    sessions: unknown[],
    current: string | undefined,
    options?: Record<string, unknown>,
  ) => Promise<{ deleted: Array<{ id: string }>; failed: Array<{ session: { id: string }; error: string }> }>;

  const result = await fn([sessOk, sessFail, sessLocked], undefined, {
    findLockedAgyConversationIds: async () => new Set([cidLocked]),
    deleteSessionFile: async (p: string) => {
      events.push(`deleteFile:${path.basename(p)}`);
      if (p === sessFail.path) {
        return { ok: false, method: "unlink", error: "disk busy" };
      }
      await rm(p, { force: true });
      return { ok: true, method: "trash" };
    },
    deleteAgyConversation: async (cid: string) => {
      events.push(`deleteAgy:${cid}`);
      return [cid];
    },
    registerExitSweep: false,
  });

  assert.deepEqual(
    result.deleted.map((s) => s.id),
    ["sess-ok"],
  );
  assert.deepEqual(
    result.failed.map((f) => f.session.id),
    ["sess-fail", "sess-locked"],
  );
  assert.match(result.failed[1]!.error, /active|lock/i);
  // Order guarantee: deleteFile happens BEFORE deleteAgy, and failed/locked never call deleteAgy
  assert.deepEqual(events, [
    "deleteFile:ok.jsonl",
    `deleteAgy:${cidOk}`,
    "deleteFile:fail.jsonl",
  ]);
});

test("handleSessionDropCommand refuses while agent is busy and uses withSession replacement context safely", async (t) => {
  const { handleSessionDropCommand } = await import("../src/session-drop-command.ts");
  const tmp = await mkdtemp(path.join(tmpdir(), "pi-session-sweep-drop-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));

  const oldFile = path.join(tmp, "old.jsonl");
  const cid = "77777777-7777-4777-8777-777777777777";
  await writeFile(
    oldFile,
    [
      JSON.stringify({ type: "session", version: 3, id: "sess-old" }),
      JSON.stringify({
        type: "custom",
        customType: "pi-agy-conversation-state",
        data: { sessionId: "sess-old", conversationId: cid },
      }),
    ].join("\n"),
    "utf8",
  );

  // 1. Busy session must be refused before confirming or deleting
  const notifications: Array<{ msg: string; level: string }> = [];
  let confirmCalled = false;
  await handleSessionDropCommand("", {
    hasUI: true,
    isIdle: () => false,
    sessionManager: {
      getSessionFile: () => oldFile,
      getSessionId: () => "sess-old",
      getEntries: () => [],
    },
    ui: {
      notify: (msg: string, level: string) => notifications.push({ msg, level }),
      confirm: async () => {
        confirmCalled = true;
        return true;
      },
    },
  } as unknown as Parameters<typeof handleSessionDropCommand>[1]);

  assert.equal(confirmCalled, false);
  assert.ok(notifications.some((n) => /busy|idle|running/i.test(n.msg)));
  assert.ok(await stat(oldFile));

  // 2. Idle drop with Pi 1.8+ `withSession`: old ctx throws after newSession(), must use replacementCtx!
  let oldCtxInvalidated = false;
  const replacementNotifications: string[] = [];
  const callOrder: string[] = [];
  await handleSessionDropCommand(
    "",
    {
      hasUI: true,
      isIdle: () => true,
      sessionManager: {
        getSessionFile: () => {
          if (oldCtxInvalidated) throw new Error("stale old ctx.sessionManager");
          return oldFile;
        },
        getSessionId: () => "sess-old",
        getEntries: () => [],
      },
      ui: {
        notify: (msg: string) => {
          if (oldCtxInvalidated) throw new Error("stale old ctx.ui");
          notifications.push({ msg, level: "info" });
        },
        confirm: async () => true,
      },
      newSession: async (opts?: { withSession?: (rctx: unknown) => Promise<void> }) => {
        oldCtxInvalidated = true;
        if (opts?.withSession) {
          await opts.withSession({
            sessionManager: { getSessionFile: () => path.join(tmp, "new.jsonl") },
            ui: { notify: (msg: string) => replacementNotifications.push(msg) },
          });
        }
        return { cancelled: false };
      },
    } as unknown as Parameters<typeof handleSessionDropCommand>[1],
    {
      deleteSessionFile: async (p: string) => {
        callOrder.push(`deleteFile:${path.basename(p)}`);
        await rm(p, { force: true });
        return { ok: true, method: "trash" as const };
      },
      deleteAgyConversation: async (id: string) => {
        callOrder.push(`deleteAgy:${id}`);
        return [id];
      },
      registerExitSweep: false,
    } as Record<string, unknown>,
  );

  assert.deepEqual(callOrder, ["deleteFile:old.jsonl", `deleteAgy:${cid}`]);
  assert.ok(replacementNotifications.some((m) => /Started a new session/i.test(m)));
});

test("findLockedAgyConversationIds detects active OS flock without false positives on stale locks, and scheduleAgyIndexPurgeOnExit deduplicates exit listeners", async (t) => {
  const { spawn } = await import("node:child_process");
  const mod = (await import("../src/session-antigravity.ts")) as Record<string, unknown>;
  assert.equal(typeof mod.findLockedAgyConversationIds, "function");
  assert.equal(typeof mod.scheduleAgyIndexPurgeOnExit, "function");

  const home = await mkdtemp(path.join(tmpdir(), "pi-session-sweep-lock-"));
  t.after(() => rm(home, { recursive: true, force: true }));

  const presenceDir = path.join(home, ".gemini", "antigravity-cli", "presence");
  await mkdir(presenceDir, { recursive: true });
  const activeCid = "88888888-8888-4888-8888-888888888881";
  const staleCid = "88888888-8888-4888-8888-888888888882";
  const activeLock = path.join(presenceDir, `${activeCid}.lock`);
  const staleLock = path.join(presenceDir, `${staleCid}.lock`);
  await writeFile(activeLock, "", "utf8");
  await writeFile(staleLock, "", "utf8");

  // Hold a real OS flock in a child process on POSIX
  const holder = spawn(
    "python3",
    [
      "-c",
      "import fcntl, os, sys, time\nfd=os.open(sys.argv[1], os.O_RDWR)\nfcntl.flock(fd, fcntl.LOCK_EX)\nprint('LOCKED', flush=True)\ntime.sleep(30)\n",
      activeLock,
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  t.after(() => {
    try {
      holder.kill("SIGKILL");
    } catch {
      // ignore
    }
  });

  await new Promise<void>((resolve, reject) => {
    let out = "";
    holder.stdout.on("data", (chunk) => {
      out += chunk.toString("utf8");
      if (out.includes("LOCKED")) resolve();
    });
    holder.on("error", reject);
    holder.on("exit", (code) => reject(new Error(`lock holder exited early: ${code}`)));
  });

  const findLocked = mod.findLockedAgyConversationIds as (
    ids: Iterable<string>,
    homeDir?: string,
  ) => Promise<Set<string>>;
  const locked = await findLocked([activeCid, staleCid], home);
  assert.deepEqual(Array.from(locked), [activeCid]);

  // Verify repeated exit sweep scheduling attaches only ONE process exit listener
  const before = new Set(process.listeners("exit"));
  const scheduleExit = mod.scheduleAgyIndexPurgeOnExit as (
    ids: Iterable<string>,
    homeDir?: string,
  ) => void;
  scheduleExit([activeCid], home);
  scheduleExit([staleCid], home);
  const added = process.listeners("exit").filter((fn) => !before.has(fn));
  assert.equal(added.length, 1);
  // Clean up listener by invoking it (home has no summaries db so it's a safe no-op)
  process.removeListener("exit", added[0]!);
  added[0]!(0);
});

test("purgeAgyConversationIndexesSync strips jetbox_summaries_proto.pb entries and optimizes FTS5 tombstones", async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), "pi-session-sweep-proto-"));
  t.after(() => rm(home, { recursive: true, force: true }));

  const agyCliDir = path.join(home, ".gemini", "antigravity-cli");
  await mkdir(agyCliDir, { recursive: true });

  const keepId = "11111111-1111-4111-8111-111111111111";
  const dropId1 = "22222222-2222-4222-8222-222222222222";
  const dropId2 = "33333333-3333-4333-8333-333333333333";

  const encodeVarint = (value: number): Buffer => {
    const bytes: number[] = [];
    let v = value >>> 0;
    while (v >= 0x80) {
      bytes.push((v & 0x7f) | 0x80);
      v >>>= 7;
    }
    bytes.push(v);
    return Buffer.from(bytes);
  };
  const encodeLD = (fieldNum: number, body: Buffer): Buffer =>
    Buffer.concat([encodeVarint((fieldNum << 3) | 2), encodeVarint(body.length), body]);
  const mapEntry = (id: string, payload: string): Buffer =>
    encodeLD(
      1,
      Buffer.concat([
        encodeLD(1, Buffer.from(id, "utf8")),
        encodeLD(2, Buffer.from(payload, "utf8")),
      ]),
    );
  const unknownField = Buffer.concat([encodeVarint((9 << 3) | 0), encodeVarint(77)]);

  const protoPath = path.join(agyCliDir, "jetbox_summaries_proto.pb");
  await writeFile(
    protoPath,
    Buffer.concat([
      mapEntry(keepId, "keep-summary-payload"),
      mapEntry(dropId1, "drop-1-payload-" + "a".repeat(300)),
      mapEntry(dropId2, "drop-2-payload-" + "b".repeat(300)),
      unknownField,
    ]),
  );

  // Build real FTS5 conversation_summaries.db with multiple separate segments so tombstones exist before optimize
  const summariesDbPath = path.join(agyCliDir, "conversation_summaries.db");
  const db = new DatabaseSync(summariesDbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, parent_conversation_id TEXT);
    CREATE VIRTUAL TABLE conversations_fts USING fts5(conversation_id UNINDEXED, content);
    CREATE TABLE conversation_parents (conversation_id TEXT, parent_id TEXT);
  `);
  const insSum = db.prepare(
    "INSERT INTO conversation_summaries (conversation_id, parent_conversation_id) VALUES (?, ?)",
  );
  const insFts = db.prepare("INSERT INTO conversations_fts (conversation_id, content) VALUES (?, ?)");
  insSum.run(keepId, "");
  insFts.run(keepId, "keepterm alpha");
  for (let i = 0; i < 12; i++) {
    insFts.run(dropId1, `dropterm1_${i} ${"junkword ".repeat(30)}`);
    insFts.run(dropId2, `dropterm2_${i} ${"otherjunk ".repeat(30)}`);
  }
  insSum.run(dropId1, "");
  insSum.run(dropId2, dropId1);
  db.close();

  const beforeProtoSize = (await stat(protoPath)).size;
  purgeAgyConversationIndexesSync([dropId1, dropId2], home);

  // 1. jetbox_summaries_proto.pb stripped dropId1 & dropId2 while preserving keepId and unknownField.
  const afterProto = await readFile(protoPath);
  assert.ok(afterProto.length < beforeProtoSize);
  assert.ok(afterProto.includes(keepId));
  assert.ok(!afterProto.includes(dropId1));
  assert.ok(!afterProto.includes(dropId2));
  assert.ok(afterProto.subarray(afterProto.length - unknownField.length).equals(unknownField));

  // 2. Re-running for an absent ID does not touch proto mtime.
  const mtimeBeforeNoop = (await stat(protoPath)).mtimeMs;
  purgeAgyConversationIndexesSync(["99999999-9999-4999-8999-999999999999"], home);
  assert.equal((await stat(protoPath)).mtimeMs, mtimeBeforeNoop);

  // 3. FTS5 table removed dropped chunks and optimized away tombstone b-tree segments.
  const verifyDb = new DatabaseSync(summariesDbPath, { readOnly: true });
  try {
    const remainingSums = verifyDb
      .prepare("SELECT conversation_id FROM conversation_summaries")
      .all() as Array<{ conversation_id: string }>;
    assert.deepEqual(
      remainingSums.map((r) => r.conversation_id),
      [keepId],
    );
    const remainingFts = verifyDb
      .prepare("SELECT COUNT(*) AS c FROM conversations_fts")
      .get() as { c: number };
    assert.equal(remainingFts.c, 1);
    // After FTS5 'optimize', structure has 1 merged b-tree level (only a few blocks, no dead 'junkword' blocks)
    const ftsDataCount = verifyDb
      .prepare("SELECT COUNT(*) AS c FROM conversations_fts_data")
      .get() as { c: number };
    assert.ok(
      ftsDataCount.c <= 4,
      `expected FTS5 optimize to compact conversations_fts_data to <=4 blocks, got ${ftsDataCount.c}`,
    );
    assert.equal(
      (verifyDb.prepare("PRAGMA integrity_check").get() as { integrity_check: string })
        .integrity_check,
      "ok",
    );
  } finally {
    verifyDb.close();
  }
});

