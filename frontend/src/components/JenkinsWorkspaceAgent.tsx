import { useEffect, useState } from "react";
import { useCurrentUser } from "../lib/auth-context";
import { getGithubConnection, getVerificationSettings, listProjects, type Project } from "../lib/api";
import JenkinsPipelineAgent from "./JenkinsPipelineAgent";

/** Keep connected project observers alive while navigating between pages. */
export default function JenkinsWorkspaceAgent() {
  const {user} = useCurrentUser();
  const [projects,setProjects]=useState<Project[]>([]);
  useEffect(()=>{
    if (!user || !window.bankaiDesktop) {setProjects([]);return;}
    let stopped=false,timer=0;
    const reconcile=async()=>{
      try {
        const connection=await window.bankaiDesktop!.getJenkinsConnection();
        if (!connection.connected) {if(!stopped)setProjects([]);return;}
        const {projects:available}=await listProjects();
        const eligible:Project[]=[];
        for(const project of available.filter(item=>item.myRole!=="viewer")) {
          if(stopped)return;
          const settings=await getVerificationSettings(project.id);
          if(settings.verification_provider!=="jenkins")continue;
          const github=await getGithubConnection(project.id);
          if(github.connected&&github.repo)eligible.push(project);
        }
        if(!stopped)setProjects(eligible);
      } catch { /* Existing observers retain their execution leases during API outages. */ }
      finally {if(!stopped)timer=window.setTimeout(reconcile,15000);}
    };
    void reconcile();
    return ()=>{stopped=true;window.clearTimeout(timer);};
  },[user?.id]);
  useEffect(()=>{
    // In the tray nobody sees the sign-in page, so say why remediation paused.
    const notify=()=>{void window.bankaiDesktop?.notifySignedOut?.().catch(()=>undefined);};
    window.addEventListener("bankai:auth-expired",notify);
    return ()=>window.removeEventListener("bankai:auth-expired",notify);
  },[]);
  return <>{projects.map(project=><JenkinsPipelineAgent key={project.id} projectId={project.id}/>)}</>;
}
