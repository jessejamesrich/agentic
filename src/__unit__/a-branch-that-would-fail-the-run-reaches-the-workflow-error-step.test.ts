/** @format */

/**
 * A branch failure that no fan around it collects would end the run. When the
 * workflow names an `onError` step, the run goes there instead, once, and the
 * fan it left does no more work.
 */

import { describe, expect, it } from "vitest";

import { defineWorkflow } from "../index";

import { createHarness, step } from "./harness";

import type { FanFailureType, FlowType, JsonValueType } from "../index";

const fanTo = (
	branch: string,
	join: string,
	onFailure: FanFailureType = "failRun",
	inOrder = false,
): FlowType => ({
	kind: "fan",
	branch,
	join,
	onFailure,
	...(inOrder ? { inOrder } : {}),
});

/** Sections of options, with an error step that marks the work failed. */
const guardedWith = (more: { inOrder?: boolean; sections?: FanFailureType }) =>
	defineWorkflow({
		name: "guarded",
		version: "1",
		initialStep: "plan",
		onError: "markFailed",
		steps: [
			step(
				"plan",
				fanTo("brief", "gather", more.sections ?? "failRun", more.inOrder),
			),
			step("brief", fanTo("option", "pick")),
			step("option", { kind: "next", step: "polish" }),
			step("polish"),
			step("pick", { kind: "end" }, { reads: ["polish"] }),
			step("gather", { kind: "end" }, { reads: ["pick"] }),
			step(
				"markFailed",
				{ kind: "fail", reason: "the sections could not be written" },
				{ reads: ["*"] },
			),
		],
	});

const sections = (context: { step: string }): JsonValueType | undefined => {
	if (context.step === "plan") return ["hero", "pricing", "faq"];
	if (context.step === "brief") return ["a", "b"];
	return undefined;
};

describe("a branch that would fail the run, in a workflow that names onError", () => {
	it("runs the error step once, which sees the step that failed", async () => {
		const seen: unknown[] = [];
		const { runner, drain, run, ran } = createHarness(
			guardedWith({}),
			(context) => {
				if (context.key === "option#1#0")
					throw new Error("the model refused");
				if (context.step === "markFailed")
					seen.push(
						...context.failures.map((failure) => [
							failure.stepKey,
							failure.reason,
						]),
					);
				return sections(context) ?? context.key;
			},
		);
		await runner.start({ runId: "run", input: {} });
		await drain();

		const finished = await run();
		expect(ran.filter((key) => key === "markFailed")).toHaveLength(1);
		expect(seen).toEqual([["option#1#0", "the model refused"]]);
		expect(finished.status).toBe("failed");
		expect(finished.failure?.stepKey).toBe("markFailed");
		expect(ran).not.toContain("gather");
		expect(ran).not.toContain("pick#1");
	});

	it("runs it once when two branches fail at the same time", async () => {
		const { runner, take, queue, run, ran } = createHarness(
			guardedWith({}),
			(context) => {
				if (context.step === "option") throw new Error("down");
				return sections(context) ?? context.key;
			},
		);
		await runner.start({ runId: "run", input: {} });
		await runner.execute(take("plan"));
		await Promise.all([
			runner.execute(take("brief#0")),
			runner.execute(take("brief#1")),
			runner.execute(take("brief#2")),
		]);
		await Promise.all(queue.splice(0).map((job) => runner.execute(job)));
		for (let job = queue.shift(); job; job = queue.shift())
			await runner.execute(job);

		expect(ran.filter((key) => key === "markFailed")).toHaveLength(1);
		expect((await run()).failure?.stepKey).toBe("markFailed");
	});

	it("leaves the fan: a branch delivered after the failure does no work, and requeue waits only on the error step", async () => {
		const { runner, take, run, ran } = createHarness(
			guardedWith({}),
			(context) => {
				if (context.key === "option#1#0") throw new Error("down");
				return sections(context) ?? context.key;
			},
		);
		await runner.start({ runId: "run", input: {} });
		await runner.execute(take("plan"));
		await runner.execute(take("brief#1"));
		const brief = take("brief#0");
		const sibling = take("option#1#1");
		await runner.execute(take("option#1#0"));
		await runner.execute(brief);
		await runner.execute(sibling);

		expect(ran).not.toContain("brief#0");
		expect(ran).not.toContain("option#1#1");
		expect((await run()).currentStep).toBe("markFailed");
		expect(await runner.requeue("run")).toBe(1);
	});

	it("runs it when a step in an ordered fan fails its branch on purpose, and starts no later branch", async () => {
		const { runner, drain, run, ran } = createHarness(
			guardedWith({ inOrder: true }),
			(context) => {
				if (context.key === "polish#0#1")
					context.fail("no markup came back");
				return sections(context) ?? context.key;
			},
		);
		await runner.start({ runId: "run", input: {} });
		await drain();
		expect(ran.filter((key) => key === "markFailed")).toHaveLength(1);
		expect(ran).not.toContain("brief#1");
		expect((await run()).failure?.stepKey).toBe("markFailed");
	});

	it("runs it when a step done by a child run is out of attempts inside a fan", async () => {
		const drafting = defineWorkflow({
			name: "drafting",
			version: "1",
			initialStep: "write",
			steps: [step("write")],
		});
		const batch = defineWorkflow({
			name: "batch",
			version: "1",
			initialStep: "list",
			onError: "markFailed",
			steps: [
				step("list", fanTo("draft", "gather")),
				step(
					"draft",
					{ kind: "end" },
					{ workflow: "drafting", maxAttempts: 2 },
				),
				step("gather"),
				step("markFailed", { kind: "end" }, { reads: ["draft"] }),
			],
		});
		const { runner, drainWithRedelivery, run, ran } = createHarness(
			[batch, drafting],
			(context): JsonValueType => {
				if (context.step === "list") return ["a", "b"];
				if (
					context.step === "write" &&
					context.runId.startsWith("run/draft#1")
				)
					throw new Error("empty");
				if (context.step === "markFailed")
					return context.failures.map((failure) => failure.reason);
				return {};
			},
		);
		await runner.start({ runId: "run", input: {}, workflow: "batch" });
		await drainWithRedelivery(5);

		const finished = await run();
		expect(finished.status).toBe("succeeded");
		expect(ran.filter((key) => key === "markFailed")).toHaveLength(1);
		expect(finished.records["markFailed"]?.output).toEqual([
			"run run/draft#1~1 failed: empty",
		]);
	});

	it("leaves the failure to a fan that collects, when one is around it", async () => {
		const { runner, drain, run, ran } = createHarness(
			guardedWith({ sections: "collect" }),
			(context) => {
				if (context.key === "option#1#0") throw new Error("down");
				return sections(context) ?? context.key;
			},
		);
		await runner.start({ runId: "run", input: {} });
		await drain();
		expect(ran).not.toContain("markFailed");
		expect((await run()).status).toBe("succeeded");
	});

	it("does not catch a fan the error step itself leads to", async () => {
		const looping = defineWorkflow({
			name: "looping",
			version: "1",
			initialStep: "load",
			onError: "notify",
			steps: [
				step("load"),
				step("notify", fanTo("send", "sent")),
				step("send"),
				step("sent"),
			],
		});
		const { runner, drain, run, ran } = createHarness(looping, (context) => {
			if (context.step === "load") throw new Error("down");
			if (context.step === "notify") return ["a"];
			if (context.step === "send") throw new Error("no mail");
			return {};
		});
		await runner.start({ runId: "run", input: {} });
		await drain();
		expect(ran.filter((key) => key === "notify")).toHaveLength(1);
		expect((await run()).failure).toMatchObject({
			stepKey: "send#0",
			reason: "no mail",
		});
	});
});
