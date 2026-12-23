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
 * list the step returns and runs `join` once every branch has ended. `loop`
 * goes back to `back` until it has counted `maxPasses`, then leads to `exit`.
 * `fail` ends the run as failed, or the branch when the step is inside one.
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

/** `held` is a run waiting for `release`, with no job in flight. It is not a failure. */
export type RunStatusType =
	| "running"
	| "held"
	| "succeeded"
	| "failed"
	| "cancelled";

/** The statuses a run does not leave, except a recoverable `failed` through `resume`. */
export const finishedStatuses: readonly RunStatusType[] = [
	"succeeded",
	"failed",
	"cancelled",
];

/** Where a step leads. The header of this file says what each kind does. */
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
			/** The key of the step's output that holds the list. Absent, the output is the list. */
			over?: string;
			/** Runs the branches one after another, each able to read how the one before ended. */
			inOrder?: boolean;
	  }
	| {
			kind: "loop";
			back: string;
			maxPasses: number;
			exit: string;
			/** How long the queue should wait before each pass after the first. */
			waitMs?: number;
			/**
			 * Whether the run keeps every pass of the loop or only the latest.
			 * Absent, every pass is kept, for a loop whose steps read the passes
			 * before them, such as a conversation or a tally. `"latest"`: a step
			 * on a later pass replaces its own record from the pass before, so a
			 * loop that waits on something outside the run, however long, keeps
			 * one record per step and a count of how many times it ran.
			 */
			keep?: "latest";
	  };

/** `collect` records a `StepFailureType` as a failed branch's output and carries on. `failRun` passes the failure out, to the nearest fan around this one that collects, or else to the run, which fails. */
export type FanFailureType = "failRun" | "collect";

/** What is recorded as the output of a step that failed and did not fail the run. */
export type StepFailureType = {
	failed: true;
	reason: string;
	/** The name of the error the handler threw, such as `TypeError`. */
	error?: string;
	/** The thrown error's `code` or `status`, when it has one. */
	code?: string | number;
	/** What the step returned, for a step that did its work and then failed. */
	output?: JsonValueType;
};

export type StepType = {
	name: string;
	flow: FlowType;
	/** What this step is for. The engine does not read it. */
	description?: string;
	/** The tools this step may use. `*` allows any, and absent allows none. */
	tools?: string[];
	/** The data scopes this step may read. `*` allows any, and absent allows none. */
	dataScopes?: string[];
	/** The steps whose outputs this step is handed, by name. `*` is all of them, and absent is none. */
	reads?: string[];
	/** The keys this step's output must carry. An output missing one counts as a failed attempt. */
	produces?: string[];
	/** How many times this step may throw, or its child run fail, before the run fails. Defaults to the runner's `maxAttempts`. */
	maxAttempts?: number;
	/** The wait between this step's attempts. Defaults to the runner's `retry`. */
	retry?: RetryType;
	/** A workflow whose run does this step's work. The handler returns that run's input, and its output becomes this step's. */
	workflow?: string;
	/** The step to run when this one is out of attempts. The failure is recorded as this step's output, a `StepFailureType`. */
	onError?: string;
};

/** The wait between attempts. The engine computes it and the queue does the waiting. */
export type RetryType = {
	/** The wait before the second attempt, doubled before each one after. */
	delayMs: number;
	/** The longest any wait may be. Absent, the doubling never stops. */
	maxDelayMs?: number;
};

export type WorkflowType = {
	name: string;
	/** Takes messages while it runs, which the runner's `steer` reads before each step and between the branches of a fan that runs in order. */
	steerable?: boolean;
	/** A run started on one version is refused by a runner holding another. */
	version: string;
	initialStep: string;
	steps: readonly StepType[];
	/** The step to run when a step outside every fan is out of attempts and names no `onError` of its own. */
	onError?: string;
};

/** What a finished step left behind. A redelivered step with a record is not run again. */
export type StepRecordType = {
	completedAt: string;
	/** The run's revision when this was written. A later record of the same step has a higher one. */
	sequence: number;
	/** How many times the step had thrown before this attempt succeeded. */
	attempt: number;
	output: JsonValueType;
	/** How many passes this step has run, for a step in a loop that keeps only its latest pass. */
	runs?: number;
	/** The steps this one dispatched, kept so a redelivery can dispatch them again. */
	dispatched?: { stepKey: string; pass: string }[];
	/** What `release` was given, on the record of the step that held. */
	decision?: JsonValueType;
	/** Set on the record a branch ended with. */
	endsBranch?: true;
};

export type RunType = {
	id: string;
	workflowName: string;
	workflowVersion: string;
	status: RunStatusType;
	/** The step the run is on. While a fan is open it stays on the fan's `branch` step. */
	currentStep: string;
	input: JsonObjectType;
	/** Every finished step's record, by record key. */
	records: Record<string, StepRecordType>;
	/** What the run is waiting on a person for, and null when it is not held. */
	hold: HoldType | null;
	/** The engine's own counters. Not handed to a step, and not part of the API. */
	internal: JsonObjectType;
	/** Goes up by one on every save. `saveRun` refuses a write naming an older one. */
	revision: number;
	createdAt: string;
	updatedAt: string;
	/** After this time a step is refused and the run fails, recoverably. */
	deadlineAt: string | null;
	/** Why a failed or cancelled run stopped. */
	failure: FailureType | null;
	/** What the step that ended the run returned, and null until it has. */
	output: JsonValueType | null;
	/** The step of another run that started this one and waits for it, or null. */
	parent: { runId: string; stepKey: string; pass: string } | null;
	/** What was sent to the run with `signal`, oldest first, each saying where it was read. */
	messages: MessageType[];
};

/** Something sent to a running run, kept on the run until a steer reads it. */
export type MessageType = {
	/** The sender's own id for it, so a message sent again after a crash is kept once. */
	id: string;
	/** Its place among the run's messages, counted from 0. */
	index: number;
	body: JsonValueType;
	sentAt: string;
	/** The step it was read before, and null while nobody has read it. */
	readAt: { stepKey: string; pass: string } | null;
	/** What the steer answered when it read this message with the others beside it. */
	answer: SteerAnswerType | null;
};

/**
 * What a steer decides about the step it was asked before.
 *
 * `continue` runs it. `skip` records it as skipped and moves on, or ends the
 * branch it starts. `stop` ends a fan that runs in order, skipping every
 * branch not yet run and going to its join, and outside every fan it cancels
 * the run. `goto` moves a run outside every fan to the step named instead,
 * forwards or back. Every step from there is recorded on a new pass, so what
 * ran before stays recorded and readable, and each loop counts again.
 */
export type SteerAnswerType =
	| { action: "continue" }
	| { action: "skip"; reason?: string }
	| { action: "stop"; reason?: string }
	| { action: "goto"; step: string };

/** What is recorded as the output of a step or branch a steer skipped. */
export type StepSkippedType = { skipped: true; reason: string };

/** What a steer is given: the messages nobody has read, and where the run stands. */
export type SteerContextType = {
	runId: string;
	workflow: string;
	/** The step about to run. */
	step: string;
	key: string;
	pass: string;
	/** How many times the step has failed before, as a handler is told. */
	attempt: number;
	input: JsonObjectType;
	/** The messages not yet read, oldest first. */
	messages: MessageType[];
	/** The messages read before earlier steps, with what was answered. */
	earlier: MessageType[];
	/** Every finished step's output so far, by record key. */
	outputs: Record<string, JsonValueType>;
	/** For a branch of a fan that runs in order, which one is about to start. Otherwise null. */
	branch: { index: number; item: JsonValueType; of: number } | null;
};

/** The thing a person decides to release a held run, as the host names it: a plan and its id, say. */
export type HoldSubjectType = { type: string; id: string };

/** A step that finished and asked the run to wait before going further. */
export type HoldType = {
	stepKey: string;
	pass: string;
	reason: string;
	/** The step a `choice` picked before it held, kept for the release. */
	chosen: string | null;
	/** What the person decides, when the step named it. */
	subject?: HoldSubjectType;
};

export type FailureType = {
	stepKey: string;
	reason: string;
	/** Whether `resume` can restart the run. A passed deadline is recoverable; a step out of attempts is not. */
	recoverable: boolean;
};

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
	/** `reason` on a failure or a hold, `chose` on a choice, `decision` on a release, `answer` on a steer. */
	detail?: JsonObjectType;
};

/** One job for the queue: this step of this run, on this pass. */
export type DispatchType = {
	runId: string;
	/** The step's name, then `#` and an index for each fan it runs inside. */
	stepKey: string;
	/** Which time round each loop over the step, as `outer=1,inner=0`, or `0` outside every loop. */
	pass: string;
	/** How long the queue should hold the job before delivering it. Set for a loop that declares `waitMs`. */
	delayMs?: number;
	/** The pass of this step's record that the job will replace, in a loop that keeps only its latest pass. A queue can take up that pass's job again instead of adding one. */
	replaces?: string;
};

/** How one branch of a fan ended, as its join sees it. */
export type BranchResultType = {
	index: number;
	item: JsonValueType;
	/** The name of the step the branch ended at. */
	step: string;
	/** That step's key, with the branch's index. */
	stepKey: string;
	/** What that step recorded: its output, or a `StepFailureType`. */
	output: JsonValueType;
	failed: boolean;
	/** Whether a steer skipped the branch, which then did no work. */
	skipped: boolean;
};

/** A step's place in the fan it runs under. */
export type BranchType = {
	/** This branch's position in the fan's list. */
	index: number;
	/** This branch's item from the fan's list. */
	item: JsonValueType;
	/** What this branch's own earlier steps produced, by step name, for the steps declared in `reads`. */
	outputs: Record<string, JsonValueType>;
	/** The branch around this one, when the fan is itself inside a branch. */
	outer: BranchType | null;
	/** How the branch before this one ended, in a fan that runs `inOrder`. Otherwise null. */
	previous: BranchResultType | null;
};

/** A step that failed and did not fail the run, as a later step that reads it sees it. */
export type FailureSeenType = {
	step: string;
	stepKey: string;
	reason: string;
	error?: string;
	code?: string | number;
};

/** What a step's handler is given. */
export type StepContextType = {
	runId: string;
	/** The workflow the step's run follows, which tells apart the steps of child runs that share a name. */
	workflow: string;
	/** The step's declared name, the same in every branch. */
	step: string;
	/** The step's key: its name, then `#` and an index for each fan around it. */
	key: string;
	pass: string;
	/** How many times this step has thrown on this pass. The first try is 0. */
	attempt: number;
	/** What the run was started with. */
	input: JsonObjectType;
	/** The output of each step declared in `reads`, by record key, such as `write#2`. */
	outputs: Record<string, JsonValueType>;
	/** The newest output of each step declared in `reads`, by step name, across the passes of any loop. */
	latest: Record<string, JsonValueType>;
	/** What `release` was given for each step declared in `reads` that held, by record key. */
	decisions: Record<string, JsonValueType>;
	/** The body of every message the run has read so far, oldest first. */
	messages: JsonValueType[];
	/** The steps declared in `reads` that failed without failing the run, which is what an `onError` step reads. */
	failures: FailureSeenType[];
	/** The step's branch, and null for a step outside every fan. */
	branch: BranchType | null;
	/** For a fan's join, how each branch ended, in the order of the fan's list. Otherwise null. */
	branches: BranchResultType[] | null;
	/** Each loop this step is inside: the pass it is on, counted from 0, and the loop's `maxPasses`. */
	loops: Record<string, { pass: number; maxPasses: number }>;
	/** Throws `StepRefusedError` for a tool this step did not declare. */
	assertToolAllowed: (tool: string) => void;
	/** Throws `StepRefusedError` for a data scope this step did not declare. */
	assertDataScopeAllowed: (scope: string) => void;
	/** Records this step and stops the run there until `release`, naming what a person decides when there is one thing. */
	hold: (reason: string, subject?: HoldSubjectType) => void;
	/** Picks the step a `choice` leads to. Picking one the flow does not list fails the run. */
	choose: (stepName: string) => void;
	/** Ends the run as failed once this step is recorded, or its branch inside a fan. On a `fail` step it replaces the declared reason. */
	fail: (reason: string) => void;
};

/** What a runner is given: the ledger, the queue, the handler, and its settings. */
export type RunnerOptionsType = {
	/** Returns a copy of the stored run, or null. */
	loadRun: (runId: string) => Promise<RunType | null>;
	/** Saves the run at `expectedRevision + 1` and returns true, or returns false when the stored run is at another revision. */
	saveRun: (run: RunType, expectedRevision: number) => Promise<boolean>;
	/** Stores a new run, and throws when the id is already used. */
	createRun: (run: RunType) => Promise<void>;
	/** Puts one job on the queue. Enqueueing the same dispatch twice must be harmless. */
	enqueue: (dispatch: DispatchType) => Promise<void>;
	/** Does one step's work and returns its output. Every step of the workflow comes through here. */
	runStep: (context: StepContextType) => Promise<JsonValueType>;
	/** Decides what unread messages do to a run of a workflow that is `steerable`. Needed when the runner holds one. */
	steer?: (context: SteerContextType) => Promise<SteerAnswerType>;
	onEvent?: (event: RunEventType) => void;
	now?: () => Date;
	/** How many times a step may throw before the run fails. Defaults to 3. Give the queue more deliveries than this. */
	maxAttempts?: number;
	/** The wait between attempts for a step that declares no `retry`. */
	retry?: RetryType;
	/** How many times a write is rebuilt after another writer saved first. Defaults to 16. */
	maxWriteAttempts?: number;
};

/** What `createRunner` returns: the calls a consumer makes on a run. */
export type RunnerType = {
	/** Creates a run and enqueues its first step. Throws `RunExistsError` for an id already used. */
	start: (params: {
		runId: string;
		input: JsonObjectType;
		deadlineAt?: string | null;
		/** Which workflow to run. Needed only when the runner was given more than one. */
		workflow?: string;
	}) => Promise<RunType>;
	/** Runs one dispatched step. A worker calls this for each job and lets what it throws reach the queue. */
	execute: (dispatch: DispatchType) => Promise<void>;
	/** Sends a message to a run of a `steerable` workflow, read before its next step. Answers whether the run holds it, which a message sent again under its id still does. Answers false for a run that has finished first or does not exist. */
	signal: (
		runId: string,
		message: { id: string; body: JsonValueType },
	) => Promise<boolean>;
	/** Moves a held run on, with the decision it waited for. Answers whether this call did it. */
	release: (runId: string, decision?: JsonValueType) => Promise<boolean>;
	/** Puts a recoverable failed run back to work. A deadline that has passed is dropped unless a new one is given. */
	resume: (
		runId: string,
		options?: { deadlineAt?: string | null },
	) => Promise<boolean>;
	/** Stops a run that has not finished. */
	cancel: (runId: string, reason: string) => Promise<void>;
	/** Enqueues whatever a run is waiting on, and answers how many jobs that was. Safe to call at any time. */
	requeue: (runId: string) => Promise<number>;
	/** The wait before a step's given attempt, from its own `retry` or the runner's. Name the workflow when the runner holds more than one. */
	retryDelayMs: (
		stepKey: string,
		attempt: number,
		workflow?: string,
	) => number;
	/** The longest a step can spend waiting across all of its attempts. */
	retrySpanMs: (stepKey: string, workflow?: string) => number;
};

/** A place runs are kept: the three functions the runner needs, and a list of what is held. */
export type LedgerType = Pick<
	RunnerOptionsType,
	"loadRun" | "saveRun" | "createRun"
> & {
	listRuns: () => RunType[];
};

/** Thrown by `defineWorkflow` for a graph the engine cannot walk. */
export class WorkflowDefinitionError extends Error {
	override name = "WorkflowDefinitionError";
}

/** Thrown when a step uses a tool or a data scope it did not declare, or returns an output missing a key it promised. */
export class StepRefusedError extends Error {
	override name = "StepRefusedError";
}

/** Thrown by a handler for a failure no retry would change. The step is out of attempts at once. */
export class NoRetryError extends Error {
	override name = "NoRetryError";
}

/** Thrown when a step's child run failed and the step has attempts left. Let it reach the queue, which delivers the step again. */
export class ChildRunFailedError extends Error {
	override name = "ChildRunFailedError";
}

/** Thrown when a write would not settle. Let it reach the queue, which redelivers. */
export class RunWriteConflictError extends Error {
	override name = "RunWriteConflictError";
}

/** Thrown by `signal` for a run whose workflow is not `steerable`. */
export class MessageRefusedError extends Error {
	override name = "MessageRefusedError";
}

/** Thrown by `start` for a run id that is already used. */
export class RunExistsError extends Error {
	override name = "RunExistsError";
}
