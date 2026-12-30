# agentic

Durable execution for agent pipelines. You declare a graph of steps, and the
engine saves each step's output in the same write that moves the run on, so a
crash, a retry or a duplicate delivery never loses a finished step's work or
runs it again. A step still working when its process dies does run again, so
give each model call a step of its own and it is paid for once.

It has no runtime dependencies. The queue, the database and the work itself
are functions you pass in, so it runs on whatever you already use.

Built for [Giant Context](https://giantcontext.com/en), an autonomous marketing system, where it runs in production.

```ts
import { createLedger, createRunner, defineWorkflow } from "@jessejamesrich/agentic";

const workflow = defineWorkflow({
	name: "greetings",
	version: "1",
	initialStep: "listNames",
	steps: [
		{
			name: "listNames",
			flow: { kind: "fan", branch: "greet", join: "collect", onFailure: "failRun" },
		},
		{ name: "greet", flow: { kind: "end" } },
		{ name: "collect", flow: { kind: "end" }, reads: ["greet"] },
	],
});

const queue = [];
const ledger = createLedger();

const runner = createRunner(workflow, {
	...ledger,
	enqueue: async (dispatch) => {
		queue.push(dispatch);
	},
	runStep: async (context) => {
		if (context.step === "listNames") return ["Ada", "Grace", "Katherine"];
		if (context.step === "greet") return `Hello, ${context.branch.item}.`;
		return Object.values(context.outputs);
	},
});

await runner.start({ runId: "run-1", input: {} });
for (let job = queue.shift(); job; job = queue.shift()) await runner.execute(job);

(await ledger.loadRun("run-1")).records.collect.output;
// ["Hello, Ada.", "Hello, Grace.", "Hello, Katherine."]
```

## Status

This is an example project, published so the approach can be read, run and
copied. It is not on npm and is not offered as a supported product: there is
no issue tracker and no promise of maintenance. Fork it and make it yours.

To try it, clone the repository:

```bash
git clone https://github.com/jessejamesrich/agentic.git
cd agentic
npm install
npm run example
npm test
```

To use it in a project of your own, install it from the repository with
`npm install github:jessejamesrich/agentic`, or copy `src/` into your tree. It
has no runtime dependencies, so copying is a reasonable choice.

## The quick start

The code above is `examples/quick-start.ts`, and `npm run example` runs it. The array
stands in for a queue and `createLedger()` keeps runs in memory, so it needs no
services. In production both are yours: see [Wiring a queue](#wiring-a-queue)
and [Wiring a ledger](#wiring-a-ledger).

## When to use it

Use it when a job is several model calls deep and you need it to survive the
process that started it: a pipeline that plans, writes, reviews and revises, a
document that is drafted and waits for a person's approval, an agent that
calls tools in a loop until it has an answer.

It is not a scheduler and holds no timers. It does not lease runs to workers
or decide how many run at once; your queue does that. It keeps a whole run in
one record, so it suits runs of hundreds or a few thousand steps, not millions.

## The words

| Word | Meaning |
| --- | --- |
| workflow | The graph you declare: named steps and where each leads. |
| run | One execution of a workflow, with its own id, input and records. |
| step | One position in the workflow. |
| attempt | One try at a step. A step that throws is tried again, up to `maxAttempts`. |
| pass | One time round a loop. |
| fan | A step that starts a branch for each item of a list. |
| branch | The steps one item of a fan walks, up to an `end`. |
| join | The step that runs once every branch of a fan has ended. |
| record | What a finished step left behind: its output, and when. One per step and pass, or one per step in a loop that keeps only its latest pass. |
| dispatch | One job for the queue: this step of this run, on this pass, and the pass it replaces when its loop keeps only the latest. |
| ledger | Where runs are kept. Three functions you provide. |
| message | Something sent to a running run with `signal`, kept on the run until a steer reads it. |
| steer | Your function that reads a run's new messages before its next step and answers what the run does. |

## Declaring a workflow

A step has a `name` and a `flow` that says where it leads. `defineWorkflow`
checks the whole graph when it is built and throws a `WorkflowDefinitionError`
naming every fault at once: a step nobody declared, a step no path reaches, a
cycle with nothing to end it.

```ts
{ kind: "end" }
{ kind: "fail", reason: "the review did not pass" }
{ kind: "next", step: "review" }
{ kind: "choice", steps: ["publish", "revise"] }
{ kind: "fan", branch: "write", join: "gather", onFailure: "collect" }
{ kind: "loop", back: "draft", maxPasses: 3, exit: "publish" }
```

- **`end`** finishes the run, or the branch when the step is inside one.
- **`fail`** ends the run as failed, with the reason given. Inside a branch it
  ends that branch as failed, which fails the run or is collected, as the
  `onFailure` of the fans around it says (see [Retries](#retries)).
- **`next`** runs one step.
- **`choice`** lists every step this one may lead to. The handler picks with
  `context.choose("revise")`, and takes the first listed when it picks none.
- **`fan`** starts a branch at `branch` for each item of the array the step
  returns, and runs `join` once every branch has ended. A fan over an empty
  array goes straight to the join. Add `over: "sections"` and the step returns
  an object instead, with the list under that key and anything else beside it.
  Add `inOrder: true` and the branches run one after another, each handed how
  the one before ended as `context.branch.previous`.
- **`loop`** goes back to `back` until it has counted `maxPasses`, then leads
  to `exit`. A cycle must go through a loop step, because that is the only thing
  that counts passes. Add `waitMs` and the queue is asked to hold each pass
  after the first for that long, which is how a loop polls. A run keeps every
  pass, each step's record under its own pass. Add `keep: "latest"` for a loop
  that waits on something outside the run, a DNS record or a payment, for as
  long as it takes: a step on a later pass then replaces its own record from
  the pass before, so the run holds one record per step, with `runs` counting
  its passes, however many times the loop goes round. Leave it off when later
  steps read every pass, as a conversation or a tally does.

A branch is not limited to one step. It is the `branch` step and whatever
follows it up to an `end`: more steps, choices, loops, and fans of its own.

## Writing the handler

One function, `runStep`, does the work of every step. It is given a context
and returns the step's output, which must be plain JSON.

```ts
const runStep = async (context) => {
	switch (context.step) {
		case "plan":
			return ["intro", "pricing", "faq"]; // a fan returns its list
		case "write":
			return { text: await draft(context.branch.item) };
		case "gather":
			return { sections: Object.values(context.outputs) };
	}
};
```

| On the context | What it is |
| --- | --- |
| `step` | The step's declared name, the same in every branch. |
| `workflow` | The workflow the step's run follows. A child run's steps carry the child's, so one handler can serve a parent and children that declare steps of the same name. |
| `key` | The step's key: its name, then `#` and an index for each fan around it, as `write#2`. |
| `pass` | Which time round each loop, as `review=1`, or `0` outside every loop. |
| `attempt` | How many times this step has thrown on this pass. The first try is 0. |
| `input` | What the run was started with. |
| `outputs` | The output of each step named in `reads`, by record key. Under a loop that keeps only its latest pass, one per step. |
| `latest` | The newest output of each step named in `reads`, by step name. Use it for a step a loop ran more than once: on a later pass, before a step runs again, it is the pass before's. |
| `failures` | The steps named in `reads` that failed without failing the run, each with its `reason`, and the error's name and code. |
| `decisions` | What `release` was given for each step named in `reads` that held. |
| `branch` | Inside a fan: `item`, `index`, the branch's own `outputs` by step name, and `outer` for the branch around it. Otherwise null. |
| `branches` | For a fan's join: how each branch ended, in the order of the fan's list, as `{ index, item, stepKey, output, failed }`. Otherwise null. |
| `loops` | Each loop the step is inside, as `{ pass, maxPasses }`, so a step can tell it is on its last pass. |
| `hold(reason, subject?)` | Records the step and stops the run until `release`. `subject`, `{ type, id }`, names the one thing a person decides, so a host can point them at it. |
| `choose(stepName)` | Picks where a `choice` leads. |
| `fail(reason)` | Ends the run as failed once this step is recorded, or its branch inside a fan. |
| `assertToolAllowed(tool)`, `assertDataScopeAllowed(scope)` | Throw for a tool or data scope the step did not declare. |

**A step's work can run more than once.** If the process dies after the work
and before the record is saved, the queue delivers the job again and the step
runs again. Make the work safe to repeat. What the engine guarantees is that a
step with a record is never run again, and that each record is written once.

### What a step reads and produces

A step is handed nothing it did not ask for.

```ts
{ name: "gather", flow: { kind: "end" }, reads: ["write"], produces: ["sections"] }
```

`reads` names the steps whose outputs this one is handed. One name covers every
record of that step, so a join that reads `write` finds `write#0`, `write#1`
and so on in `context.outputs`. Reading a step it did not declare fails the run
at once, so what a step depends on is visible in the graph and true.

A step inside a branch sees its own branch, the branches around it and the ones
inside it. It never sees a branch beside it, since how far that one has got
depends on timing.

`produces` names keys the output must carry. An output missing one counts as a
failed attempt and is tried again, so a malformed answer never reaches the step
that reads it.

## A step done by another run

A step that names a `workflow` has its work done by a run of that workflow. The
handler returns the child run's input, the step waits, and the child's output
becomes the step's.

```ts
const runner = createRunner([publishing, drafting], options);

// in "publishing"
{ name: "draft", flow: { kind: "next", step: "publish" }, workflow: "drafting" }

await runner.start({ runId: "run-1", input: {}, workflow: "publishing" });
```

Give `createRunner` every workflow involved, and name the one to start. The
child run is `run-1/draft`, a run like any other, and its output is whatever its
last step returned. A cancelled run cancels the runs its steps started.

A child that fails is a failed attempt of the step, counted with the times its
handler threw. Below the step's `maxAttempts`, `execute` throws a
`ChildRunFailedError`, the queue delivers the step again as it would any step
that threw, and the handler runs again and starts a new child, `run-1/draft~1`,
then `~2`. Once the step is out of attempts, its `onError`, or
the `onFailure` of a fan around it, decides what happens next. A child that was
cancelled is not tried again.

This is how one pipeline is reused inside another, and how a very wide fan is
kept out of one record: fan over batches, and let each branch be a child run
that fans over its own batch.

## Retries

A step that throws is tried again until it has thrown `maxAttempts` times
(3 unless you say otherwise, on the runner or on the step). Below that limit
the engine counts the failure in the run and rethrows, and your queue delivers
the job again. On the last attempt the run fails, or under a fan with
`onFailure: "collect"` the branch ends with `{ failed: true, reason }` as its
output and the join decides what to do about it.

A fan with `onFailure: "failRun"` inside the branch of a fan that collects
passes its failure out: the outer branch ends as failed, and the outer join
sees it on the inner fan's join, which never runs. The failure goes to the
nearest fan around it that collects, however deep, and fails the run only when
none does, or goes to the workflow's `onError` step (see below). The rest of a
branch that has ended this way does no more work.

The run counts attempts itself. A queue's own delivery count also goes up when
a worker dies mid-step, and a step should not lose a try for that.

Throw a `NoRetryError` for a failure no retry would change, such as a
request the server rejected as malformed. The step is out of attempts at once.

A step that names `onError` does not fail the run when it is out of attempts.
Its failure is recorded as its output, `{ failed: true, reason }`, and the
named step runs next. That step reads the failure by naming the failed step in
`reads`, and leads on wherever its own flow says:

```ts
{ name: "fetch", flow: { kind: "next", step: "use" }, onError: "report" },
{ name: "report", flow: { kind: "next", step: "use" }, reads: ["fetch"] },
```

A workflow can name one `onError` step for the whole graph. It runs when any
step outside a fan is out of attempts and names none of its own, and when a
failure in a branch would fail the run: a step out of attempts, a child run
out of attempts, or a step that fails on purpose, at any depth of fan with no
fan around it that collects. It runs once however many branches fail, the run
leaves the fans, and their branches do no more work. This is the place to mark
the work as failed before the run ends:

```ts
defineWorkflow({
	name: "compile",
	version: "1",
	initialStep: "load",
	onError: "markFailed",
	steps: [
		// ...
		{ name: "markFailed", flow: { kind: "fail", reason: "could not compile" }, reads: ["*"] },
	],
});
```

The step reads what went wrong from `context.failures`, and can give the run a
more exact reason with `context.fail(reason)`. It may read any step, a step in
a branch included. It does not catch a fan it leads to itself.

`retry` declares the wait between attempts. The engine computes it and the
queue does the waiting:

```ts
{ name: "fetch", flow: { kind: "next", step: "parse" }, maxAttempts: 6,
  retry: { delayMs: 1000, maxDelayMs: 8000 } }

runner.retryDelayMs("fetch", 3); // 4000
runner.retrySpanMs("fetch"); // 23000: 1 + 2 + 4 + 8 + 8 seconds
```

Set `maxDelayMs`. Without it the wait doubles past the length of any outage it
is waiting out.

## Waiting for a person

A step that needs someone's decision calls `hold`. The step is recorded, the
run's status becomes `held`, and nothing is enqueued.

```ts
// in the handler for "propose"
context.hold("needs approval");
return { draft };

// later, from wherever the decision is made
await runner.release(runId, { approved: true });
```

When the decision is about one thing, name it: `context.hold("a person
reviews the plan", { type: "plan", id: planId })`. The run's `hold.subject`
carries it until the release, so a host showing the held run can link the
person to that plan rather than to the run.

`release` moves the run on and answers `true` once, however many times it is
called. A later step that names `propose` in `reads` finds the decision in
`context.decisions.propose`. A step inside a fan's branch cannot hold; hold in
a step after the fan has joined.

## Steering a run while it runs

A workflow that declares `steerable: true` takes messages while it runs.
`runner.signal` keeps a message on the run's own record. Before the run's next
step outside every fan, and before each branch of a fan that runs in order,
the runner hands every message nobody has read to the `steer` you gave it,
with where the run stands. The steer answers, and the answer is saved in the
same write that marks the messages read.

```ts
const runner = createRunner(workflow, {
	...ledger,
	enqueue,
	runStep,
	steer: async ({ messages }) => {
		const said = messages.map((one) => one.body);
		if (said.includes("stop")) return { action: "stop", reason: "asked to" };
		if (said.includes("skip")) return { action: "skip" };
		return { action: "continue" };
	},
});

// from anywhere, while the run goes on
await runner.signal(runId, { id: "message-1", body: "skip" });
```

| Answer | Before a step outside every fan | Before a branch of a fan that runs in order |
| --- | --- | --- |
| `continue` | The step runs. | The branch runs. |
| `skip` | The step is recorded as `{ skipped: true, reason }`, and its flow applies as though it returned that. | The branch ends there, recorded as skipped, and the next one starts. |
| `stop` | The run is cancelled with the reason. | That branch and every one after it are skipped, and the join runs with the branches that finished. |
| `goto` | The run moves to the step named, forwards or back. | Refused, and the run fails. |

A step already running finishes first, and `cancel` stays the way to stop a
run at once. Messages sent while a parallel fan runs are read before its join.

Every message read reaches each later step as `context.messages`, oldest
first, which is how an instruction in plain words shapes the work still to
do. A join sees a skipped branch with `skipped: true`.

`goto` puts every step from the one named on a new pass, which its record key
names as `@goto=1`, and each loop counts again from zero. What ran before
stays recorded, and a step reads it through `outputs` and `latest` the way it
reads an earlier pass of a loop.

The `id` is yours, and it makes a resend safe: a message sent again under its
id is kept once, and `signal` still answers `true`. It answers `false` for a
run that has finished or does not exist, and throws `MessageRefusedError` for
a workflow that is not steerable. A runner that holds a steerable workflow
must be given a `steer`.

The steer may ask a model; `examples/with-a-steer.ts` does. If the process
dies after the steer answers and before the answer is saved, the next delivery
asks again, as it would run a step again. Once the answer is saved it is never
asked about those messages again. A steer that throws counts as a failed
attempt of the step it was asked before, and is tried again as that step would
be.

## Wiring a queue

The engine calls `enqueue` with a dispatch, and your worker hands each job back
to `runner.execute`. With BullMQ:

```ts
const runner = createRunner(workflow, {
	...ledger,
	runStep,
	enqueue: async (dispatch) => {
		await queue.add(dispatch.stepKey, dispatch, {
			jobId: `${dispatch.runId}-${dispatch.stepKey}-${dispatch.pass}`,
			delay: dispatch.delayMs ?? 0,
			attempts: 10,
			backoff: { type: "custom" },
			removeOnComplete: true,
			removeOnFail: true,
		});
	},
});

new Worker(queueName, (job) => runner.execute(job.data), {
	connection,
	settings: {
		backoffStrategy: (attemptsMade, _type, _error, job) =>
			runner.retryDelayMs(job.data.stepKey, attemptsMade),
	},
});
```

Four things matter, whatever the queue:

- **Let errors through.** `execute` throws when a step should be tried again.
  The queue has to see that and deliver the job again.
- **Key a job on run, step key and pass.** Leave the pass out and a loop's
  second pass looks like a duplicate of its first, the queue drops it, and the
  run waits for a job nobody will deliver.
- **Give the queue more deliveries than `maxAttempts`.** The engine decides when
  a step is out of attempts. A queue that gives up first strands the run,
  unless it says so: `runner.giveUp(runId, reason)` (below).
- **Remove finished jobs**, so `requeue` can enqueue a step under the same key.
  A job for a loop that keeps only its latest pass names the pass it replaces
  as `replaces`. A queue can take that pass's finished job up again rather than
  add one, so a loop that waits a year leaves one job per step. Leave
  `replaces` out of the key. A late delivery of a replaced pass does nothing.

A queue that wants to name a job, or key it on what it is for, can ask which
item a branch step belongs to: `branchItemOf(workflow, run, dispatch.stepKey)`
answers that branch's item from the fan's list.

## Wiring a ledger

A ledger is three functions. One row per run is enough.

```sql
CREATE TABLE runs (
	id               text PRIMARY KEY,
	workflow_name    text NOT NULL,
	workflow_version text NOT NULL,
	status           text NOT NULL,
	current_step     text NOT NULL,
	input            jsonb NOT NULL,
	records          jsonb NOT NULL,
	hold             jsonb,
	internal         jsonb NOT NULL,
	revision         integer NOT NULL,
	deadline_at      timestamptz,
	failure          jsonb,
	output           jsonb,
	parent           jsonb,
	messages         jsonb NOT NULL DEFAULT '[]',
	created_at       timestamptz NOT NULL,
	updated_at       timestamptz NOT NULL
);
```

- **`loadRun(runId)`** returns the run, or null. It must return a copy, never
  the object it stores.
- **`createRun(run)`** inserts the run and throws when the id is already used.
- **`saveRun(run, expectedRevision)`** writes the run with
  `revision = expectedRevision + 1`, but only `WHERE revision = expectedRevision`.
  It returns `true` when a row was updated and `false` when none was.

That `WHERE` is the one rule everything rests on. When two workers write the
same run, the second is refused, reloads and builds its write again, up to the
runner's `maxWriteAttempts` (16 unless you say otherwise). It is what makes a
fan join exactly once.

Write the run's records as they are, never merged with what is stored. They are
not append-only: a step in a loop that keeps only its latest pass replaces its
record from the pass before, so a save can drop a record in the same write
that adds the step's newer one.

`checkLedger` runs your ledger through each of those promises and returns every
fault as a sentence. Call it from your own tests:

```ts
expect(await checkLedger(myLedger)).toEqual([]);
```

`examples/with-postgres.ts` is a complete Postgres ledger, and it kills its
worker mid-run to show the run finishing anyway.

## When a run stops moving

`start`, `release` and `resume` each save the run and then enqueue. A process
that dies between the two leaves a run that says `running` with no job
anywhere.

`runner.requeue(runId)` reads where the run stands and enqueues every job it is
waiting on: its current step, or with a fan open, the step each unfinished
branch has reached. It is safe to call at any time, since a job for a step that
already ran does nothing. Neither does a job for a pass a later one replaced:
`requeue` follows the newer record to where the branch went, and a late
delivery of the replaced pass, or a second worker still finishing it, is
refused, so the old pass is never written back over the new. Call it when `start` throws after the run exists, and
from a sweep over runs that have not moved for a while.

A run given a `deadlineAt` fails once that time has passed, and the failure is
marked `recoverable`. `runner.resume(runId)` puts a recoverable run back to
work and drops the passed deadline; pass `{ deadlineAt }` to set a new one. A
step that ran out of attempts is not recoverable.

`runner.cancel(runId, reason)` stops a run. A step that was already working
when the cancel landed has its output discarded.

`runner.giveUp(runId, reason)` is for a queue that can deliver the steps a run
waits on no more, such as a job whose worker kept dying under it. Each of
those steps fails as one out of attempts, with the reason, so the workflow's
`onError` step runs, or the fan that collects failures takes it, or the run
fails. It answers how many steps it gave up; 0 means the run waits on none.

## How far along a run is

`progressOf(workflow, run)` answers for any run, running or not:

```ts
progressOf(workflow, await ledger.loadRun(runId));
// { done: 3, expected: 9, waitingOn: ["write#0", "write#2"] }
```

`done` is the step runs recorded and `expected` is how many the run looks set
to make in all. A loop that keeps only its latest pass counts each step once,
so a run waiting in one reads the same on every pass. It is an estimate until the run ends: a fan's size is unknown
until its step has run, a choice may take a shorter way, and a loop is counted
for one pass until it goes round again. `done` never passes `expected`.

## Events and errors

Pass `onEvent` to hear what happens. Each event carries `runId`, `stepKey`,
`attempt`, `at`, `type` and sometimes `detail`.

`runStarted` `stepStarted` `stepFinished` `stepFailed` `stepReplayed`
`stepRequeued` `runHeld` `runReleased` `runFinished` `runFailed` `runCancelled`

| Error | Thrown when |
| --- | --- |
| `WorkflowDefinitionError` | `defineWorkflow` is given a graph it cannot walk. |
| `RunExistsError` | `start` is given a run id that is already used. |
| `RunWriteConflictError` | A write lost to other writers too many times. Let it reach the queue. |
| `ChildRunFailedError` | A step's child run failed and the step has attempts left. Let it reach the queue. |
| `NoRetryError` | You throw it, from a handler, for a failure that should not be retried. |
| `StepRefusedError` | A step used a tool or data scope it did not declare, or its output is missing a key it promised. |

## Deploying a new version of a workflow

A run remembers the `name` and `version` of the workflow it started on. A
runner holding a different version refuses its steps and fails the run
recoverably. Keep a runner for the old version alive until its runs have
finished, or change the version only when the graph change is one old runs can
survive and `resume` them on the new runner. Adding `keep: "latest"` to a loop is
one: a run already going round starts replacing on its next pass.

## Chaos testing

`npm run chaos` runs `examples/chaos/run.ts`. It runs a set of workflows twice
for each seed: once cleanly, and once with deliveries reordered, duplicated,
stalled and crashed, and the run held, cancelled or resumed along the way. The
two runs must end with the same records, status, position and counters, and so
must every child run their steps started. The workflows include fans inside
fans, fans that run in order, steps done by child runs that fail and are
tried again, and failures in branches that lead to the workflow's `onError`.
Every looping workflow runs a second time with its loops keeping only their
latest pass, under the same chaos and under stalled duplicates, where a late
delivery of a replaced pass is the case to break.

The `steered` scenarios send messages to a run at deliveries the seed picks:
stop, skip, go back to the first step, or carry on. Where a message lands
depends on timing, so a steered run is not compared with the clean one. It is
held instead to what its messages are owed: every message `signal` said was
kept is on the run once, every read carries the answer its messages call for,
and every skipped step was skipped by an answer.

```sh
npm run chaos                # every scenario, 20 seeds, a few minutes
npm run chaos -- 40 1 deep   # 40 seeds from seed 1, scenarios named deep*
```

It prints one line per scenario and exits 1 when any seed failed. To test your
own ledger, use it as a model: put the ledger behind `examples/chaos/store.ts`.
That store faults any write that drops a record, except one a later pass of
its step replaces in the same write.

## Examples

| Script | Shows | Needs |
| --- | --- | --- |
| `npm run example` | The quick start above. | Nothing |
| `npm run example:contract` | `reads` and `produces`, and what happens when a step breaks either. | Nothing |
| `npm run example:sql` | Every statement a SQL ledger would send, printed. | Redis |
| `npm run example:queue` | Every flow kind on a real queue. | Redis |
| `npm run example:postgres` | A Postgres ledger, and a worker killed mid-run. | Redis, Postgres |
| `npm run example:flaky` | A step that fails and is retried. | Redis |
| `npm run example:outage` | A retry curve against a 60 second outage. | Redis |
| `npm run example:gemini` | A fan of model calls joined into one answer. | Redis, a Gemini key |
| `npm run example:models` | Several models in parallel with a review loop. | Redis, a Gemini key |
| `npm run example:steer` | A run steered by messages a model reads, one word at a time. | A Gemini key |

Copy `.env.example` to `.env.local` and fill in what the example needs.

## Licence

MIT
