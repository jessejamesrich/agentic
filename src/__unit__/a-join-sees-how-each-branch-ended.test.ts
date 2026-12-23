/** @format */

/**
 * A fan's join is handed how each branch ended, whichever step it ended at,
 * and a fan can take its list from a key of its step's output.
 */

import { describe, expect, it } from "vitest";

import { defineWorkflow } from "../index";

import { createHarness, step } from "./harness";

import type { BranchResultType, JsonValueType } from "../index";

const sending = defineWorkflow({
	name: "sending",
	version: "1",
	initialStep: "list",
	steps: [
		step("list", {
			kind: "fan",
			branch: "write",
			join: "gather",
			onFailure: "collect",
		}),
		step("write", { kind: "choice", steps: ["send", "skip"] }),
		step("send"),
		step("skip"),
		step("gather"),
	],
});

describe("a fan's join", () => {
	it("is handed each branch's item, where it ended and what it recorded", async () => {
		let seen: BranchResultType[] | null = null;
		const { runner, drain, run } = createHarness(sending, (context) => {
			if (context.step === "list") return ["a", "b", "c"];
			if (context.step === "write" && context.branch?.index === 1)
				context.choose("skip");
			if (context.step === "send" && context.branch?.index === 2)
				throw new Error("the address bounced");
			if (context.step === "gather") seen = context.branches;
			return { sent: context.branch?.item ?? null };
		});
		await runner.start({ runId: "run", input: {} });
		await drain();
		expect((await run()).status).toBe("succeeded");
		expect(seen).toEqual([
			{
				index: 0,
				item: "a",
				step: "send",
				stepKey: "send#0",
				output: { sent: "a" },
				failed: false,
				skipped: false,
			},
			{
				index: 1,
				item: "b",
				step: "skip",
				stepKey: "skip#1",
				output: { sent: "b" },
				failed: false,
				skipped: false,
			},
			{
				index: 2,
				item: "c",
				step: "send",
				stepKey: "send#2",
				output: {
					failed: true,
					reason: "the address bounced",
					error: "Error",
				},
				failed: true,
				skipped: false,
			},
		]);
	});

	it("is handed an empty list for a fan over nothing", async () => {
		let seen: BranchResultType[] | null = null;
		const { runner, drain } = createHarness(sending, (context) => {
			if (context.step === "list") return [];
			if (context.step === "gather") seen = context.branches;
			return {};
		});
		await runner.start({ runId: "run", input: {} });
		await drain();
		expect(seen).toEqual([]);
	});

	it("sees only the branches of its own pass when a loop runs the fan again", async () => {
		const seen: (string | undefined)[][] = [];
		const { runner, drain } = createHarness(
			defineWorkflow({
				name: "rounds",
				version: "1",
				initialStep: "list",
				steps: [
					step("list", {
						kind: "fan",
						branch: "write",
						join: "gather",
						onFailure: "failRun",
					}),
					step("write"),
					step("gather", { kind: "next", step: "again" }),
					step("again", {
						kind: "loop",
						back: "list",
						maxPasses: 2,
						exit: "done",
					}),
					step("done"),
				],
			}),
			(context) => {
				if (context.step === "list")
					return context.loops["again"]?.pass === 0 ? ["a", "b"] : ["c"];
				if (context.step === "gather")
					seen.push(
						(context.branches ?? []).map((branch) => String(branch.item)),
					);
				return {};
			},
		);
		await runner.start({ runId: "run", input: {} });
		await drain();
		expect(seen).toEqual([["a", "b"], ["c"]]);
	});
});

describe("a step that is not a join", () => {
	it("is handed no branches", async () => {
		const seen: unknown[] = [];
		const { runner, drain } = createHarness(sending, (context) => {
			if (context.step === "list") {
				seen.push(context.branches);
				return ["a"];
			}
			return {};
		});
		await runner.start({ runId: "run", input: {} });
		await drain();
		expect(seen).toEqual([null]);
	});
});

describe("a fan that names its list's key", () => {
	const summarised = defineWorkflow({
		name: "summarised",
		version: "1",
		initialStep: "plan",
		steps: [
			step(
				"plan",
				{
					kind: "fan",
					branch: "write",
					join: "gather",
					onFailure: "failRun",
					over: "sections",
				},
				{ produces: ["sections", "title"] },
			),
			step("write"),
			step("gather", { kind: "end" }, { reads: ["plan"] }),
		],
	});

	it("starts a branch per item of that key and keeps the rest of the output", async () => {
		const items: unknown[] = [];
		let title: unknown = null;
		const { runner, drain, run } = createHarness(
			summarised,
			(context): JsonValueType => {
				if (context.step === "plan")
					return { title: "Pricing", sections: ["intro", "faq"] };
				if (context.step === "write") items.push(context.branch?.item);
				if (context.step === "gather") {
					const plan = context.outputs["plan"];
					title =
						plan !== null &&
						typeof plan === "object" &&
						!Array.isArray(plan)
							? plan["title"]
							: null;
				}
				return {};
			},
		);
		await runner.start({ runId: "run", input: {} });
		await drain();
		expect((await run()).status).toBe("succeeded");
		expect(items).toEqual(["intro", "faq"]);
		expect(title).toBe("Pricing");
	});

	it("still refuses declared keys on a fan over its whole output", () => {
		expect(() =>
			defineWorkflow({
				name: "w",
				version: "1",
				initialStep: "plan",
				steps: [
					step(
						"plan",
						{
							kind: "fan",
							branch: "write",
							join: "gather",
							onFailure: "failRun",
						},
						{ produces: ["sections"] },
					),
					step("write"),
					step("gather"),
				],
			}),
		).toThrow("name the list's key in `over`");
	});
});
