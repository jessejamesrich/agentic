/** @format */

/**
 * A step that names a `workflow` has its work done by a run of that workflow.
 * The handler returns the child run's input, the step waits, and the child's
 * output becomes the step's.
 */

import { describe, expect, it } from "vitest";

import { defineWorkflow } from "../index";

import { createHarness, step } from "./harness";

import type { HandlerType } from "./harness";
import type { JsonValueType, WorkflowType } from "../index";

const drafting = defineWorkflow({
	name: "drafting",
	version: "1",
	initialStep: "write",
	steps: [step("write", { kind: "next", step: "check" }), step("check")],
});

const publishing = defineWorkflow({
	name: "publishing",
	version: "1",
	initialStep: "pick",
	steps: [
		step("pick", { kind: "next", step: "draft" }, { produces: ["topic"] }),
		step(
			"draft",
			{ kind: "next", step: "publish" },
			{ workflow: "drafting", reads: ["pick"] },
		),
		step("publish", { kind: "end" }, { reads: ["draft"] }),
	],
});

const handler: HandlerType = (context): JsonValueType => {
	if (context.step === "pick") return { topic: "pricing" };
	if (context.step === "draft") return { topic: "pricing", words: 200 };
	if (context.step === "write")
		return { text: `about ${context.input["topic"]}` };
	if (context.step === "check")
		return { approved: true, words: context.input["words"] ?? null };
	if (context.step === "publish")
		return { published: context.outputs["draft"] ?? null };
	return {};
};

const both = (extra: WorkflowType[] = []) => [publishing, drafting, ...extra];

describe("a step done by another run", () => {
	it("starts a run of the named workflow with what its handler returned, and takes that run's output", async () => {
		const { runner, drain, run, ran } = createHarness(both(), handler);
		await runner.start({ runId: "run", input: {}, workflow: "publishing" });
		await drain();

		const parent = await run();
		const child = await run("run/draft");
		expect(parent.status).toBe("succeeded");
		expect(child.status).toBe("succeeded");
		expect(child.workflowName).toBe("drafting");
		expect(child.input).toEqual({ topic: "pricing", words: 200 });
		expect(child.parent).toEqual({
			runId: "run",
			stepKey: "draft",
			pass: "0",
		});
		expect(parent.records["draft"]?.output).toEqual({
			approved: true,
			words: 200,
		});
		expect(parent.records["publish"]?.output).toEqual({
			published: { approved: true, words: 200 },
		});
		expect(ran).toEqual(["pick", "draft", "write", "check", "publish"]);
	});

	it("runs its handler once, however many times the waiting step is delivered", async () => {
		const { runner, take, drain, run, ran } = createHarness(both(), handler);
		await runner.start({ runId: "run", input: {}, workflow: "publishing" });
		await runner.execute(take("pick"));
		const draft = take("draft");
		await runner.execute(draft);
		await runner.execute(draft);
		await runner.execute(draft);
		await drain();
		expect((await run()).status).toBe("succeeded");
		expect(ran.filter((key) => key === "draft")).toHaveLength(1);
		expect(ran.filter((key) => key === "write")).toHaveLength(1);
	});

	it("starts the child again from what it noted when the child was never created", async () => {
		let lose = true;
		const { ledger, runner, take, drain, run, queue } = createHarness(
			both(),
			handler,
		);
		const createRun = ledger.createRun;
		const failing = async (created: Parameters<typeof createRun>[0]) => {
			if (lose && created.id === "run/draft") {
				lose = false;
				throw new Error("the database dropped the connection");
			}
			return createRun(created);
		};
		const second = createHarness(both(), handler, {
			loadRun: ledger.loadRun,
			saveRun: ledger.saveRun,
			createRun: failing,
			enqueue: async (dispatch) => {
				queue.push(dispatch);
			},
		});
		await runner.start({ runId: "run", input: {}, workflow: "publishing" });
		await runner.execute(take("pick"));
		const draft = take("draft");
		await expect(second.runner.execute(draft)).rejects.toThrow(
			"dropped the connection",
		);
		expect(await ledger.loadRun("run/draft")).toBeNull();
		queue.push(draft);
		await drain();
		expect((await run()).status).toBe("succeeded");
		expect((await run("run/draft")).input).toEqual({
			topic: "pricing",
			words: 200,
		});
	});

	it("lets two deliveries of the waiting step race to start the child, and neither throws", async () => {
		const { ledger, runner, take, drain, run, ran } = createHarness(
			both(),
			handler,
		);
		const second = createHarness(both(), handler, {
			...ledger,
			createRun: async () => {
				throw new Error("the database dropped the connection");
			},
		});
		await runner.start({ runId: "run", input: {}, workflow: "publishing" });
		await runner.execute(take("pick"));
		const draft = take("draft");
		await expect(second.runner.execute(draft)).rejects.toThrow(
			"dropped the connection",
		);
		await Promise.all([runner.execute(draft), runner.execute(draft)]);
		await drain();
		expect((await run()).status).toBe("succeeded");
		expect(ran.filter((key) => key === "write")).toHaveLength(1);
	});

	it("fails with the child's reason when the child fails, and can lead to onError", async () => {
		const failing: HandlerType = (context) => {
			if (context.step === "check") throw new Error("the draft is empty");
			return handler(context);
		};
		const { runner, drain, run } = createHarness(both(), failing);
		await runner.start({ runId: "run", input: {}, workflow: "publishing" });
		await drain();
		const parent = await run();
		expect(parent.status).toBe("failed");
		expect(parent.failure?.reason).toBe(
			"run run/draft failed: the draft is empty",
		);

		const guarded = defineWorkflow({
			name: "guarded",
			version: "1",
			initialStep: "draft",
			steps: [
				step(
					"draft",
					{ kind: "next", step: "done" },
					{ workflow: "drafting", onError: "done" },
				),
				step("done"),
			],
		});
		const other = createHarness([guarded, drafting], failing);
		await other.runner.start({
			runId: "run",
			input: {},
			workflow: "guarded",
		});
		await other.drain();
		const after = await other.run();
		expect(after.status).toBe("succeeded");
		expect(after.records["draft"]?.output).toMatchObject({
			failed: true,
			reason: "run run/draft failed: the draft is empty",
		});
	});

	it("runs one child for each branch of a fan and joins on their outputs", async () => {
		const batch = defineWorkflow({
			name: "batch",
			version: "1",
			initialStep: "list",
			steps: [
				step("list", {
					kind: "fan",
					branch: "draft",
					join: "gather",
					onFailure: "failRun",
				}),
				step("draft", { kind: "end" }, { workflow: "drafting" }),
				step("gather"),
			],
		});
		let gathered: unknown = null;
		const { runner, drain, run } = createHarness(
			[batch, drafting],
			(context): JsonValueType => {
				if (context.step === "list") return ["a", "b", "c"];
				if (context.step === "draft")
					return { topic: context.branch?.item ?? null };
				if (context.step === "check")
					return { about: context.input["topic"] ?? null };
				if (context.step === "gather")
					gathered = (context.branches ?? []).map(
						(branch) => branch.output,
					);
				return {};
			},
		);
		await runner.start({ runId: "run", input: {}, workflow: "batch" });
		await drain();
		expect((await run()).status).toBe("succeeded");
		expect(gathered).toEqual([
			{ about: "a" },
			{ about: "b" },
			{ about: "c" },
		]);
		expect((await run("run/draft#1")).parent?.stepKey).toBe("draft#1");
	});

	it("cancels the child with the parent, and the parent stays cancelled when the child reports", async () => {
		const { runner, take, drain, run } = createHarness(both(), handler);
		await runner.start({ runId: "run", input: {}, workflow: "publishing" });
		await runner.execute(take("pick"));
		await runner.execute(take("draft"));
		await runner.cancel("run", "stopped by hand");
		await drain();
		expect((await run()).status).toBe("cancelled");
		expect((await run("run/draft")).status).toBe("cancelled");
	});

	it("wakes the waiting step again when a job of the finished child is redelivered after the first wake was lost", async () => {
		for (const failing of [false, true]) {
			const { runner, take, queue, drain, run } = createHarness(
				both(),
				(context) => {
					if (failing && context.step === "check")
						throw new Error("the draft is empty");
					return handler(context);
				},
			);
			await runner.start({
				runId: "run",
				input: {},
				workflow: "publishing",
			});
			await runner.execute(take("pick"));
			await runner.execute(take("draft"));
			await runner.execute(take("write"));
			const check = take("check");
			await runner.execute(check);
			take("draft");
			expect(queue).toHaveLength(0);
			await runner.execute(check);
			await drain();
			expect((await run()).status).toBe(failing ? "failed" : "succeeded");
		}
	});

	it("hands the child the parent's deadline", async () => {
		const { runner, take, run } = createHarness(both(), handler);
		await runner.start({
			runId: "run",
			input: {},
			workflow: "publishing",
			deadlineAt: "2999-01-01T00:00:00.000Z",
		});
		await runner.execute(take("pick"));
		await runner.execute(take("draft"));
		expect((await run("run/draft")).deadlineAt).toBe(
			"2999-01-01T00:00:00.000Z",
		);
	});
});

describe("a runner given several workflows", () => {
	it("refuses a step that names a workflow it was not given", () => {
		expect(() => createHarness([publishing])).toThrow(
			"publishing.draft -> drafting",
		);
	});

	it("needs start to name the workflow", async () => {
		const { runner } = createHarness(both());
		await expect(runner.start({ runId: "run", input: {} })).rejects.toThrow(
			"start has to name one",
		);
	});

	it("says a run's output is what its last step returned", async () => {
		const { runner, drain, run } = createHarness(drafting, () => ({ n: 1 }));
		await runner.start({ runId: "run", input: {} });
		await drain();
		expect((await run()).output).toEqual({ n: 1 });
	});
});
