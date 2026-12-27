/** @format */

/**
 * The two sources of variety the harness draws on, both repeatable.
 *
 * `seededRandom` decides what goes wrong in a chaotic run: one seed gives one
 * sequence, so a failing seed can be run again. `hashText` decides what a step
 * returns, from where the step stands and never from when it ran, so the clean
 * run and the chaotic run of one seed are owed the same outputs.
 */

/** Answers a generator of numbers in [0, 1) that is the same for the same seed. */
export const seededRandom = (seed: number): (() => number) => {
	let state = seed >>> 0;
	return (): number => {
		state = (state + 0x6d2b79f5) >>> 0;
		let mixed = state;
		mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
		mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
		return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
	};
};

// Answers a 32-bit hash of the text, mixed at the end so its low bits are as even as its high ones.
export const hashText = (text: string): number => {
	let hash = 2_166_136_261;
	for (let at = 0; at < text.length; at += 1)
		hash = Math.imul(hash ^ text.charCodeAt(at), 16_777_619);
	hash = Math.imul(hash ^ (hash >>> 16), 0x85ebca6b);
	hash = Math.imul(hash ^ (hash >>> 13), 0xc2b2ae35);
	return (hash ^ (hash >>> 16)) >>> 0;
};
