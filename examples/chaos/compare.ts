/** @format */

/**
 * Reads a chaotic run against the clean run of the same seed.
 *
 * Under `all`, chaos is owed the same status, the same records with the same
 * outputs, the same `currentStep` and `hold`, the same holds in the same
 * order, and the same loop and fan counters. A scenario that cancels the run,
 * or lets a failing branch stop it, ends at a point that depends on timing, so
 * it compares less: see `compare` on `ScenarioType`. Which steps in a branch
 * ran before a failure stopped it depends on timing, and what ran outside
 * every fan does not.
 */

import type { OutcomeType } from "./state";
import type { ScenarioType } from "./scenarios";

const shown = (value: unknown, length = 150): string =>
	JSON.stringify(value).slice(0, length);

/** Whether a record or child run belongs to a step in a branch, whose key carries its branch indexes. */
const inBranch = (key: string): boolean => key.includes("#");

const recordDifference = (
	compare: NonNullable<ScenarioType["compare"]>,
	key: string,
	clean: OutcomeType,
	chaotic: OutcomeType,
): string | null => {
	const inChaotic = key in chaotic.records;
	const inClean = key in clean.records;
	if (!inChaotic)
		return compare === "all" || (compare === "status" && !inBranch(key))
			? `missing record ${key}`
			: null;
	if (!inClean)
		return compare === "status" && inBranch(key)
			? null
			: `extra record ${key}`;
	const written = JSON.stringify(chaotic.records[key]);
	if (written === JSON.stringify(clean.records[key])) return null;
	// A branch that failed while the run was stopping records why, and the clean run never stopped.
	if (compare !== "all" && written.includes('"failed":true')) return null;
	return `record ${key} differs: ${shown(chaotic.records[key])} vs clean ${shown(clean.records[key])}`;
};

const positionDifferences = (
	clean: OutcomeType,
	chaotic: OutcomeType,
): string[] => {
	const found: string[] = [];
	if (clean.currentStep !== chaotic.currentStep)
		found.push(
			`currentStep ${chaotic.currentStep}, clean run ${clean.currentStep}`,
		);
	if (clean.hold !== chaotic.hold)
		found.push(`hold ${chaotic.hold}, clean run ${clean.hold}`);
	if (clean.counters !== chaotic.counters)
		found.push(
			`counters differ: ${chaotic.counters.slice(0, 200)} vs clean ${clean.counters.slice(0, 200)}`,
		);
	if (shown(clean.holds, 2000) !== shown(chaotic.holds, 2000))
		found.push(
			`held ${chaotic.holds.length} times at ${shown(chaotic.holds)}, clean run ${clean.holds.length} times at ${shown(clean.holds)}`,
		);
	return found;
};

const childrenOf = (outcome: OutcomeType): Map<string, string> =>
	new Map(
		(JSON.parse(outcome.children) as [string, ...unknown[]][]).map(
			([id, ...rest]) => [id, JSON.stringify(rest)],
		),
	);

const childDifferences = (
	compare: NonNullable<ScenarioType["compare"]>,
	clean: OutcomeType,
	chaotic: OutcomeType,
): string[] => {
	if (compare === "subset" || clean.children === chaotic.children) return [];
	if (compare === "all")
		return [
			`child runs differ: ${chaotic.children.slice(0, 200)} vs clean ${clean.children.slice(0, 200)}`,
		];
	const cleanChildren = childrenOf(clean);
	const chaoticChildren = childrenOf(chaotic);
	return [...new Set([...cleanChildren.keys(), ...chaoticChildren.keys()])]
		.filter((id) => {
			const inClean = cleanChildren.get(id);
			const inChaotic = chaoticChildren.get(id);
			if (inClean === inChaotic) return false;
			return !(inBranch(id) && (!inClean || !inChaotic));
		})
		.map(
			(id) =>
				`child run ${id} is ${chaoticChildren.get(id) ?? "missing"}, clean run ${cleanChildren.get(id) ?? "missing"}`,
		);
};

/** Answers every way the chaotic run differs from the clean one, as sentences. None is a pass. */
export const compareOutcomes = (
	scenario: ScenarioType,
	clean: OutcomeType,
	chaotic: OutcomeType,
): string[] => {
	const compare = scenario.compare ?? "all";
	const found = [
		...clean.faults.map((fault) => `the clean run faulted: ${fault}`),
		...new Set(chaotic.faults),
	];
	if (compare === "steered") return found;
	if (compare !== "subset" && clean.status !== chaotic.status)
		found.push(
			`status ${chaotic.status}, clean run ${clean.status} ${chaotic.failure}`,
		);
	const keys = new Set([
		...Object.keys(clean.records),
		...Object.keys(chaotic.records),
	]);
	for (const key of keys) {
		const difference = recordDifference(compare, key, clean, chaotic);
		if (difference) found.push(difference);
	}
	found.push(...childDifferences(compare, clean, chaotic));
	if (compare === "all") found.push(...positionDifferences(clean, chaotic));
	return found;
};
