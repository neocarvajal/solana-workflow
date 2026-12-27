-- Heal active workflows that were left without a due timestamp.
-- claim_due_workflows only picks rows with next_run_at <= now(), so an active
-- row with next_run_at = null stays invisible to the cron while the UI still
-- shows it as active.

begin;

update public.workflows
set next_run_at = now() + make_interval(
  secs => greatest(
    case when schedule_seconds > 0 then schedule_seconds else 900 end,
    30
  )
)
where enabled
  and execution_mode <> 'manual'
  and automation_status = 'active'
  and schedule <> 'manual'
  and next_run_at is null;

create or replace function public.claim_due_workflows(
  p_limit integer default 10,
  p_worker text default 'supabase-cron'
)
returns table (
  id uuid,
  workflow_id text,
  owner_wallet text,
  name text,
  workflow_json jsonb,
  schedule text,
  execution_mode text,
  schedule_seconds integer,
  scheduled_for timestamptz,
  next_run_at timestamptz
)
language plpgsql
security definer
set search_path = public
as $$
begin
  return query
  with due as (
    select w.id, coalesce(w.next_run_at, now()) as scheduled_for
    from public.workflows w
    where w.enabled
      and w.execution_mode <> 'manual'
      and w.automation_status = 'active'
      and w.schedule <> 'manual'
      and (w.next_run_at is null or w.next_run_at <= now())
      and (w.lease_until is null or w.lease_until < now())
    order by coalesce(w.next_run_at, now()) asc
    limit greatest(1, least(coalesce(p_limit, 10), 100))
    for update skip locked
  )
  update public.workflows w
  set lease_until = now() + interval '5 minutes',
      claimed_by = p_worker,
      last_error = null,
      next_run_at = now() + make_interval(
        secs => greatest(
          case when w.schedule_seconds > 0 then w.schedule_seconds else 900 end,
          30
        )
      )
  from due
  where w.id = due.id
  returning
    w.id,
    w.workflow_id,
    w.owner_wallet,
    w.name,
    w.json as workflow_json,
    w.schedule,
    w.execution_mode,
    w.schedule_seconds,
    due.scheduled_for,
    w.next_run_at;
end;
$$;

revoke all on function public.claim_due_workflows(integer, text) from public, anon, authenticated;
grant execute on function public.claim_due_workflows(integer, text) to service_role;

commit;
