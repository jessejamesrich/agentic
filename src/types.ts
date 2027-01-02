/** @format */

/**
 * Every type this package exports.
 *
 * A workflow is the graph you declare. A run is one execution of it. A step is
 * one position in the workflow, and an attempt is one try at a step. A pass is
 * one time round a loop. A fan starts a branch for each item of a list, and a
 * record is what a finished step left behind.
 *
 * A step's `flow` says where it leads, so the graph can be read and checked
 * without running it. `end` finishes the run, or the branch when the step is
 * inside one. `next` runs one step. `choice` lists the steps this one may lead
 * to, and the handler picks with `context.choose`, taking the first listed
 * when it picks none. `fan` starts a branch at `branch` for each item of the
 * list the step returns, or of its key `over`, and runs `join` once every
 * branch has ended. With `inOrder` the branches run one at a time, each able
 * to read how the one before ended. `loop` goes back to `back` until it has
 * counted `maxPasses`, then leads to `exit`, and asks the queue to wait
 * `waitMs` before each pass after the first. A loop keeps every pass, for
 * steps that read the passes before them. With `keep: "latest"` a step on a
 * later pass replaces its own record, so a loop that waits on the outside
 * world, however long, keeps one record per step and a count of its runs.
 * `fail` ends the run as failed, or the branch when the step is inside one.
 *
 * A steer is asked before a step of a steerable run. `continue` runs the
 * step. `skip` records it as skipped and moves on, or ends the branch it
 * starts. `stop` ends a fan that runs in order, skipping every branch not yet
 * run and going to its join, and outside every fan it cancels the run. `goto`
 * moves a run outside every fan to another step, forwards or back. Every step
 * from there runs on a new pass, so what ran before stays readable and each
 * loop counts again.
 *
 * No type here names a queue, a database or a model. Everything that touches
 * the outside world is a function passed in through `RunnerOptionsType`, which
 * is why the package has no runtime dependencies.
 */

export type JsonValueType =
	| string
	| number
	| boolean
	| null
	| JsonValueType[]
	| { [key: string]: JsonValueType };

export type JsonObjectType = Record<string, JsonValueType>;

// `held` is a run waiting for `release`, with no job in flight. It is not a failure.
export type RunStatusType =
	| "running"
	| "held"
	| "succeeded"
	| "failed"
	| "cancelled";

// The statuses a run does not leave, except a recoverable `failed` through `resume`.
export const finishedStatuses: readonly RunStatusType[] = [
	"succeeded",
	"failed",
	"cancelled",
];

// Where a step leads. The header of this file says what each kind does.
export type FlowType =
	| { kind: "end" }
	| { kind: "next"; step: string }
	| { kind: "fail"; reason: string }
	| { kind: "choice"; steps: string[] }
	| {
			kind: "fan";
			branch: string;
			join: string;
			onFailure: FanFailureType;
			over?: string;
			inOrder?: boolean;
	  }
	| {
			kind: "loop";
			back: string;
			maxPasses: number;
			exit: string;
			waitMs?: number;
			keep?: "latest";
	  };

// `collect` records a `StepFailureType` as a failed branch's output and carries on. `failRun` passes the failure out, to the nearest fan around this one that collects, or else to the run, which fails.
export type FanFailureType = "failRun" | "collect";

// What is recorded as the output of a step that failed and did not fail the run.
export type StepFailureType = {
	failed: true;
	reason: string;
	error?: string;
	code?: string | number;
	output?: JsonValueType;
};

// In `tools`, `dataScopes` and `reads`, `*` allows any and absent allows none.
export type StepType = {
	name: string;
	flow: FlowType;
	description?: string;
	tools?: string[];
	dataScopes?: string[];
	reads?: string[];
	produces?: string[];
	maxAttempts?: number;
	retry?: RetryType;
	workflow?: string;
	onError?: string;
};

// `delayMs` precedes the second attempt and doubles before each one after, up to `maxDelayMs`.
export type RetryType = {
	delayMs: number;
	maxDelayMs?: number;
};

// A run started on one `version` is refused by a runner holding another.
export type WorkflowType = {
	name: string;
	steerable?: boolean;
	version: string;
	initialStep: string;
	steps: readonly StepType[];
	onError?: string;
};

// What a finished step left behind. A redelivered step with a record is not run again.
export type StepRecordType = {
	completedAt: string;
	sequence: number;
	attempt: number;
	output: JsonValueType;
	runs?: number;
	dispatched?: { stepKey: string; pass: string }[];
	decision?: JsonValueType;
	endsBranch?: true;
};

// `internal` is the engine's own counters, never handed to a step and not part of the API.
export type RunType = {
	id: string;
	workflowName: string;
	workflowVersion: string;
	status: RunStatusType;
	currentStep: string;
	input: JsonObjectType;
	records: Record<string, StepRecordType>;
	hold: HoldType | null;
	internal: JsonObjectType;
	revision: number;
	createdAt: string;
	updatedAt: string;
	deadlineAt: string | null;
	failure: FailureType | null;
	output: JsonValueType | null;
	parent: { runId: string; stepKey: string; pass: string } | null;
	messages: MessageType[];
};

// A message sent to a run. `id` is the sender's own, so a message sent twice is kept once.
export type MessageType = {
	id: string;
	index: number;
	body: JsonValueType;
	sentAt: string;
	readAt: { stepKey: string; pass: string } | null;
	answer: SteerAnswerType | null;
};

// What a steer decides about the step it was asked before. The header says what each does.
export type SteerAnswerType =
	| { action: "continue" }
	| { action: "skip"; reason?: string }
	| { action: "stop"; reason?: string }
	| { action: "goto"; step: string };

// What is recorded as the output of a step or branch a steer skipped.
export type StepSkippedType = { skipped: true; reason: string };

// What a steer is given: the messages nobody has read, and where the run stands.
export type SteerContextType = {
	runId: string;
	workflow: string;
	step: string;
	key: string;
	pass: string;
	attempt: number;
	input: JsonObjectType;
	messages: MessageType[];
	earlier: MessageType[];
	outputs: Record<string, JsonValueType>;
	branch: { index: number; item: JsonValueType; of: number } | null;
};

// The thing a person decides to release a held run, as the host names it: a plan and its id, say.
export type HoldSubjectType = { type: string; id: string };

// A step that finished and asked the run to wait before going further.
export type HoldType = {
	stepKey: string;
	pass: string;
	reason: string;
	chosen: string | null;
	subject?: HoldSubjectType;
};

// A passed deadline is `recoverable` through `resume`; a step out of attempts is not.
export type FailureType = {
	stepKey: string;
	reason: string;
	recoverable: boolean;
};

// `detail` carries `reason`, `chose`, `decision` or `answer`, whichever the event is about.
export type RunEventType = {
	runId: string;
	stepKey: string;
	attempt: number;
	at: string;
	type:
		| "runStarted"
		| "stepStarted"
		| "stepFinished"
		| "stepReplayed"
		| "stepRequeued"
		| "stepFailed"
		| "runHeld"
		| "runReleased"
		| "runSignalled"
		| "runSteered"
		| "runFinished"
		| "runFailed"
		| "runCancelled";
	detail?: JsonObjectType;
};

// One job for the queue. `pass` reads like `outer=1,inner=0`, and is `0` outside every loop.
export type DispatchType = {
	runId: string;
	stepKey: string;
	pass: string;
	delayMs?: number;
	replaces?: string;
	wake?: boolean;
};

// How one branch of a fan ended, as its join sees it.
export type BranchResultType = {
	index: number;
	item: JsonValueType;
	step: string;
	stepKey: string;
	output: JsonValueType;
	failed: boolean;
	skipped: boolean;
};

// A step's place in the fan it runs under.
export type BranchType = {
	index: number;
	item: JsonValueType;
	outputs: Record<string, JsonValueType>;
	outer: BranchType | null;
	previous: BranchResultType | null;
};

// A step that failed and did not fail the run, as a later step that reads it sees it.
export type FailureSeenType = {
	step: string;
	stepKey: string;
	reason: string;
	error?: string;
	code?: string | number;
};

// What a step's handler is given. `outputs` is keyed by record key, `latest` by step name.
export type StepContextType = {
	runId: string;
	workflow: string;
	step: string;
	key: string;
	pass: string;
	attempt: number;
	input: JsonObjectType;
	outputs: Record<string, JsonValueType>;
	latest: Record<string, JsonValueType>;
	decisions: Record<string, JsonValueType>;
	messages: JsonValueType[];
	failures: FailureSeenType[];
	branch: BranchType | null;
	branches: BranchResultType[] | null;
	loops: Record<string, { pass: number; maxPasses: number }>;
	assertToolAllowed: (tool: string) => void;
	assertDataScopeAllowed: (scope: string) => void;
	hold: (reason: string, subject?: HoldSubjectType) => void;
	choose: (stepName: string) => void;
	fail: (reason: string) => void;
};

// What a runner is given. Enqueueing the same dispatch twice must be harmless.
export type RunnerOptionsType = {
	loadRun: (runId: string) => Promise<RunType | null>;
	saveRun: (run: RunType, expectedRevision: number) => Promise<boolean>;
	createRun: (run: RunType) => Promise<void>;
	enqueue: (dispatch: DispatchType) => Promise<void>;
	runStep: (context: StepContextType) => Promise<JsonValueType>;
	steer?: (context: SteerContextType) => Promise<SteerAnswerType>;
	onEvent?: (event: RunEventType) => void;
	now?: () => Date;
	maxAttempts?: number;
	retry?: RetryType;
	maxWriteAttempts?: number;
};

// What `createRunner` returns: the calls a consumer makes on a run.
export type RunnerType = {
	start: (params: {
		runId: string;
		input: JsonObjectType;
		deadlineAt?: string | null;
		workflow?: string;
	}) => Promise<RunType>;
	execute: (dispatch: DispatchType) => Promise<void>;
	signal: (
		runId: string,
		message: { id: string; body: JsonValueType },
	) => Promise<boolean>;
	release: (runId: string, decision?: JsonValueType) => Promise<boolean>;
	resume: (
		runId: string,
		options?: { deadlineAt?: string | null },
	) => Promise<boolean>;
	cancel: (runId: string, reason: string) => Promise<void>;
	giveUp: (runId: string, reason: string) => Promise<number>;
	requeue: (runId: string) => Promise<number>;
	retryDelayMs: (
		stepKey: string,
		attempt: number,
		workflow?: string,
	) => number;
	retrySpanMs: (stepKey: string, workflow?: string) => number;
};

// A place runs are kept: the three functions the runner needs, and a list of what is held.
export type LedgerType = Pick<
	RunnerOptionsType,
	"loadRun" | "saveRun" | "createRun"
> & {
	listRuns: () => RunType[];
};

// Thrown by `defineWorkflow` for a graph the engine cannot walk.
export class WorkflowDefinitionError extends Error {
	override name = "WorkflowDefinitionError";
}

// Thrown when a step uses a tool or a data scope it did not declare, or returns an output missing a key it promised.
export class StepRefusedError extends Error {
	override name = "StepRefusedError";
}

// Thrown by a handler for a failure no retry would change. The step is out of attempts at once.
export class NoRetryError extends Error {
	override name = "NoRetryError";
}

// Thrown when a step's child run failed and the step has attempts left. Let it reach the queue, which delivers the step again.
export class ChildRunFailedError extends Error {
	override name = "ChildRunFailedError";
}

// Thrown when a write would not settle. Let it reach the queue, which redelivers.
export class RunWriteConflictError extends Error {
	override name = "RunWriteConflictError";
}

// Thrown by `signal` for a run whose workflow is not `steerable`.
export class MessageRefusedError extends Error {
	override name = "MessageRefusedError";
}

// Thrown by `start` for a run id that is already used.
export class RunExistsError extends Error {
	override name = "RunExistsError";
}
