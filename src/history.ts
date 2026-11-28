import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { redact } from './redact';

export type HistoryStatus = 'ok' | 'error' | 'cancelled';

export interface HistoryEntry {
  id: string;
  connectionId: string;
  connectionName: string;
  /** The catalog and schema the query ran in, when set. */
  catalog?: string;
  schema?: string;
  /** The SQL warehouse it ran on. */
  warehouseName?: string;
  /** The SQL as run, with passwords and tokens masked. */
  sql: string;
  startedAt: number;
  durationMs: number;
  status: HistoryStatus;
  /** "25 rows", "CREATE: OK" or the first line of the error. */
  summary: string;
}

export const MAX_SQL_CHARS = 20_000;

/** Where history is kept: a JSON file in the extension's global storage folder. */
export interface HistoryFile {
  read(): Promise<string | undefined>;
  write(text: string): Promise<void>;
}

export function historyFile(dir: string): HistoryFile {
  const file = path.join(dir, 'query-history.json');
  return {
    read: async () => {
      try {
        return await fs.readFile(file, 'utf8');
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw err;
      }
    },
    write: async (text) => {
      await fs.mkdir(dir, { recursive: true });
      // Write then rename, so a crash never leaves a half-written file.
      await fs.writeFile(`${file}.tmp`, text, { mode: 0o600 });
      await fs.rename(`${file}.tmp`, file);
    },
  };
}

/** Queries run from the editor, newest first. Results are never stored, only the SQL and a summary. */
export class QueryHistory {
  private entries: HistoryEntry[] = [];
  private loaded = false;
  private saving: Promise<void> = Promise.resolve();
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly file: HistoryFile,
    private readonly maxEntries: () => number,
  ) {}

  onDidChange(listener: () => void): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  async load(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const parsed = JSON.parse((await this.file.read()) ?? '[]');
      this.entries = Array.isArray(parsed) ? parsed.filter((e) => e && typeof e.sql === 'string' && typeof e.id === 'string') : [];
    } catch {
      // A damaged file is replaced on the next save rather than breaking the extension.
      this.entries = [];
    }
    this.changed();
  }

  list(): HistoryEntry[] {
    return [...this.entries];
  }

  get(id: string): HistoryEntry | undefined {
    return this.entries.find((e) => e.id === id);
  }

  async add(entry: Omit<HistoryEntry, 'id'>): Promise<HistoryEntry | undefined> {
    const max = this.maxEntries();
    if (max <= 0) return undefined;
    await this.load();
    const sql = redact(entry.sql.trim());
    const stored: HistoryEntry = {
      ...entry,
      id: randomUUID(),
      sql: sql.length > MAX_SQL_CHARS ? `${sql.slice(0, MAX_SQL_CHARS)}\n-- … (cut: the query was longer than ${MAX_SQL_CHARS} characters)` : sql,
      summary: redact(entry.summary).split('\n')[0].slice(0, 300),
    };
    this.entries = [stored, ...this.entries].slice(0, max);
    await this.save();
    return stored;
  }

  async remove(id: string): Promise<void> {
    await this.load();
    this.entries = this.entries.filter((e) => e.id !== id);
    await this.save();
  }

  async clear(): Promise<void> {
    await this.load();
    this.entries = [];
    await this.save();
  }

  private save(): Promise<void> {
    const text = JSON.stringify(this.entries);
    // Writes happen one after another, in order.
    this.saving = this.saving.catch(() => undefined).then(() => this.file.write(text));
    this.changed();
    return this.saving;
  }

  private changed(): void {
    for (const listener of this.listeners) listener();
  }
}
