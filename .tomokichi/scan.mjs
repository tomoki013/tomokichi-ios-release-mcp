// Zero dependencies. Only detect obvious accidental additions. No secret value or diff in the log.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { commit, guard } from "./contract.mjs";

const delta = process.env.GITHUB_EVENT_PATH;
const pr = delta && JSON.parse(readFileSync(delta)).pull_request;
const base = pr?.base?.sha ?? process.argv[2],
  head = pr?.head?.sha ?? process.argv[3];
guard(commit(base) && commit(head) && base !== head, "NO_PR_RANGE");
const run = (...a) =>
  execFileSync("git", a, { encoding: "utf8", timeout: 10000, maxBuffer: 10000000, stdio: ["ignore", "pipe", "pipe"] });
if (pr)
  guard(
    process.env.GITHUB_EVENT_NAME === "pull_request" &&
      run("rev-parse", "HEAD").trim() === process.env.GITHUB_SHA &&
      run("rev-list", "--parents", "-n", "1", "HEAD").trim() === [process.env.GITHUB_SHA, base, head].join(" "),
    "SHA_DRIFT"
  );
const diff = run("diff", "--no-ext-diff", "--no-textconv", "--no-color", "--unified=0", base, pr ? "HEAD" : head);
const deny =
  /(?:-----BEGIN [A-Z ]*PRIVATE KEY-----|gh[pousr]_[a-zA-Z0-9]{30,}|github_pat_[a-zA-Z0-9_]{45,}|AKIA[A-Z0-9]{16}|(?:secret|password|api[_-]?key|token)\s*[:=]\s*["'][A-Za-z0-9._/+=-]{22,}["'])/i;
guard(diff.length > 0, "BINARY_OR_EMPTY_REVIEW");
// A binary has no added lines to read. Only a raster image whose bytes match its extension may pass,
// and its bytes are searched as well. Every other binary still stops for review.
const target = pr ? "HEAD" : head;
const image = {
  png: (b) => b.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")),
  jpg: (b) => b.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex")),
  gif: (b) => /^GIF8[79]a$/.test(b.toString("latin1", 0, 6)),
  webp: (b) => b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP",
  avif: (b) => /^ftypavi[fs]$/.test(b.toString("latin1", 4, 12)),
  ico: (b) => b.subarray(0, 4).equals(Buffer.from("00000100", "hex")),
};
image.jpeg = image.jpg;
const list = (...a) =>
  run("diff", "--no-ext-diff", "--no-textconv", "--no-renames", "-z", ...a, base, target).split("\0");
const removed = new Set(list("--name-only", "--diff-filter=D"));
const binaries = list("--numstat")
  .filter((l) => l.startsWith("-\t-\t"))
  .map((l) => l.slice(4));
guard(binaries.length >= (diff.match(/^Binary files .* differ$/gm) ?? []).length, "BINARY_OR_EMPTY_REVIEW");
for (const path of binaries) {
  const matches = image[/\.([a-z]+)$/i.exec(path)?.[1].toLowerCase()];
  guard(matches, "BINARY_OR_EMPTY_REVIEW");
  if (removed.has(path)) continue;
  const entry = run("ls-tree", "-z", target, "--", ":(literal)" + path);
  const blob = /^100(?:644|755) blob ([a-f0-9]+)\t/.exec(entry)?.[1];
  guard(blob, "BINARY_OR_EMPTY_REVIEW");
  const bytes = execFileSync("git", ["cat-file", "blob", blob], { timeout: 10000, maxBuffer: 10000000 });
  guard(matches(bytes), "BINARY_OR_EMPTY_REVIEW");
  guard(!deny.test(bytes.toString("latin1")), "SENSITIVE_ADDITION_REVIEW");
}
guard(
  !diff.split("\n").some((l) => l.startsWith("+") && !l.startsWith("+++ ") && deny.test(l.slice(1))),
  "SENSITIVE_ADDITION_REVIEW"
);
console.log("Basic added-text signature scan completed");
