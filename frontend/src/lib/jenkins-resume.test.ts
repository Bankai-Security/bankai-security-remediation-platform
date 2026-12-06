import { expect, it } from "vitest";
import { resumedJobUrl } from "./jenkins-resume";
const scope = "https://jenkins.test/ci/job/repo";
it("resumes the saved build in either a pinned job or an existing multibranch child", () => {
  expect(resumedJobUrl(scope, scope+"/job/PR-5/12")).toBe(scope+"/job/PR-5/");
  expect(resumedJobUrl(scope, scope+"/2/")).toBe(scope+"/");
});
it("rejects unrelated or malformed saved build URLs", () => {
  for (const url of [scope+"-other/2",scope+"/config.xml",scope+"/1/api/json",scope.replace(".test",".other")+"/3"])
    expect(resumedJobUrl(scope,url)).toBeNull();
});
