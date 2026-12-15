alter table automation.lock_mirror_control add column action_items_initialized_at timestamptz;
alter table public.action_items add column superseded_at timestamptz;

-- Archive the first activation backlog without removing the original rows or
-- recording a physical resolution. Current evidence can reopen the same item.
create function automation.initialize_manager_actions() returns trigger
language plpgsql set search_path='' as $$
begin
 if new.mode='msl_authoritative' and new.action_items_enabled
    and old.action_items_initialized_at is null then
  new.action_items_initialized_at:=clock_timestamp();
  update public.action_items set state='resolved',superseded_at=new.action_items_initialized_at
   where state='open' and kind<>'walkthrough_issue';
  update automation.settings
   set evaluation_started_at=greatest(evaluation_started_at,new.action_items_initialized_at)
   where id;
 end if;
 return new;
end $$;
revoke all on function automation.initialize_manager_actions() from public,anon,authenticated;
create trigger initialize_manager_actions before update of mode,action_items_enabled on automation.lock_mirror_control
 for each row execute function automation.initialize_manager_actions();

-- Close assignment-related work in the same transaction as the physical confirmation.
create function automation.close_completed_physical_work() returns trigger
language plpgsql security definer set search_path='' as $$
begin
 if not automation.manager_actions_enabled() then return new;end if;
 if tg_op='INSERT' and new.assigned_by is not null and new.released_at is null then
  update public.action_items set state='resolved',resolved_at=now(),resolved_by=new.assigned_by,updated_at=now()
  where facility_id=new.facility_id and unit_label=new.unit and lock_type=new.type and state='open'
   and kind in ('vacant_prepare','overlock_install','walkthrough_missing');
 elsif tg_op='UPDATE' and old.released_at is null and new.released_at is not null and new.released_by is not null then
  update public.action_items set state='resolved',resolved_at=new.released_at,resolved_by=new.released_by,
   recovered_at=new.released_at,updated_at=now()
  where assignment_id=new.id and state='open' and kind in ('overlock_removal','vacant_recovery');
 end if;
 return new;
end $$;
revoke all on function automation.close_completed_physical_work() from public,anon,authenticated;
create trigger close_completed_physical_work after insert or update of released_at on public.assignments
 for each row execute function automation.close_completed_physical_work();

create function automation.vacant_review_candidates() returns jsonb
language sql set search_path='' as $$
 select coalesce(jsonb_agg(to_jsonb(candidate)),'[]') from (
  select distinct on (s.lease_id) s.lease_id as "leaseId",s.source_facility_id as "facilityId",
    s.source_unit_id as "unitId",s.customer_id as "customerId"
  from automation.operational_snapshots s
  join automation.unit_links u on u.source_org_id=s.source_org_id and u.source_facility_id=s.source_facility_id
   and u.source_unit_id=s.source_unit_id and u.operational_state->>'leaseId'=s.lease_id
  join public.assignments a on a.facility_id=u.facility_id and a.unit=u.label and a.released_at is null and a.type='vacant'
  where automation.manager_actions_enabled() and u.observed_at between now()-interval '2 minutes' and now()
   and u.operational_state->>'free'='false' and u.operational_state->>'reserved' is distinct from 'true'
   and not exists(select 1 from public.action_items i where i.assignment_id=a.id and i.kind='vacant_recovery' and i.state='open')
   and not exists(select 1 from automation.event_inbox e where e.reference->>'leaseId'=s.lease_id
    and (e.state in ('pending','processing','retry') or e.received_at>now()-interval '5 minutes'))
  order by s.lease_id limit 4
 ) candidate
$$;
revoke all on function automation.vacant_review_candidates() from public,anon,authenticated;

create or replace function automation.reconcile_vacant_leases(lease text default null) returns jsonb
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
   and c.facts->>'physicalVacantRecovery'='true'
 ), recoveries as (
  insert into public.action_items(cause_key,facility_id,kind,title,detail,assignment_id,unit_label,lock_type,
      notification_id,notification_state)
  select 'recovery-assignment:'||assignment_id,facility_id,'vacant_recovery','Recover vacant lock',
   'Cubby shows an active rental with a vacant lock assigned. Verify the lock and confirm recovery only after it is physically returned.',
   assignment_id,label,'vacant',notice_id,coalesce(notice_state,'none') from recovery
  on conflict(cause_key) do update set state='open',unit_label=excluded.unit_label,
   notification_id=coalesce(excluded.notification_id,action_items.notification_id),
   notification_state=case when excluded.notification_id is not null then excluded.notification_state else action_items.notification_state end,
   updated_at=now()
  where (action_items.state='resolved' and action_items.superseded_at is not null and action_items.resolved_at is null)
   or action_items.state='open' and (action_items.unit_label is distinct from excluded.unit_label
    or excluded.notification_id is not null and (action_items.notification_id,action_items.notification_state)
      is distinct from (excluded.notification_id,excluded.notification_state))
 ), departures as (
  select distinct on (c.facility_id,c.source_unit_id) c.*,
   c.vacant_required is true
   and c.operational_state @> '{"reserved":false,"rentable":true}'::jsonb as install_required
  from candidates c where c.facts->>'completedMoveOut'='true' and c.assignment_count=0
   and c.operational_state @> '{"leaseId":null,"free":true}'::jsonb
   and c.operational_state->>'overlocked' is distinct from 'true'
   and not exists(select 1 from automation.operational_snapshots newer where newer.source_org_id=c.source_org_id
    and newer.source_unit_id=c.source_unit_id and newer.lease_id<>c.lease_id
    and newer.facts->>'completedMoveOut'='true' and newer.facts->>'moveOutDate'>c.facts->>'moveOutDate')
  order by c.facility_id,c.source_unit_id,c.facts->>'moveOutDate' desc,c.lease_id
 )
 insert into public.action_items(cause_key,facility_id,kind,title,detail,unit_label,lock_type)
 select 'vacant-prepare:'||source_unit_id||':'||lease_id,facility_id,'vacant_prepare',
  case when install_required then 'Install vacant lock' else 'Prepare vacant unit' end,
  case when install_required then 'Inspect the unit, then install and assign the available lock in MSL.'
   else 'Inspect and prepare the unit. Confirm preparation when finished even if a rental restriction remains.' end,
  label,case when install_required then 'vacant' end
 from departures
 on conflict(cause_key) do update set state='open',title=excluded.title,detail=excluded.detail,
  unit_label=excluded.unit_label,lock_type=excluded.lock_type,updated_at=now()
 where (action_items.state='resolved' and action_items.superseded_at is not null and action_items.resolved_at is null)
   or action_items.state='open' and (action_items.title,action_items.detail,action_items.lock_type)
    is distinct from (excluded.title,excluded.detail,excluded.lock_type);

 -- A newly restricted unit can still need preparation. Withdraw the
 -- installation instruction using the latest unit state.
 update public.action_items i set title='Prepare vacant unit',
  detail='Inspect and prepare the unit. Confirm preparation when finished even if a rental restriction remains.',
  lock_type=null,updated_at=now()
 from automation.unit_links u
 where i.kind='vacant_prepare' and i.state='open' and i.lock_type='vacant'
  and i.facility_id=u.facility_id and split_part(i.cause_key,':',2)=u.source_unit_id
  and u.observed_at between now()-interval '2 minutes' and now()
  and (u.operational_state->>'reserved' is distinct from 'false' or u.operational_state->>'rentable' is distinct from 'true'
   or exists(select 1 from public.assignments x where x.facility_id=u.facility_id and x.unit=u.label
    and x.released_at is null and x.type<>'vacant'));

 -- Only fresh operational evidence retires obsolete preparation. A recovery follows the exact assignment.
 update public.action_items a set state='resolved',resolved_at=now(),updated_at=now()
 where a.state='open' and (
  (a.kind='vacant_recovery' and exists(select 1 from public.assignments x
    where x.id=a.assignment_id and x.released_at is not null))
  or (a.kind='vacant_prepare' and exists(select 1 from automation.unit_links u
   where u.facility_id=a.facility_id and a.cause_key like 'vacant-prepare:'||u.source_unit_id||':%'
    and (a.lock_type='vacant' and exists(select 1 from public.assignments x where x.facility_id=u.facility_id
      and x.unit=u.label and x.released_at is null and x.type='vacant')
     or (u.observed_at between now()-interval '2 minutes' and now() and (
      u.operational_state->>'free'='false' or u.operational_state->>'overlocked'='true')))))
 );
 return '{}'::jsonb;
end $$;
revoke all on function automation.reconcile_vacant_leases(text) from public,anon,authenticated;

do $$
declare d text;
begin
 d:=pg_get_functiondef('automation.worker(text,text,jsonb)'::regprocedure);
 if strpos(d,'''auction_changed'',''overlock_review''')=0 or strpos(d,'if operation=''vacant_lease_reconcile'' then')=0 then
  raise exception 'Missing Action Items worker dispatch';end if;
 d:=replace(d,'''auction_changed'',''overlock_review''','''auction_changed'',''overlock_review'',''vacant_review''');
 execute replace(d,'if operation=''vacant_lease_reconcile'' then',$new$if operation='vacant_review_candidates' then
  return automation.vacant_review_candidates();
 end if;
 if operation='vacant_lease_reconcile' then$new$);
end $$;
