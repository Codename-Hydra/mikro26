import { redirect } from "next/navigation";
import { UptimePanel } from "@/components/uptime-panel";
import { getCurrentUser } from "@/lib/auth";

export const dynamic = "force-dynamic";

export default async function UptimePage() {
  const user = await getCurrentUser();

  if (!user || user.status === "banned") {
    redirect("/");
  }
  if (user.status === "pending_invite") {
    redirect("/activate");
  }

  return <UptimePanel user={user} />;
}
