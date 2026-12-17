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
	pathOf,
	recordKeyOf,
	stepKeyAt,
	stepNameOf,
} from "./keys.js";
import { passFor } from "./passes.js";

import type { GraphType } from "./graph.js";
import type { DispatchType, RunType } from "./types.js";

type TargetType = { stepKey: string; pass: string };

/** The dispatch for a run's current step, or none when a fan is open or the run is not running. */
export const currentDispatch = (
	graph: GraphType,
	run: RunType,
): DispatchType[] =>
	run.status !== "running" || graph.fanStartingAt(run.currentStep)
		? []
		: [
				{
					runId: run.id,
					stepKey: run.currentStep,
					pass: passFor(graph, run, run.currentStep),
				},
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
		const record = run.records[recordKeyOf(target.stepKey, target.pass)];
		if (record) return unrecordedTargets(graph, run, record.dispatched ?? []);
		return inEndedBranch(graph, run, target.stepKey)
			? []
			: [{ runId: run.id, ...target }];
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
