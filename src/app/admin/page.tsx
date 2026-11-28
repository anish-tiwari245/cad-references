import type { Metadata } from "next";
import AdminLogin from "@/components/admin/AdminLogin";
import AdminPanel from "@/components/admin/AdminPanel";
import { isAdmin } from "@/lib/adminAuth";
import { getCategories, getEntries, getOprRefreshedAt, getPending } from "@/lib/store";

export const metadata: Metadata = {
  title: "Admin",
  robots: { index: false, follow: false },
};

// Reads the session cookie, so this route is always rendered per request.
export default async function AdminPage() {
  if (!(await isAdmin())) return <AdminLogin />;

  const [pending, entries, categories, oprRefreshedAt] = await Promise.all([
    getPending(),
    getEntries(),
    getCategories(),
    getOprRefreshedAt(),
  ]);

  const categoryCounts: Record<string, number> = {};
  for (const c of categories) categoryCounts[c] = 0;
  for (const e of entries) for (const t of e.tags) if (t in categoryCounts) categoryCounts[t]++;

  return (
    <AdminPanel pending={pending} entries={entries} categories={categories} categoryCounts={categoryCounts} oprRefreshedAt={oprRefreshedAt} />
  );
}
