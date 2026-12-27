/** @format */

/**
 * What a run holds about itself: an id nothing else may start on, a deadline
 * read as an instant, and the workflow version it started on.
 */

import { describe, expect, it } from "vitest";

import { createRunner, defineWorkflow, RunExistsError } from "../index";
import { createHarness, step } from "./harness";

describe("the run's own record", () => {
	const single = defineWorkflow({
		name: "single",
		version: "1",
		initialStep: "only",
		steps: [step("only")],
	});

	it("refuses a second start on the same id rather than resetting it", async () => {
		const { runner, drain } = createHarness(single, () => "done");
		await runner.start({ runId: "once-1", input: {} });
		await drain();

		await expect(
			runner.start({ runId: "once-1", input: {} }),
		).rejects.toThrow(RunExistsError);
	});

	it("says when a run finished rather than going quiet", async () => {
		const { runner, drain, events } = createHarness(single, () => "done");
		await runner.start({ runId: "quiet-1", input: {} });
		await drain();

		expect(events.map((one) => one.type)).toContain("runFinished");
	});

	it("reads a deadline carrying an offset as the instant it names", async () => {
		// 23:00 at -05:00 is 04:00Z the next day, three hours after the harness clock.
		const { runner, drain, ledger } = createHarness(single, () => "done", {
			now: () => new Date("2026-12-15T01:00:00.000Z"),
		});
		await runner.start({
			runId: "tz-1",
			input: {},
			deadlineAt: "2026-12-14T23:00:00-05:00",
		});
		await drain();

		expect((await ledger.loadRun("tz-1"))?.status).toBe("succeeded");
	});

	it("refuses a dispatch for a run started on another version of the workflow", async () => {
		const { runner, ledger } = createHarness(single, () => "done");
		await runner.start({ runId: "ver-1", input: {} });

		const nextVersion = createRunner(
			defineWorkflow({ ...single, version: "2" }),
			{ ...ledger, enqueue: async () => {}, runStep: async () => "done" },
		);
		await nextVersion.execute({
			runId: "ver-1",
			stepKey: "only",
			pass: "0",
		});

		const run = await ledger.loadRun("ver-1");
		expect(run?.status).toBe("failed");
		expect(run?.failure?.reason).toMatch(/this runner holds single@2/);
	});
});
