-- Give dispatch-due-workflows enough time to finish a paced run: cron runs now
-- hold a short highlight window per node when the app is watching the canvas.
-- The scheduler still claims rows and advances next_run_at immediately, so the
-- frequency (1m or longer) is unaffected by the extra execution seconds.

begin;

create or replace function public.dispatch_due_workflows()
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  project_url text;
  cron_secret text;
begin
  select decrypted_secret into project_url
  from vault.decrypted_secrets
  where name = 'project_url'
  limit 1;

  select decrypted_secret into cron_secret
  from vault.decrypted_secrets
  where name = 'cron_secret'
  limit 1;

  if project_url is null or cron_secret is null then
    return;
  end if;

  perform net.http_post(
    url := rtrim(project_url, '/') || '/functions/v1/dispatch-due-workflows',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-cron-secret', cron_secret
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 60000
  );
end;
$$;

commit;
