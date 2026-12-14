alter table automation.lock_mirror_control add column cubby_task_completion_enabled boolean not null default false;

create table automation.cubby_task_completions (
 task_id text primary key,
 issue_id uuid not null references public.action_items(id),
 org_id text not null,
 source_facility_id text not null,
 source_unit_id text not null,
 source_version text not null,
 state text not null default 'linked' check (state in ('linked','pending','verify','review','completed')),
 owner uuid,
 lease_until timestamptz,
 retry_at timestamptz not null default now(),
 sent boolean not null default false,
 attempts integer not null default 0,
 error_code text,
 linked_at timestamptz not null default now(),
 resolution_at timestamptz,
 completed_at timestamptz
);
create unique index cubby_task_open_issue on automation.cubby_task_completions(issue_id) where state<>'completed';
alter table automation.cubby_task_completions enable row level security;
revoke all on automation.cubby_task_completions from public,anon,authenticated;

create function automation.cubby_issue_binding(issue uuid) returns jsonb
language sql stable set search_path='' as $$
 select jsonb_build_object('orgId',f.source_org_id,'facilityId',f.source_facility_id,'unitId',u.source_unit_id)
 from public.action_items a
 join automation.facility_links f on f.facility_id=a.facility_id
 left join automation.assignment_links x on x.assignment_id=a.assignment_id
 join automation.unit_links u on u.facility_id=a.facility_id and u.source_org_id=f.source_org_id
  and u.source_facility_id=f.source_facility_id
  and u.source_unit_id=case when a.kind in ('walkthrough_issue','walkthrough_missing') then split_part(a.cause_key,':',4)
     when x.source_org_id=f.source_org_id then x.source_unit_id end
 where a.id=issue and (
  a.kind in ('overlock_removal','vacant_recovery','missing_assignment','assignment_conflict')
  or (a.kind='walkthrough_issue' and a.title in ('Unexpected Lock','Incorrect Overlock','No tenant lock'))
  or a.kind='walkthrough_missing'
 )
$$;
revoke all on function automation.cubby_issue_binding(uuid) from public,anon,authenticated;

create function automation.cubby_task_worker(operation text,p jsonb) returns jsonb
language plpgsql set search_path='' as $$
declare
 job automation.cubby_task_completions;
 issue uuid;
 binding jsonb;
 lease_owner uuid;
 next_state text;
 failure text;
begin
 if not coalesce((select cubby_task_completion_enabled from automation.lock_mirror_control where id),false)
    or not automation.manager_actions_enabled() then return null;end if;
 if operation in ('cubby_task_binding','cubby_task_link') then
  issue:=(p->>'issueId')::uuid;
  perform 1 from public.action_items where id=issue and state='open' for update;
  if not found then return null;end if;
  binding:=automation.cubby_issue_binding(issue);
  if binding is null or operation='cubby_task_binding' then return binding;end if;
  if binding is distinct from (p - array['issueId','taskId','sourceVersion'])
     or coalesce(p->>'taskId','') !~ '^task_[A-Za-z0-9]+$' or nullif(p->>'sourceVersion','') is null then
   raise exception 'Cubby task binding did not match';
  end if;
  insert into automation.cubby_task_completions(task_id,issue_id,org_id,source_facility_id,source_unit_id,source_version)
  values(p->>'taskId',issue,p->>'orgId',p->>'facilityId',p->>'unitId',p->>'sourceVersion')
  on conflict(task_id) do nothing;
  if not exists(select 1 from automation.cubby_task_completions where task_id=p->>'taskId' and issue_id=issue and state='linked') then
   raise exception 'Cubby task is already in use';
  end if;
  return '{"linked":true}'::jsonb;
 end if;
 lease_owner:=(p->>'owner')::uuid;
 if lease_owner is null then return null;end if;
 if operation='cubby_task_claim' then
  update automation.cubby_task_completions q set state='review',error_code='msl_issue_reopened'
   from public.action_items a where a.id=q.issue_id and q.state in ('pending','verify')
     and (q.lease_until is null or q.lease_until<=now())
     and (a.state<>'resolved' or a.resolved_at is distinct from q.resolution_at);
  select q.* into job from automation.cubby_task_completions q join public.action_items a on a.id=q.issue_id
  where a.state='resolved' and q.state in ('pending','verify') and q.retry_at<=now()
   and (q.lease_until is null or q.lease_until<=now())
  order by q.retry_at,q.task_id limit 1 for update of q skip locked;
  if not found then return null;end if;
  update automation.cubby_task_completions set owner=lease_owner,lease_until=now()+interval '2 minutes' where task_id=job.task_id;
  return jsonb_build_object('taskId',job.task_id,'orgId',job.org_id,'facilityId',job.source_facility_id,
   'unitId',job.source_unit_id,'sourceVersion',job.source_version,'sent',job.sent);
 end if;
 if operation='cubby_task_arm' then
  -- Lock in the same order as the manager resolution transaction.
  perform 1 from public.action_items a join automation.cubby_task_completions q on q.issue_id=a.id
   where q.task_id=p->>'taskId' and a.state='resolved' and a.resolved_at=q.resolution_at for update of a;
  if not found then return 'false'::jsonb;end if;
  update automation.cubby_task_completions q set sent=true,attempts=attempts+1
  where q.task_id=p->>'taskId' and q.owner=lease_owner and q.lease_until>now() and q.state='pending' and not q.sent
   and automation.cubby_issue_binding(q.issue_id)=jsonb_build_object('orgId',q.org_id,'facilityId',q.source_facility_id,'unitId',q.source_unit_id);
  return to_jsonb(found);
 end if;
 if operation='cubby_task_finish' then
  select * into job from automation.cubby_task_completions where task_id=p->>'taskId' and owner=lease_owner for update;
  if not found then return null;end if;
  failure:=left(regexp_replace(p->>'error','[^a-z_]','','g'),80);
  next_state:=case p->>'state'
   when 'completed' then 'completed' when 'review' then 'review' when 'verify' then 'verify'
   when 'retry' then 'pending' when 'retry_read' then case when job.sent then 'verify' else 'pending' end end;
  if next_state is null then return null;end if;
  update automation.cubby_task_completions set state=next_state,error_code=failure,
   sent=case when p->>'state'='retry' then false else sent end,owner=null,lease_until=null,
   retry_at=now()+case when next_state='verify' then interval '10 minutes'
    else least(60,5*greatest(1,job.attempts))*interval '1 minute' end,
   completed_at=case when next_state='completed' then now() end where task_id=job.task_id;
  return jsonb_build_object('state',next_state);
 end if;
 return null;
end $$;
revoke all on function automation.cubby_task_worker(text,jsonb) from public,anon,authenticated;

do $$
declare
 definition text:=pg_get_functiondef('automation.worker(text,text,jsonb)'::regprocedure);
 anchor text:=$anchor$if operation='baseline_ready' then$anchor$;
begin
 if strpos(definition,anchor)=0 then raise exception 'Cannot locate authenticated automation worker dispatch';end if;
 execute replace(definition,anchor,$new$if operation in ('cubby_task_binding','cubby_task_link','cubby_task_claim','cubby_task_arm','cubby_task_finish') then
 return automation.cubby_task_worker(operation,p);
end if;
$new$||anchor);
end $$;

create or replace function public.automation_action(p jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare
 issue uuid:=(p->>'id')::uuid;
 previous_state text;
 result jsonb;
begin
 if not private.live() then raise exception 'Sign in required' using errcode='42501';end if;
 if not automation.manager_actions_enabled() then raise exception 'Action Items are disabled' using errcode='42501';end if;
 select state into previous_state from public.action_items where id=issue for update;
 result:=automation.action(p);
 -- Only explicit manager resolution qualifies. Editing or clearing a walkthrough observation does not.
 if previous_state='open' and exists (select 1 from public.action_items where id=issue and state='resolved' and resolved_by=auth.uid())
  and (select cubby_task_completion_enabled from automation.lock_mirror_control where id) then
  update automation.cubby_task_completions q set state='pending',retry_at=now(),resolution_at=(select resolved_at from public.action_items where id=issue)
   where issue_id=issue and state='linked' and linked_at<=now();
 end if;
 return result;
end $$;

create function public.cubby_task_sync_attention(fid uuid default null) returns integer
language plpgsql stable security definer set search_path='' as $$
begin
 if not private.live() then raise exception 'Sign in required' using errcode='42501';end if;
 if fid is not null then perform private.require_access(fid);end if;
 if not automation.manager_actions_enabled() or not (select cubby_task_completion_enabled from automation.lock_mirror_control where id) then
  return 0;
 end if;
 return (select count(*) from automation.cubby_task_completions q join public.action_items a on a.id=q.issue_id
  where q.state in ('pending','verify','review') and q.error_code is not null
    and (fid is null or fid=a.facility_id) and (private.admin() or private.can_access(a.facility_id)));
end $$;
revoke all on function public.cubby_task_sync_attention(uuid) from public,anon,authenticated;
grant execute on function public.cubby_task_sync_attention(uuid) to authenticated;
