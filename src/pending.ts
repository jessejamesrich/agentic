/** @format */

/**
 * What a run is waiting on.
 *
 * A run's position is its current step. While a fan is open the run stays on
 * the fan's branch step, and each branch keeps its own place in the record of
 * the step it last finished, as the steps that record dispatched.
 */

import {
	countOf,
	fanTotalKey,
	passOfRecordKey,
	passReplaces,
	pathOf,
	recordKeyOf,
	stepKeyAt,
	stepNameOf,
	withoutPass,
} from "./keys.js";
import { passFor } from "./passes.js";

import type { GraphType } from "./graph.js";
import type { DispatchType, RunType, StepRecordType } from "./types.js";

type TargetType = { stepKey: string; pass: string };

/** The pass of the record a step on this pass will replace, in a loop that keeps only its latest pass. */
const replacedPassOf = (
	graph: GraphType,
	run: RunType,
	stepKey: string,
	pass: string,
): string | undefined => {
	const keeping = graph.loopsKeepingLatest(stepNameOf(stepKey));
	if (keeping.length === 0) return undefined;
	const earlier = Object.keys(run.records).find(
		(key) =>
			withoutPass(key) === stepKey &&
			passReplaces(pass, passOfRecordKey(key), keeping),
	);
	return earlier === undefined ? undefined : passOfRecordKey(earlier);
};

/** The job for a step on a pass, naming the pass it replaces when its loop keeps only the latest. */
export const dispatchOf = (
	graph: GraphType,
	run: RunType,
	stepKey: string,
	pass: string,
): DispatchType => {
	const replaces = replacedPassOf(graph, run, stepKey, pass);
	return {
		runId: run.id,
		stepKey,
		pass,
		...(replaces === undefined ? {} : { replaces }),
	};
};

/** The newest record of a step from another pass of the loops that keep only their latest, which is the one that replaced this pass. */
const replacingRecordOf = (
	graph: GraphType,
	run: RunType,
	stepKey: string,
	pass: string,
): StepRecordType | undefined => {
	const keeping = graph.loopsKeepingLatest(stepNameOf(stepKey));
	return Object.entries(run.records)
		.filter(
			([key]) =>
				withoutPass(key) === stepKey &&
				passReplaces(passOfRecordKey(key), pass, keeping),
		)
		.sort(([, left], [, right]) => right.sequence - left.sequence)[0]?.[1];
};

/** Whether a step's job is for a pass its loop has since replaced, which a delivery has nothing left to do for. */
export const isReplacedPass = (
	graph: GraphType,
	run: RunType,
	stepKey: string,
	pass: string,
): boolean =>
	graph.loopsKeepingLatest(stepNameOf(stepKey)).length > 0 &&
	run.records[recordKeyOf(stepKey, pass)] === undefined &&
	pass !== passFor(graph, run, stepKey);

/** The dispatch for a run's current step, or none when a fan is open or the run is not running. */
export const currentDispatch = (
	graph: GraphType,
	run: RunType,
): DispatchType[] =>
	run.status !== "running" || graph.fanStartingAt(run.currentStep)
		? []
		: [
				dispatchOf(
					graph,
					run,
					run.currentStep,
					passFor(graph, run, run.currentStep),
				),
			];

/** Whether a failure has ended a branch around a step: a fan's join is recorded already, or the run has left its outermost fan. */
export const inEndedBranch = (
	graph: GraphType,
	run: RunType,
	stepKey: string,
): boolean => {
	const outermost = graph.outermostFanOf(stepNameOf(stepKey));
	if (
		outermost?.flow.kind === "fan" &&
		run.currentStep !== outermost.flow.branch
	)
		return true;
	const path = pathOf(stepKey);
	for (
		let fan = graph.fanOf(stepNameOf(stepKey));
		fan;
		fan = graph.fanOf(fan.name)
	) {
		if (fan.flow.kind !== "fan") continue;
		const joinKey = stepKeyAt(
			fan.flow.join,
			path.slice(0, graph.depthOf(fan.name)),
		);
		if (run.records[recordKeyOf(joinKey, passFor(graph, run, joinKey))])
			return true;
	}
	return false;
};

/** Follows what each recorded step dispatched until it reaches steps with no record. */
const unrecordedTargets = (
	graph: GraphType,
	run: RunType,
	targets: readonly TargetType[],
): DispatchType[] =>
	targets.flatMap((target) => {
		// A later pass replaced this one's record: the branch went on from the record that replaced it.
		const replaced = isReplacedPass(graph, run, target.stepKey, target.pass);
		const record = replaced
			? replacingRecordOf(graph, run, target.stepKey, target.pass)
			: run.records[recordKeyOf(target.stepKey, target.pass)];
		if (record) return unrecordedTargets(graph, run, record.dispatched ?? []);
		if (replaced) return [];
		return inEndedBranch(graph, run, target.stepKey)
			? []
			: [dispatchOf(graph, run, target.stepKey, target.pass)];
	});

/** Every job a run is waiting on: its current step, or the step each open branch has reached. */
export const pendingDispatches = (
	graph: GraphType,
	run: RunType,
): DispatchType[] => {
	if (run.status !== "running") return [];
	const fan = graph.fanStartingAt(run.currentStep);
	if (!fan || fan.flow.kind !== "fan") return currentDispatch(graph, run);
	const { branch } = fan.flow;
	const fanRecord =
		run.records[recordKeyOf(fan.name, passFor(graph, run, fan.name))];
	const total = countOf(run.internal[fanTotalKey(branch)]);
	return unrecordedTargets(
		graph,
		run,
		fanRecord?.dispatched ??
			Array.from({ length: total }, (_item, index) => {
				const stepKey = stepKeyAt(branch, [index]);
				return { stepKey, pass: passFor(graph, run, stepKey) };
			}),
	);
};
