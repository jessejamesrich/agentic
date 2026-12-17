/** @format */

/**
 * A fan whose items each walk several steps.
 *
 * A branch is the fan's `branch` step and whatever follows it up to an `end`.
 * Each item keeps its own place in it, its own choices and its own loop
 * counts, and the join waits for every branch to end wherever it ends.
 */

import { describe, expect, it } from "vitest";

import { defineWorkflow } from "../index";
import { createHarness, step } from "./harness";

import type { HandlerType } from "./harness";
import type {
	JsonValueType,
	StepContextType,
	StepType,
	WorkflowType,
} from "../index";

const fanTo = (
	branch: string,
	join: string,
	onFailure: "failRun" | "collect" = "failRun",
): StepType["flow"] => ({ kind: "fan", branch, join, onFailure });

const filling = defineWorkflow({
	name: "fill-sections",
	version: "1",
	initialStep: "plan",
	steps: [
		step("plan", fanTo("fill", "gather")),
		step("fill", { kind: "next", step: "check" }),
		step(
			"check",
			{ kind: "choice", steps: ["accept", "refill"] },
			{ reads: ["fill"] },
		),
		step(
			"refill",
			{ kind: "next", step: "accept" },
			{ reads: ["fill", "check"] },
		),
		step("accept", { kind: "end" }, { reads: ["fill", "refill"] }),
		step("gather", { kind: "end" }, { reads: ["accept"] }),
	],
});

/** Starts a run and drains it, and answers the run with what the harness saw. */
const drive = async (workflow: WorkflowType, runStep: HandlerType) => {
	const harness = createHarness(workflow, runStep);
	await harness.runner.start({ runId: "run", input: {} });
	await harness.drain();
	return { run: await harness.ledger.loadRun("run"), ran: harness.ran };
};

const sections = ["hero", "pricing", "faq"];

/** `pricing` fails its check once, so only that branch goes through `refill`. */
const fillStep = async (context: StepContextType): Promise<JsonValueType> => {
	if (context.step === "plan") return sections;
	if (context.step === "fill")
		return `draft of ${String(context.branch?.item)}`;
	if (context.step === "check") {
		const good = context.branch?.item !== "pricing";
		context.choose(good ? "accept" : "refill");
		return { good };
	}
	if (context.step === "refill")
		return `better ${String(context.branch?.outputs["fill"])}`;
	if (context.step === "accept")
		return (
			context.branch?.outputs["refill"] ??
			context.branch?.outputs["fill"] ??
			null
		);
	return Object.keys(context.outputs).length;
};

describe("a branch of several steps", () => {
	it("walks each item down its own path and joins when all have ended", async () => {
		const { run, ran } = await drive(filling, fillStep);
		expect(run?.status).toBe("succeeded");
		expect(run?.records["accept#0"]?.output).toBe("draft of hero");
		expect(run?.records["accept#1"]?.output).toBe("better draft of pricing");
		expect(run?.records["accept#2"]?.output).toBe("draft of faq");
		expect(ran.filter((one) => one.startsWith("refill"))).toEqual([
			"refill#1",
		]);
		expect(ran.filter((one) => one === "gather")).toHaveLength(1);
		expect(run?.records["gather"]?.output).toBe(3);
	});

	it("hands a step its own item, its index and its own branch's outputs", async () => {
		const seen: unknown[] = [];
		await drive(filling, async (context) => {
			if (context.key === "check#1")
				seen.push(
					context.branch?.index,
					context.branch?.item,
					Object.keys(context.branch?.outputs ?? {}),
				);
			if (context.step === "gather") seen.push(context.branch);
			return fillStep(context);
		});
		expect(seen).toEqual([1, "pricing", ["fill"], null]);
	});

	it("fails the run when a step reads a branch output it did not declare", async () => {
		const { run } = await drive(filling, async (context) => {
			if (context.key === "check#0")
				return context.branch?.outputs["accept"] ?? null;
			return fillStep(context);
		});
		expect(run?.status).toBe("failed");
		expect(run?.failure?.reason).toBe(
			"check#0 read accept, which it does not declare",
		);
	});

	it("does not join while a branch is still on its way", async () => {
		const { runner, queue, take, ledger } = createHarness(filling, fillStep);
		await runner.start({ runId: "partial", input: {} });
		await runner.execute(take("plan"));
		// Every branch but the second runs to its end.
		for (let job = queue.shift(); job; job = queue.shift())
			if (!job.stepKey.endsWith("#1")) await runner.execute(job);
		const midway = await ledger.loadRun("partial");
		expect(midway?.records["accept#0"]).toBeDefined();
		expect(midway?.records["accept#2"]).toBeDefined();
		expect(midway?.records["gather"]).toBeUndefined();
		expect(midway?.currentStep).toBe("fill");
	});
});

describe("a branch step delivered twice", () => {
	it("does its work once and dispatches the next step again", async () => {
		const { runner, queue, take, ran } = createHarness(filling, fillStep);
		await runner.start({ runId: "twice", input: {} });
		await runner.execute(take("plan"));
		const fill = take("fill#0");
		await runner.execute(fill);
		// The dispatch for the next step is lost, and the queue redelivers.
		take("check#0");
		await runner.execute(fill);
		expect(ran.filter((one) => one === "fill#0")).toHaveLength(1);
		expect(queue.filter((one) => one.stepKey === "check#0")).toHaveLength(1);
	});
});

describe("what a step inside a fan is handed", () => {
	const written = defineWorkflow({
		name: "written",
		version: "1",
		initialStep: "plan",
		steps: [
			step("plan", fanTo("write", "gather")),
			step("write", { kind: "next", step: "check" }),
			step("check", { kind: "end" }, { reads: ["write"] }),
			step("gather", { kind: "end" }, { reads: ["write", "check"] }),
		],
	});

	it("leaves out a sibling branch, however far that sibling has got", async () => {
		const seen = new Map<string, string[]>();
		const { runner, queue, take } = createHarness(written, (context) => {
			if (context.step === "plan") return ["a", "b", "c"];
			if (context.step === "check")
				seen.set(context.key, Object.keys(context.outputs));
			return context.key;
		});
		await runner.start({ runId: "run", input: {} });
		await runner.execute(take("plan"));
		// Every branch writes before any branch checks.
		for (const write of queue.splice(0)) await runner.execute(write);
		for (const check of queue.splice(0)) await runner.execute(check);
		expect(seen.get("check#0")).toEqual(["write#0"]);
		expect(seen.get("check#2")).toEqual(["write#2"]);
	});

	it("still hands the join every branch", async () => {
		let handed: string[] = [];
		const { runner, drain } = createHarness(written, (context) => {
			if (context.step === "plan") return ["a", "b"];
			if (context.step === "gather")
				handed = Object.keys(context.outputs).sort();
			return context.key;
		});
		await runner.start({ runId: "run", input: {} });
		await drain();
		expect(handed).toEqual(["check#0", "check#1", "write#0", "write#1"]);
	});
});

describe("a loop inside a branch", () => {
	const polishing = defineWorkflow({
		name: "polish",
		version: "1",
		initialStep: "plan",
		steps: [
			step("plan", fanTo("write", "gather")),
			step("write", { kind: "choice", steps: ["review", "done"] }),
			step("review", {
				kind: "loop",
				back: "write",
				maxPasses: 3,
				exit: "done",
			}),
			step("done"),
			step("gather"),
		],
	});

	it("counts each item's passes on its own", async () => {
		// The first item is good on its second write, the second never is.
		const writes = [0, 0];
		const { run, ran } = await drive(polishing, async (context) => {
			if (context.step === "plan") return ["a", "b"];
			const index = context.branch?.index ?? 0;
			if (context.step === "write") {
				writes[index] = (writes[index] ?? 0) + 1;
				if (index === 0 && writes[0] === 2) context.choose("done");
			}
			return null;
		});
		expect(run?.status).toBe("succeeded");
		expect(writes).toEqual([2, 3]);
		expect(ran.filter((one) => one === "review#1")).toHaveLength(3);
		expect(ran.filter((one) => one === "review#0")).toHaveLength(1);
		expect(ran.filter((one) => one === "gather")).toHaveLength(1);
		expect(run?.records["write#1@review=2"]).toBeDefined();
		expect(run?.records["write#0@review=1"]).toBeDefined();
		expect(run?.records["write#0@review=2"]).toBeUndefined();
	});
});

describe("a branch that fails partway", () => {
	const collecting = defineWorkflow({
		name: "collecting",
		version: "1",
		initialStep: "plan",
		steps: [
			step("plan", fanTo("fill", "gather", "collect")),
			step("fill", { kind: "next", step: "accept" }),
			step("accept"),
			step("gather", { kind: "end" }, { reads: ["fill", "accept"] }),
		],
	});

	it("ends that branch where it failed and still joins", async () => {
		const { run, ran } = await drive(collecting, async (context) => {
			if (context.step === "plan") return ["a", "b"];
			if (context.key === "fill#1") throw new Error("the model refused");
			if (context.step === "gather")
				return Object.keys(context.outputs).sort();
			return "ok";
		});
		expect(run?.status).toBe("succeeded");
		expect(ran).not.toContain("accept#1");
		expect(run?.records["fill#1"]?.output).toMatchObject({
			failed: true,
			reason: "the model refused",
		});
		expect(run?.records["gather"]?.output).toEqual([
			"accept#0",
			"fill#0",
			"fill#1",
		]);
	});
});

describe("defineWorkflow", () => {
	const fanOver = (extra: StepType[], gather: StepType = step("gather")) =>
		defineWorkflow({
			name: "fan-over",
			version: "1",
			initialStep: "plan",
			steps: [step("plan", fanTo("fill", "gather")), ...extra, gather],
		});

	it("refuses a branch that runs on into the join", () => {
		expect(() =>
			fanOver([step("fill", { kind: "next", step: "gather" })]),
		).toThrow(/a branch ends on its own/);
	});

	it("refuses a step outside a branch leading into it", () => {
		expect(() =>
			fanOver(
				[step("fill", { kind: "next", step: "accept" }), step("accept")],
				step("gather", { kind: "next", step: "accept" }),
			),
		).toThrow(/only the fan starts a branch/);
	});
});
