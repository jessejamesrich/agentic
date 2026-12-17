/** @format */

/**
 * A fan inside a fan's branch, and one inside that.
 *
 * A step key carries one index for each fan around the step. An inner fan
 * counts its own endings under its own key, so one section's options ending
 * starts that section's join and nobody else's.
 */

import { describe, expect, it } from "vitest";

import { defineWorkflow } from "../index";
import { createHarness, step } from "./harness";

import type {
	DispatchType,
	JsonValueType,
	StepContextType,
	StepType,
} from "../index";

const fanTo = (
	branch: string,
	join: string,
	onFailure: "failRun" | "collect" = "failRun",
): StepType["flow"] => ({ kind: "fan", branch, join, onFailure });

/** For each section, write some options at once, then pick one. */
const options = defineWorkflow({
	name: "options",
	version: "1",
	initialStep: "plan",
	steps: [
		step("plan", fanTo("brief", "gather")),
		step("brief", fanTo("option", "pick")),
		step("option"),
		step("pick", { kind: "end" }, { reads: ["option"] }),
		step("gather", { kind: "end" }, { reads: ["pick"] }),
	],
});

/** `hero` wants two options and `pricing` three. */
const optionStep = async (context: StepContextType): Promise<JsonValueType> => {
	if (context.step === "plan") return ["hero", "pricing"];
	if (context.step === "brief")
		return context.branch?.item === "hero" ? ["a", "b"] : ["a", "b", "c"];
	if (context.step === "option")
		return `${String(context.branch?.outer?.item)}-${String(context.branch?.item)}`;
	if (context.step === "pick")
		return Object.keys(context.outputs)
			.filter((key) => key.startsWith(`option#${context.branch?.index}#`))
			.sort()
			.map((key) => context.outputs[key] ?? null);
	return Object.keys(context.outputs).sort();
};

describe("a fan inside a branch", () => {
	it("gives each inner branch its own place and joins each inner fan on its own", async () => {
		const { ledger, runner, ran, drain } = createHarness(options, optionStep);
		await runner.start({ runId: "run", input: {} });
		await drain();
		const run = await ledger.loadRun("run");
		expect(run?.status).toBe("succeeded");
		expect(run?.records["pick#0"]?.output).toEqual(["hero-a", "hero-b"]);
		expect(run?.records["pick#1"]?.output).toEqual([
			"pricing-a",
			"pricing-b",
			"pricing-c",
		]);
		expect(ran.filter((one) => one.startsWith("pick"))).toHaveLength(2);
		expect(ran.filter((one) => one === "gather")).toHaveLength(1);
		expect(run?.records["gather"]?.output).toEqual(["pick#0", "pick#1"]);
	});

	it("does not start one section's join when another section's options end", async () => {
		const { ledger, runner, queue, ran } = createHarness(options, optionStep);
		await runner.start({ runId: "run", input: {} });
		// Everything under the first section, and none of the second's options.
		const skipped: DispatchType[] = [];
		for (let job = queue.shift(); job; job = queue.shift())
			if (job.stepKey.startsWith("option#1#")) skipped.push(job);
			else await runner.execute(job);
		expect(skipped).toHaveLength(3);
		expect(ran).toContain("pick#0");
		expect(ran).not.toContain("pick#1");
		expect(ran).not.toContain("gather");
		expect((await ledger.loadRun("run"))?.status).toBe("running");
	});

	it("hands an inner step its own item and the item of the branch around it", async () => {
		const seen: unknown[] = [];
		const { runner, drain } = createHarness(options, async (context) => {
			if (context.key === "option#1#2")
				seen.push(
					context.branch?.index,
					context.branch?.item,
					context.branch?.outer?.index,
					context.branch?.outer?.item,
					context.branch?.outer?.outer,
				);
			return optionStep(context);
		});
		await runner.start({ runId: "run", input: {} });
		await drain();
		expect(seen).toEqual([2, "c", 1, "pricing", null]);
	});

	it("runs the join of an inner fan over nothing", async () => {
		const { ledger, runner, ran, drain } = createHarness(
			options,
			async (context) => {
				if (context.step === "brief") return [];
				return optionStep(context);
			},
		);
		await runner.start({ runId: "run", input: {} });
		await drain();
		expect((await ledger.loadRun("run"))?.status).toBe("succeeded");
		expect(ran.filter((one) => one.startsWith("option"))).toHaveLength(0);
		expect(ran.filter((one) => one.startsWith("pick"))).toHaveLength(2);
	});
});

describe("a redelivery inside a nested fan", () => {
	it("starts the inner branches again when their dispatches were lost", async () => {
		const { ledger, runner, ran, queue, take, drain } = createHarness(
			options,
			optionStep,
		);
		await runner.start({ runId: "run", input: {} });
		await runner.execute(take("plan"));
		const brief = queue.find((one) => one.stepKey === "brief#0");
		if (brief) await runner.execute(brief);
		// The inner fan is recorded and every dispatch for its branches is lost.
		take("option#0#0");
		take("option#0#1");
		if (brief) await runner.execute(brief);
		await drain();
		expect(ran.filter((one) => one === "brief#0")).toHaveLength(1);
		expect((await ledger.loadRun("run"))?.status).toBe("succeeded");
	});

	it("starts an inner join again when the branch that ended last is redelivered", async () => {
		const { ledger, runner, ran, queue, drain } = createHarness(
			options,
			optionStep,
		);
		await runner.start({ runId: "run", input: {} });
		const kept: DispatchType[] = [];
		// Everything runs, each option's dispatch is remembered, and the dispatch
		// for the first section's join is dropped.
		for (let job = queue.shift(); job; job = queue.shift()) {
			if (job.stepKey === "pick#0") continue;
			if (job.stepKey.startsWith("option#0#")) kept.push(job);
			await runner.execute(job);
		}
		expect(ran).not.toContain("pick#0");
		expect((await ledger.loadRun("run"))?.status).toBe("running");
		// The queue redelivers the options, and the one that ended last
		// dispatches the join again.
		for (const one of kept) await runner.execute(one);
		await drain();
		expect(ran.filter((one) => one === "pick#0")).toHaveLength(1);
		expect(ran.filter((one) => one.startsWith("option#0#"))).toHaveLength(2);
		expect((await ledger.loadRun("run"))?.status).toBe("succeeded");
	});
});

describe("three fans deep, with a choice and a loop on the way", () => {
	const deep = defineWorkflow({
		name: "deep",
		version: "1",
		initialStep: "pages",
		steps: [
			step("pages", fanTo("sections", "site")),
			step("sections", fanTo("lines", "page")),
			step("lines", fanTo("write", "section")),
			step("write", { kind: "choice", steps: ["polish", "kept"] }),
			step("polish", {
				kind: "loop",
				back: "write",
				maxPasses: 2,
				exit: "kept",
			}),
			step("kept"),
			step("section", { kind: "end" }, { reads: ["kept"] }),
			step("page", { kind: "end" }, { reads: ["section"] }),
			step("site", { kind: "end" }, { reads: ["page"] }),
		],
	});

	it("counts every fan and every loop at its own place", async () => {
		const writes = new Map<string, number>();
		const { ledger, runner, ran, drain } = createHarness(
			deep,
			async (context) => {
				if (context.step === "pages") return ["home", "about"];
				if (context.step === "sections") return ["top", "bottom"];
				if (context.step === "lines") return ["one", "two"];
				if (context.step === "write") {
					writes.set(context.key, (writes.get(context.key) ?? 0) + 1);
					// Only the first line of the first section of the first page is
					// kept as first written.
					if (context.key === "write#0#0#0") context.choose("kept");
				}
				if (context.step === "kept")
					return [
						context.branch?.outer?.outer?.item,
						context.branch?.outer?.item,
						context.branch?.item,
					].join("/");
				if (["section", "page", "site"].includes(context.step))
					return Object.keys(context.outputs).length;
				return null;
			},
		);
		await runner.start({ runId: "run", input: {} });
		await drain();
		const run = await ledger.loadRun("run");
		expect(run?.status).toBe("succeeded");
		// 2 pages x 2 sections x 2 lines.
		expect(ran.filter((one) => one.startsWith("kept#"))).toHaveLength(8);
		expect(ran.filter((one) => one.startsWith("section#"))).toHaveLength(4);
		expect(ran.filter((one) => one.startsWith("page#"))).toHaveLength(2);
		expect(ran.filter((one) => one === "site")).toHaveLength(1);
		expect(run?.records["kept#1#0#1"]?.output).toBe("about/top/two");
		expect(writes.get("write#0#0#0")).toBe(1);
		expect(writes.get("write#1#1#1")).toBe(2);
		expect(run?.records["write#1#1#1@polish=1"]).toBeDefined();
		expect(run?.records["write#0#0#0@polish=1"]).toBeUndefined();
	});
});

describe("an inner branch that fails", () => {
	const collectingInside = defineWorkflow({
		name: "collecting-inside",
		version: "1",
		initialStep: "plan",
		steps: [
			step("plan", fanTo("brief", "gather")),
			step("brief", fanTo("option", "pick", "collect")),
			step("option"),
			step("pick", { kind: "end" }, { reads: ["option"] }),
			step("gather"),
		],
	});

	it("ends that branch and still joins its own fan, under collect", async () => {
		const { ledger, runner, ran, drain } = createHarness(
			collectingInside,
			async (context) => {
				if (context.step === "plan") return ["hero"];
				if (context.step === "brief") return ["a", "b"];
				if (context.key === "option#0#1") throw new Error("refused");
				if (context.step === "pick")
					return context.outputs["option#0#1"] ?? null;
				return null;
			},
		);
		await runner.start({ runId: "run", input: {} });
		await drain();
		const run = await ledger.loadRun("run");
		expect(run?.status).toBe("succeeded");
		expect(ran).toContain("pick#0");
		expect(run?.records["pick#0"]?.output).toMatchObject({
			failed: true,
			reason: "refused",
		});
	});
});

describe("a dispatch at the wrong depth", () => {
	it("fails the run rather than running a step with no place", async () => {
		const { ledger, runner } = createHarness(options, optionStep);
		await runner.start({ runId: "run", input: {} });
		await runner.execute({
			runId: "run",
			stepKey: "option#0",
			pass: "0",
		});
		const run = await ledger.loadRun("run");
		expect(run?.status).toBe("failed");
		expect(run?.failure?.reason).toContain("cannot place the step option#0");
	});
});
