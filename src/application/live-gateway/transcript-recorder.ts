import { mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { Logger } from "../../logger.js";

export interface TranscriptTurn {
  at: string;
  role: "user" | "assistant";
  text: string;
}

export interface TranscriptSessionHeader {
  kind: "session";
  gateway: "hermes-live";
  sessionId: string;
  mode: string;
  chatId?: string;
  chatTitle?: string;
  startedAt: string;
  endedAt?: string;
  turns?: number;
}

export interface TranscriptRecorderOptions {
  dir: string;
  sessionId: string;
  logger: Logger;
  now?: () => Date;
  maxTurns?: number;
}

const MAX_TURNS = 2_000;
const MAX_ASSISTANT_BUFFER_CHARS = 100_000;
const FLUSH_DEBOUNCE_MS = 1_000;
const FILE_ID_CHARS = 12;

function compactTimestamp(date: Date): string {
  return date.toISOString().replace(/:/gu, "-").replace(/\..*$/u, "");
}

function safeFileComponent(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9]/gu, "");
  return cleaned.slice(-FILE_ID_CHARS) || "session";
}

/**
 * Persists a voice session's user/assistant transcript into the gateway state
 * volume. The recorder only ever sees normalized text events that the session
 * already validated, so it cannot corrupt the realtime path: every failure is
 * logged and swallowed. Files are written atomically (tmp + rename) and are
 * safe to rewrite while the session is live; a final flush happens on close.
 */
export class TranscriptRecorder {
  private readonly startedAt: Date;
  private readonly fileName: string;
  private readonly maxTurns: number;
  private readonly now: () => Date;
  private readonly turns: TranscriptTurn[] = [];
  private pendingAssistant = "";
  private mode = "unbound";
  private chatId?: string;
  private chatTitle?: string;
  private endedAt?: string;
  private flushTimer?: ReturnType<typeof setTimeout>;
  private flushing: Promise<void> = Promise.resolve();
  private writeFailed = false;

  constructor(private readonly options: TranscriptRecorderOptions) {
    this.now = options.now ?? (() => new Date());
    this.maxTurns = options.maxTurns ?? MAX_TURNS;
    this.startedAt = this.now();
    this.fileName = `${compactTimestamp(this.startedAt)}_${safeFileComponent(options.sessionId)}.jsonl`;
  }

  get file(): string {
    return join(this.options.dir, this.fileName);
  }

  bindConversation(mode: string, chatId?: string, chatTitle?: string): void {
    this.mode = mode;
    if (chatId) this.chatId = chatId;
    if (chatTitle) this.chatTitle = chatTitle;
  }

  /** Record one normalized text event from the session's model-event path. */
  record(event: { speaker?: string; text: string; final?: boolean }): void {
    const text = event.text.trim();
    if (text.length === 0) return;
    const speaker = event.speaker === "user" ? "user" : "assistant";
    try {
      if (speaker === "user") {
        if (event.final !== true) return; // interim STT deltas are not turns
        this.flushPendingAssistant();
        this.pushTurn("user", text);
        this.scheduleFlush();
        return;
      }
      if (event.final === true) {
        // The provider's done-transcript is the authoritative full text.
        this.pushTurn("assistant", text);
        this.pendingAssistant = "";
        this.scheduleFlush();
        return;
      }
      if (this.pendingAssistant.length < MAX_ASSISTANT_BUFFER_CHARS) {
        this.pendingAssistant += text;
      }
    } catch (error) {
      this.options.logger.warn("transcript record failed", {
        sessionId: this.options.sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** Final flush; called once when the voice session closes. */
  async close(): Promise<void> {
    if (this.flushTimer !== undefined) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    this.endedAt = this.now().toISOString();
    await this.write();
  }

  private flushPendingAssistant(): void {
    const text = this.pendingAssistant.trim();
    this.pendingAssistant = "";
    if (text.length > 0) this.pushTurn("assistant", text);
  }

  private pushTurn(role: TranscriptTurn["role"], text: string): void {
    if (this.turns.length >= this.maxTurns) return;
    this.turns.push({ at: this.now().toISOString(), role, text });
  }

  private scheduleFlush(): void {
    if (this.flushTimer !== undefined || this.writeFailed) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      void this.write();
    }, FLUSH_DEBOUNCE_MS);
    this.flushTimer.unref?.();
  }

  private async write(): Promise<void> {
    this.flushing = this.flushing.then(() => this.writeNow()).catch(() => undefined);
    return this.flushing;
  }

  private async writeNow(): Promise<void> {
    const header: TranscriptSessionHeader = {
      kind: "session",
      gateway: "hermes-live",
      sessionId: this.options.sessionId,
      mode: this.mode,
      ...(this.chatId ? { chatId: this.chatId } : {}),
      ...(this.chatTitle ? { chatTitle: this.chatTitle } : {}),
      startedAt: this.startedAt.toISOString(),
      ...(this.endedAt ? { endedAt: this.endedAt } : {}),
      turns: this.turns.length + (this.pendingAssistant.trim().length > 0 ? 1 : 0),
    };
    const lines = [JSON.stringify(header)];
    const turns = [...this.turns];
    const pending = this.pendingAssistant.trim();
    if (pending.length > 0 && turns.length < this.maxTurns) {
      turns.push({ at: this.endedAt ?? this.now().toISOString(), role: "assistant", text: pending });
    }
    for (const turn of turns) lines.push(JSON.stringify({ kind: "turn", ...turn }));

    const jsonl = `${lines.join("\n")}\n`;
    const markdown = renderMarkdown(header, turns);
    const dir = this.options.dir;
    const tmpJsonl = `${this.file}.tmp`;
    const tmpMarkdown = `${this.file.replace(/\.jsonl$/u, ".md")}.tmp`;
    try {
      if (!isAbsolute(dir)) throw new Error("transcript directory must be absolute");
      await mkdir(dir, { recursive: true });
      await writeFile(tmpJsonl, jsonl, "utf8");
      await rename(tmpJsonl, this.file);
      await writeFile(tmpMarkdown, markdown, "utf8");
      await rename(tmpMarkdown, this.file.replace(/\.jsonl$/u, ".md"));
      this.writeFailed = false;
    } catch (error) {
      this.writeFailed = true;
      this.options.logger.warn("transcript write failed", {
        sessionId: this.options.sessionId,
        file: this.fileName,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

function renderMarkdown(header: TranscriptSessionHeader, turns: TranscriptTurn[]): string {
  const localStart = new Date(header.startedAt);
  const lines: string[] = [];
  lines.push(`# Voice session — ${header.startedAt}`);
  lines.push("");
  lines.push(`- Gateway session: \`${header.sessionId}\``);
  lines.push(`- Mode: ${header.mode}`);
  if (header.chatTitle) lines.push(`- Chat: "${header.chatTitle}"${header.chatId ? ` (\`${header.chatId}\`)` : ""}`);
  lines.push(`- Started: ${localStart.toISOString()}`);
  if (header.endedAt) lines.push(`- Ended: ${header.endedAt}`);
  lines.push(`- Turns: ${turns.length}`);
  lines.push("");
  for (const turn of turns) {
    const who = turn.role === "user" ? "You" : "Voice";
    const time = turn.at.slice(11, 16);
    lines.push(`**${who} (${time} UTC):** ${turn.text}`);
    lines.push("");
  }
  return `${lines.join("\n")}\n`;
}

export interface TranscriptSummary {
  file: string;
  sessionId: string;
  mode: string;
  chatId?: string;
  chatTitle?: string;
  startedAt: string;
  endedAt?: string;
  turns: number;
}

/** List persisted transcripts newest-first. Never throws. */
export async function listTranscripts(dir: string, limit = 50): Promise<TranscriptSummary[]> {
  const summaries: TranscriptSummary[] = [];
  try {
    const entries = await readdir(dir);
    const files = entries.filter((name) => name.endsWith(".jsonl")).sort().reverse();
    for (const file of files.slice(0, limit)) {
      try {
        const content = await readFile(join(dir, file), "utf8");
        const firstLine = content.split("\n", 1)[0];
        const header = JSON.parse(firstLine) as Partial<TranscriptSessionHeader>;
        if (header.kind !== "session") continue;
        const turns = content.split("\n").filter((line) => line.startsWith(`{"kind":"turn"`)).length;
        summaries.push({
          file,
          sessionId: String(header.sessionId ?? file),
          mode: String(header.mode ?? "unbound"),
          ...(header.chatId ? { chatId: header.chatId } : {}),
          ...(header.chatTitle ? { chatTitle: header.chatTitle } : {}),
          startedAt: String(header.startedAt ?? ""),
          ...(header.endedAt ? { endedAt: header.endedAt } : {}),
          turns,
        });
      } catch {
        // Skip unreadable files.
      }
    }
  } catch {
    // Directory missing or unreadable: return whatever we have.
  }
  return summaries.sort((a, b) => b.startedAt.localeCompare(a.startedAt)).slice(0, limit);
}

export interface TranscriptContent {
  session: TranscriptSessionHeader;
  turns: TranscriptTurn[];
}

/** Read one transcript by file name (basename only). Never throws. */
export async function readTranscript(dir: string, fileName: string): Promise<TranscriptContent | undefined> {
  if (!/^[A-Za-z0-9._-]+\.jsonl$/u.test(fileName) || fileName.includes("..")) return undefined;
  try {
    const content = await readFile(join(dir, fileName), "utf8");
    let header: TranscriptSessionHeader | undefined;
    const turns: TranscriptTurn[] = [];
    for (const line of content.split("\n")) {
      if (line.trim().length === 0) continue;
      try {
        const parsed = JSON.parse(line) as { kind?: string } & Partial<TranscriptSessionHeader> & Partial<TranscriptTurn>;
        if (parsed.kind === "session") header = parsed as TranscriptSessionHeader;
        else if (parsed.kind === "turn" && parsed.role && parsed.text) {
          turns.push({ at: String(parsed.at ?? ""), role: parsed.role, text: String(parsed.text) });
        }
      } catch {
        // Skip malformed lines.
      }
    }
    if (!header) return undefined;
    return { session: header, turns };
  } catch {
    return undefined;
  }
}

/** Read the markdown rendering of one transcript, if present. */
export async function readTranscriptMarkdown(dir: string, fileName: string): Promise<string | undefined> {
  if (!/^[A-Za-z0-9._-]+\.jsonl$/u.test(fileName) || fileName.includes("..")) return undefined;
  try {
    return await readFile(join(dir, fileName.replace(/\.jsonl$/u, ".md")), "utf8");
  } catch {
    return undefined;
  }
}