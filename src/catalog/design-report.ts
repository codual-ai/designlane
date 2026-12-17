/** An app's components, and where its code skips its own design system: what catalog.html and drift.md show, as
 * data, for a program that shows them its own way. */

import { type DriftReport, findDrift } from "../drift/drift.js";
import type { ScanResult } from "../scan/types.js";
import { type ComponentInfo, inventory } from "./components.js";
import { readSources } from "./sources.js";

export interface DesignReport {
  /** Its components before its screens; among each, the design system's own first, then the most used. */
  components: ComponentInfo[];
  drift: DriftReport;
}

/** The components and drift of the app `scan` read, reading its code files again. */
export async function readDesignReport(scan: ScanResult): Promise<DesignReport> {
  const sources = await readSources(scan);
  const components = inventory(scan, sources);
  return { components, drift: findDrift(scan, sources, components) };
}
