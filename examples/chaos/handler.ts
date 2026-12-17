/** @format */

/**
 * The handler every scenario runs, derived from the workflow's graph.
 *
 * What a step returns depends only on the seed, the run, the step's key and
 * its pass, so a step that runs twice returns the same thing twice and the
 * clean run can be compared with the chaotic one. Every draw is salted with the step's key,
 * so two branches of one fan rarely return equal values, and a record written
 * under the wrong key shows up as a difference.
 *
 * A step's output also carries a digest of everything it was handed: its
 * `outputs`, the item and outputs of each branch around it, and how the branch
 * before it ended in a fan that runs in order. A step handed the wrong thing
 * therefore returns the wrong thing. A failure is digested as failed and no
 * more, since when two steps of one branch fail at once, which of them ends
 * the branch depends on timing.
 */

import { hashText } from "./random";
import { stepOf } from "./scenarios";

import type { JsonValueType, StepContextType } from "../../src";
import type { DrawType, ScenarioType } from "./scenarios";

/** Thrown by a step the scenario makes fail on every attempt. */
export class PersistentStepError extends Error {
	override name = "PersistentStepError";
}

/** Thrown by a step that fails on one attempt and works on a later one. */
export class TransientStepError extends Error {
	override name = "TransientStepError";
}

const isFailure = (value: JsonValueType | undefined): boolean =>
	value !== null &&
	typeof value === "object" &&
	!Array.isArray(value) &&
	value["failed"] === true;

const digest = (bag: Record<string, JsonValueType>): string => {
	const keys = Object.keys(bag).sort();
	const entries = JSON.stringify(
		keys.map((key) => [key, isFailure(bag[key]) ? "failed" : bag[key]]),
	);
	return `${keys.length}:${hashText(entries).toString(36)}`;
};

const fanItems = (
	scenario: ScenarioType,
	context: StepContextType,
	draw: DrawType,
): JsonValueType[] => {
	const forced = scenario.size?.(context.step, draw) ?? null;
	const size = forced ?? (draw("empty", 7) === 0 ? 0 : 1 + draw("size", 3));
	return Array.from({ length: size }, (_item, index) => ({
		id: `${context.key}/${context.pass}/${index}`,
		weight: draw(`weight ${index}`, 100_000),
	}));
};

const branchChain = (context: StepContextType): JsonValueType[] => {
	const chain: JsonValueType[] = [];
	for (let branch = context.branch; branch; branch = branch.outer)
		chain.push([
			branch.index,
			branch.item,
			digest(branch.outputs),
			branch.previous
				? [
						branch.previous.stepKey,
						digest({ output: branch.previous.output }),
					]
				: null,
		]);
	return chain;
};

/** Answers the handler for one scenario and one seed. */
export const createHandler =
	(scenario: ScenarioType, seed: number) =>
	(context: StepContextType): JsonValueType => {
		const place = `${seed}:${context.runId}:${context.key}:${context.pass}`;
		const draw: DrawType = (salt, below) =>
			hashText(`${place}:${salt}`) % below;
		const flow = stepOf(scenario, context.step)?.flow;
		const failOneIn = scenario.fail?.[context.step];
		if (failOneIn !== undefined && draw("fail", failOneIn) === 0)
			throw new PersistentStepError(`${context.key} fails on every attempt`);
		if (scenario.hold?.includes(context.step) && draw("hold", 2) === 0)
			context.hold(`gate ${place}`);
		if (flow?.kind === "fan") return fanItems(scenario, context, draw);
		if (flow?.kind === "choice")
			context.choose(flow.steps[draw("way", 3) === 0 ? 1 : 0] ?? "");
		return {
			place,
			value: draw("value", 1_000_000_007),
			chain: branchChain(context),
			saw: Object.keys(context.outputs).sort(),
			sum: digest(context.outputs),
		};
	};
