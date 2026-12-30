import { once } from "node:events";
import { request } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { proxySettings, scanFirewall, scanProxy } from "./scan-network.js";

const { server, refused } = scanProxy(new Set(["allowed.test"]));
const port = async () => { if (!server.listening) { server.listen(0, "127.0.0.1"); await once(server, "listening"); } return (server.address() as AddressInfo).port; };
const user = (name: string) => `Proxy-Authorization: Basic ${Buffer.from(`${name}:scan`).toString("base64")}\r\n`;
const ask = async (target: string, header = user("trivy")) => {
  const socket = connect(await port(), "127.0.0.1");
  socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: x\r\n${header}\r\n`);
  const [answer] = await once(socket, "data") as [Buffer];
  socket.destroy();
  return answer.toString().split("\r\n")[0];
};
afterEach(() => { server.close(); for (const name of Object.keys(refused)) delete refused[name]; });

describe("a scan's proxy", () => {
  it("refuses other hosts, other ports and names that only look alike, and notes who asked", async () => {
    for (const target of ["evil.test:443", "allowed.test:22", "allowed.test.evil.test:443", "ALLOWED.test:443", "169.254.169.254:443", "[::1]:443", "allowed.test"]) expect(await ask(target)).toBe("HTTP/1.1 403 Forbidden");
    expect(await ask("other.test:443", "")).toContain("403");
    expect(refused.trivy).toEqual(expect.arrayContaining(["evil.test", "allowed.test", "169.254.169.254"]));
    expect(refused.unknown).toEqual(["other.test"]);
  });

  it("refuses requests without HTTPS, also to an allowed host", async () => {
    const call = request({ host: "127.0.0.1", port: await port(), path: "http://allowed.test/x", headers: { "Proxy-Authorization": `Basic ${Buffer.from("osv:scan").toString("base64")}` } });
    call.end();
    const [response] = await once(call, "response");
    expect(response.statusCode).toBe(403);
    response.resume();
    expect(refused).toEqual({ osv: ["allowed.test"] });
  });

  it("keeps a flood of names and strange names small", async () => {
    for (let index = 0; index < 25; index++) await ask(`h${index}.test:443`);
    expect(refused.trivy).toHaveLength(20);
    await ask("under_score:443", user("__proto__"));
    expect(refused.unknown).toEqual(["an unreadable address"]);
    await ask("h.test:443", user("constructor"));
    expect(refused.constructor).toEqual(["h.test"]);
  });
});

describe("a scan's network settings", () => {
  it("lets the scan's user reach the proxy only", () => {
    const rules = scanFirewall(10001).split("\n").filter((line) => line.includes("skuid"));
    expect(rules.map((line) => line.trim())).toEqual(["meta skuid 10001 ip daddr 127.0.0.1 tcp dport 3128 accept", "meta skuid 10001 drop"]);
  });

  it("names the scanner, wins over an .npmrc, and changes nothing outside a sandbox", () => {
    expect(proxySettings("osv-scanner", "127.0.0.1:3128")).toMatchObject({ HTTPS_PROXY: "http://osv:scan@127.0.0.1:3128" });
    expect(proxySettings("npm", "127.0.0.1:3128")).toMatchObject({ NPM_CONFIG_HTTPS_PROXY: "http://npm-audit:scan@127.0.0.1:3128", NPM_CONFIG_NOPROXY: "localhost" });
    expect(proxySettings("trivy", undefined)).toEqual({});
  });
});
