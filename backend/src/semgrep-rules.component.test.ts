import { GenericContainer } from "testcontainers";
import { expect, it } from "vitest";
import { semgrepArgs } from "./modules/schrift/static/semgrep.js";

const image = process.env.BANKAI_TEST_IMAGE ?? "bankai-backend-component:phase2";

// A line that must be reported ends with the rule's name. Every other line must stay quiet.
const files = {
  "cases.js": `const { exec, execFile } = require("child_process");
const cp = require("node:child_process");
app.get("/a", (req, res) => { exec(\`ping \${req.query.host}\`); }); // bankai.javascript-command-injection
app.get("/b", (req, res) => { const h = req.body.h; cp.execSync("ping " + h); }); // bankai.javascript-command-injection
app.get("/c", (req, res) => { execFile("ping", [req.query.host]); });
app.get("/d", (req, res) => { exec("ping " + Number(req.query.n)); });
app.get("/e", (req, res) => { /x/.exec(req.query.host); });
app.get("/f", (req, res) => { db.query("SELECT a FROM t WHERE id = '" + req.params.id + "'"); }); // bankai.javascript-sql-injection
app.get("/g", (req, res) => { const s = \`SELECT a FROM t ORDER BY \${req.query.s || "id"}\`; db.query(s); }); // bankai.javascript-sql-injection
app.get("/h", (req, res) => { let s = "SELECT a FROM t"; s += " WHERE b = " + req.query.b; db.query(s); }); // bankai.javascript-sql-injection
app.get("/i", (req, res) => { db.query("SELECT a FROM t WHERE id = ?", [req.params.id]); });
app.get("/j", (req, res) => { client.query(req.body); });
app.get("/k", (req, res) => { db.query("SELECT a FROM t LIMIT " + parseInt(req.query.n)); });
`,
  "cases.ts": `import { exec } from "node:child_process";
export const a = (req: Request) => { exec(\`ls \${req.query.dir}\`); }; // bankai.javascript-command-injection
export const b = (req: Request, pool: Pool) => pool.execute(\`UPDATE t SET a = 1 WHERE id = \${req.body.id}\`); // bankai.javascript-sql-injection
`,
  "cases.py": `from flask import redirect, request, url_for
import flask
def a(): return redirect(request.args.get("to", "/"))  # bankai.python-flask-open-redirect
def b():
    to = request.form["next"]
    return flask.redirect(to)  # bankai.python-flask-open-redirect
def c(): return redirect(url_for("home", q=request.args.get("q")))
def d(): return redirect("/home")
def e(): return eval(request.args["x"])  # gitlab.python_eval_rule-eval
`,
};

it("the image finds what the rules promise, offline, with the names stored in fingerprints", async () => {
  const container = await new GenericContainer(image)
    .withNetworkMode("none")
    .withCopyContentToContainer(Object.entries(files).map(([name, content]) => ({ content, target: `/tmp/repo/${name}` })))
    .withCommand(["sleep", "300"])
    .start();
  try {
    const result = await container.exec(["semgrep", ...semgrepArgs("/tmp/repo")], { workingDir: "/app/semgrep-rules" });
    const report = JSON.parse(result.stdout) as { errors: unknown[]; results: Array<{ check_id: string; path: string; start: { line: number } }> };
    expect(report.errors).toEqual([]);
    const expected = Object.entries(files).flatMap(([name, content]) => content.split("\n").flatMap((line, index) => {
      const rule = /(?:\/\/|#) ((?:bankai|gitlab)\.\S+)$/.exec(line)?.[1];
      return rule ? [`${name}:${index + 1} ${rule}`] : [];
    }));
    const found = report.results.map((item) => `${item.path.split("/").at(-1)}:${item.start.line} ${item.check_id}`);
    expect(found.filter((item) => item.includes(" bankai.") || expected.includes(item)).sort()).toEqual(expected.sort());
  } finally { await container.stop(); }
}, 120_000);
