/** One stable ID per Bankai Desktop install, so restarts and the Tickets page act as the same pipeline device. */
export function desktopPipelineId(): string {
  const key = 'bankai-pipeline-device-id';
  let id = localStorage.getItem(key);
  if (!id) { id = crypto.randomUUID(); localStorage.setItem(key, id); }
  return id;
}
