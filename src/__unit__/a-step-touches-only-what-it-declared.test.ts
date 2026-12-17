/** @format */

/**
 * A step can use only the tools and data scopes it declared.
 *
 * Asking for anything else throws at the moment of the call. A step that
 * declares nothing may use nothing, and `*` allows anything.
 */

import { describe, expect, it } from "vitest";

import { defineWorkflow } from "../index";
import { createHarness, step } from "./harness";

import type { StepContextType } from "../index";

const guarded = defineWorkflow({
	name: "guarded",
	version: "1",
	initialStep: "narrow",
	steps: [
		step(
			"narrow",
			{ kind: "next", step: "wide" },
			{ tools: ["publishPage"], dataScopes: ["request"] },
		),
		step(
			"wide",
			{ kind: "next", step: "closed" },
			{ tools: ["*"], dataScopes: ["*"] },
		),
		step("closed"),
	],
});

/** Runs the workflow and answers what `ask` threw inside the named step. */
const refusalIn = async (
	stepName: string,
	ask: (context: StepContextType) => void,
): Promise<string | null> => {
	let refusal: string | null = null;
	const { runner, drain } = createHarness(guarded, (context) => {
		if (context.step !== stepName) return null;
		try {
			ask(context);
		} catch (error) {
			refusal = error instanceof Error ? error.message : String(error);
		}
		return null;
	});
	await runner.start({ runId: "run", input: {} });
	await drain();
	return refusal;
};

describe("a step's declarations", () => {
	it("allows a tool it named", async () => {
		expect(
			await refusalIn("narrow", (context) =>
				context.assertToolAllowed("publishPage"),
			),
		).toBeNull();
	});

	it("refuses a tool it did not name, saying which step and which tool", async () => {
		expect(
			await refusalIn("narrow", (context) =>
				context.assertToolAllowed("sendEmail"),
			),
		).toBe("step narrow does not allow tool: sendEmail");
	});

	it("refuses a data scope it did not name", async () => {
		expect(
			await refusalIn("narrow", (context) =>
				context.assertDataScopeAllowed("billing"),
			),
		).toBe("step narrow does not allow data scope: billing");
	});

	it("reads a star as any, because that is said out loud in the declaration", async () => {
		expect(
			await refusalIn("wide", (context) => {
				context.assertToolAllowed("anything");
				context.assertDataScopeAllowed("anything");
			}),
		).toBeNull();
	});

	it("refuses everything for a step that declared nothing", async () => {
		expect(
			await refusalIn("closed", (context) =>
				context.assertToolAllowed("publishPage"),
			),
		).toMatch(/does not allow tool/);
		expect(
			await refusalIn("closed", (context) =>
				context.assertDataScopeAllowed("request"),
			),
		).toMatch(/does not allow data scope/);
	});
});
