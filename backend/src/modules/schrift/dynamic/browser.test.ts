import { describe, expect, it } from "vitest";
import { answers, browserProblems, readBrowser } from "./browser.js";
import type { Route } from "./requests.js";

const route = (method: string, path: string): Route => ({ method, path, file: "a.js", line: 4, inputs: [] });
const found = (path: string, input: string | null, fromServer = false) => ({ path, input, sent: `${path}?x`, fromServer });

describe("what a browser saw", () => {
  it.each([
    ["GET", "/users/:id", "GET", "/users/17", true], ["GET", "/users/:id", "GET", "/users/17/", true], ["ALL", "/a.b", "POST", "/a.b", true],
    ["GET", "/users/:id", "GET", "/users/17/posts", false], ["GET", "/a.b", "GET", "/axb", false], ["GET", "/users/:id", "POST", "/users/17", false], ["GET", "/", "GET", "/", true],
  ])("%s %s and a request %s %s: %s", (method, path, asked, address, expected) => { expect(answers(route(method, path), asked, address)).toBe(expected); });

  it("reports each address and input once, and blames the route only for what the server wrote", () => {
    const problems = browserProblems([found("/users/1", "q", true), found("/users/2", "q", true), found("/home", null)], ".", [route("GET", "/users/:id")]);
    expect(problems).toHaveLength(2);
    expect(problems.find(({ path }) => path === "/users/:id")).toMatchObject({ input: "q", places: 2, file: "a.js", line: 4, severity: "High", cwe: "CWE-79" });
    expect(problems.find(({ path }) => path === "/home")).toMatchObject({ input: "the part after #", file: null, line: null });
    expect(browserProblems([found("/home", null)], "other", [])[0]!.fingerprint).not.toBe(problems.find(({ path }) => path === "/home")!.fingerprint);
  });

  it("refuses a report of another form", () => { expect(() => readBrowser('{"finished":true}')).toThrow("could not be read"); });
});
