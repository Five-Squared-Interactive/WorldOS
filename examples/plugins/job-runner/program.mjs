// Copyright (c) 2019-2026 Five Squared Interactive
// SPDX-License-Identifier: MIT

/**
 * A stand-in for a native program, for the job-runner sample: it reads one
 * line of JSON parameters from standard input, counts through `steps` steps
 * saying how far it is, and prints a result. A real tool takes its place
 * through the plugin's `program` setting and speaks the same lines.
 */
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => (input += d));
process.stdin.on("end", async () => {
  const p = JSON.parse(input.split("\n")[0] || "{}");
  const steps = Number.isInteger(p.steps) ? p.steps : 5;
  const stepMs = typeof p.stepMs === "number" ? p.stepMs : 200;
  let sum = 0;
  for (let i = 1; i <= steps; i++) {
    await new Promise((ok) => setTimeout(ok, stepMs));
    sum += i;
    process.stdout.write(`${JSON.stringify({ done: i / steps })}\n`);
  }
  process.stdout.write(`${JSON.stringify({ result: { label: p.label ?? "", steps, sum } })}\n`);
});
