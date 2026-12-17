/** @format */

/**
 * What a step is handed and what it must produce.
 *
 * `reads` names the steps whose outputs a step is handed, and `produces` names
 * the keys its output must carry. Both are declared on the step, so they can be
 * read from the graph, and both are enforced, so they are also true.
 */

import { describe, expect, it } from "vitest";

import { defineWorkflow, WorkflowDefinitionError } from "../index";
import { createHarness, step } from "./harness";

import type { HandlerType } from "./harness";
import type { JsonValueType, StepType, WorkflowType } from "../index";

const chainOf = (last: Partial<StepType>, first: Partial<StepType> = {}) =>
	defineWorkflow({
		name: "chain",
		version: "1",
		initialStep: "plan",
		steps: [
			step("plan", { kind: "next", step: "audit" }, first),
			step("audit", { kind: "next", step: "write" }),
			step("write", { kind: "end" }, last),
		],
	});

/** Runs a workflow to its end and answers the run and every attempt, as `write:0`. */
const drive = async (
	workflow: WorkflowType,
	runStep: HandlerType,
	maxAttempts = 1,
) => {
	const attempts: string[] = [];
	const { runner, drainWithRedelivery, ledger } = createHarness(
		workflow,
		(context) => {
			attempts.push(`${context.key}:${context.attempt}`);
			return runStep(context);
		},
		{ maxAttempts },
	);
	await runner.start({ runId: "run", input: {} });
	await drainWithRedelivery(maxAttempts);
	return { run: await ledger.loadRun("run"), attempts };
};

describe("reads", () => {
	it("hands a step only the steps it declared", async () => {
		let handed: string[] = [];
		const { run } = await drive(chainOf({ reads: ["plan"] }), (context) => {
			if (context.step === "write") handed = Object.keys(context.outputs);
			return { done: context.step };
		});
		expect(run?.status).toBe("succeeded");
		expect(handed).toEqual(["plan"]);
	});

	it("hands a step nothing when it declares nothing", async () => {
		let handed: string[] = ["unset"];
		await drive(chainOf({}), (context) => {
			if (context.step === "write") handed = Object.keys(context.outputs);
			return null;
		});
		expect(handed).toEqual([]);
	});

	it("hands over everything for a star", async () => {
		let handed: string[] = [];
		await drive(chainOf({ reads: ["*"] }), (context) => {
			if (context.step === "write") handed = Object.keys(context.outputs);
			return null;
		});
		expect(handed).toEqual(["plan", "audit"]);
	});

	it("fails the run at once when a step reaches for one it did not declare", async () => {
		const { run, attempts } = await drive(
			chainOf({ reads: ["plan"] }),
			(context) => {
				if (context.step === "write")
					return context.outputs["audit"] ?? null;
				return { done: true };
			},
			3,
		);
		expect(run?.status).toBe("failed");
		expect(run?.failure?.recoverable).toBe(false);
		expect(run?.failure?.reason).toBe(
			"write read audit, which it does not declare",
		);
		// One attempt: a fault in the handler is not sent back to the queue.
		expect(attempts.filter((one) => one.startsWith("write"))).toEqual([
			"write:0",
		]);
	});

	it("does not mistake an ordinary key for a step", async () => {
		const { run } = await drive(chainOf({ reads: ["plan"] }), (context) => {
			if (context.step === "write")
				return JSON.stringify(context.outputs).length > 0 &&
					context.outputs["notAStep"] === undefined
					? { ok: true }
					: null;
			return null;
		});
		expect(run?.status).toBe("succeeded");
	});

	it("covers every branch of a fan and every pass of a loop by one name", async () => {
		const workflow = defineWorkflow({
			name: "fan-then-loop",
			version: "1",
			initialStep: "plan",
			steps: [
				step("plan", {
					kind: "fan",
					branch: "each",
					join: "stitch",
					onFailure: "failRun",
				}),
				step("each"),
				step(
					"stitch",
					{ kind: "loop", back: "stitch", maxPasses: 2, exit: "end" },
					{ reads: ["each", "stitch"] },
				),
				step("end"),
			],
		});
		const handed: string[][] = [];
		const { run } = await drive(workflow, (context) => {
			if (context.step === "plan") return ["a", "b"];
			if (context.step === "stitch")
				handed.push(Object.keys(context.outputs));
			return null;
		});
		expect(run?.status).toBe("succeeded");
		expect(handed[0]).toEqual(["each#0", "each#1"]);
		expect(handed[1]).toEqual(["each#0", "each#1", "stitch@stitch=0"]);
	});
});

describe("produces", () => {
	it("records an output that carries every key", async () => {
		const { run } = await drive(
			chainOf({}, { produces: ["sections"] }),
			(context) => (context.step === "plan" ? { sections: ["hero"] } : null),
		);
		expect(run?.status).toBe("succeeded");
	});

	it("fails a step whose output lacks a key, and records nothing for it", async () => {
		const { run } = await drive(
			chainOf({}, { produces: ["sections", "order"] }),
			(context) => (context.step === "plan" ? { sections: ["hero"] } : null),
		);
		expect(run?.status).toBe("failed");
		expect(run?.failure?.reason).toBe("plan produced no order");
		expect(run?.records["plan"]).toBeUndefined();
	});

	it("sends a malformed answer back to the queue, which is what a retry is for", async () => {
		let asked = 0;
		const { run, attempts } = await drive(
			chainOf({}, { produces: ["sections"] }),
			(context) => {
				if (context.step !== "plan") return null;
				asked += 1;
				return asked < 3 ? "not an object" : { sections: ["hero"] };
			},
			3,
		);
		expect(run?.status).toBe("succeeded");
		expect(attempts.filter((one) => one.startsWith("plan"))).toEqual([
			"plan:0",
			"plan:1",
			"plan:2",
		]);
	});

	it("treats a null value as missing", async () => {
		const { run } = await drive(
			chainOf({}, { produces: ["sections"] }),
			(context) => (context.step === "plan" ? { sections: null } : null),
		);
		expect(run?.status).toBe("failed");
	});
});

describe("a step reads what the steps before it produced", () => {
	const chain = defineWorkflow({
		name: "chain",
		version: "1",
		initialStep: "first",
		steps: [
			step("first", { kind: "next", step: "second" }),
			step("second", { kind: "end" }, { reads: ["first"] }),
		],
	});

	it("hands a step the earlier outputs it declared it reads", async () => {
		const seen: Record<string, JsonValueType>[] = [];
		const { runner, drain } = createHarness(chain, (context) => {
			seen.push(context.outputs);
			return context.step === "first" ? { answer: 42 } : null;
		});
		await runner.start({ runId: "chain-1", input: { topic: "pricing" } });
		await drain();

		expect(seen[0]).toEqual({});
		expect(seen[1]).toEqual({ first: { answer: 42 } });
	});

	it("keeps the engine's own counters out of a step's input", async () => {
		const fanning = defineWorkflow({
			name: "counted",
			version: "1",
			initialStep: "plan",
			steps: [
				step("plan", {
					kind: "fan",
					branch: "each",
					join: "gather",
					onFailure: "failRun",
				}),
				step("each"),
				step("gather"),
			],
		});
		const inputs: Record<string, JsonValueType>[] = [];
		const { runner, drain } = createHarness(fanning, (context) => {
			inputs.push(context.input);
			return context.step === "plan" ? ["a"] : null;
		});
		await runner.start({ runId: "book-1", input: { topic: "pricing" } });
		await drain();

		for (const input of inputs) expect(input).toEqual({ topic: "pricing" });
	});

	it("hands a step its own declarations to hold itself to", async () => {
		const guarded = defineWorkflow({
			name: "guarded",
			version: "1",
			initialStep: "only",
			steps: [step("only", { kind: "end" }, { tools: ["publishPage"] })],
		});
		const refusals: string[] = [];
		const { runner, drain } = createHarness(
			guarded,
			({ assertToolAllowed }) => {
				assertToolAllowed("publishPage");
				try {
					assertToolAllowed("sendEmail");
				} catch (error) {
					refusals.push(error instanceof Error ? error.message : "threw");
				}
				return null;
			},
		);
		await runner.start({ runId: "guard-1", input: {} });
		await drain();

		expect(refusals).toEqual(["step only does not allow tool: sendEmail"]);
	});
});

describe("a step's output is stored as plain data", () => {
	it("records what a step was handed when the step returns it unchanged", async () => {
		const { runner, drain, run } = createHarness(
			defineWorkflow({
				name: "echoing",
				version: "1",
				initialStep: "work",
				steps: [
					step("work", { kind: "next", step: "echo" }),
					step("echo", { kind: "end" }, { reads: ["work"] }),
				],
			}),
			(context) => (context.step === "echo" ? context.outputs : { n: 1 }),
		);
		await runner.start({ runId: "run", input: {} });
		await drain();
		const after = await run();
		expect(after.status).toBe("succeeded");
		expect(after.records["echo"]?.output).toEqual({ work: { n: 1 } });
	});
});

describe("defineWorkflow", () => {
	it("refuses a read of a step nobody declares", () => {
		expect(() => chainOf({ reads: ["nobody"] })).toThrow(/nobody declares/);
	});

	it("refuses a read of a step no path runs first", () => {
		expect(() => chainOf({}, { reads: ["write"] })).toThrow(
			/no path runs before it/,
		);
	});

	it("refuses declared keys on a step that fans", () => {
		expect(() =>
			defineWorkflow({
				name: "fan",
				version: "1",
				initialStep: "plan",
				steps: [
					step(
						"plan",
						{
							kind: "fan",
							branch: "each",
							join: "gather",
							onFailure: "failRun",
						},
						{ produces: ["items"] },
					),
					step("each"),
					step("gather"),
				],
			}),
		).toThrow(WorkflowDefinitionError);
	});
});
