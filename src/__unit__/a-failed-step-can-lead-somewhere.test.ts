/** @format */

/**
 * A step out of attempts fails its run unless it names an `onError` step, and
 * a `NoRetryError` puts a step out of attempts at once.
 */

import { describe, expect, it } from "vitest";

import { defineWorkflow, NoRetryError } from "../index";

import { createHarness, step } from "./harness";

import type { JsonValueType } from "../index";

const guarded = defineWorkflow({
	name: "guarded",
	version: "1",
	initialStep: "fetch",
	steps: [
		step("fetch", { kind: "next", step: "use" }, { onError: "report" }),
		step("use"),
		step("report", { kind: "next", step: "use" }, { reads: ["fetch"] }),
	],
});

describe("a step that names an onError step", () => {
	it("records its failure and runs that step when it is out of attempts", async () => {
		const reported: JsonValueType[] = [];
		const { runner, drainWithRedelivery, run, ran } = createHarness(
			guarded,
			(context) => {
				if (context.step === "fetch")
					throw new Error("the service is down");
				if (context.step === "report")
					reported.push(context.outputs["fetch"] ?? null);
				return {};
			},
			{ maxAttempts: 2 },
		);
		await runner.start({ runId: "run", input: {} });
		await drainWithRedelivery(5);
		const after = await run();
		expect(after.status).toBe("succeeded");
		expect(ran).toEqual(["fetch", "fetch", "report", "use"]);
		expect(reported).toEqual([
			{ failed: true, reason: "the service is down", error: "Error" },
		]);
	});

	it("does not run that step when the step succeeds", async () => {
		const { runner, drain, ran } = createHarness(guarded);
		await runner.start({ runId: "run", input: {} });
		await drain();
		expect(ran).toEqual(["fetch", "use"]);
	});

	it("stays inside its branch when the failed step is in one", async () => {
		const { runner, drain, run, ran } = createHarness(
			defineWorkflow({
				name: "fanned",
				version: "1",
				initialStep: "list",
				steps: [
					step("list", {
						kind: "fan",
						branch: "send",
						join: "gather",
						onFailure: "failRun",
					}),
					step("send", { kind: "end" }, { onError: "skip" }),
					step("skip", { kind: "end" }, { reads: ["send"] }),
					step("gather"),
				],
			}),
			(context) => {
				if (context.step === "list") return ["a", "b"];
				if (context.step === "send" && context.branch?.index === 1)
					throw new Error("refused");
				return {};
			},
		);
		await runner.start({ runId: "run", input: {} });
		await drain();
		expect((await run()).status).toBe("succeeded");
		expect(ran).toContain("skip#1");
		expect(ran).not.toContain("skip#0");
	});

	it("refuses a workflow whose onError names a step nobody declares", () => {
		expect(() =>
			defineWorkflow({
				name: "w",
				version: "1",
				initialStep: "a",
				steps: [step("a", { kind: "end" }, { onError: "missing" })],
			}),
		).toThrow("a -> missing");
	});
});

describe("a handler that throws a NoRetryError", () => {
	it("is out of attempts at once, however many it had left", async () => {
		const { runner, drainWithRedelivery, run, ran } = createHarness(
			defineWorkflow({
				name: "w",
				version: "1",
				initialStep: "post",
				steps: [step("post")],
			}),
			() => {
				throw new NoRetryError("400: the request is malformed");
			},
			{ maxAttempts: 5 },
		);
		await runner.start({ runId: "run", input: {} });
		await drainWithRedelivery(5);
		const after = await run();
		expect(ran).toEqual(["post"]);
		expect(after.status).toBe("failed");
		expect(after.failure?.reason).toBe("400: the request is malformed");
	});

	it("still leads to the step's onError", async () => {
		const { runner, drainWithRedelivery, run, ran } = createHarness(
			guarded,
			(context) => {
				if (context.step === "fetch") throw new NoRetryError("forbidden");
				return {};
			},
			{ maxAttempts: 5 },
		);
		await runner.start({ runId: "run", input: {} });
		await drainWithRedelivery(5);
		expect((await run()).status).toBe("succeeded");
		expect(ran).toEqual(["fetch", "report", "use"]);
	});
});
