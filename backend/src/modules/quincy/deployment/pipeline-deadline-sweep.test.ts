import { beforeEach, expect, it, vi } from "vitest";
import { sweepPipelineDeadlines } from "./pipeline-deadline-sweep.js";

const db = vi.hoisted(() => vi.fn());
const derive = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/supabase.js", () => ({ supabaseAdmin: { from: db } }));
vi.mock("./pipeline-ticket-state.js", () => ({ loadPipelineTicketStates: vi.fn(async () => derive) }));
vi.mock("../../../lib/logger.js", () => ({ logger: { warn: vi.fn() } }));

const now = new Date("2026-12-10T12:00:00Z");
let tables: Record<string, Record<string, unknown>[]>;

function query(name: string) {
  let rows = [...(tables[name] ?? [])];
  const q = {
    select: () => q, order: () => q, gte: () => q, or: () => q,
    limit: (n: number) => { rows = rows.slice(0, n); return q; },
    eq: (key: string, value: unknown) => { rows = rows.filter(r => r[key] === value); return q; },
    in: (key: string, values: unknown[]) => { rows = rows.filter(r => values.includes(r[key])); return q; },
    then: (resolve: (value: unknown) => void) => resolve({ data: rows, error: null }),
  };
  return q;
}

beforeEach(() => {
  derive.mockReset().mockResolvedValue({});
  db.mockImplementation(query);
});

it("re-derives runs whose deadline passed or was never set, and skips ones still in time", async () => {
  tables = {
    pipeline_runs: [
      { project_id: "p", ticket_id: "expired", verification_state: "ci_running", verification_state_deadline_at: "2026-12-10T11:00:00Z" },
      { project_id: "p", ticket_id: "never", verification_state: null, verification_state_deadline_at: null },
      { project_id: "p", ticket_id: "future", verification_state: "deploying", verification_state_deadline_at: "2026-12-10T13:00:00Z" },
    ],
    tickets: [
      { id: "expired", project_id: "p", github_pr_number: 1 },
      { id: "never", project_id: "p", github_pr_number: 2 },
      { id: "future", project_id: "p", github_pr_number: 3 },
    ],
  };
  expect(await sweepPipelineDeadlines({ now })).toBe(2);
  expect(derive.mock.calls.map(([ticket]) => ticket.id).sort()).toEqual(["expired", "never"]);
});

it("keeps going when one ticket cannot be checked", async () => {
  tables = {
    pipeline_runs: [
      { project_id: "p", ticket_id: "a", verification_state: null, verification_state_deadline_at: null },
      { project_id: "p", ticket_id: "b", verification_state: null, verification_state_deadline_at: null },
    ],
    tickets: [{ id: "a", project_id: "p" }, { id: "b", project_id: "p" }],
  };
  derive.mockRejectedValueOnce(new Error("GitHub down"));
  expect(await sweepPipelineDeadlines({ now })).toBe(2);
  expect(derive).toHaveBeenCalledTimes(2);
});
