import type { Request,Response } from 'express';
import { createHash,randomBytes } from 'node:crypto';
import { decrypt,encrypt } from '../lib/crypto.js';
import { z } from 'zod';
import { supabaseAdmin } from '../lib/supabase.js';
import { loadGithubCreds } from '../modules/integrations/github/credentials.js';
import { issueRepositoryAppToken } from '../modules/integrations/github/github-app-token.js';
import { requireRole } from '../lib/roles.js';
import { HttpError } from '../lib/http-error.js';
const hash=(value:string)=>createHash('sha256').update(value).digest('hex');
// Bankai publishes the authoritative PR check through Checks API. Jenkins'
// native Commit Status notifications are disabled on managed sources.
const permissions={contents:'read',pull_requests:'read',checks:'write'} as const;
export async function createJenkinsRepositoryGrant(req:Request,res:Response) {
  requireRole(req.project!.myRole,['owner','admin','editor']);
  const parsed=z.object({controllerUrl:z.string().url().max(2048)}).safeParse(req.body);
  if(!parsed.success)throw new HttpError(400,'A connected Jenkins controller URL is required.');
  const controller=new URL(parsed.data.controllerUrl);
  if(controller.username||controller.password||controller.search||controller.hash
    ||!(controller.protocol==='https:'||(controller.protocol==='http:'&&['localhost','127.0.0.1','[::1]'].includes(controller.hostname))))
    throw new HttpError(400,'Use HTTPS for Jenkins, or a local Desktop controller.');
  const github=await loadGithubCreds(supabaseAdmin,req.project!.id);
  if(!github)throw new HttpError(409,'Connect GitHub before authorizing Jenkins repository access.');
  const access=await issueRepositoryAppToken(github.creds,permissions);
  const normalizedController=controller.origin;
  const {data:existing,error:lookupError}=await supabaseAdmin.from('jenkins_repository_grants').select('id,secret_enc,revoked_at')
    .eq('project_id',req.project!.id).eq('repository_id',access.repository.id).eq('controller_url',normalizedController).maybeSingle();
  if(lookupError)throw new HttpError(500,'Could not authorize Jenkins repository access.');
  // Older grants may predate encrypted enrollment-secret storage. Rotate those
  // once on reconnect; the hash alone cannot recover a Jenkins credential.
  const secret=existing?.secret_enc && !existing.revoked_at?decrypt(existing.secret_enc):randomBytes(32).toString('base64url');
  const grantId=existing?.id;
  const {data:created,error}=existing
    ? existing.secret_enc && !existing.revoked_at ? {data:null,error:null} : await supabaseAdmin.from('jenkins_repository_grants').update({repository_name:access.repository.full_name,secret_hash:hash(secret),secret_enc:encrypt(secret),revoked_at:null})
        .eq('id',existing.id).select('id').maybeSingle()
    :await supabaseAdmin.from('jenkins_repository_grants').insert({project_id:req.project!.id,
      repository_id:access.repository.id,repository_name:access.repository.full_name,controller_url:normalizedController,secret_hash:hash(secret),secret_enc:encrypt(secret)}).select('id').single();
  if(error)throw new HttpError(500,'Could not authorize Jenkins repository access.');
  res.set('Cache-Control','no-store').json({grantId:grantId??created?.id,secret,repositoryId:access.repository.id,repo:access.repository.full_name,controllerUrl:normalizedController});
}
export async function refreshJenkinsRepositoryToken(req:Request,res:Response) {
  const authorization=req.get('authorization')??'';
  if(!/^Bearer [A-Za-z0-9_-]{43}$/.test(authorization))throw new HttpError(401,'Jenkins repository authorization is required.');
  const {data:grant,error}=await supabaseAdmin.from('jenkins_repository_grants').select('*')
    .eq('secret_hash',hash(authorization.slice(7))).is('revoked_at',null).maybeSingle();
  if(error)throw new HttpError(503,'Repository authorization is temporarily unavailable.');
  if(!grant)throw new HttpError(401,'Jenkins repository authorization was revoked. Reconnect the repository.');
  const controller=req.get('x-bankai-jenkins-controller');
  let requestingController:URL|null=null;
  try { requestingController=new URL(controller??''); } catch { /* rejected below */ }
  if(!requestingController || requestingController.origin!==grant.controller_url || requestingController.pathname!=='/' || requestingController.search || requestingController.hash)
    throw new HttpError(403,'This repository grant is not valid for this Jenkins controller.');
  const github=await loadGithubCreds(supabaseAdmin,grant.project_id);
  if(!github)throw new HttpError(401,'GitHub access has been disconnected.');
  const access=await issueRepositoryAppToken(github.creds,permissions,Number(grant.repository_id));
  res.set('Cache-Control','no-store').json({token:access.token,expiresAt:access.expiresAt});
}
