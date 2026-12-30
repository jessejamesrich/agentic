/** @format */

/**
 * Runs a workflow: reads where a run stands, runs the step there, records the
 * result, and enqueues what follows.
 *
 * The runner owns no queue and no store. A consumer's worker calls `execute`
 * for each job, and every effect is a function passed in as an option.
 *
 * A step that already has a record for its pass is replayed and not run, so a
 * job the queue delivers twice does its work once. A step that throws below
 * its `maxAttempts` has the failure counted in the run and the error rethrown,
 * so the queue delivers it again. The run counts attempts itself, since a
 * queue's delivery count also rises for a worker that died and a write that
 * gave up, and neither is the step failing.
 *
 * A step that names a `workflow` is done by a child run. The step notes what
 * it asked for in its own run, starts the child, and returns. When the child
 * is over it enqueues the waiting step again, which reads the child and takes
 * its output. So a child's ending is a redelivery of the step that waits on it,
 * and a lost one is recovered by `requeue` like any other. A child that failed
 * is a failed attempt of the step: below its limit the step throws, and the
 * queue's next delivery runs its handler again and starts another child.
 */

import { createCommit } from "./commit.js";
import {
	branchOf,
	branchResults,
	failuresSeen,
	latestOutputs,
	messagesRead,
	missingKeys,
	toPlainJson,
	visibleRecords,
} from "./context.js";
import { createGraph } from "./graph.js";
import { assertDataScopeAllowed, assertToolAllowed } from "./guards.js";
import {
	childKey,
	childRecordKeyOf,
	childRunIdOf,
	countOf,
	failedChildrenKey,
	pathOf,
	recordKeyOf,
	stepNameOf,
	triesKey,
} from "./keys.js";
import { loopsAround } from "./passes.js";
import {
	currentDispatch,
	inEndedBranch,
	isReplacedPass,
	pendingDispatches,
} from "./pending.js";
import { retryDelayMs, retrySpanMs } from "./retry.js";
import {
	answerFault,
	isBoundary,
	signalled,
	steerContextOf,
	steered,
} from "./steering.js";
import {
	afterBranchEnd,
	afterBranchFailure,
	afterBranchFailureToError,
	afterBranchStep,
	afterChildAsked,
	afterChildFailed,
	afterFailedAttempt,
	afterStep,
	afterStepError,
	afterStepThatFails,
	afterStepThatHolds,
	cancelled,
	failed,
	parentWake,
	released,
	resumed,
} from "./transitions.js";
import {
	ChildRunFailedError,
	finishedStatuses,
	MessageRefusedError,
	NoRetryError,
	RunExistsError,
	StepRefusedError,
	WorkflowDefinitionError,
} from "./types.js";

import type { GraphType } from "./graph.js";
import type { FinishedStepType, WriteType } from "./transitions.js";
import type {
	DispatchType,
	HoldSubjectType,
	JsonObjectType,
	JsonValueType,
	RunEventType,
	RunnerOptionsType,
	RunnerType,
	RunType,
	SteerAnswerType,
	StepContextType,
	StepFailureType,
	StepType,
	WorkflowType,
} from "./types.js";

// What a handler did besides return: asked to hold, chose a step, or read what it had not declared.
type HandlerAsksType = {
	holdReason: string | null;
	holdSubject: HoldSubjectType | undefined;
	chosen: string | null;
	undeclaredRead: string | null;
	failReason: string | null;
};

// What is recorded for a step that failed without failing the run.
const failureOutput = (reason: string, error?: unknown): StepFailureType => {
	if (!(error instanceof Error)) return { failed: true, reason };
	const { code, status } = error as { code?: unknown; status?: unknown };
	const given = code ?? status;
	return {
		failed: true,
		reason,
		error: error.name,
		...(typeof given === "string" || typeof given === "number"
			? { code: given }
			: {}),
	};
};

const contextFor = (
	graph: GraphType,
	run: RunType,
	step: StepType,
	dispatch: DispatchType,
	attempt: number,
	asks: HandlerAsksType,
): StepContextType => {
	const path = pathOf(dispatch.stepKey);
	const fan = path.length > 0 ? graph.fanOf(step.name) : undefined;
	const onUndeclaredRead = (key: string): void => {
		asks.undeclaredRead = key;
	};
	return {
		runId: run.id,
		workflow: run.workflowName,
		step: step.name,
		key: dispatch.stepKey,
		pass: dispatch.pass,
		attempt,
		input: run.input,
		outputs: visibleRecords(
			graph,
			step,
			path,
			run,
			"output",
			onUndeclaredRead,
		),
		latest: latestOutputs(graph, step, path, run, onUndeclaredRead),
		decisions: visibleRecords(
			graph,
			step,
			path,
			run,
			"decision",
			onUndeclaredRead,
		),
		failures: failuresSeen(step, path, run),
		messages: messagesRead(run),
		branch: fan
			? branchOf(graph, step, fan, path, run, onUndeclaredRead)
			: null,
		branches: branchResults(graph, step, path, run),
		loops: loopsAround(graph, run, dispatch.stepKey),
		assertToolAllowed: (tool) => assertToolAllowed(step, tool),
		assertDataScopeAllowed: (scope) => assertDataScopeAllowed(step, scope),
		hold: (reason, subject) => {
			asks.holdReason = reason;
			asks.holdSubject = subject;
		},
		choose: (stepName) => {
			asks.chosen = stepName;
		},
		fail: (reason) => {
			asks.failReason = reason;
		},
	};
};

// A fault in the handler that no retry would change, or null.
const handlerFault = (
	step: StepType,
	stepKey: string,
	inBranch: boolean,
	asks: HandlerAsksType,
): string | null => {
	if (
		asks.chosen !== null &&
		(step.flow.kind !== "choice" || !step.flow.steps.includes(asks.chosen))
	)
		return `${stepKey} chose ${asks.chosen}, which its flow does not declare`;
	if (inBranch && asks.holdReason !== null)
		return `${stepKey} is in a fan's branch and cannot hold; hold in a step after the outermost fan has joined`;
	if (step.workflow !== undefined && asks.holdReason !== null)
		return `${stepKey} starts a run of ${step.workflow} and cannot hold; hold in the step after it`;
	if (asks.undeclaredRead !== null)
		return `${stepKey} read ${asks.undeclaredRead}, which it does not declare`;
	return null;
};

// The graphs a runner holds, by workflow name. Throws for a step that names a workflow it was not given.
const graphsOf = (
	workflows: readonly WorkflowType[],
): Map<string, GraphType> => {
	const graphs = new Map(
		workflows.map((workflow) => [workflow.name, createGraph(workflow)]),
	);
	const unknown = workflows.flatMap((workflow) =>
		workflow.steps
			.filter(
				(step) => step.workflow !== undefined && !graphs.has(step.workflow),
			)
			.map((step) => `${workflow.name}.${step.name} -> ${step.workflow}`),
	);
	if (unknown.length > 0)
		throw new WorkflowDefinitionError(
			`these steps start a run of a workflow the runner was not given: ${unknown.join(", ")}`,
		);
	return graphs;
};

const newRun = (
	workflow: WorkflowType,
	params: {
		runId: string;
		input: JsonObjectType;
		deadlineAt: string | null;
		parent: RunType["parent"];
	},
	at: string,
): RunType => ({
	id: params.runId,
	workflowName: workflow.name,
	workflowVersion: workflow.version,
	status: "running",
	currentStep: workflow.initialStep,
	input: params.input,
	records: {},
	hold: null,
	internal: {},
	revision: 0,
	createdAt: at,
	updatedAt: at,
	deadlineAt: params.deadlineAt,
	failure: null,
	output: null,
	parent: params.parent,
	messages: [],
});

// What a step asked a child run for, as it is kept in the parent run.
const askedOf = (
	marker: JsonValueType | undefined,
): { input: JsonObjectType; chosen: string | null } | null => {
	if (marker === null || typeof marker !== "object" || Array.isArray(marker))
		return null;
	const { input, chosen } = marker;
	return {
		input:
			input !== null && typeof input === "object" && !Array.isArray(input)
				? input
				: {},
		chosen: typeof chosen === "string" ? chosen : null,
	};
};

// How many times one delivery follows a steer before it runs the step and leaves newer messages to the next boundary.
const maxSteersPerDelivery = 8;

export const createRunner = (
	workflows: WorkflowType | readonly WorkflowType[],
	options: RunnerOptionsType,
): RunnerType => {
	const held = Array.isArray(workflows)
		? (workflows as readonly WorkflowType[])
		: [workflows as WorkflowType];
	const graphs = graphsOf(held);
	const unsteered = held.filter(
		(workflow) => workflow.steerable === true && options.steer === undefined,
	);
	if (unsteered.length > 0)
		throw new WorkflowDefinitionError(
			`these workflows are steerable and the runner was given no steer: ${unsteered.map((workflow) => workflow.name).join(", ")}`,
		);
	const now = (): string => (options.now?.() ?? new Date()).toISOString();
	const emit = (event: RunEventType): void => options.onEvent?.(event);
	const commit = createCommit(options, emit);
	const defaultMaxAttempts = options.maxAttempts ?? 3;

	const only = held.length === 1 ? graphs.get(held[0]?.name ?? "") : undefined;

	// The graph for a workflow name, or the only one the runner holds when none is named.
	const graphNamed = (name: string | undefined): GraphType | undefined =>
		name === undefined ? only : graphs.get(name);

	const stepNamed = (stepKey: string, workflow: string | undefined) =>
		(
			graphNamed(workflow) ??
			[...graphs.values()].find(
				(graph) => graph.stepNamed(stepNameOf(stepKey)) !== undefined,
			)
		)?.stepNamed(stepNameOf(stepKey));

	const enqueueAgain = async (
		dispatches: readonly DispatchType[],
		attempt: number,
		at: string,
	): Promise<void> => {
		for (const dispatch of dispatches) {
			emit({
				runId: dispatch.runId,
				stepKey: dispatch.stepKey,
				attempt,
				at,
				type: "stepRequeued",
			});
			await options.enqueue(dispatch);
		}
	};

	// What a recorded step should have been followed by, in case that enqueue was lost.
	const followingRecorded = (
		graph: GraphType,
		run: RunType,
		dispatch: DispatchType,
	): DispatchType[] => {
		if (run.status !== "running") return parentWake(run);
		const record = run.records[recordKeyOf(dispatch.stepKey, dispatch.pass)];
		const following =
			pathOf(dispatch.stepKey).length === 0
				? pendingDispatches(graph, run)
				: [
						...(record?.dispatched ?? []).map((target) => ({
							runId: run.id,
							...target,
						})),
						...currentDispatch(graph, run),
					];
		return following.filter(
			(next) =>
				next.stepKey !== dispatch.stepKey || next.pass !== dispatch.pass,
		);
	};

	// Creates a run unless it exists already, and enqueues its first step.
	const begin = async (
		graph: GraphType,
		params: Parameters<typeof newRun>[1],
		at: string,
	): Promise<RunType> => {
		const run = newRun(graph.workflow, params, at);
		try {
			await options.createRun(run);
		} catch (error) {
			const existing = params.parent ? await options.loadRun(run.id) : null;
			if (!existing) throw error;
			// Another delivery of the waiting step created this child first.
			await enqueueAgain(pendingDispatches(graph, existing), 0, at);
			return existing;
		}
		emit({
			runId: run.id,
			stepKey: run.currentStep,
			attempt: 0,
			at,
			type: "runStarted",
		});
		for (const dispatch of currentDispatch(graph, run))
			await options.enqueue(dispatch);
		return run;
	};

	const cancel = async (runId: string, reason: string): Promise<void> => {
		const at = now();
		await commit(runId, (run) => cancelled(run, reason, at));
		const run = await options.loadRun(runId);
		const internal = run?.internal ?? {};
		// A cancelled run takes the runs its steps started with it.
		for (const key of Object.keys(internal)) {
			const recordKey = childRecordKeyOf(key);
			if (recordKey !== null)
				await cancel(
					childRunIdOf(
						runId,
						recordKey,
						countOf(internal[failedChildrenKey(recordKey)]),
					),
					reason,
				);
		}
	};

	// Runs one dispatched step. A steer that answers is followed and the step is looked at again, at most `steersLeft` more times; `undelivered` gives the step up unrun.
	const executeStep = async (
		dispatch: DispatchType,
		steersLeft: number,
		undelivered?: string,
	): Promise<void> => {
		const { runId, stepKey, pass } = dispatch;
		const run = await options.loadRun(runId);
		if (!run) return;
		const at = now();
		const recordKey = recordKeyOf(stepKey, pass);
		const attempt = countOf(run.internal[triesKey(recordKey)]);
		const say = (
			type: RunEventType["type"],
			detail?: RunEventType["detail"],
		): void =>
			emit({
				runId,
				stepKey,
				attempt,
				at,
				type,
				...(detail ? { detail } : {}),
			});
		const fail = (reason: string, recoverable: boolean): Promise<boolean> =>
			commit(runId, (current) =>
				failed(current, { stepKey, reason, recoverable }, at),
			);

		const graph = graphs.get(run.workflowName);
		if (!graph || run.workflowVersion !== graph.workflow.version) {
			await fail(
				graph
					? `run belongs to ${run.workflowName}@${run.workflowVersion}, this runner holds ${graph.workflow.name}@${graph.workflow.version}`
					: `run belongs to ${run.workflowName}@${run.workflowVersion}, which this runner does not hold`,
				true,
			);
			return;
		}

		// A recorded step is a replay even when the run has since finished.
		if (run.records[recordKey]) {
			say("stepReplayed");
			await enqueueAgain(
				followingRecorded(graph, run, dispatch),
				attempt,
				at,
			);
			return;
		}
		if (finishedStatuses.includes(run.status)) {
			await enqueueAgain(parentWake(run), attempt, at);
			return;
		}
		// A pass a later one replaced has its work in the newer record, so this delivery has none left.
		if (isReplacedPass(graph, run, stepKey, pass)) {
			say("stepReplayed");
			return;
		}
		// A held run has nothing in flight, so this is the step that held, redelivered.
		if (run.status === "held") {
			say("stepReplayed");
			return;
		}
		if (run.deadlineAt && Date.parse(run.deadlineAt) < Date.parse(at)) {
			await fail("the deadline passed", true);
			return;
		}

		const step = graph.stepNamed(stepNameOf(stepKey));
		const path = pathOf(stepKey);
		if (!step || path.length !== graph.depthOf(step.name)) {
			await fail(
				`${graph.workflow.name}@${graph.workflow.version} cannot place the step ${stepKey}`,
				false,
			);
			return;
		}
		// A replaced pass's write is refused: a late second delivery would put the old pass back.
		const stepCommit = (
			buildWrite: (current: RunType) => WriteType | null,
			loaded?: RunType,
		): Promise<boolean> =>
			commit(
				runId,
				(current) =>
					isReplacedPass(graph, current, stepKey, pass)
						? null
						: buildWrite(current),
				loaded,
			);
		// A step in a branch that a failure has already ended does no work.
		if (inEndedBranch(graph, run, stepKey)) return;
		const fan = path.length > 0 ? graph.fanOf(step.name) : undefined;
		const catcher = graph.catchingFanOf(step.name);
		const branchErrorStep = catcher
			? undefined
			: graph.branchErrorStepOf(step.name);
		const maxAttempts = step.maxAttempts ?? defaultMaxAttempts;
		const asks: HandlerAsksType = {
			holdReason: null,
			holdSubject: undefined,
			chosen: null,
			undeclaredRead: null,
			failReason: null,
		};
		const replacesOn = graph.loopsKeepingLatest(step.name);
		const finish = (output: JsonValueType): FinishedStepType => ({
			step,
			stepKey,
			pass,
			attempt,
			output,
			chosen: asks.chosen,
			at,
			...(replacesOn.length > 0 ? { replacesOn } : {}),
		});

		// Settles a step that is out of attempts: its onError step, a collected failure, or a failed run.
		const settleFailure = async (
			reason: string,
			error?: unknown,
		): Promise<void> => {
			const failure = failureOutput(reason, error);
			const onError = graph.errorStepOf(step.name);
			if (onError !== undefined) {
				await stepCommit(
					(current) =>
						afterStepError(graph, current, finish(failure), onError),
					run,
				);
				return;
			}
			if (catcher) {
				await stepCommit(
					(current) =>
						afterBranchFailure(
							graph,
							current,
							catcher,
							finish(failure),
							failure,
						),
					run,
				);
				return;
			}
			if (branchErrorStep !== undefined) {
				await stepCommit(
					(current) =>
						afterBranchFailureToError(
							graph,
							current,
							finish(failure),
							failure,
							branchErrorStep,
						),
					run,
				);
				return;
			}
			await fail(reason, false);
		};

		// Records a step that did its work and moves the run on.
		const settleSuccess = async (output: JsonValueType): Promise<void> => {
			say(
				"stepFinished",
				asks.chosen === null ? undefined : { chose: asks.chosen },
			);
			const finished = finish(output);
			const { holdReason, holdSubject } = asks;
			const { flow } = step;
			// A step fails its run by its flow or by asking to; what it asked with wins.
			const failReason =
				asks.failReason ?? (flow.kind === "fail" ? flow.reason : null);
			await stepCommit((current) => {
				if (failReason !== null) {
					const failure: StepFailureType = {
						failed: true,
						reason: failReason,
						output,
					};
					if (catcher)
						return afterBranchFailure(
							graph,
							current,
							catcher,
							finished,
							failure,
						);
					if (branchErrorStep !== undefined)
						return afterBranchFailureToError(
							graph,
							current,
							finished,
							failure,
							branchErrorStep,
						);
					return afterStepThatFails(current, finished, failReason);
				}
				if (fan && flow.kind === "end")
					return afterBranchEnd(graph, current, fan, finished);
				if (fan) return afterBranchStep(graph, current, finished);
				if (holdReason !== null)
					return afterStepThatHolds(
						current,
						finished,
						holdReason,
						holdSubject,
					);
				return afterStep(graph, current, finished);
			}, run);
		};

		// A step whose child run was already asked for waits on that run and does no work of its own.
		const childGraph =
			step.workflow === undefined ? undefined : graphs.get(step.workflow);
		const asked = askedOf(run.internal[childKey(recordKey)]);
		const failedBefore = countOf(run.internal[failedChildrenKey(recordKey)]);

		// A step the queue can deliver no more fails as one out of attempts; one waiting on a live child gives up the child's steps.
		if (undelivered !== undefined) {
			const child =
				childGraph && asked
					? await options.loadRun(
							childRunIdOf(runId, recordKey, failedBefore),
						)
					: null;
			if (child && !finishedStatuses.includes(child.status)) {
				await giveUp(child.id, undelivered);
				return;
			}
			if (!child) {
				say("stepFailed", { reason: undelivered });
				await settleFailure(undelivered);
				return;
			}
		}
		const unread = run.messages.filter((message) => message.readAt === null);
		if (
			graph.workflow.steerable === true &&
			options.steer !== undefined &&
			asked === null &&
			steersLeft > 0 &&
			unread.length > 0 &&
			isBoundary(graph, step)
		) {
			let answer: SteerAnswerType;
			try {
				answer = await options.steer(
					steerContextOf(graph, run, { step, stepKey, pass, attempt }),
				);
			} catch (error) {
				const reason = `the steer failed before ${stepKey}: ${error instanceof Error ? error.message : String(error)}`;
				say("stepFailed", { reason });
				if (!(error instanceof NoRetryError) && attempt + 1 < maxAttempts) {
					await stepCommit(
						(current) => afterFailedAttempt(current, recordKey, at),
						run,
					);
					throw error;
				}
				await settleFailure(reason, error);
				return;
			}
			const fault = answerFault(graph, step, stepKey, answer);
			if (fault !== null) {
				await fail(fault, false);
				return;
			}
			const indices = unread.map((message) => message.index);
			const saved = await stepCommit(
				(current) =>
					steered(
						graph,
						current,
						{ step, stepKey, pass, attempt, indices },
						answer,
						at,
					),
				run,
			);
			// A step that still has its work to do is looked at again, as is one whose answer another delivery's write beat.
			if (answer.action === "continue" || !saved)
				await executeStep(dispatch, steersLeft - 1);
			return;
		}

		if (childGraph && asked) {
			const childId = childRunIdOf(runId, recordKey, failedBefore);
			const child = await options.loadRun(childId);
			if (!child) {
				await begin(
					childGraph,
					{
						runId: childId,
						input: asked.input,
						deadlineAt: run.deadlineAt,
						parent: { runId, stepKey, pass },
					},
					at,
				);
				return;
			}
			if (child.status === "succeeded") {
				asks.chosen = asked.chosen;
				await settleSuccess(child.output);
				return;
			}
			if (
				child.status === "cancelled" ||
				(child.status === "failed" && !child.failure?.recoverable)
			) {
				const reason = `run ${childId} ${child.status}: ${child.failure?.reason ?? "no reason given"}`;
				say("stepFailed", { reason });
				// A failed child is a failed attempt; a cancelled one was stopped on purpose and is not tried again.
				if (child.status === "failed" && attempt + 1 < maxAttempts) {
					const counted = await stepCommit(
						(current) =>
							afterChildFailed(current, recordKey, failedBefore, at),
						run,
					);
					if (counted) throw new ChildRunFailedError(reason);
					return;
				}
				await settleFailure(reason);
				return;
			}
			await enqueueAgain(pendingDispatches(childGraph, child), attempt, at);
			return;
		}

		say("stepStarted");
		let output: JsonValueType;
		try {
			output = toPlainJson(
				await options.runStep(
					contextFor(graph, run, step, dispatch, attempt, asks),
				),
			);
			const missing = childGraph ? [] : missingKeys(step, output);
			if (asks.undeclaredRead === null && missing.length > 0)
				throw new StepRefusedError(
					`${stepKey} produced no ${missing.join(", ")}`,
				);
		} catch (error) {
			if (asks.undeclaredRead !== null) {
				await fail(
					`${stepKey} read ${asks.undeclaredRead}, which it does not declare`,
					false,
				);
				return;
			}
			const reason = error instanceof Error ? error.message : String(error);
			say("stepFailed", { reason });

			// Below the limit: count the failure and rethrow so the queue redelivers.
			const outOfAttempts =
				error instanceof NoRetryError || attempt + 1 >= maxAttempts;
			if (!outOfAttempts) {
				await stepCommit(
					(current) => afterFailedAttempt(current, recordKey, at),
					run,
				);
				throw error;
			}
			await settleFailure(reason, error);
			return;
		}

		const fault = handlerFault(step, stepKey, fan !== undefined, asks);
		if (fault !== null) {
			await fail(fault, false);
			return;
		}

		if (!childGraph) {
			await settleSuccess(output);
			return;
		}

		// The handler's output is the child run's input. The run is noted before it is started, so a redelivery finds it.
		const input: JsonObjectType =
			output !== null && typeof output === "object" && !Array.isArray(output)
				? output
				: { value: output };
		const noted = await stepCommit(
			(current) =>
				afterChildAsked(
					current,
					recordKey,
					{ input, chosen: asks.chosen },
					at,
				),
			run,
		);
		if (!noted) return;
		const childId = childRunIdOf(runId, recordKey, failedBefore);
		if (await options.loadRun(childId)) return;
		await begin(
			childGraph,
			{
				runId: childId,
				input,
				deadlineAt: run.deadlineAt,
				parent: { runId, stepKey, pass },
			},
			at,
		);
	};

	// Gives up every step a run waits on, as the queue will deliver them no more, and answers how many.
	const giveUp = async (runId: string, reason: string): Promise<number> => {
		const run = await options.loadRun(runId);
		const graph = run ? graphs.get(run.workflowName) : undefined;
		if (!run || !graph) return 0;
		const waitingOn = pendingDispatches(graph, run);
		for (const dispatch of waitingOn) await executeStep(dispatch, 0, reason);
		return waitingOn.length;
	};

	return {
		start: async ({ runId, input, deadlineAt, workflow }) => {
			const graph = graphNamed(workflow);
			if (!graph)
				throw new WorkflowDefinitionError(
					workflow === undefined
						? "this runner holds more than one workflow, so start has to name one"
						: `this runner holds no workflow named ${workflow}`,
				);
			const existing = await options.loadRun(runId);
			if (existing)
				throw new RunExistsError(
					`run ${runId} already exists at step ${existing.currentStep}`,
				);
			return begin(
				graph,
				{ runId, input, deadlineAt: deadlineAt ?? null, parent: null },
				now(),
			);
		},

		execute: (dispatch) => executeStep(dispatch, maxSteersPerDelivery),

		signal: async (runId, { id, body }) => {
			const run = await options.loadRun(runId);
			const graph = run ? graphs.get(run.workflowName) : undefined;
			if (!run || !graph) return false;
			if (graph.workflow.steerable !== true)
				throw new MessageRefusedError(
					`${run.workflowName} is not steerable, so run ${runId} takes no messages`,
				);
			const at = now();
			const kept = await commit(runId, (current) =>
				signalled(current, id, toPlainJson(body), at),
			);
			if (kept) return true;
			const after = await options.loadRun(runId);
			return after?.messages.some((message) => message.id === id) ?? false;
		},

		release: async (runId, decision) => {
			const run = await options.loadRun(runId);
			const graph = run ? graphs.get(run.workflowName) : undefined;
			if (!graph) return false;
			const at = now();
			return commit(runId, (current) =>
				released(graph, current, decision ?? null, at),
			);
		},

		resume: async (runId, resumeOptions) => {
			const run = await options.loadRun(runId);
			const graph = run ? graphs.get(run.workflowName) : undefined;
			if (!graph) return false;
			const at = now();
			return commit(runId, (current) =>
				resumed(graph, current, resumeOptions?.deadlineAt, at),
			);
		},

		cancel,

		giveUp,

		requeue: async (runId) => {
			const run = await options.loadRun(runId);
			const graph = run ? graphs.get(run.workflowName) : undefined;
			if (!run || !graph) return 0;
			const waitingOn = pendingDispatches(graph, run);
			await enqueueAgain(waitingOn, 0, now());
			return waitingOn.length;
		},

		retryDelayMs: (stepKey, attempt, workflow) => {
			const retry = stepNamed(stepKey, workflow)?.retry ?? options.retry;
			return retry ? retryDelayMs(retry, attempt) : 0;
		},

		retrySpanMs: (stepKey, workflow) => {
			const step = stepNamed(stepKey, workflow);
			const retry = step?.retry ?? options.retry;
			return retry
				? retrySpanMs(retry, step?.maxAttempts ?? defaultMaxAttempts)
				: 0;
		},
	};
};
