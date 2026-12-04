import { redirect } from "next/navigation";
import { ActivatePortal } from "@/components/activate-portal";
import { getCurrentUser } from "@/lib/auth";

export const dynamic = "force-dynamic";

export default async function ActivatePage() {
  const user = await getCurrentUser();

  if (!user || user.status === "banned") {
    redirect("/");
  }
  if (user.status === "authorized") {
    redirect("/dashboard");
  }

  return <ActivatePortal user={user} />;
}
