import { beforeEach,expect,it,vi } from "vitest";
const mocks=vi.hoisted(()=>({rpc:vi.fn(),from:vi.fn(),github:vi.fn(),jira:vi.fn(),issue:vi.fn(),comment:vi.fn(),pr:vi.fn(),token:vi.fn()}));
vi.mock('./supabase.js',()=>({supabaseAdmin:{rpc:mocks.rpc,from:mocks.from}}));
vi.mock('./ticketing.js',()=>({loadGithubCreds:mocks.github,loadJiraCreds:mocks.jira}));
vi.mock('./jira.js',()=>({upsertPipelineEvidenceComment:mocks.issue}));
vi.mock('./github.js',()=>({getPullRequest:mocks.pr,upsertJenkinsEvidenceComment:mocks.comment}));
vi.mock('./github-app-token.js',()=>({issueRepositoryAppToken:mocks.token}));
vi.mock('./logger.js',()=>({logger:{warn:vi.fn()}}));
import { deliverNextPipelineEvidence } from './jenkins-evidence-delivery.js';
const payload={ticketId:'11111111-1111-4111-8111-111111111111',pr:1,sha:'a'.repeat(40),markdown:'Evidence',conclusion:'success',issueKey:'TEST-1'};
let updates:Record<string,unknown>[];
beforeEach(()=>{
  vi.resetAllMocks();updates=[];
  const query:{update:(value:Record<string,unknown>)=>unknown;eq:()=>unknown;then:(resolve:(value:unknown)=>unknown)=>unknown}={
    update:value=>{updates.push(value);return query;},eq:()=>query,then:resolve=>resolve({error:null})};
  mocks.from.mockReturnValue(query);
});
it('retries failed Jira evidence independently of GitHub or deployment',async()=>{
  mocks.rpc.mockResolvedValue({data:[{id:'delivery',run_id:'run',project_id:'project',destination:'jira',payload,payload_hash:'hash',lease_token:'lease',attempts:1}],error:null});
  mocks.jira.mockResolvedValue({creds:{site:'example.atlassian.net'}});
  mocks.issue.mockRejectedValue(new Error('Jira unavailable'));
  expect(await deliverNextPipelineEvidence()).toBe(true);
  expect(updates[0]).toMatchObject({status:'failed',lease_token:null,last_error:'Jira unavailable'});
  expect(mocks.github).not.toHaveBeenCalled();
  expect(mocks.rpc).toHaveBeenCalledTimes(1);
});
it('persists the reconciled external ID after successful delivery',async()=>{
  mocks.rpc.mockResolvedValue({data:[{id:'delivery',run_id:'run',project_id:'project',destination:'jira',payload,payload_hash:'hash',lease_token:'lease',attempts:2}],error:null});
  mocks.jira.mockResolvedValue({creds:{site:'example.atlassian.net'}});
  mocks.issue.mockResolvedValue({external_id:'123',external_url:'https://example.atlassian.net/browse/TEST-1'});
  await deliverNextPipelineEvidence();
  expect(updates[0]).toMatchObject({status:'published',external_id:'123',last_error:null});
});
it('does no provider work when another worker owns all deliveries',async()=>{
  mocks.rpc.mockResolvedValue({data:[],error:null});
  expect(await deliverNextPipelineEvidence()).toBe(false);
  expect(mocks.from).not.toHaveBeenCalled();
  expect(mocks.jira).not.toHaveBeenCalled();
});
