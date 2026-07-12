// Alora Books — same Supabase project as the Family Hub (RLS keeps the
// alora_* tables admin/staff-gated).
// Live at https://heck7554-droid.github.io/alora-books/ — deploy with
// scripts/deploy-alora.sh (GoDaddy plans are Website Builder only; they
// can't host uploaded files).
window.ALORA_CONFIG = {
  SUPABASE_URL: 'https://xbdklcxsvdbesquodzsu.supabase.co',
  // "anon public" key — safe to ship; row-level security protects all data
  ANON_KEY: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InhiZGtsY3hzdmRiZXNxdW9kenN1Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODMwNzE3MTcsImV4cCI6MjA5ODY0NzcxN30.It2q3taGrHPhF4tVm1p1hDBj7MO8KUvY1QpdHoVL3os',
  ADMIN_EMAILS: ['heck7554@gmail.com', 'richeyhr@yahoo.com'],
};
