import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { features } from "@/config/features";
import { IndexScreen } from "@/screens/DesignScreens";

export const metadata: Metadata = { title: "Screen index · Frog Farm" };

export default function Page() {
  // Design routes exist only with NEXT_PUBLIC_SHOW_DESIGN_ROUTES=true.
  if (!features.showDesignRoutes) notFound();
  return <IndexScreen />;
}
