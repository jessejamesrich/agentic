/** @format */

/**
 * `defineWorkflow` checks the whole graph when it is built, so a step that
 * leads to a mistyped name fails then, and not on the first run to take that
 * path.
 */

import { describe, expect, it } from "vitest";

import { defineWorkflow } from "../index";
import { step } from "./harness";

import type { StepType, WorkflowType } from "../index";

const workflow = (steps: StepType[], initialStep = "one"): WorkflowType => ({
	name: "test",
	version: "1",
	initialStep,
	steps,
});

/** What `defineWorkflow` says about a graph, or `accepted`. */
const refusal = (steps: StepType[], initialStep: string): string => {
	try {
		defineWorkflow(workflow(steps, initialStep));
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
	return "accepted";
};

const fanTo = (branch: string, join: string): StepType["flow"] => ({
	kind: "fan",
	branch,
	join,
	onFailure: "failRun",
});

describe("defineWorkflow", () => {
	it("builds a graph whose every target is declared", () => {
		const built = defineWorkflow(
			workflow([step("one", { kind: "next", step: "two" }), step("two")]),
		);
		expect(built.steps).toHaveLength(2);
	});

	it("refuses a step that leads to a name nobody declares", () => {
		expect(() =>
			defineWorkflow(
				workflow([step("one", { kind: "next", step: "tpyo" })]),
			),
		).toThrow(/leads to steps nobody declares: one -> tpyo/);
	});

	it("refuses an initial step that does not exist", () => {
		expect(() => defineWorkflow(workflow([step("one")], "zero"))).toThrow(
			/names "zero" as its initial step/,
		);
	});

	it("refuses a graph with no step that ends the run", () => {
		expect(() =>
			defineWorkflow(
				workflow([
					step("one", { kind: "next", step: "two" }),
					step("two", { kind: "next", step: "one" }),
				]),
			),
		).toThrow(/has no step that ends the run/);
	});

	it("refuses a step no path reaches", () => {
		expect(() =>
			defineWorkflow(workflow([step("one"), step("stranded")])),
		).toThrow(/declares steps no path reaches: stranded/);
	});

	it("refuses two steps with one name", () => {
		expect(() =>
			defineWorkflow(workflow([step("one"), step("one")])),
		).toThrow(/declares these step names twice: one/);
	});

	it("refuses a loop with maxPasses below 1", () => {
		expect(() =>
			defineWorkflow(
				workflow([
					step("one", {
						kind: "loop",
						back: "one",
						maxPasses: 0,
						exit: "two",
					}),
					step("two"),
				]),
			),
		).toThrow(/loops with maxPasses below 1/);
	});

	it("names every fault at once", () => {
		expect(() =>
			defineWorkflow(
				workflow([step("one", { kind: "next", step: "gone" })], "zero"),
			),
		).toThrow(/initial step.*leads to steps nobody declares/s);
	});
});

describe("a graph the engine cannot walk to an end is refused", () => {
	it("refuses a cycle that no loop step counts", () => {
		expect(
			refusal(
				[
					step("draft", { kind: "next", step: "check" }),
					step("check", { kind: "choice", steps: ["done", "draft"] }),
					step("done"),
				],
				"draft",
			),
		).toContain("nothing counts the passes: draft, check");
	});

	it("refuses a loop whose exit leads back into its own body", () => {
		expect(
			refusal(
				[
					step("a", { kind: "choice", steps: ["again", "done"] }),
					step("again", {
						kind: "loop",
						back: "a",
						maxPasses: 2,
						exit: "a",
					}),
					step("done"),
				],
				"a",
			),
		).toContain("nothing counts the passes");
	});

	it("refuses a loop back to a step that never reaches it again", () => {
		expect(
			refusal(
				[
					step("a", { kind: "choice", steps: ["again", "side"] }),
					step("side", { kind: "next", step: "done" }),
					step("again", {
						kind: "loop",
						back: "side",
						maxPasses: 2,
						exit: "done",
					}),
					step("done"),
				],
				"a",
			),
		).toContain("again loops back to side, which never leads to it again");
	});

	it("refuses a step name holding the pass separator", () => {
		expect(
			refusal(
				[step("send@email", { kind: "next", step: "done" }), step("done")],
				"send@email",
			),
		).toContain('holding "@"');
	});
});

describe("defineWorkflow refuses what cannot be made safe", () => {
	it("refuses two fans over one branch step, whose records would collide", () => {
		expect(() =>
			defineWorkflow(
				workflow(
					[
						step("planA", fanTo("each", "gatherA")),
						step("each"),
						step("gatherA", { kind: "next", step: "planB" }),
						step("planB", fanTo("each", "gatherB")),
						step("gatherB"),
					],
					"planA",
				),
			),
		).toThrow(/runs in the branches of both planA and planB/);
	});

	it("refuses a step name holding the branch separator", () => {
		expect(() =>
			defineWorkflow(workflow([step("sec#tion")], "sec#tion")),
		).toThrow(/step names holding "#"/);
	});

	it("accepts a branch of two steps", () => {
		expect(() =>
			defineWorkflow(
				workflow(
					[
						step("plan", fanTo("each", "gather")),
						step("each", { kind: "next", step: "render" }),
						step("render"),
						step("gather"),
					],
					"plan",
				),
			),
		).not.toThrow();
	});
});
