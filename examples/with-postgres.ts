/** @format */

/**
 * A Postgres ledger, and a worker killed in the middle of a run.
 *
 * The run is stored in Postgres. A worker in a separate process starts it,
 * is killed with SIGKILL while two branches of a fan are still working, and a
 * second worker that has never seen the run finishes it. The steps that had a
 * record when the first worker died are not run again. The two that were
 * still working run a second time, since nothing was recorded for them.
 *
 * Nothing in the engine notices the kill. The queue does: a job whose worker
 * stops renewing its lock is given to another worker.
 *
 * The ledger is three statements against one table, `agentic_example.runs`,
 * created here if it is missing. The row stays afterwards so it can be read,
 * and AGENTIC_PG_DROP=1 drops the schema.
 *
 * It needs Redis and Postgres: set REDIS_URL and DATABASE_URL in .env.local.
 *
 *   npm run example:postgres
 */

import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { Queue, Worker } from "bullmq";
import IORedis from "ioredis";
import { Pool } from "pg";

import { checkLedger, createRunner, defineWorkflow } from "../src";

import type {
	DispatchType,
	JsonValueType,
	RunnerOptionsType,
	RunType,
	StepContextType,
} from "../src";

const queueName = "agentic-example-postgres";

const schema = "agentic_example";

const table = `${schema}.runs`;

const say = (line: string): void => {
	process.stdout.write(`${line}\n`);
};

const heading = (line: string): void =>
	say(`\n${line}\n${"-".repeat(line.length)}`);

const sleep = (ms: number): Promise<void> =>
	new Promise((resolve) => setTimeout(resolve, ms));

/** How long each part takes, so the kill lands after the first and before the rest. */
const partMs = [500, 1500, 3000];

const workflow = defineWorkflow({
	name: "outlive-the-process",
	version: "1",
	initialStep: "plan",
	steps: [
		{
			name: "plan",
			description: "Name the parts.",
			flow: {
				kind: "fan",
				branch: "part",
				join: "gather",
				onFailure: "failRun",
			},
		},
		{
			name: "part",
			description: "Do one part, slowly.",
			flow: { kind: "end" },
			produces: ["part", "by"],
		},
		{
			name: "gather",
			description: "Count the parts.",
			flow: { kind: "next", step: "finish" },
			reads: ["part"],
			produces: ["parts"],
		},
		{
			name: "finish",
			description: "The last step.",
			flow: { kind: "end" },
		},
	],
});

const ddl = `
CREATE SCHEMA IF NOT EXISTS ${schema};
CREATE TABLE IF NOT EXISTS ${table} (
	id               text PRIMARY KEY,
	workflow_name    text NOT NULL,
	workflow_version text NOT NULL,
	status           text NOT NULL,
	current_step     text NOT NULL,
	input            jsonb NOT NULL,
	records          jsonb NOT NULL,
	hold             jsonb,
	output           jsonb,
	parent           jsonb,
	internal         jsonb NOT NULL,
	messages         jsonb NOT NULL DEFAULT '[]',
	revision         integer NOT NULL,
	deadline_at      timestamptz,
	failure          jsonb,
	created_at       timestamptz NOT NULL,
	updated_at       timestamptz NOT NULL
);`;

type RowType = {
	id: string;
	workflow_name: string;
	workflow_version: string;
	status: RunType["status"];
	current_step: string;
	input: RunType["input"];
	records: RunType["records"];
	hold: RunType["hold"];
	output: RunType["output"];
	parent: RunType["parent"];
	internal: RunType["internal"];
	messages: RunType["messages"];
	revision: number;
	deadline_at: Date | null;
	failure: RunType["failure"];
	created_at: Date;
	updated_at: Date;
};

const runOf = (row: RowType): RunType => ({
	id: row.id,
	workflowName: row.workflow_name,
	workflowVersion: row.workflow_version,
	status: row.status,
	currentStep: row.current_step,
	input: row.input,
	records: row.records,
	hold: row.hold,
	output: row.output,
	parent: row.parent,
	internal: row.internal,
	messages: row.messages,
	revision: row.revision,
	deadlineAt: row.deadline_at ? row.deadline_at.toISOString() : null,
	failure: row.failure,
	createdAt: row.created_at.toISOString(),
	updatedAt: row.updated_at.toISOString(),
});

/** The whole ledger. `saveRun` updates only the revision it was given, and answers whether a row matched. */
const createPostgresLedger = (
	pool: Pool,
): Pick<RunnerOptionsType, "loadRun" | "saveRun" | "createRun"> => ({
	loadRun: async (runId) => {
		const found = await pool.query<RowType>(
			`SELECT * FROM ${table} WHERE id = $1`,
			[runId],
		);
		const row = found.rows[0];
		return row ? runOf(row) : null;
	},

	createRun: async (run) => {
		await pool.query(
			`INSERT INTO ${table}
				(id, workflow_name, workflow_version, status, current_step, input,
				 records, hold, internal, revision, deadline_at, failure, created_at,
				 updated_at, output, parent, messages)
			 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14,
				$15, $16, $17)`,
			[
				run.id,
				run.workflowName,
				run.workflowVersion,
				run.status,
				run.currentStep,
				JSON.stringify(run.input),
				JSON.stringify(run.records),
				run.hold ? JSON.stringify(run.hold) : null,
				JSON.stringify(run.internal),
				run.revision,
				run.deadlineAt,
				run.failure ? JSON.stringify(run.failure) : null,
				run.createdAt,
				run.updatedAt,
				JSON.stringify(run.output),
				run.parent ? JSON.stringify(run.parent) : null,
				JSON.stringify(run.messages),
			],
		);
	},

	saveRun: async (run, expectedRevision) => {
		const saved = await pool.query(
			`UPDATE ${table} SET
				status = $2, current_step = $3, records = $4, hold = $5,
				internal = $6, deadline_at = $7, failure = $8, updated_at = $9,
				output = $11, messages = $12, revision = revision + 1
			 WHERE id = $1 AND revision = $10`,
			[
				run.id,
				run.status,
				run.currentStep,
				JSON.stringify(run.records),
				run.hold ? JSON.stringify(run.hold) : null,
				JSON.stringify(run.internal),
				run.deadlineAt,
				run.failure ? JSON.stringify(run.failure) : null,
				run.updatedAt,
				expectedRevision,
				JSON.stringify(run.output),
				JSON.stringify(run.messages),
			],
		);
		return saved.rowCount === 1;
	},
});

const enqueueOn =
	(queue: Queue<DispatchType>) =>
	async (dispatch: DispatchType): Promise<void> => {
		await queue.add(dispatch.stepKey, dispatch, {
			jobId: `${dispatch.runId}-${dispatch.stepKey}-${dispatch.pass}`,
			attempts: 10,
			removeOnComplete: { count: 100 },
			removeOnFail: { count: 100 },
		});
	};

const startLine = (stepKey: string): string => `STEP start ${stepKey}`;

/** Does one step's work, printing a line when it starts and when it is done. */
const runStep = async (context: StepContextType): Promise<JsonValueType> => {
	say(startLine(context.key));
	let output: JsonValueType = { finished: true };
	if (context.step === "gather")
		output = { parts: Object.keys(context.outputs).length };
	if (context.step === "plan") {
		await sleep(300);
		output = ["first", "second", "third"];
	}
	if (context.step === "part") {
		await sleep(partMs[context.branch?.index ?? 0] ?? 500);
		output = { part: context.branch?.item ?? null, by: process.pid };
	}
	say(`STEP done ${context.key}`);
	return output;
};

/** A worker process. It knows the workflow, and nothing about a run until a job names one. */
const work = async (redisUrl: string, databaseUrl: string): Promise<void> => {
	const pool = new Pool({ connectionString: databaseUrl, max: 3 });
	const connection = new IORedis(redisUrl, { maxRetriesPerRequest: null });
	const queue = new Queue<DispatchType>(queueName, { connection });

	const runner = createRunner(workflow, {
		...createPostgresLedger(pool),
		enqueue: enqueueOn(queue),
		runStep,
	});

	// A job whose worker dies is another worker's to take once its lock runs out.
	const worker = new Worker<DispatchType>(
		queueName,
		async (job) => {
			await runner.execute(job.data);
		},
		{
			connection,
			concurrency: 3,
			lockDuration: 4000,
			stalledInterval: 2000,
			maxStalledCount: 3,
		},
	);
	await worker.waitUntilReady();
	say("READY");
};

type LineType = { worker: string; at: number; text: string };

const main = async (): Promise<void> => {
	const redisUrl = process.env.REDIS_URL;
	const databaseUrl = process.env.DATABASE_URL;
	if (!redisUrl || !databaseUrl) {
		say("Set REDIS_URL and DATABASE_URL in .env.local.");
		process.exitCode = 1;
		return;
	}
	if (process.argv[2] === "worker") {
		await work(redisUrl, databaseUrl);
		return;
	}

	const pool = new Pool({ connectionString: databaseUrl, max: 2 });
	const connection = new IORedis(redisUrl, { maxRetriesPerRequest: null });
	const queue = new Queue<DispatchType>(queueName, { connection });
	await queue.obliterate({ force: true }).catch(() => undefined);

	const where = await pool.query<{ name: string }>(
		"SELECT current_database() AS name",
	);
	await pool.query(ddl);

	heading("Where the run is kept");
	say(`   database: ${where.rows[0]?.name ?? "unknown"}`);
	say(`   table: ${table}, created if it was missing`);

	const ledger = createPostgresLedger(pool);

	heading("What checkLedger finds wrong with this ledger");
	const faults = await checkLedger(ledger);
	await pool.query(`DELETE FROM ${table} WHERE id LIKE 'ledger-check-%'`);
	say(`   faults: ${faults.length}`);
	for (const fault of faults) say(`     ${fault}`);
	if (faults.length > 0) process.exitCode = 1;

	const runId = `kill-${Date.now()}`;
	const startedAt = Date.now();
	const lines: LineType[] = [];

	const startWorker = (name: string) => {
		const child = spawn(
			process.execPath,
			[...process.execArgv, fileURLToPath(import.meta.url), "worker"],
			{ env: process.env, stdio: ["ignore", "pipe", "inherit"] },
		);
		let ready = false;
		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			for (const text of chunk.split("\n").filter(Boolean)) {
				if (text === "READY") ready = true;
				else lines.push({ worker: name, at: Date.now() - startedAt, text });
			}
		});
		return { child, isReady: () => ready };
	};

	const waitFor = async (
		test: () => boolean | Promise<boolean>,
		ms: number,
	): Promise<boolean> => {
		const giveUpAt = Date.now() + ms;
		while (Date.now() < giveUpAt) {
			if (await test()) return true;
			await sleep(50);
		}
		return false;
	};

	const first = startWorker("A");
	await waitFor(() => first.isReady(), 20_000);

	// This process starts the run and does none of its work.
	const runner = createRunner(workflow, {
		...ledger,
		enqueue: enqueueOn(queue),
		runStep: async () => null,
	});
	await runner.start({ runId, input: {} });

	await waitFor(
		() => lines.some((one) => one.text === startLine("part#2")),
		20_000,
	);
	await sleep(900);
	const atKill = await ledger.loadRun(runId);
	first.child.kill("SIGKILL");
	const killedAt = Date.now() - startedAt;

	heading("Worker A is killed with SIGKILL while the fan is open");
	say(`   at ${killedAt}ms the row was at revision ${atKill?.revision}`);
	say(`   records: ${Object.keys(atKill?.records ?? {}).join(", ")}`);
	say("   still working, and lost with the process: part#1, part#2");

	const second = startWorker("B");
	const finished = await waitFor(async () => {
		const run = await ledger.loadRun(runId);
		return run !== null && run.status !== "running";
	}, 60_000);
	const run = await ledger.loadRun(runId);
	second.child.kill("SIGTERM");

	heading("Worker B starts with nothing but the row");
	say(
		`   status: ${run?.status}${finished ? "" : " (gave up waiting)"}, revision ${run?.revision}, ${((Date.now() - startedAt - killedAt) / 1000).toFixed(1)}s after the kill`,
	);
	say(`   records: ${Object.keys(run?.records ?? {}).join(", ")}`);

	heading("Every line either worker printed");
	for (const one of lines)
		say(
			`   ${String(one.at).padStart(6)}ms  worker ${one.worker}  ${one.text}`,
		);

	const starts = (stepKey: string, worker?: string): number =>
		lines.filter(
			(one) =>
				one.text === startLine(stepKey) &&
				(worker === undefined || one.worker === worker),
		).length;

	heading("What ran once and what ran twice");
	for (const stepKey of [
		"plan",
		"part#0",
		"part#1",
		"part#2",
		"gather",
		"finish",
	])
		say(
			`   ${stepKey.padEnd(7)} started ${starts(stepKey)} time(s): A ${starts(stepKey, "A")}, B ${starts(stepKey, "B")}`,
		);

	const recordedAtKill = Object.keys(atKill?.records ?? {});
	const kept =
		run?.status === "succeeded" &&
		recordedAtKill.includes("plan") &&
		recordedAtKill.includes("part#0") &&
		starts("plan") === 1 &&
		starts("part#0") === 1 &&
		starts("part#1") === 2 &&
		starts("part#2") === 2 &&
		starts("gather", "B") === 1;
	say(
		`\n   recorded steps ran once, lost work ran again, and the run finished: ${kept ? "yes" : "NO"}`,
	);
	if (!kept) process.exitCode = 1;

	if (process.env["AGENTIC_PG_DROP"] === "1") {
		await pool.query(`DROP SCHEMA ${schema} CASCADE`);
		say(`   dropped the schema ${schema}`);
	} else {
		say(`   the row is still in ${table} under id ${runId}`);
	}

	await queue.close();
	connection.disconnect();
	await pool.end();
	say("");
};

await main();
