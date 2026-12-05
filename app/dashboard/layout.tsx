import { AuthGate } from "../../src/client/AuthGate.tsx";

export default function DashboardLayout({ children }: { children: React.ReactNode }) {
  return <AuthGate>{children}</AuthGate>;
}
