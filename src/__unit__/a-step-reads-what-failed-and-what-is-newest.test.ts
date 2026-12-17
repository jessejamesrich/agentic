/** @format */

/**
 * What a step is told about failures and about a step that ran more than
 * once: the failures it reads, the newest output of each step, and a failure
 * it can raise itself.
 */

import { describe, expect, it } from "vitest";

import { defineWorkflow } from "../index";

import { createHarness, step } from "./harness";

import type { FailureSeenType, JsonValueType } from "../index";

class RefusedError extends Error {
	override name = "RefusedError";
	status = 402;
}

describe("a failure that did not fail the run", () => {
	it("is recorded with the error's name and its status, and handed to the step that reads it", async () => {
		let seen: FailureSeenType[] = [];
		const { runner, drain, run } = createHarness(
			defineWorkflow({
				name: "w",
				version: "1",
				initialStep: "charge",
				steps: [
					step("charge", { kind: "end" }, { onError: "defer" }),
					step("defer", { kind: "end" }, { reads: ["charge"] }),
				],
			}),
			(context) => {
				if (context.step === "charge")
					throw new RefusedError("the balance is spent");
				seen = context.failures;
				return {};
			},
		);
		await runner.start({ runId: "run", input: {} });
		await drain();
		const after = await run();
		expect(after.records["charge"]?.output).toEqual({
			failed: true,
			reason: "the balance is spent",
			error: "RefusedError",
			code: 402,
		});
		expect(seen).toEqual([
			{
				step: "charge",
				stepKey: "charge",
				reason: "the balance is spent",
				error: "RefusedError",
				code: 402,
			},
		]);
	});
});

describe("a workflow that names an onError step", () => {
	const guarded = defineWorkflow({
		name: "guarded",
		version: "1",
		initialStep: "load",
		onError: "sourceFailed",
		steps: [
			step("load", { kind: "next", step: "compile" }),
			step("compile"),
			step(
				"sourceFailed",
				{ kind: "fail", reason: "the source could not be compiled" },
				{ reads: ["*"] },
			),
		],
	});

	it("runs it for any step outside a fan that is out of attempts", async () => {
		const marked: string[] = [];
		const { runner, drain, run } = createHarness(guarded, (context) => {
			if (context.step === "compile") throw new Error("no census rendered");
			if (context.step === "sourceFailed") {
				marked.push(...context.failures.map((failure) => failure.step));
				context.fail(
					`compilation did not finish: ${context.failures[0]?.reason}`,
				);
			}
			return {};
		});
		await runner.start({ runId: "run", input: {} });
		await drain();
		const after = await run();
		expect(marked).toEqual(["compile"]);
		expect(after.status).toBe("failed");
		expect(after.failure).toEqual({
			stepKey: "sourceFailed",
			reason: "compilation did not finish: no census rendered",
			recoverable: false,
		});
	});

	it("does not catch its own failure", async () => {
		const { runner, drain, run, ran } = createHarness(guarded, (context) => {
			if (context.step !== "load") throw new Error("down");
			return {};
		});
		await runner.start({ runId: "run", input: {} });
		await drain();
		expect(ran).toEqual(["load", "compile", "sourceFailed"]);
		expect((await run()).failure?.stepKey).toBe("sourceFailed");
	});

	it("refuses one that nobody declares, and one inside a fan", () => {
		expect(() =>
			defineWorkflow({
				name: "w",
				version: "1",
				initialStep: "a",
				onError: "missing",
				steps: [step("a")],
			}),
		).toThrow('names "missing" as its onError step');
		expect(() =>
			defineWorkflow({
				name: "w",
				version: "1",
				initialStep: "list",
				onError: "each",
				steps: [
					step("list", {
						kind: "fan",
						branch: "each",
						join: "gather",
						onFailure: "failRun",
					}),
					step("each"),
					step("gather"),
				],
			}),
		).toThrow("has to be outside every fan");
	});
});

describe("a step that asks to fail", () => {
	it("is recorded and ends the run as failed with the reason it gave", async () => {
		const { runner, drain, run } = createHarness(
			defineWorkflow({
				name: "w",
				version: "1",
				initialStep: "finalize",
				steps: [
					step("finalize", { kind: "next", step: "after" }),
					step("after"),
				],
			}),
			(context) => {
				if (context.step === "finalize")
					context.fail("2 tasks failed after retries");
				return { written: 5 };
			},
		);
		await runner.start({ runId: "run", input: {} });
		await drain();
		const after = await run();
		expect(after.status).toBe("failed");
		expect(after.failure?.reason).toBe("2 tasks failed after retries");
		expect(after.records["finalize"]?.output).toEqual({ written: 5 });
		expect(after.records["after"]).toBeUndefined();
	});

	it("ends only its branch in a fan that collects, keeping what the step returned", async () => {
		const { runner, drain, run } = createHarness(
			defineWorkflow({
				name: "w",
				version: "1",
				initialStep: "list",
				steps: [
					step("list", {
						kind: "fan",
						branch: "publish",
						join: "gather",
						onFailure: "collect",
					}),
					step("publish"),
					step("gather"),
				],
			}),
			(context): JsonValueType => {
				if (context.step === "list") return ["a", "b"];
				if (context.step === "publish" && context.branch?.index === 1)
					context.fail("the document is gone");
				return { slug: context.branch?.item ?? null };
			},
		);
		await runner.start({ runId: "run", input: {} });
		await drain();
		const after = await run();
		expect(after.status).toBe("succeeded");
		expect(after.records["publish#1"]?.output).toEqual({
			failed: true,
			reason: "the document is gone",
			output: { slug: "b" },
		});
	});
});

describe("the newest output of a step that ran more than once", () => {
	const revising = defineWorkflow({
		name: "revising",
		version: "1",
		initialStep: "write",
		steps: [
			step("write", { kind: "next", step: "again" }),
			step("again", {
				kind: "loop",
				back: "write",
				maxPasses: 3,
				exit: "publish",
			}),
			step("publish", { kind: "end" }, { reads: ["write"] }),
		],
	});

	it("is handed by step name, whatever the clock says", async () => {
		let latest: unknown = null;
		let all: string[] = [];
		const { runner, drain } = createHarness(
			revising,
			(context): JsonValueType => {
				if (context.step === "write")
					return { draft: context.loops["again"]?.pass ?? 0 };
				if (context.step === "publish") {
					latest = context.latest["write"];
					all = Object.keys(context.outputs);
				}
				return {};
			},
			// Every record is written at the same instant, so only their order can tell them apart.
			{ now: () => new Date("2026-01-01T00:00:00.000Z") },
		);
		await runner.start({ runId: "run", input: {} });
		await drain();
		expect(all).toHaveLength(3);
		expect(latest).toEqual({ draft: 2 });
	});
});
