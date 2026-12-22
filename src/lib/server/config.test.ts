import { describe, expect, it } from 'vitest';
import { hoursEnv, intEnv } from './config';

describe('number settings from the environment', () => {
	it('fall back when unset, empty or not a number', () => {
		expect(intEnv(undefined, 2)).toBe(2);
		expect(intEnv('', 2)).toBe(2);
		expect(intEnv('two', 2)).toBe(2);
		expect(intEnv('-1', 2)).toBe(2);
		expect(intEnv(' 5 ', 2)).toBe(5);
		expect(intEnv('0', 2)).toBe(0);

		expect(hoursEnv(undefined, 24)).toBe(24);
		expect(hoursEnv('often', 24)).toBe(24);
		expect(hoursEnv('0', 24)).toBe(0);
		expect(hoursEnv('0.5', 24)).toBe(0.5);
	});
});
