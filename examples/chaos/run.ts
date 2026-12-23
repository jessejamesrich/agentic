/** @format */

/**
 * Runs every scenario over a range of seeds and prints one line for each.
 *
 * For each seed the workflow runs twice: once cleanly, and once under chaos
 * drawn from that seed. The two are owed the same result, and a seed where
 * they differ counts as failed. The process exits 1 when any seed failed.
 *
 *   npm run chaos -- [seeds=20] [firstSeed=1] [scenario]
 *
 * `scenario` keeps the scenarios whose name starts with it. A failed seed
 * fails again when run again, so `npm run chaos -- 1 137 deep` reruns seed 137
 * of the `deep` scenarios alone. The first two failed seeds of a scenario
 * print their first four differences; set `VERBOSE=1` to print them all.
 */

import { compareOutcomes } from "./compare";
import { runScenario } from "./harness";
import { scenarios } from "./scenarios";

import type { OutcomeType } from "./state";
import type { ScenarioType } from "./scenarios";

type TotalsType = {
	records: number;
	crashes: number;
	stalls: number;
	overlaps: number;
	writeGiveUps: number;
	holds: number;
	handlerCalls: number;
	cleanHandlerCalls: number;
	messagesSent: number;
	messagesRead: number;
	steered: number;
	failedSeeds: number;
	/** The seeds each kind of difference was found on. */
	kinds: Map<string, number[]>;
};

const say = (line: string): void => {
	process.stdout.write(`${line}\n`);
};

const verbose = Boolean(process.env.VERBOSE);

const wholeNumber = (text: string | undefined, fallback: number): number => {
	const value = text === undefined ? fallback : Number(text);
	return Number.isInteger(value) && value >= 0 ? value : Number.NaN;
};

/** Strips keys and numbers from a difference, so the same fault on two seeds counts as one kind. */
const kindOf = (difference: string): string =>
	difference
		.replaceAll(/[#@][^ ]*/g, "")
		.replaceAll(/\d+/g, "N")
		.slice(0, 90);

const addOutcome = (
	totals: TotalsType,
	clean: OutcomeType,
	chaotic: OutcomeType,
): void => {
	totals.records += Object.keys(chaotic.records).length;
	totals.crashes += chaotic.crashes;
	totals.stalls += chaotic.stalls;
	totals.overlaps += chaotic.overlaps;
	totals.writeGiveUps += chaotic.writeGiveUps;
	totals.holds += chaotic.holds.length;
	totals.handlerCalls += chaotic.handlerCalls;
	totals.cleanHandlerCalls += clean.handlerCalls;
	totals.messagesSent += chaotic.messagesSent;
	totals.messagesRead += chaotic.messagesRead;
	totals.steered += chaotic.steered;
};

const addFailure = (
	totals: TotalsType,
	scenario: ScenarioType,
	seed: number,
	found: string[],
): void => {
	totals.failedSeeds += 1;
	for (const one of found) {
		const kind = kindOf(one);
		totals.kinds.set(kind, [...(totals.kinds.get(kind) ?? []), seed]);
	}
	if (totals.failedSeeds > 2 && !verbose) return;
	say(`  ${scenario.name} seed ${seed}: ${found.length} difference(s)`);
	for (const one of found.slice(0, verbose ? found.length : 4))
		say(`      ${one}`);
};

const summaryOf = (
	scenario: ScenarioType,
	seeds: number,
	totals: TotalsType,
): string =>
	[
		`${scenario.name.padEnd(34)} ${seeds} seeds`,
		`${totals.records} records`,
		`${totals.crashes} crashes`,
		`${totals.stalls} stalls`,
		`${totals.overlaps} overlaps`,
		`${totals.writeGiveUps} write give-ups`,
		`${totals.holds} holds`,
		`handler calls ${totals.handlerCalls} vs ${totals.cleanHandlerCalls} clean`,
		...(scenario.signals
			? [
					`${totals.messagesSent} messages, ${totals.messagesRead} read, ${totals.steered} steered`,
				]
			: []),
		`FAILED ${totals.failedSeeds}`,
	].join(", ");

/** Runs one scenario over the seeds, prints its line, and answers how many seeds failed. */
const runSeeds = async (
	scenario: ScenarioType,
	seeds: number,
	firstSeed: number,
): Promise<number> => {
	const totals: TotalsType = {
		records: 0,
		crashes: 0,
		stalls: 0,
		overlaps: 0,
		writeGiveUps: 0,
		holds: 0,
		handlerCalls: 0,
		cleanHandlerCalls: 0,
		messagesSent: 0,
		messagesRead: 0,
		steered: 0,
		failedSeeds: 0,
		kinds: new Map(),
	};
	for (let seed = firstSeed; seed < firstSeed + seeds; seed += 1) {
		const clean = await runScenario(scenario, seed, null);
		const chaosSeed = seed * 7919;
		const chaotic = await runScenario(
			scenario,
			seed,
			chaosSeed,
			clean.deliveries,
		);
		addOutcome(totals, clean, chaotic);
		const found = compareOutcomes(scenario, clean, chaotic);
		if (found.length > 0) addFailure(totals, scenario, seed, found);
	}
	say(summaryOf(scenario, seeds, totals));
	for (const [kind, onSeeds] of totals.kinds)
		say(
			`      ${String(onSeeds.length).padStart(4)}x ${kind}   (first seeds ${onSeeds.slice(0, 4).join(", ")})`,
		);
	return totals.failedSeeds;
};

const main = async (): Promise<void> => {
	const given = process.argv.slice(2).filter((argument) => argument !== "--");
	const seeds = wholeNumber(given[0], 20);
	const firstSeed = wholeNumber(given[1], 1);
	const prefix = given[2] ?? "";
	const chosen = scenarios.filter((one) => one.name.startsWith(prefix));
	if (Number.isNaN(seeds) || Number.isNaN(firstSeed) || chosen.length === 0) {
		say("usage: chaos [seeds=20] [firstSeed=1] [scenario]");
		say(`scenarios: ${scenarios.map((one) => one.name).join(", ")}`);
		process.exitCode = 1;
		return;
	}
	let failedSeeds = 0;
	for (const scenario of chosen)
		failedSeeds += await runSeeds(scenario, seeds, firstSeed);
	if (failedSeeds > 0) process.exitCode = 1;
};

await main();
