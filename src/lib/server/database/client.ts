import sqlite3 from 'sqlite3';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { config } from '#lib/server/config.ts';

type Value = string | number | null | Buffer;
type Params = Record<string, Value> | Value[];

/**
 * Small promise wrapper around sqlite3. All queries go through bound
 * parameters; never build SQL from user input.
 */
export class Database {
	/** Set while the current async call chain runs inside `transaction`. */
	private inTransaction = new AsyncLocalStorage<true>();
	/** Settles when the transaction that is running or waiting last has finished. */
	private transactions: Promise<unknown> = Promise.resolve();

	constructor(private db: sqlite3.Database) {}

	/**
	 * All requests share one connection, so a statement of another request would
	 * become part of a running transaction (and be undone by its rollback).
	 * Statements outside the transaction therefore wait until none is running.
	 */
	private async call<T>(
		start: (resolve: (value: T) => void, reject: (reason: Error) => void) => void
	): Promise<T> {
		if (!this.inTransaction.getStore()) {
			let tail;
			do {
				tail = this.transactions;
				await tail;
			} while (tail !== this.transactions);
		}
		return new Promise(start);
	}

	get<T>(sql: string, params: Params = []): Promise<T | undefined> {
		return this.call((resolve, reject) => {
			this.db.get(sql, params, (err: Error | null, row: T | undefined) =>
				err ? reject(err) : resolve(row)
			);
		});
	}

	all<T>(sql: string, params: Params = []): Promise<T[]> {
		return this.call((resolve, reject) => {
			this.db.all(sql, params, (err: Error | null, rows: T[]) =>
				err ? reject(err) : resolve(rows)
			);
		});
	}

	run(sql: string, params: Params = []): Promise<{ lastID: number; changes: number }> {
		return this.call((resolve, reject) => {
			this.db.run(sql, params, function (this: sqlite3.RunResult, err: Error | null) {
				if (err) reject(err);
				else resolve({ lastID: this.lastID, changes: this.changes });
			});
		});
	}

	exec(sql: string): Promise<void> {
		return this.call((resolve, reject) => {
			this.db.exec(sql, (err: Error | null) => (err ? reject(err) : resolve()));
		});
	}

	/** Runs `work` in a transaction. Transactions run one after the other. */
	transaction<T>(work: () => Promise<T>): Promise<T> {
		// Already inside one: SQLite has no nested transactions, the outer one covers this.
		if (this.inTransaction.getStore()) return work();

		const result = this.transactions.then(() =>
			this.inTransaction.run(true, async () => {
				await this.exec('BEGIN IMMEDIATE');
				try {
					const value = await work();
					await this.exec('COMMIT');
					return value;
				} catch (e) {
					await this.exec('ROLLBACK').catch(() => undefined);
					throw e;
				}
			})
		);
		this.transactions = result.catch(() => undefined);
		return result;
	}
}

async function migrate(database: Database) {
	await database.exec(readFileSync(config.schemaPath, 'utf8'));

	const columns = await database.all<{ name: string }>('PRAGMA table_info("User")');
	if (!columns.some((c) => c.name === 'sessionVersion')) {
		await database.exec(
			'ALTER TABLE "User" ADD COLUMN "sessionVersion" INTEGER NOT NULL DEFAULT 0'
		);
	}

	const templateColumns = await database.all<{ name: string }>('PRAGMA table_info("GameTemplate")');
	if (!templateColumns.some((c) => c.name === 'catalogVersion')) {
		await database.exec('ALTER TABLE "GameTemplate" ADD COLUMN "catalogVersion" INTEGER');
	}
	if (!templateColumns.some((c) => c.name === 'thumbnailUrl')) {
		await database.exec('ALTER TABLE "GameTemplate" ADD COLUMN "thumbnailUrl" TEXT');
	}
}

let connection: Promise<Database> | undefined;

export function connectDatabaseClient(): Promise<Database> {
	connection ??= (async () => {
		mkdirSync(dirname(config.databasePath), { recursive: true });
		const raw = new sqlite3.Database(config.databasePath);
		const database = new Database(raw);
		await database.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;');
		await migrate(database);
		return database;
	})();

	connection.catch(() => (connection = undefined));
	return connection;
}
