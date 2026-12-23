/** @format */

/**
 * Builds what a step is handed.
 *
 * A step sees the outputs of the steps it declared in `reads`, and only the
 * ones on its own path: its own branch, the branches around it and the ones
 * inside it. A branch beside it runs at the same time, so what that branch has
 * recorded so far depends on timing, and a step handed timing gets a different
 * input each run.
 *
 * Reading a step it did not declare is reported and not thrown. A throw inside
 * a handler is a failure the queue retries, and this is a fault in the handler
 * that every retry would repeat.
 */

import { createGraph, fanItems } from "./graph.js";
import {
	isSamePath,
	onSamePath,
	firstPass,
	passSeparator,
	pathOf,
	recordKeyOf,
	stepKeyAt,
	stepNameOf,
	withoutPass,
} from "./keys.js";
import { passFor } from "./passes.js";

import type { GraphType } from "./graph.js";
import type {
	BranchResultType,
	BranchType,
	FailureSeenType,
	JsonValueType,
	RunType,
	StepFailureType,
	StepRecordType,
	StepType,
	WorkflowType,
} from "./types.js";

type UndeclaredReadType = (key: string) => void;

const readsStep = (step: StepType, stepName: string): boolean =>
	(step.reads ?? []).includes("*") || (step.reads ?? []).includes(stepName);

/** Wraps values so that reading a step this one did not declare is reported. */
const reportingUndeclaredReads = (
	graph: GraphType,
	step: StepType,
	values: Record<string, JsonValueType>,
	onUndeclaredRead: UndeclaredReadType,
): Record<string, JsonValueType> =>
	new Proxy(values, {
		get: (target, key, receiver) => {
			if (
				typeof key === "string" &&
				graph.stepNamed(stepNameOf(key)) !== undefined &&
				!readsStep(step, stepNameOf(key))
			)
				onUndeclaredRead(key);
			return Reflect.get(target, key, receiver);
		},
	});

/** One field of every record a step may read, by record key. */
export const visibleRecords = (
	graph: GraphType,
	step: StepType,
	path: readonly number[],
	run: RunType,
	field: "output" | "decision",
	onUndeclaredRead: UndeclaredReadType,
): Record<string, JsonValueType> =>
	reportingUndeclaredReads(
		graph,
		step,
		Object.fromEntries(
			Object.entries(run.records)
				.filter(
					([key, record]) =>
						readsStep(step, stepNameOf(key)) &&
						onSamePath(pathOf(key), path) &&
						(field === "output" || record.decision !== undefined),
				)
				.map(([key, record]) => [
					key,
					field === "output" ? record.output : (record.decision ?? null),
				]),
		),
		onUndeclaredRead,
	);

/** The newest record of each step among the records that match. */
const newestByStep = (
	run: RunType,
	matches: (key: string) => boolean,
): Map<string, StepRecordType> => {
	const newest = new Map<string, StepRecordType>();
	for (const [key, record] of Object.entries(run.records)) {
		if (!matches(key)) continue;
		const known = newest.get(stepNameOf(key));
		if (!known || known.sequence <= record.sequence)
			newest.set(stepNameOf(key), record);
	}
	return newest;
};

/** A step's branch: its item, its index, its own earlier outputs, and the branch around it. */
export const branchOf = (
	graph: GraphType,
	step: StepType,
	fan: StepType,
	path: readonly number[],
	run: RunType,
	onUndeclaredRead: UndeclaredReadType,
): BranchType => {
	const outerPath = path.slice(0, -1);
	const index = path.at(-1) ?? 0;
	const fanKey = stepKeyAt(fan.name, outerPath);
	const items = fanItems(
		fan,
		newestByStep(run, (key) => withoutPass(key) === fanKey).get(fan.name)
			?.output ?? null,
	);
	const ownRecords = newestByStep(
		run,
		(key) =>
			graph.fanOf(stepNameOf(key)) === fan &&
			isSamePath(pathOf(key), path) &&
			readsStep(step, stepNameOf(key)),
	);
	const outerFan = graph.fanOf(fan.name);
	return {
		index,
		item: items[index] ?? null,
		outputs: reportingUndeclaredReads(
			graph,
			step,
			Object.fromEntries(
				[...ownRecords].map(([stepName, record]) => [
					stepName,
					record.output,
				]),
			),
			onUndeclaredRead,
		),
		outer: outerFan
			? branchOf(graph, step, outerFan, outerPath, run, onUndeclaredRead)
			: null,
		previous:
			fan.flow.kind === "fan" && fan.flow.inOrder === true && index > 0
				? (endingOf(graph, fan, [...outerPath, index - 1], run, items) ??
					null)
				: null,
	};
};

/** The item of the branch a step key is in, or null for a step outside every fan. A queue uses it to name or key a job. */
export const branchItemOf = (
	workflow: WorkflowType,
	run: RunType,
	stepKey: string,
): JsonValueType | null => {
	const path = pathOf(stepKey);
	const fan = createGraph(workflow).fanOf(stepNameOf(stepKey));
	if (!fan || path.length === 0) return null;
	const fanKey = stepKeyAt(fan.name, path.slice(0, -1));
	const items = fanItems(
		fan,
		newestByStep(run, (key) => withoutPass(key) === fanKey).get(fan.name)
			?.output ?? null,
	);
	return items[path.at(-1) ?? 0] ?? null;
};

/** The newest output of each step a step reads, on its own path and the paths around it. */
export const latestOutputs = (
	graph: GraphType,
	step: StepType,
	path: readonly number[],
	run: RunType,
	onUndeclaredRead: UndeclaredReadType,
): Record<string, JsonValueType> =>
	reportingUndeclaredReads(
		graph,
		step,
		Object.fromEntries(
			[
				...newestByStep(
					run,
					(key) =>
						readsStep(step, stepNameOf(key)) &&
						pathOf(key).length <= path.length &&
						onSamePath(pathOf(key), path),
				),
			].map(([stepName, record]) => [stepName, record.output]),
		),
		onUndeclaredRead,
	);

/** The steps a step reads that failed without failing the run. */
export const failuresSeen = (
	step: StepType,
	path: readonly number[],
	run: RunType,
): FailureSeenType[] =>
	Object.entries(run.records)
		.filter(
			([key, record]) =>
				readsStep(step, stepNameOf(key)) &&
				onSamePath(pathOf(key), path) &&
				isStepFailure(record.output),
		)
		.sort(([, left], [, right]) => left.sequence - right.sequence)
		.map(([key, record]) => {
			const failure = record.output as StepFailureType;
			return {
				step: stepNameOf(key),
				stepKey: withoutPass(key),
				reason: failure.reason,
				...(failure.error === undefined ? {} : { error: failure.error }),
				...(failure.code === undefined ? {} : { code: failure.code }),
			};
		});

/** How the branch at a path ended, or undefined while it has not. */
const endingOf = (
	graph: GraphType,
	fan: StepType,
	branchPath: readonly number[],
	run: RunType,
	items: readonly JsonValueType[],
): BranchResultType | undefined => {
	const ending = Object.entries(run.records)
		.filter(
			([key, record]) =>
				record.endsBranch === true &&
				graph.fanOf(stepNameOf(key)) === fan &&
				isSamePath(pathOf(key), branchPath),
		)
		.sort(([, left], [, right]) => right.sequence - left.sequence)[0];
	if (!ending) return undefined;
	const [key, record] = ending;
	const index = branchPath.at(-1) ?? 0;
	return {
		index,
		item: items[index] ?? null,
		step: stepNameOf(key),
		stepKey: withoutPass(key),
		output: record.output,
		failed: isStepFailure(record.output),
		skipped: isStepSkipped(record.output),
	};
};

/** Whether a recorded output is a `StepSkippedType`. */
export const isStepSkipped = (output: JsonValueType): boolean =>
	output !== null &&
	typeof output === "object" &&
	!Array.isArray(output) &&
	output["skipped"] === true &&
	typeof output["reason"] === "string";

/** Whether a recorded output is a `StepFailureType`. */
export const isStepFailure = (output: JsonValueType): boolean =>
	output !== null &&
	typeof output === "object" &&
	!Array.isArray(output) &&
	output["failed"] === true &&
	typeof output["reason"] === "string";

/** Whether a record was written on the pass a join is on, for the loops they share. */
const onPassOf = (recordKey: string, joinPass: string): boolean => {
	const cut = recordKey.indexOf(passSeparator);
	const counts = cut === -1 ? [] : recordKey.slice(cut + 1).split(",");
	return (
		joinPass === firstPass ||
		joinPass.split(",").every((count) => counts.includes(count))
	);
};

/** How each branch of the fan a step joins ended, in the order of the fan's list, or null for a step that joins none. */
export const branchResults = (
	graph: GraphType,
	step: StepType,
	path: readonly number[],
	run: RunType,
): BranchResultType[] | null => {
	const fan = graph.fanJoinedAt(step.name);
	if (!fan) return null;
	const joinPass = passFor(graph, run, stepKeyAt(step.name, path));
	const fanKey = stepKeyAt(fan.name, path);
	const items = fanItems(
		fan,
		run.records[recordKeyOf(fanKey, passFor(graph, run, fanKey))]?.output ??
			null,
	);
	return Object.entries(run.records)
		.filter(
			([key, record]) =>
				record.endsBranch === true &&
				graph.fanOf(stepNameOf(key)) === fan &&
				pathOf(key).length === path.length + 1 &&
				onSamePath(pathOf(key), path) &&
				onPassOf(key, joinPass),
		)
		.map(([key, record]) => {
			const index = pathOf(key).at(-1) ?? 0;
			return {
				index,
				item: items[index] ?? null,
				step: stepNameOf(key),
				stepKey: withoutPass(key),
				output: record.output,
				failed: isStepFailure(record.output),
				skipped: isStepSkipped(record.output),
			};
		})
		.sort((left, right) => left.index - right.index);
};

/** A step's output as plain data, since a handler may return a proxy it was handed. */
export const toPlainJson = (value: JsonValueType): JsonValueType => {
	if (Array.isArray(value)) return value.map(toPlainJson);
	if (value !== null && typeof value === "object")
		return Object.fromEntries(
			Object.entries(value).map(([key, inner]) => [key, toPlainJson(inner)]),
		);
	return value;
};

/** The keys a step declared in `produces` that its output does not carry. */
export const missingKeys = (
	step: StepType,
	output: JsonValueType,
): string[] => {
	if (!step.produces) return [];
	const fields =
		output !== null && typeof output === "object" && !Array.isArray(output)
			? output
			: {};
	return step.produces.filter(
		(key) => fields[key] === undefined || fields[key] === null,
	);
};

/** The body of every message a run has read, oldest first. */
export const messagesRead = (run: RunType): JsonValueType[] =>
	run.messages
		.filter((message) => message.readAt !== null)
		.map((message) => message.body);
