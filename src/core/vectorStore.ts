import Database from 'better-sqlite3';
import type { Database as Db } from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { closeSync, openSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { logger } from './logger.ts';

const FILENAME = 'transcripts.db';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS models (
    service TEXT PRIMARY KEY,
    model   TEXT NOT NULL,
    probe   BLOB NOT NULL,
    version TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS episodes (
    service TEXT NOT NULL,
    id      TEXT NOT NULL,
    podcast TEXT NOT NULL,
    state   TEXT NOT NULL,
    hash    TEXT NOT NULL,
    vectors BLOB NOT NULL,
    PRIMARY KEY (service, id)
);
`;

/** What the vectors of one PodFetch were made with. `version` is new each time they are thrown away. */
type StoredModel = { model: string; probe: Float32Array; version: string };

/** `state` names the transcript in PodFetch, `hash` its text. One vector per passage, one byte per number. */
type StoredEpisode = { id: string; podcast: string; state: string; hash: string; vectors: Int8Array };

/**
 * What was prepared for the search by meaning, in a file of its own beside the
 * other stores. It holds no transcript and no title, but vectors give away part
 * of what a text says, so only the owner can read the file.
 *
 * Everything in it can be made again. That is why it is opened on first use,
 * not at the start, and why a damaged file is replaced instead of reported: it
 * must never be the reason that the server does not run.
 */
export class VectorStore {
    readonly #path: string | undefined;
    #db: Db | undefined;
    #closed = false;

    /** Without a directory it is kept in memory. */
    constructor(configDir?: string) {
        this.#path = configDir === undefined ? undefined : join(configDir, FILENAME);
    }

    close(): void {
        this.#closed = true;
        this.#db?.close();
        this.#db = undefined;
    }

    model(service: string): StoredModel | undefined {
        return this.#use(db => {
            const row = db.prepare('SELECT model, probe, version FROM models WHERE service = ?').get(service) as { model: string; probe: Buffer; version: string } | undefined;
            // Copied: a Float32Array needs an address that a Buffer does not promise.
            return row === undefined ? undefined : { ...row, probe: new Float32Array(new Uint8Array(row.probe).buffer) };
        });
    }

    /** Drops everything of this service and notes the model that comes next. Returns the new version. */
    reset(service: string, model: string, probe: Float32Array): string {
        const version = randomUUID();
        this.#use(db =>
            db.transaction(() => {
                db.prepare('DELETE FROM episodes WHERE service = ?').run(service);
                db.prepare('INSERT OR REPLACE INTO models VALUES (?, ?, ?, ?)').run(service, model, Buffer.from(probe.buffer, probe.byteOffset, probe.byteLength), version);
            })()
        );
        return version;
    }

    /** The state of each stored episode, by id, of one show or of all. */
    states(service: string, podcast?: string): Map<string, string> {
        const rows = this.#use(db =>
            db.prepare('SELECT id, state FROM episodes WHERE service = ? AND podcast = coalesce(?, podcast)').all(service, podcast ?? null)
        ) as { id: string; state: string }[];
        return new Map(rows.map(r => [r.id, r.state]));
    }

    episode(service: string, id: string): StoredEpisode | undefined {
        const row = this.#use(db => db.prepare('SELECT id, podcast, state, hash, vectors FROM episodes WHERE service = ? AND id = ?').get(service, id)) as
            | (Omit<StoredEpisode, 'vectors'> & { vectors: Buffer })
            | undefined;
        return row === undefined ? undefined : { ...row, vectors: new Int8Array(row.vectors.buffer, row.vectors.byteOffset, row.vectors.byteLength) };
    }

    hashOf(service: string, id: string): string | undefined {
        return this.#use(db => db.prepare('SELECT hash FROM episodes WHERE service = ? AND id = ?').pluck().get(service, id)) as string | undefined;
    }

    /** False when another model took over since `version`: these vectors fit no question any more. */
    save(service: string, version: string, episode: StoredEpisode): boolean {
        const { id, podcast, state, hash, vectors } = episode;
        const { changes } = this.#use(db =>
            db
                .prepare('INSERT OR REPLACE INTO episodes SELECT ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM models WHERE service = ? AND version = ?)')
                .run(service, id, podcast, state, hash, Buffer.from(vectors.buffer, vectors.byteOffset, vectors.byteLength), service, version)
        );
        return changes > 0;
    }

    /** Another transcript with the same text needs no new vectors. */
    setState(service: string, id: string, state: string): void {
        this.#use(db => db.prepare('UPDATE episodes SET state = ? WHERE service = ? AND id = ?').run(state, service, id));
    }

    forget(service: string, ids: readonly string[]): void {
        this.#use(db => {
            const drop = db.prepare('DELETE FROM episodes WHERE service = ? AND id = ?');
            db.transaction(() => ids.forEach(id => drop.run(service, id)))();
        });
    }

    #use<T>(work: (db: Db) => T): T {
        if (this.#closed) throw new Error('the index of the transcripts is closed');
        try {
            return work((this.#db ??= this.#open()));
        } catch (err) {
            const { code } = err as { code?: unknown };
            if (this.#path === undefined || typeof code !== 'string' || !/^SQLITE_(CORRUPT|NOTADB)/.test(code)) throw err;
            logger.warn({ file: FILENAME, code }, 'the index of the transcripts is damaged; it is thrown away and built again');
            this.#db?.close();
            this.#db = undefined;
            for (const suffix of ['', '-wal', '-shm']) rmSync(`${this.#path}${suffix}`, { force: true });
            return work((this.#db = this.#open()));
        }
    }

    #open(): Db {
        // Made first, so that SQLite gives its two side files the same mode.
        if (this.#path !== undefined) closeSync(openSync(this.#path, 'a', 0o600));
        const db = new Database(this.#path ?? ':memory:');
        try {
            db.pragma('journal_mode = WAL');
            db.exec(SCHEMA);
        } catch (err) {
            db.close();
            throw err;
        }
        return db;
    }
}
