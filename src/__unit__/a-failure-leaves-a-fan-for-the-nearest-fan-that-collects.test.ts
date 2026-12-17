/** @format */

/**
 * A branch that fails under a fan whose `onFailure` is `failRun` passes the
 * failure out of that fan. The nearest fan around it that collects ends its
 * own branch as failed, and with none the run fails.
 */

import { describe, expect, it } from "vitest";

import { defineWorkflow, progressOf } from "../index";

import { createHarness, step } from "./harness";

import type { HandlerType } from "./harness";
import type { FanFailureType, FlowType, JsonValueType } from "../index";

const fanTo = (
	branch: string,
	join: string,
	onFailure: FanFailureType,
	inOrder = false,
): FlowType => ({
	kind: "fan",
	branch,
	join,
	onFailure,
	...(inOrder ? { inOrder } : {}),
});

/** For each section, write its options, then pick one. Sections collect; options fail their section. */
const sectionsWith = (
	sectionsFail: FanFailureType,
	optionsFail: FanFailureType,
	inOrder = false,
) =>
	defineWorkflow({
		name: "sections",
		version: "1",
		initialStep: "plan",
		steps: [
			step("plan", fanTo("brief", "gather", sectionsFail, inOrder)),
			step("brief", fanTo("option", "pick", optionsFail)),
			step("option", { kind: "next", step: "polish" }),
			step("polish"),
			step("pick", { kind: "end" }, { reads: ["polish"] }),
			step("gather", { kind: "end" }, { reads: ["pick"] }),
		],
	});

/** Three sections of two options each, where the second section's first option throws. */
const handler: HandlerType = (context): JsonValueType => {
	if (context.step === "plan") return ["hero", "pricing", "faq"];
	if (context.step === "brief") return ["a", "b"];
	if (context.key === "option#1#0") throw new Error("the model refused");
	if (context.step === "gather")
		return (context.branches ?? []).map((branch) =>
			branch.failed ? `failed at ${branch.stepKey}` : branch.output,
		);
	return context.key;
};

describe("a failure inside a fan inside a fan that collects", () => {
	it("ends the outer branch as failed, and the other branches carry on to the join", async () => {
		const { runner, drain, run, ran } = createHarness(
			sectionsWith("collect", "failRun"),
			handler,
		);
		await runner.start({ runId: "run", input: {} });
		await drain();

		const finished = await run();
		expect(finished.status).toBe("succeeded");
		expect(finished.records["gather"]?.output).toEqual([
			"pick#0",
			"failed at pick#1",
			"pick#2",
		]);
		expect(finished.records["pick#1"]?.output).toEqual({
			failed: true,
			reason: "option#1#0 failed: the model refused",
			error: "Error",
		});
		expect(ran).not.toContain("pick#1");
	});

	it("does no more work in the failed branch, however the queue delivers it", async () => {
		const { runner, take, queue, drain, run, ran } = createHarness(
			sectionsWith("collect", "failRun"),
			handler,
		);
		await runner.start({ runId: "run", input: {} });
		await runner.execute(take("plan"));
		await runner.execute(take("brief#1"));
		const sibling = take("option#1#1");
		await runner.execute(take("option#1#0"));
		await runner.execute(sibling);
		await runner.execute(sibling);
		await drain();

		expect((await run()).status).toBe("succeeded");
		expect(ran.filter((key) => key.startsWith("option#1#"))).toEqual([
			"option#1#0",
		]);
		expect(ran.filter((key) => key.startsWith("polish#1#"))).toEqual([]);
		expect(queue).toHaveLength(0);
	});

	it("leaves the failed branch out of what the run waits on", async () => {
		const workflow = sectionsWith("collect", "failRun");
		const { runner, take, run } = createHarness(workflow, handler);
		await runner.start({ runId: "run", input: {} });
		await runner.execute(take("plan"));
		await runner.execute(take("brief#1"));
		await runner.execute(take("option#1#0"));

		expect(progressOf(workflow, await run()).waitingOn).toEqual([
			"brief#0",
			"brief#2",
		]);
		expect(await runner.requeue("run")).toBe(2);
	});

	it("passes through every fan that fails its run until one collects", async () => {
		const deep = defineWorkflow({
			name: "deep",
			version: "1",
			initialStep: "pages",
			steps: [
				step("pages", fanTo("sections", "site", "collect")),
				step("sections", fanTo("lines", "page", "failRun")),
				step("lines", fanTo("write", "section", "failRun")),
				step("write"),
				step("section", { kind: "end" }, { reads: ["write"] }),
				step("page", { kind: "end" }, { reads: ["section"] }),
				step("site", { kind: "end" }, { reads: ["page"] }),
			],
		});
		const { runner, drain, run, ran } = createHarness(deep, (context) => {
			if (context.step === "pages") return ["home", "about"];
			if (context.step === "sections" || context.step === "lines")
				return ["one", "two"];
			if (context.key === "write#1#0#1") context.fail("off brand");
			if (context.step === "site")
				return (context.branches ?? []).map((branch) => branch.failed);
			return context.key;
		});
		await runner.start({ runId: "run", input: {} });
		await drain();

		const finished = await run();
		expect(finished.status).toBe("succeeded");
		expect(finished.records["site"]?.output).toEqual([false, true]);
		expect(finished.records["page#1"]?.output).toMatchObject({
			failed: true,
			reason: "write#1#0#1 failed: off brand",
		});
		expect(ran).not.toContain("page#1");
		expect(ran).toContain("page#0");
	});

	it("moves an ordered fan on to its next branch", async () => {
		const { runner, drain, run } = createHarness(
			sectionsWith("collect", "failRun", true),
			handler,
		);
		await runner.start({ runId: "run", input: {} });
		await drain();
		const finished = await run();
		expect(finished.status).toBe("succeeded");
		expect(finished.records["gather"]?.output).toEqual([
			"pick#0",
			"failed at pick#1",
			"pick#2",
		]);
	});

	it("still fails the run when no fan around it collects", async () => {
		const { runner, drain, run } = createHarness(
			sectionsWith("failRun", "failRun"),
			handler,
		);
		await runner.start({ runId: "run", input: {} });
		await drain();
		const finished = await run();
		expect(finished.status).toBe("failed");
		expect(finished.failure).toMatchObject({
			stepKey: "option#1#0",
			reason: "the model refused",
		});
	});

	it("is caught by the inner fan first when the inner fan collects", async () => {
		const { runner, drain, run } = createHarness(
			sectionsWith("failRun", "collect"),
			(context) => {
				if (context.step === "pick")
					return (context.branches ?? []).map((branch) => branch.failed);
				return handler(context);
			},
		);
		await runner.start({ runId: "run", input: {} });
		await drain();
		const finished = await run();
		expect(finished.status).toBe("succeeded");
		expect(finished.records["pick#1"]?.output).toEqual([true, false]);
	});
});
