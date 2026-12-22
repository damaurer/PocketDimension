import sqlite3 from 'sqlite3';
import { describe, expect, it } from 'vitest';
import { Database } from './client';

async function setup() {
	const database = new Database(new sqlite3.Database(':memory:'));
	await database.exec('CREATE TABLE Item (name TEXT NOT NULL UNIQUE)');
	const add = (name: string) => database.run('INSERT INTO Item (name) VALUES (?)', [name]);
	const names = async () =>
		(await database.all<{ name: string }>('SELECT name FROM Item ORDER BY name')).map(
			(r) => r.name
		);
	return { database, add, names };
}

describe('Database.transaction', () => {
	it('runs transactions that start at the same time one after the other', async () => {
		const { database, add, names } = await setup();

		await Promise.all(
			['a', 'b', 'c', 'd'].map((name) =>
				database.transaction(async () => {
					await add(name);
					await add(`${name}2`);
				})
			)
		);

		expect(await names()).toEqual(['a', 'a2', 'b', 'b2', 'c', 'c2', 'd', 'd2']);
	});

	it('does not undo the statements of other requests when it is rolled back', async () => {
		const { database, add, names } = await setup();

		const failing = database.transaction(async () => {
			await add('inside');
			await add('inside'); // violates UNIQUE
		});
		const other = add('outside');

		await expect(failing).rejects.toThrow(/UNIQUE/);
		await other;
		expect(await names()).toEqual(['outside']);
	});

	it('keeps working after a failed transaction and allows nesting', async () => {
		const { database, add, names } = await setup();

		await expect(
			database.transaction(async () => {
				throw new Error('boom');
			})
		).rejects.toThrow('boom');
		await database.transaction(() => database.transaction(async () => void (await add('nested'))));

		expect(await names()).toEqual(['nested']);
	});
});
