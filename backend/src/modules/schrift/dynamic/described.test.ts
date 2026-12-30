import { describe, expect, it } from "vitest";
import { besideAddress, readDescriptions } from "./described.js";
import type { Route } from "./requests.js";

const code = (method: string, path: string, inputs: Route["inputs"] = []): Route => ({ method, path, file: "a.js", line: 1, inputs });
const document = (routes: Array<{ method: string; path: string; query?: string[]; body?: string[] }>, base = "") => ({ from: "openapi.yaml", base, routes: routes.map((route) => ({ query: [], body: [], ...route })) });
const read = (documents: unknown[], routes: Route[] = []) => readDescriptions({ documents, unreadable: [], cut: false }, routes)!;

describe("an app's own description", () => {
  it("adds inputs to a route that the code shows, whatever its placeholders are called", () => {
    const { routes, candidates } = read([document([{ method: "GET", path: "/users/{userId}", query: ["full", "q"] }], "/api/")], [code("GET", "/api/users/:id", [{ name: "q", in: "query" }])]);
    expect(routes).toEqual([code("GET", "/api/users/:id", [{ name: "q", in: "query" }, { name: "full", in: "query" }])]);
    expect(candidates).toEqual([]);
  });

  it("offers other routes with and without the base address, once", () => {
    const { candidates } = read([document([{ method: "POST", path: "/orders", body: ["name"] }], "/v2"), document([{ method: "POST", path: "/orders" }], "/v2")], [code("GET", "/orders")]);
    expect(candidates.map((candidate) => candidate.map(({ path }) => path))).toEqual([["/v2/orders", "/orders"]]);
    expect(candidates[0]![0]).toMatchObject({ file: null, line: null, inputs: [{ name: "name", in: "body" }] });
  });

  it("leaves out what cannot be an address, and says when there is too much", () => {
    expect(read([document([{ method: "TRACE", path: "/a" }, { method: "GET", path: "http://other/" }, { method: "GET", path: "/a\r\nX: y" }])]).candidates).toEqual([]);
    const many = read([document(Array.from({ length: 201 }, (_, index) => ({ method: "GET", path: `/r${index}` })))]);
    expect([many.candidates.length, many.cut]).toEqual([200, true]);
    expect(readDescriptions("nothing", [])).toBeNull();
  });

  it("names an address beside a route that the route itself does not answer", () => {
    expect(["/api/users/{id}", "/api/users", "/:id", "/"].map(besideAddress)).toEqual(["/api/bankai-no-such-address/1", "/api/bankai-no-such-address", "/bankai-no-such-address/1/1", "/bankai-no-such-address/1/1"]);
  });
});
