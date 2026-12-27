ALTER TABLE "effort_runs" DROP CONSTRAINT "effort_runs_tenant_id_device_id_owner_account_generation_meter_devices_tenant_id_device_id_user_id_account_generation_fk";
--> statement-breakpoint
ALTER TABLE "meter_batches" DROP CONSTRAINT "meter_batches_tenant_id_run_id_stream_id_source_leases_tenant_id_run_id_stream_id_fk";
--> statement-breakpoint
ALTER TABLE "meter_grants" DROP CONSTRAINT "meter_grants_tenant_id_run_id_effort_runs_tenant_id_run_id_fk";
--> statement-breakpoint
ALTER TABLE "meter_outbox" DROP CONSTRAINT "meter_outbox_tenant_id_run_id_stream_id_source_leases_tenant_id_run_id_stream_id_fk";
--> statement-breakpoint
ALTER TABLE "run_gaps" DROP CONSTRAINT "run_gaps_tenant_id_run_id_stream_id_source_leases_tenant_id_run_id_stream_id_fk";
--> statement-breakpoint
ALTER TABLE "run_segments" DROP CONSTRAINT "run_segments_tenant_id_run_id_effort_runs_tenant_id_run_id_fk";
--> statement-breakpoint
ALTER TABLE "source_leases" DROP CONSTRAINT "source_leases_tenant_id_run_id_segment_attempt_run_segments_tenant_id_run_id_segment_attempt_fk";
--> statement-breakpoint
ALTER TABLE "usage_events" DROP CONSTRAINT "usage_events_tenant_id_run_id_stream_id_source_leases_tenant_id_run_id_stream_id_fk";
--> statement-breakpoint
ALTER TABLE "effort_runs" ADD CONSTRAINT "effort_runs_tenant_id_device_id_owner_account_generation_meter_devices_tenant_id_device_id_user_id_account_generation_fk" FOREIGN KEY ("tenant_id","device_id","owner","account_generation") REFERENCES "public"."meter_devices"("tenant_id","device_id","user_id","account_generation") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "meter_batches" ADD CONSTRAINT "meter_batches_tenant_id_run_id_stream_id_source_leases_tenant_id_run_id_stream_id_fk" FOREIGN KEY ("tenant_id","run_id","stream_id") REFERENCES "public"."source_leases"("tenant_id","run_id","stream_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "meter_grants" ADD CONSTRAINT "meter_grants_tenant_id_run_id_effort_runs_tenant_id_run_id_fk" FOREIGN KEY ("tenant_id","run_id") REFERENCES "public"."effort_runs"("tenant_id","run_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "meter_outbox" ADD CONSTRAINT "meter_outbox_tenant_id_run_id_stream_id_source_leases_tenant_id_run_id_stream_id_fk" FOREIGN KEY ("tenant_id","run_id","stream_id") REFERENCES "public"."source_leases"("tenant_id","run_id","stream_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_gaps" ADD CONSTRAINT "run_gaps_tenant_id_run_id_stream_id_source_leases_tenant_id_run_id_stream_id_fk" FOREIGN KEY ("tenant_id","run_id","stream_id") REFERENCES "public"."source_leases"("tenant_id","run_id","stream_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_segments" ADD CONSTRAINT "run_segments_tenant_id_run_id_effort_runs_tenant_id_run_id_fk" FOREIGN KEY ("tenant_id","run_id") REFERENCES "public"."effort_runs"("tenant_id","run_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "source_leases" ADD CONSTRAINT "source_leases_tenant_id_run_id_segment_attempt_run_segments_tenant_id_run_id_segment_attempt_fk" FOREIGN KEY ("tenant_id","run_id","segment","attempt") REFERENCES "public"."run_segments"("tenant_id","run_id","segment","attempt") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "usage_events" ADD CONSTRAINT "usage_events_tenant_id_run_id_stream_id_source_leases_tenant_id_run_id_stream_id_fk" FOREIGN KEY ("tenant_id","run_id","stream_id") REFERENCES "public"."source_leases"("tenant_id","run_id","stream_id") ON DELETE cascade ON UPDATE no action;