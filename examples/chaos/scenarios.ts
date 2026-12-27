/** @format */

/**
 * The scenario table: a workflow, and what is done to it.
 *
 * A scenario with no options runs its workflow under the default chaos:
 * deliveries out of order, some delivered twice, some stalled, some crashed
 * before or after a write. The options turn one kind of trouble up or down, or
 * add an operation a consumer makes on a run: a release, a cancel, a deadline
 * and a resume. Unset, the odds are 0.08 for a duplicate enqueue, 0.04 for a
 * crash at a write or an enqueue, 0.03 for a stall and 0.05 for an overlap,
 * with 4 deliveries started together and 64 write attempts.
 *
 * `compare` is `all` unless set, and compares everything. `status` compares
 * the status, and the records and child runs of steps outside every fan or in
 * a branch both runs hold. `subset` lets the chaotic run hold fewer records,
 * as a cancelled run does. `steered` compares nothing, since where a message
 * lands depends on timing, and holds the run to what `steer.ts` says is owed.
 */

import {
	batched,
	batchWork,
	deep,
	deepLatest,
	flat,
	flatOnce,
	gated,
	guarded,
	mixed,
	mixedLatest,
	ordered,
	rounds,
	roundsLatest,
	steered,
	strict,
	strictInsideCollect,
	wide,
	wideFlat,
} from "./workflows";

import type { StepType, WorkflowType } from "../../src";

// Answers a number from 0 up to `below`, the same for the same step and salt.
export type DrawType = (salt: string, below: number) => number;

// fail maps a step name to n: one time in n the step fails on every attempt.
export type ScenarioType = {
	name: string;
	workflow: WorkflowType;
	children?: WorkflowType[];
	fail?: Record<string, number>;
	hold?: string[];
	size?: (stepName: string, draw: DrawType) => number | null;
	cancel?: boolean;
	deadline?: boolean;
	startCrash?: boolean;
	releaseCrash?: boolean;
	maxWriteAttempts?: number;
	batch?: number;
	duplicates?: number;
	crashes?: number;
	stalls?: number;
	overlaps?: number;
	signals?: number;
	oneReleaseAtATime?: boolean;
	compare?: "all" | "status" | "subset" | "steered";
};

// A step of the scenario's workflow or of one its steps start runs of.
export const stepOf = (
	scenario: ScenarioType,
	stepName: string,
): StepType | undefined =>
	[scenario.workflow, ...(scenario.children ?? [])]
		.flatMap((workflow) => workflow.steps)
		.find((step) => step.name === stepName);

const emptyAt =
	(fanStep: string) =>
	(stepName: string): number | null =>
		stepName === fanStep ? 0 : null;

const overAHundred = (stepName: string, draw: DrawType): number | null =>
	stepName === "plan" ? 120 + draw("width", 60) : null;

const everyGate = ["intake", "plan", "review", "revise", "ship"];

const heavy = { duplicates: 0.4, stalls: 0.25, overlaps: 0.3, crashes: 0.08 };

const stalledDuplicates = { duplicates: 0.5, stalls: 0.3, overlaps: 0.3 };

export const scenarios: ScenarioType[] = [
	{ name: "deep", workflow: deep, fail: { write: 11 } },
	{ name: "mixed", workflow: mixed, fail: { leaf: 9 } },
	{ name: "rounds", workflow: rounds, fail: { attempt: 13, judge: 17 } },
	{ name: "deep-latest", workflow: deepLatest, fail: { write: 11 } },
	{ name: "mixed-latest", workflow: mixedLatest, fail: { leaf: 9 } },
	{
		name: "rounds-latest",
		workflow: roundsLatest,
		fail: { attempt: 13, judge: 17 },
	},
	{ name: "deep-latest-heavy", workflow: deepLatest, ...heavy },
	{
		name: "rounds-latest-stalled",
		workflow: roundsLatest,
		...stalledDuplicates,
	},
	{ name: "rounds-every-stalled", workflow: rounds, ...stalledDuplicates },
	{ name: "deep-every-stalled", workflow: deep, ...stalledDuplicates },
	{ name: "deep-latest-stalled", workflow: deepLatest, ...stalledDuplicates },
	{ name: "mixed-every-stalled", workflow: mixed, ...stalledDuplicates },
	{
		name: "mixed-latest-stalled",
		workflow: mixedLatest,
		...stalledDuplicates,
	},
	{
		name: "deep-empty-depth0",
		workflow: deep,
		fail: { write: 11 },
		size: emptyAt("pages"),
	},
	{
		name: "deep-empty-depth1",
		workflow: deep,
		fail: { write: 11 },
		size: emptyAt("sections"),
	},
	{
		name: "deep-empty-depth2",
		workflow: deep,
		fail: { write: 11 },
		size: emptyAt("lines"),
	},
	{ name: "rounds-empty-inner", workflow: rounds, size: emptyAt("group") },
	{
		name: "strict-all-fails",
		workflow: strict,
		fail: { work: 6, midDone: 9 },
		compare: "status",
	},
	{
		name: "deep-writes-give-up",
		workflow: deep,
		fail: { write: 11 },
		maxWriteAttempts: 1,
		batch: 8,
	},
	{
		name: "mixed-writes-give-up",
		workflow: mixed,
		fail: { leaf: 9 },
		maxWriteAttempts: 2,
		batch: 8,
	},
	{ name: "deep-no-step-fails", workflow: deep },
	{
		name: "wide",
		workflow: wide,
		fail: { first: 15 },
		size: overAHundred,
		batch: 48,
		maxWriteAttempts: 16,
		crashes: 0.001,
	},
	{
		name: "wide-flat",
		workflow: wideFlat,
		fail: { each: 15 },
		size: overAHundred,
		batch: 48,
		duplicates: 0,
		crashes: 0,
	},
	{
		name: "flat-no-faults",
		workflow: flat,
		fail: { each: 9 },
		duplicates: 0,
		crashes: 0,
	},
	{
		name: "flat-crashes",
		workflow: flat,
		fail: { each: 9 },
		duplicates: 0,
	},
	{
		name: "flat-duplicates",
		workflow: flat,
		fail: { each: 9 },
		crashes: 0,
	},
	{
		name: "flatOnce-duplicates",
		workflow: flatOnce,
		fail: { each: 9 },
		crashes: 0,
	},
	{ name: "flat", workflow: flat, fail: { each: 9 } },
	{
		name: "flat-stalled-duplicates",
		workflow: flat,
		fail: { each: 9 },
		crashes: 0,
		...stalledDuplicates,
	},
	{
		name: "flatOnce-stalled-duplicates",
		workflow: flatOnce,
		fail: { each: 9 },
		crashes: 0,
		...stalledDuplicates,
	},
	{
		name: "flat-stalled-duplicates-and-crashes",
		workflow: flat,
		fail: { each: 9 },
		...stalledDuplicates,
	},
	{
		name: "heavy-deep",
		workflow: deep,
		fail: { write: 11 },
		...heavy,
		batch: 8,
	},
	{
		name: "heavy-mixed",
		workflow: mixed,
		fail: { leaf: 9 },
		...heavy,
		batch: 8,
	},
	{
		name: "heavy-rounds",
		workflow: rounds,
		fail: { attempt: 13, judge: 17 },
		...heavy,
		batch: 8,
	},
	{
		name: "heavy-gated",
		workflow: gated,
		fail: { item: 9 },
		hold: everyGate,
		oneReleaseAtATime: true,
		...heavy,
	},
	{ name: "gated", workflow: gated, fail: { item: 9 }, hold: everyGate },
	{
		name: "gated-one-release-at-a-time",
		workflow: gated,
		fail: { item: 9 },
		hold: everyGate,
		oneReleaseAtATime: true,
	},
	{
		name: "gated-release-crashes",
		workflow: gated,
		fail: { item: 9 },
		hold: everyGate,
		releaseCrash: true,
		crashes: 0.15,
	},
	{
		name: "start-crashes",
		workflow: mixed,
		fail: { leaf: 9 },
		startCrash: true,
	},
	{
		name: "cancel-mixed",
		workflow: mixed,
		fail: { leaf: 9 },
		cancel: true,
		compare: "subset",
	},
	{
		name: "cancel-short",
		workflow: flatOnce,
		cancel: true,
		compare: "subset",
		size: () => 1,
	},
	{
		name: "cancel-gated",
		workflow: gated,
		hold: everyGate,
		cancel: true,
		compare: "subset",
	},
	{
		name: "deadline-top-level",
		workflow: gated,
		deadline: true,
		size: () => 0,
	},
	{
		name: "deadline-mid-fan",
		workflow: mixed,
		fail: { leaf: 9 },
		deadline: true,
	},
	{
		name: "strict-inside-collect",
		workflow: strictInsideCollect,
		fail: { work: 6, midDone: 9 },
		compare: "status",
	},
	{ name: "ordered", workflow: ordered, fail: { scene: 15, chapter: 13 } },
	{
		name: "ordered-empty-inner",
		workflow: ordered,
		fail: { scene: 15 },
		size: emptyAt("outline"),
	},
	{
		name: "ordered-writes-give-up",
		workflow: ordered,
		fail: { scene: 15 },
		maxWriteAttempts: 1,
		batch: 8,
	},
	{
		name: "heavy-ordered",
		workflow: ordered,
		fail: { scene: 15, chapter: 13 },
		...heavy,
		batch: 8,
	},
	{
		name: "steered",
		workflow: steered,
		fail: { scene: 15 },
		signals: 4,
		compare: "steered",
	},
	{
		name: "steered-often",
		workflow: steered,
		fail: { scene: 15 },
		signals: 12,
		compare: "steered",
	},
	{
		name: "heavy-steered",
		workflow: steered,
		fail: { scene: 15 },
		signals: 6,
		compare: "steered",
		...heavy,
		batch: 8,
	},
	{
		name: "children",
		workflow: batched,
		children: [batchWork],
		fail: { tally: 3, item: 9 },
	},
	{
		name: "children-out-of-attempts",
		workflow: batched,
		children: [batchWork],
		fail: { tally: 2 },
	},
	{
		name: "children-writes-give-up",
		workflow: batched,
		children: [batchWork],
		fail: { tally: 3, item: 9 },
		maxWriteAttempts: 1,
		batch: 8,
	},
	{
		name: "heavy-children",
		workflow: batched,
		children: [batchWork],
		fail: { tally: 3, item: 9 },
		...heavy,
		batch: 8,
	},
	{
		name: "guarded",
		workflow: guarded,
		children: [batchWork],
		fail: { count: 9, tally: 2 },
		compare: "status",
	},
	{
		name: "guarded-writes-give-up",
		workflow: guarded,
		children: [batchWork],
		fail: { count: 9, tally: 2 },
		compare: "status",
		maxWriteAttempts: 1,
		batch: 8,
	},
	{
		name: "heavy-guarded",
		workflow: guarded,
		children: [batchWork],
		fail: { count: 9, tally: 2 },
		compare: "status",
		...heavy,
		batch: 8,
	},
	{
		name: "cancel-children",
		workflow: batched,
		children: [batchWork],
		fail: { tally: 3 },
		cancel: true,
		compare: "subset",
	},
];
