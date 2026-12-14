alter table public.action_items drop constraint action_items_kind_check;
alter table public.action_items add constraint action_items_kind_check check(kind in (
 'overlock_install','overlock_removal','vacant_recovery','missing_assignment','sms_failure','assignment_conflict',
 'sync_failure','walkthrough_issue','walkthrough_missing'
));

-- Assignment and lease identity come from the operational feed and local inventory.
create view automation.overlock_context as
select s.lease_id,s.source_org_id,s.source_facility_id,s.source_unit_id,s.customer_id,
 s.facts,s.observed_at,u.facility_id,u.label,u.observed_at as unit_observed_at,
 u.observed_at>now()-interval '2 minutes' and u.operational_state->>'leaseId'=s.lease_id
   and u.operational_state->>'free'='false' as unit_current,
 s.facts->>'verified'='true' and (s.facts->>'verifiedAt')::timestamptz between now()-interval '2 minutes' and now() as fresh,
 existing.assignment_count,existing.overlock_id
from automation.operational_snapshots s
join automation.unit_links u on u.source_org_id=s.source_org_id and u.source_unit_id=s.source_unit_id
 and u.source_facility_id=s.source_facility_id
cross join lateral (
 select count(*) assignment_count,
  (array_agg(a.id) filter(where a.type='overlock' and l.status='overlock'
    and (x.assignment_id is null or (x.source_org_id=u.source_org_id and x.source_unit_id=u.source_unit_id))))[1] overlock_id
 from public.assignments a
 join public.locks l on l.id=a.lock_id
 left join automation.assignment_links x on x.assignment_id=a.id
 where a.facility_id=u.facility_id and a.unit=u.label and a.released_at is null
) existing
where not exists(select 1 from automation.unit_links other where other.facility_id=u.facility_id
 and lower(other.label)=lower(u.label) and other.source_unit_id<>u.source_unit_id);
revoke all on automation.overlock_context from public,anon,authenticated;

create function automation.overlock_worker(operation text) returns jsonb
language plpgsql set search_path='' as $$
begin
 if not automation.manager_actions_enabled() then return case when operation='overlock_review_candidates' then '[]'::jsonb else '{}'::jsonb end;end if;
 if operation='overlock_review_candidates' then
  return (select coalesce(jsonb_agg(to_jsonb(candidate)),'[]') from (
   select c.lease_id as "leaseId",c.source_facility_id as "facilityId",c.source_unit_id as "unitId",c.customer_id as "customerId"
   from automation.overlock_context c where c.unit_current and not coalesce(c.fresh,false)
    and (c.facts->>'overlockNeeded'='true' or c.overlock_id is not null)
    and not exists(select 1 from automation.event_inbox e where e.reference->>'leaseId'=c.lease_id
      and e.state in ('pending','processing','retry'))
   order by c.observed_at limit 4
  ) candidate);
 end if;

 -- A later notification may enrich this same recovery item. It cannot create a second one.
 with candidates as materialized (
  select c.*,case when c.assignment_count=0 and c.facts->>'overlockInstallNeeded'='true'
     then 'overlock_install'
    when c.assignment_count=1 and c.overlock_id is not null and c.facts->>'releaseAccessReady'='true'
     then 'overlock_removal' end as kind
  from automation.overlock_context c where c.unit_current and c.fresh and c.facts->>'active'='true'
 ), tasks as (
  select c.*,case when c.kind='overlock_install' then 'overlock-install:'||c.lease_id
     else 'recovery-assignment:'||c.overlock_id end as cause,
    n.id notice_id,n.state notice_state
  from candidates c left join lateral (
   select id,state from automation.notification_outbox n
   where n.assignment_id=c.overlock_id and n.lease_id=c.lease_id and n.kind='overlock_clearance'
   order by n.created_at desc limit 1
  ) n on true where c.kind is not null
 )
 insert into public.action_items(cause_key,facility_id,kind,title,detail,assignment_id,unit_label,lock_type,
   eligibility_state,notification_id,notification_state)
 select cause,facility_id,kind,
  case kind when 'overlock_install' then 'Install overlock' else 'Overlock removal required' end,
  case kind when 'overlock_install' then 'Check the unit, then install and assign the physical overlock in MSL.'
   else 'Cubby access clearance verified. Confirm recovery after the lock is physically returned.' end,
  case when kind='overlock_removal' then overlock_id end,label,'overlock','confirmed',notice_id,coalesce(notice_state,'none')
 from tasks
 on conflict(cause_key) do update set state='open',resolved_at=null,resolved_by=null,unit_label=excluded.unit_label,
  lock_type=excluded.lock_type,notification_id=excluded.notification_id,notification_state=excluded.notification_state,updated_at=now()
 where (action_items.state,action_items.unit_label,action_items.lock_type,action_items.notification_id,action_items.notification_state)
  is distinct from ('open',excluded.unit_label,excluded.lock_type,excluded.notification_id,excluded.notification_state);

 update public.action_items a set state='resolved',resolved_at=now(),updated_at=now()
 where a.state='open' and (
  (a.kind='overlock_install' and exists(select 1 from automation.overlock_context c
    where a.cause_key='overlock-install:'||c.lease_id and (
     c.overlock_id is not null or c.fresh and c.facts->>'overlockInstallNeeded'='false'
     or c.unit_observed_at>now()-interval '2 minutes' and c.unit_current is false)))
  or (a.kind='overlock_removal' and a.assignment_id is not null and (
   exists(select 1 from public.assignments x where x.id=a.assignment_id and x.released_at is not null)
   or exists(select 1 from automation.overlock_context c where c.overlock_id=a.assignment_id and c.unit_current and c.fresh
      and (c.assignment_count<>1 or c.facts->>'releaseAccessReady'='false'))))
 );
 return '{}'::jsonb;
end $$;
revoke all on function automation.overlock_worker(text) from public,anon,authenticated;

do $$
declare d text;
begin
 d:=pg_get_functiondef('automation.worker(text,text,jsonb)'::regprocedure);
 if strpos(d,'if operation=''baseline_ready'' then')=0 then raise exception 'Missing worker dispatch';end if;
 if strpos(d,'''lease_changed'',''document_completed'',''auction_changed''')=0 then raise exception 'Missing inbox event allowlist';end if;
 d:=replace(d,'''lease_changed'',''document_completed'',''auction_changed''',
  '''lease_changed'',''document_completed'',''auction_changed'',''overlock_review''');
 execute replace(d,'if operation=''baseline_ready'' then',$new$if operation in ('overlock_review_candidates','overlock_reconcile') then
 return automation.overlock_worker(operation);
end if;
if operation='baseline_ready' then$new$);
 d:=pg_get_functiondef('automation.action(jsonb)'::regprocedure);
 if strpos(d,'if t.state=''resolved'' then')=0 then raise exception 'Missing action guard';end if;
 execute replace(d,'if t.state=''resolved'' then',$new$if t.kind='overlock_install' then raise exception 'Save the physical assignment to resolve this item';end if;
if t.kind='overlock_removal' and t.state='open' and (not automation.manager_actions_enabled()
 or not exists(select 1 from automation.overlock_context c where c.overlock_id=t.assignment_id
  and c.assignment_count=1 and c.unit_current and c.fresh and c.facts->>'releaseAccessReady'='true')) then
 raise exception 'Refresh Cubby access clearance before confirming recovery';
end if;
if t.state='resolved' then$new$);
 d:=pg_get_functiondef('automation.recovery_task(automation.notification_outbox)'::regprocedure);
 if strpos(d,'perform 1 from public.assignments')=0 then raise exception 'Missing recovery task function';end if;
 execute replace(d,'perform 1 from public.assignments',$new$if n.kind='overlock_clearance' then return;end if;
 perform 1 from public.assignments$new$);
 d:=pg_get_functiondef('automation.dashboard(uuid)'::regprocedure);
 if strpos(d,'''items'',coalesce')=0 or strpos(d,'''walkthrough_issue'',''walkthrough_missing''')=0 then
  raise exception 'Missing dashboard fields';end if;
 d:=replace(d,'''items'',coalesce','''enabled'',true,''items'',coalesce');
 d:=replace(d,'''walkthrough_issue'',''walkthrough_missing''','''walkthrough_issue'',''walkthrough_missing'',''overlock_install''');
 d:=replace(d,'a.kind=''walkthrough_missing'' then a.facility_id','a.kind in (''walkthrough_missing'',''overlock_install'') then a.facility_id');
 d:=replace(d,'where a.state=''open'' and (private.admin()', $new$where a.state='open'
  and not (a.kind='walkthrough_missing' and a.lock_type is not distinct from 'overlock'
   and exists(select 1 from public.action_items install where install.kind='overlock_install' and install.state='open'
    and install.facility_id=a.facility_id and install.unit_label=a.unit_label))
  and (private.admin()$new$);
 execute d;
end $$;
