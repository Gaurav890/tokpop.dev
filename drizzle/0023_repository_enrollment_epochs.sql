ALTER TABLE "installed_repositories" ADD COLUMN "enrollment_epoch" integer;--> statement-breakpoint
ALTER TABLE "installed_repositories" ADD COLUMN "rebound_at" timestamp with time zone;
--> statement-breakpoint
CREATE FUNCTION public.track_repository_enrollment() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.enrollment_epoch := NEW.generation;
    NEW.rebound_at := NULL;
  ELSIF ROW(NEW.installation, NEW.generation, NEW.target) IS DISTINCT FROM ROW(OLD.installation, OLD.generation, OLD.target) THEN
    NEW.enrollment_epoch := greatest(coalesce(OLD.enrollment_epoch, OLD.generation) + 1, NEW.generation);
    NEW.rebound_at := clock_timestamp();
  ELSE
    NEW.enrollment_epoch := OLD.enrollment_epoch;
    NEW.rebound_at := OLD.rebound_at;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER track_repository_enrollment BEFORE INSERT OR UPDATE ON installed_repositories
FOR EACH ROW EXECUTE FUNCTION public.track_repository_enrollment();
