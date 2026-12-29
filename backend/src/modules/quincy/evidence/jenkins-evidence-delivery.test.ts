import { afterEach,beforeEach,expect,it,vi } from "vitest";
const mocks=vi.hoisted(()=>({rpc:vi.fn(),from:vi.fn(),github:vi.fn(),jira:vi.fn(),issue:vi.fn(),comment:vi.fn(),pr:vi.fn(),token:vi.fn(),appCreds:vi.fn()}));
vi.mock('../../../lib/supabase.js',()=>({supabaseAdmin:{rpc:mocks.rpc,from:mocks.from}}));
vi.mock('../../integrations/github/credentials.js',()=>({loadGithubCreds:mocks.github}));
vi.mock('../../integrations/jira/credentials.js',()=>({loadJiraCreds:mocks.jira}));
vi.mock('../../integrations/jira/jira.js',()=>({upsertPipelineEvidenceComment:mocks.issue}));
vi.mock('../../integrations/github/github.js',()=>({getPullRequest:mocks.pr,upsertJenkinsEvidenceComment:mocks.comment}));
vi.mock('../../integrations/github/github-app-token.js',()=>({issueRepositoryAppToken:mocks.token,issueRepositoryAppCredentials:mocks.appCreds}));
vi.mock('../../../lib/logger.js',()=>({logger:{warn:vi.fn()}}));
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

function githubDelivery(headSha:string){
  mocks.rpc.mockResolvedValue({data:[{id:'delivery',run_id:'run',project_id:'project',destination:'github',payload,payload_hash:'hash',lease_token:'lease',attempts:0}],error:null});
  mocks.github.mockResolvedValue({creds:{repo:'o/r',token:'oauth'}});
  mocks.token.mockResolvedValue({repository:{full_name:'o/r'},token:'checks-token'});
  mocks.appCreds.mockResolvedValue({creds:{repo:'o/r',token:'issues-token'},authorLogin:'bankai[bot]'});
  mocks.pr.mockResolvedValue({state:'open',headSha});
  mocks.comment.mockResolvedValue('https://github.com/o/r/pull/1#issuecomment-9');
  vi.stubGlobal('fetch',vi.fn(async(_url:string,init?:RequestInit)=>new Response(JSON.stringify(
    init?.method==='POST'?{id:5,html_url:'https://github.com/o/r/runs/5'}:{check_runs:[]}),{status:200})));
}
afterEach(()=>vi.unstubAllGlobals());
it('posts the evidence as a pull request comment alongside the check',async()=>{
  githubDelivery('a'.repeat(40));
  await deliverNextPipelineEvidence();
  expect(mocks.comment).toHaveBeenCalledWith({repo:'o/r',token:'issues-token'},1,'Evidence','bankai[bot]');
  expect(updates[0]).toMatchObject({status:'published',external_id:'5'});
});
it('leaves the pull request comment alone for a superseded revision',async()=>{
  githubDelivery('b'.repeat(40));
  await deliverNextPipelineEvidence();
  expect(mocks.comment).not.toHaveBeenCalled();
  expect(updates[0]).toMatchObject({status:'published'});
});
