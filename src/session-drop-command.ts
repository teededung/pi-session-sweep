import { basename } from "node:path";

import type { ExtensionCommandContext, SessionManager } from "@earendil-works/pi-coding-agent";

import { DROP_COMMAND, DROP_ALIAS_COMMAND } from "./constants.ts";
import {
  getMatchedCompletions,
  DROP_ARGUMENT_COMPLETIONS,
  type CommandCompletion,
} from "./argument-completions.ts";
import {
  resolveTargetAgentForDrop,
  type SelectableAgent,
} from "./agent-target.ts";
import { extractPersistedActiveAgentNameFromEntries } from "./session-agent.ts";
import { deleteSessionFile } from "./session-delete.ts";
import { appendActiveAgentSessionEntry } from "./session-entry.ts";
import { getErrorMessage } from "./error-utils.ts";
import {
  clearScheduledSessionDeletionForQuit,
  scheduleSessionDeletionForQuit,
} from "./session-quit-shutdown.ts";
import {
  deleteAgyConversation,
  extractAgyConversationIds,
  scheduleAgyIndexPurgeOnExit,
} from "./session-antigravity.ts";

type DropMode = "fresh" | "quit" | "agent" | "sweep";

interface ParsedArgs {
  help: boolean;
  mode: DropMode;
  targetAgentName?: string;
  sweepScope?: "current" | "all";
  error?: string;
}

type DeleteSessionFileFn = typeof deleteSessionFile;
type DeleteAgyConversationFn = typeof deleteAgyConversation;

export interface SessionDropCommandOptions {
  deleteSessionFile?: DeleteSessionFileFn;
  deleteAgyConversation?: DeleteAgyConversationFn;
  homeDirectory?: string;
  registerExitSweep?: boolean;
}

function dropUsage(): string {
  return [
    `Usage: /${DROP_COMMAND} (alias: /${DROP_ALIAS_COMMAND})`,
    `       /${DROP_COMMAND} quit`,
    `       /${DROP_COMMAND} agent [name]`,
    `       /${DROP_COMMAND} list | all`,
    `       /${DROP_COMMAND} help`,
  ].join("\n");
}

function getSessionLabel(sessionPath: string): string {
  const fileName = basename(sessionPath).trim();
  return fileName.length > 0 ? fileName : sessionPath;
}

function parseDropArgs(args: string): ParsedArgs {
  const trimmed = args.trim();
  if (!trimmed) {
    return { help: false, mode: "fresh" };
  }

  const parts = trimmed.split(/\s+/);
  const command = parts[0]?.toLowerCase();
  if (!command) {
    return { help: false, mode: "fresh" };
  }

  if (command === "help") {
    return { help: true, mode: "fresh" };
  }

  if (command === "quit" || command === "exit" || command === "q") {
    return parts.length === 1
      ? { help: false, mode: "quit" }
      : {
          help: false,
          mode: "quit",
          error: `/${DROP_COMMAND} quit does not accept additional arguments.`,
        };
  }

  if (command === "agent") {
    return {
      help: false,
      mode: "agent",
      targetAgentName: parts.length > 1 ? parts.slice(1).join(" ") : undefined,
    };
  }

  if (command === "list" || command === "pick" || command === "current") {
    return { help: false, mode: "sweep", sweepScope: "current" };
  }

  if (command === "all") {
    return { help: false, mode: "sweep", sweepScope: "all" };
  }

  return {
    help: false,
    mode: "fresh",
    error: `Unknown argument: ${trimmed}`,
  };
}

function buildFreshConfirmationMessage(
  previousSessionFile: string | undefined,
  agyIds: string[] = [],
): string {
  if (!previousSessionFile && agyIds.length === 0) {
    return "This will start a new session. The current session is not persisted yet, so there is no session file to delete.";
  }

  const parts = [
    "This will start a new session and permanently remove the current session from your session history.",
  ];

  if (previousSessionFile) {
    parts.push("", `Current session: ${getSessionLabel(previousSessionFile)}`);
  }

  if (agyIds.length > 0) {
    parts.push(`Antigravity conversation: ${agyIds.join(", ")}`);
  }

  parts.push(
    "",
    agyIds.length > 0
      ? "Pi will try moving the session file to trash first (falling back to permanent delete if trash is unavailable). Linked Antigravity conversations are deleted permanently."
      : "Pi will try moving files to trash first, then permanently delete them if trash is unavailable.",
  );

  return parts.join("\n");
}

function buildQuitConfirmationMessage(
  previousSessionFile: string | undefined,
  agyIds: string[] = [],
): string {
  if (!previousSessionFile && agyIds.length === 0) {
    return "This will quit Pi immediately. The current session is not persisted yet, so there is no session file to delete first.";
  }

  const parts = [
    "This will permanently remove the current session and then quit Pi immediately.",
  ];

  if (previousSessionFile) {
    parts.push("", `Current session: ${getSessionLabel(previousSessionFile)}`);
  }

  if (agyIds.length > 0) {
    parts.push(`Antigravity conversation: ${agyIds.join(", ")}`);
  }

  parts.push(
    "",
    agyIds.length > 0
      ? "Pi will try moving the session file to trash first (falling back to permanent delete if trash is unavailable). Linked Antigravity conversations are deleted permanently."
      : "Pi will try moving files to trash first, then permanently delete them if trash is unavailable.",
  );

  return parts.join("\n");
}

function buildAgentConfirmationMessage(
  previousSessionFile: string | undefined,
  targetAgent: SelectableAgent,
  agyIds: string[] = [],
): string {
  if (!previousSessionFile && agyIds.length === 0) {
    return [
      `This will start a new session with agent '${targetAgent.name}'.`,
      "",
      "The current session is not persisted yet, so there is no session file to delete.",
    ].join("\n");
  }

  const parts = [
    `This will start a new session with agent '${targetAgent.name}' and remove the current session from history.`,
    "",
  ];

  if (previousSessionFile) {
    parts.push(`Current session: ${getSessionLabel(previousSessionFile)}`);
  }

  if (agyIds.length > 0) {
    parts.push(`Antigravity conversation: ${agyIds.join(", ")}`);
  }

  parts.push(
    `Target agent: ${targetAgent.name}`,
    "",
    agyIds.length > 0
      ? "Pi will try moving the old session to trash first (falling back to permanent delete if trash is unavailable). Linked Antigravity conversations are deleted permanently."
      : "Pi will try moving the old session to trash first, then permanently delete it if trash is unavailable.",
  );

  return parts.join("\n");
}

type PostSwitchContext = Pick<ExtensionCommandContext, "sessionManager" | "ui">;

async function deletePreviousSessionAfterSwitch(
  ctx: PostSwitchContext,
  previousSessionFile: string | undefined,
  deleteSessionFileFn: DeleteSessionFileFn,
): Promise<boolean> {
  if (!previousSessionFile) {
    ctx.ui.notify(
      "Started a new session. Previous session was not persisted, so nothing was deleted.",
      "info",
    );
    return true;
  }

  const currentSessionFile = ctx.sessionManager.getSessionFile();
  if (currentSessionFile && currentSessionFile === previousSessionFile) {
    ctx.ui.notify(
      "Started session appears to match the previous session path; skipped deleting it for safety.",
      "warning",
    );
    return false;
  }

  try {
    const deleteResult = await deleteSessionFileFn(previousSessionFile);
    if (!deleteResult.ok) {
      ctx.ui.notify(
        `Started a new session, but failed to delete the previous session: ${deleteResult.error}`,
        "warning",
      );
      return false;
    }

    const methodLabel = deleteResult.method === "trash" ? "moved to trash" : "permanently deleted";
    ctx.ui.notify(
      `Started a new session and ${methodLabel} the previous session (${getSessionLabel(previousSessionFile)}).`,
      "info",
    );
    return true;
  } catch (error) {
    ctx.ui.notify(
      `Started a new session, but failed to delete the previous session: ${getErrorMessage(error)}`,
      "warning",
    );
    return false;
  }
}

async function cleanupDroppedSessionAfterSwitch(
  ctx: PostSwitchContext,
  previousSessionFile: string | undefined,
  agyIds: string[],
  options: SessionDropCommandOptions,
): Promise<void> {
  const deleteSessionFileFn = options.deleteSessionFile ?? deleteSessionFile;
  const deleteAgyConversationFn = options.deleteAgyConversation ?? deleteAgyConversation;
  const deletedSessionOk = await deletePreviousSessionAfterSwitch(
    ctx,
    previousSessionFile,
    deleteSessionFileFn,
  );
  if (!deletedSessionOk) {
    return;
  }

  const allDeletedAgyIds = new Set<string>();
  for (const cid of agyIds) {
    try {
      const removed = await deleteAgyConversationFn(cid, options.homeDirectory);
      for (const id of removed) {
        allDeletedAgyIds.add(id);
      }
    } catch {
      // Best-effort Antigravity cleanup
    }
  }

  if (allDeletedAgyIds.size > 0 && options.registerExitSweep !== false) {
    scheduleAgyIndexPurgeOnExit(allDeletedAgyIds, options.homeDirectory);
  }
}

type NewSessionOptionsWithReplacement = {
  setup?: (sessionManager: SessionManager) => Promise<void>;
  withSession?: (ctx: PostSwitchContext) => Promise<void>;
};

async function startNewSession(
  ctx: ExtensionCommandContext,
  setup: ((sessionManager: SessionManager) => Promise<void>) | undefined,
  failureMessagePrefix: string,
  withSession?: (ctx: PostSwitchContext) => Promise<void>,
): Promise<{ cancelled: boolean }> {
  try {
    const newSessionFn = ctx.newSession as (
      options?: NewSessionOptionsWithReplacement,
    ) => Promise<{ cancelled: boolean }>;
    const sessionOptions: NewSessionOptionsWithReplacement | undefined =
      setup || withSession
        ? {
            ...(setup ? { setup } : {}),
            ...(withSession ? { withSession } : {}),
          }
        : undefined;
    const newSessionResult = await newSessionFn.call(ctx, sessionOptions);
    if (newSessionResult.cancelled) {
      ctx.ui.notify("New session cancelled.", "info");
      return { cancelled: true };
    }
    return { cancelled: false };
  } catch (error) {
    ctx.ui.notify(`${failureMessagePrefix}: ${getErrorMessage(error)}`, "error");
    return { cancelled: true };
  }
}

async function startFreshSession(
  ctx: ExtensionCommandContext,
  previousSessionFile: string | undefined,
  agyIds: string[],
  options: SessionDropCommandOptions,
): Promise<void> {
  let postSwitchHandled = false;
  const result = await startNewSession(
    ctx,
    undefined,
    "Failed to start a new session",
    async (replacementCtx) => {
      postSwitchHandled = true;
      await cleanupDroppedSessionAfterSwitch(replacementCtx, previousSessionFile, agyIds, options);
    },
  );
  if (result.cancelled || postSwitchHandled) {
    return;
  }

  // Fallback for older Pi builds that do not invoke `withSession`
  await cleanupDroppedSessionAfterSwitch(ctx, previousSessionFile, agyIds, options);
}

async function startAgentTargetSession(
  ctx: ExtensionCommandContext,
  previousSessionFile: string | undefined,
  targetAgent: SelectableAgent,
  agyIds: string[],
  options: SessionDropCommandOptions,
): Promise<void> {
  let postSwitchHandled = false;
  const result = await startNewSession(
    ctx,
    async (sessionManager) => appendActiveAgentSessionEntry(sessionManager, targetAgent.name),
    `Failed to start a new session for agent '${targetAgent.name}'`,
    async (replacementCtx) => {
      postSwitchHandled = true;
      await cleanupDroppedSessionAfterSwitch(replacementCtx, previousSessionFile, agyIds, options);
    },
  );
  if (result.cancelled || postSwitchHandled) {
    return;
  }

  // Fallback for older Pi builds that do not invoke `withSession`
  await cleanupDroppedSessionAfterSwitch(ctx, previousSessionFile, agyIds, options);
}

async function requestGracefulQuit(
  ctx: ExtensionCommandContext,
  previousSessionFile: string | undefined,
  agyIds: string[] = [],
): Promise<void> {
  const shutdown = (ctx as ExtensionCommandContext & {
    shutdown?: () => Promise<void> | void;
  }).shutdown;

  if (typeof shutdown !== "function") {
    ctx.ui.notify(
      `Graceful shutdown is unavailable in this Pi build. Update Pi to use /${DROP_COMMAND} quit safely.`,
      "warning",
    );
    return;
  }

  scheduleSessionDeletionForQuit(previousSessionFile, agyIds);

  try {
    await Promise.resolve(shutdown.call(ctx));
  } catch (error) {
    clearScheduledSessionDeletionForQuit();
    ctx.ui.notify(`Failed to quit Pi gracefully: ${getErrorMessage(error)}`, "error");
  }
}

export function getSessionDropArgumentCompletions(
  argumentPrefix: string,
): CommandCompletion[] | null {
  return getMatchedCompletions(argumentPrefix, DROP_ARGUMENT_COMPLETIONS);
}

export async function handleSessionDropCommand(
  args: string,
  ctx: ExtensionCommandContext,
  options: SessionDropCommandOptions = {},
): Promise<void> {
  const parsed = parseDropArgs(args);
  if (parsed.help) {
    ctx.ui.notify(dropUsage(), "info");
    return;
  }

  if (parsed.error) {
    ctx.ui.notify(`${parsed.error}\n${dropUsage()}`, "warning");
    return;
  }

  if (parsed.mode === "sweep") {
    const { handleSessionSweepCommand } = await import("./session-sweep-command.ts");
    await handleSessionSweepCommand(parsed.sweepScope ?? "current", ctx);
    return;
  }

  if (!ctx.hasUI) {
    ctx.ui.notify(`/${DROP_COMMAND} requires interactive TUI mode.`, "warning");
    return;
  }

  if (typeof ctx.isIdle === "function" && !ctx.isIdle()) {
    ctx.ui.notify(
      `Cannot run /${DROP_COMMAND} while the agent is busy. Wait for the current turn to finish or abort it first.`,
      "warning",
    );
    return;
  }

  const previousSessionFile = ctx.sessionManager.getSessionFile();
  const agyIds = extractAgyConversationIds(ctx, previousSessionFile);

  if (parsed.mode === "fresh") {
    const confirmed = await ctx.ui.confirm(
      "Drop current session and start fresh",
      buildFreshConfirmationMessage(previousSessionFile, agyIds),
    );

    if (!confirmed) {
      ctx.ui.notify(`/${DROP_COMMAND} cancelled.`, "info");
      return;
    }

    await startFreshSession(ctx, previousSessionFile, agyIds, options);
    return;
  }

  if (parsed.mode === "quit") {
    const confirmed = await ctx.ui.confirm(
      "Drop current session and quit Pi",
      buildQuitConfirmationMessage(previousSessionFile, agyIds),
    );

    if (!confirmed) {
      ctx.ui.notify(`/${DROP_COMMAND} quit cancelled.`, "info");
      return;
    }

    await requestGracefulQuit(ctx, previousSessionFile, agyIds);
    return;
  }

  const currentAgentName =
    extractPersistedActiveAgentNameFromEntries(ctx.sessionManager.getEntries()) ?? null;
  const targetAgent = await resolveTargetAgentForDrop(
    ctx,
    parsed.targetAgentName,
    currentAgentName,
  );

  if (targetAgent === null) {
    ctx.ui.notify(`/${DROP_COMMAND} agent cancelled.`, "info");
    return;
  }

  if (!targetAgent) {
    return;
  }

  const confirmed = await ctx.ui.confirm(
    `Start a new '${targetAgent.name}' session`,
    buildAgentConfirmationMessage(previousSessionFile, targetAgent, agyIds),
  );

  if (!confirmed) {
    ctx.ui.notify(`/${DROP_COMMAND} agent cancelled.`, "info");
    return;
  }

  await startAgentTargetSession(ctx, previousSessionFile, targetAgent, agyIds, options);
}
