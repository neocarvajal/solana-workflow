import { corsHeaders } from "npm:@supabase/supabase-js@2/cors";
import { createClient } from "npm:@supabase/supabase-js@2";
import {
  isCalendarFrequency,
  isOneOffExpired,
  isOneOffSchedule,
  nextRunForSchedule,
  scheduleMatches,
} from "../_shared/schedule.ts";

type ClaimedWorkflow = {
  id: string;
  workflow_id: string | null;
  owner_wallet: string;
  name: string;
  workflow_json: Record<string, unknown>;
  schedule: string;
  execution_mode: string;
  schedule_seconds: number;
  scheduled_for: string;
  next_run_at: string;
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  const cronSecret = Deno.env.get("CRON_SECRET");
  if (!cronSecret) {
    return json({ error: "CRON_SECRET is not configured" }, 503);
  }
  if (req.headers.get("x-cron-secret") !== cronSecret) {
    return json({ error: "Unauthorized" }, 401);
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!supabaseUrl || !serviceKey) {
    return json({ error: "Missing Supabase server configuration" }, 503);
  }

  const sb = createClient(supabaseUrl, serviceKey);

  const { data: claimed, error: claimError } = await sb.rpc("claim_due_workflows", {
    p_limit: 20,
    p_worker: "supabase-cron",
  });

  if (claimError) {
    console.error("claim_due_workflows failed", claimError);
    return json({ error: claimError.message }, 500);
  }

  const rows = (claimed || []) as ClaimedWorkflow[];
  const results: Array<{
    id: string;
    name: string;
    status: string;
    error?: string;
  }> = [];

  for (const row of rows) {
    let status = "executed";
    let errorMessage: string | null = null;
    let output: unknown = null;
    const calendarSchedule = isCalendarFrequency(row.schedule);
    const oneOffSchedule = isOneOffSchedule(row.schedule);
    const scheduledAt = new Date(row.scheduled_for);
    const invalidCalendarSlot =
      calendarSchedule &&
      (!Number.isFinite(scheduledAt.getTime()) ||
        !scheduleMatches(row.schedule, scheduledAt));
    const expiredOneOff =
      oneOffSchedule &&
      (isOneOffExpired(row.schedule, new Date()) ||
        !scheduleMatches(row.schedule, scheduledAt));

    if (invalidCalendarSlot || expiredOneOff) {
      // Legacy rows can carry a next_run_at that no longer matches the
      // configured window. Do not run them at the wrong time.
      status = "skipped";
      output = {
        note: expiredOneOff
          ? "El rango manual ya no está vigente; se desactivó."
          : "Horario de calendario no válido; se reprogramó.",
      };
    } else try {
      if (!row.workflow_json || typeof row.workflow_json !== "object") {
        throw new Error("Workflow JSON is missing");
      }

      const response = await fetch(`${supabaseUrl}/functions/v1/run-workflow`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${serviceKey}`,
        },
        body: JSON.stringify({
          workflow: row.workflow_json,
          workflowId: row.id,
          stableWorkflowId: row.workflow_id,
          ownerWallet: row.owner_wallet,
          executionMode: row.execution_mode,
          notifyOnly: row.execution_mode === "notify" || row.execution_mode === "manual",
          scheduledFor: row.scheduled_for,
        }),
      });

      const responseText = await response.text();
      if (!response.ok) {
        throw new Error(responseText || `run-workflow returned ${response.status}`);
      }

      output = responseText ? JSON.parse(responseText) : null;
      if (output && typeof output === "object" && "triggered" in output && output.triggered === false) {
        status = "skipped";
      }
    } catch (error) {
      status = "failed";
      errorMessage = error instanceof Error ? error.message : String(error);
    }

    await sb.rpc("finish_workflow_run", {
      p_id: row.id,
      p_status: status,
      p_error: errorMessage,
    });

    if (oneOffSchedule) {
      // A manual date range runs once, then stops. No loop, no rescheduling.
      const { error: deactivateError } = await sb
        .from("workflows")
        .update({
          next_run_at: null,
          enabled: false,
          automation_status: "inactive",
        })
        .eq("id", row.id);
      if (deactivateError) {
        console.error("one-off deactivation failed", deactivateError);
      }
    }

    if (calendarSchedule) {
      // claim_due_workflows only has seconds granularity. Pin calendar rows to
      // their exact next slot (09:00 UTC) so they do not drift every run.
      const nextRunAt = nextRunForSchedule(row.schedule, new Date()).toISOString();
      const { error: rescheduleError } = await sb
        .from("workflows")
        .update({ next_run_at: nextRunAt })
        .eq("id", row.id);
      if (rescheduleError) {
        console.error("calendar reschedule failed", rescheduleError);
      }
    }

    const { error: executionError } = await sb
      .from("workflow_executions")
      .upsert(
        {
          workflow_id: row.id,
          scheduled_for: row.scheduled_for,
          status,
          error: errorMessage,
          logs: output,
          tx_signature:
            output &&
            typeof output === "object" &&
            "txSignature" in output &&
            typeof (output as { txSignature?: unknown }).txSignature === "string"
              ? (output as { txSignature: string }).txSignature
              : null,
          finished_at: new Date().toISOString(),
        },
        { onConflict: "workflow_id,scheduled_for" },
      );

    if (executionError) {
      console.error("workflow_executions upsert failed", executionError);
    }

    results.push({ id: row.id, name: row.name, status, error: errorMessage ?? undefined });
  }

  return json({
    ok: true,
    claimed: rows.length,
    results,
  });
});
