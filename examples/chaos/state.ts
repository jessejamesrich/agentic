/** @format */

/**
 * Everything one run of a scenario keeps track of.
 *
 * `StateType` is the queue, the store and the counters of a single run, and
 * the switches that say what may go wrong at this moment. `OutcomeType` is
 * what is left of it for `compare.ts` to read once the run has stopped.
 */

import { seededRandom } from "./random";
import { drawSignals } from "./steer";
import { createWatchedStore } from "./store";

import type { DispatchType, JsonValueType } from "../../src";
import type { ScenarioType } from "./scenarios";
import type { SentType, SignalType } from "./steer";
import type { WatchedStoreType } from "./store";

export type OutcomeType = {
	status: string;
	currentStep: string;
	/** The run's `hold` when it stopped, as JSON. */
	hold: string;
	/** Every hold the run went through, in order. */
	holds: string[];
	/** Each record's output, by record key. */
	records: Record<string, JsonValueType>;
	/** The loop and fan counters in `run.internal`, as JSON with sorted keys. */
	counters: string;
	/** Each child run's status and failure, as JSON sorted by run id. */
	children: string;
	failure: string;
	faults: string[];
	deliveries: number;
	handlerCalls: number;
	crashes: number;
	stalls: number;
	overlaps: number;
	writeGiveUps: number;
	/** Messages sent, read, and read with an answer that did more than carry on. */
	messagesSent: number;
	messagesRead: number;
	steered: number;
};

/** Thrown where a process would have died. */
export class CrashError extends Error {
	override name = "CrashError";
}

export type GateType = {
	taken: boolean;
	reached: Promise<void>;
	opened: Promise<void>;
	reach: () => void;
	open: () => void;
};

type StalledType = { untilDelivery: number; resume: () => void };

export type StateType = {
	scenario: ScenarioType;
	random: () => number;
	chaotic: boolean;
	store: WatchedStoreType;
	queue: DispatchType[];
	/** Every job ever enqueued, by job id. */
	enqueued: Map<string, DispatchType>;
	inFlight: Set<Promise<void>>;
	stalled: StalledType[];
	/** A gate for each job whose next handler call waits for a second delivery. */
	gates: Map<string, GateType>;
	/** Tells the queue that a handler has just stalled. */
	stallSignal: () => void;
	crashing: boolean;
	starting: boolean;
	draining: boolean;
	runaway: boolean;
	clockOffsetMs: number;
	cancelAtDelivery: number;
	cancelRequested: boolean;
	cancelLanded: boolean;
	/** The messages still to send, soonest first. */
	signals: SignalType[];
	sent: SentType[];
	deadlinePassesAtDelivery: number;
	deadlinePassed: boolean;
	resumes: number;
	sweeps: number;
	holds: string[];
	deliveries: number;
	handlerCalls: number;
	crashes: number;
	stalls: number;
	overlaps: number;
	writeGiveUps: number;
};

export const runId = "run";

export const deliveryLimit = 80_000;

export const retryLimit = 50;

export const hourMs = 3_600_000;

export const jobId = (dispatch: DispatchType): string =>
	`${dispatch.runId}|${dispatch.stepKey}|${dispatch.pass}`;

export const createGate = (): GateType => {
	let reach = (): void => {};
	let open = (): void => {};
	const reached = new Promise<void>((resolve) => {
		reach = resolve;
	});
	const opened = new Promise<void>((resolve) => {
		open = resolve;
	});
	return { taken: false, reached, opened, reach, open };
};

export const createState = (
	scenario: ScenarioType,
	chaosSeed: number | null,
	cleanDeliveries: number,
): StateType => {
	const random = seededRandom(chaosSeed ?? 1);
	const chaotic = chaosSeed !== null;
	const pickDelivery = (wanted: boolean | undefined): number =>
		chaotic && wanted ? Math.floor(random() * (cleanDeliveries + 2)) : -1;
	const cancelAtDelivery = pickDelivery(scenario.cancel);
	const deadlinePassesAtDelivery = pickDelivery(scenario.deadline);
	const signals =
		chaotic && scenario.signals
			? drawSignals(random, scenario.signals, cleanDeliveries)
			: [];
	return {
		scenario,
		random,
		chaotic,
		store: createWatchedStore(),
		queue: [],
		enqueued: new Map(),
		inFlight: new Set(),
		stalled: [],
		gates: new Map(),
		stallSignal: () => {},
		crashing: chaotic && scenario.startCrash === true,
		starting: true,
		draining: false,
		runaway: false,
		clockOffsetMs: 0,
		cancelAtDelivery,
		cancelRequested: false,
		cancelLanded: false,
		signals,
		sent: [],
		deadlinePassesAtDelivery,
		deadlinePassed: false,
		resumes: 0,
		sweeps: 0,
		holds: [],
		deliveries: 0,
		handlerCalls: 0,
		crashes: 0,
		stalls: 0,
		overlaps: 0,
		writeGiveUps: 0,
	};
};
