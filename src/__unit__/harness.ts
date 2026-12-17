/** @format */

/**
 * What most tests here stand a workflow on: a ledger in memory, an array for
 * the queue, and a runner over both.
 *
 * `maxAttempts` is 1 unless a test passes another, so a step that throws fails
 * its run at once and `drain` never has to catch.
 */

import { createLedger, createRunner } from "../index";

import type {
	DispatchType,
	FlowType,
	JsonValueType,
	RunEventType,
	RunnerOptionsType,
	RunType,
	StepContextType,
	StepType,
	WorkflowType,
} from "../index";

export type HandlerType = (
	context: StepContextType,
) => Promise<JsonValueType> | JsonValueType;

/** A step that ends the run unless it is given another flow. */
export const step = (
	name: string,
	flow?: FlowType,
	more: Partial<StepType> = {},
): StepType => ({ name, flow: flow ?? { kind: "end" }, ...more });

export const createHarness = (
	workflow: WorkflowType | readonly WorkflowType[],
	runStep: HandlerType = () => ({}),
	options: Partial<RunnerOptionsType> = {},
) => {
	const ledger = createLedger();
	/** The jobs waiting for a worker, oldest first. */
	const queue: DispatchType[] = [];
	/** Every dispatch the runner enqueued, in order. Nothing is removed from it. */
	const enqueued: DispatchType[] = [];
	/** The step key of every call to the handler, in order. */
	const ran: string[] = [];
	/** The calls in `ran`, each with its pass, as `write#1@review=0`. */
	const ranOnPass: string[] = [];
	const events: RunEventType[] = [];

	const runner = createRunner(workflow, {
		...ledger,
		enqueue: async (dispatch) => {
			queue.push(dispatch);
			enqueued.push(dispatch);
		},
		runStep: async (context) => {
			ran.push(context.key);
			ranOnPass.push(`${context.key}@${context.pass}`);
			return runStep(context);
		},
		onEvent: (event) => events.push(event),
		maxAttempts: 1,
		...options,
	});

	/** Executes the waiting jobs in order, and the ones they enqueue, until none is left. */
	const drain = async (): Promise<void> => {
		for (let job = queue.shift(); job; job = queue.shift())
			await runner.execute(job);
	};

	/** Drains as a queue does: a job that throws is delivered again, up to `deliveries` times. */
	const drainWithRedelivery = async (deliveries: number): Promise<void> => {
		for (let job = queue.shift(); job; job = queue.shift())
			for (let delivery = 0; delivery < deliveries; delivery += 1) {
				try {
					await runner.execute(job);
					break;
				} catch {
					continue;
				}
			}
	};

	/** Removes the waiting job for a step key and returns it. */
	const take = (stepKey: string): DispatchType => {
		const at = queue.findIndex((one) => one.stepKey === stepKey);
		const [job] = at === -1 ? [] : queue.splice(at, 1);
		if (!job) throw new Error(`nothing queued for ${stepKey}`);
		return job;
	};

	/** Loads a run, and throws when the ledger has none by that id. */
	const run = async (runId = "run"): Promise<RunType> => {
		const found = await ledger.loadRun(runId);
		if (!found) throw new Error(`no run ${runId}`);
		return found;
	};

	return {
		ledger,
		queue,
		enqueued,
		ran,
		ranOnPass,
		events,
		runner,
		drain,
		drainWithRedelivery,
		take,
		run,
	};
};
