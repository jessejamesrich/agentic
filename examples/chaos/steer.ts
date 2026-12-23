/** @format */

/**
 * Messages sent to a run while chaos runs it, and what is owed for them.
 *
 * A scenario with `signals` sends that many messages, each at a delivery the
 * seed picks, beside a batch so a step is in flight when it lands. The steer
 * answers from the messages alone: any "stop" stops, "back" sends a run
 * outside every fan back to its first step, any "skip" skips, and anything
 * else carries on. So the answer every read should carry can be worked out
 * again from the run's record.
 *
 * Where a message lands depends on timing, so a steered run is not compared
 * with the clean one. It is held to this instead: every message the sender was
 * told is kept is on the run once, and no other is; every read carries the
 * answer its messages call for; and every step a steer skipped says so, with
 * no skip that no answer explains.
 */

import {
	passOfRecordKey,
	pathOf,
	recordKeyOf,
	stepNameOf,
} from "../../src/keys";

import type {
	JsonValueType,
	MessageType,
	RunType,
	SteerAnswerType,
} from "../../src";

export type SignalType = { at: number; id: string; body: string };

/** A message as it was sent, and whether `signal` said the run holds it, or null when every try crashed. */
export type SentType = SignalType & { kept: boolean | null };

const bodies = ["stop", "back", "skip", "skip", "carry on", "carry on"];

/** The messages a chaotic run is sent: `count` of them, at deliveries up to a little past where the clean run ended. */
export const drawSignals = (
	random: () => number,
	count: number,
	cleanDeliveries: number,
): SignalType[] =>
	Array.from({ length: count }, (_signal, index) => ({
		at: Math.floor(random() * (cleanDeliveries + 2)),
		id: `message ${index}`,
		body: bodies[Math.floor(random() * bodies.length)] ?? "carry on",
	})).sort((left, right) => left.at - right.at);

/** What the steer answers for messages read together, before a branch or outside every fan. */
export const steerAnswerOf = (
	read: readonly JsonValueType[],
	inFan: boolean,
	firstStep: string,
): SteerAnswerType => {
	if (read.includes("stop"))
		return { action: "stop", reason: "a message said stop" };
	if (read.includes("back") && !inFan)
		return { action: "goto", step: firstStep };
	if (read.includes("skip"))
		return { action: "skip", reason: "a message said skip" };
	return { action: "continue" };
};

const isSkipped = (output: JsonValueType | undefined): boolean =>
	output !== null &&
	typeof output === "object" &&
	!Array.isArray(output) &&
	output["skipped"] === true;

const keptFaults = (run: RunType, sent: readonly SentType[]): string[] => {
	const ids = run.messages.map((message) => message.id);
	const faults = ids
		.filter((id) => !sent.some((one) => one.id === id))
		.map((id) => `${id} is on the run and was never sent`);
	for (const one of sent) {
		const times = ids.filter((id) => id === one.id).length;
		if (one.kept === true && times !== 1)
			faults.push(`${one.id} was kept and is on the run ${times} times`);
		if (one.kept === false && times > 0)
			faults.push(`${one.id} was refused and is on the run`);
	}
	return faults;
};

/** The messages read before each step, by the step's record key. */
const readsByBoundary = (run: RunType): Map<string, MessageType[]> => {
	const reads = new Map<string, MessageType[]>();
	for (const message of run.messages) {
		if (!message.readAt) continue;
		const key = recordKeyOf(message.readAt.stepKey, message.readAt.pass);
		reads.set(key, [...(reads.get(key) ?? []), message]);
	}
	return reads;
};

const same = (left: unknown, right: unknown): boolean =>
	JSON.stringify(left) === JSON.stringify(right);

/** What a read that did more than carry on must have left on the run. */
const actedFaults = (
	run: RunType,
	boundary: string,
	answer: SteerAnswerType,
): string[] => {
	const inFan = pathOf(boundary).length > 0;
	if (answer.action === "stop" && !inFan)
		return run.status === "cancelled" && run.failure?.reason === answer.reason
			? []
			: [`a stop was read before ${boundary} and the run is ${run.status}`];
	return isSkipped(run.records[boundary]?.output)
		? []
		: [
				`${answer.action} was read before ${boundary} and its record is ${JSON.stringify(run.records[boundary]?.output).slice(0, 80)}`,
			];
};

const readFaults = (
	run: RunType,
	reads: Map<string, MessageType[]>,
	firstStep: string,
): string[] =>
	[...reads].flatMap(([boundary, read]) => {
		const inFan = pathOf(boundary).length > 0;
		const carried = read.filter((one) => one.answer?.action === "continue");
		const acted = read.filter((one) => one.answer?.action !== "continue");
		const faults: string[] = [];
		const carriedOwed = steerAnswerOf(
			carried.map((one) => one.body),
			inFan,
			firstStep,
		);
		if (carried.length > 0 && carriedOwed.action !== "continue")
			faults.push(
				`messages before ${boundary} carried on and called for ${carriedOwed.action}`,
			);
		const answers = new Set(acted.map((one) => JSON.stringify(one.answer)));
		if (answers.size > 1)
			faults.push(
				`messages before ${boundary} carry ${answers.size} answers`,
			);
		const answer = acted[0]?.answer;
		if (!answer) return faults;
		const owed = steerAnswerOf(
			acted.map((one) => one.body),
			inFan,
			firstStep,
		);
		if (!same(owed, answer))
			faults.push(
				`before ${boundary} the run did ${answer.action} and its messages called for ${owed.action}`,
			);
		return [...faults, ...actedFaults(run, boundary, answer)];
	});

/** Whether a skipped record is a branch after one a stop was read before, in the same fan on the same pass. */
const stoppedBefore = (
	key: string,
	reads: Map<string, MessageType[]>,
): boolean =>
	[...reads].some(([boundary, read]) => {
		if (!read.some((one) => one.answer?.action === "stop")) return false;
		const stopPath = pathOf(boundary);
		const path = pathOf(key);
		return (
			stopPath.length > 0 &&
			stepNameOf(boundary) === stepNameOf(key) &&
			read[0]?.readAt?.pass === passOfRecordKey(key) &&
			same(stopPath.slice(0, -1), path.slice(0, -1)) &&
			(stopPath.at(-1) ?? 0) < (path.at(-1) ?? 0)
		);
	});

/** Every way a finished steered run breaks what is owed for its messages, as sentences. */
export const steeringFaults = (
	run: RunType,
	sent: readonly SentType[],
	firstStep: string,
): string[] => {
	const reads = readsByBoundary(run);
	const unexplained = Object.entries(run.records)
		.filter(
			([key, record]) =>
				isSkipped(record.output) &&
				!reads.get(key)?.some((one) => one.answer?.action !== "continue") &&
				!stoppedBefore(key, reads),
		)
		.map(([key]) => `${key} is skipped and no answer skipped it`);
	return [
		...keptFaults(run, sent),
		...readFaults(run, reads, firstStep),
		...unexplained,
	];
};
