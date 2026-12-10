/** One stable ID per Bankai Desktop install, so restarts and the Tickets page act as the same pipeline device. */
export function desktopPipelineId(): string {
  // Desktop keeps the ID in its own data folder, so clearing the web cache does not orphan a run's claim.
  const fromDesktop = (window.bankaiDesktop as { deviceId?: unknown } | undefined)?.deviceId;
  if (typeof fromDesktop === 'string' && fromDesktop) return fromDesktop;
  const key = 'bankai-pipeline-device-id';
  let id = localStorage.getItem(key);
  if (!id) { id = crypto.randomUUID(); localStorage.setItem(key, id); }
  return id;
}
