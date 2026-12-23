/** @format */

/**
 * What a run becomes when it is sent a message, and when a steer answers.
 *
 * A message is kept on the run, so the write that reads it is the same write
 * that moves the run on. Two deliveries of one step can both ask the steer;
 * the first to save marks the messages read, and the other's write finds them
 * read and is dropped.
 *
 * A run is steered at two kinds of boundary: before a step outside every fan,
 * and before each branch of a fan that runs in order and is itself outside
 * every fan. A parallel fan's branches are not boundaries, so messages sent
 * while one is open are read at its join.
 */

import { fanItems } from "./graph.js";
import {
	countOf,
	fanTotalKey,
	gotosKey,
	loopKeyOf,
	pathOf,
	recordKeyOf,
	stepKeyAt,
} from "./keys.js";
import { passFor } from "./passes.js";
import {
	afterBranchEnd,
	afterStep,
	afterStepGoingTo,
	cancelled,
} from "./transitions.js";
import { finishedStatuses } from "./types.js";

import type { GraphType } from "./graph.js";
import type { FinishedStepType, WriteType } from "./transitions.js";
import type {
	JsonValueType,
	MessageType,
	RunEventType,
	RunType,
	SteerAnswerType,
	SteerContextType,
	StepSkippedType,
	StepType,
} from "./types.js";

/** The step a steer is asked before, and the messages it read. */
export type BoundaryType = {
	step: StepType;
	stepKey: string;
	pass: string;
	attempt: number;
	/** The indexes of the messages the steer was given. */
	indices: readonly number[];
};

const answers: readonly SteerAnswerType["action"][] = [
	"continue",
	"skip",
	"stop",
	"goto",
];

/** Whether a step is one a steerable run is steered before. */
export const isBoundary = (graph: GraphType, step: StepType): boolean => {
	if (graph.depthOf(step.name) === 0) return true;
	const fan = graph.fanOf(step.name);
	return (
		fan?.flow.kind === "fan" &&
		fan.flow.inOrder === true &&
		fan.flow.branch === step.name &&
		graph.depthOf(fan.name) === 0
	);
};

/** Why a steer's answer cannot be followed at a step, or null when it can. */
export const answerFault = (
	graph: GraphType,
	step: StepType,
	stepKey: string,
	answer: SteerAnswerType,
): string | null => {
	if (!answers.includes(answer?.action))
		return `the steer answered ${JSON.stringify(answer)} before ${stepKey}, which is not continue, skip, stop or goto`;
	if (answer.action !== "goto") return null;
	if (graph.depthOf(step.name) > 0)
		return `the steer answered goto before ${stepKey}, which is inside a fan; goto is for a step outside every fan`;
	const target = graph.stepNamed(answer.step);
	if (!target || graph.depthOf(target.name) > 0)
		return `the steer answered goto ${answer.step} before ${stepKey}, which is not a step outside every fan`;
	return null;
};

/** What a steer is given before a step. */
export const steerContextOf = (
	graph: GraphType,
	run: RunType,
	boundary: Omit<BoundaryType, "indices">,
): SteerContextType => {
	const { step, stepKey, pass, attempt } = boundary;
	const fan = graph.fanOf(step.name);
	const index = pathOf(stepKey).at(-1);
	const items =
		fan && index !== undefined
			? fanItems(
					fan,
					run.records[recordKeyOf(fan.name, passFor(graph, run, fan.name))]
						?.output ?? null,
				)
			: [];
	return {
		runId: run.id,
		workflow: run.workflowName,
		step: step.name,
		key: stepKey,
		pass,
		attempt,
		input: run.input,
		messages: run.messages.filter((message) => message.readAt === null),
		earlier: run.messages.filter((message) => message.readAt !== null),
		outputs: Object.fromEntries(
			Object.entries(run.records).map(([key, record]) => [
				key,
				record.output,
			]),
		),
		branch:
			fan && index !== undefined
				? { index, item: items[index] ?? null, of: items.length }
				: null,
	};
};

/** Keeps a message on a run that has not finished and does not hold it already. */
export const signalled = (
	run: RunType,
	id: string,
	body: JsonValueType,
	at: string,
): WriteType | null => {
	if (
		finishedStatuses.includes(run.status) ||
		run.messages.some((message) => message.id === id)
	)
		return null;
	const message: MessageType = {
		id,
		index: run.messages.length,
		body,
		sentAt: at,
		readAt: null,
		answer: null,
	};
	return {
		run: { ...run, updatedAt: at, messages: [...run.messages, message] },
		dispatches: [],
		events: [
			{
				runId: run.id,
				stepKey: run.currentStep,
				attempt: 0,
				at,
				type: "runSignalled",
				detail: { id, index: message.index },
			},
		],
	};
};

/** Ends a fan that runs in order at the branch about to start: it and every later branch are skipped, and the join runs. */
const afterFanStopped = (
	graph: GraphType,
	run: RunType,
	fan: StepType,
	finished: FinishedStepType,
): WriteType | null => {
	if (fan.flow.kind !== "fan") return null;
	const { branch } = fan.flow;
	const fanPath = pathOf(finished.stepKey).slice(0, -1);
	const total = countOf(run.internal[fanTotalKey(stepKeyAt(branch, fanPath))]);
	let write = afterBranchEnd(graph, run, fan, finished);
	for (
		let later = (pathOf(finished.stepKey).at(-1) ?? 0) + 1;
		write && later < total;
		later += 1
	) {
		const stepKey = stepKeyAt(branch, [...fanPath, later]);
		write = afterBranchEnd(graph, write.run, fan, {
			...finished,
			stepKey,
			pass: passFor(graph, write.run, stepKey),
		});
	}
	return write;
};

/** Marks the messages a steer read and follows its answer, in one write. */
export const steered = (
	graph: GraphType,
	run: RunType,
	boundary: BoundaryType,
	answer: SteerAnswerType,
	at: string,
): WriteType | null => {
	const { step, stepKey, pass, attempt, indices } = boundary;
	if (
		run.status !== "running" ||
		run.records[recordKeyOf(stepKey, pass)] !== undefined ||
		indices.some((index) => run.messages[index]?.readAt !== null)
	)
		return null;
	const read: RunType = {
		...run,
		updatedAt: at,
		messages: run.messages.map((message) =>
			indices.includes(message.index)
				? { ...message, readAt: { stepKey, pass }, answer }
				: message,
		),
	};
	const event: RunEventType = {
		runId: run.id,
		stepKey,
		attempt,
		at,
		type: "runSteered",
		detail: { answer, messages: indices.length },
	};
	const told = (write: WriteType | null): WriteType | null =>
		write && { ...write, events: [event, ...(write.events ?? [])] };

	if (answer.action === "continue") return told({ run: read, dispatches: [] });
	const reason =
		answer.action === "goto"
			? `went to ${answer.step}`
			: (answer.reason ??
				(answer.action === "stop" ? "stopped" : "skipped"));
	const fan =
		graph.depthOf(step.name) > 0 ? graph.fanOf(step.name) : undefined;
	if (!fan && answer.action === "stop")
		return told(cancelled(read, reason, at));
	const skipped: StepSkippedType = { skipped: true, reason };
	const replacesOn = graph.loopsKeepingLatest(step.name);
	const finished: FinishedStepType = {
		step,
		stepKey,
		pass,
		attempt,
		output: skipped,
		chosen: null,
		at,
		...(replacesOn.length > 0 ? { replacesOn } : {}),
	};
	if (answer.action === "goto") {
		// Every loop counts again from the step gone to, on a pass no record has.
		const internal = Object.fromEntries(
			Object.entries(read.internal).map(([key, value]) => [
				key,
				loopKeyOf(key) === null ? value : 0,
			]),
		);
		internal[gotosKey] = countOf(read.internal[gotosKey]) + 1;
		return told(
			afterStepGoingTo(graph, { ...read, internal }, finished, answer.step),
		);
	}
	if (!fan) return told(afterStep(graph, read, finished));
	return told(
		answer.action === "stop"
			? afterFanStopped(graph, read, fan, finished)
			: afterBranchEnd(graph, read, fan, finished),
	);
};
