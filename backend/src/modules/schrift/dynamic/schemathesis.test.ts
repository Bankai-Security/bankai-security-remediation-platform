import { describe, expect, it } from "vitest";
import type { Route } from "./requests.js";
import { openApi, problemsOf, readSchemathesis } from "./schemathesis.js";

const route = (method: string, path: string, inputs: Route["inputs"] = [], line = 1): Route => ({ method, path, file: "a.js", line, inputs });
const summary = (extra: object = {}) => JSON.stringify({ stop_reason: "completed", complete: true, operations: { selected: 2, tested: 2 }, errors: [], ...extra });
const failure = (method: string, path: string, url: string, body = "") => ({ method, path, url, contentType: null, body, status: 500, answer: "TypeError\u0000" });
const report = (...failures: object[]) => JSON.stringify({ cut: false, failures });

describe("the description of an app's routes", () => {
  it("names each address, its placeholders and its inputs once", () => {
    const { paths } = JSON.parse(openApi([route("GET", "/users/:id", [{ name: "q", in: "query" }, { name: "q", in: "query" }]), route("GET", "/users/<int:other>"), route("ALL", "/any"), route("POST", "/orders", [{ name: "name", in: "body" }]), route("OPTIONS", "/x")]));
    expect(Object.keys(paths)).toEqual(["/users/{p1}", "/any", "/orders"]);
    expect(paths["/users/{p1}"].get.parameters.map((item: { name: string; in: string }) => [item.name, item.in])).toEqual([["p1", "path"], ["q", "query"]]);
    expect(Object.keys(paths["/any"])).toEqual(["get", "post"]);
    expect(paths["/orders"].post.requestBody.content["application/json"].schema.properties).toEqual({ name: { type: "string" } });
  });
});

describe("Schemathesis's reports", () => {
  const routes = [route("GET", "/users/:id", [], 7), route("POST", "/orders", [], 9)];
  const read = (ended: string, found: string, isShared: (body: string) => boolean = () => false) => {
    const { failures, unfinished } = readSchemathesis(ended, found);
    return { unfinished, ...problemsOf(failures, new Set(failures.filter((failure) => isShared(failure.body))), ".", routes) };
  };

  it("points a server error at its route, the same way each time", () => {
    const first = read(summary(), report(failure("GET", "/users/{p1}", "http://app:3000/users/%F3"), failure("POST", "/orders", "http://app:3000/orders", '{"name": {}}')));
    expect(first.unfinished).toBeNull();
    expect(first.problems).toHaveLength(2);
    expect(first.problems).toContainEqual(expect.objectContaining({ path: "/users/:id", line: 7, attack: "GET /users/%F3", evidence: "500 TypeError", severity: "Low" }));
    expect(first.problems).toContainEqual(expect.objectContaining({ path: "/orders", line: 9, attack: 'POST /orders\n{"name": {}}' }));
    const later = read(summary(), report(failure("POST", "/orders", "http://app:3000/orders", '{"name": null}'), failure("GET", "/users/{p1}", "http://app:3000/users/x")));
    expect(later.problems.map((problem) => problem.fingerprint)).toEqual(first.problems.map((problem) => problem.fingerprint));
  });

  it("reports what happens at any address once, and keeps a route's own error", () => {
    const found = report(failure("POST", "/orders", "http://app:3000/orders", "#"), failure("POST", "/orders", "http://app:3000/orders", '{"name": {}}'), failure("PUT", "/other", "http://app:3000/other", "#"));
    const { problems } = read(summary(), found, (body) => body === "#");
    expect(problems).toHaveLength(2);
    expect(problems).toContainEqual(expect.objectContaining({ path: "any address", file: null, line: null, attack: "POST /orders\n#", places: 2 }));
    expect(problems).toContainEqual(expect.objectContaining({ path: "/orders", line: 9, attack: 'POST /orders\n{"name": {}}', places: 1 }));
  });

  it.each([
    ["the app crashed", { stop_reason: "server_unavailable", operations: { selected: 2, tested: 1 } }, "stopped answering"],
    ["it was interrupted", { stop_reason: "interrupted" }, "ran out of time"],
    ["a route was not tried", { operations: { selected: 2, tested: 1 } }, "ran out of time"],
    ["an answer was missing", { errors: [{ title: "Network Error" }] }, "got no answer"],
  ])("does not believe that it is complete when %s", (_name, extra, reason) => {
    expect(read(summary(extra), report()).unfinished).toContain(reason);
  });

  it("says when a part of the record could not be read", () => {
    expect(read(summary(), JSON.stringify({ cut: true, failures: [] })).unfinished).toContain("could not be read");
  });

  it("refuses a report it does not understand", () => {
    expect(() => read(summary(), "{}")).toThrow("could not be read");
    expect(() => read("", report())).toThrow("could not be read");
  });
});
