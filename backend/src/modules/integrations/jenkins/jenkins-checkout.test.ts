import { afterEach, expect, it, vi } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import { prepareCheckout } from "./jenkins-checkout.js";
import { getJenkinsfileReadiness } from "./jenkins-checkout.js";

const sha = "a".repeat(40);
const creds = {repo:"owner/repo",token:"existing-project-token"};
const branch = {repo:{id:7},sha,ref:"main"};
function mock(visibility="public", changed=false) {
  const fetcher = vi.fn(async (url:string, init:RequestInit) => {
    const path = new URL(url).pathname;
    let value:unknown;
    if (path.endsWith("/installation")) value = {id:5};
    else if (path.endsWith("/access_tokens")) {
      expect(JSON.parse(String(init.body))).toEqual({repository_ids:[7], permissions:{contents:"read"}});
      value = {token:"installation-token"};
    } else if (path.includes("/git/trees/")) value = {tree:[{path:"Jenkinsfile", mode:"100644", sha:"trusted"}]};
    else if (path.includes("/git/blobs/")) value = {encoding:"utf-8",content:"pipeline { agent any; stages { stage('Test') { steps { echo 'test' } } } }"};
    else if (path.includes("/pulls/1/files")) value = changed ? [{filename:"Jenkinsfile",status:"modified"}] : [];
    else if (path.includes("/pulls/")) value = {state:"open",head:branch,base:branch};
    else value = {id:7,default_branch:"main",visibility};
    return Response.json(value);
  });
  vi.stubGlobal("fetch",fetcher);
  return fetcher;
}
afterEach(() => vi.unstubAllGlobals());
it("public checkouts do not mint credentials", async () => {
  const fetcher = mock();
  expect(await prepareCheckout(creds,1,sha,{})).toEqual({repo:creds.repo,token:null});
  expect(fetcher).toHaveBeenCalledTimes(5);
});
it("rejects an unreviewed pipeline before issuing credentials", async () => {
  mock("private",true);
  await expect(prepareCheckout(creds,1,sha,{})).rejects.toThrow("This pull request changes Jenkinsfile");
});
it("binds the private token to one repository and read-only contents", async () => {
  mock("private");
  const key = generateKeyPairSync("rsa",{modulusLength:2048}).privateKey.export({format:"pem",type:"pkcs8"}).toString();
  expect(await prepareCheckout(creds,1,sha,{key,id:"1",slug:"bankai"})).toEqual({repo:creds.repo,token:"installation-token"});
});
it("refuses stale PR heads before checkout", async () => {
  mock();
  await expect(prepareCheckout(creds,1,"b".repeat(40),{})).rejects.toThrow("current");
});
it("marks missing or invalid Jenkinsfiles as not ready", () => {
  const validate = (value:string) => value.includes("pipeline") ? null : "invalid syntax";
  expect(getJenkinsfileReadiness(null,"main",validate).ready).toBe(false);
  expect(getJenkinsfileReadiness("bad","main",validate).ready).toBe(false);
  expect(getJenkinsfileReadiness("pipeline{}","main",validate).ready).toBe(true);
});

it("says when the default branch cannot produce the image deployment verification needs", async () => {
  const { getImageBuildReadiness } = await import("./jenkins-checkout.js");
  const { buildJenkinsfile } = await import("./jenkinsfile-generator.js");
  const plan = {steps:[{stage:"Test" as const, command:"./mvnw -B -ntp test"}], summary:"s", assumptions:[]};
  const withStage = buildJenkinsfile(plan, true);
  expect(getImageBuildReadiness(withStage, true, "main")).toEqual({ready:true, message:"main can build the image deployment verification needs."});
  expect(getImageBuildReadiness(withStage, false, "main").message).toMatch(/Add a Dockerfile/);
  expect(getImageBuildReadiness(buildJenkinsfile(plan, false), true, "main").message).toMatch(/publish stage/);
  expect(getImageBuildReadiness(null, true, "main").ready).toBe(false);
});
