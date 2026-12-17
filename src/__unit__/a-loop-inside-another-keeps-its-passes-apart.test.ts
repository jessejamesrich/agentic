/** @format */

/**
 * One loop inside another. The inner loop counts its passes afresh on each
 * pass of the outer one, and a step's pass names every loop around it.
 */

import { describe, expect, it } from "vitest";

import { defineWorkflow } from "../index";
import { createHarness, step } from "./harness";

describe("one loop inside another", () => {
	const nestedLoops = defineWorkflow({
		name: "nested-loops",
		version: "1",
		initialStep: "draft",
		steps: [
			step("draft", { kind: "next", step: "refine" }),
			step("refine", { kind: "next", step: "polish" }),
			step("polish", {
				kind: "loop",
				back: "refine",
				maxPasses: 2,
				exit: "review",
			}),
			step("review", {
				kind: "loop",
				back: "draft",
				maxPasses: 2,
				exit: "publish",
			}),
			step("publish"),
		],
	});

	it("puts the inner count back when the outer goes round", async () => {
		const { runner, drain, ledger, ran } = createHarness(
			nestedLoops,
			() => null,
		);
		await runner.start({ runId: "two-1", input: {} });
		await drain();

		const run = await ledger.loadRun("two-1");
		expect(run?.status).toBe("succeeded");
		// Two outer passes, each running the inner loop twice.
		expect(ran.filter((one) => one === "polish")).toHaveLength(4);
	});

	it("refuses two loops back to the same step", () => {
		expect(() =>
			defineWorkflow({
				name: "ambiguous",
				version: "1",
				initialStep: "draft",
				steps: [
					step("draft", { kind: "next", step: "a" }),
					step("a", {
						kind: "loop",
						back: "draft",
						maxPasses: 2,
						exit: "b",
					}),
					step("b", {
						kind: "loop",
						back: "draft",
						maxPasses: 2,
						exit: "end",
					}),
					step("end"),
				],
			}),
		).toThrow(/two loops back to the same step/);
	});
});

describe("a loop inside another keeps its passes apart", () => {
	it("finishes two loops that share steps", async () => {
		const { runner, drain, run, ranOnPass } = createHarness(
			defineWorkflow({
				name: "shared",
				version: "1",
				initialStep: "a",
				steps: [
					step("a", { kind: "next", step: "b" }),
					step("b", { kind: "next", step: "one" }),
					step("one", {
						kind: "loop",
						back: "a",
						maxPasses: 2,
						exit: "c",
					}),
					step("c", { kind: "next", step: "two" }),
					step("two", {
						kind: "loop",
						back: "b",
						maxPasses: 2,
						exit: "d",
					}),
					step("d"),
				],
			}),
		);
		await runner.start({ runId: "run", input: {} });
		await drain();
		expect((await run()).status).toBe("succeeded");
		expect(new Set(ranOnPass).size).toBe(ranOnPass.length);
		expect(ranOnPass.filter((one) => one.startsWith("a@"))).toHaveLength(3);
	});

	it("counts a step only the inner loop's `back` reaches on the outer pass too", async () => {
		const { runner, drain, run, ranOnPass } = createHarness(
			defineWorkflow({
				name: "revising",
				version: "1",
				initialStep: "draft",
				steps: [
					step("draft", { kind: "next", step: "review" }),
					step("review", {
						kind: "loop",
						back: "revise",
						maxPasses: 2,
						exit: "round",
					}),
					step("revise", { kind: "next", step: "review" }),
					step("round", {
						kind: "loop",
						back: "draft",
						maxPasses: 2,
						exit: "done",
					}),
					step("done"),
				],
			}),
		);
		await runner.start({ runId: "run", input: {} });
		await drain();
		expect((await run()).status).toBe("succeeded");
		expect(ranOnPass.filter((one) => one.startsWith("revise@"))).toEqual([
			"revise@review=1,round=0",
			"revise@review=1,round=1",
		]);
	});

	it("starts an initial step inside a loop on that loop's first pass", async () => {
		const { runner, queue } = createHarness(
			defineWorkflow({
				name: "checked",
				version: "1",
				initialStep: "write",
				steps: [
					step("write", { kind: "next", step: "check" }),
					step("check", {
						kind: "loop",
						back: "write",
						maxPasses: 2,
						exit: "done",
					}),
					step("done"),
				],
			}),
		);
		await runner.start({ runId: "run", input: {} });
		expect(queue.map((one) => one.pass)).toEqual(["check=0"]);
	});
});
