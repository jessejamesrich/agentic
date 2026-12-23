/** @format */

/**
 * Every statement a SQL ledger would send, printed. The three ledger
 * functions here build the statement a Postgres ledger would run, print it
 * with its parameters, and apply it to a map so the run carries on. Nothing
 * connects to a database.
 *
 * Three things to read in the output: the table the statements imply, the
 * `WHERE id = $1 AND revision = $N` on every UPDATE, and the one UPDATE an
 * attempt that throws sends, which counts the failure and records no output.
 *
 * It needs Redis: set REDIS_URL in .env.local.
 *
 *   npm run example:sql
 */

import { Queue, Worker } from "bullmq";
import IORedis from "ioredis";

import {
	checkLedger,
	createRunner,
	defineWorkflow,
	RunExistsError,
} from "../src";

import type {
	DispatchType,
	JsonValueType,
	RunType,
	StepContextType,
} from "../src";

const queueName = "agentic-example-sql";

const refusedStepKey = "part#1";

const say = (line: string): void => {
	process.stdout.write(`${line}\n`);
};

const heading = (line: string): void =>
	say(`\n${line}\n${"-".repeat(line.length)}`);

const ddl = `CREATE TABLE runs (
   id               text PRIMARY KEY,
   workflow_name    text NOT NULL,
   workflow_version text NOT NULL,
   status           text NOT NULL,
   current_step     text NOT NULL,
   input            jsonb NOT NULL,
   records          jsonb NOT NULL,
   hold             jsonb,
   internal         jsonb NOT NULL,
   messages         jsonb NOT NULL,
   revision         integer NOT NULL,
   deadline_at      timestamptz,
   failure          jsonb,
   created_at       timestamptz NOT NULL,
   updated_at       timestamptz NOT NULL
);`;

type StatementType = { sql: string; params: string[]; result: string };

const shortened = (value: unknown): string => {
	const text = typeof value === "string" ? value : JSON.stringify(value);
	return text.length > 54 ? `${text.slice(0, 51)}...` : text;
};

const isUpdate = (statement: StatementType): boolean =>
	statement.sql.startsWith("UPDATE");

const isRefused = (statement: StatementType): boolean =>
	statement.result.startsWith("0 rows, ");

/** A ledger that logs the statement it would run and keeps the row in a map. */
const createSqlLedger = (log: StatementType[]) => {
	const rows = new Map<string, RunType>();

	return {
		loadRun: async (runId: string): Promise<RunType | null> => {
			const row = rows.get(runId);
			log.push({
				sql: "SELECT * FROM runs WHERE id = $1",
				params: [runId],
				result: row ? `1 row, revision ${row.revision}` : "0 rows",
			});
			return row ? structuredClone(row) : null;
		},

		createRun: async (run: RunType): Promise<void> => {
			log.push({
				sql: [
					"INSERT INTO runs",
					"  (id, workflow_name, workflow_version, status, current_step, input,",
					"   records, hold, internal, messages, revision, deadline_at, failure,",
					"   created_at, updated_at)",
					"VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)",
				].join("\n"),
				params: [
					run.id,
					run.workflowName,
					run.workflowVersion,
					run.status,
					run.currentStep,
					shortened(run.input),
					shortened(run.records),
					shortened(run.hold),
					shortened(run.internal),
					shortened(run.messages),
					String(run.revision),
					String(run.deadlineAt),
					shortened(run.failure),
					run.createdAt,
					run.updatedAt,
				],
				result: rows.has(run.id) ? "unique violation on id" : "1 row",
			});
			if (rows.has(run.id))
				throw new RunExistsError(`run ${run.id} already exists`);
			rows.set(run.id, structuredClone(run));
		},

		saveRun: async (
			run: RunType,
			expectedRevision: number,
		): Promise<boolean> => {
			const matched = rows.get(run.id)?.revision === expectedRevision;
			log.push({
				sql: [
					"UPDATE runs SET",
					"  status = $2, current_step = $3, records = $4, hold = $5,",
					"  internal = $6, deadline_at = $7, failure = $8, updated_at = $9,",
					"  messages = $11, revision = revision + 1",
					"WHERE id = $1 AND revision = $10",
				].join("\n"),
				params: [
					run.id,
					run.status,
					run.currentStep,
					shortened(run.records),
					shortened(run.hold),
					shortened(run.internal),
					String(run.deadlineAt),
					shortened(run.failure),
					run.updatedAt,
					String(expectedRevision),
					shortened(run.messages),
				],
				result: matched ? "1 row" : "0 rows, another writer saved first",
			});
			if (!matched) return false;
			rows.set(
				run.id,
				structuredClone({ ...run, revision: expectedRevision + 1 }),
			);
			return true;
		},

		row: (runId: string): RunType | undefined => rows.get(runId),
	};
};

const workflow = defineWorkflow({
	name: "write-with-a-ledger",
	version: "1",
	initialStep: "plan",
	steps: [
		{
			name: "plan",
			description: "Choose four things to write.",
			flow: {
				kind: "fan",
				branch: "part",
				join: "gather",
				onFailure: "failRun",
			},
		},
		{
			name: "part",
			description: "Write one part. One of them throws twice first.",
			flow: { kind: "end" },
		},
		{
			name: "gather",
			description: "Count the parts.",
			flow: { kind: "end" },
			reads: ["part"],
		},
	],
});

type AttemptType = { stepKey: string; outcome: string; updates: number };

const main = async (): Promise<void> => {
	const redisUrl = process.env.REDIS_URL;
	if (!redisUrl) {
		say("REDIS_URL is not set. Copy .env.example to .env.local first.");
		process.exitCode = 1;
		return;
	}

	heading("The table these statements imply");
	say(ddl.replaceAll(/^/gm, "   "));

	heading("What checkLedger finds wrong with this ledger");
	const faults = await checkLedger(createSqlLedger([]));
	say(`   faults: ${faults.length}`);
	for (const fault of faults) say(`     ${fault}`);
	if (faults.length > 0) process.exitCode = 1;

	const log: StatementType[] = [];
	const ledger = createSqlLedger(log);
	const attempts: AttemptType[] = [];
	let refusals = 0;

	const runStep = async (context: StepContextType): Promise<JsonValueType> => {
		if (context.step === "plan")
			return ["the first", "the second", "the third", "the fourth"];
		if (context.step === "part") {
			await new Promise((resolve) => setTimeout(resolve, 25));
			if (context.key === refusedStepKey && refusals < 2) {
				refusals += 1;
				throw new Error(`503 overloaded (${refusals})`);
			}
			return { subject: context.branch?.item ?? null, written: true };
		}
		return { parts: Object.keys(context.outputs).length };
	};

	const connection = new IORedis(redisUrl, { maxRetriesPerRequest: null });
	const queue = new Queue<DispatchType>(queueName, { connection });
	await queue.obliterate({ force: true }).catch(() => undefined);

	const runner = createRunner(workflow, {
		loadRun: ledger.loadRun,
		saveRun: ledger.saveRun,
		createRun: ledger.createRun,
		enqueue: async (dispatch) => {
			await queue.add(dispatch.stepKey, dispatch, {
				jobId: `${dispatch.runId}-${dispatch.stepKey}-${dispatch.pass}`,
				attempts: 10,
				backoff: { type: "exponential", delay: 200 },
				removeOnComplete: true,
				removeOnFail: true,
			});
		},
		runStep,
		maxAttempts: 3,
	});

	let finished = false;
	// One job at a time, so the updates counted beside an attempt are its own.
	const worker = new Worker<DispatchType>(
		queueName,
		async (job) => {
			const before = log.filter(isUpdate).length;
			const note = (outcome: string): void => {
				attempts.push({
					stepKey: job.data.stepKey,
					outcome,
					updates: log.filter(isUpdate).length - before,
				});
			};
			try {
				await runner.execute(job.data);
				note("ok");
			} catch (error) {
				note(error instanceof Error ? error.message : "threw");
				throw error;
			}
			const row = ledger.row(job.data.runId);
			if (row && row.status !== "running") finished = true;
		},
		{ connection, concurrency: 1 },
	);
	await worker.waitUntilReady();

	await runner.start({ runId: "sql-1", input: {} });

	const giveUpAt = Date.now() + 60_000;
	while (!finished && Date.now() < giveUpAt) {
		await new Promise((resolve) => setTimeout(resolve, 100));
	}

	heading("Every attempt, and how many UPDATEs it sent");
	for (const one of attempts)
		say(
			`     ${one.stepKey.padEnd(8)} ${String(one.updates)} UPDATE(s)  ${one.outcome}`,
		);

	heading(
		`Every statement the ledger was asked for, in order (${log.length})`,
	);
	for (const [index, one] of log.entries()) {
		const verb = one.sql.split(" ")[0];
		say(`\n   ${String(index + 1).padStart(2)}. ${verb}  ->  ${one.result}`);
		for (const line of one.sql.split("\n")) say(`       ${line}`);
		for (const [at, value] of one.params.entries())
			say(`       $${at + 1} = ${value}`);
	}

	heading("What the row holds at the end");
	const row = ledger.row("sql-1");
	if (row?.status !== "succeeded") process.exitCode = 1;
	say(`   status: ${row?.status}, revision ${row?.revision}`);
	say(`   records: ${Object.keys(row?.records ?? {}).join(", ")}`);

	await worker.close();

	heading("Two branches saving to one row at once");
	const before = log.length;
	await runner.start({ runId: "sql-2", input: {} });
	await runner.execute({ runId: "sql-2", stepKey: "plan", pass: "0" });
	await Promise.all([
		runner.execute({ runId: "sql-2", stepKey: "part#0", pass: "0" }),
		runner.execute({ runId: "sql-2", stepKey: "part#2", pass: "0" }),
	]);
	const together = log.slice(before);
	for (const one of together.filter(isUpdate))
		say(
			`     UPDATE ... AND revision = ${one.params.at(-1)}  ->  ${one.result}`,
		);
	say(`   UPDATEs refused: ${together.filter(isRefused).length}`);
	say("   a refused save is built again on the row the other writer saved");
	say(
		`   both branches are recorded: ${Object.keys(
			ledger.row("sql-2")?.records ?? {},
		)
			.filter((recordKey) => recordKey !== "plan")
			.join(", ")}`,
	);

	heading("Counting the statements");
	const verbs = new Map<string, number>();
	for (const one of log) {
		const verb = one.sql.split(" ")[0] ?? "";
		verbs.set(verb, (verbs.get(verb) ?? 0) + 1);
	}
	for (const [verb, count] of verbs) say(`   ${verb.padEnd(7)} ${count}`);
	const thrown = attempts.filter((one) => one.outcome !== "ok");
	const updatesByThrown = thrown.reduce((sum, one) => sum + one.updates, 0);
	say(
		`   ${thrown.length} attempts threw, and sent ${updatesByThrown} UPDATE(s) between them to count the failures`,
	);

	await queue.close();
	connection.disconnect();
	say("");
};

await main();
