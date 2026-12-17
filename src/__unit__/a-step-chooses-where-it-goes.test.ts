/** @format */

/**
 * A step that leads to one of several steps, picked by its handler.
 *
 * The steps it may lead to are declared, so the graph is checked when it is
 * built. A step the choice did not pick is never run and leaves no record.
 */

import { describe, expect, it } from "vitest";

import { defineWorkflow, WorkflowDefinitionError } from "../index";
import { createHarness, step } from "./harness";

import type { HandlerType } from "./harness";
import type { StepType, WorkflowType } from "../index";

const audited = defineWorkflow({
	name: "audited",
	version: "1",
	initialStep: "audit",
	steps: [
		step("audit", { kind: "choice", steps: ["accept", "repair"] }),
		step("repair", { kind: "next", step: "accept" }),
		step("accept"),
	],
});

const fan: StepType["flow"] = {
	kind: "fan",
	branch: "each",
	join: "gather",
	onFailure: "failRun",
};

/** Starts a run and drains it, and answers the run and the steps that ran. */
const drive = async (workflow: WorkflowType, runStep: HandlerType) => {
	const { runner, drain, ledger, ran } = createHarness(workflow, runStep);
	await runner.start({ runId: "run-1", input: {} });
	await drain();
	return { run: await ledger.loadRun("run-1"), ran };
};

describe("a step with a choice", () => {
	it("goes where it chose, and the other way leaves no record", async () => {
		const { run, ran } = await drive(audited, (context) => {
			if (context.step === "audit") context.choose("accept");
			return null;
		});
		expect(run?.status).toBe("succeeded");
		expect(ran).toEqual(["audit", "accept"]);
		expect(Object.keys(run?.records ?? {})).toEqual(["audit", "accept"]);
	});

	it("takes the other way when it chooses that", async () => {
		const { run, ran } = await drive(audited, (context) => {
			if (context.step === "audit") context.choose("repair");
			return null;
		});
		expect(run?.status).toBe("succeeded");
		expect(ran).toEqual(["audit", "repair", "accept"]);
	});

	it("takes the first listed when it says nothing", async () => {
		const { ran } = await drive(audited, () => null);
		expect(ran).toEqual(["audit", "accept"]);
	});

	it("fails the run at once on a step its flow does not declare", async () => {
		const { run, ran } = await drive(audited, (context) => {
			if (context.step === "audit") context.choose("publish");
			return null;
		});
		expect(run?.status).toBe("failed");
		expect(run?.failure?.recoverable).toBe(false);
		expect(run?.failure?.reason).toContain("chose publish");
		expect(ran).toEqual(["audit"]);
	});

	it("fails the run when a step with no choice chooses", async () => {
		const { run } = await drive(audited, (context) => {
			if (context.step === "repair") context.choose("accept");
			if (context.step === "audit") context.choose("repair");
			return null;
		});
		expect(run?.status).toBe("failed");
		expect(run?.failure?.stepKey).toBe("repair");
	});

	it("replays a redelivered choice without choosing again", async () => {
		let audits = 0;
		const { runner, take, ledger } = createHarness(audited, (context) => {
			if (context.step === "audit") {
				audits += 1;
				context.choose("repair");
			}
			return null;
		});
		await runner.start({ runId: "twice", input: {} });
		const audit = take("audit");
		await runner.execute(audit);
		await runner.execute(audit);
		expect(audits).toBe(1);
		expect((await ledger.loadRun("twice"))?.currentStep).toBe("repair");
	});
});

describe("a choice that holds", () => {
	it("goes where it chose once released", async () => {
		const { runner, take, drain, ran, ledger } = createHarness(
			audited,
			(context) => {
				if (context.step === "audit") {
					context.choose("repair");
					context.hold("a person agrees to the repair");
				}
				return null;
			},
		);
		await runner.start({ runId: "held", input: {} });
		await runner.execute(take("audit"));
		expect((await ledger.loadRun("held"))?.status).toBe("held");
		expect(await runner.release("held")).toBe(true);
		await drain();
		expect(ran).toEqual(["audit", "repair", "accept"]);
		expect((await ledger.loadRun("held"))?.status).toBe("succeeded");
	});
});

describe("a hold on a step that fans or loops", () => {
	const fanning = defineWorkflow({
		name: "fanning",
		version: "1",
		initialStep: "plan",
		steps: [step("plan", fan), step("each"), step("gather")],
	});

	it("fans on release, from the output it recorded", async () => {
		const { runner, take, queue, drain, ledger } = createHarness(
			fanning,
			(context) => {
				if (context.step === "plan") {
					context.hold("approve the plan");
					return ["a", "b"];
				}
				return null;
			},
		);
		await runner.start({ runId: "fan", input: {} });
		await runner.execute(take("plan"));
		expect(await runner.release("fan")).toBe(true);
		expect(queue.map((one) => one.stepKey)).toEqual(["each#0", "each#1"]);
		await drain();
		expect((await ledger.loadRun("fan"))?.status).toBe("succeeded");
	});

	it("refuses a step inside a branch that asks to hold", async () => {
		const { run } = await drive(fanning, (context) => {
			if (context.step === "plan") return ["a"];
			if (context.step === "each") context.hold("no");
			return null;
		});
		expect(run?.status).toBe("failed");
		expect(run?.failure?.reason).toContain(
			"after the outermost fan has joined",
		);
	});
});

describe("a choice inside a loop", () => {
	const looping = defineWorkflow({
		name: "repair-loop",
		version: "1",
		initialStep: "write",
		steps: [
			step("write", { kind: "choice", steps: ["check", "abandon"] }),
			step("check", {
				kind: "loop",
				back: "write",
				maxPasses: 3,
				exit: "done",
			}),
			step("abandon"),
			step("done"),
		],
	});

	it("leaves the loop early, and what lies that way runs on no pass", async () => {
		let writes = 0;
		const { run, ran } = await drive(looping, (context) => {
			if (context.step === "write") {
				writes += 1;
				if (writes === 2) context.choose("abandon");
			}
			return null;
		});
		expect(run?.status).toBe("succeeded");
		expect(ran).toEqual(["write", "check", "write", "abandon"]);
		// `abandon` is outside the loop, so its record key carries no pass.
		expect(Object.keys(run?.records ?? {})).toContain("abandon");
	});

	it("still runs to maxPasses when nothing leaves", async () => {
		const { ran } = await drive(looping, () => null);
		expect(ran.filter((one) => one === "write")).toHaveLength(3);
		expect(ran.at(-1)).toBe("done");
	});
});

describe("defineWorkflow", () => {
	const withChoice = (steps: string[]) =>
		defineWorkflow({
			name: "choosing",
			version: "1",
			initialStep: "a",
			steps: [step("a", { kind: "choice", steps }), step("b"), step("c")],
		});

	it("refuses a choice naming a step nobody declares", () => {
		expect(() => withChoice(["b", "nowhere"])).toThrow(
			WorkflowDefinitionError,
		);
	});

	it("refuses a choice of one, which is a next", () => {
		expect(() => withChoice(["b"])).toThrow(/fewer than two/);
	});

	it("refuses the same step listed twice", () => {
		expect(() => withChoice(["b", "b", "c"])).toThrow(/twice/);
	});

	it("accepts two declared steps", () => {
		expect(() => withChoice(["b", "c"])).not.toThrow();
	});
});
