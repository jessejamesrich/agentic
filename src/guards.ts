/** @format */

/**
 * Checks what a step is allowed to touch.
 *
 * A step declares the tools it may call in `tools` and the data it may read in
 * `dataScopes`. These two functions throw when a step asks for something it did
 * not declare, so the limit holds at run time instead of depending on someone
 * noticing it in review.
 *
 * A step that declares no tools may call none. Silence means nothing is
 * allowed, which is the safer of the two readings. To allow anything, write
 * `["*"]`, so that the permission appears in the declaration where a reader
 * will see it.
 */

import { StepRefusedError } from "./types.js";

import type { StepType } from "./types.js";

const permits = (allowed: string[] | undefined, name: string): boolean => {
	if (!allowed) return false;
	return allowed.includes("*") || allowed.includes(name);
};

export const assertToolAllowed = (step: StepType, tool: string): void => {
	if (!permits(step.tools, tool))
		throw new StepRefusedError(
			`step ${step.name} does not allow tool: ${tool}`,
		);
};

export const assertDataScopeAllowed = (step: StepType, scope: string): void => {
	if (!permits(step.dataScopes, scope))
		throw new StepRefusedError(
			`step ${step.name} does not allow data scope: ${scope}`,
		);
};
