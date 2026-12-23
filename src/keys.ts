/** @format */

/**
 * How the engine names things inside a run.
 *
 * A step key is a step's name followed by `#` and an index for each fan it
 * runs inside, so the third branch's `write` is `write#2` and a branch of a
 * branch is `option#2#0`. The indexes are the step's path.
 *
 * A record key is a step key followed by `@` and the pass it ran on, as
 * `write#2@review=1`. A step no loop contains is on pass `0`, and its record
 * key is its step key alone.
 */

import type { JsonValueType } from "./types.js";

export const branchSeparator = "#";

export const passSeparator = "@";

/** The pass of a step that no loop contains. */
export const firstPass = "0";

export const stepKeyAt = (stepName: string, path: readonly number[]): string =>
	[stepName, ...path].join(branchSeparator);

export const withoutPass = (key: string): string => {
	const cut = key.indexOf(passSeparator);
	return cut === -1 ? key : key.slice(0, cut);
};

/** The declared step a step key or a record key belongs to. */
export const stepNameOf = (key: string): string =>
	withoutPass(key).split(branchSeparator)[0] ?? key;

/** The branch indexes in a key, outermost fan first. */
export const pathOf = (key: string): number[] =>
	withoutPass(key).split(branchSeparator).slice(1).map(Number);

export const recordKeyOf = (stepKey: string, pass: string): string =>
	pass === firstPass ? stepKey : `${stepKey}${passSeparator}${pass}`;

/** The pass a record key was written on, `0` for a step no loop contains. */
export const passOfRecordKey = (key: string): string => {
	const cut = key.indexOf(passSeparator);
	return cut === -1 ? firstPass : key.slice(cut + 1);
};

/** Each loop's count in a pass, as `outer=1,inner=0` reads. */
const passCounts = (pass: string): Map<string, string> =>
	new Map(
		pass === firstPass
			? []
			: pass.split(",").map((part) => {
					const cut = part.lastIndexOf("=");
					return [part.slice(0, cut), part.slice(cut + 1)] as const;
				}),
	);

/**
 * Whether two passes of one step differ only in loops that keep their latest
 * pass, so the later record replaces the earlier: a loop that keeps every pass
 * keeps them apart.
 */
export const passReplaces = (
	pass: string,
	earlier: string,
	keepingLatest: readonly string[],
): boolean => {
	if (pass === earlier || keepingLatest.length === 0) return false;
	const now = passCounts(pass);
	const before = passCounts(earlier);
	return [...now].every(
		([loopName, count]) =>
			keepingLatest.includes(loopName) || before.get(loopName) === count,
	);
};

/** Whether one path leads to the other: the same branch, one around it or one inside it. */
export const onSamePath = (
	left: readonly number[],
	right: readonly number[],
): boolean =>
	left
		.slice(0, Math.min(left.length, right.length))
		.every((index, position) => index === right[position]);

export const isSamePath = (
	left: readonly number[],
	right: readonly number[],
): boolean =>
	left.length === right.length &&
	left.every((index, position) => index === right[position]);

/** How many branches a fan started, by the step key of its first branch step. */
export const fanTotalKey = (fanKey: string): string => `fan:${fanKey}:total`;

/** How many of a fan's branches have ended. */
export const fanEndedKey = (fanKey: string): string => `fan:${fanKey}:ended`;

const loopPrefix = "loop:";

const loopSuffix = ":passes";

/** How many passes a loop has counted, by the loop step's key. */
export const loopPassesKey = (loopKey: string): string =>
	`${loopPrefix}${loopKey}${loopSuffix}`;

/** The loop step key a pass counter belongs to, or null for any other key. */
/** How many times a steer has sent the run to another step, which every pass after names. */
export const gotosKey = "steer:gotos";

/** The name the goto count goes by in a pass. It holds the pass separator, so no step can be called it. */
export const gotoPassName = `${passSeparator}goto`;

export const loopKeyOf = (internalKey: string): string | null =>
	internalKey.startsWith(loopPrefix) && internalKey.endsWith(loopSuffix)
		? internalKey.slice(loopPrefix.length, -loopSuffix.length)
		: null;

/** The child run a step started and waits for, by the step's record key. */
export const childKey = (recordKey: string): string => `child:${recordKey}`;

/** The record key a child marker belongs to, or null for any other key. */
export const childRecordKeyOf = (internalKey: string): string | null =>
	internalKey.startsWith("child:") ? internalKey.slice("child:".length) : null;

/** How many of the child runs a step started have failed, by the step's record key. */
export const failedChildrenKey = (recordKey: string): string =>
	`failed-children:${recordKey}`;

/** The id of the run a step starts for its work: `run/step`, then `run/step~1` for the child started after one failed. */
export const childRunIdOf = (
	runId: string,
	recordKey: string,
	failedBefore: number,
): string =>
	failedBefore === 0
		? `${runId}/${recordKey}`
		: `${runId}/${recordKey}~${failedBefore}`;

/** How many times a step has thrown on one pass, by its record key. */
export const triesKey = (recordKey: string): string => `tries:${recordKey}`;

export const countOf = (value: JsonValueType | undefined): number =>
	typeof value === "number" ? value : 0;
