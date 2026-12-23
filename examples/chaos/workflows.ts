/** @format */

/**
 * The workflows the harness runs.
 *
 * Each one is built to put a different part of the engine under load: fans
 * inside fans, loops around fans, choices that leave a loop early, branches of
 * one step and of several, steps that hold, fans that run in order, steps
 * whose work is a run of another workflow, and a workflow error step that a
 * failure in a branch leads to. None of them does any work.
 * What a step returns is decided in `handler.ts` from the graph alone.
 */

import { defineWorkflow } from "../../src";

import type { FlowType, StepType, WorkflowType } from "../../src";

const step = (
	name: string,
	flow: FlowType,
	reads: string[] = [],
	more: Partial<StepType> = {},
): StepType => ({
	name,
	flow,
	reads,
	...more,
});

/** Three fans, one inside the next, around a loop a choice can leave. */
export const deep = defineWorkflow({
	name: "deep",
	version: "1",
	initialStep: "pages",
	steps: [
		step("pages", {
			kind: "fan",
			branch: "sections",
			join: "site",
			onFailure: "failRun",
		}),
		step("sections", {
			kind: "fan",
			branch: "lines",
			join: "page",
			onFailure: "failRun",
		}),
		step("lines", {
			kind: "fan",
			branch: "write",
			join: "section",
			onFailure: "collect",
		}),
		step("write", { kind: "choice", steps: ["polish", "kept"] }),
		step("polish", {
			kind: "loop",
			back: "write",
			maxPasses: 3,
			exit: "kept",
		}),
		step("kept", { kind: "end" }, ["write"]),
		step("section", { kind: "end" }, ["kept", "write", "polish"]),
		step("page", { kind: "end" }, ["section"]),
		step("site", { kind: "end" }, ["page"]),
	],
});

/** A loop around a fan whose branches choose between a fan of their own and a plain step. */
export const mixed = defineWorkflow({
	name: "mixed",
	version: "1",
	initialStep: "start",
	steps: [
		step("start", {
			kind: "fan",
			branch: "open",
			join: "review",
			onFailure: "failRun",
		}),
		step("open", { kind: "choice", steps: ["spread", "skip"] }),
		step(
			"spread",
			{ kind: "fan", branch: "leaf", join: "collect", onFailure: "collect" },
			["open"],
		),
		step("leaf", { kind: "next", step: "leafDone" }),
		step("leafDone", { kind: "end" }, ["leaf"]),
		step(
			"collect",
			{ kind: "loop", back: "open", maxPasses: 2, exit: "closed" },
			["leafDone", "leaf"],
		),
		step("skip", { kind: "next", step: "closed" }),
		step("closed", { kind: "end" }, ["collect", "skip"]),
		step(
			"review",
			{ kind: "loop", back: "start", maxPasses: 2, exit: "finish" },
			["closed"],
		),
		step("finish", { kind: "end" }, ["review"]),
	],
});

/** A loop around a fan, around a loop around a fan, around a loop a choice can leave. */
export const rounds = defineWorkflow({
	name: "rounds",
	version: "1",
	initialStep: "begin",
	steps: [
		step("begin", {
			kind: "fan",
			branch: "group",
			join: "wrap",
			onFailure: "collect",
		}),
		step("group", {
			kind: "fan",
			branch: "attempt",
			join: "groupDone",
			onFailure: "collect",
		}),
		step("attempt", { kind: "choice", steps: ["judge", "tried"] }),
		step(
			"judge",
			{ kind: "loop", back: "attempt", maxPasses: 3, exit: "tried" },
			["attempt"],
		),
		step("tried", { kind: "end" }, ["attempt", "judge"]),
		step(
			"groupDone",
			{ kind: "loop", back: "group", maxPasses: 2, exit: "groupEnd" },
			["tried", "attempt"],
		),
		step("groupEnd", { kind: "end" }, ["groupDone", "tried"]),
		step("wrap", { kind: "next", step: "round" }, ["groupEnd"]),
		step(
			"round",
			{ kind: "loop", back: "begin", maxPasses: 2, exit: "fin" },
			["wrap"],
		),
		step("fin", { kind: "end" }, ["wrap", "round"]),
	],
});

/** Two fans that fail the run when a branch fails. */
export const strict = defineWorkflow({
	name: "strict",
	version: "1",
	initialStep: "top",
	steps: [
		step("top", {
			kind: "fan",
			branch: "mid",
			join: "out",
			onFailure: "failRun",
		}),
		step("mid", {
			kind: "fan",
			branch: "work",
			join: "midDone",
			onFailure: "failRun",
		}),
		step("work", { kind: "next", step: "workDone" }),
		step("workDone", { kind: "end" }, ["work"]),
		step("midDone", { kind: "end" }, ["workDone"]),
		step("out", { kind: "end" }, ["midDone"]),
	],
});

/** A loop around a fan of one-step branches. */
export const flat = defineWorkflow({
	name: "flat",
	version: "1",
	initialStep: "plan",
	steps: [
		step("plan", {
			kind: "fan",
			branch: "each",
			join: "gather",
			onFailure: "collect",
		}),
		step("each", { kind: "end" }),
		step("gather", { kind: "next", step: "again" }, ["each"]),
		step(
			"again",
			{ kind: "loop", back: "plan", maxPasses: 3, exit: "done" },
			["gather"],
		),
		step("done", { kind: "end" }, ["gather", "each"]),
	],
});

/** A fan of one-step branches with no loop around it. */
export const flatOnce = defineWorkflow({
	name: "flatOnce",
	version: "1",
	initialStep: "plan",
	steps: [
		step("plan", {
			kind: "fan",
			branch: "each",
			join: "gather",
			onFailure: "collect",
		}),
		step("each", { kind: "end" }),
		step("gather", { kind: "next", step: "done" }, ["each"]),
		step("done", { kind: "end" }, ["gather", "each"]),
	],
});

/** Steps that can hold: a plain step, a fan, a join that chooses, a loop and the last step. */
export const gated = defineWorkflow({
	name: "gated",
	version: "1",
	initialStep: "intake",
	steps: [
		step("intake", { kind: "next", step: "plan" }),
		step(
			"plan",
			{ kind: "fan", branch: "item", join: "review", onFailure: "collect" },
			["intake"],
		),
		step("item", { kind: "next", step: "itemDone" }),
		step("itemDone", { kind: "end" }, ["item"]),
		step("review", { kind: "choice", steps: ["ship", "revise"] }, [
			"itemDone",
		]),
		step(
			"revise",
			{ kind: "loop", back: "plan", maxPasses: 3, exit: "ship" },
			["review"],
		),
		step("ship", { kind: "end" }, ["review", "revise"]),
	],
});

/** One fan of two-step branches, for fans of more than a hundred. */
export const wide = defineWorkflow({
	name: "wide",
	version: "1",
	initialStep: "plan",
	steps: [
		step("plan", {
			kind: "fan",
			branch: "first",
			join: "gather",
			onFailure: "collect",
		}),
		step("first", { kind: "next", step: "second" }),
		step("second", { kind: "end" }, ["first"]),
		step("gather", { kind: "end" }, ["second"]),
	],
});

/** One fan of one-step branches, for fans of more than a hundred. */
export const wideFlat = defineWorkflow({
	name: "wideFlat",
	version: "1",
	initialStep: "plan",
	steps: [
		step("plan", {
			kind: "fan",
			branch: "each",
			join: "gather",
			onFailure: "collect",
		}),
		step("each", { kind: "end" }),
		step("gather", { kind: "end" }, ["each"]),
	],
});

/** A fan that collects around fans that fail their run, so a failure passes out to the outer branch. */
export const strictInsideCollect = defineWorkflow({
	name: "strictInsideCollect",
	version: "1",
	initialStep: "top",
	steps: [
		step("top", {
			kind: "fan",
			branch: "mid",
			join: "out",
			onFailure: "collect",
		}),
		step("mid", {
			kind: "fan",
			branch: "work",
			join: "midDone",
			onFailure: "failRun",
		}),
		step("work", { kind: "next", step: "workDone" }),
		step("workDone", { kind: "end" }, ["work"]),
		step("midDone", { kind: "end" }, ["workDone"]),
		step("out", { kind: "end" }, ["midDone"]),
	],
});

/** A loop around a fan that runs in order, whose branches each walk a fan in order that fails its branch. */
export const ordered = defineWorkflow({
	name: "ordered",
	version: "1",
	initialStep: "chapters",
	steps: [
		step("chapters", {
			kind: "fan",
			branch: "outline",
			join: "book",
			onFailure: "collect",
			inOrder: true,
		}),
		step("outline", {
			kind: "fan",
			branch: "scene",
			join: "chapter",
			onFailure: "failRun",
			inOrder: true,
		}),
		step("scene", { kind: "choice", steps: ["revise", "sceneDone"] }),
		step(
			"revise",
			{ kind: "loop", back: "scene", maxPasses: 2, exit: "sceneDone" },
			["scene"],
		),
		step("sceneDone", { kind: "end" }, ["scene", "revise"]),
		step("chapter", { kind: "end" }, ["sceneDone"]),
		step(
			"book",
			{ kind: "loop", back: "chapters", maxPasses: 2, exit: "fin" },
			["chapter"],
		),
		step("fin", { kind: "end" }, ["book", "chapter"]),
	],
});

/** `ordered` taking messages while it runs, steered before each chapter and each step outside its fans. */
export const steered = defineWorkflow({
	...ordered,
	name: "steered",
	steerable: true,
});

/** The run each batch is done by: a fan over its items, then a tally that can fail the run. */
export const batchWork = defineWorkflow({
	name: "batchWork",
	version: "1",
	initialStep: "items",
	steps: [
		step("items", {
			kind: "fan",
			branch: "item",
			join: "tally",
			onFailure: "collect",
		}),
		step("item", { kind: "end" }),
		step("tally", { kind: "end" }, ["item"]),
	],
});

/** A fan that fails its run around one in order whose branches are child runs, with a workflow error step that a failure at either depth leads to. */
export const guarded = defineWorkflow({
	name: "guarded",
	version: "1",
	initialStep: "regions",
	onError: "alert",
	steps: [
		step("regions", {
			kind: "fan",
			branch: "stores",
			join: "report",
			onFailure: "failRun",
		}),
		step("stores", {
			kind: "fan",
			branch: "restock",
			join: "region",
			onFailure: "failRun",
			inOrder: true,
		}),
		step("restock", { kind: "next", step: "count" }, [], {
			workflow: "batchWork",
		}),
		step("count", { kind: "end" }, ["restock"]),
		step("region", { kind: "end" }, ["count"]),
		step("report", { kind: "end" }, ["region"]),
		step("alert", { kind: "fail", reason: "a store could not be restocked" }),
	],
});

/** A fan whose branches are each a child run, then a child run outside the fan whose failure leads to onError. */
export const batched = defineWorkflow({
	name: "batched",
	version: "1",
	initialStep: "plan",
	steps: [
		step("plan", {
			kind: "fan",
			branch: "batch",
			join: "gather",
			onFailure: "collect",
		}),
		step("batch", { kind: "end" }, [], { workflow: "batchWork" }),
		step("gather", { kind: "next", step: "audit" }, ["batch"]),
		step("audit", { kind: "next", step: "done" }, ["gather"], {
			workflow: "batchWork",
			onError: "flag",
		}),
		step("flag", { kind: "next", step: "done" }, ["audit"]),
		step("done", { kind: "end" }, ["gather", "audit", "flag"]),
	],
});

/**
 * A workflow with every loop keeping only its latest pass. Under chaos a pass
 * replaced while one of its jobs is still out there is the case to break: the
 * late job must do nothing, and a lost one must be found on the pass reached.
 */
const keepingLatest = (workflow: WorkflowType): WorkflowType =>
	defineWorkflow({
		...workflow,
		name: `${workflow.name}-latest`,
		steps: workflow.steps.map((one) =>
			one.flow.kind === "loop"
				? { ...one, flow: { ...one.flow, keep: "latest" as const } }
				: one,
		),
	});

export const deepLatest = keepingLatest(deep);
export const mixedLatest = keepingLatest(mixed);
export const roundsLatest = keepingLatest(rounds);
