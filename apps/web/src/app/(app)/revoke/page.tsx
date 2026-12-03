import type { Metadata } from "next";
import { RevokeScreen } from "@/screens/RevokeScreen";

export const metadata: Metadata = { title: "Revoke permissions · Frog Farm" };

export default function Page() {
  return <RevokeScreen />;
}
