/** Install on a trusted, dedicated Docker deployment agent, outside PR checkout.
 * The agent owns registry access. No PR shell commands execute on this agent. */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { writeFile } from 'node:fs/promises';
const exec = promisify(execFile);
const required = name => { const value=process.env[name]; if (!value) throw new Error(`${name} is required`); return value; };
const sha=required('BANKAI_COMMIT_SHA'),image=required('BANKAI_ARTIFACT_URI'),digest=required('BANKAI_ARTIFACT_DIGEST');
const environment=required('BANKAI_ENVIRONMENT'),runId=required('BANKAI_RUN_ID');
const hostPort=Number(required('BANKAI_HOST_PORT')),containerPort=Number(required('BANKAI_CONTAINER_PORT'));
if (!/^[a-f0-9]{40}$/.test(sha) || !/^sha256:[a-f0-9]{64}$/.test(digest)
  || !/^[a-z0-9][a-z0-9.:-]*\/[a-z0-9][a-z0-9/_.-]*@sha256:[a-f0-9]{64}$/.test(image) || !image.endsWith(`@${digest}`)
  || !/^[a-zA-Z0-9_-]{1,80}$/.test(environment) || !/^[a-zA-Z0-9-]{1,80}$/.test(runId)
  || ![hostPort,containerPort].every(port=>Number.isInteger(port)&&port>=1024&&port<=65535)) throw new Error('Invalid deployment identity or ports');
const allowedRegistry=required('BANKAI_ALLOWED_REGISTRY');
if (image.split('/')[0]!==allowedRegistry) throw new Error('Artifact registry is not approved for this environment');
const name=`bankai-${environment}-${runId}`;
const docker=async (...args)=>(await exec('docker',args,{timeout:120000,maxBuffer:1024*1024})).stdout.trim();
const inspect=async target=>JSON.parse(await docker('inspect',target))[0];
let deploymentOutcome='failed';
let observedCommitSha=null,observedArtifactDigest=null;
const checks=[];
try {
  await docker('pull',image);
  const imageInfo=JSON.parse(await docker('image','inspect',image))[0];
  if (!imageInfo.RepoDigests?.includes(image)) throw new Error('Registry digest does not match the requested artifact');
  let existing;
  try { existing=await inspect(name); } catch { /* Creation below is exclusive and never overwrites another deployment. */ }
  if (existing) {
    if (existing.Config?.Labels?.['bankai.run-id']!==runId || existing.Image!==imageInfo.Id) throw new Error('Existing deployment identity differs');
    if (!existing.State?.Running) await docker('start',name);
  } else {
    await docker('run','--detach','--name',name,'--label',`bankai.run-id=${runId}`,
      '--label',`bankai.environment=${environment}`,'--read-only','--cap-drop=ALL',
      '--security-opt','no-new-privileges','--memory','512m','--cpus','1','--pids-limit','128',
      '--user','65532:65532','--tmpfs','/tmp:rw,noexec,nosuid,size=64m',
      '--publish',`127.0.0.1:${hostPort}:${containerPort}`,image);
  }
  const deployed=await inspect(name);
  if (!deployed.State?.Running || deployed.Image!==imageInfo.Id) throw new Error('Docker reports a different or stopped artifact');
  observedArtifactDigest=digest;
  // Read the immutable image metadata, not a pipeline parameter echoed back.
  observedCommitSha=imageInfo.Config?.Labels?.['org.opencontainers.image.revision'];
  if (observedCommitSha!==sha) throw new Error('The deployed image revision label differs from the verified CI revision');
  deploymentOutcome='passed';
  checks.push({name:'Running container image digest',passed:true});
  const healthPath=process.env.BANKAI_HEALTH_PATH||'/health';
  if (!/^\/[a-zA-Z0-9/_-]*$/.test(healthPath)) throw new Error('Invalid health-check path');
  let healthy=false;
  for(let attempt=0;attempt<20;attempt++) {
    try { const response=await fetch(`http://127.0.0.1:${hostPort}${healthPath}`,{redirect:'error',signal:AbortSignal.timeout(3000)}); healthy=response.ok; await response.body?.cancel(); }
    catch { /* Wait for startup within the bounded probe window. */ }
    if(healthy)break;
    await new Promise(resolve=>setTimeout(resolve,3000));
  }
  checks.push({name:'Deployment HTTP health',passed:healthy});
  if(!healthy)throw new Error('Deployment health checks failed');
  const final=await inspect(name);
  if(final.Image!==imageInfo.Id || !final.State?.Running)throw new Error('Deployment changed during verification');
} catch(error) {
  checks.push({name:'Deployment verification',passed:false,detail:error instanceof Error?error.message.slice(0,300):'Deployment failed'});
  process.exitCode=1;
} finally {
  await writeFile('bankai-verification.json',JSON.stringify({environment,observedCommitSha,observedArtifactDigest,
    deploymentOutcome,deploymentCompletedAt:new Date().toISOString(),checks},null,2));
}
