alter table public.action_items drop constraint action_items_kind_check;
alter table public.action_items add constraint action_items_kind_check check(kind in (
 'vacant_prepare','overlock_install','overlock_removal','vacant_recovery','missing_assignment','sms_failure',
 'assignment_conflict','sync_failure','walkthrough_issue','walkthrough_missing'
));

create function automation.reconcile_vacant_leases(lease text default null) returns jsonb
language plpgsql set search_path='' as $$
begin
 if not automation.manager_actions_enabled() then return '{}'::jsonb;end if;

 with candidates as materialized (
  select s.*,u.facility_id,u.label,u.operational_state,p.vacant_required,
   (select count(*) from public.assignments a where a.facility_id=u.facility_id and a.released_at is null
    and lower(trim(a.unit))=lower(trim(u.label))) assignment_count
  from automation.operational_snapshots s
  join automation.unit_links u on u.source_org_id=s.source_org_id and u.source_unit_id=s.source_unit_id
   and u.source_facility_id=s.source_facility_id and u.label=s.unit_label
  left join private.walkthrough_policies p on p.facility_id=u.facility_id
  where (lease is null or s.lease_id=lease)
   and u.observed_at between now()-interval '2 minutes' and now()
   and s.facts->>'verified'='true'
   and (s.facts->>'verifiedAt')::timestamptz between now()-interval '2 minutes' and now()
   and not exists(select 1 from automation.unit_links x where x.facility_id=u.facility_id
    and x.source_unit_id<>u.source_unit_id and lower(trim(x.label))=lower(trim(u.label)))
 ), recovery as (
  select c.facility_id,c.label,a.id assignment_id,n.id notice_id,n.state notice_state
  from candidates c join public.assignments a on a.facility_id=c.facility_id and a.unit=c.label and a.released_at is null
  join public.locks l on l.id=a.lock_id and l.status='vacant' and l.facility_id=a.facility_id and l.unit=a.unit
  left join automation.assignment_links x on x.assignment_id=a.id
  left join lateral(select id,state from automation.notification_outbox n
   where n.lease_id=c.lease_id and n.assignment_id=a.id and n.kind='new_rental' order by n.created_at desc limit 1) n on true
  where c.assignment_count=1 and a.type='vacant' and
   (x.assignment_id is null or (x.source_org_id=c.source_org_id and x.source_unit_id=c.source_unit_id))
   and c.operational_state->>'leaseId'=c.lease_id and c.operational_state->>'free'='false'
   and c.operational_state->>'reserved' is distinct from 'true'
   and c.facts->>'rentalCompleted'='true' and c.facts->>'active'='true'
   and (c.facts->>'rentalOccurredAt')::timestamptz between now()-interval '2 days' and now()
   and coalesce(a.assigned_at,a.imported_at)<=(c.facts->>'rentalOccurredAt')::timestamptz
 ), recoveries as (
  insert into public.action_items(cause_key,facility_id,kind,title,detail,assignment_id,unit_label,lock_type,
      notification_id,notification_state)
  select 'recovery-assignment:'||assignment_id,facility_id,'vacant_recovery','Recover vacant lock',
   'Move-in confirmed. Return the company lock to inventory after it is physically recovered.',
   assignment_id,label,'vacant',notice_id,coalesce(notice_state,'none') from recovery
  on conflict(cause_key) do update set unit_label=excluded.unit_label,
   notification_id=coalesce(excluded.notification_id,action_items.notification_id),
   notification_state=case when excluded.notification_id is not null then excluded.notification_state else action_items.notification_state end,
   updated_at=now()
  where action_items.state='open' and (action_items.unit_label is distinct from excluded.unit_label
    or excluded.notification_id is not null and (action_items.notification_id,action_items.notification_state)
      is distinct from (excluded.notification_id,excluded.notification_state))
 ), departures as (
  select distinct on (c.facility_id,c.source_unit_id) c.*
  from candidates c where c.facts->>'completedMoveOut'='true' and c.assignment_count=0
   and c.operational_state @> '{"leaseId":null,"free":true,"reserved":false,"rentable":true}'::jsonb
   and c.operational_state->>'overlocked' is distinct from 'true'
   and not exists(select 1 from automation.operational_snapshots newer where newer.source_org_id=c.source_org_id
    and newer.source_unit_id=c.source_unit_id and newer.lease_id<>c.lease_id
    and newer.facts->>'completedMoveOut'='true' and newer.facts->>'moveOutDate'>c.facts->>'moveOutDate')
  order by c.facility_id,c.source_unit_id,c.facts->>'moveOutDate' desc,c.lease_id
 )
 insert into public.action_items(cause_key,facility_id,kind,title,detail,unit_label,lock_type)
 select 'vacant-prepare:'||source_unit_id||':'||lease_id,facility_id,'vacant_prepare',
  case when vacant_required then 'Install vacant lock' else 'Prepare vacant unit' end,
  case when vacant_required then 'Inspect the unit, then install and assign the available lock in MSL.'
   else 'Inspect and prepare the unit. Confirm preparation when finished.' end,
  label,case when vacant_required then 'vacant' end
 from departures
 on conflict(cause_key) do nothing;

 -- Only fresh operational evidence retires obsolete preparation. A recovery follows the exact assignment.
 update public.action_items a set state='resolved',resolved_at=now(),updated_at=now()
 where a.state='open' and (
  (a.kind='vacant_recovery' and exists(select 1 from public.assignments x
    where x.id=a.assignment_id and x.released_at is not null))
  or (a.kind='vacant_prepare' and exists(select 1 from automation.unit_links u
   where u.facility_id=a.facility_id and a.cause_key like 'vacant-prepare:'||u.source_unit_id||':%'
    and (exists(select 1 from public.assignments x where x.facility_id=u.facility_id and x.unit=u.label and x.released_at is null)
     or (u.observed_at between now()-interval '2 minutes' and now() and (
      u.operational_state->>'free'='false' or u.operational_state->>'reserved'='true'
      or u.operational_state->>'rentable'='false' or u.operational_state->>'overlocked'='true')))))
 );
 return '{}'::jsonb;
end $$;
revoke all on function automation.reconcile_vacant_leases(text) from public,anon,authenticated;

do $$
declare d text;
begin
 d:=pg_get_functiondef('automation.worker(text,text,jsonb)'::regprocedure);
 if strpos(d,'if operation=''baseline_ready'' then')=0 then raise exception 'Missing worker dispatch';end if;
 execute replace(d,'if operation=''baseline_ready'' then',$new$if operation='vacant_lease_reconcile' then
 return automation.reconcile_vacant_leases(p->>'leaseId');
end if;
if operation='baseline_ready' then$new$);
 d:=pg_get_functiondef('automation.dashboard(uuid)'::regprocedure);
 if strpos(d,'''walkthrough_missing'',''overlock_install''')=0 then raise exception 'Missing dashboard fields';end if;
 d:=replace(d,'''walkthrough_missing'',''overlock_install''','''walkthrough_missing'',''overlock_install'',''vacant_prepare''');
 d:=replace(d,'and (private.admin() or (a.facility_id is not null and private.can_access(a.facility_id)))',
 $new$and not (a.kind='walkthrough_missing' and a.lock_type is not distinct from 'vacant'
  and exists(select 1 from public.action_items prep where prep.kind='vacant_prepare' and prep.state='open'
   and prep.facility_id=a.facility_id and prep.unit_label=a.unit_label))
 and (private.admin() or (a.facility_id is not null and private.can_access(a.facility_id)))$new$);
 execute d;
 d:=pg_get_functiondef('automation.action(jsonb)'::regprocedure);
 if strpos(d,'if t.kind=''overlock_install'' then')=0 then raise exception 'Missing action guard';end if;
 execute replace(d,'if t.kind=''overlock_install'' then',
  'if t.kind=''overlock_install'' or (t.kind=''vacant_prepare'' and t.lock_type=''vacant'') then');
end $$;
