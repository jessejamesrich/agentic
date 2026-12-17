/** @format */

/**
 * How far along a run is.
 *
 * `done` is the steps recorded so far. `expected` is `done` plus the steps
 * still ahead on the longest way to an end from where the run stands. Both
 * are counts of step runs, so a fan of ten branches of two steps is twenty.
 *
 * The figure is an estimate until the run ends. A choice may take a shorter
 * way, a fan's size is unknown until its step has run, and a loop is counted
 * for one pass until it goes round again. So `expected` moves as the run does,
 * and `done` never passes it.
 */

import { createGraph, stepTargets } from "./graph.js";
import { stepNameOf } from "./keys.js";
import { pendingDispatches } from "./pending.js";

import type { GraphType } from "./graph.js";
import type { RunType, StepType, WorkflowType } from "./types.js";

export type ProgressType = {
	/** Step runs recorded so far. */
	done: number;
	/** Step runs the run is expected to make in all, as far as can be told now. */
	expected: number;
	/** The step keys the run is waiting on now. */
	waitingOn: string[];
};

/** Where a step leads without a loop's `back`, and without the branch a fan starts. */
const ahead = (step: StepType): string[] => {
	const onError = step.onError === undefined ? [] : [step.onError];
	if (step.flow.kind === "fan") return [step.flow.join, ...onError];
	if (step.flow.kind === "loop") return [step.flow.exit, ...onError];
	return stepTargets(step);
};

/** The most step runs still to make from a step to an end, the step itself included. */
const longestFrom = (
	graph: GraphType,
	stepName: string,
	known: Map<string, number>,
): number => {
	const already = known.get(stepName);
	if (already !== undefined) return already;
	const step = graph.stepNamed(stepName);
	if (!step) return 0;
	// Held at 1 while it is being worked out, so a graph that was never checked cannot recurse forever.
	known.set(stepName, 1);
	const length =
		1 +
		Math.max(
			0,
			...ahead(step).map((next) => longestFrom(graph, next, known)),
		);
	known.set(stepName, length);
	return length;
};

/** How far along a run is: what is done, what is expected, and what it is waiting on. */
export const progressOf = (
	workflow: WorkflowType,
	run: RunType,
): ProgressType => {
	const graph = createGraph(workflow);
	const known = new Map<string, number>();
	const done = Object.keys(run.records).length;
	if (run.status === "succeeded" || run.status === "cancelled")
		return { done, expected: done, waitingOn: [] };

	// A held run has recorded its current step; a failed one stopped before recording it.
	if (run.status !== "running") {
		const fromCurrent = longestFrom(graph, run.currentStep, known);
		return {
			done,
			expected:
				done + (run.status === "held" ? fromCurrent - 1 : fromCurrent),
			waitingOn: [],
		};
	}

	const waiting = pendingDispatches(graph, run);
	const inFlight = waiting.reduce(
		(total, dispatch) =>
			total + longestFrom(graph, stepNameOf(dispatch.stepKey), known),
		0,
	);
	const openFan = graph.fanStartingAt(run.currentStep);
	const afterJoin =
		openFan?.flow.kind === "fan"
			? longestFrom(graph, openFan.flow.join, known)
			: 0;
	return {
		done,
		expected: done + inFlight + afterJoin,
		waitingOn: waiting.map((dispatch) => dispatch.stepKey),
	};
};
