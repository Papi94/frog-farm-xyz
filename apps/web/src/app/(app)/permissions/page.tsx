import type { Metadata } from "next";
import { PermissionsScreen } from "@/screens/PermissionsScreen";

export const metadata: Metadata = { title: "Hire · Frog Farm" };

export default function Page() {
  return <PermissionsScreen />;
}
