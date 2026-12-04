import { redirect } from "next/navigation";
import { UserDashboard } from "@/components/user-dashboard";
import { getCurrentUser } from "@/lib/auth";

export const dynamic = "force-dynamic";

export default async function DashboardPage() {
  const user = await getCurrentUser();

  if (!user || user.status === "banned") {
    redirect("/");
  }
  if (user.status === "pending_invite") {
    redirect("/activate");
  }

  return <UserDashboard user={user} />;
}
