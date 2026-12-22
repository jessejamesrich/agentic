/** @format */

/**
 * Reads a workflow's shape: where a flow leads, which steps a fan's branch
 * holds, and which steps a loop repeats.
 *
 * A fan's branch is its `branch` step and whatever follows before an `end`.
 * A fan met on the way is in that branch, and so is its join; its own branch
 * steps belong to that inner fan.
 *
 * A loop's body is what lies between its `back` step and the loop step, walked
 * without any loop's `back`. A loop met on the way is inside this one with its
 * whole body, and a fan met on the way brings every step inside it. A choice
 * may leave the loop, and what lies that way is not in the body.
 *
 * `defineWorkflow` uses these to refuse a graph the engine cannot walk, and
 * the runner uses them to place each step in its fans and its loops.
 */

import type {
	FlowType,
	JsonValueType,
	StepType,
	WorkflowType,
} from "./types.js";

/** Every step a flow can lead to. */
export const flowTargets = (flow: FlowType): string[] => {
	switch (flow.kind) {
		case "end":
		case "fail":
			return [];
		case "next":
			return [flow.step];
		case "fan":
			return [flow.branch, flow.join];
		case "choice":
			return [...flow.steps];
		case "loop":
			return [flow.back, flow.exit];
	}
};

/** Every step a step can lead to: by its flow, and by `onError`. */
export const stepTargets = (step: StepType): string[] => [
	...flowTargets(step.flow),
	...(step.onError === undefined ? [] : [step.onError]),
];

/** Where a step leads without going back: a loop's `back` is left out. */
const forwardTargets = (step: StepType): string[] => [
	...(step.flow.kind === "loop" ? [step.flow.exit] : flowTargets(step.flow)),
	...(step.onError === undefined ? [] : [step.onError]),
];

/** The list a fan step's output holds: the output itself, or the key the fan names in `over`. */
export const fanItems = (
	fan: StepType,
	output: JsonValueType,
): JsonValueType[] => {
	if (fan.flow.kind !== "fan") return [];
	const { over } = fan.flow;
	if (over === undefined) return Array.isArray(output) ? output : [];
	const list =
		output !== null && typeof output === "object" && !Array.isArray(output)
			? output[over]
			: undefined;
	return Array.isArray(list) ? list : [];
};

const reachable = (
	steps: readonly StepType[],
	start: string,
	targetsOf: (step: StepType) => string[],
): Set<string> => {
	const byName = new Map(steps.map((step) => [step.name, step]));
	const seen = new Set<string>();
	const queue = [start];
	while (queue.length > 0) {
		const name = queue.shift();
		if (name === undefined || seen.has(name)) continue;
		seen.add(name);
		const step = byName.get(name);
		if (step) queue.push(...targetsOf(step));
	}
	return seen;
};

/** Every step reachable from a step, itself included, by any flow. */
export const reachableFrom = (
	steps: readonly StepType[],
	start: string,
): Set<string> => reachable(steps, start, stepTargets);

/** Every step reachable from a step, itself included, without a loop's `back`. */
export const forwardFrom = (
	steps: readonly StepType[],
	start: string,
): Set<string> => reachable(steps, start, forwardTargets);

/** The steps that can come round to themselves without a loop's `back`. */
export const uncountedCycles = (steps: readonly StepType[]): string[] =>
	steps
		.filter((step) =>
			forwardTargets(step).some((target) =>
				forwardFrom(steps, target).has(step.name),
			),
		)
		.map((step) => step.name);

/** The steps one branch of a fan walks. */
export const branchSteps = (
	steps: readonly StepType[],
	fanName: string,
): string[] => {
	const fan = steps.find((step) => step.name === fanName);
	if (!fan || fan.flow.kind !== "fan") return [];
	return [
		...reachable(steps, fan.flow.branch, (step) =>
			step.flow.kind === "fan"
				? [
						step.flow.join,
						...(step.onError === undefined ? [] : [step.onError]),
					]
				: stepTargets(step),
		),
	];
};

/** Every step inside a fan: its branch steps, and those of the fans among them. */
export const stepsInside = (
	steps: readonly StepType[],
	fanName: string,
): string[] => {
	const branch = branchSteps(steps, fanName);
	return [
		...branch,
		...branch.flatMap((name) =>
			name === fanName ? [] : stepsInside(steps, name),
		),
	];
};

/** The steps a loop repeats on each pass, the loop step included. */
export const loopBodySteps = (
	steps: readonly StepType[],
	loopName: string,
): string[] => {
	const byName = new Map(steps.map((step) => [step.name, step]));
	if (byName.get(loopName)?.flow.kind !== "loop") return [];

	const between = (name: string): string[] => {
		const loop = byName.get(name);
		if (!loop || loop.flow.kind !== "loop") return [];
		return [...forwardFrom(steps, loop.flow.back)].filter((candidate) =>
			forwardFrom(steps, candidate).has(name),
		);
	};

	const body = new Set<string>([loopName]);
	const queue = [loopName];
	while (queue.length > 0) {
		const name = queue.shift();
		if (name === undefined) continue;
		for (const inside of between(name)) {
			if (body.has(inside)) continue;
			body.add(inside);
			if (byName.get(inside)?.flow.kind === "loop") queue.push(inside);
		}
	}
	const fanned = [...body].flatMap((name) =>
		byName.get(name)?.flow.kind === "fan" ? stepsInside(steps, name) : [],
	);
	return [...new Set([...body, ...fanned])];
};

/** A workflow with the questions the runner asks of it answered once. */
export type GraphType = {
	workflow: WorkflowType;
	stepNamed: (name: string) => StepType | undefined;
	/** The fan whose branch holds this step, when one does. */
	fanOf: (stepName: string) => StepType | undefined;
	/** How many fans a step sits inside, which is the length of its path. */
	depthOf: (stepName: string) => number;
	/** The loops whose pass a step's record is keyed by, itself included when it is a loop. */
	loopsCounting: (stepName: string) => readonly string[];
	/** The loops counting a step that keep only their latest pass, across whose passes its record is replaced. */
	loopsKeepingLatest: (stepName: string) => readonly string[];
	/** The steps a loop repeats, without the loop step itself. */
	loopBody: (loopName: string) => ReadonlySet<string>;
	/** The fan step that started branches at this step, when one did. */
	fanStartingAt: (stepName: string) => StepType | undefined;
	/** The fan step this step is the join of, when it is one. */
	fanJoinedAt: (stepName: string) => StepType | undefined;
	/** The step to run when this one is out of attempts: its own `onError`, or the workflow's for a step outside every fan. */
	errorStepOf: (stepName: string) => string | undefined;
	/** The nearest fan around a step whose `onFailure` is `collect`, which a failure in the step's branch ends a branch of. */
	catchingFanOf: (stepName: string) => StepType | undefined;
	/** The fan around a step that no fan is around. */
	outermostFanOf: (stepName: string) => StepType | undefined;
	/** The workflow's `onError`, for a failure in a step's branch that no fan collects, unless the error step leads to that branch. */
	branchErrorStepOf: (stepName: string) => string | undefined;
};

export const createGraph = (workflow: WorkflowType): GraphType => {
	const { steps } = workflow;
	const byName = new Map(steps.map((step) => [step.name, step]));
	const fans = steps.filter((step) => step.flow.kind === "fan");

	const fanByStep = new Map<string, StepType>();
	for (const fan of fans)
		for (const name of branchSteps(steps, fan.name)) fanByStep.set(name, fan);

	const fanByBranch = new Map<string, StepType>();
	for (const fan of fans)
		if (fan.flow.kind === "fan") fanByBranch.set(fan.flow.branch, fan);

	const fanByJoin = new Map<string, StepType>();
	for (const fan of fans)
		if (fan.flow.kind === "fan") fanByJoin.set(fan.flow.join, fan);

	const bodies = new Map<string, Set<string>>();
	for (const step of steps)
		if (step.flow.kind === "loop")
			bodies.set(step.name, new Set(loopBodySteps(steps, step.name)));

	const counting = new Map<string, string[]>();
	for (const step of steps)
		counting.set(
			step.name,
			[...bodies]
				.filter(([, body]) => body.has(step.name))
				.map(([loopName]) => loopName)
				.sort(),
		);

	const afterWorkflowError =
		workflow.onError === undefined
			? new Set<string>()
			: reachableFrom(steps, workflow.onError);

	const outermostFanOf = (stepName: string): StepType | undefined => {
		let fan = fanByStep.get(stepName);
		while (fan && fanByStep.has(fan.name)) fan = fanByStep.get(fan.name);
		return fan;
	};

	const depthOf = (stepName: string): number => {
		let depth = 0;
		for (
			let fan = fanByStep.get(stepName);
			fan;
			fan = fanByStep.get(fan.name)
		)
			depth += 1;
		return depth;
	};

	return {
		workflow,
		stepNamed: (name) => byName.get(name),
		fanOf: (stepName) => fanByStep.get(stepName),
		depthOf,
		loopsCounting: (stepName) => counting.get(stepName) ?? [],
		loopsKeepingLatest: (stepName) =>
			(counting.get(stepName) ?? []).filter((loopName) => {
				const loop = byName.get(loopName);
				return loop?.flow.kind === "loop" && loop.flow.keep === "latest";
			}),
		loopBody: (loopName) =>
			new Set(
				[...(bodies.get(loopName) ?? [])].filter(
					(name) => name !== loopName,
				),
			),
		fanStartingAt: (stepName) => fanByBranch.get(stepName),
		fanJoinedAt: (stepName) => fanByJoin.get(stepName),
		errorStepOf: (stepName) => {
			const own = byName.get(stepName)?.onError;
			if (own !== undefined || workflow.onError === undefined) return own;
			// The workflow's error step does not catch itself or what follows it, and reaches a branch through branchErrorStepOf.
			return afterWorkflowError.has(stepName) || fanByStep.has(stepName)
				? undefined
				: workflow.onError;
		},
		outermostFanOf,
		branchErrorStepOf: (stepName) => {
			const outermost = outermostFanOf(stepName);
			return outermost && !afterWorkflowError.has(outermost.name)
				? workflow.onError
				: undefined;
		},
		catchingFanOf: (stepName) => {
			let fan = fanByStep.get(stepName);
			while (fan?.flow.kind === "fan" && fan.flow.onFailure !== "collect")
				fan = fanByStep.get(fan.name);
			return fan;
		},
	};
};
