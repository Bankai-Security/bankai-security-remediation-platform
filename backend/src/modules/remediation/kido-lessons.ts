// Per-repository memory for Kido. Each run returns `result.lesson` (commands that worked, missing tools, where
// the fix went); Kido keeps nothing itself, so Bankai stores them per project and repository and sends the latest
// back with later runs on the same repository. Lessons are a hint, never a requirement: every failure here is
// logged and ignored, including a database that does not have the kido_lessons table yet.
import { logger } from "../../lib/logger.js";
import { supabaseAdmin } from "../../lib/supabase.js";
import type { KidoLesson, KidoRunOutcome } from "../integrations/kido/kido.js";

const SEND_LIMIT = 6;
const KEEP_LIMIT = 20;
const MAX_LESSON_BYTES = 4_000;

interface LessonScope {
  projectId: string;
  /** owner/name: lessons never cross repositories, even inside one project. */
  repository: string;
}

export async function loadKidoLessons(scope: LessonScope): Promise<KidoLesson[]> {
  try {
    const { data, error } = await supabaseAdmin
      .from("kido_lessons")
      .select("lesson")
      .eq("project_id", scope.projectId)
      .eq("repository", scope.repository)
      .order("created_at", { ascending: false })
      .limit(SEND_LIMIT);
    if (error) throw error;
    return (data ?? []).map((row) => row.lesson as KidoLesson).filter((lesson) => lesson && typeof lesson === "object");
  } catch (err) {
    logger.warn({ err, projectId: scope.projectId }, "Could not load Kido lessons; running without them");
    return [];
  }
}

export async function saveKidoLesson(scope: LessonScope & { ticketId?: string | null }, outcome: KidoRunOutcome): Promise<void> {
  const lesson = outcome.result.lesson;
  if (!lesson || typeof lesson !== "object" || JSON.stringify(lesson).length > MAX_LESSON_BYTES) return;
  try {
    const { error } = await supabaseAdmin.from("kido_lessons").insert({
      project_id: scope.projectId, repository: scope.repository, ticket_id: scope.ticketId ?? null,
      kido_run_id: outcome.runId, lesson,
    });
    if (error) throw error;
    // Keep the newest few per repository; older ones describe a codebase that has moved on.
    const { data: stale } = await supabaseAdmin
      .from("kido_lessons")
      .select("id")
      .eq("project_id", scope.projectId)
      .eq("repository", scope.repository)
      .order("created_at", { ascending: false })
      .range(KEEP_LIMIT, KEEP_LIMIT + 100);
    if (stale?.length) await supabaseAdmin.from("kido_lessons").delete().in("id", stale.map((row) => row.id));
  } catch (err) {
    logger.warn({ err, projectId: scope.projectId, kidoRunId: outcome.runId }, "Could not save the Kido lesson");
  }
}
