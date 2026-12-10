import { redirect } from "next/navigation";
import { MnmDashboard } from "@/components/mnm-dashboard";
import { getCurrentUser } from "@/lib/auth";

export const dynamic = "force-dynamic";

export default async function DashboardPage() {
  const user = await getCurrentUser();
  if (!user) {
    redirect("/");
  }

  return <MnmDashboard user={user} />;
}
