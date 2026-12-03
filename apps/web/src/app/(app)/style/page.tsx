import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { features } from "@/config/features";
import { StyleScreen } from "@/screens/DesignScreens";

export const metadata: Metadata = { title: "Style tile · Frog Farm" };

export default function Page() {
  // Design routes exist only with NEXT_PUBLIC_SHOW_DESIGN_ROUTES=true.
  if (!features.showDesignRoutes) notFound();
  return <StyleScreen />;
}
