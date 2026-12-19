import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/")({ component: Home });

function Home() {
  return (
    <main className="p-section">
      <h1 className="text-section font-semibold">vite-tanstack fixture</h1>
      <p className="text-muted-foreground">A page with no base components.</p>
    </main>
  );
}
