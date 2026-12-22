/** @format */

/**
 * Builds a workflow and checks its graph.
 *
 * `defineWorkflow` checks the whole graph at the moment the workflow is built,
 * so a mistyped step name stops the process from starting. A graph checked
 * only when a run reaches each step hides its faults until some run takes that
 * path.
 *
 * A shape the engine could only walk by guessing is refused here. A record key
 * is a step's name, `#` and an index for each fan around it, then `@` and the
 * pass, so a step in two fans' branches would read the other's records and a
 * name holding either separator would parse back into the wrong step. A cycle
 * that no loop step counts has nothing to end it.
 */

import {
	branchSteps,
	forwardFrom,
	reachableFrom,
	stepTargets,
	uncountedCycles,
} from "./graph.js";
import { branchSeparator, passSeparator } from "./keys.js";
import { WorkflowDefinitionError } from "./types.js";

import type { StepType, WorkflowType } from "./types.js";

const namesHolding = (steps: readonly StepType[], text: string): string[] =>
	steps.map((step) => step.name).filter((name) => name.includes(text));

const namesDeclaredTwice = (steps: readonly StepType[]): string[] => {
	const seen = new Set<string>();
	const repeated = new Set<string>();
	for (const step of steps) {
		if (seen.has(step.name)) repeated.add(step.name);
		seen.add(step.name);
	}
	return [...repeated];
};

const undeclaredTargets = (steps: readonly StepType[]): string[] => {
	const declared = new Set(steps.map((step) => step.name));
	return [
		...new Set(
			steps.flatMap((step) =>
				stepTargets(step)
					.filter((target) => !declared.has(target))
					.map((target) => `${step.name} -> ${target}`),
			),
		),
	];
};

/** Whether `earlier` can have run by the time `later` does, leaving a branch by its fan's join. */
const canRunBefore = (
	steps: readonly StepType[],
	earlier: string,
	later: string,
): boolean =>
	reachableFrom(steps, earlier).has(later) ||
	steps.some(
		(step) =>
			step.flow.kind === "fan" &&
			branchSteps(steps, step.name).includes(earlier) &&
			canRunBefore(steps, step.flow.join, later),
	);

const nameFaults = (workflow: WorkflowType): string[] => {
	const { steps, initialStep } = workflow;
	const faults: string[] = [];
	if (steps.length === 0) faults.push("declares no steps");

	const repeated = namesDeclaredTwice(steps);
	if (repeated.length > 0)
		faults.push(`declares these step names twice: ${repeated.join(", ")}`);

	const withBranchSeparator = namesHolding(steps, branchSeparator);
	if (withBranchSeparator.length > 0)
		faults.push(
			`declares step names holding "${branchSeparator}", which separates a step from its branch index: ${withBranchSeparator.join(", ")}`,
		);

	const withPassSeparator = namesHolding(steps, passSeparator);
	if (withPassSeparator.length > 0)
		faults.push(
			`declares step names holding "${passSeparator}", which separates a step from its pass: ${withPassSeparator.join(", ")}`,
		);

	if (!steps.some((step) => step.name === initialStep))
		faults.push(
			`names "${initialStep}" as its initial step and no step declares it`,
		);

	const undeclared = undeclaredTargets(steps);
	if (undeclared.length > 0)
		faults.push(`leads to steps nobody declares: ${undeclared.join(", ")}`);

	if (
		workflow.onError !== undefined &&
		!steps.some((step) => step.name === workflow.onError)
	)
		faults.push(
			`names "${workflow.onError}" as its onError step and no step declares it`,
		);

	if (!steps.some((step) => step.flow.kind === "end"))
		faults.push("has no step that ends the run");

	if (
		undeclared.length === 0 &&
		steps.some((step) => step.name === initialStep)
	) {
		const reached = new Set([
			...reachableFrom(steps, initialStep),
			...(workflow.onError === undefined
				? []
				: reachableFrom(steps, workflow.onError)),
		]);
		const unreached = steps
			.map((step) => step.name)
			.filter((name) => !reached.has(name));
		if (unreached.length > 0)
			faults.push(`declares steps no path reaches: ${unreached.join(", ")}`);
	}
	return faults;
};

const fanFaults = ({ steps, onError }: WorkflowType): string[] => {
	const faults: string[] = [];
	const fanByStep = new Map<string, string>();
	for (const fan of steps) {
		if (fan.flow.kind !== "fan") continue;
		const branch = branchSteps(steps, fan.name);

		if (branch.includes(fan.flow.join) || branch.includes(fan.name))
			faults.push(
				`${fan.name}'s branch runs on into ${branch.includes(fan.name) ? fan.name : fan.flow.join}; a branch ends on its own and the join carries the run on`,
			);

		if (
			!branch.some((name) => {
				const kind = steps.find((step) => step.name === name)?.flow.kind;
				return kind === "end" || kind === "fail";
			})
		)
			faults.push(`${fan.name}'s branch has no step that ends it`);

		if (onError !== undefined && branch.includes(onError))
			faults.push(
				`${onError} is the workflow's onError step and runs in ${fan.name}'s branch; it has to be outside every fan`,
			);

		for (const name of branch) {
			const other = fanByStep.get(name);
			if (other !== undefined && other !== fan.name)
				faults.push(
					`${name} runs in the branches of both ${other} and ${fan.name}, whose records would collide`,
				);
			fanByStep.set(name, fan.name);
		}

		for (const step of steps) {
			if (branch.includes(step.name) || step.name === fan.name) continue;
			const entered = stepTargets(step).filter((target) =>
				branch.includes(target),
			);
			if (entered.length > 0)
				faults.push(
					`${step.name} leads to ${entered.join(", ")}, inside ${fan.name}'s branch; only the fan starts a branch`,
				);
		}
	}
	return faults;
};

const loopFaults = ({ steps }: WorkflowType): string[] => {
	const faults: string[] = [];
	const declared = new Set(steps.map((step) => step.name));

	const backSteps = steps.flatMap((step) =>
		step.flow.kind === "loop" ? [step.flow.back] : [],
	);
	const sharedBackSteps = backSteps.filter(
		(back, index) => backSteps.indexOf(back) !== index,
	);
	if (sharedBackSteps.length > 0)
		faults.push(
			`has two loops back to the same step, so neither is inside the other: ${[...new Set(sharedBackSteps)].join(", ")}`,
		);

	const uncounted = uncountedCycles(steps);
	if (uncounted.length > 0)
		faults.push(
			`comes round to these steps without a loop step's \`back\` in the cycle, so nothing counts the passes: ${uncounted.join(", ")}`,
		);

	for (const step of steps) {
		if (step.flow.kind !== "loop") continue;
		if (step.flow.maxPasses < 1)
			faults.push(`${step.name} loops with maxPasses below 1`);
		const keep: unknown = step.flow.keep;
		if (keep !== undefined && keep !== "latest")
			faults.push(
				`${step.name} keeps ${JSON.stringify(keep)}, and a loop keeps either every pass or "latest"`,
			);
		if (
			declared.has(step.flow.back) &&
			!forwardFrom(steps, step.flow.back).has(step.name)
		)
			faults.push(
				`${step.name} loops back to ${step.flow.back}, which never leads to it again`,
			);
	}
	return faults;
};

const stepFaults = ({ steps, onError }: WorkflowType): string[] => {
	const faults: string[] = [];
	const declared = new Set(steps.map((step) => step.name));
	for (const step of steps) {
		for (const read of step.reads ?? []) {
			if (read === "*" || read === step.name) continue;
			if (!declared.has(read))
				faults.push(`${step.name} reads ${read}, which nobody declares`);
			// The workflow's error step can follow any step that fails.
			else if (
				step.name !== onError &&
				!canRunBefore(steps, read, step.name)
			)
				faults.push(
					`${step.name} reads ${read}, which no path runs before it`,
				);
		}
		if (
			step.produces &&
			step.flow.kind === "fan" &&
			step.flow.over === undefined
		)
			faults.push(
				`${step.name} fans over its whole output, which is a list and cannot declare keys; name the list's key in \`over\``,
			);
		if (step.flow.kind === "loop" && (step.flow.waitMs ?? 0) < 0)
			faults.push(`${step.name} waits a negative time between passes`);
		if (step.onError === step.name)
			faults.push(`${step.name} names itself as its own onError`);
		if (step.flow.kind === "choice" && step.flow.steps.length < 2)
			faults.push(
				`${step.name} chooses between fewer than two steps, which is a next`,
			);
		if (
			step.flow.kind === "choice" &&
			new Set(step.flow.steps).size !== step.flow.steps.length
		)
			faults.push(`${step.name} lists the same step twice in its choice`);
		if (step.maxAttempts !== undefined && step.maxAttempts < 1)
			faults.push(`${step.name} allows fewer than one attempt`);
		if (step.retry && step.retry.delayMs < 0)
			faults.push(`${step.name} waits a negative time between attempts`);
		if (
			step.retry?.maxDelayMs !== undefined &&
			step.retry.maxDelayMs < step.retry.delayMs
		)
			faults.push(
				`${step.name} sets maxDelayMs below delayMs, so the cap is the only wait there is`,
			);
	}
	return faults;
};

/** Returns the workflow, or throws naming every fault in its graph at once. */
export const defineWorkflow = (workflow: WorkflowType): WorkflowType => {
	const faults = [
		...nameFaults(workflow),
		...fanFaults(workflow),
		...loopFaults(workflow),
		...stepFaults(workflow),
	];
	if (faults.length > 0)
		throw new WorkflowDefinitionError(
			`workflow ${workflow.name}@${workflow.version} ${faults.join("; ")}`,
		);
	return workflow;
};

/** The declared step with this name. Throws when the workflow has none. */
export const stepOf = (workflow: WorkflowType, name: string): StepType => {
	const step = workflow.steps.find((candidate) => candidate.name === name);
	if (!step)
		throw new WorkflowDefinitionError(
			`workflow ${workflow.name} has no step ${name}`,
		);
	return step;
};
