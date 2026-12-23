/** @format */

/**
 * The queue and the runner's wiring, and everything that goes wrong in them.
 *
 * A clean run delivers one job at a time, in order. A chaotic run draws on the
 * run's seeded generator at every step:
 *
 *   - jobs are taken from the queue in a random order, several at a time
 *   - an enqueue may put its job on the queue twice
 *   - a write or an enqueue may crash, before or after it took effect
 *   - a handler may throw on an attempt that is not its last
 *   - a handler may stall while the queue carries on without it
 *   - a delivery may wait inside its handler while a second delivery of the
 *     same job runs from start to finish
 *   - a cancel may land beside a batch, and the clock may jump past the
 *     run's deadline
 *
 * A job whose delivery throws goes back on the queue, as a queue that
 * redelivers would have it.
 */

import { ChildRunFailedError, RunWriteConflictError } from "../../src";
import { PersistentStepError, TransientStepError } from "./handler";
import { stepOf } from "./scenarios";
import { steerAnswerOf } from "./steer";
import {
	CrashError,
	createGate,
	deliveryLimit,
	hourMs,
	jobId,
	retryLimit,
	runId,
} from "./state";

import type {
	DispatchType,
	JsonValueType,
	RunnerOptionsType,
	RunnerType,
	StepContextType,
} from "../../src";
import type { SignalType } from "./steer";
import type { StateType } from "./state";

const transientOdds = 0.08;

/** Yields a random number of times, so concurrent deliveries interleave differently on every seed. */
const pause = async (state: StateType): Promise<void> => {
	if (!state.chaotic) return;
	const turns = Math.floor(state.random() * 3);
	for (let turn = 0; turn < turns; turn += 1) await Promise.resolve();
	if (state.random() < 0.05)
		await new Promise((resolve) => setImmediate(resolve));
};

const crashOdds = (state: StateType): number => state.scenario.crashes ?? 0.04;

const startCrashOdds = (state: StateType): number =>
	state.scenario.startCrash ? 0.3 : crashOdds(state);

const maybeCrash = (state: StateType, where: string, odds: number): void => {
	if (!state.crashing || state.random() >= odds) return;
	state.crashes += 1;
	throw new CrashError(where);
};

/** Waits at the job's gate, when a second delivery of the job is about to run. */
const waitAtGate = async (
	state: StateType,
	context: StepContextType,
): Promise<void> => {
	const gate = state.gates.get(
		jobId({ runId: context.runId, stepKey: context.key, pass: context.pass }),
	);
	if (!gate || gate.taken) return;
	gate.taken = true;
	gate.reach();
	await gate.opened;
};

/** Stalls until the queue has made some more deliveries, or has nothing else to do. */
const maybeStall = async (state: StateType): Promise<void> => {
	const odds = state.scenario.stalls ?? 0.03;
	if (!state.chaotic || !state.draining || state.random() >= odds) return;
	const untilDelivery = state.deliveries + 1 + Math.floor(state.random() * 40);
	state.stalls += 1;
	await new Promise<void>((resume) => {
		state.stalled.push({ untilDelivery, resume });
		state.stallSignal();
	});
};

export const runnerOptions = (
	state: StateType,
	handler: (context: StepContextType) => JsonValueType,
): RunnerOptionsType => ({
	loadRun: async (id) => {
		await pause(state);
		return state.store.loadRun(id);
	},
	createRun: async (run) => {
		maybeCrash(state, "before the create", startCrashOdds(state));
		await state.store.createRun(run);
		maybeCrash(state, "after the create", startCrashOdds(state));
	},
	saveRun: async (run, expectedRevision) => {
		await pause(state);
		maybeCrash(state, "before the write", crashOdds(state));
		const saved = await state.store.saveRun(run, expectedRevision);
		maybeCrash(state, "after the write", crashOdds(state));
		return saved;
	},
	enqueue: async (dispatch) => {
		const odds = state.starting ? startCrashOdds(state) : crashOdds(state);
		maybeCrash(state, "before an enqueue", odds);
		state.queue.push(dispatch);
		state.enqueued.set(jobId(dispatch), { ...dispatch });
		const duplicateOdds = state.scenario.duplicates ?? 0.08;
		if (state.chaotic && state.random() < duplicateOdds)
			state.queue.push({ ...dispatch });
	},
	runStep: async (context) => {
		state.handlerCalls += 1;
		await pause(state);
		await waitAtGate(state, context);
		await maybeStall(state);
		// Never on the last attempt, nor on a step that starts a child run, whose failed children spend the same attempts.
		if (
			state.chaotic &&
			context.attempt < 2 &&
			stepOf(state.scenario, context.step)?.workflow === undefined &&
			state.random() < transientOdds
		)
			throw new TransientStepError(`${context.key} fails this once`);
		return handler(context);
	},
	// Fails as a handler does, never on the last attempt, and answers from the messages alone.
	...(state.scenario.workflow.steerable === true
		? {
				steer: async (context) => {
					await pause(state);
					if (
						state.chaotic &&
						context.attempt < 2 &&
						state.random() < transientOdds
					)
						throw new TransientStepError(
							`the steer before ${context.key} fails this once`,
						);
					return steerAnswerOf(
						context.messages.map((message) => message.body),
						context.branch !== null,
						state.scenario.workflow.initialStep,
					);
				},
			}
		: {}),
	now: () => new Date(Date.now() + state.clockOffsetMs),
	maxAttempts: 3,
	maxWriteAttempts: state.scenario.maxWriteAttempts ?? 64,
});

/** Hands one job to the runner, and puts it back on the queue when that throws. */
const deliverOnce = async (
	state: StateType,
	runner: RunnerType,
	dispatch: DispatchType,
): Promise<void> => {
	state.deliveries += 1;
	try {
		await runner.execute(dispatch);
	} catch (error) {
		if (error instanceof RunWriteConflictError) state.writeGiveUps += 1;
		const expected =
			error instanceof CrashError ||
			error instanceof RunWriteConflictError ||
			error instanceof ChildRunFailedError ||
			error instanceof TransientStepError ||
			error instanceof PersistentStepError;
		if (!expected)
			state.store.faults.push(
				`execute threw something else: ${String(error).slice(0, 200)}`,
			);
		state.queue.push(dispatch);
	}
};

/** Delivers a job, sometimes holding it inside its handler while a second delivery of the same job finishes. */
export const deliver = async (
	state: StateType,
	runner: RunnerType,
	dispatch: DispatchType,
): Promise<void> => {
	const id = jobId(dispatch);
	const odds = state.scenario.overlaps ?? 0.05;
	const overlap =
		state.chaotic &&
		state.draining &&
		!state.gates.has(id) &&
		state.random() < odds;
	if (!overlap) return deliverOnce(state, runner, dispatch);
	const gate = createGate();
	state.gates.set(id, gate);
	const first = deliverOnce(state, runner, dispatch);
	await Promise.race([gate.reached, first]);
	state.gates.delete(id);
	if (gate.taken) {
		state.overlaps += 1;
		await deliverOnce(state, runner, { ...dispatch });
		gate.open();
	}
	await first;
};

const track = (state: StateType, job: Promise<void>): Promise<void> => {
	const tracked = job.finally(() => state.inFlight.delete(tracked));
	state.inFlight.add(tracked);
	return tracked;
};

const nextStall = (state: StateType): Promise<void> =>
	new Promise<void>((resolve) => {
		state.stallSignal = resolve;
	});

const resumeStalled = (state: StateType): void => {
	for (const one of state.stalled.splice(0)) {
		if (one.untilDelivery <= state.deliveries || state.queue.length === 0)
			one.resume();
		else state.stalled.push(one);
	}
};

const takeBatch = (state: StateType): DispatchType[] => {
	const batch: DispatchType[] = [];
	const size = 1 + Math.floor(state.random() * (state.scenario.batch ?? 4));
	for (let taken = 0; taken < size && state.queue.length > 0; taken += 1)
		batch.push(
			...state.queue.splice(
				Math.floor(state.random() * state.queue.length),
				1,
			),
		);
	return batch;
};

/** Cancels the run as a caller that tries again when `cancel` crashes. */
const cancelRun = async (
	state: StateType,
	runner: RunnerType,
): Promise<void> => {
	await pause(state);
	for (let tries = 0; tries < retryLimit; tries += 1) {
		try {
			await runner.cancel(runId, "stopped by hand");
			break;
		} catch (error) {
			if (error instanceof CrashError) continue;
			state.store.faults.push(`cancel threw ${String(error)}`);
			break;
		}
	}
	if (state.store.peek(runId)?.status === "cancelled")
		state.cancelLanded = true;
};

/** Sends a message as a caller that tries again when `signal` crashes, noting whether the run holds it. */
const sendSignal = async (
	state: StateType,
	runner: RunnerType,
	signal: SignalType,
): Promise<void> => {
	await pause(state);
	for (let tries = 0; tries < retryLimit; tries += 1) {
		try {
			const kept = await runner.signal(runId, {
				id: signal.id,
				body: signal.body,
			});
			state.sent.push({ ...signal, kept });
			return;
		} catch (error) {
			if (error instanceof CrashError) continue;
			state.store.faults.push(`signal threw ${String(error)}`);
			return;
		}
	}
	state.sent.push({ ...signal, kept: null });
};

const passDeadline = (state: StateType): void => {
	const due =
		!state.deadlinePassed &&
		state.deadlinePassesAtDelivery >= 0 &&
		state.deliveries >= state.deadlinePassesAtDelivery;
	if (!due) return;
	state.deadlinePassed = true;
	state.clockOffsetMs += 2 * hourMs;
};

const cancelIsDue = (state: StateType): boolean =>
	!state.cancelRequested &&
	state.cancelAtDelivery >= 0 &&
	state.deliveries >= state.cancelAtDelivery;

/** Starts a random batch of deliveries together, and moves on when they finish or one stalls. */
const deliverBatch = async (
	state: StateType,
	runner: RunnerType,
): Promise<void> => {
	passDeadline(state);
	const stalled = nextStall(state);
	const work = takeBatch(state).map((one) =>
		track(state, deliver(state, runner, one)),
	);
	if (cancelIsDue(state)) {
		state.cancelRequested = true;
		// Beside the batch, so a handler is in flight when the cancel lands.
		work.push(track(state, cancelRun(state, runner)));
	}
	for (
		let due = state.signals[0];
		due && due.at <= state.deliveries;
		due = state.signals[0]
	) {
		state.signals.shift();
		work.push(track(state, sendSignal(state, runner, due)));
	}
	await Promise.race([Promise.all(work), stalled]);
};

/** Delivers until the queue is empty and nothing is in flight. */
export const drain = async (
	state: StateType,
	runner: RunnerType,
): Promise<void> => {
	while (state.queue.length > 0 || state.inFlight.size > 0) {
		resumeStalled(state);
		if (state.queue.length === 0) {
			await Promise.race([...state.inFlight, nextStall(state)]);
			continue;
		}
		if (state.deliveries > deliveryLimit) {
			state.runaway = true;
			return;
		}
		if (state.chaotic) {
			await deliverBatch(state, runner);
			continue;
		}
		const next = state.queue.shift();
		if (next) await deliver(state, runner, next);
	}
};
