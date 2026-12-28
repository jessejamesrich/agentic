/** @format */

/**
 * A LOOP THAT KEEPS ONLY ITS LATEST PASS. A loop that waits on something
 * outside the run, a DNS record or a certificate, can go round thousands of
 * times. Kept pass by pass, every round added records the run rewrote on each
 * save, and a domain left a year came to about 100,000 of them. With
 * `keep: "latest"` a step on a later pass replaces its own record from the pass
 * before, so the run holds one record per step and a count of its passes.
 *
 * What still has to hold: a job delivered twice does its work once, a lost job
 * is found again, `latest` reads the previous pass before a step reruns, and a
 * loop that keeps every pass is untouched.
 */

import { describe, expect, it } from "vitest";

import { defineWorkflow, progressOf } from "../index";
import type { JsonValueType } from "../index";

import { createHarness, step } from "./harness";
import type { HandlerType } from "./harness";

const waiting = (keep?: "latest", maxPasses = 50) =>
	defineWorkflow({
		name: "waiting",
		version: "1",
		initialStep: "start",
		steps: [
			step("start", { kind: "next", step: "check" }),
			step("check", { kind: "choice", steps: ["wait", "ready"] }),
			step("wait", {
				kind: "loop",
				back: "check",
				maxPasses,
				exit: "gaveUp",
				...(keep ? { keep } : {}),
			}),
			step("ready"),
			step("gaveUp", { kind: "fail", reason: "never ready" }),
		],
	});

// Ready on the given pass of the wait.
const readyOn =
	(pass: number): HandlerType =>
	(context): JsonValueType => {
		if (context.step !== "check") return {};
		const at = context.loops["wait"]?.pass ?? 0;
		if (at >= pass) context.choose("ready");
		return { at };
	};

describe("a loop that keeps only its latest pass", () => {
	it("holds one record per step however many times it goes round", async () => {
		const workflow = waiting("latest");
		const { runner, drain, run } = createHarness(workflow, readyOn(40));
		await runner.start({ runId: "run", input: {} });
		await drain();

		const after = await run();
		expect(after.status).toBe("succeeded");
		expect(Object.keys(after.records).sort()).toEqual([
			"check@wait=40",
			"ready",
			"start",
			"wait@wait=39",
		]);
		expect(after.records["check@wait=40"]?.runs).toBe(41);
		expect(after.records["check@wait=40"]?.output).toEqual({ at: 40 });
		expect(after.records["wait@wait=39"]?.runs).toBe(40);
		expect(after.records["start"]?.runs).toBeUndefined();
	});

	it("keeps every pass apart when the loop does not say otherwise", async () => {
		const { runner, drain, run } = createHarness(waiting(), readyOn(3));
		await runner.start({ runId: "run", input: {} });
		await drain();

		const keys = Object.keys((await run()).records);
		expect(keys.filter((key) => key.startsWith("check@"))).toHaveLength(4);
		expect(keys.filter((key) => key.startsWith("wait@"))).toHaveLength(3);
	});

	it("names the pass each job replaces, so a queue can take up that job again", async () => {
		const { runner, drain, enqueued } = createHarness(
			waiting("latest"),
			readyOn(2),
		);
		await runner.start({ runId: "run", input: {} });
		await drain();

		expect(
			enqueued.map((job) => [job.stepKey, job.pass, job.replaces]),
		).toEqual([
			["start", "0", undefined],
			["check", "wait=0", undefined],
			["wait", "wait=0", undefined],
			["check", "wait=1", "wait=0"],
			["wait", "wait=1", "wait=0"],
			["check", "wait=2", "wait=1"],
			["ready", "0", undefined],
		]);
	});

	it("does a job delivered again for a replaced pass no work", async () => {
		const { runner, drain, take, run, ran } = createHarness(
			waiting("latest"),
			readyOn(99),
		);
		await runner.start({ runId: "run", input: {} });
		await runner.execute(take("start"));
		const first = take("check");
		await runner.execute(first);
		await runner.execute(take("wait"));
		await runner.execute(take("check"));
		await runner.execute(take("wait"));
		await runner.execute(take("check"));
		const before = await run();
		const ranBefore = ran.length;

		// The first pass's check, delivered again after two later passes replaced it.
		await runner.execute(first);

		expect(ran).toHaveLength(ranBefore);
		expect((await run()).records).toEqual(before.records);
		await drain();
	});

	it("hands a step the previous pass through latest before it runs again", async () => {
		const seen: unknown[] = [];
		const workflow = defineWorkflow({
			name: "carry",
			version: "1",
			initialStep: "check",
			steps: [
				step(
					"check",
					{ kind: "choice", steps: ["wait", "done"] },
					{
						reads: ["check"],
					},
				),
				step("wait", {
					kind: "loop",
					back: "check",
					maxPasses: 5,
					exit: "done",
					keep: "latest",
				}),
				step("done"),
			],
		});
		const { runner, drain } = createHarness(
			workflow,
			(context): JsonValueType => {
				if (context.step !== "check") return {};
				seen.push(context.latest["check"] ?? null);
				const count =
					((context.latest["check"] as { count?: number })?.count ?? 0) +
					1;
				if (count >= 3) context.choose("done");
				return { count };
			},
		);
		await runner.start({ runId: "run", input: {} });
		await drain();

		expect(seen).toEqual([null, { count: 1 }, { count: 2 }]);
	});

	it("shows the same progress on every pass, rather than counting each one", async () => {
		const workflow = waiting("latest");
		const { runner, take, run } = createHarness(workflow, readyOn(99));
		await runner.start({ runId: "run", input: {} });
		await runner.execute(take("start"));
		const counts: string[] = [];
		for (let pass = 0; pass < 5; pass += 1) {
			await runner.execute(take("check"));
			await runner.execute(take("wait"));
			const progress = progressOf(workflow, await run());
			counts.push(`${progress.done} of ${progress.expected}`);
		}
		expect(new Set(counts.slice(1)).size).toBe(1);
	});

	it("replaces passes of an inner loop that keeps the latest, and keeps an outer one's apart", async () => {
		const workflow = defineWorkflow({
			name: "nested",
			version: "1",
			initialStep: "begin",
			steps: [
				step("begin", { kind: "next", step: "poll" }),
				step("poll", { kind: "choice", steps: ["again", "round"] }),
				step("again", {
					kind: "loop",
					back: "poll",
					maxPasses: 10,
					exit: "round",
					keep: "latest",
				}),
				step("round", {
					kind: "loop",
					back: "begin",
					maxPasses: 3,
					exit: "done",
				}),
				step("done"),
			],
		});
		const { runner, drain, run } = createHarness(workflow, (context) => {
			if (
				context.step === "poll" &&
				(context.loops["again"]?.pass ?? 0) >= 2
			)
				context.choose("round");
			return {};
		});
		await runner.start({ runId: "run", input: {} });
		await drain();

		const polls = Object.keys((await run()).records).filter((key) =>
			key.startsWith("poll@"),
		);
		expect(polls.sort()).toEqual([
			"poll@again=2,round=0",
			"poll@again=2,round=1",
			"poll@again=2,round=2",
		]);
	});

	it("finds a lost job again on the pass the loop has reached, inside a fan", async () => {
		const workflow = defineWorkflow({
			name: "fanned",
			version: "1",
			initialStep: "plan",
			steps: [
				step("plan", {
					kind: "fan",
					branch: "check",
					join: "joined",
					onFailure: "failRun",
				}),
				step("check", { kind: "choice", steps: ["wait", "settled"] }),
				step("wait", {
					kind: "loop",
					back: "check",
					maxPasses: 10,
					exit: "settled",
					keep: "latest",
				}),
				step("settled"),
				step("joined"),
			],
		});
		const { runner, take, queue, drain, run } = createHarness(
			workflow,
			(context) => {
				if (context.step === "plan") return ["a"];
				if (
					context.step === "check" &&
					(context.loops["wait"]?.pass ?? 0) >= 4
				)
					context.choose("settled");
				return {};
			},
		);
		await runner.start({ runId: "run", input: {} });
		await runner.execute(take("plan"));
		for (let pass = 0; pass < 3; pass += 1) {
			await runner.execute(take("check#0"));
			await runner.execute(take("wait#0"));
		}
		// The job for the next check is lost.
		queue.length = 0;

		expect(await runner.requeue("run")).toBe(1);
		expect(queue.map((job) => [job.stepKey, job.pass])).toEqual([
			["check#0", "wait=3"],
		]);
		await drain();
		expect((await run()).status).toBe("succeeded");
	});

	it("refuses a keep it does not know", () => {
		expect(() =>
			defineWorkflow({
				name: "w",
				version: "1",
				initialStep: "a",
				steps: [
					step("a", {
						kind: "loop",
						back: "a",
						maxPasses: 2,
						exit: "b",
						keep: "every" as "latest",
					}),
					step("b"),
				],
			}),
		).toThrow(/keeps "every"/);
	});
});
