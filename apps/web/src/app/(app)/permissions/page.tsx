import type { Metadata } from "next";
import { PermissionsScreen } from "@/screens/PermissionsScreen";

export const metadata: Metadata = { title: "Permissions · Frog Farm" };

export default function Page() {
  return <PermissionsScreen />;
}
