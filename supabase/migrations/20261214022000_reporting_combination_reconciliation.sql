-- Reporting snapshots have their own provenance, independent of CSV and BigQuery.
alter table automation.lock_mirror_records
 add column reporting_code_observed_at timestamptz,
 add column reporting_code_checked_at timestamptz,
 add column reporting_code_marker timestamp,
 add column reporting_code_version int;

create function automation.reconcile_reporting_combinations(snapshot_at timestamptz, records jsonb, apply_changes boolean)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare
 ctrl automation.lock_mirror_control;
 run automation.lock_mirror_runs;
 item record;
 secret_key text;
 checked_at timestamptz := clock_timestamp();
 n int := 0;
 same int := 0;
 missing int := 0;
 differing int := 0;
 final_version int;
 matches boolean;
begin
 select * into strict ctrl from automation.lock_mirror_control where id for update;
 select * into strict run from automation.lock_mirror_runs where id=ctrl.last_run_id;
 if snapshot_at is null or apply_changes is null or snapshot_at not between checked_at-interval '95 minutes' and checked_at
    or ctrl.mode<>'mirror' or not ctrl.enabled or ctrl.lease_until>checked_at
    or run.state<>'complete' or run.received<>run.source_count or run.source_count<1
    or ctrl.last_snapshot_at is null or ctrl.last_snapshot_at<checked_at-interval '95 minutes'
    or jsonb_typeof(records) is distinct from 'array' or jsonb_array_length(records)<>run.source_count
    or (select count(distinct j->>'i') from jsonb_array_elements(records) j)<>run.source_count
    or exists(select 1 from jsonb_array_elements(records) j where jsonb_typeof(j->'c') is distinct from 'string'
         or length(j->>'c') not between 1 and 200)
 then return jsonb_build_object('error','source_or_mirror_incomplete'); end if;

 select value into strict secret_key from private.encryption_key;
 -- Lock the same inventory rows as the mirror before comparing secrets.
 for item in
  select x.c,l.id,l.version,l.facility_id,r.source_lock_id,r.source_marker,r.reporting_code_observed_at,
   r.reporting_code_marker,r.reporting_code_version
  from jsonb_to_recordset(records) x(o text,i text,s text,f text,u text,m timestamp,c text)
  join automation.lock_mirror_records r on r.source_org_id=x.o and r.source_lock_id=x.i and r.last_seen_run=run.id
  join public.locks l on l.id=r.lock_id and l.source_org_id=x.o and l.source_lock_id=x.i
  join automation.facility_links f on f.facility_id=l.facility_id and f.source_facility_id=x.f and f.source_org_id=x.o
  where x.o=run.source_org_id and l.serial=x.s and r.source_facility_id=x.f
   and r.source_unit_id is not distinct from x.u and r.source_marker=x.m
   and r.local_version=l.version and r.applied_fingerprint=r.source_fingerprint
   and (r.issue is null or r.issue in ('combination_unavailable','combination_unverified','purpose_unverified'))
   and (r.reporting_code_observed_at is null or r.reporting_code_observed_at<=snapshot_at)
  order by l.id for update of l,r
 loop
  n:=n+1;
  select extensions.pgp_sym_decrypt(encrypted,secret_key) collate "C" = item.c collate "C" into matches
   from private.lock_secrets where lock_id=item.id for update;
  if matches then same:=same+1;
  elsif matches is null then missing:=missing+1;
  else differing:=differing+1; end if;
  if not apply_changes then continue; end if;
  final_version:=item.version;
  if matches is not true then
   if item.reporting_code_observed_at=snapshot_at and item.reporting_code_marker=item.source_marker
    and item.reporting_code_version=item.version then raise exception using errcode='P5102'; end if;
   if exists(select 1 from automation.notification_outbox where lock_id=item.id
      and state in ('pending','dry_run','dispatching','unknown') for update) then
    raise exception using errcode='P5103';
   end if;
   insert into private.lock_secrets(lock_id,encrypted) values(item.id,extensions.pgp_sym_encrypt(item.c,secret_key))
    on conflict(lock_id) do update set encrypted=excluded.encrypted;
   if not exists(select 1 from private.lock_secrets where lock_id=item.id
      and extensions.pgp_sym_decrypt(encrypted,secret_key) collate "C"=item.c collate "C")
    then raise exception using errcode='P5104'; end if;
   update public.locks set version=version+1,updated_at=checked_at where id=item.id returning version into final_version;
   insert into public.activity(lock_id,facility_id,actor_id,action,after_values)
    values(item.id,item.facility_id,null,case when matches is null then 'cubby_reporting_combination_recovered'
     else 'cubby_reporting_combination_corrected' end,
     jsonb_build_object('sourceMarker',item.source_marker,'snapshotAt',snapshot_at,'version',final_version));
  end if;
  update automation.lock_mirror_records set local_version=final_version,reporting_code_observed_at=snapshot_at,
   reporting_code_checked_at=checked_at,reporting_code_marker=item.source_marker,reporting_code_version=final_version
   where lock_id=item.id and (reporting_code_observed_at,reporting_code_marker,reporting_code_version)
    is distinct from (snapshot_at,item.source_marker,final_version);
 end loop;
 -- Exceptions roll back all rows in this block, including audit entries.
 if n<>run.source_count then raise exception using errcode='P5101'; end if;
 return jsonb_build_object('source',n,'alreadyMatched',same,'missingBefore',missing,'differentBefore',differing,
   'populated',case when apply_changes then missing else 0 end,'corrected',case when apply_changes then differing else 0 end);
exception when others then return jsonb_build_object('error',case sqlstate when 'P5101' then 'identity_or_version_conflict'
 when 'P5102' then 'same_snapshot_conflict' when 'P5103' then 'notification_in_progress'
 when 'P5104' then 'round_trip_failed' else 'reconciliation_failed' end);
end $$;
revoke all on function automation.reconcile_reporting_combinations(timestamptz,jsonb,boolean) from public,anon,authenticated;

do $migration$
declare d text:=pg_get_functiondef('automation.lock_inventory_reconciliation()'::regprocedure);
begin
 if strpos(d,'as warehouse_code_matches,')=0 or strpos(d,'(warehouse_code_matches or csv_code_matches)')=0
 or strpos(d,'as warehouse_codes,')=0 or strpos(d,'''warehouseCodes'',case')=0 or strpos(d,'and not (r.lock_id=l.id and r.combination_verified')=0 then
  raise exception 'Reconciliation definition changed'; end if;
 d:=replace(d,'as warehouse_code_matches,',$new$as warehouse_code_matches,
   (r.lock_id=l.id and r.reporting_code_marker=r.source_marker and r.reporting_code_version=l.version) is true as reporting_code_matches,$new$);
 d:=replace(d,'and not (r.lock_id=l.id and r.combination_verified',$new$and not coalesce(
     r.lock_id=l.id and r.reporting_code_marker=r.source_marker and r.reporting_code_version=l.version
      and r.reporting_code_observed_at>r.export_combination_conflict_at,false)
    and not (r.lock_id=l.id and r.combination_verified$new$);
 d:=replace(d,'as warehouse_codes,',$new$as warehouse_codes,
   count(*) filter(where reporting_code_matches and has_code and not csv_conflict_open) as reporting_codes,$new$);
 d:=replace(d,'(warehouse_code_matches or csv_code_matches)','(warehouse_code_matches or csv_code_matches or reporting_code_matches)');
 d:=replace(d,'''warehouseCodes'',case',$new$'reportingCodes',case when s.complete then c.reporting_codes end,
   'reportingObservedAt',(select max(reporting_code_observed_at) from automation.lock_mirror_records),
   'reportingCheckedAt',(select max(reporting_code_checked_at) from automation.lock_mirror_records),
   'warehouseCodes',case$new$);
 execute d;
end $migration$;
