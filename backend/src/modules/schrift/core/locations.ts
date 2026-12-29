import type { NormalizedFinding } from "../../findings/csv-ingest.js";

const MAX_LOCATIONS = 100;

/**
 * A fingerprint leaves out the line, so one rule matching twice in a file is one finding, and two scanners can report
 * the same advisory. Notes on each finding which scanners reported it and every place they named. Fingerprints stay as they are.
 */
export function addLocations(findings: NormalizedFinding[]): void {
  const groups = new Map<string, NormalizedFinding[]>();
  for (const finding of findings) groups.set(finding.fingerprint, [...groups.get(finding.fingerprint) ?? [], finding]);
  for (const group of groups.values()) {
    const scanners = new Map<string, { scanner: string | null; nativeId: string | null; component: string | null; locations: Array<{ path: string | null; line: number | null }>; locationCount: number }>();
    for (const { findingType, externalId, component, filePath, lineStart } of group) {
      const entry = scanners.get(findingType ?? "") ?? { scanner: findingType, nativeId: externalId, component, locations: [], locationCount: 0 };
      scanners.set(findingType ?? "", entry);
      const line = lineStart ?? null;
      if (entry.locations.some((known) => known.path === filePath && known.line === line)) continue;
      entry.locationCount++;
      if (entry.locations.length < MAX_LOCATIONS) entry.locations.push({ path: filePath, line });
    }
    for (const finding of group) finding.scannerProvenance = [...scanners.values()];
  }
}
