import { expect,it } from 'vitest';
import { deploymentConfigSchema } from './jenkins-settings.controller.js';
const base={enabled:true,verificationEnabled:true,environment:'staging',jobUrl:'https://jenkins.example/job/deploy',parameters:{PORT:'8080'}};
it('accepts saved deployment settings without secret values',()=>expect(deploymentConfigSchema.safeParse(base).success).toBe(true));
it('rejects credential-bearing URLs and secret parameters',()=>{
  expect(deploymentConfigSchema.safeParse({...base,jobUrl:'https://user:password@jenkins.example/job/deploy'}).success).toBe(false);
  expect(deploymentConfigSchema.safeParse({...base,parameters:{ACCESS_TOKEN:'sensitive'}}).success).toBe(false);
  expect(deploymentConfigSchema.safeParse({...base,jobUrl:'javascript:alert(1)'}).success).toBe(false);
});
