// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * A sample plugin that runs a program on the server for a world's visitors:
 * the shape of a world whose "server" is a native tool (a solver, a
 * renderer, a simulator) that takes seconds or minutes.
 *
 *   start   who: placement   starts one run, and answers 202 { job } at once
 *   status  who: reader      says whether a run is going
 *   topic   progress         { job, state, done } as it goes, then the result's file
 *
 * What makes this safe to copy:
 *
 * - The command line is fixed by the operator's settings (`program`, a list)
 *   and by nothing else. What a visitor sends is checked, then written to the
 *   program's standard input as JSON. No visitor's value is ever an argument,
 *   a path or part of a shell line, and no shell is used.
 * - One run at a time: a second `start` while one is going is refused 429,
 *   so visitors cannot pile up processes.
 * - A run that outlasts `maxSeconds`, or prints more than the plugin will
 *   hold, is killed.
 *
 * The program is spoken to in JSON lines: it reads one line of parameters,
 * prints `{ "done": <0 to 1> }` as it goes, and last `{ "result": <any JSON> }`.
 * `program.mjs` beside this file is a stand-in that only counts.
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
/** The most a run's output may hold before it is killed. */
const MAX_OUTPUT_BYTES = 1024 * 1024;

/** The parameters a visitor may give, each held to its type and range; anything else is dropped. */
function parametersOf(body) {
  const b = body !== null && typeof body === "object" && !Array.isArray(body) ? body : {};
  const steps = Number.isInteger(b.steps) && b.steps >= 1 && b.steps <= 50 ? b.steps : 5;
  const label = typeof b.label === "string" ? b.label.slice(0, 40) : "";
  return { steps, label };
}

export function start(ctx) {
  const configured = ctx.config.program;
  // The operator's own list, or the stand-in run with this same Node.
  const program = Array.isArray(configured) && configured.length > 0 && configured.every((p) => typeof p === "string") ? configured : [process.execPath, join(HERE, "program.mjs")];
  const maxSeconds = typeof ctx.config.maxSeconds === "number" && ctx.config.maxSeconds > 0 ? ctx.config.maxSeconds : 60;
  const stepMs = typeof ctx.config.stepMs === "number" ? ctx.config.stepMs : undefined;

  /** The run in progress, or null. */
  let running = null;

  const tell = (job, state, extra = {}) => ctx.visitors.publish("progress", { job, state, ...extra }).catch((e) => ctx.log.warn("could not tell visitors", { code: e.code }));

  function run(job, parameters) {
    const child = spawn(program[0], program.slice(1), { stdio: ["pipe", "pipe", "ignore"], shell: false, windowsHide: true });
    running = { job, child };
    let output = 0;
    let pending = "";
    let result;
    let failed = null;
    const timer = setTimeout(() => {
      failed = "took too long";
      child.kill("SIGKILL");
    }, maxSeconds * 1000);

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (text) => {
      output += Buffer.byteLength(text);
      if (output > MAX_OUTPUT_BYTES) {
        failed = "printed too much";
        child.kill("SIGKILL");
        return;
      }
      pending += text;
      let end;
      while ((end = pending.indexOf("\n")) >= 0) {
        const line = pending.slice(0, end);
        pending = pending.slice(end + 1);
        let said;
        try {
          said = JSON.parse(line);
        } catch {
          continue;
        }
        if (said && typeof said.done === "number") void tell(job, "running", { done: Math.max(0, Math.min(1, said.done)) });
        if (said && "result" in said) result = said.result;
      }
    });
    child.on("error", (e) => {
      failed = `could not start: ${e.message}`;
    });
    child.on("close", async (code) => {
      clearTimeout(timer);
      try {
        if (failed || code !== 0 || result === undefined) {
          await tell(job, "failed", { reason: failed ?? `the program exited ${code}` });
          return;
        }
        const file = await ctx.files.put(`${job}.json`, Buffer.from(JSON.stringify({ job, parameters, result })), "json");
        await tell(job, "finished", { done: 1, file: file.ref });
      } catch (e) {
        ctx.log.error("could not publish the result", { code: e.code, message: e.message });
        await tell(job, "failed", { reason: "the result could not be published" });
      } finally {
        running = null;
      }
    });
    // The visitor's parameters go in as data, on standard input, and the stream is closed.
    child.stdin.on("error", () => {});
    child.stdin.end(`${JSON.stringify({ ...parameters, ...(stepMs === undefined ? {} : { stepMs }) })}\n`);
  }

  ctx.requests.handle("start", (request) => {
    if (running) return { status: 429, body: { reason: "busy", job: running.job } };
    const job = randomBytes(8).toString("hex");
    // Who started it stays here: the result is a file anyone can read, for good.
    ctx.log.info("run started", { job, by: request.principal });
    run(job, parametersOf(request.body));
    void tell(job, "running", { done: 0 });
    return { status: 202, body: { job } };
  });

  ctx.requests.handle("status", () => ({ status: 200, body: running ? { running: true, job: running.job } : { running: false } }));

  stopRun = () => running?.child.kill("SIGKILL");
}

let stopRun = () => {};

/** The host is stopping the plugin: the run goes with it. */
export function stop() {
  stopRun();
}
