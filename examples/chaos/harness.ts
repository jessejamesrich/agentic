/** @format */

/**
 * Runs one scenario for one seed, cleanly or under chaos.
 *
 * Both runs use the same workflow and the same step outputs. The chaotic one
 * has `queue.ts` deciding what goes wrong, and this file playing the consumer
 * around it: a caller that tries `start` again when it throws, a person who
 * releases a hold (once, twice at once, twice in a row, or beside a
 * redelivery of the step that held), a consumer that resumes a run whose
 * deadline passed, and a sweep that calls `requeue` on a run left with
 * nothing queued.
 *
 * Once a chaotic run has finished, every job it ever enqueued is delivered
 * once more. That must call no handler and change nothing.
 *
 * A null `chaosSeed` is the clean run. `cleanDeliveries` is how many
 * deliveries the clean run took, which is the range a cancel or a passed
 * deadline is placed in.
 */

import { createRunner, finishedStatuses, RunExistsError } from "../../src";
import { createHandler } from "./handler";
import { steeringFaults } from "./steer";
import { deliver, drain, runnerOptions } from "./queue";
import {
	CrashError,
	createState,
	deliveryLimit,
	hourMs,
	retryLimit,
	runId,
} from "./state";

import type {
	DispatchType,
	JsonValueType,
	RunnerType,
	RunType,
} from "../../src";
import type { ScenarioType } from "./scenarios";
import type { OutcomeType, StateType } from "./state";

/** Starts the run as a caller that tries again when `start` throws. */
const startRun = async (
	state: StateType,
	runner: RunnerType,
	seed: number,
): Promise<void> => {
	const deadlineAt = state.scenario.deadline
		? new Date(Date.now() + hourMs).toISOString()
		: null;
	for (let tries = 0; tries < retryLimit; tries += 1) {
		try {
			await runner.start({
				runId,
				input: { seed },
				deadlineAt,
				workflow: state.scenario.workflow.name,
			});
			return;
		} catch (error) {
			if (error instanceof RunExistsError) return;
			if (!(error instanceof CrashError)) {
				state.store.faults.push(`start threw ${String(error)}`);
				return;
			}
		}
	}
};

/** Releases the run as a caller that tries again when `release` crashes. */
const release = async (
	state: StateType,
	runner: RunnerType,
	decision: string,
): Promise<boolean> => {
	for (let tries = 0; tries < retryLimit; tries += 1) {
		try {
			return await runner.release(runId, decision);
		} catch (error) {
			if (!(error instanceof CrashError)) throw error;
		}
	}
	return false;
};

/** Releases a hold in one of four ways: once, twice at once, twice in a row, or beside two redeliveries of the step that held. */
const releaseSomehow = async (
	state: StateType,
	runner: RunnerType,
	held: RunType,
	decision: string,
): Promise<{ way: number; answers: boolean[] }> => {
	const drawn = state.chaotic ? Math.floor(state.random() * 4) : 0;
	const way = drawn === 1 && state.scenario.oneReleaseAtATime ? 2 : drawn;
	const once = (): Promise<boolean> => release(state, runner, decision);
	if (way === 1) return { way, answers: await Promise.all([once(), once()]) };
	if (way === 2) return { way, answers: [await once(), await once()] };
	if (way === 3) {
		const heldJob: DispatchType = {
			runId,
			stepKey: held.hold?.stepKey ?? held.currentStep,
			pass: held.hold?.pass ?? "0",
		};
		const [answer] = await Promise.all([
			once(),
			deliver(state, runner, heldJob),
			deliver(state, runner, heldJob),
		]);
		return { way, answers: [answer] };
	}
	return { way, answers: [await once()] };
};

/** Answers a held run, and answers whether the run moved on. */
const answerHold = async (
	state: StateType,
	runner: RunnerType,
	held: RunType,
): Promise<boolean> => {
	const faults = state.store.faults;
	state.holds.push(JSON.stringify(held.hold));
	const decision = `decision ${state.holds.length}`;
	state.crashing = state.chaotic && state.scenario.releaseCrash === true;
	const { way, answers } = await releaseSomehow(state, runner, held, decision);
	state.crashing = state.chaotic;
	const granted = answers.filter(Boolean).length;
	if (granted > 1)
		faults.push(
			`release answered true ${granted} times for one hold (way ${way})`,
		);
	if (granted === 0 && !state.scenario.releaseCrash)
		faults.push(`release never answered true for a held run (way ${way})`);
	if (state.store.peek(runId)?.status !== "held") return true;
	faults.push("still held after release");
	return false;
};

/** Resumes a run that failed on its deadline, as a consumer that first moves the deadline in its own store. */
const resumeRun = async (
	state: StateType,
	runner: RunnerType,
): Promise<void> => {
	state.resumes += 1;
	state.store.clearDeadline(runId);
	state.crashing = false;
	const resumed = await runner.resume(runId);
	state.crashing = state.chaotic;
	if (!resumed)
		state.store.faults.push(
			"resume answered false for a recoverable failure",
		);
};

/** Requeues a run that says running with nothing queued, and answers whether that enqueued anything. */
const sweep = async (
	state: StateType,
	runner: RunnerType,
): Promise<boolean> => {
	state.sweeps += 1;
	try {
		return (await runner.requeue(runId)) > 0;
	} catch (error) {
		if (error instanceof CrashError) return true;
		throw error;
	}
};

/** Drains the queue, then does what a consumer would for a run that stopped short. Answers whether there is more to do. */
const advance = async (
	state: StateType,
	runner: RunnerType,
): Promise<boolean> => {
	const { scenario } = state;
	state.draining = true;
	await drain(state, runner);
	state.draining = false;
	const run = state.store.peek(runId);
	if (state.runaway || !run) return false;
	if (run.status === "held" && scenario.hold)
		return answerHold(state, runner, run);
	const missedDeadline =
		run.status === "failed" && run.failure?.recoverable === true;
	if (missedDeadline && scenario.deadline && state.resumes < 4) {
		await resumeRun(state, runner);
		return true;
	}
	const recovers =
		scenario.startCrash === true || scenario.releaseCrash === true;
	if (run.status === "running" && recovers && state.sweeps < retryLimit)
		return sweep(state, runner);
	return false;
};

/** Every run in the store as it stands, the run and its children. */
const snapshot = (state: StateType): string =>
	JSON.stringify(
		state.store.runIds().map((id) => {
			const run = state.store.peek(id);
			return [
				id,
				run?.status,
				run?.currentStep,
				run?.hold,
				run?.records,
				run?.internal,
			];
		}),
	);

/** Delivers every job the run ever enqueued once more. A finished run must ignore them all. */
const redeliverEverything = async (
	state: StateType,
	runner: RunnerType,
	finished: RunType,
): Promise<void> => {
	const faults = state.store.faults;
	const callsBefore = state.handlerCalls;
	const before = snapshot(state);
	state.crashing = false;
	for (const dispatch of state.enqueued.values()) {
		try {
			await runner.execute(dispatch);
		} catch (error) {
			faults.push(`a late redelivery threw ${String(error).slice(0, 120)}`);
		}
	}
	const calls = state.handlerCalls - callsBefore;
	if (calls > 0)
		faults.push(
			`late redeliveries ran ${calls} handler(s) on a finished run`,
		);
	const after = state.store.peek(runId);
	if (after && snapshot(state) !== before)
		faults.push(
			`late redeliveries changed a finished run or its children (currentStep ${finished.currentStep} -> ${after.currentStep}, status ${finished.status} -> ${after.status})`,
		);
};

/** Records a fault for a run that did not finish, and answers the run when it did. */
const finishedRun = (state: StateType): RunType | null => {
	const faults = state.store.faults;
	const run = state.store.peek(runId);
	if (!run) faults.push("the run does not exist");
	if (state.runaway) {
		faults.push(`never finished: over ${deliveryLimit} deliveries`);
		return null;
	}
	if (!run) return null;
	if (state.cancelLanded && run.status !== "cancelled")
		faults.push(`cancel landed and the run ended ${run.status}`);
	for (const id of state.store.runIds()) {
		const status = state.store.peek(id)?.status;
		if (id !== runId && status && !finishedStatuses.includes(status))
			faults.push(`stuck: child run ${id} is ${status}`);
	}
	if (finishedStatuses.includes(run.status)) return run;
	faults.push(
		`stuck: the queue is empty and the run is ${run.status} at ${run.currentStep}`,
	);
	return null;
};

const sortedJson = (bag: Record<string, JsonValueType>): string =>
	JSON.stringify(
		Object.keys(bag)
			.sort()
			.map((key) => [key, bag[key]]),
	);

/** A child run's keys carry its id, so they sit beside the run's own. */
const keyed = (id: string, key: string): string =>
	id === runId ? key : `${id} ${key}`;

const outcomeOf = (state: StateType): OutcomeType => {
	const run = state.store.peek(runId);
	const runs = state.store
		.runIds()
		.map((id) => state.store.peek(id))
		.filter((one): one is RunType => one !== null);
	// A `tries:` counter says how often a step threw, which is what chaos changes.
	const counters = runs.flatMap((one) =>
		Object.entries(one.internal)
			.filter(([key]) => !key.startsWith("tries:"))
			.map(([key, value]): [string, JsonValueType] => [
				keyed(one.id, key),
				value,
			]),
	);
	const records = runs.flatMap((one) =>
		Object.entries(one.records).map(
			([key, record]): [string, JsonValueType] => [
				keyed(one.id, key),
				record.output,
			],
		),
	);
	const children = runs
		.filter((one) => one.id !== runId)
		.map((one) => [one.id, one.status, one.failure?.reason ?? null]);
	return {
		status: run?.status ?? "missing",
		currentStep: run?.currentStep ?? "",
		hold: JSON.stringify(run?.hold ?? null),
		holds: state.holds,
		records: Object.fromEntries(records),
		counters: sortedJson(Object.fromEntries(counters)),
		children: JSON.stringify(children),
		failure: run?.failure
			? `${run.failure.stepKey}: ${run.failure.reason}`
			: "",
		faults: state.store.faults,
		deliveries: state.deliveries,
		handlerCalls: state.handlerCalls,
		crashes: state.crashes,
		stalls: state.stalls,
		overlaps: state.overlaps,
		writeGiveUps: state.writeGiveUps,
		messagesSent: state.sent.length,
		messagesRead: run?.messages.filter((one) => one.readAt).length ?? 0,
		steered:
			run?.messages.filter(
				(one) => one.answer && one.answer.action !== "continue",
			).length ?? 0,
	};
};

/** Runs one scenario to the end and answers what it left behind. */
export const runScenario = async (
	scenario: ScenarioType,
	seed: number,
	chaosSeed: number | null,
	cleanDeliveries = 0,
): Promise<OutcomeType> => {
	const state = createState(scenario, chaosSeed, cleanDeliveries);
	const runner = createRunner(
		[scenario.workflow, ...(scenario.children ?? [])],
		runnerOptions(state, createHandler(scenario, seed)),
	);
	await startRun(state, runner, seed);
	state.starting = false;
	state.crashing = state.chaotic;
	while (await advance(state, runner));
	const finished = finishedRun(state);
	if (finished && state.chaotic && scenario.signals)
		state.store.faults.push(
			...steeringFaults(finished, state.sent, scenario.workflow.initialStep),
		);
	if (finished && state.chaotic)
		await redeliverEverything(state, runner, finished);
	return outcomeOf(state);
};
