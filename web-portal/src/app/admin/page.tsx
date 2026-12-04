import { redirect } from "next/navigation";
import { AdminConsole } from "@/components/admin-console";
import { getCurrentUser, isSuperAdmin } from "@/lib/auth";

export const dynamic = "force-dynamic";

export default async function AdminPage() {
  const user = await getCurrentUser();

  if (!user || user.status === "banned") {
    redirect("/");
  }
  if (user.status === "pending_invite") {
    redirect("/activate");
  }
  if (user.role !== "admin") {
    redirect("/dashboard");
  }

  return <AdminConsole user={user} isSuperAdmin={isSuperAdmin(user)} />;
}
