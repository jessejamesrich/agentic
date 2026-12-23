/** @format */

/**
 * What a run becomes after each thing that can happen to it.
 *
 * Every function here is pure. It takes the run as it stands and answers the
 * write to try, or null when the run shows there is nothing left to do: the
 * step already has a record, or the run is no longer running. A step's write
 * lands only in a running run, which is what keeps a cancel from being undone
 * by work that was already under way.
 *
 * A step outside every fan moves the run's current step. A step inside a
 * fan's branch leaves it where it is and writes the steps it dispatched into
 * its own record, so a redelivery can dispatch them again.
 *
 * A failure in a branch whose fan fails its run passes out to the nearest fan
 * around it that collects, and ends that fan's branch. The ending is recorded
 * on the join of the fan inside it, which then never runs, and that record is
 * what stops the rest of the branch. With no fan that collects, the run fails,
 * or goes to the workflow's error step and leaves its outermost fan, whose
 * branches then do no more work.
 */

import {
	childKey,
	countOf,
	failedChildrenKey,
	fanEndedKey,
	fanTotalKey,
	passOfRecordKey,
	passReplaces,
	pathOf,
	recordKeyOf,
	stepKeyAt,
	triesKey,
	withoutPass,
} from "./keys.js";
import { fanItems } from "./graph.js";
import { countPass, passFor } from "./passes.js";
import { currentDispatch, dispatchOf, pendingDispatches } from "./pending.js";
import { finishedStatuses } from "./types.js";

import type { GraphType } from "./graph.js";
import type {
	DispatchType,
	HoldSubjectType,
	JsonObjectType,
	JsonValueType,
	RunEventType,
	RunType,
	StepFailureType,
	StepType,
} from "./types.js";

/** A run to save, the jobs to enqueue once it is saved, and the events to emit. */
export type WriteType = {
	run: RunType;
	dispatches: DispatchType[];
	events?: RunEventType[];
};

/** A step that has finished its work and is ready to be recorded. */
export type FinishedStepType = {
	step: StepType;
	stepKey: string;
	pass: string;
	attempt: number;
	output: JsonValueType;
	/** The step a `choice` picked, or null. */
	chosen: string | null;
	at: string;
	/** The loops counting the step that keep only their latest pass: its record replaces the one an earlier pass of them wrote. */
	replacesOn?: readonly string[];
};

/** The job that wakes the step waiting on a run that is over, when another run started it. */
const parentDispatch = (run: RunType): DispatchType[] =>
	run.parent ? [{ ...run.parent }] : [];

/** The job that wakes a parent's waiting step again, for a run that is over, so a redelivery can replace a lost one. */
export const parentWake = (run: RunType): DispatchType[] =>
	finishedStatuses.includes(run.status) && run.failure?.recoverable !== true
		? parentDispatch(run)
		: [];

const canRecord = (run: RunType, recordKey: string): boolean =>
	run.status === "running" && run.records[recordKey] === undefined;

/** The records an earlier pass of the step wrote that this one replaces, in a loop that keeps only its latest pass. */
const replacedBy = (run: RunType, finished: FinishedStepType): string[] =>
	(finished.replacesOn ?? []).length === 0
		? []
		: Object.keys(run.records).filter(
				(key) =>
					withoutPass(key) === finished.stepKey &&
					passReplaces(
						finished.pass,
						passOfRecordKey(key),
						finished.replacesOn ?? [],
					),
			);

/**
 * Writes a finished step's record. In a loop that keeps only its latest pass
 * it replaces the step's record from the pass before, with the tries and the
 * child run noted under that record, and counts the passes the step has run.
 */
const withRecord = (run: RunType, finished: FinishedStepType): RunType => {
	const replaced = replacedBy(run, finished);
	const records = { ...run.records };
	const internal = { ...run.internal };
	let runs = 1;
	for (const key of replaced) {
		runs = Math.max(runs, (records[key]?.runs ?? 1) + 1);
		delete records[key];
		delete internal[triesKey(key)];
		delete internal[childKey(key)];
		delete internal[failedChildrenKey(key)];
	}
	records[recordKeyOf(finished.stepKey, finished.pass)] = {
		completedAt: finished.at,
		sequence: run.revision,
		attempt: finished.attempt,
		output: finished.output,
		...((finished.replacesOn ?? []).length > 0 ? { runs } : {}),
	};
	return { ...run, updatedAt: finished.at, records, internal };
};

/** Writes the steps a recorded step dispatched into its record. */
const withDispatched = (
	run: RunType,
	recordKey: string,
	stepKeys: readonly string[],
	graph: GraphType,
): WriteType => {
	const record = run.records[recordKey];
	const dispatched = stepKeys.map((stepKey) => ({
		stepKey,
		pass: passFor(graph, run, stepKey),
	}));
	const dispatches = dispatched.map((target) =>
		dispatchOf(graph, run, target.stepKey, target.pass),
	);
	return {
		run: record
			? {
					...run,
					records: {
						...run.records,
						[recordKey]: { ...record, dispatched },
					},
				}
			: run,
		dispatches,
	};
};

/** Counts a fan's branches in `internal` and answers the step keys to start: one per item, or the join for none. */
const startFan = (
	internal: JsonObjectType,
	fan: StepType,
	path: readonly number[],
	output: JsonValueType,
): string[] => {
	if (fan.flow.kind !== "fan") return [];
	const { branch, join } = fan.flow;
	const items = fanItems(fan, output);
	const fanKey = stepKeyAt(branch, path);
	internal[fanTotalKey(fanKey)] = items.length;
	internal[fanEndedKey(fanKey)] = 0;
	if (items.length === 0) return [stepKeyAt(join, path)];
	if (fan.flow.inOrder === true) return [stepKeyAt(branch, [...path, 0])];
	return items.map((_item, index) => stepKeyAt(branch, [...path, index]));
};

/** Asks the queue to hold a write's dispatches for a while, when a wait is given. */
const afterWait = (write: WriteType, waitMs: number | undefined): WriteType =>
	waitMs === undefined
		? write
		: {
				...write,
				dispatches: write.dispatches.map((dispatch) => ({
					...dispatch,
					delayMs: waitMs,
				})),
			};

/** Moves a run on from a recorded step that is outside every fan. */
const moveOn = (
	graph: GraphType,
	recorded: RunType,
	finished: FinishedStepType,
): WriteType => {
	const { step, stepKey, pass, attempt, output, chosen, at } = finished;
	const { flow } = step;

	if (flow.kind === "end")
		return {
			run: { ...recorded, status: "succeeded", output },
			dispatches: parentDispatch(recorded),
			events: [
				{ runId: recorded.id, stepKey, attempt, at, type: "runFinished" },
			],
		};
	if (flow.kind === "fail")
		return (
			failed(
				recorded,
				{ stepKey, reason: flow.reason, recoverable: false },
				at,
			) ?? { run: recorded, dispatches: [] }
		);

	const internal = { ...recorded.internal };
	const moveTo = (currentStep: string): WriteType => {
		const run = { ...recorded, internal, currentStep };
		return { run, dispatches: currentDispatch(graph, run) };
	};

	if (flow.kind === "next") return moveTo(flow.step);
	if (flow.kind === "choice")
		return moveTo(chosen ?? flow.steps[0] ?? recorded.currentStep);
	if (flow.kind === "loop") {
		const { stepName, repeats } = countPass(graph, internal, step, []);
		return afterWait(moveTo(stepName), repeats ? flow.waitMs : undefined);
	}

	const started = startFan(internal, step, [], output);
	if (started[0] === flow.join) return moveTo(flow.join);
	return withDispatched(
		{ ...recorded, internal, currentStep: flow.branch },
		recordKeyOf(stepKey, pass),
		started,
		graph,
	);
};

/** Records a finished step outside every fan and moves the run on. */
export const afterStep = (
	graph: GraphType,
	run: RunType,
	finished: FinishedStepType,
): WriteType | null =>
	canRecord(run, recordKeyOf(finished.stepKey, finished.pass))
		? moveOn(graph, withRecord(run, finished), finished)
		: null;

/** Records a finished step outside every fan and moves the run to a step its flow does not name. */
export const afterStepGoingTo = (
	graph: GraphType,
	run: RunType,
	finished: FinishedStepType,
	target: string,
): WriteType | null => {
	if (!canRecord(run, recordKeyOf(finished.stepKey, finished.pass)))
		return null;
	const moved = { ...withRecord(run, finished), currentStep: target };
	return { run: moved, dispatches: currentDispatch(graph, moved) };
};

/** Records a finished step and holds the run there, dispatching nothing. */
export const afterStepThatHolds = (
	run: RunType,
	finished: FinishedStepType,
	reason: string,
	subject?: HoldSubjectType,
): WriteType | null => {
	const { stepKey, pass, attempt, chosen, at } = finished;
	if (!canRecord(run, recordKeyOf(stepKey, pass))) return null;
	return {
		run: {
			...withRecord(run, finished),
			status: "held",
			hold: {
				stepKey,
				pass,
				reason,
				chosen,
				...(subject ? { subject } : {}),
			},
		},
		dispatches: [],
		events: [
			{
				runId: run.id,
				stepKey,
				attempt,
				at,
				type: "runHeld",
				detail: { reason },
			},
		],
	};
};

/** Records a finished step inside a branch and dispatches what follows it in that branch. */
export const afterBranchStep = (
	graph: GraphType,
	run: RunType,
	finished: FinishedStepType,
): WriteType | null => {
	const { step, stepKey, pass, output, chosen } = finished;
	const recordKey = recordKeyOf(stepKey, pass);
	if (!canRecord(run, recordKey)) return null;
	const path = pathOf(stepKey);
	const recorded = withRecord(run, finished);
	const internal = { ...recorded.internal };
	const { flow } = step;
	const inBranch = (stepName: string): string[] => [stepKeyAt(stepName, path)];

	let following = inBranch(step.name);
	let waitMs: number | undefined;
	if (flow.kind === "next") following = inBranch(flow.step);
	if (flow.kind === "choice")
		following = inBranch(chosen ?? flow.steps[0] ?? step.name);
	if (flow.kind === "loop") {
		const { stepName, repeats } = countPass(graph, internal, step, path);
		following = inBranch(stepName);
		waitMs = repeats ? flow.waitMs : undefined;
	}
	if (flow.kind === "fan") following = startFan(internal, step, path, output);

	return afterWait(
		withDispatched({ ...recorded, internal }, recordKey, following, graph),
		waitMs,
	);
};

/** Records a step that is out of attempts as failed and runs the step its `onError` names. */
export const afterStepError = (
	graph: GraphType,
	run: RunType,
	finished: FinishedStepType,
	errorStep: string,
): WriteType | null => {
	const recordKey = recordKeyOf(finished.stepKey, finished.pass);
	if (!canRecord(run, recordKey)) return null;
	const path = pathOf(finished.stepKey);
	const recorded = withRecord(run, finished);
	if (path.length > 0)
		return withDispatched(
			recorded,
			recordKey,
			[stepKeyAt(errorStep, path)],
			graph,
		);
	const moved = { ...recorded, currentStep: errorStep };
	return { run: moved, dispatches: currentDispatch(graph, moved) };
};

/** Records a finished step and fails the run, for a step inside a branch whose flow is `fail`. */
export const afterStepThatFails = (
	run: RunType,
	finished: FinishedStepType,
	reason: string,
): WriteType | null =>
	canRecord(run, recordKeyOf(finished.stepKey, finished.pass))
		? failed(
				withRecord(run, finished),
				{ stepKey: finished.stepKey, reason, recoverable: false },
				finished.at,
			)
		: null;

/** Records the end of a branch, and starts the fan's join when it was the last to end. */
export const afterBranchEnd = (
	graph: GraphType,
	run: RunType,
	fan: StepType,
	finished: FinishedStepType,
): WriteType | null => {
	if (fan.flow.kind !== "fan") return null;
	const recordKey = recordKeyOf(finished.stepKey, finished.pass);
	if (!canRecord(run, recordKey)) return null;
	const fanPath = pathOf(finished.stepKey).slice(0, -1);
	const fanKey = stepKeyAt(fan.flow.branch, fanPath);
	const ended = countOf(run.internal[fanEndedKey(fanKey)]) + 1;
	const written = withRecord(run, finished);
	const ending = written.records[recordKey];
	const recorded = ending
		? {
				...written,
				records: {
					...written.records,
					[recordKey]: { ...ending, endsBranch: true as const },
				},
			}
		: written;
	const counted = {
		...recorded,
		internal: { ...recorded.internal, [fanEndedKey(fanKey)]: ended },
	};

	if (ended < countOf(run.internal[fanTotalKey(fanKey)]))
		return fan.flow.inOrder === true
			? withDispatched(
					counted,
					recordKey,
					[stepKeyAt(fan.flow.branch, [...fanPath, ended])],
					graph,
				)
			: { run: counted, dispatches: [] };

	if (fanPath.length === 0) {
		const joined = { ...counted, currentStep: fan.flow.join };
		return { run: joined, dispatches: currentDispatch(graph, joined) };
	}
	return withDispatched(
		counted,
		recordKey,
		[stepKeyAt(fan.flow.join, fanPath)],
		graph,
	);
};

/** Records a failed step in a branch and ends the branch of the nearest fan around it that collects. */
export const afterBranchFailure = (
	graph: GraphType,
	run: RunType,
	catcher: StepType,
	step: Omit<FinishedStepType, "output">,
	failure: StepFailureType,
): WriteType | null => {
	const finished = { ...step, output: failure };
	let inside = graph.fanOf(finished.step.name);
	if (inside === catcher) return afterBranchEnd(graph, run, catcher, finished);
	while (inside && graph.fanOf(inside.name) !== catcher)
		inside = graph.fanOf(inside.name);
	const join =
		inside?.flow.kind === "fan"
			? graph.stepNamed(inside.flow.join)
			: undefined;
	if (!join) return null;
	const recordKey = recordKeyOf(finished.stepKey, finished.pass);
	const joinKey = stepKeyAt(
		join.name,
		pathOf(finished.stepKey).slice(0, graph.depthOf(join.name)),
	);
	const joinPass = passFor(graph, run, joinKey);
	const joinRecordKey = recordKeyOf(joinKey, joinPass);
	if (!canRecord(run, recordKey) || !canRecord(run, joinRecordKey))
		return null;
	const write = afterBranchEnd(graph, withRecord(run, finished), catcher, {
		...finished,
		step: join,
		stepKey: joinKey,
		pass: joinPass,
		chosen: null,
		output: {
			...failure,
			reason: `${finished.stepKey} failed: ${failure.reason}`,
		},
	});
	const ending = write?.run.records[recordKey];
	if (!write || !ending) return write;
	// The failed step's record carries what the ending dispatched, since it is the job a queue redelivers.
	const { dispatched } = write.run.records[joinRecordKey] ?? {};
	return {
		...write,
		run: {
			...write.run,
			records: {
				...write.run.records,
				[recordKey]: {
					...ending,
					endsBranch: true,
					...(dispatched ? { dispatched } : {}),
				},
			},
		},
	};
};

/** Records a failed step in a branch that no fan collects and moves the run out of its fans to the workflow's error step. */
export const afterBranchFailureToError = (
	graph: GraphType,
	run: RunType,
	step: Omit<FinishedStepType, "output">,
	failure: StepFailureType,
	errorStep: string,
): WriteType | null => {
	const outermost = graph.outermostFanOf(step.step.name);
	const recordKey = recordKeyOf(step.stepKey, step.pass);
	if (
		outermost?.flow.kind !== "fan" ||
		run.currentStep !== outermost.flow.branch ||
		!canRecord(run, recordKey)
	)
		return null;
	const recorded = withRecord(run, { ...step, output: failure });
	const ending = recorded.records[recordKey];
	const moved: RunType = {
		...recorded,
		currentStep: errorStep,
		records: ending
			? {
					...recorded.records,
					[recordKey]: { ...ending, endsBranch: true },
				}
			: recorded.records,
	};
	return { run: moved, dispatches: currentDispatch(graph, moved) };
};

/** Notes the child run a step has asked for, so a redelivery finds it and does not ask again. */
export const afterChildAsked = (
	run: RunType,
	recordKey: string,
	asked: { input: JsonObjectType; chosen: string | null },
	at: string,
): WriteType | null =>
	canRecord(run, recordKey) && run.internal[childKey(recordKey)] === undefined
		? {
				run: {
					...run,
					updatedAt: at,
					internal: { ...run.internal, [childKey(recordKey)]: asked },
				},
				dispatches: [],
			}
		: null;

/** Counts a step's child run that failed as a failed attempt, and forgets it, so the next attempt starts another. */
export const afterChildFailed = (
	run: RunType,
	recordKey: string,
	failedBefore: number,
	at: string,
): WriteType | null => {
	if (
		!canRecord(run, recordKey) ||
		run.internal[childKey(recordKey)] === undefined ||
		countOf(run.internal[failedChildrenKey(recordKey)]) !== failedBefore
	)
		return null;
	const internal = {
		...run.internal,
		[triesKey(recordKey)]: countOf(run.internal[triesKey(recordKey)]) + 1,
		[failedChildrenKey(recordKey)]:
			countOf(run.internal[failedChildrenKey(recordKey)]) + 1,
	};
	delete internal[childKey(recordKey)];
	return { run: { ...run, updatedAt: at, internal }, dispatches: [] };
};

/** Counts one failed attempt of a step that will be tried again. */
export const afterFailedAttempt = (
	run: RunType,
	recordKey: string,
	at: string,
): WriteType | null =>
	canRecord(run, recordKey)
		? {
				run: {
					...run,
					updatedAt: at,
					internal: {
						...run.internal,
						[triesKey(recordKey)]:
							countOf(run.internal[triesKey(recordKey)]) + 1,
					},
				},
				dispatches: [],
			}
		: null;

/** Fails a run that has not already finished. */
export const failed = (
	run: RunType,
	failure: { stepKey: string; reason: string; recoverable: boolean },
	at: string,
): WriteType | null =>
	finishedStatuses.includes(run.status)
		? null
		: {
				run: { ...run, status: "failed", updatedAt: at, failure },
				dispatches: failure.recoverable ? [] : parentDispatch(run),
				events: [
					{
						runId: run.id,
						stepKey: failure.stepKey,
						attempt: 0,
						at,
						type: "runFailed",
						detail: {
							reason: failure.reason,
							recoverable: failure.recoverable,
						},
					},
				],
			};

/** Cancels a run that has not already finished. */
export const cancelled = (
	run: RunType,
	reason: string,
	at: string,
): WriteType | null =>
	finishedStatuses.includes(run.status)
		? null
		: {
				run: {
					...run,
					status: "cancelled",
					updatedAt: at,
					failure: {
						stepKey: run.currentStep,
						reason,
						recoverable: false,
					},
				},
				dispatches: parentDispatch(run),
				events: [
					{
						runId: run.id,
						stepKey: run.currentStep,
						attempt: 0,
						at,
						type: "runCancelled",
						detail: { reason },
					},
				],
			};

/** Moves a held run on from the step that held, writing the decision on that step's record. */
export const released = (
	graph: GraphType,
	run: RunType,
	decision: JsonValueType,
	at: string,
): WriteType | null => {
	const { hold } = run;
	const step = graph.stepNamed(run.currentStep);
	if (run.status !== "held" || !hold || !step) return null;
	const recordKey = recordKeyOf(hold.stepKey, hold.pass);
	const record = run.records[recordKey];
	const write = moveOn(
		graph,
		{
			...run,
			status: "running",
			hold: null,
			updatedAt: at,
			records: record
				? { ...run.records, [recordKey]: { ...record, decision } }
				: run.records,
		},
		{
			step,
			stepKey: hold.stepKey,
			pass: hold.pass,
			attempt: 0,
			output: record?.output ?? null,
			chosen: hold.chosen,
			at,
		},
	);
	return {
		...write,
		events: [
			{
				runId: run.id,
				stepKey: hold.stepKey,
				attempt: 0,
				at,
				type: "runReleased",
				detail: { decision },
			},
			...(write.events ?? []),
		],
	};
};

/** Puts a recoverable failed run back to work, dropping a deadline that has passed. */
export const resumed = (
	graph: GraphType,
	run: RunType,
	deadlineAt: string | null | undefined,
	at: string,
): WriteType | null => {
	if (run.status !== "failed" || !run.failure?.recoverable) return null;
	const deadlinePassed =
		run.deadlineAt !== null && Date.parse(run.deadlineAt) < Date.parse(at);
	const kept = deadlinePassed ? null : run.deadlineAt;
	const running: RunType = {
		...run,
		status: "running",
		failure: null,
		updatedAt: at,
		deadlineAt: deadlineAt === undefined ? kept : deadlineAt,
	};
	return { run: running, dispatches: pendingDispatches(graph, running) };
};
