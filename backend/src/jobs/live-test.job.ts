import { logger } from "../lib/logger.js";
import { supabaseAdmin } from "../lib/supabase.js";
import { carryOutNextLiveTest, endInterruptedLiveTests } from "../modules/orchestration/live-run.js";

// One at a time in this worker, however long it takes. The timers call these again and again.
let testing = false;
export async function lookForLiveTests(): Promise<void> {
  if (testing) return;
  testing = true;
  try { await carryOutNextLiveTest(supabaseAdmin); }
  catch (err) { logger.warn({ err }, "Live test worker will retry"); }
  finally { testing = false; }
}

let sweeping = false;
export async function sweepLiveTests(): Promise<void> {
  if (sweeping) return;
  sweeping = true;
  try { await endInterruptedLiveTests(supabaseAdmin); }
  catch (err) { logger.warn({ err }, "Live test sweep will retry"); }
  finally { sweeping = false; }
}
