/** @format */

/**
 * Which pass of its loops a step is on.
 *
 * A loop counts its passes in the run. A step inside a loop is recorded under
 * that count, so a second visit is a new record and a redelivery of the first
 * visit still finds the first. A loop inside a fan's branch counts once per
 * branch, since each item goes round on its own.
 */

import {
	countOf,
	firstPass,
	gotoPassName,
	gotosKey,
	loopKeyOf,
	loopPassesKey,
	onSamePath,
	pathOf,
	stepKeyAt,
	stepNameOf,
} from "./keys.js";

import type { GraphType } from "./graph.js";
import type { JsonObjectType, RunType, StepType } from "./types.js";

/** Where a loop keeps its count for the branch a path sits in. */
const loopCounterKey = (
	graph: GraphType,
	loopName: string,
	path: readonly number[],
): string =>
	loopPassesKey(stepKeyAt(loopName, path.slice(0, graph.depthOf(loopName))));

/**
 * The pass a step key is on now, as `outer=1,inner=0`, or `0` outside every
 * loop. Once a steer has sent the run to another step, every pass also names
 * how many times, as `@goto=1,outer=0`, so a step the run comes back to is a
 * new record.
 */
export const passFor = (
	graph: GraphType,
	run: RunType,
	stepKey: string,
): string => {
	const gotos = countOf(run.internal[gotosKey]);
	const path = pathOf(stepKey);
	const counts = [
		...(gotos > 0 ? [`${gotoPassName}=${gotos}`] : []),
		...graph
			.loopsCounting(stepNameOf(stepKey))
			.map(
				(loopName) =>
					`${loopName}=${countOf(run.internal[loopCounterKey(graph, loopName, path)])}`,
			),
	];
	return counts.length === 0 ? firstPass : counts.join(",");
};

/** Zeroes the count of every loop inside a loop's body, in this branch and the ones inside it. */
const zeroInnerLoops = (
	graph: GraphType,
	internal: JsonObjectType,
	loopName: string,
	path: readonly number[],
): void => {
	const body = graph.loopBody(loopName);
	for (const key of Object.keys(internal)) {
		const loopKey = loopKeyOf(key);
		if (loopKey === null || !body.has(stepNameOf(loopKey))) continue;
		const loopPath = pathOf(loopKey);
		if (loopPath.length >= path.length && onSamePath(loopPath, path))
			internal[key] = 0;
	}
};

/** Counts one pass of a loop in `internal` and answers the step that follows, and whether the loop goes round again. */
export const countPass = (
	graph: GraphType,
	internal: JsonObjectType,
	loop: StepType,
	path: readonly number[],
): { stepName: string; repeats: boolean } => {
	if (loop.flow.kind !== "loop")
		return { stepName: loop.name, repeats: false };
	const counter = loopCounterKey(graph, loop.name, path);
	const passes = countOf(internal[counter]) + 1;
	internal[counter] = passes;
	if (passes >= loop.flow.maxPasses)
		return { stepName: loop.flow.exit, repeats: false };
	zeroInnerLoops(graph, internal, loop.name, path);
	return { stepName: loop.flow.back, repeats: true };
};

/** Each loop a step is inside: the pass it is on and the loop's `maxPasses`. */
export const loopsAround = (
	graph: GraphType,
	run: RunType,
	stepKey: string,
): Record<string, { pass: number; maxPasses: number }> => {
	const path = pathOf(stepKey);
	return Object.fromEntries(
		graph.loopsCounting(stepNameOf(stepKey)).flatMap((loopName) => {
			const loop = graph.stepNamed(loopName);
			return loop?.flow.kind === "loop"
				? [
						[
							loopName,
							{
								pass: countOf(
									run.internal[loopCounterKey(graph, loopName, path)],
								),
								maxPasses: loop.flow.maxPasses,
							},
						],
					]
				: [];
		}),
	);
};
